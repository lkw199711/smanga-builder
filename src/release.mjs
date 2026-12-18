import { randomUUID } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { dirname, join, resolve } from 'node:path'
import { loadEnvFile } from 'node:process'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { docker } from './docker.mjs'
import { prepareFpk, releaseFpkConfig, signReleaseFpk } from './fpk-release.mjs'
import { buildProduct } from './jobs.mjs'
import { dualPlatform, platforms } from './platforms.mjs'
import { Problem, run } from './process.mjs'
import { loadRegistries, validateTag } from './registries.mjs'
import { digestPattern } from './registry-metadata.mjs'
import { applicationLayerPositions, digest, NonPortableOutput, portableLayer, replaceApplicationLayers, runtimeInputs, runtimeLabel } from './release-layers.mjs'
import { ociIndex, releaseRegistry } from './release-registry.mjs'
import { exportSource, packageVersion, validateRef, validateRepository } from './source.mjs'

const frontendLabel = 'io.smanga.builder.frontend'
const backendLabel = 'io.smanga.builder.backend'
const versionLabel = 'org.opencontainers.image.version'
const gitSha = /^[a-f0-9]{40}$/

async function waitAll(work) {
  const results = await Promise.allSettled(work)
  const failure = results.find(result => result.status === 'rejected')
  if (failure) throw failure.reason
  return results.map(result => result.value)
}

async function readPair(client, reference) {
  const index = await client.manifest(reference)
  if (!Array.isArray(index?.manifest.manifests)) return null
  const targets = platforms.map(platform => index.manifest.manifests.filter(item =>
    `${item.platform?.os}/${item.platform?.architecture}` === platform))
  if (targets.some(matches => matches.length !== 1)) return null
  const images = await Promise.all(targets.map(async ([entry]) => {
    const image = await client.image(entry.digest)
    if (image?.config.os !== entry.platform.os || image.config.architecture !== entry.platform.architecture) {
      throw new Error('镜像平台与阿里云索引不一致')
    }
    return { ...image, platform: entry.platform }
  }))
  return { ...index, images }
}

const hasLabels = (image, labels) => Object.entries(labels).every(([key, value]) => image?.config.config?.Labels?.[key] === value)

async function selectBaseline(client, reference, repositories, workspace, currentInputs) {
  const base = await readPair(client, reference)
  if (!base) return { reason: '基线缺少唯一的 AMD64 和 ARM64 产物' }
  const positions = base.images.map(image => applicationLayerPositions(image.manifest, image.config))
  if (positions.some(position => !position)) return { reason: '基线无法识别独立的前后端文件层' }
  const recorded = base.images.map(image => image.config.config?.Labels?.[runtimeLabel])
  const runtime = digest(JSON.stringify(currentInputs))
  if (recorded[0] && recorded.every(value => value === runtime)) return { base, positions }
  if (recorded.some(Boolean)) return { reason: '依赖、Prisma 或容器运行环境的指纹发生变化' }

  const oldLabels = base.images[0].config.config?.Labels || {}
  const frontendRef = oldLabels[frontendLabel]
  const backendRef = oldLabels[backendLabel]
  if (!gitSha.test(frontendRef) || !gitSha.test(backendRef)
    || base.images.some(image => !hasLabels(image, { [frontendLabel]: frontendRef, [backendLabel]: backendRef }))) {
    return { reason: '旧基线缺少两个平台一致的前后端提交' }
  }
  const oldSources = await exportPair(repositories, workspace, { frontend: frontendRef, backend: backendRef }, 'baseline')
    .catch(() => null)
  if (!oldSources) return { reason: '无法读取旧基线对应的源码' }
  const previous = await runtimeInputs(oldSources)
  const changes = Object.keys(currentInputs).filter(group => currentInputs[group] !== previous[group])
  return changes.length ? { reason: changes.join('、') + '发生变化' } : { base, positions }
}

async function exportPair(repositories, workspace, refs, prefix) {
  const sources = {}
  await waitAll(['frontend', 'backend'].map(async name => {
    sources[name] = await exportSource(repositories[name], refs[name], workspace, `${prefix}-${name}`, commit => {
      sources[`${name}Sha`] = commit
    })
  }))
  return sources
}

