import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { once } from 'node:events'
import { setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { buildQueue } from '../src/jobs.mjs'
import { run } from '../src/process.mjs'
import { adaptDockerfile, exportSource, listRefs, validateRef, validateRepository } from '../src/source.mjs'

async function temporary(t) {
  const path = await mkdtemp(join(tmpdir(), 'smanga-builder-test-'))
  t.after(() => rm(path, { recursive: true, force: true }))
  return path
}

test('源代码固定到所选提交，标签和 SHA 导出相同内容', async t => {
  const root = await temporary(t)
  const git = (...args) => run('git', args, { cwd: root })
  await git('init', '--initial-branch=main')
  await git('config', 'user.name', 'Builder Test')
  await git('config', 'user.email', 'builder@example.invalid')
  await writeFile(join(root, 'content.txt'), 'selected')
  await writeFile(join(root, '第01话.txt'), '本地源码')
  await git('add', '--', 'content.txt', '第01话.txt')
  await git('commit', '-m', 'selected')
  await git('tag', '-a', 'v1', '-m', 'selected')
  const commit = (await git('rev-parse', 'HEAD')).trim()
  await writeFile(join(root, 'content.txt'), 'new')
  await git('commit', '-am', 'new')
  const refs = await listRefs(root)
  assert.deepEqual(refs.map(item => item.ref), ['refs/heads/main', 'refs/tags/v1'])
  assert.throws(() => validateRef('--upload-pack=custom'), /Git 提交 SHA/)
  assert.throws(() => validateRef('refs/heads/a..b'), /Git 提交 SHA/)
  assert.throws(() => validateRepository('https://token@example.invalid/project'), /HTTPS URL/)
  for (const [idx, ref] of ['refs/tags/v1', commit.toUpperCase(), 'HEAD'].entries()) {
    const path = await exportSource(root, ref, root, `source-${idx}`, sha => {
      assert.equal(sha === commit, idx !== 2)
    })
    assert.equal(await readFile(join(path, 'content.txt'), 'utf8'), idx === 2 ? 'new' : 'selected')
    assert.equal(await readFile(join(path, '第01话.txt'), 'utf8'), '本地源码')
  }
})

test('打包阶段使用已导出的两个提交，并拒绝未知 Dockerfile', () => {
  const output = adaptDockerfile([
    '# syntax=docker/dockerfile:1.7', 'FROM base AS prepare',
    'RUN git clone https://example.invalid/smanga-adonis.git /smanga-adonis',
    'COPY ./dist/docker /app/smanga-website', '',
  ].join('\r\n'))
  assert.match(output, /^# syntax=docker\/dockerfile:1\.7\nFROM node:22-bookworm AS smanga_builder_frontend/)
  assert.match(output, /COPY --from=smanga_adonis_source \/ \/smanga-adonis/)
  assert.match(output, /COPY --from=smanga_builder_frontend \/src\/dist\/docker \/app\/smanga-website/)
  assert.doesNotMatch(output, /git clone/)
  assert.throws(() => adaptDockerfile('FROM alpine'), /无法接入固定提交/)
})

test('队列串行执行，保存实时日志，重启后恢复排队任务', async t => {
  const root = await temporary(t)
  const input = { frontendRef: 'HEAD', backendRef: 'HEAD', platform: 'linux/amd64' }
  let active = 0
  const order = []
  const build = async (job, workspace, repositories, log) => {
    assert.equal(++active, 1)
    order.push(job.id)
    log('真实构建输出\n')
    await pause(20)
    --active
    return { version: '4.3.42' }
  }
  const complete = async queue => {
    for (let attempt = 0; attempt < 100; attempt++) {
      if (queue.list().every(job => !['queued', 'running'].includes(job.status))) {
        await pause(40)
        return
      }
      await pause(20)
    }
    assert.fail('队列未完成')
  }
  const queue = buildQueue(root, {}, build)
  const first = queue.enqueue(input)
  const second = queue.enqueue(input)
  await complete(queue)
  assert.deepEqual(order, [first.id, second.id])
  assert.equal(queue.tail(first.id).text, '真实构建输出\n')
  const state = JSON.parse(await readFile(join(root, 'jobs.json'), 'utf8'))
  state[0].status = 'running'
  state[1].status = 'queued'
  await writeFile(join(root, 'jobs.json'), JSON.stringify(state))
  const resumed = buildQueue(root, {}, build)
  await complete(resumed)
  assert.deepEqual(resumed.list().map(job => job.status), ['succeeded', 'failed'])
  assert.match(resumed.list()[1].error, /重启/)
})

test('HTTP API 强制鉴权及操作校验，镜像统计按 ID 去重', async t => {
  const root = await mkdtemp(join(tmpdir(), 'smanga-builder-test-'))
  const mockSocket = process.platform === 'win32' ? `\\\\.\\pipe\\smanga-test-${process.pid}` : join(root, 'docker.sock')
  const image = `sha256:${'c'.repeat(64)}`
  const refs = ['smanga-builder/smanga:4.3.42-amd64', 'smanga-builder/smanga:testing']
  const labels = { 'io.smanga.builder.kind': 'product', 'org.opencontainers.image.version': '4.3.42' }
  const records = {
    '/version': { ApiVersion: '1.57', MinAPIVersion: '1.40' },
    '/v1.51/system/df': { LayersSize: 256, Images: [{ Id: image, Size: 256, SharedSize: 64, Labels: labels }], BuildCache: [] },
    '/v1.51/containers/json?all=1': [{ ImageID: image, Id: 'a'.repeat(64), Names: ['/prior-test'], State: 'exited' }],
    [`/v1.51/images/${image}/json`]: { Id: image, Os: 'linux', Architecture: 'amd64', Created: '2026-01-01T00:00:00Z', RepoTags: refs, Config: { Labels: labels } },
  }
  const daemon = createServer((req, res) => res.end(JSON.stringify(records[req.url] || {})))
  daemon.listen(mockSocket)
  await once(daemon, 'listening')
  t.after(() => new Promise(resolve => daemon.close(resolve)))
  const password = 'a-local-test-password'
  const config = {
    BUILDER_PASSWORD: password, BUILDER_USER: 'admin', BUILDER_DATA_DIR: join(root, 'data'),
    BUILDER_DOCKER_SOCKET: mockSocket, PORT: '0', HOST: '127.0.0.1',
  }
  const env = { ...process.env }
  for (const key of Object.keys(config)) delete env[key]
  await writeFile(join(root, '.env'), Object.entries(config).map(([key, value]) => `${key}='${value}'`).join('\n'))
  const entrypoint = fileURLToPath(new URL('../src/server.mjs', import.meta.url))
  const child = spawn(process.execPath, [entrypoint], { cwd: root, env, stdio: ['ignore', 'pipe', 'inherit'] })
  t.after(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const done = once(child, 'close')
      child.kill()
      await done
    }
    await rm(root, { recursive: true, force: true })
  })
  const [message] = await Promise.race([
    once(child.stdout, 'data'), once(child, 'exit').then(() => assert.fail('服务启动失败')),
  ])
  const { port } = JSON.parse(message.toString().match(/\{.*\}/)[0])
  const request = (path, options = {}) => fetch(`http://127.0.0.1:${port}${path}`, options)
  const headers = { Authorization: `Basic ${Buffer.from(`admin:${password}`).toString('base64')}` }
  const unauthorized = await request('/api/jobs')
  assert.equal(unauthorized.status, 401)
  await unauthorized.text()
  assert.match(await (await request('/', { headers })).text(), /Smanga Builder/)
  const forbidden = await request('/api/jobs', { method: 'POST', headers })
  assert.equal(forbidden.status, 403)
  await forbidden.text()
  const result = await (await request('/api/inventory', { headers })).json()
  assert.equal(result.images.length, 1)
  assert.deepEqual(result.images[0].tags, refs)
  assert.equal(result.images[0].unique, 192)
  const blocked = await request(`/api/images/${image}/delete`, {
    method: 'POST', headers: { ...headers, 'Content-Type': 'application/json', 'X-Smanga-Builder': '1' },
    body: JSON.stringify({ mode: 'image', tags: refs }),
  })
  assert.equal(blocked.status, 409)
  assert.match((await blocked.json()).error, /prior-test/)
})
