import { basename, relative } from 'node:path'
import { z } from 'zod'
import { repositorySlug } from '../shared/repository'
import { acceptedReviewFocuses, planIssue, reviewers } from '../shared/review'
import { allowsWorkflow, autoReviews, canEdit, canReviewComment, isWork, manualReviewReason, recentReviewActivity, reviewAuthorKey, reviewBatchLimit, reviewToken, updateReviewRules, type Diagnostics, type DiffPreview, type Project, type ReviewBatchResult, type Settings, type WorkItem } from '../shared/model'
import { codexProgram, type Assistant } from './codex'
import { claudeProgram } from './claude'
import { ocrVersion } from './ocr'
import { checkReviewModels, localAssistant } from './review'
import { Conversations, type ThreadReader } from './conversations'
import { validIdentity } from './auth'
import { githubAccountRef } from './githubAccounts'
import { ManualApprovals } from './approvals'
import { cachedCommitTime, cleanupReason, compare, localReview, previewChanges, release, validateRoot, verifyProject } from './git'
import { clientFor, type ClientFactory } from './providers'
import { azureCooldown, type Feed, type PlatformClient } from './providers/api'
import { assign, ingestTask, reconcile } from './reconcile'
import { discussionToken, localEditBlocker } from './ownPr'
import { Ownership, type OwnershipApi } from './ownership'
import { sampleSource } from './sample'
import { Store } from './store'
import { clean, credentialPattern, hash, InputError, localPath, messageOf, randomId, run } from './system'
import { Worker } from './worker'

const tokenRef = z.string().trim().max(80).regex(credentialPattern, '只能填写命名的环境变量引用，不要输入令牌。')
const ghRef = z.union([z.literal('gh'), tokenRef])
const adoRef = z.union([z.literal('az'), tokenRef])
const short = z.string().trim().max(240)
const ruleTarget = z.object({ project: short.min(1), author: short.min(1) }).strict()
const reviewPasses = z.array(z.object({
  reviewer: z.enum(Object.keys(reviewers) as (keyof typeof reviewers)[]), model: z.string().trim().max(120),
  focus: z.enum(acceptedReviewFocuses).optional().transform(() => 'all' as const),
}).strict()).max(3).superRefine((passes, ctx) => {
  const message = planIssue(passes)
  if (message) ctx.addIssue({ code: 'custom', message })
}).optional()
const reviewSchema = z.object({ item: short.min(1), token: z.string().min(1).max(600), previous: z.string().max(64).default('') }).strict()
const settingsSchema = z.object({
  root: z.string().trim().min(1).max(900), interval: z.number().int().min(30).max(86400),
  reviewRules: z.array(ruleTarget.extend({ enabled: z.boolean(), account: short.optional(), passes: reviewPasses })).max(300), autoReviewLocal: z.boolean(),
  onlyAutoReviews: z.boolean().optional(),
  ocrMode: z.enum(['off', 'flight', 'on']).optional(),
  ocrEffort: z.enum(['low', 'medium', 'high']).optional(),
  autoValidate: z.boolean(), autoFix: z.boolean(), autoReply: z.boolean(),
  pullTasks: z.boolean(), pullIssues: z.boolean(), autoImplement: z.boolean(),
  routes: z.record(z.string().min(1).max(400), z.string().max(100)), githubIdentity: ghRef, azureIdentity: adoRef,
}).strict()

const projectSchema = z.object({
  id: z.string().optional(), platform: z.enum(['local', 'github', 'azure']), slug: z.string().trim().max(2048),
  path: z.string().trim().max(900).default(''), identity: z.union([z.literal(''), ghRef, adoRef, z.string().regex(githubAccountRef)]).default(''),
  reviewEnabled: z.boolean().optional(), manageEnabled: z.boolean().optional(), reviewMode: z.enum(['review', 'comment']).optional(),
  mode: z.enum(['review', 'comment', 'edit', 'publish']).default('review'), test: z.enum(['none', 'auto', 'npm', 'node', 'dotnet', 'pytest', 'cargo']).default('none'),
  enabled: z.boolean().default(true), base: short.default('HEAD~1'), head: short.default('HEAD'), user: short.default(''),
  confirm: short.optional(),
}).strict()

