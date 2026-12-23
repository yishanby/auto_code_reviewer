import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, rmdirSync } from 'node:fs'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { homedir } from 'node:os'
import { commitUrl, type Checkout, type CommitEntry, type Project, type Settings, type WorkItem } from '../shared/model'
import { gitAuth, remoteUrl } from './auth'
import { Store } from './store'
import { clean, contains, hash, InputError, localPath, messageOf, privateDirectory, run, within, type RunOptions } from './system'

export function git(cwd: string, args: string[], options: RunOptions = {}) {
  return run('git', ['-c', `core.hooksPath=${process.platform === 'win32' ? 'NUL' : '/dev/null'}`, '-c', 'core.fsmonitor=false', '-c', 'http.followRedirects=false', '-c', 'protocol.ext.allow=never', '-C', cwd, ...args], options)
}

export function refName(input: string) {
  const name = input.replace(/^refs\/heads\//, '')
  if (!/^[\p{L}\p{N}_][\p{L}\p{N}_.\/-]{0,210}$/u.test(name) || /(?:\.\.|\/\.|\/\/|\.lock(?:\/|$)|[./]$)/.test(name)) throw new InputError('分支名无效或暂不支持。')
  return name
}

export function oid(value: string) {
  if (!/^(?:[\da-f]{40}|[\da-f]{64})$/i.test(value)) throw new InputError('提交标识无效，请重新同步。')
  return value.toLowerCase()
}

export async function revision(path: string, ref: string) {
  if (!ref || ref.startsWith('-') || ref.length > 240 || /[\s\0:]/.test(ref)) throw new InputError('请输入有效的 Git 分支或提交。')
  return oid((await git(path, ['rev-parse', '--verify', '--end-of-options', `${ref}^{commit}`])).trim())
}

export async function validateSource(input: string) {
  const path = localPath(input, true)
  const root = (await git(path, ['rev-parse', '--show-toplevel'])).trim()
  if (relative(realpathSync.native(root), path)) throw new InputError('请指定 Git 仓库根目录，不是子目录。')
  return path
}

export function validateRoot(input: string, projects: Project[], home: string) {
  const root = localPath(input)
  if (contains(root, homedir()) || contains(root, home) || contains(home, root)) throw new InputError('工作树不能覆盖用户主目录或 ReviewFlow 数据目录。')
  for (const project of projects) {
    if (project.path && (contains(project.path, root) || contains(root, project.path))) throw new InputError(`工作树根目录必须与 ${project.slug} 的源码目录分开。`)
  }
  return root
}

export function matchOrigin(project: Project, url: string) {
  const value = decodeURIComponent(url.trim()).replace(/\.git$/i, '').replace(/\/$/, '').toLowerCase()
  const slug = project.slug.toLowerCase()
  if (project.platform === 'github') return [`https://github.com/${slug}`, `git@github.com:${slug}`, `ssh://git@github.com/${slug}`].includes(value)
  const [org, team, repo] = slug.split('/')
  return value.replace(/^https:\/\/[^/]+@dev\.azure\.com\//, 'https://dev.azure.com/') === `https://dev.azure.com/${org}/${team}/_git/${repo}` ||
    value === `git@ssh.dev.azure.com:v3/${slug}` || value === `https://${org}.visualstudio.com/${team}/_git/${repo}` ||
    value === `https://${org}.visualstudio.com/defaultcollection/${team}/_git/${repo}`
}

export async function verifyProject(project: Project) {
  if (!project.path) {
    if (project.platform === 'local') throw new InputError('本地仓库需要源码目录。')
    return
  }
  const source = await validateSource(project.path)
  if (project.platform !== 'local') {
    const origin = await git(source, ['remote', 'get-url', 'origin'])
    if (!matchOrigin(project, origin)) throw new InputError('所选目录的 origin 与目标仓库不匹配。请检查路径或留空使用托管副本。')
  }
}

export async function sourceFor(project: Project, home: string) {
  if (project.path) {
    await verifyProject(project)
    return project.path
  }
  const root = privateDirectory(join(home, 'repositories'))
  const path = join(root, `${project.id}.git`)
  if (!existsSync(path)) await git(root, ['init', '--bare', '--quiet', path])
  if (relative(path, realpathSync.native(path)) || (await git(path, ['rev-parse', '--is-bare-repository'])).trim() !== 'true') throw new InputError('托管源码目录异常。')
  return path
}

export async function cachedCommitTime(home: string, item: WorkItem) {
  const repo = join(home, 'repositories', `${item.project}.git`)
  if (!existsSync(repo) || existsSync(join(repo, 'shallow'))) return
  const base = oid(item.base)
  const head = oid(item.head)
  const env = { GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' }
  const objects = await git(repo, [`--git-dir=${repo}`, 'cat-file', '--batch-check=%(objecttype)'], { input: `${base}\n${head}\n`, env })
  if (objects.trim().split(/\r?\n/).some(type => type !== 'commit')) return
  // Committer dates need not be monotonic; a backdated tip can have a newer parent.
  const log = await git(repo, [`--git-dir=${repo}`, 'log', '--format=%ct', `${base}..${head}`, '--'], { env })
  return log.trim().split(/\r?\n/).reduce((latest, seconds) => Math.max(latest, Number(seconds) * 1000), 0)
}

export async function listCommits(repo: string, base: string, head: string, item?: Pick<WorkItem, 'platform' | 'url'>, gitDir?: string): Promise<CommitEntry[]> {
  const env = { GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' }
  const prefix = gitDir ? [`--git-dir=${gitDir}`] : []
  const range = base === head ? ['-n', '1', oid(head)] : ['--reverse', '-n', '250', `${oid(base)}..${oid(head)}`]
  const raw = await git(repo, [...prefix, 'log', '--format=%H%x1f%an%x1f%ct%x1f%s%x1e', ...range, '--'], { env, limit: 2_000_000 })
  const entries: CommitEntry[] = []
  for (const record of raw.split('\x1e')) {
    const trimmed = record.trim()
    if (!trimmed) continue
    const [sha, author, seconds, ...rest] = trimmed.split('\x1f')
    if (!sha || !/^[0-9a-f]{40,64}$/i.test(sha)) continue
    entries.push({
      sha: sha.toLowerCase(),
      author: clean(author || 'unknown').slice(0, 120),
      date: (Number(seconds) || 0) * 1000,
      title: clean(rest.join(' ').split(/\r?\n/)[0] || '(no message)').slice(0, 300),
      url: item ? commitUrl(item, sha.toLowerCase()) : undefined,
    })
  }
  return entries
}

export async function cachedCommits(home: string, project: Project, item: WorkItem): Promise<CommitEntry[] | undefined> {
  if (!item.base || !item.head) return undefined
  const candidates = [project.path, join(home, 'repositories', `${item.project}.git`)].filter(Boolean)
  const base = oid(item.base)
  const head = oid(item.head)
  const env = { GIT_NO_LAZY_FETCH: '1', GIT_NO_REPLACE_OBJECTS: '1' }
  for (const repo of candidates) {
    if (!existsSync(repo) || existsSync(join(repo, 'shallow'))) continue
    const bare = repo.endsWith('.git') && !existsSync(join(repo, '.git'))
    const prefix = bare ? [`--git-dir=${repo}`] : []
    try {
      const objects = await git(repo, [...prefix, 'cat-file', '--batch-check=%(objecttype)'], { input: `${base}\n${head}\n`, env })
      if (objects.trim().split(/\r?\n/).some(type => type !== 'commit')) continue
      return await listCommits(repo, base, head, item, bare ? repo : undefined)
    } catch { continue }
  }
  return undefined
}

export async function remoteHead(source: string, project: Project, settings: Settings, branch: string, signal?: AbortSignal) {
  const result = await git(source, ['ls-remote', '--heads', remoteUrl(project), `refs/heads/${refName(branch)}`], { env: await gitAuth(project, settings), signal })
  return result.trim() ? oid(result.split(/\s/)[0]) : ''
}

export async function fetchCommit(source: string, project: Project, settings: Settings, sha: string, signal?: AbortSignal) {
  const commit = oid(sha)
  if (await revision(source, commit).catch(() => '') === commit) return
  if (project.platform === 'local') throw new InputError('本地提交不存在。')
  await git(source, ['fetch', '--no-tags', '--no-write-fetch-head', '--no-recurse-submodules', remoteUrl(project), commit], { env: await gitAuth(project, settings), timeout: 240000, signal })
  if (await revision(source, commit) !== commit) throw new Error('未能获取指定提交。')
}

const diffOptions = ['--no-ext-diff', '--no-textconv', '--no-color']
const privateFile = /(^|\/)(?:\.env(?:\..*)?|\.git(?:\/|$)|\.npmrc|\.netrc|id_rsa|credentials(?:\..*)?|[^/]+\.(?:pem|pfx|p12|key|keystore))$/i

export async function compare(source: string, base: string, head: string, working = false) {
  const range = working ? [oid(head)] : [`${oid(base)}...${oid(head)}`]
  const stat = await git(source, ['diff', ...diffOptions, '--numstat', '-z', '--no-renames', ...range, '--'])
  const files: string[] = []
  let added = 0
  let removed = 0
  for (const record of stat.split('\0').filter(Boolean)) {
    const [plus, minus, ...parts] = record.split('\t')
    const name = parts.join('\t')
    if (privateFile.test(name)) throw new InputError('变更包含私密配置文件，请从评审范围中排除。')
    files.push(name)
    added += Number(plus) || 0
    removed += Number(minus) || 0
  }
  const patch = await git(source, ['diff', ...diffOptions, '--unified=4', ...range, '--'], { limit: 5_000_000 })
  return { added, removed, files: files.length, paths: files, patch: clean(patch), fingerprint: hash(patch) }
}

export async function localReview(project: Project): Promise<WorkItem> {
  await verifyProject(project)
  const working = project.head === 'WORKTREE'
  const head = await revision(project.path, working ? 'HEAD' : project.head)
  const base = working ? head : await revision(project.path, project.base)
  const diff = await compare(project.path, base, head, working)
  const id = `local:${project.id}`
  return {
    id, session: id, project: project.id, origin: project.id, platform: 'local', kind: 'review', number: 0,
    title: working ? '本地未提交改动' : `${project.head} → ${project.base}`, description: '', author: '本地', updated: Date.now(),
    source: project.head, target: working ? 'HEAD' : project.base, head, base, reviewToken: `${base}:${head}:${diff.fingerprint}`,
    files: diff.files, added: diff.added, removed: diff.removed, checks: [], approvals: [], requested: [], comments: [], state: 'idle', note: '',
  }
}

async function repositoryCommon(path: string) {
  const dir = (await git(path, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim()
  return realpathSync.native(dir)
}

async function assertOwned(tree: Checkout) {
  const path = realpathSync.native(tree.path)
  const root = realpathSync.native(tree.root)
  if (relative(root, tree.root) || relative(path, tree.path) || !within(root, path) || relative(dirname(dirname(path)), root) || basename(dirname(path)) !== `rf-${tree.id}` || !lstatSync(join(path, '.git')).isFile()) {
    throw new InputError('工作树路径与登记记录不一致，已拒绝操作。')
  }
  if (relative(await repositoryCommon(path), await repositoryCommon(tree.source))) throw new InputError('工作树不再属于已登记的仓库。')
  const entries = (await git(tree.source, ['worktree', 'list', '--porcelain', '-z'])).split('\0\0')
  const match = entries.find(entry => !relative(entry.split('\0')[0].slice(9), path))
  if (!match?.includes('\0detached') || match.includes('\0locked')) throw new InputError('该工作树不在托管状态或已被锁定。')
}

export async function inspectTree(tree: Checkout) {
  await assertOwned(tree)
  const head = await revision(tree.path, 'HEAD')
  const changed = !!(await git(tree.path, ['status', '--porcelain=v1', '-z', '--untracked-files=all']))
  return { head, changed }
}

async function includesCommit(path: string, tip: string, ancestor: string) {
  if (tip === ancestor) return true
  const base = await git(path, ['--no-replace-objects', 'merge-base', oid(tip), oid(ancestor)], { allowed: [0, 1] })
  return base.trim() === ancestor
}

export async function prepareTree(store: Store, project: Project, source: string, item: WorkItem, sha: string, readOnly: boolean, branch: string) {
  const id = hash([project.id, item.session, readOnly ? 'read' : 'write'].join('/')).slice(0, 18)
  const existing = store.get('tree', id) ?? (readOnly ? store.rows('tree')
    .filter(tree => tree.readOnly && tree.project === project.id && tree.session === item.session)
    .sort((left, right) => right.created - left.created)[0] : undefined)
  if (existing) {
    if (relative(existing.source, source)) throw new InputError('源码目录已更改，请先检查该会话原工作树。')
    const status = await inspectTree(existing)
    if (status.head !== existing.sha) {
      // Only adopt an external advance that is already part of this PR's synchronized history.
      const samePr = item.kind === 'mine' && !item.fork && !item.closed && item.platform !== 'local' &&
        !readOnly && !existing.readOnly && existing.item === item.id && existing.branch === branch &&
        branch === item.source && sha === item.head
      if (!samePr || status.changed || existing.blocked || !await includesCommit(existing.path, status.head, existing.sha) ||
          !await includesCommit(existing.path, sha, status.head)) {
        throw new InputError('工作树 HEAD 已被外部更改，保留现场，请检查后再继续。')
      }
    }
    if (readOnly && status.changed) throw new InputError('只读快照存在本地改动，已保留。')
    if (status.head !== sha) {
      if (status.changed || existing.blocked) throw new InputError('远端已有新提交，本地工作树仍有改动。请先处理本地改动，系统不会强制覆盖。')
      await git(existing.path, ['checkout', '--detach', '--no-overwrite-ignore', oid(sha)])
    }
    const updated = { ...existing, sha, item: item.id, changed: status.changed,
      changeHash: status.changed ? existing.changeHash : undefined, branch, lastUsed: Date.now() }
    store.put('tree', updated)
    return updated
  }
  const root = privateDirectory(validateRoot(store.settings.root, store.rows('project'), store.home))
  const parent = join(root, `rf-${id}`)
  if (relative(privateDirectory(parent), parent)) throw new InputError('工作树父目录不是普通目录。')
  const repo = project.slug.split('/').at(-1)!.replace(/[^\p{L}\p{N}_.-]/gu, '-')
  const path = join(parent, repo)
  if (!within(parent, path) || existsSync(path)) throw new InputError('目标工作树路径已被占用，未覆盖已有目录。')
  await git(source, ['worktree', 'add', '--detach', '--quiet', path, oid(sha)], { timeout: 180000 })
  const tree: Checkout = { id, session: item.session, project: project.id, item: item.id, root, source, path, sha, branch, readOnly, changed: false, created: Date.now() }
  store.put('tree', tree)
  await assertOwned(tree)
  return tree
}

export async function cleanupReason(store: Store, tree: Checkout) {
  if (store.rows('run').some(job => job.session === tree.session && ['queued', 'running'].includes(job.state))) return '正在使用'
  const item = store.get('item', tree.item)
  if (!item) return '缺少关联任务'
  if (tree.blocked) return tree.blocked
  try {
    const { head, changed } = await inspectTree(tree)
    if (changed) return '有未提交的改动'
    if (head !== tree.sha) return '有外部或未推送提交'
    if (!tree.readOnly && !item.closed) return '开发工作尚未关闭'
    if (!tree.readOnly && tree.pushed !== head) return '无法确认已推送'
    if ((await git(tree.path, ['status', '--porcelain', '--ignored=matching'])).trim()) return '包含忽略文件'
    return ''
  } catch (error) { return messageOf(error) }
}

export async function release(store: Store, id: string) {
  const tree = store.get('tree', id)
  if (!tree) throw new InputError('未登记的工作树。')
  const blocked = await cleanupReason(store, tree)
  if (blocked) throw new InputError(`不能回收：${blocked}`)
  if (store.rows('run').some(job => job.session === tree.session && ['queued', 'running'].includes(job.state))) throw new InputError('任务已恢复执行。')
  await git(tree.source, ['worktree', 'remove', tree.path])
  store.remove('tree', tree.id)
  const parent = dirname(tree.path)
  if (existsSync(parent) && basename(parent) === `rf-${tree.id}` && !relative(dirname(parent), tree.root) && !relative(realpathSync.native(parent), parent)) {
    try { rmdirSync(parent) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOTEMPTY') console.warn('未移除空工作树目录:', messageOf(error))
    }
  }
}

export async function changedFiles(tree: Checkout) {
  await assertOwned(tree)
  const files = (await git(tree.path, ['status', '--porcelain=v1', '--no-renames', '--untracked-files=all', '-z'])).split('\0').filter(Boolean).map(line => line.slice(3))
  if (files.length > 150) throw new InputError('变更文件过多，已保留在工作树，未推送。')
  for (const file of files) {
    if (privateFile.test(file) || /(^|\/)(\.github\/workflows|\.git|node_modules|\.codex)\//i.test(file) || !within(tree.path, resolve(tree.path, file))) throw new InputError('改动包含不允许自动发布的路径。')
    const path = join(tree.path, file)
    if (existsSync(path) && (!lstatSync(path).isFile() || !within(tree.path, realpathSync.native(path)) || lstatSync(path).size > 2_000_000)) throw new InputError('改动包含链接或超大文件，未自动发布。')
  }
  return files
}

export async function previewChanges(tree: Checkout) {
  const files = await changedFiles(tree)
  const tracked = await git(tree.path, ['diff', ...diffOptions, 'HEAD', '--'])
  const untracked = (await git(tree.path, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean)
  let patch = tracked
  for (const name of untracked) {
    if (patch.length >= 150000) break
    if (!files.includes(name)) continue
    const body = readFileSync(join(tree.path, name), 'utf8')
    patch += `\n+++ ${name}\n${body.includes('\0') ? '[二进制文件]' : body.split('\n').map(line => `+${line}`).join('\n')}`
  }
  return { files, patch: clean(patch.slice(0, 150000)), truncated: patch.length > 150000 }
}

export async function changesDigest(tree: Checkout) {
  const files = await changedFiles(tree)
  const recorded = files.sort().map(file => {
    const path = join(tree.path, file)
    return [file, existsSync(path) ? hash(readFileSync(path).toString('base64')) : 'removed']
  })
  return hash(JSON.stringify(recorded))
}

function nearestDir(root: string, file: string, match: (dir: string) => boolean) {
  let current = dirname(resolve(root, file))
  while (contains(root, current)) {
    if (match(current)) return current
    if (current === root) break
    current = dirname(current)
  }
  return undefined
}

function hasFileMatching(dir: string, pattern: RegExp) {
  try { return readdirSync(dir).some(name => pattern.test(name)) } catch { return false }
}

const pythonTest = /^(?:test_.*|.*_test)\.py$/i

function hasPythonRoot(dir: string) {
  return ['pyproject.toml', 'pytest.ini', 'setup.cfg'].some(name => existsSync(join(dir, name))) ||
    existsSync(join(dir, 'tests')) && hasFileMatching(join(dir, 'tests'), pythonTest) ||
    basename(dir).toLowerCase() !== 'tests' && hasFileMatching(dir, pythonTest)
}

function packageTestCommand(dir: string, npmPath: string): [string, string[], string] | undefined {
  const pkgPath = join(dir, 'package.json')
  if (!existsSync(pkgPath)) return undefined
  try {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { scripts?: Record<string, string> }
    const testScript = pkg.scripts?.test?.trim()
    if (testScript && !/no test specified/i.test(testScript)) return [process.execPath, [npmPath, 'test'], 'npm test']
    if (pkg.scripts?.build?.trim()) return [process.execPath, [npmPath, 'run', 'build'], 'npm run build']
  } catch { return undefined }
  return undefined
}

export function detectTargets(root: string, files: string[], npmPath: string) {
  const targets = new Map<string, { cwd: string; program: string; args: string[]; label: string }>()
  const add = (cwd: string, program: string, args: string[], label: string) => {
    const rel = relative(root, cwd).replace(/\\/g, '/')
    const key = `${label}\0${cwd}`
    if (!targets.has(key)) targets.set(key, { cwd, program, args, label: rel ? `${label} (${rel})` : label })
  }
  for (const file of files) {
    const lower = file.toLowerCase()
    if (lower.endsWith('.py')) {
      const dir = nearestDir(root, file, hasPythonRoot)
      if (dir) add(dir, 'python', ['-m', 'pytest'], 'pytest')
    } else if (lower.endsWith('.rs') || /(^|\/)cargo\.(toml|lock)$/.test(lower)) {
      const dir = nearestDir(root, file, d => existsSync(join(d, 'Cargo.toml')))
      if (dir) add(dir, 'cargo', ['test', '--locked'], 'cargo test')
    } else if (/\.(c|m)?(j|t)sx?$/.test(lower) || /(^|\/)package(-lock)?\.json$/.test(lower)) {
      const dir = nearestDir(root, file, d => existsSync(join(d, 'package.json')))
      const command = dir && packageTestCommand(dir, npmPath)
      if (dir && command) add(dir, command[0], command[1], command[2])
    } else if (lower.endsWith('.cs') || lower.endsWith('.csproj') || lower.endsWith('.sln')) {
      const dir = nearestDir(root, file, d => hasFileMatching(d, /\.(csproj|sln)$/i))
      if (dir) add(dir, 'dotnet', ['test', '--no-restore'], 'dotnet test')
    }
  }
  return [...targets.values()]
}

function runnerCwds(root: string, test: Exclude<Project['test'], 'none' | 'auto'>, files: string[]) {
  const markers: Record<Exclude<Project['test'], 'none' | 'auto'>, (dir: string) => boolean> = {
    node: d => existsSync(join(d, 'package.json')),
    npm: d => existsSync(join(d, 'package.json')),
    pytest: hasPythonRoot,
    dotnet: d => hasFileMatching(d, /\.(csproj|sln)$/i),
    cargo: d => existsSync(join(d, 'Cargo.toml')),
  }
  if (markers[test](root)) return [root]
  const dirs = new Set<string>()
  for (const file of files) {
    const dir = nearestDir(root, file, markers[test])
    if (dir) dirs.add(dir)
  }
  return dirs.size ? [...dirs] : [root]
}

export async function verifyChanges(tree: Checkout, project: Project, signal: AbortSignal) {
  await git(tree.path, ['diff', '--check', 'HEAD'], { signal })
  if (project.test === 'none') return 'git diff --check 通过；未配置项目测试'
  const npmPath = process.env.npm_execpath || join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js')
  const files = await changedFiles(tree)
  if (project.test === 'auto') {
    const targets = detectTargets(tree.path, files, npmPath)
    if (!targets.length && project.mode === 'publish') throw new InputError('未匹配到子项目测试，已停止发布。请指定验证方式。')
    if (!targets.length) return 'git diff --check 通过；未匹配到子项目测试'
    for (const target of targets) await run(target.program, target.args, { signal, cwd: target.cwd, timeout: 600000 })
    return `auto 验证通过：${targets.map(target => target.label).join('、')}`
  }
  const commands: Record<Exclude<Project['test'], 'none' | 'auto'>, [string, string[]]> = {
    node: [process.execPath, ['--test']], npm: [process.execPath, [npmPath, 'test']],
    pytest: ['python', ['-m', 'pytest']], dotnet: ['dotnet', ['test', '--no-restore']],
    cargo: ['cargo', ['test', '--locked']],
  }
  const [program, args] = commands[project.test]
  const cwds = runnerCwds(tree.path, project.test, files)
  for (const cwd of cwds) await run(program, args, { signal, cwd, timeout: 600000 })
  const scoped = cwds.map(cwd => relative(tree.path, cwd).replace(/\\/g, '/')).filter(Boolean)
  return scoped.length ? `${project.test} 测试通过（${scoped.join('、')}）` : `${project.test} 测试通过`
}
