import { spawn } from 'node:child_process'
import { StringDecoder } from 'node:string_decoder'

export class Problem extends Error {
  constructor(status, message) {
    super(message)
    this.status = status
  }
}

export function run(executable, args, { cwd, env, log, timeout = 60_000 } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    const stdout = new StringDecoder()
    const stderr = new StringDecoder()
    let output = ''
    let errors = ''
    let expired = false
    const timer = timeout && setTimeout(() => {
      expired = true
      child.kill('SIGKILL')
    }, timeout)
    const collect = (stream, decoder, write) => {
      const emit = chunk => {
        if (!chunk) return
        if (log) log(chunk)
        else write(chunk)
      }
      stream.on('data', chunk => emit(decoder.write(chunk)))
      stream.on('end', () => emit(decoder.end()))
    }
    collect(child.stdout, stdout, chunk => { output += chunk })
    collect(child.stderr, stderr, chunk => { errors = (errors + chunk).slice(-32_768) })
    child.once('error', error => {
      clearTimeout(timer)
      reject(new Error(`${executable} 无法运行：${error.code || error.message}`))
    })
    child.once('close', (code, signal) => {
      clearTimeout(timer)
      if (expired) reject(new Error(`${executable} 执行超时`))
      else if (code === 0) resolve(output)
      else reject(new Error(errors.trim() || `${executable} 已退出（${signal || code}）`))
    })
  })
}