export class Service {
  worker: Worker
  readonly approvals: ManualApprovals
  readonly conversations: Conversations
  readonly ownership: Ownership
  private syncPromise?: Promise<void>
  private readonly shutdown = new AbortController()
  private scheduled = false
  private stopped = false
  private poll?: NodeJS.Timeout
  private hookTimer?: NodeJS.Timeout
  private modelCheck?: { controller: AbortController; result: ReturnType<typeof checkReviewModels> }
  private cleaning = false
  diagnostics: Diagnostics

  constructor(readonly store: Store, readonly factory: ClientFactory = clientFor, assistant?: Assistant, threads?: ThreadReader, ownershipApi?: OwnershipApi) {
    this.conversations = new Conversations(store, threads)
    this.ownership = new Ownership(store, this.conversations, ownershipApi)
    this.worker = new Worker(store, assistant ?? localAssistant(store.home), factory, this.conversations, this.ownership, () => this.wake())
    this.approvals = new ManualApprovals(store)
    this.diagnostics = {
      codex: '检测中', claude: '检测中', ocr: '检测中', git: '检测中', database: store.location, syncing: [],
      githubHook: !!process.env.REVIEWFLOW_GITHUB_WEBHOOK_SECRET, azureHook: !!process.env.REVIEWFLOW_ADO_WEBHOOK_SECRET,
      identities: Object.keys(process.env).filter(key => credentialPattern.test(key) && process.env[key]),
    }
  }

  async start() {
    this.store.recover()
    this.worker.enforceReviewRules()
    const info = (program: string) => run(program, ['--version'], { timeout: 10000 }).then(value => value.trim().slice(0, 100), () => '不可用')
    ;[this.diagnostics.git, this.diagnostics.codex, this.diagnostics.claude, this.diagnostics.ocr] = await Promise.all([
      info('git'), info(codexProgram()), info(claudeProgram()), ocrVersion(),
    ])
    this.store.version++
    this.poll = setInterval(() => {
      if (!this.syncPromise && Date.now() >= (this.diagnostics.nextSync || 0)) this.sync()
      if (!this.cleaning) this.worker.pump()
    }, 1500)
    this.sync()
  }

