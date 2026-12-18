import assert from 'node:assert/strict'
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import test from 'node:test'
import { gunzipSync } from 'node:zlib'
import { prepareFpk } from '../src/fpk-release.mjs'
import { run } from '../src/process.mjs'
import { buildFastProduct } from '../src/release.mjs'
import { applicationLayerPositions, digest, portableLayer, replaceApplicationLayers, runtimeInputs, runtimeLabel } from '../src/release-layers.mjs'
import { ociIndex, ociManifest, releaseRegistry } from '../src/release-registry.mjs'

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'smanga-release-test-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  const write = async (path, body) => {
    const target = join(directory, path)
    await mkdir(dirname(target), { recursive: true })
    await writeFile(target, body)
    return target
  }
  return { directory, write }
}

test('runtime fingerprint ignores release numbers and changes for Prisma, dependencies and Docker scripts', async t => {
  const { directory, write } = await fixture(t)
  await write('frontend/package.json', '{"version":"4.3.42","dependencies":{"vue":"3"}}')
  await write('frontend/Dockerfile', 'FROM node:22')
  await write('backend/package.json', '{"version":"3.8.8","dependencies":{"prisma":"6"}}')
  const lock = version => JSON.stringify({ version, packages: { '': { version, dependencies: { prisma: '6' } } } })
  await write('backend/package-lock.json', lock('3.8.8'))
  await write('backend/prisma/schema.prisma', 'model Sample {}')
  const sources = { frontend: join(directory, 'frontend'), backend: join(directory, 'backend') }
  const stable = await runtimeInputs(sources)
  await write('frontend/package.json', '{"version":"4.3.43","dependencies":{"vue":"3"}}')
  await write('backend/package-lock.json', lock('3.8.9'))
  assert.deepEqual(await runtimeInputs(sources), stable)
  await write('backend/prisma/schema.prisma', 'model Sample { id Int @id }')
  await write('backend/package.json', '{"version":"3.8.8","dependencies":{"prisma":"7"}}')
  await write('frontend/docker/etc/init', 'npm run init')
  const changed = await runtimeInputs(sources)
  assert.deepEqual(Object.keys(stable).filter(key => stable[key] !== changed[key]),
    ['后端依赖', 'Prisma schema 和迁移', '容器运行环境'])
})

test('fast build replaces only the known application layers and refuses native dependencies', async t => {
  const { directory, write } = await fixture(t)
  await write('build/bin/server.js', 'console.log("test")')
  await write('dist/docker/index.html', '<title>Smanga</title>')
  const backend = await portableLayer(directory, 'build', 'app/adonis', 'bin/server.js')
  const frontend = await portableLayer(directory, 'dist/docker', 'app/smanga-website', 'index.html')
  assert.equal(digest(gunzipSync(backend.bytes)), backend.diff)
  const base = {
    manifest: { config: {}, layers: ['system', 'api', 'web', 'native'].map(value => ({
      digest: digest(value), mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip',
    })) },
    config: { architecture: 'arm64', config: { Labels: {} }, rootfs: { diff_ids: ['system', 'api', 'web', 'native'].map(digest) },
      history: [{ created_by: 'base' }, { created_by: 'ENV X=1', empty_layer: true },
        { created_by: 'COPY /smanga-adonis/build /app/adonis # buildkit' },
        { created_by: 'COPY /src/dist/docker /app/smanga-website # buildkit' }, { created_by: 'npm ci' }] },
  }
  const positions = applicationLayerPositions(base.manifest, base.config)
  assert.deepEqual(positions, { backend: 1, frontend: 2 })
  const rebuilt = replaceApplicationLayers(base, positions, { backend, frontend }, { version: '4.3.43' })
  assert.deepEqual(rebuilt.manifest.layers, [base.manifest.layers[0], backend.descriptor, frontend.descriptor, base.manifest.layers[3]])
  const config = JSON.parse(rebuilt.config)
  assert.equal(config.architecture, 'arm64')
  assert.deepEqual(config.rootfs.diff_ids, [digest('system'), backend.diff, frontend.diff, digest('native')])
  await write('build/node_modules/sharp.node', 'native fixture')
  await assert.rejects(portableLayer(directory, 'build', 'app/adonis', 'bin/server.js'), /不支持的文件/)
})

