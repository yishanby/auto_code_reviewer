import { basename, relative } from 'node:path'
import { z } from 'zod'
import { canEdit, isWork, type Diagnostics, type DiffPreview, type Project, type ProjectInput, type WorkItem } from '../shared/model'
import { codexProgram, localCodex, type Assistant } from './codex'
import { validIdentity } from './auth'
import { ManualApprovals } from './approvals'
import { cleanupReason, compare, localReview, previewChanges, release, validateRoot, verifyProject } from './git'
import { clientFor, type ClientFactory } from './providers'
import type { Feed } from './providers/api'
import { assign, ingestTask, reconcile } from './reconcile'
import { sampleSource } from './sample'
import { Store } from './store'
import { clean, credentialPattern, hash, InputError, localPath, messageOf, randomId, run } from './system'
import { Worker } from './worker'

const tokenRef = z.string().trim().max(80).regex(credentialPattern, '只能填写命名的环境变量引用，不要输入令牌。')
const ghRef = z.union([z.literal('gh'), tokenRef])
const adoRef = z.union([z.literal('az'), tokenRef])
const short = z.string().trim().max(240)
const settingsSchema = z.object({
  root: z.string().trim().min(1).max(900), interval: z.number().int().min(30).max(86400),
  autoReview: z.boolean(), autoValidate: z.boolean(), autoFix: z.boolean(), autoReply: z.boolean(),
  pullTasks: z.boolean(), pullIssues: z.boolean(), autoImplement: z.boolean(), authors: z.array(short).max(300),
  routes: z.record(z.string().min(1).max(400), z.string().max(100)), githubIdentity: ghRef, azureIdentity: adoRef,
}).strict()

const projectSchema = z.object({
  id: z.string().optional(), platform: z.enum(['local', 'github', 'azure']), slug: short,
  path: z.string().trim().max(900).default(''), identity: z.union([z.literal(''), ghRef, adoRef]).default(''),
  mode: z.enum(['review', 'comment', 'edit', 'publish']).default('review'), test: z.enum(['none', 'npm', 'node', 'dotnet', 'pytest']).default('none'),
  enabled: z.boolean().default(true), base: short.default('HEAD~1'), head: short.default('HEAD'), user: short.default(''),
  confirm: short.optional(),
}).strict()

function slugValid(input: ProjectInput) {
  const parts = input.slug.split('/')
  if (input.platform === 'github') return parts.length === 2 && /^[\w-]+$/.test(parts[0]) && /^[\w.-]+$/.test(parts[1]) && !/^\.+$/.test(parts[1])
  if (input.platform === 'azure') return parts.length === 3 && /^[\w-]+$/.test(parts[0]) && parts.every(part => part === part.trim() && /^[\p{L}\p{N}_.() -]+$/u.test(part) && !/^\.+$/.test(part))
  return !!input.path && !!input.slug && !/[\\/\0]/.test(input.slug)
}

export class Service {
  worker: Worker
  readonly approvals: ManualApprovals
  private syncPromise?: Promise<void>
  private scheduled = false
  private stopped = false
  private poll?: NodeJS.Timeout
  private hookTimer?: NodeJS.Timeout
  private cleaning = false
  diagnostics: Diagnostics

  constructor(readonly store: Store, readonly factory: ClientFactory = clientFor, assistant?: Assistant) {
    this.worker = new Worker(store, assistant ?? localCodex(store.home), factory)
    this.approvals = new ManualApprovals(store)
    this.diagnostics = {
      codex: '检测中', git: '检测中', database: store.location, syncing: [],
      githubHook: !!process.env.REVIEWFLOW_GITHUB_WEBHOOK_SECRET, azureHook: !!process.env.REVIEWFLOW_ADO_WEBHOOK_SECRET,
      identities: Object.keys(process.env).filter(key => credentialPattern.test(key) && process.env[key]),
    }
  }