  async stop() {
    this.stopped = true
    this.shutdown.abort()
    clearInterval(this.poll)
    clearTimeout(this.hookTimer)
    this.modelCheck?.controller.abort()
    await this.modelCheck?.result.catch(() => {})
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

  private async loadReviewActivity(feed: Feed, client: PlatformClient, settings: Settings) {
    let missing = 0
    let error = ''
    let budget = 10
    for (const item of feed.prs) {
      if (this.stopped) return
      if (item.draft || item.closed || !autoReviews(item, settings)) continue
      const previous = this.store.get('item', item.id)
      if (previous?.head === item.head && previous.base === item.base && previous.target === item.target &&
        previous.lastCommitAt !== undefined) item.lastCommitAt = previous.lastCommitAt
      if (item.lastCommitAt !== undefined || recentReviewActivity(item)) continue
      try {
        if (item.head && item.base) item.lastCommitAt = await cachedCommitTime(this.store.home, item)
        if (item.lastCommitAt === undefined && client.latestCommitTime && budget > 0 && !azureCooldown(feed.project)) {
          budget--
          item.lastCommitAt = await client.latestCommitTime(item)
        }
      } catch (failure) {
        error ||= messageOf(failure)
      }
      if (item.lastCommitAt === undefined) missing++
    }
    if (missing) feed.warning = [feed.warning, `${missing} 个 PR 待核对提交日期，暂不显示或自动评审。`, error].filter(Boolean).join(' ')
  }

  private async loadFindingResolutions(feed: Feed, client: PlatformClient, settings: Settings) {
    if (!client.reviewThreads) return
    let budget = 10
    const threads = new Map<string, WorkItem['comments']>()
    for (const item of feed.prs) {
      if (this.stopped || budget <= 0 || azureCooldown(feed.project)) break
      if (!item.detailsDeferred || item.kind !== 'review' || item.draft || item.closed) continue
      if (settings.onlyAutoReviews && (!autoReviews(item, settings) || !recentReviewActivity(item))) continue
      const previous = this.store.get('item', item.id)
      if (!previous || previous.reviewed !== reviewToken(item) || !previous.findings?.length) continue
      budget--
      try {
        threads.set(item.id, await client.reviewThreads(item))
      } catch {
        // Non-fatal: thread resolution status will be refreshed on the next sync or when details open.
      }
    }
    if (threads.size) feed.findingThreads = threads
  }

  private async pull() {
    const projects = this.store.rows('project').filter(project => project.enabled)
    const settings = this.store.settings
    const tracked = new Set(this.store.rows('item').filter(item => item.kind === 'review' && item.lastJob && !item.closed).map(item => item.id))
    this.diagnostics.syncing = projects.map(project => project.id)
    this.store.version++
    const feeds: Feed[] = []
    for (const project of projects) {
      if (this.stopped) return
      try {
        if (project.platform === 'local') {
          feeds.push({ project, prs: [await localReview(project)], tasks: [], tasksRead: false })
        } else {
          const client = this.factory(project, settings)
          const feed = await client.sync(project, settings, tracked, this.shutdown.signal)
          if (settings.onlyAutoReviews && allowsWorkflow(project, 'review')) await this.loadReviewActivity(feed, client, settings)
          if (allowsWorkflow(project, 'review')) await this.loadFindingResolutions(feed, client, settings)
          feeds.push(feed)
        }
      } catch (error) {
        if (this.stopped) return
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
    this.worker.enforceReviewRules()
  }

  settings(value: unknown) {
    const settings = settingsSchema.parse(value)
    if (!validIdentity('github', settings.githubIdentity) || !validIdentity('azure', settings.azureIdentity)) throw new InputError('不能跨平台使用凭据。')
    settings.root = validateRoot(settings.root, this.store.rows('project'), this.store.home)
    for (const project of Object.values(settings.routes)) if (project && !this.store.get('project', project)) throw new InputError('映射的仓库不存在。')
    const previous = this.store.settings
    this.store.transaction(() => {
      this.store.put('config', {
        ...settings,
        onlyAutoReviews: settings.onlyAutoReviews ?? previous.onlyAutoReviews,
        ocrMode: settings.ocrMode ?? previous.ocrMode,
        ocrEffort: settings.ocrEffort ?? previous.ocrEffort,
        reviewRules: previous.reviewRules,
      })
      for (const item of this.store.rows('item')) {
        if (!item.project && item.area && !item.closed && previous.routes[item.area] !== settings.routes[item.area] && !item.linkedRepo && !item.choices?.length) {
          ingestTask(this.store, { ...item, question: undefined })
        }
      }
    })
    if (previous.autoReviewLocal && !settings.autoReviewLocal) this.worker.enforceReviewRules()
    this.sync()
  }

  async testModels(value: unknown) {
    if (this.modelCheck || this.stopped) throw new InputError('已有模型检测在进行，请稍后重试。', 409)
    const passes = reviewPasses.unwrap().parse(value)
    const controller = new AbortController()
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(70000)])
    const settings = this.store.settings
    const engine = settings.ocrMode === 'on' ? 'ocr' : 'native'
    const result = checkReviewModels(this.worker.assistant, passes, signal, { engine, ocrEffort: settings.ocrEffort })
    this.modelCheck = { controller, result }
    try { return await result } finally { this.modelCheck = undefined }
  }

  async addAzureReviewers(value: unknown) {
    const input = z.strictObject({
      project: short.min(1), repository: short.min(1), mode: z.enum(['review', 'comment', 'edit', 'publish']),
      emails: z.array(z.string().trim().max(240).email().toLowerCase()).min(1).max(50),
      passes: reviewPasses.unwrap(), confirm: z.literal(true),
    }).parse(value)
    const repo = this.store.get('project', input.project)
    if (!repo?.enabled || !allowsWorkflow(repo, 'review') || repo.platform !== 'azure' || !repo.viewer || !repo.account ||
      repo.slug !== input.repository || (repo.reviewMode ?? repo.mode) !== input.mode) {
      throw new InputError('请核对已同步的 Azure DevOps 仓库、身份及评论权限。', 409)
    }
    const settings = this.store.settings
    const resolve = this.factory(repo, settings).resolveReviewAuthor
    if (!resolve) throw new InputError('当前平台不支持查询评审账号。')
    const reviewRules = [...settings.reviewRules]
    if (reviewRules.length + input.emails.length > 300) throw new InputError('最多可添加 300 条自动评审规则。')
    for (const account of input.emails) {
      const author = await resolve(account)
      if (reviewRules.some(rule => rule.project === repo.id && rule.author === author)) {
        throw new InputError(`作者重复或已有规则：${account}。未保存任何新规则。`, 409)
      }
      reviewRules.push({ project: repo.id, author, account, enabled: true, passes: input.passes })
    }
    const latest = this.store.get('project', repo.id)
    if (this.stopped || !latest?.enabled || !allowsWorkflow(latest, 'review') || latest.reviewMode !== repo.reviewMode ||
      latest.mode !== repo.mode || latest.slug !== repo.slug || latest.remoteId !== repo.remoteId ||
      latest.identity !== repo.identity || latest.viewer !== repo.viewer || latest.account !== repo.account || latest.user !== repo.user ||
      JSON.stringify(this.store.settings) !== JSON.stringify(settings)) throw new InputError('仓库或规则已变化，请重新核对。', 409)
    this.store.put('config', { ...settings, reviewRules })
    this.sync()
    return { project: repo.id, added: input.emails.length }
  }

  reviewRule(value: unknown) {
    const { project, author, action, passes } = ruleTarget.extend({ action: z.enum(['enable', 'disable', 'delete', 'configure']), passes: reviewPasses }).parse(value)
    const settings = this.store.settings
    const repo = this.store.get('project', project)
    if ((action === 'enable' || action === 'configure') && repo && !allowsWorkflow(repo, 'review')) {
      throw new InputError('请先在仓库设置开启「评审他人的 PR」。', 409)
    }
    if (action === 'configure' && !settings.reviewRules.some(rule => rule.project === project && rule.author === author)) throw new InputError('该评审规则已删除。', 409)
    const reviewRules = updateReviewRules(settings.reviewRules, project, author, action, passes)
    if (reviewRules === settings.reviewRules) return
    if (action === 'enable') {
      if (!repo?.enabled || repo.platform === 'local') throw new InputError('请选择已启用的远端仓库。')
      const verified = repo.platform === 'azure' && settings.reviewRules.some(rule => rule.project === project && rule.author === author && rule.account)
      if (!verified && !this.store.rows('item').some(item => item.project === project && item.platform === repo.platform && reviewAuthorKey(item) === author)) {
        throw new InputError('请从该仓库已同步的他人 PR 中选择作者。')
      }
      if (reviewRules.length > 300) throw new InputError('最多可添加 300 条自动评审规则。')
    }
    this.store.put('config', { ...settings, reviewRules })
    if (action !== 'enable') this.worker.enforceReviewRules()
    this.sync()
  }

  reviewOnce(value: unknown, options: { localOnly?: boolean } = {}) {
    const result = this.reviewBatch([value], options)
    if (!result.queued) throw new InputError(result.skipped[0].reason)
  }

  reviewBatch(value: unknown, { localOnly }: { localOnly?: boolean } = {}) {
    const requests = z.array(reviewSchema).min(1).max(reviewBatchLimit).parse(value)
    const result: ReviewBatchResult = { queued: 0, skipped: [] }
    this.store.transaction(() => {
      for (const request of requests) {
        const item = this.store.get('item', request.item)
        const reason = !item ? '工作项不存在。' : manualReviewReason(item, this.store.get('project', item.project)) ||
          (reviewToken(item) !== request.token ? '代码版本已更新，请刷新后重试。' : (item.lastJob || '') !== request.previous ? '已评审或作业状态已变化。' : '')
        if (!item || reason) {
          result.skipped.push({ item: request.item, reason })
          continue
        }
        this.store.enqueue(item, 'review', randomId(), '', false, { localOnly })
        this.store.message(item.session, 'event', '手动评审当前版本', item.head)
        result.queued++
      }
    })
    if (result.queued && !this.cleaning) this.worker.pump()
    return result
  }

  async project(value: unknown, sample = false) {
    const { id: requested, confirm, ...input } = projectSchema.parse(value)
    const current = requested ? this.store.get('project', requested) : undefined
    if (requested && !current) throw new InputError('仓库不存在。', 404)
    if (input.path) input.path = localPath(input.path, true)
    if (input.platform === 'local') {
      if (input.reviewEnabled !== undefined || input.manageEnabled !== undefined || input.reviewMode !== undefined) throw new InputError('本地 Git 不支持远端 PR 用途设置。')
      input.slug ||= basename(input.path)
      if (!input.path || input.slug.length > 240 || /[\\/\0]/.test(input.slug)) throw new InputError('请指定本地 Git 根目录。')
      if (input.mode === 'publish' || input.mode === 'comment') throw new InputError('本地仓库不能自动发布。')
    } else input.slug = repositorySlug(input.platform, input.slug)
    if (input.identity && !validIdentity(input.platform, input.identity)) throw new InputError('访问凭据必须与所选平台一致。')
    if (!input.slug) throw new InputError('仓库标识格式不正确，请使用 owner/repo、组织/项目/仓库，或本地 Git 根目录。')
    const id = hash(input.platform + ':' + (input.platform === 'local' ? input.path : input.slug).toLowerCase()).slice(0, 20)
    if (current && current.id !== id) throw new InputError('不能更换已有项目的仓库标识，请单独添加。')
    if (!current && this.store.get('project', id)) throw new InputError('该仓库已经添加。', 409)
    const project: Project = { ...current, ...input, id, sample: current?.sample || sample, syncError: undefined }
    if (!allowsWorkflow(project, 'review') && !allowsWorkflow(project, 'mine')) throw new InputError('请至少选择一种 PR 用途，或暂停整个仓库。')
    if ((input.mode !== 'review' || canReviewComment(project)) && confirm !== input.slug) throw new InputError('请填写仓库标识，确认此项目的自动化权限。')
    if (!canEdit(input.mode) && input.test !== 'none') throw new InputError('只读评审不运行仓库提供的测试命令。')
    if (input.mode === 'publish' && input.test === 'none') throw new InputError('自动发布必须先配置项目测试。')
    if (input.path && this.store.rows('project').some(other => other.id !== id && other.path && !relative(other.path, input.path))) throw new InputError('此路径已绑定到另一个项目。')
    const changedIdentity = current?.identity !== project.identity
    if (project.platform === 'github' && changedIdentity) {
      project.viewer = undefined
      project.account = undefined
      project.lastSync = undefined
    }
    validateRoot(this.store.settings.root, [project], this.store.home)
    if (project.enabled) {
      await verifyProject(project)
      if (project.platform === 'github' && githubAccountRef.test(project.identity) && (changedIdentity || !current?.enabled)) {
        const client = this.factory(project, this.store.settings)
        if (!client.verifyAccess) throw new InputError('无法验证 GitHub 仓库访问权限。')
        await client.verifyAccess()
      }
      if (project.platform === 'local') {
        try { await localReview(project) } catch (error) {
          if (/revision|bad object|unknown revision/i.test(messageOf(error))) throw new InputError('对比基准或评审对象不存在。请确认仓库已有提交，并填写有效引用。')
          throw error
        }
      }
    }
    if (JSON.stringify(this.store.get('project', id)) !== JSON.stringify(current)) throw new InputError('仓库配置或同步状态已变化，请刷新后重试。', 409)
    const scopeOnly = current && (['path', 'identity', 'mode', 'test', 'enabled', 'base', 'head', 'user', 'slug'] as const)
      .every(key => project[key] === current[key]) && (!allowsWorkflow(project, 'review') || !allowsWorkflow(current, 'review') ||
        canReviewComment(current) === canReviewComment(project))
    if (current && !scopeOnly && this.store.rows('run').some(job => ['running', 'queued'].includes(job.state) && this.store.get('item', job.item)?.project === id)) throw new InputError('此仓库有未完成作业。可先暂停仓库，再修改权限。', 409)
    this.store.put('project', project)
    if (current) this.worker.enforceWorkflows(project)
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

  submit(value: unknown, options: { localEdit?: boolean } = {}) {
    const data = z.object({ item: short, text: z.string().trim().min(1).max(12000), intent: z.enum(['ask', 'answer', 'suggest']), nonce: z.string().uuid() }).parse(value)
    let item = this.store.get('item', data.item)
    if (item?.linked && isWork(item)) item = this.store.get('item', item.linked) ?? item
    if (!item || item.closed) throw new InputError('工作项不存在或已关闭。', 404)
    if (!item.project) throw new InputError('请先确认任务的目标仓库。')
    const project = this.store.get('project', item.project)
    if (!project?.enabled) throw new InputError('目标仓库已停用。')
    if (!allowsWorkflow(project, item.kind)) throw new InputError('此仓库未开启对应的 PR 用途。', 409)
    if (project.ownership && item.kind === 'mine' && !this.store.localClaim(item)) throw new InputError('请先关联本机开发会话并认领此 PR。', 409)
    if (data.intent === 'answer' && !item.question) throw new InputError('这个问题已经处理，请刷新。', 409)
    const kind = data.intent === 'ask' ? 'chat' : data.intent === 'answer' ? 'answer' : item.kind === 'review' ? 'review' : 'edit'
    if (options.localEdit) {
      const reason = localEditBlocker(item, project)
      if (reason || kind !== 'edit') throw new InputError(reason || '只能提交本地修改。', 409)
    }
    if (kind === 'edit' && (!canEdit(project.mode) || item.fork)) throw new InputError('当前身份只允许询问与评审，不能修改代码。')
    const input = data.intent === 'answer' ? `问题：${item.question}\n答复：${data.text}` : data.text
    const localOnly = options.localEdit || (kind === 'answer' && item.lastJob ? this.store.get('run', item.lastJob)?.localOnly : undefined)
    this.store.transaction(() => {
      if (this.store.enqueue(item, kind, data.nonce, clean(input), false, { localOnly })) this.store.message(item.session, 'user', data.text, item.head)
    })
    if (!this.cleaning) this.worker.pump()
  }

  recheck(value: unknown) {
    const data = z.object({ item: short, head: short, comment: short, updated: z.number(), nonce: z.string().uuid() }).strict().parse(value)
    const item = this.store.get('item', data.item)
    const project = item && this.store.get('project', item.project)
    if (!item || item.kind !== 'mine' || item.closed || !project?.enabled || !allowsWorkflow(project, 'mine')) throw new InputError('只能复核已开启管理的自有开放 PR 评论。')
    if (project.ownership && !this.store.localClaim(item)) throw new InputError('请先关联本机开发会话并认领此 PR。', 409)
    if (item.question || ['running', 'queued'].includes(item.state)) throw new InputError('请先完成当前 PR 的处理。', 409)
    const comment = item.comments.find(entry => entry.id === data.comment)
    const version = discussionToken(item, data.comment)
    if (!version || item.head !== data.head || comment?.updated !== data.updated) throw new InputError('提交或评论已更新，请查看最新版本。', 409)
    const input = '请结合当前代码、原始设计意图和评论串，只读复核选中评论是否合理。给出证据和建议，不修改代码，不向平台回复。'
    this.store.transaction(() => {
      if (this.store.enqueue(item, 'chat', data.nonce, input, false, { focusComment: { id: data.comment, version } })) {
        this.store.message(item.session, 'user', `只读复核 ${comment.author} 的评论 · ${comment.location}`, item.head)
      }
    })
    if (!this.cleaning) this.worker.pump()
  }

  publishLocal(value: unknown) {
    const data = z.object({ item: short, head: short, changeHash: short, nonce: z.string().uuid() }).strict().parse(value)
    const item = this.store.get('item', data.item)
    const project = item && this.store.get('project', item.project)
    if (!item || item.closed || item.draft || item.fork || item.kind === 'review') throw new InputError('只能推送自己管理的非草稿、非 fork 工作项。', 409)
    if (!project?.enabled || project.platform === 'local' || !allowsWorkflow(project, item.kind)) throw new InputError('此仓库未启用远端自动发布。', 409)
    if (project.mode !== 'publish' || project.test === 'none') throw new InputError('请先将仓库权限设为「自动发布」并选择验证方式。', 409)
    if (project.ownership && item.kind === 'mine' && !this.store.localClaim(item)) throw new InputError('请先关联本机开发会话并认领此 PR。', 409)
    if (['running', 'queued'].includes(item.state)) throw new InputError('请先等待当前作业完成。', 409)
    if (!isWork(item) && item.head !== data.head) throw new InputError('PR 提交已变化，请刷新后再确认。', 409)
    const tree = this.store.rows('tree').find(entry => entry.session === item.session && !entry.readOnly)
    if (!tree || !tree.changed || tree.blocked) throw new InputError('当前没有可推送的本地工作树改动。', 409)
    if (!tree.changeHash || tree.changeHash !== data.changeHash) throw new InputError('工作树改动已变化，请刷新 diff 后再确认推送。', 409)
    this.store.transaction(() => {
      if (this.store.enqueue(item, 'publish', data.nonce, data.changeHash, false)) {
        this.store.message(item.session, 'user', '确认验证并提交推送当前工作树改动', item.head)
      }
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
