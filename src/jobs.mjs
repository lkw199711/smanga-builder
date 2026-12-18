import { randomUUID } from 'node:crypto'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { docker, host, productLabel } from './docker.mjs'
import { buildPlatforms, confirmPlan } from './platforms.mjs'
import { Problem } from './process.mjs'
import { adaptDockerfile, exportSource, packageVersion, validateRef } from './source.mjs'

const maxLogBytes = 8 * 1024 * 1024
const tailBytes = 160_000
const now = () => new Date().toISOString()

export function buildQueue(data, repositories, build = buildProduct) {
  mkdirSync(data, { recursive: true })
  const stateFile = join(data, 'jobs.json')
  const jobs = existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, 'utf8')) : []
  const logFile = job => join(data, `${job.id}.log`)
  const update = (job, values) => {
    const previous = { ...job }
    Object.assign(job, values)
    try {
      persist()
    } catch (error) {
      for (const key of Object.keys(job)) delete job[key]
      Object.assign(job, previous)
      throw error
    }
  }
  function persist() {
    const temporary = `${stateFile}.tmp`
    writeFileSync(temporary, JSON.stringify(jobs), { mode: 0o600 })
    renameSync(temporary, stateFile)
  }

  for (const job of jobs.filter(item => item.status === 'running')) {
    const error = '构建器在任务运行期间重启'
    const outputs = job.outputs?.map(output => output.status === 'running' ? { ...output, status: 'failed', error } : output)
    update(job, { status: 'failed', error, outputs, finishedAt: now() })
    rm(join(data, job.id), { recursive: true, force: true }).catch(console.error)
  }

  let busy = false
  async function drain() {
    if (busy) return
    busy = true
    try {
      for (const job of jobs) {
        if (job.status !== 'queued') continue
        const path = logFile(job)
        let logged = 0
        let truncated = false
        const log = text => {
          if (truncated) return
          logged += Buffer.byteLength(text)
          if (logged > maxLogBytes) {
            appendFileSync(path, '\n[日志已达到 8 MiB 上限，后续输出省略]\n')
            truncated = true
          } else appendFileSync(path, text)
        }
        update(job, { status: 'running', startedAt: now() })
        const workspace = join(data, job.id)
        try {
          await mkdir(workspace)
          const product = await build(job, workspace, repositories, log, fields => update(job, fields))
          update(job, { ...product, status: 'succeeded', finishedAt: now() })
        } catch (error) {
          update(job, { status: 'failed', error: error.message, finishedAt: now() })
          log(`\n[失败] ${error.message}\n`)
        } finally {
          await rm(workspace, { recursive: true, force: true }).catch(console.error)
        }
      }
    } finally {
      busy = false
    }
  }

  const resume = () => drain().catch(error => console.error('无法保存构建状态', error))
  resume()
  return {
    list: () => [...jobs].reverse(),
    enqueue(input, plan) {
      const targets = buildPlatforms(input.platform)
      const job = {
        id: randomUUID(), platform: input.platform, plan, allowEmulation: input.allowEmulation === true,
        ...(input.mode === 'fast' ? { mode: 'fast', baseline: input.baseline } : {}),
        outputs: targets.map(platform => ({ platform, status: 'queued' })),
        frontendRef: validateRef(input.frontendRef), backendRef: validateRef(input.backendRef),
        status: 'queued', createdAt: now(),
      }
      jobs.push(job)
      try {
        persist()
      } catch (error) {
        jobs.pop()
        throw error
      }
      queueMicrotask(resume)
      return { ...job }
    },
    tail(id) {
      const job = jobs.find(item => item.id === id)
      if (!job) throw new Problem(404, '未找到构建任务')
      const path = logFile(job)
      if (!existsSync(path)) return { text: '' }
      const fd = openSync(path, 'r')
      try {
        const size = statSync(path).size
        const start = Math.max(0, size - tailBytes)
        const buffer = Buffer.alloc(size - start)
        const bytes = readSync(fd, buffer, 0, buffer.length, start)
        let offset = 0
        while (offset < bytes && (buffer[offset] & 0xc0) === 0x80) offset++
        return { text: buffer.toString('utf8', offset, bytes), tail: start > 0 }
      } finally {
        closeSync(fd)
      }
    },
  }
}