test('FPK staging synchronizes both versions and leaves the template untouched', async t => {
  const { directory, write } = await fixture(t)
  const manifest = await write('template/manifest', 'appname=xyz.145000.smanga\nversion=4.3.42\nplatform=x86\n')
  const compose = await write('template/app/docker/docker-compose.yaml',
    'services:\n  postgres:\n    image: postgres:18\n  smanga:\n    image: old:4.3.42\n')
  await write('template/app/docker/postgres.sh', '#!/bin/sh\r\nexit 0\r\n')
  await write('template/app/.DS_Store', 'metadata')
  await write('template/cmd/main', '#!/bin/bash\r\nexit 0\r\n')
  await write('template/config/resource', '{}')
  await write('template/ICON.PNG', '')
  await write('template/ICON_256.PNG', '')
  const key = await write('credentials/developer.key', 'fake')
  const certificate = await write('credentials/developer.crt', 'fake')
  const target = 'registry.cn-hangzhou.aliyuncs.com/smanga/smanga-nodejs:4.3.43'
  const prepared = await prepareFpk(directory, { template: join(directory, 'template'), key, certificate }, '4.3.43', target)
  assert.match(await readFile(join(prepared.directory, 'manifest'), 'utf8'), /version=4\.3\.43/)
  assert.match(await readFile(join(prepared.directory, 'manifest'), 'utf8'), /platform=all/)
  assert.equal(await readFile(join(prepared.directory, 'app/docker/docker-compose.yaml'), 'utf8'),
    `services:\n  postgres:\n    image: postgres:18\n  smanga:\n    image: ${target}\n`)
  assert.equal(await readFile(join(prepared.directory, 'cmd/main'), 'utf8'), '#!/bin/bash\nexit 0\n')
  assert.equal(await readFile(join(prepared.directory, 'app/docker/postgres.sh'), 'utf8'), '#!/bin/sh\nexit 0\n')
  assert.match(await readFile(manifest, 'utf8'), /4\.3\.42/)
  assert.match(await readFile(compose, 'utf8'), /old:4\.3\.42/)
  await assert.rejects(readFile(join(prepared.directory, 'app/.DS_Store')), { code: 'ENOENT' })
})

test('a different existing ACR tag is rejected before PUT', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url.toString(), options.method])
    return Response.json({ mediaType: ociIndex, manifests: [] })
  })
  const acr = releaseRegistry({ id: 'acr', host: 'registry.cn-hangzhou.aliyuncs.com', namespace: 'test', image: 'smanga',
    username: 'test', password: 'test' })
  await assert.rejects(acr.put('4.3.43', { mediaType: ociIndex, manifests: [{ digest: digest('test') }] }, ociIndex), /拒绝覆盖/)
  assert.deepEqual(calls.map(call => call[1]), [undefined])
})

