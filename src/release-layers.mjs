import { lstat, readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import { sha256 } from './registry-metadata.mjs'

export const runtimeLabel = 'io.smanga.builder.runtime'
export const digest = value => `sha256:${sha256(value)}`
export class NonPortableOutput extends Error {}

async function files(directory, path, optional = false) {
  const filename = join(directory, path)
  const stat = await lstat(filename).catch(error => {
    if (optional && error.code === 'ENOENT') return null
    throw error
  })
  if (!stat) return []
  if (stat.isDirectory()) {
    const names = await readdir(filename)
    return (await Promise.all(names.sort().map(name => files(directory, `${path}/${name}`)))).flat()
  }
  if (!stat.isFile()) throw new Error(`不支持的文件类型 ${path}`)
  return [[path, await readFile(filename)]]
}

function releaseIndependentPackage(path, bytes) {
  if (!/^package(-lock)?\.json$/.test(path)) return bytes
  const json = JSON.parse(bytes)
  delete json.version
  if (json.packages?.['']) delete json.packages[''].version
  return Buffer.from(JSON.stringify(json))
}

export async function runtimeInputs({ frontend, backend }) {
  const groups = {
    '前端依赖': [frontend, ['package.json', 'package-lock.json', '.npmrc']],
    '后端依赖': [backend, ['package.json', 'package-lock.json', '.npmrc']],
    'Prisma schema 和迁移': [backend, ['prisma', 'prisma.config.ts', 'prisma.config.js']],
    '容器运行环境': [frontend, ['Dockerfile', 'docker', '.dockerignore']],
    '运行时模板': [backend, ['data-example/config/smanga.json', 'data-example/file']],
  }
  const results = await Promise.all(Object.entries(groups).map(async ([group, [directory, paths]]) => {
    const content = (await Promise.all(paths.map(path => files(directory, path, true)))).flat()
    return [group, sha256(JSON.stringify(content.map(([path, bytes]) =>
      [path, sha256(releaseIndependentPackage(path, bytes))])))]
  }))
  return Object.fromEntries(results)
}

function tarHeader(path, size) {
  const header = Buffer.alloc(512)
  let name = path, prefix = ''
  if (Buffer.byteLength(path) > 100) {
    const split = path.lastIndexOf('/')
    prefix = path.slice(0, split)
    name = path.slice(split + 1)
  }
  const field = (value, start, length) => {
    if (Buffer.byteLength(value) > length) throw new Error(`镜像路径过长：${path}`)
    header.write(value, start, length)
  }
  const number = (value, start, length) => field(value.toString(8).padStart(length - 1, '0') + '\0', start, length)
  field(name, 0, 100)
  field(prefix, 345, 155)
  number(0o644, 100, 8)
  number(0, 108, 8)
  number(0, 116, 8)
  number(size, 124, 12)
  number(0, 136, 12)
  header.fill(32, 148, 156)
  field('0', 156, 1)
  field('ustar\0', 257, 6)
  field('00', 263, 2)
  field(header.reduce((sum, byte) => sum + byte, 0).toString(8).padStart(6, '0') + '\0 ', 148, 8)
  return header
}

export async function portableLayer(directory, path, prefix, required) {
  const entries = await files(directory, path)
  if (!entries.some(([file]) => file === `${path}/${required}`)) throw new Error(`构建产物缺少 ${required}`)
  const tar = []
  for (const [file, bytes] of entries) {
    const name = file.slice(path.length + 1)
    const magic = bytes.subarray(0, 4).toString('hex')
    if (name.split('/').some(part => ['node_modules', '.git', '.prisma'].includes(part) || part.startsWith('.whiteout') || part.startsWith('.wh.'))
      || /\.(node|dll|so(?:\.\d+)*|exe|dylib|key|pem|pfx)$/i.test(name)
      || /(?:^|\/)\.env(?:\.|$)/.test(name) || magic === '7f454c46' || bytes.subarray(0, 2).toString() === 'MZ') {
      throw new NonPortableOutput(`编译产物含有快速构建不支持的文件：${file}`)
    }
    tar.push(tarHeader(`${prefix}/${name}`, bytes.length), bytes, Buffer.alloc((512 - bytes.length % 512) % 512))
  }
  const raw = Buffer.concat([...tar, Buffer.alloc(1024)])
  const bytes = gzipSync(raw)
  return { bytes, diff: digest(raw), descriptor: {
    digest: digest(bytes), mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip', size: bytes.length,
  } }
}

export function applicationLayerPositions(manifest, config) {
  const matches = { backend: [], frontend: [] }
  let position = 0
  for (const entry of config.history || []) {
    if (entry.empty_layer) continue
    if (/^COPY (?:\/smanga-adonis\/build \/app\/adonis|compiled smanga-adonis )/.test(entry.created_by)) matches.backend.push(position)
    if (/^COPY (?:(?:\.\/)?dist\/docker \/app\/smanga-website|\/src\/dist\/docker \/app\/smanga-website|compiled Smanga )/.test(entry.created_by)) matches.frontend.push(position)
    position++
  }
  return position === manifest.layers?.length && position === config.rootfs?.diff_ids?.length
    && matches.backend.length === 1 && matches.frontend.length === 1
    ? { backend: matches.backend[0], frontend: matches.frontend[0] } : null
}

export function replaceApplicationLayers(base, positions, layers, release) {
  const { manifest, config } = structuredClone(base)
  for (const name of ['backend', 'frontend']) {
    const previousMediaType = manifest.layers[positions[name]].mediaType
    manifest.layers[positions[name]] = { ...layers[name].descriptor,
      mediaType: previousMediaType.startsWith('application/vnd.docker.') ? 'application/vnd.docker.image.rootfs.diff.tar.gzip' : layers[name].descriptor.mediaType }
    config.rootfs.diff_ids[positions[name]] = layers[name].diff
  }
  Object.assign(config.config.Labels, release)
  const bytes = Buffer.from(JSON.stringify(config))
  manifest.config = { ...manifest.config, digest: digest(bytes), size: bytes.length }
  return { manifest, config: bytes }
}
