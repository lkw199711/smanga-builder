import http from 'node:http'
import { statfs } from 'node:fs/promises'
import { Problem, run } from './process.mjs'
import { architecture, parseBuilder, selectBuilders } from './platforms.mjs'

export const productLabel = 'io.smanga.builder.kind=product'
export const testLabel = 'io.smanga.builder.kind=test'
const imageId = /^sha256:[a-f0-9]{64}$/
const containerId = /^[a-f0-9]{64}$/
export const dockerSocket = () => process.env.BUILDER_DOCKER_SOCKET || (process.platform === 'win32' ? '\\\\.\\pipe\\docker_engine' : '/var/run/docker.sock')
const dockerHost = () => process.platform === 'win32' ? `npipe://${dockerSocket().replaceAll('\\', '/')}` : `unix://${dockerSocket()}`

export function docker(args, options) {
  return run('docker', ['--host', dockerHost(), ...args], options)
}

function engineRequest(path) {
  return new Promise((resolve, reject) => {
    const req = http.get({ socketPath: dockerSocket(), path }, response => {
      response.setEncoding('utf8')
      let body = ''
      response.on('data', chunk => { body += chunk })
      response.on('error', reject)
      response.on('end', () => {
        try {
          const data = JSON.parse(body)
          if (response.statusCode >= 400) {
            throw new Problem(response.statusCode === 404 ? 404 : 502, data.message || 'Docker Engine 请求失败')
          }
          resolve(data)
        } catch (error) {
          reject(error)
        }
      })
    })
    req.setTimeout(60_000, () => req.destroy(new Error('Docker Engine 请求超时')))
    req.on('error', reject)
  })
}

let apiVersion
async function engine(path) {
  apiVersion ??= engineRequest('/version').then(({ ApiVersion, MinAPIVersion }) => {
    const latest = Number(ApiVersion?.match(/^1\.(\d+)$/)?.[1])
    const minimum = Number(MinAPIVersion?.match(/^1\.(\d+)$/)?.[1] || 0)
    // The disk-usage response used here is the v1.51 schema.
    const version = Math.min(51, latest)
    if (!Number.isInteger(version) || version < minimum) throw new Error('Docker Engine 未提供兼容的 API 版本')
    return `1.${version}`
  }).catch(error => {
    apiVersion = undefined
    throw error
  })
  return engineRequest(`/v${await apiVersion}${path}`)
}

async function inspectBuilder(builder, local, bootstrap) {
  try {
    const inspection = await docker(['buildx', 'inspect', ...(bootstrap ? ['--bootstrap'] : []), builder])
    const { driver, nodes } = parseBuilder(inspection)
    if (nodes.length !== 1 || !['docker', 'docker-container'].includes(driver)) {
      throw new Error('请为此平台配置仅含一个 Docker 节点的 builder')
    }
    const [node] = nodes
    const localEndpoint = builder === 'default' || ['default', dockerHost()].includes(node.endpoint)
    const details = localEndpoint ? local : await inspectNode(node.endpoint)
    return { ...node, builder, driver, os: details.OSType, arch: architecture(details.Architecture) }
  } catch (error) {
    return { builder, platforms: [], error: error.message }
  }
}

async function inspectNode(endpoint) {
  if (!endpoint || !/^[\w][\w.-]*$/.test(endpoint)) {
    throw new Error('请通过命名 Docker context 配置原生节点，以便校验实际架构')
  }
  const env = { ...process.env }
  delete env.DOCKER_HOST
  delete env.DOCKER_CONTEXT
  return JSON.parse(await run('docker', ['--context', endpoint, 'info', '--format', '{{json .}}'], { env }))
}

export async function host({ bootstrap = true } = {}) {
  const info = await engine('/info')
  const configured = {
    'linux/amd64': process.env.BUILDER_AMD64_BUILDER,
    'linux/arm64': process.env.BUILDER_ARM64_BUILDER,
  }
  const names = [...new Set(['default', ...Object.values(configured).filter(Boolean)])]
  const builders = await Promise.all(names.map(name => inspectBuilder(name, info, bootstrap)))
  const allowEmulation = process.env.BUILDER_ALLOW_EMULATION === '1'
  return {
    arch: architecture(info.Architecture), os: info.OSType, cpus: info.NCPU, memory: info.MemTotal,
    dockerRoot: info.DockerRootDir, builders, platforms: [...new Set(builders.flatMap(node => node.platforms))],
    routes: selectBuilders(builders, configured, allowEmulation), allowEmulation,
  }
}

function tags(image) {
  return (image.RepoTags || []).filter(tag => tag !== '<none>:<none>').sort()
}

function isKind(object, label) {
  return `io.smanga.builder.kind=${object?.Labels?.['io.smanga.builder.kind']}` === label
}

function isProduct(image, labels = image) {
  return isKind(labels, productLabel) || tags(image).some(tag => /^smanga-builder\/imported-(hub|acr)[:@]/.test(tag))
}

export async function managedImage(id) {
  if (!imageId.test(id)) throw new Problem(400, '无效的镜像 ID')
  const image = await engine(`/images/${id}/json`)
  if (!isProduct(image, image.Config)) throw new Problem(404, '未找到 Smanga 镜像')
  return image
}

const references = (containers, id) => containers.filter(container => container.ImageID === id)
  .map(container => ({ id: container.Id, name: container.Names[0]?.slice(1), state: container.State }))

