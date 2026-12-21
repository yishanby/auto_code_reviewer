import type { Project, Settings } from '../shared/model'
import { githubAccountAuthorization, githubAccountRef } from './githubAccounts'
import { credentialPattern, InputError } from './system'

let cachedAzure: { token: string; expiresOnTimestamp: number } | undefined

async function azureCli() {
  if (!cachedAzure || cachedAzure.expiresOnTimestamp <= Date.now() + 120000) {
    const { AzureCliCredential } = await import('@azure/identity')
    try {
      const credential = new AzureCliCredential({ tenantId: process.env.REVIEWFLOW_AZURE_TENANT_ID || undefined })
      cachedAzure = await credential.getToken('499b84ac-1321-427f-aa17-267ca6975798/.default')
    } catch {
      throw new InputError('Azure CLI 无法取得 Azure DevOps 的授权，请在本机运行 az login，或改用对应的 PAT 环境变量。')
    }
  }
  return `Bearer ${cachedAzure.token}`
}

export function identity(project: Project, settings: Settings) {
  return project.identity || (project.platform === 'github' ? settings.githubIdentity : settings.azureIdentity)
}

export function validIdentity(platform: Project['platform'], value: string) {
  if (platform === 'local') return !value
  if (platform === 'github' && (value === 'gh' || githubAccountRef.test(value))) return true
  if (platform === 'azure' && value === 'az') return true
  return credentialPattern.test(value) && (platform === 'github' ? value.endsWith('_TOKEN') : value.endsWith('_PAT'))
}

export async function authorization(project: Project, settings: Settings, git = false) {
  const name = identity(project, settings)
  if (project.platform === 'github' && name === 'gh') return 'gh'
  if (project.platform === 'github' && githubAccountRef.test(name)) return githubAccountAuthorization(name, git)
  if (project.platform === 'azure' && name === 'az') return azureCli()
  if (!validIdentity(project.platform, name)) throw new InputError('凭据类型与平台不匹配。GitHub 选用 _TOKEN，Azure DevOps 选用 _PAT。')
  const token = process.env[name]?.trim()
  if (!token) throw new InputError(`服务进程未设置 ${name}。设置后重启 ReviewFlow，或更换此仓库的凭据。`)
  if (project.platform === 'github' && !git) return `Bearer ${token}`
  const user = project.platform === 'github' ? 'x-access-token' : ''
  return `Basic ${Buffer.from(`${user}:${token}`).toString('base64')}`
}

export function remoteUrl(project: Project) {
  const [owner, team, name] = project.slug.split('/').map(encodeURIComponent)
  if (project.platform === 'github') return `https://github.com/${owner}/${team}.git`
  if (project.platform === 'azure') return `https://dev.azure.com/${owner}/${team}/_git/${name}`
  throw new InputError('本地项目没有远端操作。')
}

export async function gitAuth(project: Project, settings: Settings) {
  const auth = await authorization(project, settings, true)
  return {
    GIT_CONFIG_COUNT: '2', GIT_CONFIG_KEY_0: 'credential.helper', GIT_CONFIG_VALUE_0: '',
    GIT_CONFIG_KEY_1: auth === 'gh' ? 'credential.https://github.com.helper' : `http.${remoteUrl(project)}.extraHeader`,
    GIT_CONFIG_VALUE_1: auth === 'gh' ? '!gh auth git-credential' : `Authorization: ${auth}`,
  }
}