test('网页快速构建只使用本机编译和 ACR API，并拒绝不兼容基线', async t => {
  const { directory, write } = await fixture(t)
  const repositories = { frontend: join(directory, 'frontend'), backend: join(directory, 'backend') }
  await Promise.all(Object.entries(repositories).map(async ([name, cwd]) => {
    await write(`${name}/package.json`, '{"version":"4.3.43"}')
    const git = (...args) => run('git', args, { cwd })
    await git('init')
    await git('add', 'package.json')
    await git('-c', 'user.name=Builder', '-c', 'user.email=test@example.invalid', 'commit', '-m', 'fixture')
  }))
  const work = async name => {
    const path = join(directory, name)
    await mkdir(path)
    return path
  }
  const npm = await write('npm.mjs', `import { mkdirSync, writeFileSync } from 'node:fs';
const script = process.argv[3];
if (script === 'build-docker') {
  mkdirSync('dist/docker', { recursive: true });
  writeFileSync('dist/docker/index.html', '<title>Smanga</title>');
}
if (script === 'build') {
  mkdirSync('build/bin', { recursive: true });
  writeFileSync('build/bin/server.js', 'console.log("backend")');
}`)
  const previousNpm = process.env.npm_execpath
  process.env.npm_execpath = npm
  t.after(() => {
    if (previousNpm === undefined) delete process.env.npm_execpath
    else process.env.npm_execpath = previousNpm
  })

  const blobs = new Map()
  const manifests = new Map()
  const baseLayers = ['runtime', 'backend', 'frontend'].map(value => ({
    digest: digest(value), size: value.length, mediaType: 'application/vnd.oci.image.layer.v1.tar+gzip',
  }))
  const runtime = digest(JSON.stringify(await runtimeInputs(repositories)))
  const baseIndex = { schemaVersion: 2, mediaType: ociIndex, manifests: [] }
  for (const architecture of ['amd64', 'arm64']) {
    const platform = { os: 'linux', architecture }
    const config = JSON.stringify({ ...platform, config: { Labels: { [runtimeLabel]: runtime } },
      history: ['base runtime', 'COPY /smanga-adonis/build /app/adonis', 'COPY dist/docker /app/smanga-website']
        .map(created_by => ({ created_by })), rootfs: { diff_ids: baseLayers.map(layer => layer.digest) } })
    const checksum = digest(config)
    blobs.set(checksum, config)
    const manifest = JSON.stringify({ schemaVersion: 2, mediaType: ociManifest, layers: baseLayers,
      config: { digest: checksum, size: Buffer.byteLength(config) } })
    manifests.set(digest(manifest), manifest)
    baseIndex.manifests.push({ mediaType: ociManifest, digest: digest(manifest), size: Buffer.byteLength(manifest), platform })
  }
  manifests.set('stable', JSON.stringify(baseIndex))
  let puts = 0
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const [, section, reference] = url.pathname.match(/\/smanga\/(manifests|blobs|tags)\/(.*)/)
    const { method, body } = options
    if (section === 'tags') {
      const after = url.searchParams.get('last')
      return after ? Response.json({ tags: ['stable'] }) : Response.json({ tags: ['preview'] }, {
        headers: { Link: '</v2/test/smanga/tags/list?n=50&last=preview>; rel="next"' },
      })
    }
    const entries = section === 'manifests' ? manifests : blobs
    if (method === 'POST') return new Response(null, { status: 202, headers: { Location: url.pathname + 'fixture' } })
    if (method === 'PUT') {
      puts++
      entries.set(section === 'manifests' ? reference : url.searchParams.get('digest'), body)
      entries.set(digest(body), body)
      return new Response(null, { status: 201 })
    }
    return entries.has(reference) ? new Response(method === 'HEAD' ? null : entries.get(reference))
      : new Response(null, { status: 404 })
  })
  const registry = { id: 'acr', host: 'registry.example.invalid', namespace: 'test', image: 'smanga',
    repository: 'registry.example.invalid/test/smanga', username: 'builder', password: 'fixture' }
  const client = releaseRegistry(registry)
  assert.deepEqual(await client.listBaselines(), { tags: ['preview'], next: 'preview' })
  assert.deepEqual(await client.listBaselines('preview'), { tags: ['stable'], next: null })

  const job = { frontendRef: 'HEAD', backendRef: 'HEAD', baseline: 'missing' }
  const record = fields => Object.assign(job, fields)
  await assert.rejects(buildFastProduct(job, await work('incompatible'), repositories, () => {}, record, registry), /无法快速构建/)
  assert.equal(puts, 0)
  job.baseline = 'stable'
  const result = await buildFastProduct(job, await work('compatible'), repositories, () => {}, record, registry)
  assert.equal(result.tag, `${registry.repository}:4.3.43`)
  assert.equal(job.baselineDigest, digest(JSON.stringify(baseIndex)))
  assert.equal(job.outputs.filter(output => output.status === 'succeeded').length, 2)
  assert.equal(result.digest, digest(manifests.get('4.3.43')))
  for (const { digest: checksum } of JSON.parse(manifests.get('4.3.43')).manifests) {
    const { layers } = JSON.parse(manifests.get(checksum))
    assert.deepEqual(layers[0], baseLayers[0])
    assert.notEqual(layers[1].digest, baseLayers[1].digest)
    assert.notEqual(layers[2].digest, baseLayers[2].digest)
  }
})
