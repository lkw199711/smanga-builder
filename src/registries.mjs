import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { docker, dockerSocket, managedImage } from './docker.mjs'
import { Problem, run } from './process.mjs'
import { deleteRemoteTag, digestPattern, remoteTags, sha256 } from './registry-metadata.mjs'

const tagPattern = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,127}$/
const component = /^[a-z0-9]+(?:[._-]+[a-z0-9]+)*$/
const registryAddress = /^[a-z0-9]+(?:[.-][a-z0-9]+)+(?:[:][1-9][0-9]{0,4})?$/

export async function loadRegistries(path) {
  const text = await readFile(path, 'utf8').catch(error => {
    if (error.code === 'ENOENT') return '{}'
    throw error
  })
  let configured
  try { configured = JSON.parse(text) } catch { throw new Error('仓库配置文件不是有效的 JSON') }
  if (!configured || typeof configured !== 'object' || Array.isArray(configured)) throw new Error('仓库配置应为 JSON 对象')
  return Object.fromEntries(['hub', 'acr'].flatMap(id => {
    if (configured[id] === undefined) return []
    const entry = configured[id]
    const name = id === 'hub' ? 'Docker Hub' : '阿里云 ACR'
    if (!entry || typeof entry.namespace !== 'string' || !component.test(entry.namespace) || typeof entry.image !== 'string'
      || !(id === 'acr' ? entry.image.split('/').every(part => component.test(part)) : component.test(entry.image))
      || (id === 'acr' && (!registryAddress.test(entry.host || '') || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(entry.region || '')))
      || Boolean(entry.username) !== Boolean(entry.password)
      || (entry.username && (typeof entry.username !== 'string' || entry.username.includes(':') || typeof entry.password !== 'string'))) {
      throw new Error(`${name} 配置无效，请检查仓库地址、命名空间、镜像名和凭证`)
    }
    const host = id === 'hub' ? 'docker.io' : entry.host
    return [[id, { ...entry, id, name, host, repository: `${host}/${entry.namespace}/${entry.image}` }]]
  }))
}

export function registrySummary(registry) {
  return { id: registry.id, name: registry.name, repository: registry.repository,
    canPush: Boolean(registry.username), canDelete: registry.id === 'hub' ? Boolean(registry.username)
      : Boolean(registry.instanceId && registry.repoId && registry.accessKeyId && registry.accessKeySecret) }
}

export function validateTag(tag) {
  if (typeof tag !== 'string' || !tagPattern.test(tag)) throw new Problem(400, '无效的镜像标签')
  return tag
}

function registryError(registry, stage, error) {
  const reason = error.message
  const status = /manifest unknown|name unknown|not found|no such image/i.test(reason) ? 404
    : /immutable|conflict|cannot be overwritten|tag.?locked/i.test(reason) ? 409
      : /forbidden|unauthorized|authentication|required credentials|denied/i.test(reason) ? 403 : 502
  const messages = { 404: '镜像或标签不存在', 409: '标签不可变或发生冲突', 403: '凭证无效或权限不足', 502: '镜像传输工具失败、连接异常或仓库响应无效' }
  throw new Problem(status, `${registry.name} / ${stage}：${messages[status]}`)
}

async function withAuth(registry, operation) {
  const directory = await mkdtemp(join(tmpdir(), 'smanga-registry-'))
  try {
    const file = join(directory, 'auth.json')
    const auths = registry.password ? {
      [registry.host]: { auth: Buffer.from(`${registry.username}:${registry.password}`).toString('base64') },
    } : {}
    await writeFile(file, JSON.stringify({ auths }), { mode: 0o600 })
    return await operation(file, directory)
  } finally {
    await rm(directory, { recursive: true, force: true }).catch(error => console.error('清理临时仓库配置失败', error.code))
  }
}

async function inspect(registry, auth, ref, extra = []) {
  return run('skopeo', ['inspect', '--authfile', auth, '--raw', ...extra, `docker://${registry.repository}${ref}`], { timeout: 30_000 })
}

async function manifestDetails(registry, auth, reference) {
  const pinned = digestPattern.test(reference)
  const raw = await inspect(registry, auth, `${pinned ? '@' : ':'}${reference}`)
  const manifest = JSON.parse(raw)
  const digest = `sha256:${sha256(raw)}`
  if (pinned && digest !== reference) throw new Error('Manifest digest mismatch')
  if (Array.isArray(manifest.manifests)) {
    return { digest, kind: 'index', platforms: manifest.manifests.filter(entry => entry.platform?.os && entry.platform.architecture
      && entry.platform.os !== 'unknown' && entry.platform.architecture !== 'unknown' && digestPattern.test(entry.digest)).map(entry => ({
      platform: [entry.platform.os, entry.platform.architecture, entry.platform.variant].filter(Boolean).join('/'), digest: entry.digest,
    })) }
  }
  const config = JSON.parse(await inspect(registry, auth, `@${digest}`, ['--config']))
  if (!config.os || !config.architecture) throw new Error('Missing platform')
  const platform = [config.os, config.architecture, config.variant].filter(Boolean).join('/')
  const labels = config.config?.Labels || {}
  const mediaType = manifest.mediaType || (manifest.config?.mediaType === 'application/vnd.oci.image.config.v1+json'
    ? 'application/vnd.oci.image.manifest.v1+json' : 'application/vnd.docker.distribution.manifest.v2+json')
  return { digest, kind: 'image', platforms: [{ platform, digest }],
    size: Buffer.byteLength(raw), mediaType,
    version: labels['org.opencontainers.image.version'] || null,
    frontend: labels['io.smanga.builder.frontend'] || null,
    backend: labels['io.smanga.builder.backend'] || null }
}