let loadingInventory
export function inventory() {
  loadingInventory ??= loadInventory().finally(() => { loadingInventory = undefined })
  return loadingInventory
}

async function loadInventory() {
  const [usage, containers] = await Promise.all([engine('/system/df'), engine('/containers/json?all=1')])
  const details = new Map((usage.Images || []).map(image => [image.Id, image]))
  const products = [...details.values()].filter(image => isProduct(image))
  const images = await Promise.all(products.map(async image => {
    const full = await engine(`/images/${image.Id}/json`).catch(error => {
      if (error.status !== 404) throw error
    })
    if (!full) return null
    const shared = image.SharedSize >= 0 ? image.SharedSize : null
    const labels = full.Config.Labels || {}
    return {
      id: image.Id, tags: tags(full), version: labels['org.opencontainers.image.version'],
      arch: architecture(full.Architecture), os: full.Os, created: full.Created,
      frontend: labels['io.smanga.builder.frontend'], backend: labels['io.smanga.builder.backend'],
      size: image.Size, shared, unique: shared === null ? null : Math.max(0, image.Size - shared),
      references: references(containers, image.Id),
    }
  }))
  let disk = null
  if (process.env.BUILDER_DOCKER_DISK) {
    const stats = await statfs(process.env.BUILDER_DOCKER_DISK).catch(() => null)
    if (stats) disk = {
      total: stats.blocks * stats.bsize,
      used: (stats.blocks - stats.bfree) * stats.bsize,
      available: stats.bavail * stats.bsize,
    }
  }
  const cache = new Map((usage.BuildCache || []).map(entry => [entry.ID, entry]))
  return {
    images: images.filter(Boolean).sort((a, b) => b.created.localeCompare(a.created)),
    builderImages: [...details.values()].filter(image => isKind(image, 'io.smanga.builder.kind=builder')).flatMap(tags),
    disk, allImageBytes: usage.LayersSize >= 0 ? usage.LayersSize : null,
    cacheBytes: [...cache.values()].reduce((total, entry) => total + Math.max(0, entry.Size || 0), 0),
    tests: containers.filter(container => isKind(container, testLabel)).map(container => ({
      id: container.Id, name: container.Names[0]?.slice(1), imageId: container.ImageID,
      state: container.State, status: container.Status,
      port: container.Ports.find(port => port.PrivatePort === 9797 && port.Type === 'tcp' && port.PublicPort)?.PublicPort,
      bind: process.env.BUILDER_TEST_BIND || '127.0.0.1',
    })),
  }
}

async function assertUnused(id) {
  const containers = references(await engine('/containers/json?all=1'), id)
  if (containers.length) {
    throw new Problem(409, `镜像仍被容器引用，请先处理：${containers.map(item => item.name || item.id).join('、')}`)
  }
}

export async function removeProduct(id, request) {
  const image = await managedImage(id)
  const current = tags(image)
  if (request.mode === 'tag') {
    if (!current.includes(request.tag)) throw new Problem(409, '标签已变化，请刷新后重试')
    if (current.length === 1) {
      throw new Problem(409, '这是镜像的最后一个标签，请使用删除镜像')
    }
  } else if (request.mode !== 'image' || JSON.stringify(request.tags) !== JSON.stringify(current)) {
    throw new Problem(409, '镜像标签已变化，请重新确认')
  }
  await assertUnused(id)
  const targets = request.mode === 'tag' ? [request.tag] : current.length ? current : [id]
  for (const target of targets) {
    if (target !== id) {
      const currentTarget = await engine(`/images/${encodeURIComponent(target)}/json`)
      if (currentTarget.Id !== id) throw new Problem(409, `标签 ${target} 已指向其他镜像，请刷新后重试`)
    }
    await assertUnused(id)
    try {
      await docker(['image', 'rm', '--no-prune', target])
    } catch (error) {
      throw new Problem(409, error.message)
    }
  }
}

export async function startTest(id) {
  const [image, info, containers] = await Promise.all([
    managedImage(id), engine('/info'), engine('/containers/json?all=1'),
  ])
  if (image.Os !== info.OSType || architecture(image.Architecture) !== architecture(info.Architecture)) {
    throw new Problem(409, '镜像平台与 Docker 主机不兼容')
  }
  const existing = containers.find(item => item.ImageID === id && isKind(item, testLabel))
  if (existing) {
    if (existing.State !== 'running') await docker(['start', existing.Id])
    return existing.Id
  }
  const name = `smanga-test-${id.slice(7, 23)}`
  const binding = process.env.BUILDER_TEST_BIND || '127.0.0.1'
  const created = (await docker(['create', '--name', name, '--label', testLabel,
    '--publish', `${binding}::9797`, '--env', 'DB_TYPE=sqlite', '--env', 'WEB_PORT=9797',
    '--volume', '/data', id])).trim()
  await docker(['start', created])
  return created
}

export async function manageTest(id, action) {
  if (!containerId.test(id)) throw new Problem(400, '无效的测试容器 ID')
  const container = await engine(`/containers/${id}/json`)
  if (!isKind(container.Config, testLabel)) throw new Problem(404, '未找到测试容器')
  if (action === 'logs') {
    let output = ''
    await docker(['logs', '--tail', '200', id], { log: chunk => { output = (output + chunk).slice(-100_000) } })
    return output
  }
  if (action === 'stop') await docker(['stop', id])
  if (action === 'remove') {
    if (container.State.Running) throw new Problem(409, '请先停止测试容器')
    await docker(['rm', '--volumes', id])
  }
}