  async start() {
    this.store.recover()
    const info = (program: string) => run(program, ['--version'], { timeout: 10000 }).then(value => value.trim().slice(0, 100), () => '不可用')
    ;[this.diagnostics.git, this.diagnostics.codex] = await Promise.all([info('git'), info(codexProgram())])
    this.store.version++
    this.poll = setInterval(() => {
      if (!this.syncPromise && Date.now() >= (this.diagnostics.nextSync || 0)) this.sync()
      if (!this.cleaning) this.worker.pump()
    }, 1500)
    this.sync()
  }

  async stop() {
    this.stopped = true
    clearInterval(this.poll)
    clearTimeout(this.hookTimer)
    await this.worker.stop()
    await this.syncPromise
  }

  wake() {
    if (this.hookTimer || this.stopped) return
    this.hookTimer = setTimeout(() => { this.hookTimer = undefined; this.sync() }, 2500)
  }

  sync() {
    if (this.stopped) return
    if (this.syncPromise) { this.scheduled = true; return this.syncPromise }
    this.syncPromise = this.pull().catch(error => console.error('同步错误:', messageOf(error))).finally(() => {
      this.syncPromise = undefined
      this.diagnostics.syncing = []
      this.diagnostics.nextSync = Date.now() + this.store.settings.interval * 1000
      this.store.version++
      if (!this.cleaning && !this.stopped) this.worker.pump()
      if (this.scheduled && !this.stopped) { this.scheduled = false; this.sync() }
    })
    return this.syncPromise
  }

  private async pull() {
    const projects = this.store.rows('project').filter(project => project.enabled)
    const settings = this.store.settings
    this.diagnostics.syncing = projects.map(project => project.id)
    this.store.version++
    const feeds: Feed[] = []
    for (const project of projects) {
      if (this.stopped) return
      try {
        const feed = project.platform === 'local'
          ? { project, prs: [await localReview(project)], tasks: [], tasksRead: false }
          : await this.factory(project, settings).sync(project, settings)
        feeds.push(feed)
      } catch (error) {
        const latest = this.store.get('project', project.id)
        const issue = messageOf(error)
        if (latest && JSON.stringify(latest) === JSON.stringify(project)) {
          this.store.put('project', { ...project, syncError: issue })
          if (project.syncError !== issue) this.store.message(`project:${project.id}`, 'event', `${project.slug} 同步失败：${issue}`)
        }
      }
    }
    if (this.stopped || JSON.stringify(settings) !== JSON.stringify(this.store.settings)) return
    const stable = feeds.filter(feed => JSON.stringify(this.store.get('project', feed.project.id)) === JSON.stringify(projects.find(project => project.id === feed.project.id)))
    reconcile(this.store, stable)
  }

  settings(value: unknown) {
    const settings = settingsSchema.parse(value)
    if (!validIdentity('github', settings.githubIdentity) || !validIdentity('azure', settings.azureIdentity)) throw new InputError('不能跨平台使用凭据。')
    settings.root = validateRoot(settings.root, this.store.rows('project'), this.store.home)
    for (const project of Object.values(settings.routes)) if (project && !this.store.get('project', project)) throw new InputError('映射的仓库不存在。')
    const previous = this.store.settings
    this.store.transaction(() => {
      this.store.put('config', settings)
      for (const item of this.store.rows('item')) {
        if (!item.project && item.area && !item.closed && previous.routes[item.area] !== settings.routes[item.area] && !item.linkedRepo && !item.choices?.length) {
          ingestTask(this.store, { ...item, question: undefined })
        }
      }
    })
    this.sync()
  }

