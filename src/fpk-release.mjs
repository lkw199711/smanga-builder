import { constants } from 'node:fs'
import { access, copyFile, cp, lstat, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { gunzipSync, gzipSync } from 'node:zlib'
import { sha256 } from './registry-metadata.mjs'
import { run } from './process.mjs'

export function releaseFpkConfig(environment = process.env) {
  const config = {
    template: resolve(environment.BUILDER_FPK_TEMPLATE || '../smanga-fnos'),
    key: environment.BUILDER_FPK_KEY && resolve(environment.BUILDER_FPK_KEY),
    certificate: environment.BUILDER_FPK_CERT && resolve(environment.BUILDER_FPK_CERT),
    fnpack: environment.BUILDER_FNPACK
      ? resolve(environment.BUILDER_FNPACK) : process.platform === 'win32' ? 'fnpack.exe' : 'fnpack',
    output: resolve(environment.BUILDER_FPK_OUTPUT || 'data/releases'),
  }
  if (!config.key || !config.certificate) throw new Error('请配置 BUILDER_FPK_KEY 和 BUILDER_FPK_CERT 签名文件路径')
  return config
}

function tarEntries(bytes) {
  const entries = new Map()
  let offset = 0
  while (offset + 512 <= bytes.length && bytes[offset]) {
    const header = bytes.subarray(offset, offset + 512)
    const name = header.toString('utf8', 0, 100).split('\0')[0].replace(/^\.\//, '')
    const size = Number.parseInt(header.toString('ascii', 124, 136), 8)
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > bytes.length || entries.has(name)) {
      throw new Error('FPK 归档格式无效')
    }
    entries.set(name, { header, body: bytes.subarray(offset + 512, offset + 512 + size) })
    offset += 512 + Math.ceil(size / 512) * 512
  }
  return entries
}

export function fixFpkScriptModes(packageBytes, scripts) {
  const gzip = packageBytes[0] === 0x1f && packageBytes[1] === 0x8b
  const tar = gzip ? gunzipSync(packageBytes) : Buffer.from(packageBytes)
  const entries = tarEntries(tar)
  const metadata = entries.get('META-INF/checksums.json')
  if (!metadata || !entries.has('META-INF/signature.json') || !entries.has('META-INF/developer.crt')) {
    throw new Error('fnpack 没有生成签名 FPK')
  }
  for (const file of JSON.parse(metadata.body).files) {
    const entry = entries.get(file.path)
    if (!entry || sha256(entry.body) !== file.sha256) throw new Error(`FPK 校验和不匹配：${file.path}`)
  }
  for (const script of scripts) {
    const entry = entries.get(`cmd/${script}`)
    if (!entry || !entry.body.toString('utf8').startsWith('#!') || entry.body.includes(13)) {
      throw new Error(`FPK 生命周期脚本无效：${script}`)
    }
    // Windows fnpack records 0666; change only the tar header, never the signed file bytes.
    const { header } = entry
    header.write('0000755\0', 100, 8, 'ascii')
    header.fill(32, 148, 156)
    const checksum = header.reduce((sum, byte) => sum + byte, 0)
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
  }
  return gzip ? gzipSync(tar) : tar
}

function replaceOne(text, pattern, replacement, field) {
  if ([...text.matchAll(pattern)].length !== 1) throw new Error(`飞牛模板需要恰好一个 ${field}`)
  return text.replace(pattern, replacement)
}

export function replaceSmangaImage(compose, image) {
  const lines = compose.split(/(?<=\n)/)
  const services = lines.findIndex(line => /^services:[ \t]*(?:#.*)?\r?\n?$/.test(line))
  if (services < 0) throw new Error('飞牛模板缺少 Compose services')
  const indentation = line => line.match(/^[ \t]*/)[0].length
  const meaningful = line => !/^[ \t]*(?:#|\r?$)/.test(line)
  const boundary = (start, depth) => {
    const end = lines.findIndex((line, index) => index > start && meaningful(line) && indentation(line) <= depth)
    return end < 0 ? lines.length : end
  }
  const end = boundary(services, 0)
  const firstService = lines.findIndex((line, index) => index > services && index < end && meaningful(line))
  if (firstService < 0) throw new Error('飞牛模板缺少 Smanga 服务')
  const depth = indentation(lines[firstService])
  const matches = []
  for (let index = firstService; index < end; index++) {
    if (indentation(lines[index]) === depth && /^[ \t]+smanga:[ \t]*(?:#.*)?\r?\n?$/.test(lines[index])) matches.push(index)
  }
  if (matches.length !== 1) throw new Error('飞牛模板需要恰好一个 Smanga 服务')
  const start = matches[0]
  const stop = boundary(start, depth)
  const properties = lines.slice(start + 1, stop).filter(meaningful)
  const propertyDepth = Math.min(...properties.map(indentation))
  const images = lines.slice(start + 1, stop).flatMap((line, index) =>
    indentation(line) === propertyDepth && /^[ \t]+image:/.test(line) ? [index + start + 1] : [])
  if (images.length !== 1) throw new Error('飞牛模板需要恰好一个 Smanga 镜像字段')
  lines[images[0]] = lines[images[0]].replace(/^([ \t]+image:[ \t]*)[^\r\n]*/, (_, prefix) => `${prefix}${image}`)
  return lines.join('')
}

export async function prepareFpk(workspace, config, version, image) {
  if (!/^\d+\.\d+\.\d+$/.test(version)) throw new Error('飞牛发布需要三段式数字版本号')
  await Promise.all([access(config.key), access(config.certificate)])
  const directory = join(workspace, 'fpk')
  await mkdir(directory)
  for (const name of ['app', 'cmd', 'config', 'wizard', 'manifest', 'ICON.PNG', 'ICON_256.PNG']) {
    await cp(join(config.template, name), join(directory, name), {
      recursive: true, filter: async path => {
        if (/^(?:\.DS_Store|\.env(?:\..*)?|.*\.(?:fpk|key|crt|pem|pfx))$/i.test(basename(path))) return false
        if ((await lstat(path)).isSymbolicLink()) throw new Error('飞牛打包模板不支持符号链接')
        return true
      },
    }).catch(error => {
      if (error.code !== 'ENOENT' || name !== 'wizard') throw error
    })
  }
  const manifest = join(directory, 'manifest')
  const original = (await readFile(manifest, 'utf8')).replaceAll('\r\n', '\n')
  const app = /^appname\s*=\s*([a-zA-Z0-9][a-zA-Z0-9._-]*)[ \t]*$/m.exec(original)?.[1]
  if (!app) throw new Error('飞牛模板缺少有效的 appname')
  const updated = replaceOne(original, /^version[ \t]*=.*$/gm, `version=${version}`, 'version')
  await writeFile(manifest, replaceOne(updated, /^platform[ \t]*=.*$/gm, 'platform=all', 'platform'))
  const compose = join(directory, 'app', 'docker', 'docker-compose.yaml')
  await writeFile(compose, replaceSmangaImage(await readFile(compose, 'utf8'), image))
  for (const entry of await readdir(join(directory, 'app'), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith('.sh')) continue
    const file = join(entry.parentPath, entry.name)
    await writeFile(file, (await readFile(file, 'utf8')).replaceAll('\r\n', '\n'))
  }
  const scripts = (await readdir(join(directory, 'cmd'), { withFileTypes: true })).filter(entry => entry.isFile()).map(entry => entry.name)
  for (const script of scripts) {
    const file = join(directory, 'cmd', script)
    await writeFile(file, (await readFile(file, 'utf8')).replaceAll('\r\n', '\n'), { mode: 0o755 })
  }
  if (!scripts.includes('main')) throw new Error('飞牛模板缺少 cmd/main')
  return { directory, app, scripts }
}

export async function signReleaseFpk(workspace, config, version, prepared, log) {
  await run(config.fnpack, ['build', '-d', prepared.directory, '--key', config.key, '--cert', config.certificate],
    { cwd: workspace, log, timeout: 120_000 })
  const source = join(workspace, `${prepared.app}.fpk`)
  const bytes = fixFpkScriptModes(await readFile(source), prepared.scripts)
  await writeFile(source, bytes)
  await mkdir(config.output, { recursive: true })
  const target = join(config.output, `${prepared.app}-${version}.fpk`)
  await copyFile(source, target, constants.COPYFILE_EXCL)
  return target
}
