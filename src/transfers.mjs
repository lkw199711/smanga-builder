import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { indexInput, publishIndex } from './indexes.mjs'
import { Problem } from './process.mjs'
import { digestPattern } from './registry-metadata.mjs'
import { pullImage, pushImage, validateTag } from './registries.mjs'

const now = () => new Date().toISOString()

export function transferQueue(data, registries, actions = { pull: pullImage, push: pushImage, index: publishIndex }) {
  const file = join(data, 'transfers.json')
  let jobs = existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : []
  const running = new Set()

  function persist(next) {
    writeFileSync(`${file}.tmp`, JSON.stringify(next), { mode: 0o600 })
    renameSync(`${file}.tmp`, file)
    jobs = next
  }

  function update(job, fields) {
    persist(jobs.map(entry => entry.id === job.id ? { ...entry, ...fields } : entry))
  }

  if (jobs.some(job => ['queued', 'running'].includes(job.status))) {
    persist(jobs.map(job => ['queued', 'running'].includes(job.status)
      ? { ...job, status: 'failed', error: '构建器重启，请核对远程标签后再重试', finishedAt: now() } : job))
  }

  async function processTarget(id) {
    if (running.has(id)) return
    running.add(id)
    try {
      let job
      while ((job = jobs.find(entry => entry.registry === id && entry.status === 'queued'))) {
        const registry = registries[id]
        update(job, { status: 'running', startedAt: now() })
        try {
          if (!registry || registry.repository !== job.repository) throw new Problem(409, '仓库配置已变化，请重新确认')
          let result
          if (job.action === 'push') result = await actions.push(registry, job.imageId, job.tag)
          if (job.action === 'pull') result = await actions.pull(registry, job.tag, job.platform, job.expectedDigest)
          if (job.action === 'index') result = await actions.index(registry, job.index)
          update(job, { status: 'succeeded', ...result, finishedAt: now() })
        } catch (error) {
          update(job, { status: 'failed', error: error.message, finishedAt: now() })
        }
      }
    } finally { running.delete(id) }
  }

  function enqueue(requests) {
    const created = requests.map(({ registry: id, action, tag, platform, imageId, expectedDigest, index }) => {
      const registry = registries[id]
      if (!registry) throw new Problem(404, '该仓库尚未配置')
      validateTag(tag)
      if (action === 'push' && !registry.username) throw new Problem(409, `${registry.name} 尚未配置推送凭证`)
      if (action === 'pull' && (!digestPattern.test(expectedDigest) || typeof platform !== 'string'
        || !/^[a-z0-9]+\/[a-z0-9_]+(?:\/[a-z0-9_.-]+)?$/.test(platform))) throw new Problem(400, '请选择已核对 digest 的目标平台')
      return { id: randomUUID(), action, registry: id, name: registry.name, repository: registry.repository, tag,
        platform, imageId, expectedDigest, index, ref: `${registry.repository}:${tag}`, status: 'queued', createdAt: now() }
    })
    persist([...jobs, ...created])
    for (const { registry } of created) queueMicrotask(() => processTarget(registry).catch(error => console.error('无法保存镜像传输任务', error)))
    return created
  }

  return {
    list: () => [...jobs].reverse(),
    enqueue,
    enqueueIndex(id, input) {
      const index = { ...indexInput(input), confirmation: input.confirmation }
      if (typeof index.confirmation !== 'string' || !/^[a-f0-9]{64}$/.test(index.confirmation)) {
        throw new Problem(400, '请先预检并确认索引内容')
      }
      return enqueue([{ registry: id, action: 'index', tag: index.tag, index }])[0]
    },
    retry(id) {
      const existing = jobs.find(job => job.id === id && job.status === 'failed' && job.action !== 'index')
      if (!existing) throw new Problem(404, '未找到可重试的任务')
      if (registries[existing.registry]?.repository !== existing.repository) throw new Problem(409, '仓库配置已变化，请重新确认')
      return enqueue([existing])[0]
    },
    pendingTag: (id, tag) => jobs.some(job => job.registry === id && job.tag === tag && ['queued', 'running'].includes(job.status)),
  }
}
