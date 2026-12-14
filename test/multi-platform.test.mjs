import assert from 'node:assert/strict'
import test from 'node:test'
import { buildVariant } from '../src/jobs.mjs'
import { previewIndex, publishIndex } from '../src/indexes.mjs'
import { buildPlatforms, confirmPlan, dualPlatform, parseBuilder, platforms, selectBuilders } from '../src/platforms.mjs'
import { Problem } from '../src/process.mjs'
import { putRegistryIndex, sha256 } from '../src/registry-metadata.mjs'

const digest = char => `sha256:${char.repeat(64)}`
const frontend = '1'.repeat(40)
const backend = '2'.repeat(40)
const amd64 = 'linux/amd64'
const arm64 = 'linux/arm64'
const target = { tag: '4.3.42', amd64: '4.3.42-amd64', arm64: '4.3.42-arm64' }

test('Buildx 原生节点优先，跨架构模拟需部署与任务同时允许', () => {
  const text = 'Name: arm-native\r\nDriver: docker-container\r\n\r\nNodes:\r\nName: arm0\r\nEndpoint: arm-remote\r\nStatus: running\r\nPlatforms: linux/arm64*, linux/amd64, linux/arm/v7\r\n'
  const parsed = parseBuilder(text)
  assert.deepEqual(parsed.nodes[0], { name: 'arm0', endpoint: 'arm-remote', status: 'running', platforms: [arm64, amd64, 'linux/arm/v7'] })
  const local = { builder: 'default', name: 'default', status: 'running', os: 'linux', arch: 'amd64', platforms: [amd64, 'linux/arm64/v8'] }
  const remote = { ...parsed.nodes[0], builder: 'arm-native', os: 'linux', arch: 'arm64' }
  const configured = { [arm64]: 'arm-native' }
  const plan = selectBuilders([local, remote], configured, true)
  assert.deepEqual(buildPlatforms(dualPlatform), platforms)
  assert.equal(plan[amd64].builder, 'default')
  assert.deepEqual(plan[arm64], { mode: 'native', builder: 'arm-native', node: 'arm0', arch: 'arm64' })
  assert.equal(selectBuilders([local], configured, false)[arm64].mode, 'unavailable')
  const fallback = selectBuilders([local], configured, true)
  assert.equal(fallback[arm64].mode, 'emulated')
  assert.throws(() => confirmPlan(platforms, fallback, undefined, false), /确认使用模拟/)
  assert.throws(() => confirmPlan(platforms, fallback, plan, true), /已变化/)
  assert.deepEqual(confirmPlan(platforms, fallback, fallback, true), fallback)
  assert.throws(() => buildPlatforms('linux/arm/v7'), /请选择/)
})

test('双平台分别调用单平台 --load，并校验 SHA 和架构', async () => {
  const calls = []
  for (const [platform, builder] of [[amd64, 'default'], [arm64, 'arm-native']]) {
    const architecture = platform.split('/')[1]
    const tag = `smanga-builder/smanga:4.3.42-${architecture}-test`
    const execute = async args => {
      calls.push(args)
      return JSON.stringify({ Id: digest('a'), Architecture: architecture, Os: 'linux',
        Config: { Labels: { 'io.smanga.builder.frontend': frontend, 'io.smanga.builder.backend': backend } } })
    }
    await buildVariant({ frontendSha: frontend, backendSha: backend }, { platform, tag }, { builder },
      { frontend: 'frontend', backend: 'backend', dockerfile: 'Dockerfile', version: '4.3.42', log() {} }, execute)
  }
  const builds = calls.filter(args => args[0] === 'buildx')
  assert.deepEqual(builds.map(args => args[args.indexOf('--platform') + 1]), platforms)
  assert.deepEqual(builds.map(args => args[args.indexOf('--builder') + 1]), ['default', 'arm-native'])
  assert.ok(builds.every(args => args.includes('--load') && args.includes('--provenance=false') && args.includes('smanga_adonis_source=backend')))
  assert.ok(builds.every(args => args.includes(`io.smanga.builder.frontend=${frontend}`) && args.includes(`io.smanga.builder.backend=${backend}`)))
  assert.notEqual(builds[0][builds[0].indexOf('--tag') + 1], builds[1][builds[1].indexOf('--tag') + 1])
})

function registryFixture(id) {
  const registry = { id, name: id === 'hub' ? 'Docker Hub' : '阿里云 ACR', username: 'publisher',
    repository: `${id === 'hub' ? 'docker.io' : 'test.cr.aliyuncs.com'}/example/smanga` }
  const image = (platform, hash, extra = {}) => ({ kind: 'image', digest: hash,
    platforms: [{ platform, digest: hash }], version: target.tag, frontend, backend, size: 312,
    mediaType: 'application/vnd.oci.image.manifest.v1+json', ...extra })
  const sourceA = image(amd64, digest('a'))
  const sourceB = image(`${arm64}/v8`, digest('b'))
  const records = new Map([[target.amd64, sourceA], [target.arm64, sourceB], [sourceA.digest, sourceA], [sourceB.digest, sourceB]])
  const writes = []
  const tools = {
    async inspect(repository, ref) {
      assert.equal(repository.repository, registry.repository)
      if (!records.has(ref)) throw new Problem(404, 'missing')
      return records.get(ref)
    },
    async write(repository, tag, sources) {
      assert.equal(repository.repository, registry.repository)
      const digests = sources.map(source => source.digest)
      writes.push({ tag, digests })
      records.set(tag, { kind: 'index', digest: digest('c'), platforms: digests.map(hash => records.get(hash).platforms[0]) })
    },
    pause: async () => {},
  }
  return { registry, sourceA, sourceB, records, writes, tools }
}

