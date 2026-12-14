import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { Problem, run } from './process.mjs'

const credentialFile = '/run/builder-secrets/git-credentials'
const sha = /^[a-f0-9]{40}$/i

export function validateRepository(value) {
  const url = new URL(value)
  if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash) {
    throw new Error('仓库地址必须是无内嵌凭证的 HTTPS URL')
  }
  return url.href
}

function git(args, options = {}) {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' }
  delete env.BUILDER_PASSWORD
  return run('git', ['-c', 'credential.helper=', '-c', `credential.helper=store --file=${credentialFile}`,
    '-c', 'credential.useHttpPath=true',
    '-c', 'http.followRedirects=false', ...args], {
    ...options, env,
  })
}

export async function listRefs(repo) {
  let output
  try {
    output = await git(['ls-remote', '--refs', '--heads', '--tags', '--', repo])
  } catch {
    throw new Problem(502, '无法读取仓库分支和标签，请检查网络和服务端 Git 凭证')
  }
  return output.trim().split(/\r?\n/).filter(Boolean).map(line => {
    const [commit, ref] = line.split('\t')
    return { commit, ref }
  })
}

export function validateRef(ref) {
  if (typeof ref === 'string' && ref.length <= 240) {
    if (ref === 'HEAD') return ref
    if (sha.test(ref)) return ref.toLowerCase()
    if (/^refs\/(heads|tags)\//.test(ref) && !/[\x00-\x20\x7f~^:?*\[\\]|\.\.|@\{|\.$/.test(ref)
      && ref.split('/').every(part => part && !part.startsWith('.') && !part.endsWith('.lock'))) return ref
  }
  throw new Problem(400, '请选择分支或标签，或输入完整的 40 位 Git 提交 SHA')
}

export async function exportSource(repo, ref, workspace, name, recordCommit = () => {}) {
  const gitDir = join(workspace, `${name}.git`)
  const destination = join(workspace, name)
  await mkdir(destination)
  let commit
  try {
    await git(['init', '--bare', gitDir])
    const local = args => git(['--git-dir', gitDir, '--work-tree', destination, '-c', 'core.autocrlf=false', ...args],
      { timeout: 300_000 })
    await local(['fetch', '--depth=1', '--no-tags', '--', repo, validateRef(ref)])
    commit = (await local(['rev-parse', '--verify', 'FETCH_HEAD^{commit}'])).trim()
    if (!sha.test(commit) || (sha.test(ref) && commit !== ref.toLowerCase())) throw new Error('SHA mismatch')
    await local(['read-tree', commit])
    await local(['checkout-index', '--all'])
  } catch {
    throw new Error(`${name} 源码读取失败，请确认引用存在且主机可读取仓库`)
  }
  recordCommit(commit)
  return destination
}

export function adaptDockerfile(original) {
  const source = original.replaceAll('\r\n', '\n')
  const cloneLine = /^RUN git clone [^\s]+ \/smanga-adonis[ \t]*$/gm
  const staticFiles = /^COPY (?:\.\/)?dist\/docker\/? \/app\/smanga-website\/?[ \t]*$/gm
  if ([...source.matchAll(cloneLine)].length !== 1 || [...source.matchAll(staticFiles)].length !== 1) {
    throw new Error('此版本的 Dockerfile 无法接入固定提交，需要适配其后端来源或前端产物路径')
  }
  const syntax = source.match(/^# syntax=[^\n]+\n/)?.[0] || '# syntax=docker/dockerfile:1\n'
  const frontendStage = `FROM node:22-bookworm AS smanga_builder_frontend
WORKDIR /src
COPY . .
RUN npm ci --no-audit --no-fund
RUN npm run build-docker

`
  return syntax + frontendStage + source.replace(/^# syntax=[^\n]+\n/, '')
    .replace(cloneLine, 'COPY --from=smanga_adonis_source / /smanga-adonis')
    .replace(staticFiles, 'COPY --from=smanga_builder_frontend /src/dist/docker /app/smanga-website')
}

export async function packageVersion(directory) {
  const { version } = JSON.parse(await readFile(join(directory, 'package.json'), 'utf8'))
  if (typeof version !== 'string' || !/^[a-z0-9][a-z0-9_.-]{0,80}$/i.test(version)) {
    throw new Error('前端 package.json 中的版本号不能用于镜像标签')
  }
  return version
}
