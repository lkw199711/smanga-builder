import { setTimeout as pause } from 'node:timers/promises'
import { basePlatform, dualPlatform, platforms } from './platforms.mjs'
import { Problem } from './process.mjs'
import { digestPattern, indexWritePolicy, putRegistryIndex, sha256 } from './registry-metadata.mjs'
import { inspectReference, validateTag } from './registries.mjs'

const shaPattern = /^[a-f0-9]{40}$/
const operations = { inspect: inspectReference, write: putRegistryIndex, policy: indexWritePolicy, pause }
const mediaTypes = ['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json']

export function indexInput(input) {
  const { tag, amd64, arm64 } = input
  validateTag(tag)
  for (const source of [amd64, arm64]) {
    if (typeof source !== 'string' || !source) throw new Problem(400, '请分别填写 AMD64 和 ARM64 的来源标签或 digest')
    if (!digestPattern.test(source)) validateTag(source)
  }
  return { tag, amd64, arm64 }
}

async function sourceFor(registry, platform, reference, tag, inspect) {
  try {
    const input = await inspect(registry, reference)
    let source = input
    if (input.kind === 'index') {
      const choices = [...new Set(input.platforms.filter(item => basePlatform(item.platform) === platform).map(item => item.digest))]
      if (!choices.length) throw new Problem(409, `${registry.name} 的 ${reference} 缺少 ${platform}，目标版本 ${tag}`)
      if (choices.length > 1) throw new Problem(409, `${registry.name} 的 ${reference} 含多个 ${platform} 产物，请填写其中一个 digest`)
      source = await inspect(registry, choices[0])
    }
    const actual = source.platforms[0]?.platform
    if (source.kind !== 'image' || basePlatform(actual) !== platform || !digestPattern.test(source.digest)) {
      throw new Problem(409, `${registry.name} 的 ${reference} 平台与 ${platform} 不符，实际为 ${actual || '未知'}`)
    }
    if (!mediaTypes.includes(source.mediaType) || !Number.isSafeInteger(source.size) || source.size < 1) {
      throw new Problem(409, `${registry.name} 的 ${reference} 未提供受支持的镜像清单描述`)
    }
    return {
      platform, actualPlatform: actual, reference, digest: source.digest, mediaType: source.mediaType, size: source.size,
      version: source.version || null,
      frontend: shaPattern.test(source.frontend) ? source.frontend : null,
      backend: shaPattern.test(source.backend) ? source.backend : null,
    }
  } catch (error) {
    if (error.status === 404) throw new Problem(404, `${registry.name} 缺少目标版本 ${tag} 的 ${platform} 镜像，预期来源 ${reference}`)
    throw error
  }
}

function matchesIndex(index, sources) {
  return index?.kind === 'index' && index.platforms.length === platforms.length
    && sources.every(source => index.platforms.some(item => basePlatform(item.platform) === source.platform && item.digest === source.digest))
}

export async function previewIndex(registry, input, { inspect, policy } = operations) {
  const request = indexInput(input)
  if (!registry.username) throw new Problem(409, `${registry.name} 尚未配置发布凭证`)
  const [amd64, arm64, current] = await Promise.all([
    sourceFor(registry, platforms[0], request.amd64, request.tag, inspect),
    sourceFor(registry, platforms[1], request.arm64, request.tag, inspect),
    inspect(registry, request.tag).catch(error => {
      if (error.status === 404) return null
      throw error
    }),
  ])
  for (const [field, label] of [['frontend', '前端提交'], ['backend', '后端提交'], ['version', 'Smanga 版本']]) {
    if (amd64[field] && arm64[field] && amd64[field] !== arm64[field]) {
      throw new Problem(409, `${registry.name} / ${label}不一致：AMD64 ${amd64[field]}，ARM64 ${arm64[field]}`)
    }
  }
  const sources = [amd64, arm64]
  const commitsVerified = sources.every(source => source.frontend && source.backend)
  const previous = current ? { digest: current.digest, kind: current.kind, platforms: current.platforms } : null
  const alreadyMatches = matchesIndex(current, sources)
  const writePolicy = alreadyMatches ? 'matches' : await policy?.(registry, request.tag, Boolean(current)) || 'unchecked'
  const snapshot = {
    registry: registry.id, repository: registry.repository, ...request, sources, previous,
  }
  return { ...snapshot, commitsVerified, writePolicy, confirmation: sha256(JSON.stringify(snapshot)) }
}

export async function publishIndex(registry, input, tools = operations) {
  const preview = await previewIndex(registry, input, tools)
  if (preview.confirmation !== input.confirmation) {
    throw new Problem(409, `${registry.name} / 来源或目标标签已变化，请重新预检`)
  }
  const result = {
    platform: dualPlatform, sources: preview.sources, previousDigest: preview.previous?.digest || null,
    ref: `${registry.repository}:${preview.tag}`,
  }
  if (preview.writePolicy === 'matches') return { ...result, digest: preview.previous.digest }
  await tools.write(registry, preview.tag, preview.sources)
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt) await tools.pause(750 * attempt)
    const current = await tools.inspect(registry, preview.tag).catch(() => null)
    if (matchesIndex(current, preview.sources)) return { ...result, digest: current.digest }
  }
  throw new Problem(502, `${registry.name} / 索引已提交，但复查未看到确认的两个平台与 digest，请先刷新远程标签核实`)
}
