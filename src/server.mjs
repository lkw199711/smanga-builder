import { createHash, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { isIPv4 } from 'node:net'
import { resolve } from 'node:path'
import { loadEnvFile } from 'node:process'
import { host, inventory, managedImage, manageTest, removeProduct, startTest } from './docker.mjs'
import { indexInput, previewIndex } from './indexes.mjs'
import { buildProduct, buildQueue } from './jobs.mjs'
import { buildPlatforms, confirmPlan, dualPlatform } from './platforms.mjs'
import { Problem } from './process.mjs'
import { listTags, loadRegistries, previewTag, registrySummary, removeRemoteTag } from './registries.mjs'
import { buildFastProduct, validateBaseline } from './release.mjs'
import { releaseRegistry } from './release-registry.mjs'
import { listRefs, validateRepository } from './source.mjs'
import { transferQueue } from './transfers.mjs'

try {
  loadEnvFile()
} catch (error) {
  if (error.code !== 'ENOENT') throw error
}

const password = process.env.BUILDER_PASSWORD
const user = process.env.BUILDER_USER || 'admin'
if (!password || password.length < 12 || user.includes(':')) {
  throw new Error('请配置至少 12 个字符的 BUILDER_PASSWORD，用户名不能包含冒号')
}
if (process.env.BUILDER_TEST_BIND && !isIPv4(process.env.BUILDER_TEST_BIND)) {
  throw new Error('BUILDER_TEST_BIND 必须是 IPv4 地址')
}

const repositories = {
  frontend: validateRepository(process.env.SMANGA_FRONTEND_REPO || 'https://github.com/lkw199711/smanga.git'),
  backend: validateRepository(process.env.SMANGA_BACKEND_REPO || 'https://github.com/lkw199711/smanga-adonis.git'),
}
const data = resolve(process.env.BUILDER_DATA_DIR || 'data')
const registries = await loadRegistries(resolve(process.env.BUILDER_REGISTRIES_FILE || 'secrets/registries.json'))
const queue = buildQueue(data, repositories, (job, workspace, repos, log, record) => job.mode === 'fast'
  ? buildFastProduct(job, workspace, repos, log, record, registries.acr)
  : buildProduct(job, workspace, repos, log, record))
const transfers = transferQueue(data, registries)
const deletingTags = new Set()
const hash = value => createHash('sha256').update(value).digest()
const credentials = hash(`${user}:${password}`)
const files = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/styles.css', ['styles.css', 'text/css; charset=utf-8']],
  ['/app.js', ['app.js', 'text/javascript; charset=utf-8']],
])
let changingContainers = false

function registry(id) {
  const found = registries[id]
  if (!found) throw new Problem(404, '该仓库尚未配置')
  return found
}

function fastRegistry() {
  if (!registries.acr?.username) throw new Problem(409, '快速构建需要配置阿里云 ACR 发布凭证')
  return registries.acr
}

function pageNumber(search) {
  const page = Number(search.get('page') || 1)
  if (!Number.isSafeInteger(page) || page < 1) throw new Problem(400, '无效的页码')
  return page
}

async function mutateDocker(operation) {
  if (changingContainers) throw new Problem(409, '另一项镜像或容器操作正在执行')
  changingContainers = true
  try {
    return await operation()
  } finally {
    changingContainers = false
  }
}

function send(res, data, status = 200) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify(data))
}

async function body(req) {
  if (req.headers['content-type']?.split(';')[0] !== 'application/json') {
    throw new Problem(415, '请求需要使用 JSON')
  }
  const chunks = []
  let bytes = 0
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    bytes += chunk.length
    if (bytes > 16_384) {
      req.resume()
      throw new Problem(413, '请求内容过长')
    }
    chunks.push(chunk)
  }
  try {
    const content = JSON.parse(Buffer.concat(chunks))
    if (!content || typeof content !== 'object' || Array.isArray(content)) throw new Error()
    return content
  } catch {
    throw new Problem(400, '无效的 JSON 请求')
  }
}

