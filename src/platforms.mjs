import { Problem } from './process.mjs'

export const platforms = ['linux/amd64', 'linux/arm64']
export const dualPlatform = platforms.join(',')

export function buildPlatforms(value) {
  if (value === dualPlatform) return platforms
  if (platforms.includes(value)) return [value]
  throw new Problem(400, '请选择 AMD64、ARM64 或双平台构建')
}

export function architecture(arch) {
  if (arch === 'x86_64') return 'amd64'
  if (arch === 'aarch64') return 'arm64'
  return arch
}

export function basePlatform(target) {
  if (typeof target !== 'string') return ''
  const [os, arch] = target.split('/')
  return os && arch ? `${os}/${architecture(arch)}` : ''
}

export function parseBuilder(text) {
  const field = (section, key) => section.match(new RegExp(`^[ \\t]*${key}:[ \\t]*([^\\r\\n]+)`, 'm'))?.[1].trim()
  const [header, ...nodeSections] = text.split(/^[ \t]*Nodes:[ \t]*\r?\n/m)
  const nodes = (nodeSections[0] || '').split(/(?=^[ \t]*Name:[ \t]*)/m).filter(section => field(section, 'Name')).map(section => ({
    name: field(section, 'Name'), endpoint: field(section, 'Endpoint'), status: field(section, 'Status'),
    platforms: (field(section, 'Platforms') || '').split(',').map(item => item.trim().replace(/\*$/, '')).filter(Boolean),
  }))
  return { driver: field(header, 'Driver'), nodes }
}

export function selectBuilders(builders, configured, allowEmulation) {
  return Object.fromEntries(platforms.map(target => {
    const names = [...new Set([configured[target], 'default'].filter(Boolean))]
    const candidates = names.map(name => builders.find(node => node.builder === name)).filter(node =>
      node?.status === 'running' && node.os === 'linux' && node.arch && node.platforms.some(item => basePlatform(item) === target))
    const native = candidates.find(node => `linux/${node.arch}` === target)
    const node = native || (allowEmulation ? candidates[0] : undefined)
    return [target, node ? { mode: native ? 'native' : 'emulated', builder: node.builder, node: node.name, arch: node.arch }
      : { mode: 'unavailable', emulationAvailable: candidates.length > 0 }]
  }))
}

export function confirmPlan(targets, current, expected, allowEmulation) {
  return Object.fromEntries(targets.map(target => {
    const route = current[target]
    if (!route || route.mode === 'unavailable') throw new Problem(409, `${target} 当前无可用的 Buildx 节点`)
    if (route.mode === 'emulated' && allowEmulation !== true) throw new Problem(409, `${target} 需要在本次任务确认使用模拟构建`)
    if (expected && ['mode', 'builder', 'node', 'arch'].some(key => route[key] !== expected[target]?.[key])) {
      throw new Problem(409, `${target} 的执行节点或执行方式已变化，请刷新主机状态后重新提交`)
    }
    return [target, route]
  }))
}
