import { spawn } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from 'node:path'

export const dataHome = resolve(process.env.REVIEWFLOW_HOME || join(homedir(), '.reviewflow'))
export const defaultRoot = join(homedir(), '.codex', 'worktrees')
export const hash = (text: string) => createHash('sha256').update(text).digest('hex')
export const randomId = () => randomUUID()
export const credentialPattern = /^(?:REVIEWFLOW_[A-Z0-9_]{1,48}_(?:TOKEN|PAT)|AZURE_DEVOPS_EXT_PAT)$/

export class InputError extends Error {
  status: number
  constructor(message: string, status = 400) {
    super(message)
    this.status = status
  }
}

export function clean(text: string) {
  return text.replace(/https?:\/\/[^\s/@]+@/gi, 'https://[redacted]@')
    .replace(/(authorization\s*[:=]\s*(?:basic|bearer)\s+)[^\s]+/gi, '$1[redacted]')
    .replace(/\b(?:gh[pousr]_|github_pat_|sk-)[a-zA-Z0-9_-]{12,}/g, '[redacted]')
    .replace(/((?:password|access_token|client_secret|api[_-]?key|token)\s*[:=]\s*["']?)[^\s"'&,]+/gi, '$1[redacted]')
}

export function messageOf(error: unknown) {
  return clean(error instanceof Error ? error.message : String(error)).slice(0, 1300)
}

export function within(parent: string, child: string) {
  const segment = relative(parent, child)
  return !!segment && segment !== '..' && !segment.startsWith(`..${sep}`) && !isAbsolute(segment)
}

export function contains(parent: string, child: string) {
  return !relative(parent, child) || within(parent, child)
}

export function localPath(input: string, required = false) {
  if (!input || !isAbsolute(input) || input.includes('\0') || /^[\\/]{2}/.test(input)) throw new InputError('请输入本机目录的绝对路径。')
  const path = resolve(input)
  if (path === parse(path).root) throw new InputError('不能选择磁盘根目录。')
  if (existsSync(path)) {
    if (!statSync(path).isDirectory()) throw new InputError('该路径不是目录。')
    return realpathSync.native(path)
  }
  if (required) throw new InputError('目录不存在，请确认本地路径。')
  let parent = dirname(path)
  while (!existsSync(parent) && parent !== dirname(parent)) parent = dirname(parent)
  if (!existsSync(parent)) throw new InputError('本地磁盘不存在。')
  return resolve(realpathSync.native(parent), relative(parent, path))
}

export function privateDirectory(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 })
  return realpathSync.native(path)
}

export function environment() {
  const allowed = /^(?:path|pathext|systemroot|windir|comspec|programfiles(?:\(x86\))?|programdata|commonprogramfiles|appdata|localappdata|userprofile|username|home|homedrive|homepath|tmp|temp|tmpdir|lang|language|lc_\w+|term|shell|processor_architecture|number_of_processors|ssl_cert_file|node_extra_ca_certs|XDG_CONFIG_HOME|XDG_DATA_HOME|XDG_CACHE_HOME|http_proxy|https_proxy|no_proxy)$/i
  const result: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0', GCM_INTERACTIVE: 'Never', NO_COLOR: '1', CI: 'true' }
  for (const [key, value] of Object.entries(process.env)) if (allowed.test(key)) result[key] = value
  return result
}

export interface RunOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  input?: string
  limit?: number
  timeout?: number
  allowed?: number[]
  signal?: AbortSignal
  lines?: (line: string) => void
  includeStderr?: boolean
}

export function run(program: string, args: string[], options: RunOptions = {}): Promise<string> {
  return new Promise((resolveResult, reject) => {
    if (options.signal?.aborted) return reject(new Error('任务已取消'))
    const child = spawn(program, args, {
      env: { ...environment(), ...options.env }, cwd: options.cwd, shell: false, windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'], detached: process.platform !== 'win32',
    })
    let stdout = ''
    let stderr = ''
    let pending = ''
    let failed = ''
    const limit = options.limit ?? 4 * 1024 * 1024
    const terminate = (reason: string) => {
      if (failed || !child.pid || child.exitCode !== null) return
      failed = reason
      if (process.platform === 'win32') {
        const killer = spawn('taskkill.exe', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' })
        killer.once('error', () => child.kill())
      } else {
        try { process.kill(-child.pid, 'SIGKILL') } catch { child.kill() }
      }
    }
    const cancel = () => terminate('任务已取消')
    options.signal?.addEventListener('abort', cancel, { once: true })
    const timeout = setTimeout(() => terminate('执行超时，已停止本次操作'), options.timeout ?? 90000)
    child.stdout.setEncoding('utf8')
    child.stderr.setEncoding('utf8')
    child.stdout.on('data', (chunk: string) => {
      if (failed) return
      if (stdout.length + chunk.length > limit) return terminate('命令输出过大，请缩小本次变更范围。')
      stdout += chunk
      if (options.lines) {
        const entries = (pending + chunk).split('\n')
        pending = entries.pop() ?? ''
        for (const line of entries) options.lines(line)
      }
    })
    child.stderr.on('data', (chunk: string) => { stderr = (stderr + chunk).slice(-6000) })
    child.once('error', error => { failed = `无法启动 ${program}：${messageOf(error)}` })
    child.stdin.on('error', () => {})
    child.once('close', code => {
      clearTimeout(timeout)
      options.signal?.removeEventListener('abort', cancel)
      if (pending) options.lines?.(pending)
      if (failed) reject(new Error(failed))
      else if (code === null || !(options.allowed ?? [0]).includes(code)) {
        const detail = clean((stderr || stdout).trim()).slice(-1100)
        reject(new Error(`${program} 执行失败 (${code})${detail ? `：${detail}` : ''}`))
      } else resolveResult(options.includeStderr ? `${stdout}\n${stderr}` : stdout)
    })
    child.stdin.end(options.input ?? '')
  })
}
