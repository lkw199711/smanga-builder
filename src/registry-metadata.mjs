import { createHash, createHmac, randomUUID } from 'node:crypto'
import { Problem } from './process.mjs'

export const sha256 = data => createHash('sha256').update(data).digest('hex')
export const digestPattern = /^sha256:[a-f0-9]{64}$/
const pageSize = 30
const hub = 'https://hub.docker.com'
const tokenCache = new WeakMap()

async function request(url, options, stage, allowChallenge = false) {
  let response
  try {
    response = await fetch(url, { ...options, redirect: 'error', signal: AbortSignal.timeout(20_000) })
  } catch {
    throw new Problem(502, `${stage}：连接失败或超时`)
  }
  if (response.ok || (allowChallenge && response.status === 401)) return response
  const reasons = {
    401: '凭证无效或已过期', 403: '权限不足', 404: '仓库或标签不存在',
    405: '仓库未开放此接口', 409: '标签发生冲突', 429: '请求过于频繁',
  }
  const status = reasons[response.status] ? response.status : 502
  let reason = reasons[response.status] || `远程服务返回 HTTP ${response.status}`
  if ([400, 403, 409].includes(response.status)) {
    const details = await response.text().catch(() => '')
    if (/immutable|immutability|tag.?locked|cannot be overwritten/i.test(details)) reason = '仓库禁止修改不可变标签'
    else if (/referenced|reference.?conflict|resource.?in.?use/i.test(details)) reason = '仓库检测到引用冲突'
  } else await response.body?.cancel().catch(() => {})
  throw new Problem(status, `${stage}：${reason}`)
}

export async function registryBearer(registry, challenge, stage) {
  const host = registry.id === 'hub' ? 'registry-1.docker.io' : registry.host
  const attributes = Object.fromEntries([...challenge.matchAll(/(realm|service)="([^"]+)"/gi)]
    .map(match => [match[1].toLowerCase(), match[2]]))
  if (!/^Bearer\s/i.test(challenge) || !attributes.realm) throw new Problem(401, `${stage}：仓库拒绝当前凭证`)
  let endpoint
  try { endpoint = new URL(attributes.realm) } catch { throw new Problem(502, `${stage}：仓库返回无效的认证地址`) }
  const recognized = registry.id === 'hub' ? endpoint.host === 'auth.docker.io'
    : endpoint.host === host || (!endpoint.port && endpoint.hostname.endsWith('.aliyuncs.com'))
  if (endpoint.protocol !== 'https:' || endpoint.username || endpoint.password || !recognized) {
    throw new Problem(502, `${stage}：仓库返回未受信任的认证地址`)
  }
  if (attributes.service) endpoint.searchParams.set('service', attributes.service)
  endpoint.searchParams.set('scope', `repository:${registry.namespace}/${registry.image}:pull,push`)
  const authorization = `Basic ${Buffer.from(`${registry.username}:${registry.password}`).toString('base64')}`
  const login = await request(endpoint.href, { headers: { Authorization: authorization } }, `${stage} / 仓库认证`)
  const tokens = await login.json()
  const token = tokens.token || tokens.access_token
  if (typeof token !== 'string' || !token) throw new Problem(502, `${stage}：仓库未返回可用的发布令牌`)
  return `Bearer ${token}`
}

export async function putRegistryIndex(registry, tag, sources) {
  const stage = `${registry.name} / 写入多架构索引 ${tag}`
  const host = registry.id === 'hub' ? 'registry-1.docker.io' : registry.host
  const repository = `${registry.namespace}/${registry.image}`
  const url = `https://${host}/v2/${repository}/manifests/${encodeURIComponent(tag)}`
  const mediaType = 'application/vnd.oci.image.index.v1+json'
  const body = JSON.stringify({ schemaVersion: 2, mediaType, manifests: sources.map(source => {
    const [os, architecture, variant] = source.actualPlatform.split('/')
    return { mediaType: source.mediaType, digest: source.digest, size: source.size, platform: { os, architecture, variant } }
  }) })
  const authorization = `Basic ${Buffer.from(`${registry.username}:${registry.password}`).toString('base64')}`
  const options = { method: 'PUT', headers: { 'Content-Type': mediaType, Authorization: authorization }, body }
  let response = await request(url, options, stage, true)
  if (response.status === 401) {
    const challenge = response.headers.get('www-authenticate') || ''
    await response.body?.cancel().catch(() => {})
    const bearer = await registryBearer(registry, challenge, stage)
    response = await request(url, { ...options, headers: { ...options.headers, Authorization: bearer } }, stage)
  }
  const digest = response.headers.get('docker-content-digest')
  await response.body?.cancel().catch(() => {})
  if (digest && digest !== `sha256:${sha256(body)}`) throw new Problem(502, `${stage}：仓库已接受索引，但响应 digest 不匹配，请先刷新远程标签核实`)
}