for (const id of ['hub', 'acr']) {
  test(`${id} 用本仓库固定 digest 发布索引，并复查两个平台`, async () => {
    const { registry, records, writes, tools, sourceB } = registryFixture(id)
    records.set(target.arm64, { kind: 'index', digest: digest('d'), platforms: sourceB.platforms })
    const prior = { kind: 'image', digest: digest('e'), platforms: [{ platform: amd64, digest: digest('e') }] }
    records.set('latest', prior)
    const request = { ...target, tag: 'latest' }
    const preview = await previewIndex(registry, request, tools)
    assert.equal(preview.previous.digest, prior.digest)
    assert.equal(preview.commitsVerified, true)
    assert.equal(writes.length, 0)
    const result = await publishIndex(registry, { ...request, confirmation: preview.confirmation }, tools)
    assert.equal(result.digest, digest('c'))
    assert.deepEqual(writes, [{ tag: 'latest', digests: [digest('a'), digest('b')] }])
    const same = await previewIndex(registry, request, tools)
    await publishIndex(registry, { ...request, confirmation: same.confirmation }, tools)
    assert.equal(writes.length, 1)
  })
}

test('预检定位缺失的平台，并拒绝发布不同源码的同名版本', async () => {
  const { registry, sourceB, records, writes, tools } = registryFixture('acr')
  records.delete(target.arm64)
  await assert.rejects(previewIndex(registry, target, tools), /阿里云 ACR 缺少.*linux\/arm64.*4\.3\.42-arm64/)
  records.set(target.arm64, { ...sourceB, platforms: [{ platform: amd64, digest: sourceB.digest }] })
  await assert.rejects(previewIndex(registry, target, tools), /平台与 linux\/arm64 不符/)
  records.set(target.arm64, { ...sourceB, backend: '3'.repeat(40) })
  await assert.rejects(previewIndex(registry, target, tools), /后端提交不一致/)
  records.set(target.arm64, { ...sourceB, backend: null })
  assert.equal((await previewIndex(registry, target, tools)).commitsVerified, false)
  assert.equal(writes.length, 0)
})

test('向两家仓库只 PUT 索引，认证令牌申请限定在目标仓库范围', async t => {
  const sources = [
    { actualPlatform: amd64, digest: digest('a'), size: 100, mediaType: 'application/vnd.oci.image.manifest.v1+json' },
    { actualPlatform: `${arm64}/v8`, digest: digest('b'), size: 120, mediaType: 'application/vnd.docker.distribution.manifest.v2+json' },
  ]
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push({ url, options })
    if (!options.method) return Response.json({ token: 'token' })
    if (options.headers.Authorization.startsWith('Basic ')) {
      const tokenHost = url.includes('docker.io') ? 'auth.docker.io' : 'auth.cn-hangzhou.aliyuncs.com'
      return new Response(null, { status: 401, headers: {
        'www-authenticate': `Bearer realm="https://${tokenHost}/token",service="test-service"`,
      } })
    }
    return new Response(null, { status: 201, headers: { 'docker-content-digest': `sha256:${sha256(options.body)}` } })
  })
  for (const [id, host] of [['hub', 'registry-1.docker.io'], ['acr', 'test.cr.aliyuncs.com']]) {
    await putRegistryIndex({ id, host, name: id, namespace: 'example', image: 'smanga', username: 'user', password: 'test' }, 'latest', sources)
    const [first, login, write] = calls.slice(-3)
    assert.equal(first.url, `https://${host}/v2/example/smanga/manifests/latest`)
    assert.equal(write.url, first.url)
    assert.equal(new URL(login.url).searchParams.get('scope'), 'repository:example/smanga:pull,push')
    assert.equal(write.options.headers.Authorization, 'Bearer token')
    assert.equal(write.options.headers['Content-Type'], 'application/vnd.oci.image.index.v1+json')
    const index = JSON.parse(write.options.body)
    assert.deepEqual(index.manifests, [
      { digest: digest('a'), size: 100, mediaType: sources[0].mediaType, platform: { os: 'linux', architecture: 'amd64' } },
      { digest: digest('b'), size: 120, mediaType: sources[1].mediaType, platform: { os: 'linux', architecture: 'arm64', variant: 'v8' } },
    ])
  }
  assert.equal(calls.length, 6)
  assert.ok(calls.every(call => !call.url.includes('/blobs/')))
})

test('预检后目标变化、仓库策略拒绝、或写入后平台不符时报告失败', async () => {
  const { registry, sourceA, records, writes, tools } = registryFixture('hub')
  const accepted = await previewIndex(registry, target, tools)
  records.set(target.tag, sourceA)
  await assert.rejects(publishIndex(registry, { ...target, confirmation: accepted.confirmation }, tools), /已变化/)
  assert.equal(writes.length, 0)
  await assert.rejects(previewIndex(registry, target, { ...tools, policy: async () => {
    throw new Problem(409, '目标标签不可覆盖')
  } }), /不可覆盖/)
  const next = await previewIndex(registry, target, tools)
  await assert.rejects(publishIndex(registry, { ...target, confirmation: next.confirmation }, { ...tools, write: async () => {} }), /复查未看到/)
})
