import { digest } from './release-layers.mjs'
import { digestPattern, registryBearer } from './registry-metadata.mjs'
import { Problem } from './process.mjs'
import { validateTag } from './registries.mjs'

export const ociIndex = 'application/vnd.oci.image.index.v1+json'
export const ociManifest = 'application/vnd.oci.image.manifest.v1+json'
const dockerManifest = 'application/vnd.docker.distribution.manifest.v2+json'
const accept = [ociIndex, ociManifest, 'application/vnd.docker.distribution.manifest.list.v2+json', dockerManifest].join(', ')

export function releaseRegistry(registry) {
  if (registry?.id !== 'acr' || !registry.username || !registry.password) throw new Error('请先配置阿里云 ACR 发布凭证')
  const origin = `https://${registry.host}`
  const root = `/v2/${registry.namespace}/${registry.image}`
  let authorization = `Basic ${Buffer.from(`${registry.username}:${registry.password}`).toString('base64')}`

  async function request(input, options = {}) {
    const url = new URL(input, origin)
    if (url.origin !== origin || url.username || url.password) throw new Error('仓库返回的上传地址不在已配置的 ACR 主机上')
    const send = () => fetch(url, {
      ...options, redirect: 'manual', signal: AbortSignal.timeout(180_000),
      headers: { Accept: accept, ...options.headers, Authorization: authorization },
    })
    let response = await send()
    if (response.status === 401) {
      const challenge = response.headers.get('www-authenticate') || ''
      await response.body?.cancel()
      authorization = await registryBearer(registry, challenge, '阿里云 ACR 发布')
      response = await send()
    }
    return response
  }

  function checked(response, expected, operation) {
    if (!expected.includes(response.status)) throw new Problem(response.status, `${operation}：ACR 返回 HTTP ${response.status}`)
    return response
  }

  async function manifest(reference) {
    const pinned = digestPattern.test(reference)
    if (!pinned) validateTag(reference)
    const response = await request(`${root}/manifests/${reference}`)
    if (response.status === 404 && !pinned) return null
    const bytes = Buffer.from(await checked(response, [200], `读取镜像 ${reference}`).arrayBuffer())
    const checksum = digest(bytes)
    if (pinned && checksum !== reference) throw new Error('ACR 返回的镜像清单摘要不匹配')
    const manifest = JSON.parse(bytes)
    const mediaType = manifest.mediaType || response.headers.get('content-type')?.split(';')[0]
    return { manifest, digest: checksum, size: bytes.length, mediaType }
  }

  async function listBaselines(after) {
    const query = new URLSearchParams({ n: '50' })
    if (after) query.set('last', validateTag(after))
    const response = checked(await request(`${root}/tags/list?${query}`), [200], '读取基线标签')
    const { tags } = await response.json()
    if (tags != null && (!Array.isArray(tags) || tags.some(tag => typeof tag !== 'string'))) {
      throw new Problem(502, 'ACR 返回的标签列表格式无效')
    }
    const next = response.headers.get('link')?.match(/<([^>]+)>\s*;\s*rel="?next"?/i)?.[1]
    const cursor = next ? new URL(next, origin).searchParams.get('last') : null
    return { tags: tags || [], next: cursor === after ? null : cursor }
  }

  async function readBlob(checksum) {
    if (!digestPattern.test(checksum)) throw new Error('无效的镜像层摘要')
    let result = await request(`${root}/blobs/${checksum}`)
    if ([301, 302, 303, 307, 308].includes(result.status)) {
      const location = new URL(result.headers.get('location'), origin)
      if (location.protocol !== 'https:' || location.username || location.password) throw new Error('ACR 返回无效的镜像层下载地址')
      // Object storage URLs are presigned. Never forward the repository credential.
      await result.body?.cancel()
      result = await fetch(location, { redirect: 'error', signal: AbortSignal.timeout(180_000) })
    }
    const bytes = Buffer.from(await checked(result, [200], '读取镜像层').arrayBuffer())
    if (digest(bytes) !== checksum) throw new Error('镜像层摘要校验失败')
    return bytes
  }

  async function uploadBlob(bytes) {
    const checksum = digest(bytes)
    const existing = await request(`${root}/blobs/${checksum}`, { method: 'HEAD' })
    if ([200, 307].includes(existing.status)) return
    checked(existing, [404], '检查镜像层')
    const upload = checked(await request(`${root}/blobs/uploads/`, { method: 'POST' }), [202], '创建镜像层上传')
    const location = new URL(upload.headers.get('location'), origin)
    if (location.protocol === 'http:' && location.hostname === registry.host) location.protocol = 'https:'
    location.searchParams.set('digest', checksum)
    checked(await request(location, {
      method: 'PUT', headers: { 'Content-Type': 'application/octet-stream' }, body: bytes,
    }), [201], '上传镜像层')
  }

  async function put(tag, image, mediaType) {
    validateTag(tag)
    const bytes = Buffer.from(JSON.stringify(image))
    const existing = await manifest(tag)
    if (existing?.digest === digest(bytes)) return existing
    if (existing) throw new Problem(409, `标签 ${tag} 已存在，拒绝覆盖`)
    checked(await request(`${root}/manifests/${tag}`, {
      method: 'PUT', headers: { 'Content-Type': mediaType, 'If-None-Match': '*' }, body: bytes,
    }), [201], `发布 ${tag}`)
    const published = await manifest(tag)
    if (published?.digest !== digest(bytes)) throw new Error(`发布后摘要不匹配：${tag}`)
    return published
  }

  async function image(ref) {
    const result = await manifest(ref)
    if (!result || ![ociManifest, dockerManifest].includes(result.mediaType) || !result.manifest.config?.digest) return null
    const config = JSON.parse(await readBlob(result.manifest.config.digest))
    return { ...result, config }
  }

  return { manifest, image, uploadBlob, put, listBaselines }
}