export async function inspectTag(registry, tag) {
  validateTag(tag)
  return inspectReference(registry, tag)
}

export async function inspectReference(registry, reference) {
  if (!digestPattern.test(reference)) validateTag(reference)
  try {
    return await withAuth(registry, auth => manifestDetails(registry, auth, reference))
  } catch (error) { registryError(registry, `查询 ${reference}`, error) }
}

export async function listTags(registry, page) {
  if (registry.id === 'hub' || registrySummary(registry).canDelete) return remoteTags(registry, page)
  try {
    const result = await withAuth(registry, auth => run('skopeo', ['list-tags', '--authfile', auth,
      `docker://${registry.repository}`], { timeout: 30_000 }))
    const { Tags } = JSON.parse(result)
    if (!Array.isArray(Tags)) throw new Error('Invalid tag listing')
    const size = 30
    const names = Tags.filter(tag => tagPattern.test(tag)).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
    return { next: page * size < names.length, entries: names.slice((page - 1) * size, page * size)
      .map(tag => ({ tag, digest: null, updated: null, platforms: [], platformDigests: [] })) }
  } catch (error) { registryError(registry, '读取标签', error) }
}

export async function pushImage(registry, imageId, tag) {
  validateTag(tag)
  if (!registry.username) throw new Problem(409, `${registry.name} / 推送：请配置仓库凭证`)
  const image = await managedImage(imageId)
  const ref = `${registry.repository}:${tag}`
  try {
    const digest = await withAuth(registry, async (auth, directory) => {
      const result = join(directory, 'digest')
      await run('skopeo', ['copy', '--quiet', '--dest-authfile', auth, '--digestfile', result,
        '--src-daemon-host', `unix://${dockerSocket()}`, `docker-daemon:${image.Id}`, `docker://${ref}`], { timeout: 3_600_000 })
      const digest = (await readFile(result, 'utf8')).trim()
      if (!digestPattern.test(digest)) throw new Error('Invalid remote digest')
      return digest
    })
    return { digest, platform: `${image.Os}/${image.Architecture}`, ref }
  } catch (error) { registryError(registry, `推送 ${ref}`, error) }
}

export async function pullImage(registry, tag, selectedPlatform, expectedDigest) {
  validateTag(tag)
  const details = await inspectTag(registry, tag)
  if (details.digest !== expectedDigest) throw new Problem(409, `${registry.name} / 拉取：标签已变化，请重新确认`)
  const candidates = details.platforms.filter(item => item.platform === selectedPlatform)
  if (candidates.length !== 1) throw new Problem(409, `${registry.name} / 拉取：目标平台不存在或对应多个镜像`)
  const [{ digest }] = candidates
  const localTag = `smanga-builder/imported-${registry.id}:${tag.slice(0, 80)}-${digest.slice(7, 27)}`
  const ref = `${registry.repository}:${tag}`
  try {
    await withAuth(registry, auth => run('skopeo', ['copy', '--quiet', '--src-authfile', auth,
      '--dest-daemon-host', `unix://${dockerSocket()}`, `docker://${registry.repository}@${digest}`, `docker-daemon:${localTag}`],
    { timeout: 3_600_000 }))
    const image = JSON.parse(await docker(['image', 'inspect', '--format', '{{json .}}', localTag]))
    if (selectedPlatform.split('/').slice(0, 2).join('/') !== `${image.Os}/${image.Architecture}`) throw new Error('Platform mismatch')
    return { imageId: image.Id, digest, platform: selectedPlatform, ref, localTag }
  } catch (error) { registryError(registry, `拉取 ${ref}`, error) }
}

export async function previewTag(registry, tag, page) {
  const [details, tags] = await Promise.all([inspectTag(registry, tag), listTags(registry, page)])
  const references = tags.entries.filter(entry => entry.tag !== tag).flatMap(entry => {
    if (entry.digest === details.digest) return [{ tag: entry.tag, type: 'tag' }]
    if (entry.digest && entry.platformDigests.includes(details.digest)) return [{ tag: entry.tag, type: 'index' }]
    return []
  })
  return { ...details, references }
}

export async function removeRemoteTag(registry, tag, expectedDigest) {
  const current = await inspectTag(registry, tag)
  if (current.digest !== expectedDigest) throw new Problem(409, `${registry.name} / 删除：标签已变化，请重新确认`)
  await deleteRemoteTag(registry, tag, expectedDigest)
}
