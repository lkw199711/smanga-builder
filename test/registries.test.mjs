import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import test from 'node:test'
import { deleteRemoteTag, remoteTags, signAcr } from '../src/registry-metadata.mjs'
import { loadRegistries, registrySummary, validateTag } from '../src/registries.mjs'
import { transferQueue } from '../src/transfers.mjs'

const digest = `sha256:${'b'.repeat(64)}`
const hub = { id: 'hub', name: 'Docker Hub', namespace: 'example', image: 'smanga', username: 'user', password: 'test-token',
  repository: 'docker.io/example/smanga' }
const acr = { id: 'acr', name: '阿里云 ACR', region: 'cn-hangzhou', instanceId: 'cri-test', repoId: 'crr-test',
  accessKeyId: 'ak-test', accessKeySecret: 'secret-test', username: 'user', repository: 'example.cr.aliyuncs.com/test/smanga',
  namespace: 'test', image: 'smanga' }

async function temporary(t) {
  const path = await mkdtemp(join(tmpdir(), 'smanga-registries-test-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  return path
}

test('仓库配置只向客户端提供公开字段', async t => {
  const root = await temporary(t)
  const path = join(root, 'registries.json')
  assert.deepEqual(await loadRegistries(path), {})
  await writeFile(path, JSON.stringify({ hub }))
  const config = await loadRegistries(path)
  assert.deepEqual(registrySummary(config.hub), {
    id: 'hub', name: 'Docker Hub', repository: hub.repository, canPush: true, canDelete: true,
  })
  assert.throws(() => validateTag('../other'), /无效的镜像标签/)
})

test('Docker Hub 分页并且只以标签地址执行删除', async t => {
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([url, options])
    if (url.endsWith('/v2/auth/token')) return Response.json({ access_token: 'test-bearer' })
    if (options.method === 'DELETE') return new Response(null, { status: 204 })
    return Response.json({ next: '/tags?page=3', results: [{ name: 'temp-amd64', digest,
      images: [{ os: 'linux', architecture: 'amd64', digest }] }] })
  })
  const result = await remoteTags(hub, 2)
  assert.deepEqual(result.entries[0].platforms, ['linux/amd64'])
  assert.equal(result.next, true)
  await deleteRemoteTag(hub, 'temp-amd64')
  assert.equal(calls[1][0], 'https://hub.docker.com/v2/namespaces/example/repositories/smanga/tags?page=2&page_size=30')
  assert.equal(calls[2][0], 'https://hub.docker.com/v2/namespaces/example/repositories/smanga/tags/temp-amd64')
  assert.equal(calls[2][1].headers.Authorization, 'Bearer test-bearer')
})

test('ACR OpenAPI 对确定的查询签名并按版本删除', async t => {
  const signed = signAcr(acr, 'DeleteRepoTag', { Tag: 'test+a', RepoId: 'crr-test', InstanceId: 'cri-test' },
    new Date('2026-12-14T06:01:02.123Z'), 'test-nonce')
  assert.equal(signed.url, 'https://cr.cn-hangzhou.aliyuncs.com/?InstanceId=cri-test&RepoId=crr-test&Tag=test%2Ba')
  assert.equal(signed.headers['x-acs-date'], '2026-12-14T06:01:02Z')
  assert.match(signed.headers.Authorization, /Credential=ak-test,SignedHeaders=host;x-acs-action;.+Signature=[a-f0-9]{64}$/)
  const calls = []
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push([new URL(url), options])
    return Response.json({ IsSuccess: true, RepoNamespaceName: 'test', RepoName: 'smanga', Digest: digest,
      TotalCount: 70, PageSize: 30,
      Images: [{ Tag: 'temp-amd64', Digest: digest.slice(7), ImageUpdate: '1572875608000' }] })
  })
  const result = await remoteTags(acr, 2)
  assert.equal(result.next, true)
  assert.equal(result.entries[0].digest, digest)
  assert.equal(calls[0][0].searchParams.get('PageNo'), '2')
  assert.equal(calls[0][1].headers['x-acs-action'], 'ListRepoTag')
  await assert.rejects(deleteRemoteTag(acr, 'temp-amd64', `sha256:${'c'.repeat(64)}`), /digest 已变化/)
  assert.equal(calls.some(([, options]) => options.headers['x-acs-action'] === 'DeleteRepoTag'), false)
  await deleteRemoteTag(acr, 'temp-amd64', digest)
  assert.deepEqual(calls.slice(-3).map(([, options]) => options.headers['x-acs-action']), ['GetRepository', 'GetRepoTag', 'DeleteRepoTag'])
  assert.equal(calls.at(-1)[1].method, 'POST')
  assert.equal(calls.at(-1)[0].searchParams.get('Tag'), 'temp-amd64')
})

test('单个仓库失败后只重试该仓库，已成功的发布保持原记录', async t => {
  const root = await temporary(t)
  const calls = []
  const actions = { push: async registry => {
    calls.push(registry.id)
    if (registry.id === 'acr' && calls.filter(id => id === 'acr').length === 1) throw new Error('ACR 错误')
    return { digest }
  } }
  const queues = transferQueue(root, { hub, acr }, actions)
  const request = { tag: 'temp-amd64', platform: 'linux/amd64', action: 'push', imageId: digest }
  const [hubJob, acrJob] = queues.enqueue([{ ...request, registry: 'hub' }, { ...request, registry: 'acr' }])
  const settled = async () => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (queues.list().every(job => !['running', 'queued'].includes(job.status))) return
      await pause(20)
    }
    assert.fail('传输任务未结束')
  }
  await settled()
  assert.equal(queues.list().find(item => item.id === hubJob.id).status, 'succeeded')
  assert.equal(queues.list().find(item => item.id === acrJob.id).status, 'failed')
  const retry = queues.retry(acrJob.id)
  await settled()
  assert.equal(queues.list().find(item => item.id === retry.id).digest, digest)
  assert.deepEqual(calls, ['hub', 'acr', 'acr'])
})