async function handle(req, res) {
  const [scheme, encoded] = (req.headers.authorization || '').split(' ')
  if (scheme?.toLowerCase() !== 'basic' || !encoded || !timingSafeEqual(hash(Buffer.from(encoded, 'base64')), credentials)) {
    res.setHeader('WWW-Authenticate', 'Basic realm="Smanga Builder", charset="UTF-8"')
    return send(res, { error: '需要管理员登录' }, 401)
  }

  const { pathname, searchParams } = new URL(req.url, 'http://localhost')
  if (req.method === 'GET') {
    const file = files.get(pathname)
    if (file) {
      const contents = await readFile(new URL(`../public/${file[0]}`, import.meta.url))
      res.writeHead(200, { 'Content-Type': file[1] }).end(contents)
      return
    }
    if (pathname === '/api/host') return send(res, await host())
    if (pathname === '/api/inventory') return send(res, await inventory())
    if (pathname === '/api/jobs') return send(res, queue.list())
    if (pathname === '/api/fast-baselines') {
      return send(res, await releaseRegistry(fastRegistry()).listBaselines(searchParams.get('after')))
    }
    if (pathname === '/api/registries') return send(res, Object.values(registries).map(registrySummary))
    if (pathname === '/api/transfers') return send(res, transfers.list())
    const remoteMatch = pathname.match(/^\/api\/registries\/(hub|acr)\/tags(?:\/([\w.-]+))?$/)
    if (remoteMatch) {
      const [, id, tag] = remoteMatch
      const target = registry(id)
      const page = pageNumber(searchParams)
      return send(res, tag ? await previewTag(target, tag, page) : await listTags(target, page))
    }
    const refMatch = pathname.match(/^\/api\/refs\/(frontend|backend)$/)
    if (refMatch) return send(res, await listRefs(repositories[refMatch[1]]))
    const jobMatch = pathname.match(/^\/api\/jobs\/([a-f0-9-]+)\/logs$/)
    if (jobMatch) return send(res, queue.tail(jobMatch[1]))
    const logsMatch = pathname.match(/^\/api\/tests\/([a-f0-9]+)\/logs$/)
    if (logsMatch) return send(res, { text: await manageTest(logsMatch[1], 'logs') })
  }

  if (req.method === 'POST') {
    if (req.headers['x-smanga-builder'] !== '1') throw new Problem(403, '请求缺少操作校验头')
    if (pathname === '/api/jobs') {
      const input = await body(req)
      if (input.mode === 'fast') {
        fastRegistry()
        return send(res, queue.enqueue({ ...input, platform: dualPlatform, baseline: validateBaseline(input.baseline) }), 202)
      }
      const targets = buildPlatforms(input.platform)
      const plan = confirmPlan(targets, (await host()).routes, input.plan, input.allowEmulation)
      return send(res, queue.enqueue(input, plan), 202)
    }
    const indexMatch = pathname.match(/^\/api\/registries\/(hub|acr)\/index\/(preview|publish)$/)
    if (indexMatch) {
      const [, id, action] = indexMatch
      const target = registry(id)
      const input = await body(req)
      if (action === 'preview') return send(res, await previewIndex(target, input))
      const { tag } = indexInput(input)
      if (!target.username) throw new Problem(409, `${target.name} 尚未配置发布凭证`)
      if (deletingTags.has(`${id}:${tag}`) || transfers.pendingTag(id, tag)) throw new Problem(409, '该标签正在被操作')
      return send(res, transfers.enqueueIndex(id, input), 202)
    }
    const retryMatch = pathname.match(/^\/api\/transfers\/([a-f0-9-]+)\/retry$/)
    if (retryMatch) {
      await body(req)
      const previous = transfers.list().find(job => job.id === retryMatch[1])
      if (previous && (deletingTags.has(`${previous.registry}:${previous.tag}`)
        || transfers.pendingTag(previous.registry, previous.tag))) throw new Problem(409, '该标签正在被操作')
      return send(res, transfers.retry(retryMatch[1]), 202)
    }
    const tagMatch = pathname.match(/^\/api\/registries\/(hub|acr)\/tags\/([\w.-]+)\/(pull|delete)$/)
    if (tagMatch) {
      const [, id, tag, action] = tagMatch
      const target = registry(id)
      const input = await body(req)
      if (action === 'pull') {
        return send(res, transfers.enqueue([{ registry: id, action, tag, platform: input.platform,
          expectedDigest: input.digest }])[0], 202)
      }
      const key = `${id}:${tag}`
      if (deletingTags.has(key) || transfers.pendingTag(id, tag)) throw new Problem(409, '该标签正在被操作')
      deletingTags.add(key)
      try { await removeRemoteTag(target, tag, input.digest) } finally { deletingTags.delete(key) }
      return send(res, { ok: true })
    }
    const imageMatch = pathname.match(/^\/api\/images\/(sha256:[a-f0-9]+)\/(delete|test|push)$/)
    if (imageMatch) {
      const [, id, action] = imageMatch
      const input = await body(req)
      if (action === 'push') {
        if (!Array.isArray(input.targets) || input.targets.length < 1 || input.targets.length > 2
          || input.targets.some(target => !target || !['hub', 'acr'].includes(target.registry))
          || new Set(input.targets.map(target => target.registry)).size !== input.targets.length) {
          throw new Problem(400, '请选择一个或两个不同的仓库')
        }
        const image = await managedImage(id)
        const requests = input.targets.map(target => ({ registry: target.registry, tag: target.tag, action,
          platform: `${image.Os}/${image.Architecture}`, imageId: id }))
        if (requests.some(target => deletingTags.has(`${target.registry}:${target.tag}`)
          || transfers.pendingTag(target.registry, target.tag))) throw new Problem(409, '目标标签正在被操作')
        return send(res, transfers.enqueue(requests), 202)
      }
      return send(res, await mutateDocker(async () => {
        if (action === 'test') return { id: await startTest(id) }
        await removeProduct(id, input)
        return { ok: true }
      }))
    }
    const testMatch = pathname.match(/^\/api\/tests\/([a-f0-9]+)\/(stop|remove)$/)
    if (testMatch) {
      await body(req)
      await mutateDocker(() => manageTest(testMatch[1], testMatch[2]))
      return send(res, { ok: true })
    }
  }
  throw new Problem(404, '未找到页面或接口')
}

const server = createServer((req, res) => {
  res.setHeader('Cache-Control', 'no-store')
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'")
  res.setHeader('X-Content-Type-Options', 'nosniff')
  res.setHeader('Referrer-Policy', 'no-referrer')
  handle(req, res).catch(error => send(res, { error: error.message }, error.status || 502))
})

server.listen(Number(process.env.PORT || 8787), process.env.HOST || '127.0.0.1', () => {
  console.log(`Smanga Builder 已监听 ${JSON.stringify(server.address())}`)
})
