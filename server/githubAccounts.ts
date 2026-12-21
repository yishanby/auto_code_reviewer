import { z } from 'zod'
import type { GitHubAccounts } from '../shared/model'
import { InputError, run } from './system'

// Enterprise managed users can have an underscore and an enterprise suffix.
export const githubAccountRef = /^(gh|gcm):((?!gh[pousr]_|github_pat_)[A-Za-z0-9][A-Za-z0-9_-]{0,38})$/

export async function githubAccounts(execute = run): Promise<GitHubAccounts> {
  const [cli, manager] = await Promise.allSettled([
    execute('gh', ['auth', 'status', '--hostname', 'github.com', '--json', 'hosts', '--jq',
      '.hosts["github.com"][]? | select(.state == "success") | .login'], { env: { GH_PROMPT_DISABLED: '1' }, timeout: 15000 }),
    // GCM on Windows writes the account list to stderr even on success.
    execute('git', ['credential-manager', 'github', 'list', '--url', 'https://github.com', '--no-ui'],
      { includeStderr: true, timeout: 15000 }),
  ])
  const accounts: GitHubAccounts['accounts'] = []
  const warnings: string[] = []
  const seen = new Set<string>()
  for (const [provider, result] of [['gh', cli], ['gcm', manager]] as const) {
    if (result.status === 'rejected') {
      warnings.push(`${provider === 'gh' ? 'GitHub CLI' : 'Git Credential Manager'} 账号列表不可用。`)
      continue
    }
    for (const line of result.value.split(/\r?\n/)) {
      const login = line.trim()
      const reference = `${provider}:${login}`
      if (!githubAccountRef.test(reference) || seen.has(reference.toLowerCase())) continue
      seen.add(reference.toLowerCase())
      accounts.push({ login, provider, reference })
    }
  }
  return { accounts, warnings }
}

export async function githubAccountAuthorization(reference: string, git: boolean, execute = run) {
  const match = githubAccountRef.exec(reference)
  if (!match) throw new InputError('GitHub 账号引用无效。')
  const [, provider, login] = match
  let token: string
  try {
    if (provider === 'gh') {
      token = (await execute('gh', ['auth', 'token', '--hostname', 'github.com', '--user', login],
        { env: { GH_PROMPT_DISABLED: '1' }, timeout: 15000 })).trim()
    } else {
      const response = await execute('git', ['credential-manager', 'get'], {
        input: `protocol=https\nhost=github.com\nusername=${login}\n\n`, timeout: 15000,
      })
      token = /^password=([^\r\n]+)$/m.exec(response)?.[1] ?? ''
    }
  } catch {
    // A credential helper failure can include sensitive output. Never surface its raw error.
    throw new InputError(`无法使用 ${reference}，请在对应工具中重新登录。`, 401)
  }
  if (!token || /\s/.test(token)) throw new InputError(`${reference} 没有可用的登录凭据。`, 401)
  const bearer = `Bearer ${token}`
  const response = await fetch('https://api.github.com/user', {
    headers: { Authorization: bearer, Accept: 'application/vnd.github+json', 'User-Agent': 'ReviewFlow-local' },
    redirect: 'error', signal: AbortSignal.timeout(15000),
  })
  if (!response.ok) throw new InputError(`无法验证 ${reference}（GitHub HTTP ${response.status}），未改用其他账号。`, response.status)
  const viewer = z.object({ login: z.string() }).parse(await response.json())
  if (viewer.login.toLowerCase() !== login.toLowerCase()) throw new InputError(`实际 GitHub 身份与 ${reference} 不符，已停止操作。`, 403)
  return git ? `Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}` : bearer
}