async function compile(sources, log) {
  const npm = process.env.npm_execpath || (process.platform === 'win32'
    ? join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js') : null)
  const env = { ...process.env }
  delete env.BUILDER_PASSWORD
  const npmRun = (cwd, args) => npm
    ? run(process.execPath, [npm, ...args], { cwd, env, log, timeout: 0 })
    : run('npm', args, { cwd, env, log, timeout: 0 })
  log('[安装前后端构建依赖]\n')
  await waitAll(['frontend', 'backend'].map(name => npmRun(sources[name], ['ci', '--no-audit', '--no-fund'])))
  log('[编译前后端]\n')
  await waitAll([
    npmRun(sources.frontend, ['run', 'build-docker']),
    npmRun(sources.backend, ['run', 'build']),
  ])
  const [frontend, backend] = await Promise.all([
    portableLayer(sources.frontend, 'dist/docker', 'app/smanga-website', 'index.html'),
    portableLayer(sources.backend, 'build', 'app/adonis', 'bin/server.js'),
  ])
  return { frontend, backend }
}

async function publishFast(client, selection, sources, labels, version, log, recordOutput = () => {}) {
  const layers = await compile(sources, log)
  log('[上传前后端应用层到 ACR]\n')
  await waitAll(Object.values(layers).map(layer => client.uploadBlob(layer.bytes)))
  return waitAll(selection.base.images.map(async (image, index) => {
    const tag = `${version}-${image.platform.architecture}`
    recordOutput(index, { status: 'running', tag })
    try {
      const patched = replaceApplicationLayers(image, selection.positions[index], layers, labels)
      await client.uploadBlob(patched.config)
      const published = await client.put(tag, patched.manifest, image.mediaType)
      recordOutput(index, { status: 'succeeded', tag, digest: published.digest })
      log(`[ACR] ${tag} @ ${published.digest}\n`)
      return { ...published, platform: image.platform }
    } catch (error) {
      recordOutput(index, { status: 'failed', tag, error: error.message })
      throw error
    }
  }))
}

export function validateBaseline(reference) {
  return typeof reference === 'string' && digestPattern.test(reference) ? reference : validateTag(reference)
}

async function releaseInputs(repositories, workspace, refs) {
  const sources = await exportPair(repositories, workspace, refs, 'release')
  const version = await packageVersion(sources.frontend)
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('发布需要三段式数字版本号')
  const inputs = await runtimeInputs(sources)
  const labels = {
    [versionLabel]: version, [frontendLabel]: sources.frontendSha, [backendLabel]: sources.backendSha,
    [runtimeLabel]: digest(JSON.stringify(inputs)), 'io.smanga.builder.kind': 'product',
  }
  return { sources, version, inputs, labels }
}

function publishReleaseIndex(client, version, images) {
  return client.put(version, { schemaVersion: 2, mediaType: ociIndex, manifests: images.map(image => ({
    mediaType: image.mediaType, digest: image.digest, size: image.size, platform: image.platform,
  })) }, ociIndex)
}

export async function buildFastProduct(job, workspace, repositories, log, record, registry) {
  const client = releaseRegistry(registry)
  log(`[读取源码] 前端 ${job.frontendRef} / 后端 ${job.backendRef}\n`)
  const { sources, version, inputs, labels } = await releaseInputs(repositories, workspace, {
    frontend: job.frontendRef, backend: job.backendRef,
  })
  record({ version, frontendSha: sources.frontendSha, backendSha: sources.backendSha })
  if (await client.manifest(version)) throw new Error(`ACR 版本 ${version} 已存在，拒绝覆盖`)

  log(`[核对基线] ${job.baseline}\n`)
  const selection = await selectBaseline(client, job.baseline, repositories, workspace, inputs)
  if (!selection.base) throw new Error(`无法快速构建：${selection.reason}。请选择兼容基线，或使用完整构建。`)
  record({ baselineDigest: selection.base.digest })
  log(`[快速构建] 复用基线 ${selection.base.digest}\n`)
  const outputs = platforms.map(platform => ({ platform, status: 'queued' }))
  const images = await publishFast(client, selection, sources, labels, version, log, (index, { tag, ...fields }) => {
    outputs[index] = { ...outputs[index], ...fields, tag: `${registry.repository}:${tag}` }
    record({ outputs: [...outputs] })
  })
  const index = await publishReleaseIndex(client, version, images)
  const published = await readPair(client, version)
  if (published?.digest !== index.digest || !published.images.every(image => hasLabels(image, labels))) {
    throw new Error('无法核对 ACR 上已发布的索引和两个平台的构建提交')
  }
  const tag = `${registry.repository}:${version}`
  log(`[ACR 发布完成] ${tag} @ ${index.digest}\n`)
  return { tag, digest: index.digest }
}

async function publishFull(client, registry, sources, workspace, labels, version, options, log) {
  const job = {
    id: randomUUID(), platform: dualPlatform, allowEmulation: options['allow-emulation'],
    frontendSha: sources.frontendSha, backendSha: sources.backendSha, runtime: labels[runtimeLabel],
  }
  try {
    await buildProduct(job, workspace, null, log, changes => Object.assign(job, changes), sources)
  } catch (error) {
    throw new Error(`Buildx 完整构建失败，请检查 Docker 和双架构 Linux 节点：${error.message}`)
  }
  const configDir = join(workspace, 'docker-auth')
  await mkdir(configDir)
  await writeFile(join(configDir, 'config.json'), JSON.stringify({ auths: {
    [registry.host]: { auth: Buffer.from(`${registry.username}:${registry.password}`).toString('base64') },
  } }), { mode: 0o600 })
  const images = []
  for (const output of job.outputs) {
    const arch = output.platform.split('/')[1]
    const tag = `${version}-${arch}`
    const existing = await client.manifest(tag)
    let published = existing && await client.image(existing.digest)
    if (!existing) {
      const ref = `${registry.repository}:${tag}`
      await docker(['tag', output.imageId, ref])
      await docker(['--config', configDir, 'push', ref], { log, timeout: 0 })
      published = await client.image(tag)
    }
    if (!hasLabels(published, labels) || published.config.os !== 'linux' || published.config.architecture !== arch) {
      throw new Error(`无法核对发布后的镜像 ${tag}`)
    }
    images.push({ ...published, platform: { os: 'linux', architecture: arch, variant: published.config.variant } })
  }
  return images
}

async function release(options) {
  const repositories = {
    frontend: validateRepository(process.env.SMANGA_FRONTEND_REPO || 'https://github.com/lkw199711/smanga.git'),
    backend: validateRepository(process.env.SMANGA_BACKEND_REPO || 'https://github.com/lkw199711/smanga-adonis.git'),
  }
  const refs = { frontend: validateRef(options.frontend), backend: validateRef(options.backend) }
  const registry = (await loadRegistries(resolve(process.env.BUILDER_REGISTRIES_FILE || 'secrets/registries.json'))).acr
  const client = releaseRegistry(registry)
  const output = text => process.stdout.write(text)
  const data = resolve(process.env.BUILDER_DATA_DIR || 'data')
  await mkdir(data, { recursive: true })
  const workspace = await mkdtemp(join(data, 'release-'))
  try {
    const { sources, version, inputs, labels } = await releaseInputs(repositories, workspace, refs)
    const existing = await client.manifest(version)
    if (existing && !options['fpk-only'] && !options.plan) throw new Error(`版本 ${version} 已存在；仅重打签名包可用 --fpk-only`)
    const baseline = options['fpk-only'] || options.full || !options.baseline
      ? { reason: '未选择基线或已指定完整构建' }
      : await selectBaseline(client, validateBaseline(options.baseline),
        repositories, workspace, inputs)
    if (options.plan) {
      output(JSON.stringify({ version, frontend: sources.frontendSha, backend: sources.backendSha, baseline: options.baseline,
        mode: options['fpk-only'] ? 'fpk-only' : baseline.base ? 'fast' : 'buildx', reason: baseline.reason }, null, 2) + '\n')
      return
    }
    const fpk = releaseFpkConfig()
    const prepared = await prepareFpk(workspace, fpk, version, `${registry.repository}:${version}`)
    if (!options['fpk-only']) {
      output(baseline.base ? `[快速构建] 复用基线 ${baseline.base.digest}\n` : `[Buildx] ${baseline.reason}\n`)
      const full = () => publishFull(client, registry, sources, workspace, labels, version, options, output)
      const images = baseline.base ? await publishFast(client, baseline, sources, labels, version, output).catch(error => {
        if (!(error instanceof NonPortableOutput)) throw error
        output(`[Buildx] ${error.message}\n`)
        return full()
      }) : await full()
      await publishReleaseIndex(client, version, images)
    }
    const published = await readPair(client, version)
    if (!published?.images.every(image => hasLabels(image, labels))) throw new Error('无法核对发布版本的两个平台与构建提交，停止签名')
    output(`[ACR] ${registry.repository}:${version} @ ${published.digest}\n`)
    output(`[FPK] ${await signReleaseFpk(workspace, fpk, version, prepared, output)}\n`)
  } finally {
    await rm(workspace, { recursive: true, force: true })
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) try {
  try { loadEnvFile() } catch (error) { if (error.code !== 'ENOENT') throw error }
  const { values } = parseArgs({ options: {
    baseline: { type: 'string' },
    frontend: { type: 'string', default: 'HEAD' },
    backend: { type: 'string', default: 'HEAD' },
    full: { type: 'boolean' },
    plan: { type: 'boolean' },
    help: { type: 'boolean', short: 'h' },
    'fpk-only': { type: 'boolean' },
    'allow-emulation': { type: 'boolean' },
  } })
  if (values.help) {
    console.log('npm run release -- --frontend <ref> --backend <ref> [--baseline <tag-or-digest> | --full] [--plan | --fpk-only] [--allow-emulation]')
  } else {
    if (values.baseline && values.full) throw new Error('请在 --baseline 和 --full 中选择一个')
    await release(values)
  }
} catch (error) {
  console.error(error.message)
  process.exitCode = 1
}