  async project(value: unknown, sample = false) {
    const { id: requested, confirm, ...input } = projectSchema.parse(value)
    const current = requested ? this.store.get('project', requested) : undefined
    if (requested && !current) throw new InputError('仓库不存在。', 404)
    if (input.path) input.path = localPath(input.path, true)
    if (input.platform === 'local') {
      input.slug ||= basename(input.path)
      if (input.mode === 'publish' || input.mode === 'comment') throw new InputError('本地仓库不能自动发布。')
    }
    if (input.identity && !validIdentity(input.platform, input.identity)) throw new InputError('访问凭据必须与所选平台一致。')
    if (!slugValid(input)) throw new InputError('仓库标识格式不正确，请使用 owner/repo、组织/项目/仓库，或本地 Git 根目录。')
    const id = hash(input.platform + ':' + (input.platform === 'local' ? input.path : input.slug).toLowerCase()).slice(0, 20)
    if (current && current.id !== id) throw new InputError('不能更换已有项目的仓库标识，请单独添加。')
    if (!current && this.store.get('project', id)) throw new InputError('该仓库已经添加。', 409)
    if (input.mode !== 'review' && confirm !== input.slug) throw new InputError('请填写仓库标识，确认此项目的自动化权限。')
    if (!canEdit(input.mode) && input.test !== 'none') throw new InputError('只读评审不运行仓库提供的测试命令。')
    if (input.mode === 'publish' && input.test === 'none') throw new InputError('自动发布必须先配置项目测试。')
    if (input.path && this.store.rows('project').some(other => other.id !== id && other.path && !relative(other.path, input.path))) throw new InputError('此路径已绑定到另一个项目。')
    const project: Project = { ...current, ...input, id, sample: current?.sample || sample, syncError: undefined }
    validateRoot(this.store.settings.root, [project], this.store.home)
    if (project.enabled) {
      await verifyProject(project)
      if (project.platform === 'local') {
        try { await localReview(project) } catch (error) {
          if (/revision|bad object|unknown revision/i.test(messageOf(error))) throw new InputError('对比基准或评审对象不存在。请确认仓库已有提交，并填写有效引用。')
          throw error
        }
      }
    }
    if (current && this.store.rows('run').some(job => ['running', 'queued'].includes(job.state) && this.store.get('item', job.item)?.project === id)) throw new InputError('此仓库有未完成作业。可先暂停仓库，再修改权限。', 409)
    this.store.put('project', project)
    this.sync()
    return project
  }

  enable(value: unknown) {
    const { id, enabled } = z.object({ id: short, enabled: z.boolean() }).strict().parse(value)
    const project = this.store.get('project', id)
    if (!project) throw new InputError('仓库不存在。', 404)
    if (project.enabled === enabled) return
    this.store.put('project', { ...project, enabled })
    if (!enabled) {
      for (const job of this.store.rows('run')) {
        const item = this.store.get('item', job.item)
        if (!item || item.project !== id && item.origin !== id) continue
        if (job.state === 'running') this.worker.cancel(job.id)
        if (job.state === 'queued') {
          this.store.put('run', { ...job, state: 'superseded', stage: '仓库已暂停', finished: Date.now() })
          if (item.lastJob === job.id) this.store.put('item', { ...item, state: 'idle', note: '仓库已暂停' })
        }
      }
    } else this.sync()
  }

  async sample() {
    const existing = this.store.rows('project').find(project => project.sample)
    if (existing) return existing
    const path = await sampleSource(this.store.home)
    return this.project({ platform: 'local', slug: 'team-invites', path, head: 'HEAD', base: 'HEAD~1', mode: 'review' }, true)
  }

  assign(value: unknown) {
    const { item, project, remember, link } = z.object({ item: short, project: short, remember: z.boolean().default(false), link: short.optional() }).parse(value)
    assign(this.store, item, project, remember, link)
    if (!this.cleaning) this.worker.pump()
  }