export async function buildProduct(job, workspace, repositories, log, record, sources) {
  const targets = buildPlatforms(job.platform)
  log(`[检查] Buildx ${targets.join(' + ')}\n`)
  const plan = confirmPlan(targets, (await host()).routes, job.plan, job.allowEmulation)
  record({ plan })
  log(`[拉取前端] ${job.frontendRef}\n`)
  const frontend = sources?.frontend ?? await exportSource(repositories.frontend, job.frontendRef, workspace, 'frontend', frontendSha => {
    record({ frontendSha })
    log(`前端提交 ${frontendSha}\n`)
  })
  log(`[拉取后端] ${job.backendRef}\n`)
  const backend = sources?.backend ?? await exportSource(repositories.backend, job.backendRef, workspace, 'backend', backendSha => {
    record({ backendSha })
    log(`后端提交 ${backendSha}\n`)
  })
  const version = await packageVersion(frontend)
  const dockerfile = join(workspace, 'Dockerfile')
  await writeFile(dockerfile, adaptDockerfile(await readFile(join(frontend, 'Dockerfile'), 'utf8')))
  const outputs = targets.map(platform => ({
    platform, status: 'queued', tag: `smanga-builder/smanga:${version}-${platform.split('/')[1]}-${job.id.slice(0, 8)}`,
  }))
  record({ version, outputs, ...(outputs.length === 1 ? { tag: outputs[0].tag } : {}) })
  for (const [index, output] of outputs.entries()) {
    const recordOutput = fields => {
      outputs[index] = { ...outputs[index], ...fields }
      record({ outputs: [...outputs] })
    }
    const route = plan[output.platform]
    recordOutput({ status: 'running' })
    try {
      confirmPlan([output.platform], (await host()).routes, plan, job.allowEmulation)
      log(`[${output.platform}] ${route.mode === 'native' ? '原生' : '模拟'} · ${route.builder}/${route.node}\n`)
      log(`[安装依赖 / 构建 / 导入] ${output.tag}\n`)
      const imageId = await buildVariant(job, output, route, { frontend, backend, dockerfile, version, log })
      recordOutput({ status: 'succeeded', imageId })
      log(`[${output.platform} 导入完成] ${imageId}\n`)
    } catch (error) {
      recordOutput({ status: 'failed', error: error.message })
      log(`[${output.platform} 失败] ${error.message}\n`)
    }
  }
  const failures = outputs.filter(output => output.status === 'failed')
  if (failures.length) throw new Error(failures.map(item => `${item.platform}：${item.error}`).join('；'))
  return outputs.length === 1 ? { imageId: outputs[0].imageId } : {}
}

export async function buildVariant(job, { platform, tag }, route, { frontend, backend, dockerfile, version, log }, execute = docker) {
  await execute(['buildx', 'build', '--builder', route.builder, '--platform', platform, '--progress', 'plain',
    '--load', '--provenance=false', '--sbom=false', '--file', dockerfile, '--build-context', `smanga_adonis_source=${backend}`, '--tag', tag,
    '--label', productLabel, '--label', `org.opencontainers.image.version=${version}`,
    ...(job.runtime ? ['--label', `io.smanga.builder.runtime=${job.runtime}`] : []),
    '--label', `io.smanga.builder.frontend=${job.frontendSha}`, '--label', `io.smanga.builder.backend=${job.backendSha}`,
    frontend], { log, timeout: 0 })
  const image = JSON.parse(await execute(['image', 'inspect', '--format', '{{json .}}', tag]))
  if (`${image.Os}/${image.Architecture}` !== platform
    || image.Config.Labels?.['io.smanga.builder.frontend'] !== job.frontendSha
    || image.Config.Labels?.['io.smanga.builder.backend'] !== job.backendSha) {
    throw new Error('导入产物的平台或提交标签与任务记录不一致')
  }
  return image.Id
}