async function hubAuthorization(registry, stage) {
  if (!registry.password) return {}
  let cached = tokenCache.get(registry)
  if (!cached || cached.expiry < Date.now()) {
    cached = { expiry: Date.now() + 60_000, token: request(`${hub}/v2/auth/token`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ identifier: registry.username, secret: registry.password }),
    }, `${stage} / 登录`).then(async response => {
      const { access_token: token } = await response.json()
      if (typeof token !== 'string' || !token) throw new Problem(502, `${stage}：Docker Hub 未返回令牌`)
      return token
    }).catch(error => {
      tokenCache.delete(registry)
      throw error
    }) }
    tokenCache.set(registry, cached)
  }
  return { Authorization: `Bearer ${await cached.token}` }
}

const hubRepository = registry => `${hub}/v2/namespaces/${registry.namespace}/repositories/${registry.image}`
const hubTags = registry => `${hubRepository(registry)}/tags`
const encode = value => encodeURIComponent(value).replace(/[!'()*]/g, char => `%${char.charCodeAt(0).toString(16).toUpperCase()}`)

export function signAcr(registry, action, params, date = new Date(), nonce = randomUUID()) {
  const host = `cr.${registry.region}.aliyuncs.com`
  const query = Object.keys(params).sort().map(key => `${encode(key)}=${encode(params[key])}`).join('&')
  const payload = sha256('')
  const headers = {
    host, 'x-acs-action': action, 'x-acs-content-sha256': payload, 'x-acs-date': date.toISOString().replace(/\.\d+Z$/, 'Z'),
    'x-acs-signature-nonce': nonce, 'x-acs-version': '2018-12-01',
  }
  if (registry.securityToken) headers['x-acs-security-token'] = registry.securityToken
  const names = Object.keys(headers).sort()
  const canonical = ['POST', '/', query, names.map(key => `${key}:${headers[key]}\n`).join(''), names.join(';'), payload].join('\n')
  const algorithm = 'ACS3-HMAC-SHA256'
  const signature = createHmac('sha256', registry.accessKeySecret).update(`${algorithm}\n${sha256(canonical)}`).digest('hex')
  return { url: `https://${host}/?${query}`, headers: {
    ...headers, Authorization: `${algorithm} Credential=${registry.accessKeyId},SignedHeaders=${names.join(';')},Signature=${signature}`,
  } }
}

async function acr(registry, action, params, stage) {
  if (!registry.instanceId || !registry.repoId || !registry.accessKeyId || !registry.accessKeySecret) {
    throw new Problem(409, '阿里云 ACR 标签管理需要企业版实例 ID、仓库 ID 和 RAM 凭证')
  }
  const { url, headers } = signAcr(registry, action, { InstanceId: registry.instanceId, RepoId: registry.repoId, ...params })
  const response = await request(url, { method: 'POST', headers }, stage)
  const result = await response.json()
  if (result.IsSuccess !== true) {
    const code = typeof result.Code === 'string' && /^[\w.-]{1,100}$/.test(result.Code) ? result.Code : 'Unknown'
    const status = /deny|permission|privilege|forbidden/i.test(code) ? 403 : 409
    throw new Problem(status, `${stage}：阿里云返回 ${code}`)
  }
  return result
}

function normalizedDigest(value) {
  const digest = typeof value === 'string' && !value.includes(':') ? `sha256:${value}` : value
  return digestPattern.test(digest) ? digest : null
}

export async function indexWritePolicy(registry, tag, existing) {
  const stage = `${registry.name} / 核对索引目标 ${tag}`
  if (registry.id === 'acr') {
    if (!existing || tag === 'latest') return 'unchecked'
    if (!registry.instanceId || !registry.repoId || !registry.accessKeyId || !registry.accessKeySecret) return 'unchecked'
    const repo = await acr(registry, 'GetRepository', {}, stage).catch(() => null)
    if (!repo || repo.RepoNamespaceName !== registry.namespace || repo.RepoName !== registry.image) return 'unchecked'
    if (repo.TagImmutability === true) throw new Problem(409, `${stage}：目标标签不可覆盖`)
    return repo.TagImmutability === false ? 'mutable' : 'unchecked'
  }
  const settings = await hubAuthorization(registry, stage).then(async headers => {
    const response = await request(hubRepository(registry), { headers }, stage)
    return { headers, repository: await response.json() }
  }).catch(() => null)
  if (!settings) return 'unchecked'
  if (settings.repository.permissions?.write === false) throw new Problem(403, `${stage}：账号没有仓库写入权限`)
  const ruleSet = settings.repository.immutable_tags_settings
  if (!existing || ruleSet?.enabled === false) return 'mutable'
  if (!ruleSet?.enabled || !ruleSet.rules?.length) return 'unchecked'
  // Use the registry's Go/RE2 matcher for administrator-defined rules.
  for (const regex of ruleSet.rules) {
    const tags = await request(`${hubRepository(registry)}/immutabletags/verify`, {
      method: 'POST', headers: { ...settings.headers, 'Content-Type': 'application/json' }, body: JSON.stringify({ regex }),
    }, stage).then(response => response.json()).catch(() => null)
    if (!Array.isArray(tags?.tags)) return 'unchecked'
    if (tags.tags.includes(tag)) throw new Problem(409, `${stage}：目标标签不可覆盖`)
  }
  return 'mutable'
}

export async function remoteTags(registry, page) {
  const stage = `${registry.name} / 读取标签`
  if (registry.id === 'hub') {
    const authorization = await hubAuthorization(registry, stage)
    const response = await request(`${hubTags(registry)}?page=${page}&page_size=${pageSize}`, { headers: authorization }, stage)
    const data = await response.json()
    if (!Array.isArray(data.results)) throw new Problem(502, `${stage}：返回格式无效`)
    return { next: Boolean(data.next), entries: data.results.map(item => {
      const manifests = (item.images || []).filter(image => image.os && image.architecture && image.architecture !== 'unknown')
      return {
        tag: item.name, digest: normalizedDigest(item.digest), updated: item.last_updated,
        platforms: [...new Set(manifests.map(image => `${image.os}/${image.architecture}`))],
        platformDigests: manifests.map(image => normalizedDigest(image.digest)).filter(Boolean),
      }
    }) }
  }
  const data = await acr(registry, 'ListRepoTag', { PageNo: page, PageSize: pageSize }, stage)
  return { next: page * (Number(data.PageSize) || pageSize) < Number(data.TotalCount), entries: (data.Images || []).map(item => ({
    tag: item.Tag, digest: normalizedDigest(item.Digest), updated: Number(item.ImageUpdate) || null, platforms: [], platformDigests: [],
  })) }
}

export async function deleteRemoteTag(registry, tag, expectedDigest) {
  const stage = `${registry.name} / 删除标签 ${tag}`
  if (registry.id === 'acr') {
    const repository = await acr(registry, 'GetRepository', {}, `${stage} / 校验仓库`)
    if (repository.RepoNamespaceName !== registry.namespace || repository.RepoName !== registry.image) {
      throw new Problem(409, `${stage}：仓库 ID 与已配置的命名空间或镜像名不匹配`)
    }
    const current = await acr(registry, 'GetRepoTag', { Tag: tag }, `${stage} / 校验版本`)
    if (normalizedDigest(current.Digest) !== expectedDigest) throw new Problem(409, `${stage}：管理 API 返回的 digest 已变化或与镜像仓库不一致`)
    await acr(registry, 'DeleteRepoTag', { Tag: tag }, stage)
    return
  }
  if (!registry.password) throw new Problem(409, `${stage}：请配置具有删除权限的凭证`)
  const authorization = await hubAuthorization(registry, stage)
  const response = await request(`${hubTags(registry)}/${encodeURIComponent(tag)}`, { method: 'DELETE', headers: authorization }, stage)
  await response.body?.cancel().catch(() => {})
}