  submit(value: unknown) {
    const data = z.object({ item: short, text: z.string().trim().min(1).max(12000), intent: z.enum(['ask', 'answer', 'suggest']), nonce: z.string().uuid() }).parse(value)
    let item = this.store.get('item', data.item)
    if (item?.linked && isWork(item)) item = this.store.get('item', item.linked) ?? item
    if (!item || item.closed) throw new InputError('工作项不存在或已关闭。', 404)
    if (!item.project) throw new InputError('请先确认任务的目标仓库。')
    const project = this.store.get('project', item.project)
    if (!project?.enabled) throw new InputError('目标仓库已停用。')
    if (data.intent === 'answer' && !item.question) throw new InputError('这个问题已经处理，请刷新。', 409)
    const kind = data.intent === 'ask' ? 'chat' : data.intent === 'answer' ? 'answer' : item.kind === 'review' ? 'review' : 'edit'
    if (kind === 'edit' && (!canEdit(project.mode) || item.fork)) throw new InputError('当前身份只允许询问与评审，不能修改代码。')
    const input = data.intent === 'answer' ? `问题：${item.question}\n答复：${data.text}` : data.text
    this.store.transaction(() => {
      if (this.store.enqueue(item, kind, data.nonce, clean(input), false)) this.store.message(item.session, 'user', data.text, item.head)
    })
    if (!this.cleaning) this.worker.pump()
  }

  localTask(value: unknown) {
    const input = z.object({ project: short, title: z.string().trim().min(1).max(160), description: z.string().trim().min(1).max(12000) }).parse(value)
    const project = this.store.get('project', input.project)
    if (!project?.enabled || project.mode === 'review' || project.platform !== 'local') throw new InputError('请选择已启用本地修改的本地 Git 项目。')
    const id = `local-task:${randomId()}`
    const number = this.store.rows('item').filter(entry => entry.platform === 'local' && isWork(entry)).length + 1
    const task: WorkItem = {
      id, session: id, number, platform: 'local', kind: 'task', origin: project.id, project: project.id,
      title: clean(input.title), description: clean(input.description), source: '', target: project.head === 'WORKTREE' ? 'HEAD' : project.head,
      base: '', head: '', state: 'idle', note: '', matchedBy: '指定仓库', author: '我', updated: Date.now(), checks: [], approvals: [], requested: [], comments: [],
    }
    this.store.transaction(() => {
      this.store.put('item', task)
      this.store.message(task.session, 'user', task.description)
      this.store.enqueue(task, 'implement', task.id, '', false)
    })
    if (!this.cleaning) this.worker.pump()
    return task
  }

  async inspect() {
    const rows = []
    for (const tree of this.store.rows('tree')) rows.push({ ...tree, blocked: await cleanupReason(this.store, tree) })
    return rows
  }

  async cleanup(value: unknown) {
    if (this.cleaning) throw new InputError('已有工作树正在清理。', 409)
    const { ids } = z.object({ ids: z.array(z.string().regex(/^[a-f0-9]{18}$/)).min(1).max(100) }).parse(value)
    this.cleaning = true
    const skipped: string[] = []
    try {
      for (const id of new Set(ids)) {
        try { await release(this.store, id) } catch (error) { skipped.push(`${id}: ${messageOf(error)}`) }
      }
    } finally { this.cleaning = false; this.worker.pump() }
    return { skipped }
  }

  async diff(id: string): Promise<DiffPreview> {
    const tree = this.store.get('tree', id)
    if (!tree) throw new InputError('工作树不存在。', 404)
    const item = this.store.get('item', tree.item)
    const changes = await previewChanges(tree)
    if (!tree.readOnly || changes.files.length || !item?.base || item.head !== tree.sha) return { ...changes, kind: 'changes' }
    const working = item.platform === 'local' && item.source === 'WORKTREE'
    const diff = await compare(tree.source, item.base, tree.sha, working)
    if (working && !item.reviewToken?.endsWith(diff.fingerprint)) throw new InputError('本地文件已经变化，请同步后查看最新差异。')
    return { kind: 'review', files: diff.paths, patch: diff.patch.slice(0, 150000), truncated: diff.patch.length > 150000 }
  }
}
