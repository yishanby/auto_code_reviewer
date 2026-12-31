import { activeReviewRule, allowsWorkflow, canComment, canEdit, canReviewComment, isWork, jobNames, legacyReviewEntry, reviewToken, type Checkout, type Comment, type CommitEntry, type Project, type TaskRun, type WorkItem } from '../shared/model'
import { reviewerName, type ReviewPass, type ReviewReport } from '../shared/review'
import type { Assistant, AssistantOutput } from './codex'
import { Conversations, verifyLinkedTree } from './conversations'
import { cachedCommits, changedFiles, changesDigest, compare, fetchCommit, inspectTree, listCommits, prepareTree, previewChanges, remoteHead, revision, sourceFor, verifyChanges } from './git'
import type { ClientFactory } from './providers'
import { azureCooldown, initialize, prId } from './providers/api'
import { assertHead, publishTree } from './publish'
import { applyDecisions, discussionToken, mergeDecisions, planResponse, queueValidation, validationBatch } from './ownPr'
import type { Ownership } from './ownership'
import { completeReview, reviewSkipReason, syncFindingResolutions } from './reviewer'
import { buildFlightEval, reviewPanel, type FlightArmInput } from './review'
import { identity } from './auth'
import { Store } from './store'
import { hash, InputError, messageOf } from './system'

class Superseded extends Error {}

function branchFor(item: WorkItem, project: Project) {
  if (!isWork(item)) return item.source
  return item.linkedBranch || `codex/reviewflow-${item.kind}-${item.number}-${hash(`${project.id}:${item.id}`).slice(0, 7)}`
}

function matchesWorkflow(job: TaskRun, item: WorkItem) {
  if (job.itemKind && job.itemKind !== item.kind) return false
  if (job.kind === 'review') return item.kind === 'review'
  if (job.kind === 'validate' || job.focusComment) return item.kind === 'mine'
  if (job.kind === 'implement') return isWork(item)
  if (job.kind === 'edit' || job.kind === 'publish') return item.kind === 'mine' || isWork(item)
  return true
}

export class Worker {
  private active?: { job: string; controller: AbortController }
  private readonly loadingDetails = new Map<string, Promise<void>>()
  private readonly loadingCommits = new Map<string, Promise<{ commits: CommitEntry[]; head: string; base: string; source: 'cache' | 'remote' | 'local' }>>()
  private draining?: Promise<void>
  private stopping = false
  constructor(readonly store: Store, readonly assistant: Assistant, readonly clientFor: ClientFactory, readonly conversations: Conversations,
    private readonly ownership: Ownership, private readonly refresh: () => void) {}

  pump() {
    if (this.stopping || this.draining) return
    this.draining = this.drain().finally(() => { this.draining = undefined })
    this.draining.catch(error => console.error('队列错误:', messageOf(error)))
  }

  async idle() { await this.draining }

  async loadReviewDetails(id: string) {
    const pending = this.loadingDetails.get(id)
    if (pending) return pending
    const request = this.fetchReviewDetails(id)
    this.loadingDetails.set(id, request)
    try { await request } finally { this.loadingDetails.delete(id) }
  }

  private async fetchReviewDetails(id: string) {
    const item = this.store.get('item', id)
    const project = item && this.store.get('project', item.project)
    if (!item || !project?.enabled || !allowsWorkflow(project, 'review') || item.closed || item.platform !== 'azure' || project.platform !== 'azure' || item.kind !== 'review' ||
      this.store.settings.onlyAutoReviews && item.draft) {
      throw new InputError('请选择已启用仓库中的开放 Azure DevOps PR。', 409)
    }
    if (!item.detailsDeferred) return
    const settings = this.store.settings
    const client = this.clientFor(project, settings)
    if (!client.reviewDetails) throw new InputError('此平台不支持按需读取 PR 详情。')
    const details = await client.reviewDetails(item)
    const latest = this.store.get('item', id)
    const repo = this.store.get('project', project.id)
    if (!latest || latest.closed || !repo?.enabled || !allowsWorkflow(repo, 'review') || latest.kind !== item.kind || latest.project !== item.project ||
      latest.head !== item.head || latest.base !== item.base || latest.source !== item.source || latest.target !== item.target ||
      latest.draft !== item.draft || latest.authorId !== item.authorId || repo.viewer !== project.viewer ||
      identity(repo, this.store.settings) !== identity(project, settings)) throw new InputError('PR 或账号已变化，请刷新后重试。', 409)
    if (latest.detailsDeferred) {
      const updated = { ...latest, ...details, detailsDeferred: false }
      const synced = syncFindingResolutions(updated, details.comments)
      this.store.put('item', { ...updated, ...synced })
    }
  }

  async loadCommits(id: string, refresh = false) {
    const key = `${id}:${refresh ? 'refresh' : 'read'}`
    const pending = this.loadingCommits.get(key)
    if (pending) return pending
    const request = this.fetchCommits(id, refresh)
    this.loadingCommits.set(key, request)
    try { return await request } finally { this.loadingCommits.delete(key) }
  }

  private async fetchCommits(id: string, refresh: boolean): Promise<{ commits: CommitEntry[]; head: string; base: string; source: 'cache' | 'remote' | 'local' }> {
    const item = this.store.get('item', id)
    const project = item && this.store.get('project', item.project)
    if (!item || isWork(item) || !project?.enabled || !allowsWorkflow(project, item.kind)) {
      throw new InputError('请选择已启用仓库中的 PR 或本地评审。', 404)
    }
    if (!item.head || !item.base) return { commits: [], head: item.head, base: item.base, source: 'cache' }
    const rangeKey = `${item.base}:${item.head}`
    if (!refresh && item.commits && item.commitsHead === rangeKey) {
      return { commits: item.commits, head: item.head, base: item.base, source: 'cache' }
    }
    let commits: CommitEntry[] | undefined
    let source: 'remote' | 'local' = 'local'
    let remoteError: unknown
    const settings = this.store.settings
    if (project.platform === 'local') {
      commits = project.path ? await listCommits(project.path, item.base, item.head, item) : []
    } else {
      const client = this.clientFor(project, settings)
      if (client.commits && !azureCooldown(project)) {
        try {
          commits = await client.commits(item)
          source = 'remote'
        } catch (error) {
          remoteError = error
        }
      }
      if (!commits) {
        commits = await cachedCommits(this.store.home, project, item)
        if (!commits) {
          if (remoteError) throw remoteError
          if (azureCooldown(project)) throw new InputError(`ADO 限流暂停中，${Math.ceil(azureCooldown(project) / 1000)} 秒后再试。`, 429)
          throw new InputError('暂无法读取该 PR 的提交历史。')
        }
      }
    }
    const latest = this.store.get('item', id)
    if (latest && latest.head === item.head && latest.base === item.base) {
      const shouldCache = source === 'remote' || project.platform === 'local'
      this.store.put('item', { ...latest, commits, ...(shouldCache ? { commitsHead: rangeKey } : {}) })
    }
    return { commits, head: item.head, base: item.base, source }
  }

  private async drain() {
    while (!this.stopping) {
      const next = this.store.queued()
      if (!next) return
      const item = this.store.get('item', next.item)
      const project = item && this.store.get('project', item.project)
      if (project && azureCooldown(project)) return
      const controller = new AbortController()
      this.active = { job: next.id, controller }
      try { await this.execute(next, controller.signal) } finally { this.active = undefined }
    }
  }

  cancel(id: string) {
    const run = this.store.get('run', id)
    if (!run || !['queued', 'running'].includes(run.state)) throw new InputError('作业已结束。')
    if (this.active?.job === id) this.active.controller.abort()
    else this.finish(run, 'cancelled', '已取消')
  }

  enforceWorkflows(project: Project) {
    for (const job of this.store.rows('run')) {
      if (job.state !== 'running' && job.state !== 'queued') continue
      const item = this.store.get('item', job.item)
      if (!item || item.project !== project.id || allowsWorkflow(project, item.kind)) continue
      const reason = '已关闭此仓库的 PR 用途'
      if (this.active?.job === job.id) this.active.controller.abort(new Superseded(reason))
      else this.finish(job, 'superseded', reason)
    }
  }

  enforceReviewRules() {
    const settings = this.store.settings
    for (const job of this.store.rows('run')) {
      if (job.kind !== 'review' || job.automatic === false || !['running', 'queued'].includes(job.state)) continue
      const item = this.store.get('item', job.item)
      const reason = item?.kind === 'review' && (job.state === 'queued' || item.lastJob === job.id) && item.head === job.head
        ? reviewSkipReason(item, settings) : '工作项或代码版本已更新'
      if (!reason) continue
      if (this.active?.job === job.id) this.active.controller.abort(new Superseded(reason))
      else this.finish(job, 'superseded', reason, { state: 'ignored' })
    }
  }

  retry(id: string) {
    const job = this.store.get('run', id)
    if (!job || !['failed', 'cancelled'].includes(job.state)) throw new InputError('此作业不可重试。')
    const item = this.store.get('item', job.item)
    if (!item || item.closed || job.head !== item.head || item.lastJob !== id || !matchesWorkflow(job, item)) throw new InputError('工作项已更新，请查看新版本。')
    const project = this.store.get('project', item.project)
    if (!project?.enabled || !allowsWorkflow(project, item.kind)) throw new InputError('仓库或对应的 PR 用途已停用。', 409)
    this.store.transaction(() => {
      this.store.put('run', { ...job, automatic: job.kind === 'review' ? false : job.automatic, state: 'queued', stage: '等待重试', error: undefined, finished: undefined, started: undefined })
      this.store.put('item', { ...item, state: 'queued', note: '等待重试' })
    })
    this.pump()
  }

  async stop() {
    this.stopping = true
    this.active?.controller.abort()
    await this.idle()
  }

  private finish(job: TaskRun, state: TaskRun['state'], text: string, patch: Partial<WorkItem> = {}) {
    const latest = this.store.get('run', job.id) ?? job
    this.store.transaction(() => {
      this.store.put('run', { ...latest, state, finished: Date.now(), stage: text.slice(0, 160), error: state === 'failed' ? text : undefined })
      const item = this.store.get('item', job.item)
      if (!item || item.closed) return
      const next = this.store.rows('run').find(run => run.item === item.id && run.state === 'queued')
      if (item.lastJob === job.id) {
        const done: WorkItem = { ...item, state: state === 'failed' ? 'failed' : state === 'done' ? 'done' : 'idle', note: text, ...patch }
        if (next) { done.state = 'queued'; done.note = '排队中'; done.lastJob = next.id }
        this.store.put('item', done)
      }
      if (state !== 'done') this.store.message(job.session, 'event', text, job.head)
    })
  }

  private async execute(job: TaskRun, signal: AbortSignal) {
    const item = this.store.get('item', job.item)
    const project = item && this.store.get('project', item.project)
    if (!item || !project?.enabled || !allowsWorkflow(project, item.kind) || item.closed || item.head !== job.head || item.draft && job.kind !== 'chat' || !matchesWorkflow(job, item) || !this.store.get('project', item.origin)?.enabled) {
      this.finish(job, 'superseded', '工作项已经更新、停用或关闭')
      return
    }
    const settings = this.store.settings
    const reviewing = job.kind === 'review' || job.kind === 'answer' && item.kind === 'review'
    const passes = reviewing ? activeReviewRule(item, settings)?.passes : undefined
    let reports: ReviewReport[] | undefined
    const validating = validationBatch(item, job.kind)
    const validation = validating !== undefined
    const writable = canEdit(project.mode) && item.kind !== 'review' && !item.fork && !item.draft
    const commenting = !job.localOnly && project.platform !== 'local' && (reviewing ? canReviewComment(project) : canComment(project.mode))
    const publishing = !job.localOnly && project.mode === 'publish' && project.platform !== 'local'
    const coordinated = item.kind === 'mine' && !!project.ownership
    const assertCurrent = () => {
      signal.throwIfAborted()
      const current = this.store.get('item', item.id)
      const target = this.store.get('project', project.id)
      if (!current || current.closed || current.kind !== item.kind || !target?.enabled || !allowsWorkflow(target, item.kind) ||
        reviewing && canReviewComment(target) !== canReviewComment(project) || !this.store.get('project', item.origin)?.enabled || current.head !== item.head || current.draft !== item.draft || current.project !== item.project ||
        reviewToken(current) !== reviewToken(item) || current.reviewRound !== item.reviewRound || target.mode !== project.mode || target.identity !== project.identity || target.path !== project.path || target.test !== project.test) {
        throw new Superseded('工作项或权限已变化，已停止旧任务。')
      }
      const rules = this.store.settings
      if (coordinated && (!job.ownershipRevision || this.store.localClaim(current)?.revision !== job.ownershipRevision ||
        current.source !== item.source || current.authorId !== item.authorId || current.fork || target.viewer !== project.viewer ||
        target.remoteId !== project.remoteId || target.ownership?.alias !== project.ownership?.alias)) {
        throw new Superseded('PR 归属或本机会话已变化。')
      }
      if (job.automatic !== false && (job.kind === 'review' && reviewSkipReason(current, rules) || job.kind === 'edit' && !rules.autoFix || job.kind === 'implement' && !rules.autoImplement ||
        validation && !rules.autoValidate || item.kind === 'issue' && !rules.pullIssues || item.kind === 'task' && item.platform === 'azure' && !rules.pullTasks)) {
        throw new Superseded('当前工作项已不符合自动化规则。')
      }
      if (identity(project, rules) !== identity(project, settings) ||
        item.kind === 'mine' && job.kind !== 'chat' && (settings.autoFix && !rules.autoFix || settings.autoReply && !rules.autoReply || validation && !rules.autoValidate)) {
        throw new Error('执行期间自动化权限发生变化，已停止。请确认配置后重试。')
      }
      if (job.focusComment && (current.kind !== 'mine' || job.focusComment.version !== discussionToken(current, job.focusComment.id)) ||
        validating?.some(original => !current.comments.some(note => note.id === original.id && note.body === original.body && note.incoming && !note.resolved))) {
        throw new Superseded('评审意见已更新或解决，未按旧评论继续处理。')
      }
    }
    const verifyOwner = coordinated ? async () => {
      assertCurrent()
      await this.ownership.verify(item, job.ownershipRevision)
      assertCurrent()
    } : undefined
    let active: TaskRun = { ...job, state: 'running', stage: '准备代码', started: Date.now() }
    const stage = (name: string) => {
      if (signal.aborted) return
      active = { ...active, stage: name }
      this.store.put('run', active)
      const latest = this.store.get('item', item.id)
      if (latest?.lastJob === active.id && !latest.closed) this.store.put('item', { ...latest, note: name, ...(reports && { reviewReports: reports }) })
    }
    const preservedHistory = reviewing ? (() => {
      const history = [...(item.reviewHistory ?? [])]
      const legacy = legacyReviewEntry(item, item.lastJob ? this.store.get('run', item.lastJob)?.finished : undefined)
      if (legacy) history.push(legacy)
      return history.length ? history.slice(-50) : undefined
    })() : item.reviewHistory
    if (reviewing) item.reviewHistory = preservedHistory
    this.store.put('run', active)
    this.store.put('item', { ...item, lastJob: job.id, state: 'running', note: active.stage,
      ...(reviewing && { reviewed: undefined, summary: undefined, findings: undefined, reviewReports: undefined, reviewHistory: preservedHistory }) })
    let tree: Checkout | undefined
    let ownedChanges = false
    try {
      assertCurrent()
      if (verifyOwner) {
        stage('核对 PR 归属与本机会话')
        try { await verifyOwner() } catch (error) {
          signal.throwIfAborted()
          throw new Superseded(messageOf(error))
        }
      }
      if (job.localOnly && item.kind === 'mine' && (job.kind === 'edit' || job.kind === 'answer')) {
        if (!writable) throw new Superseded('本地修改权限已变化。')
        if (project.platform !== 'local') await assertHead(this.clientFor(project, settings), item)
        assertCurrent()
      }
      if (item.detailsDeferred) {
        await this.loadReviewDetails(item.id)
        assertCurrent()
        const loaded = this.store.get('item', item.id)
        if (!loaded || loaded.detailsDeferred || loaded.base !== item.base) throw new Superseded('PR 详情已变化，请重新同步。')
        Object.assign(item, { description: loaded.description, checks: loaded.checks, comments: loaded.comments })
      }
      const linked = coordinated || validation || job.kind === 'chat'
        ? await this.conversations.resolve(item, project).catch(error => { throw new Superseded(messageOf(error)) }) : undefined
      if (coordinated && !linked) throw new Superseded('没有可用的本机开发会话。')
      const useLocalSource = linked && await revision(linked.cwd, item.base).catch(() => '') === item.base
      const source = useLocalSource ? linked.cwd : await sourceFor(project, this.store.home)
      const work = isWork(item)
      const branch = branchFor(item, project)
      let sha = item.head
      if (work) {
        const known = this.store.rows('tree').find(entry => entry.session === item.session && !entry.readOnly)
        if (known) sha = known.sha
        else if (project.platform === 'local') sha = await revision(source, project.head === 'WORKTREE' ? 'HEAD' : project.head)
        else sha = await remoteHead(source, project, settings, item.linkedBranch || item.target, signal)
      }
      if (!sha) throw new Error('目标分支尚无可用的提交。')
      if (!useLocalSource) await fetchCommit(source, project, settings, sha, signal)
      let patch = ''
      let stats: Partial<WorkItem> = {}
      if (!work) {
        if (!useLocalSource) await fetchCommit(source, project, settings, item.base, signal)
        const diff = await compare(source, item.base, sha, item.platform === 'local' && item.source === 'WORKTREE')
        if (item.platform === 'local' && !item.reviewToken?.endsWith(diff.fingerprint)) throw new Superseded('本地变更已更新，等待重新同步。')
        patch = diff.patch
        stats = { files: diff.files, added: diff.added, removed: diff.removed }
      }
      assertCurrent()
      let dirtyAtStart = false
      const allocate = async () => {
        stage('准备独立工作树')
        const managedSource = useLocalSource ? await sourceFor(project, this.store.home) : source
        if (useLocalSource) await fetchCommit(managedSource, project, settings, sha, signal)
        const checkout = await prepareTree(this.store, project, managedSource, item, sha, !writable, branch)
        dirtyAtStart = (await inspectTree(checkout)).changed
        if (checkout.blocked) throw new Error(`工作树已保护：${checkout.blocked}`)
        if (dirtyAtStart) {
          const digest = await changesDigest(checkout)
          const legacy = checkout.changeHash === digest ? null : await previewChanges(checkout)
          const confirmedPublish = job.kind === 'publish' && publishing && checkout.changeHash === digest && (!job.input || job.input === digest)
          if (!confirmedPublish && (legacy && (legacy.truncated || checkout.changeHash !== hash(legacy.patch)) || publishing && job.kind !== 'chat')) {
            throw new Error('工作树存在尚未确认的本地改动，未覆盖或推送。请先检查变更。')
          }
        }
        ownedChanges = true
        return checkout
      }
      if (!linked || job.kind === 'publish') tree = await allocate()
      if (job.kind === 'publish') {
        if (!publishing || !tree) throw new Error('当前仓库未启用自动发布或缺少工作树。')
        if (!dirtyAtStart) throw new Error('工作树没有待推送的本地改动。')
        stage('验证本地改动')
        const verifiedDiff = await changesDigest(tree)
        if (job.input && verifiedDiff !== job.input) throw new Error('工作树改动已与确认时的内容不一致，已取消推送。')
        const verification = await verifyChanges(tree, project, signal)
        if (verifiedDiff !== await changesDigest(tree)) {
          ownedChanges = false
          throw new Error('测试期间文件发生变化，已保留工作树但不发布未验证的改动。')
        }
        assertCurrent()
        stage('验证通过，正在提交并推送')
        const client = this.clientFor(project, settings)
        const published = await publishTree(this.store, project, item, tree, client, signal, assertCurrent, verifiedDiff, undefined, verifyOwner)
        this.store.message(item.session, 'codex', `ReviewFlow 验证：${verification}\n\n已提交并推送至远端分支 ${tree.branch}（${published.sha.slice(0, 8)}）。`, published.sha)
        if (published.createdPr) {
          const created = published.createdPr
          const linkedPr = initialize(prId(project, created.number), project, 'mine', created.number)
          this.store.put('item', { ...linkedPr, session: item.session, linked: item.id, title: item.title, author: project.account || '我', url: created.url, source: branch, target: item.target, base: sha, head: published.sha, updated: Date.now() })
          this.store.put('tree', { ...this.store.get('tree', published.id)!, item: linkedPr.id })
          this.finish(job, 'done', `已创建 PR #${created.number}`, { state: 'linked', source: branch, linked: linkedPr.id, checkResult: verification })
          return
        }
        this.finish(job, 'done', '已更新远端 PR', { ...stats, checkResult: verification, state: 'done', source: work ? branch : item.source, head: published.sha, updated: Date.now(), fixToken: published.sha })
        return
      }
      const ask = async (
        kind: TaskRun['kind'],
        canWrite: boolean,
        instruction: string,
        comments: Comment[] = [],
        options?: { engine?: 'native' | 'ocr'; ocrEffort?: 'low' | 'medium' | 'high'; shadow?: boolean; onReports?: (reports: ReviewReport[]) => void },
      ) => {
        assertCurrent()
        if (canWrite && verifyOwner) {
          await verifyOwner()
          await this.conversations.resolve(item, project)
          assertCurrent()
        }
        const original = !canWrite ? linked : undefined
        const cwd = original?.cwd || tree?.path
        if (!cwd) throw new Error('未准备评审工作树。')
        if (original) await verifyLinkedTree(project, item, original.cwd)
        const before = !canWrite && tree ? await changesDigest(tree) : undefined
        assertCurrent()
        const engine = options?.engine ?? 'native'
        const invoke = (pass?: ReviewPass) => {
          const session = pass ? `${item.session}:review:${hash(JSON.stringify([pass.reviewer, pass.model, pass.focus]))}` : item.session
          return this.assistant({
            item, cwd, kind, writable: canWrite, instruction, comments, patch, signal, pass, engine, ocrEffort: options?.ocrEffort,
            history: pass || engine === 'ocr' ? [] : this.store.messages(item.session, 12),
            thread: pass?.reviewer === 'opus' || engine === 'ocr' ? undefined : original?.thread ?? this.store.threadFor(session, project.id, canWrite),
            onStage: name => { if (!pass && !options?.shadow) stage(name) }, onThread: thread => {
              if (signal.aborted || pass?.reviewer === 'opus' || engine === 'ocr' || options?.shadow) return
              if (!original) this.store.rememberThread(session, project.id, canWrite, thread)
              if (pass) return
              active = { ...active, thread }
              this.store.put('run', active)
            },
          })
        }
        if (!passes && !options?.shadow) stage(`${engine === 'ocr' ? 'OCR' : 'Codex'} · ${jobNames[kind]}${original ? ' · 原开发会话' : ''}`)
        const output = passes ? await reviewPanel(passes, invoke, progress => {
          options?.onReports?.(progress)
          if (options?.shadow) return
          reports = progress
          const pending = progress.filter(report => report.state === 'running')
          const prefix = engine === 'ocr' ? 'OCR 评审' : '评审'
          stage(pending.length ? `${prefix} ${progress.length - pending.length}/${progress.length} · ${pending.map(reviewerName).join('、')}` : '正在汇总评审结果')
        }) : await invoke()
        assertCurrent()
        if (original) {
          await verifyLinkedTree(project, item, original.cwd)
          if (active.thread !== original.thread) throw new Error('Codex 未续接已关联的会话，未采用本次结果。')
          return output
        }
        if (!tree) throw new Error('未准备独立工作树。')
        const after = await inspectTree(tree)
        if (after.head !== sha) throw new Error('工作树提交已被更改，系统不再自动处理。')
        if (!canWrite && before !== await changesDigest(tree)) {
          ownedChanges = false
          throw new Error('只读任务产生了文件改动，已保留工作树并停止。')
        }
        return output
      }
      const reply = (text: string) => this.store.message(item.session, 'codex', text, item.head || sha)
      const wait = (result: AssistantOutput, extra: Partial<WorkItem> = {}) => {
        const question = result.question || '请补充实现要求。'
        reply([result.summary, question].filter(Boolean).join('\n\n'))
        this.finish(job, 'done', '等待你回答', { ...stats, ...extra, state: 'waiting', question, choices: result.choices, summary: result.summary })
      }
      if (reviewing) {
        if (project.platform === 'azure' && settings.onlyAutoReviews) {
          stage('核对 PR 发布状态')
          await assertHead(this.clientFor(project, settings), item)
          assertCurrent()
        }
        const ocrMode = settings.ocrMode ?? 'off'
        const ocrEffort = settings.ocrEffort ?? 'medium'
        let result: AssistantOutput
        let flightEval: WorkItem['flightEval']
        let engine: 'native' | 'ocr' | 'flight' = ocrMode === 'on' ? 'ocr' : ocrMode === 'flight' ? 'flight' : 'native'
        if (ocrMode === 'flight') {
          stage('Flight 对比评审 · 原生 + OCR 并行')
          const baselineStart = Date.now()
          let baselineDuration = 0
          let ocrReports: ReviewReport[] | undefined
          const ocrStart = Date.now()
          const baselinePromise = ask('review', false, job.input, [], { engine: 'native' }).then(res => {
            baselineDuration = Date.now() - baselineStart
            return res
          })
          const ocrPromise: Promise<FlightArmInput> = ask('review', false, job.input, [], {
            engine: 'ocr', ocrEffort, shadow: true, onReports: progress => { ocrReports = progress },
          }).then(
            res => ({ result: res, reports: ocrReports, durationMs: Date.now() - ocrStart }),
            error => ({ reports: ocrReports, durationMs: Date.now() - ocrStart, error: messageOf(error) }),
          )
          const [baselineResult, ocrArm] = await Promise.all([baselinePromise, ocrPromise])
          result = baselineResult
          flightEval = buildFlightEval({
            head: item.head, effort: ocrEffort, diff: patch,
            baseline: { result: baselineResult, reports, durationMs: baselineDuration },
            ocr: ocrArm,
          })
        } else {
          result = await ask('review', false, job.input, [], { engine: ocrMode === 'on' ? 'ocr' : 'native', ocrEffort })
        }
        assertCurrent()
        const client = project.platform !== 'local' ? this.clientFor(project, settings) : undefined
        const outcome = await completeReview({ store: this.store, item, job, client, commenting, engine, flightEval, stage, assertCurrent, refresh: this.refresh, diff: patch, signal }, result, reports)
        assertCurrent()
        if (outcome.state === 'waiting') return wait(result, outcome.patch)
        return this.finish(job, outcome.state, outcome.note, { ...stats, ...outcome.patch })
      }
      if (job.kind === 'chat' || job.kind === 'answer' && !writable && !validation) {
        const comments = job.focusComment ? item.comments.filter(comment => comment.id === job.focusComment!.id) : []
        const result = await ask(job.kind, false, job.input, comments)
        assertCurrent()
        if (result.question && !job.focusComment) return wait(result)
        const resultMessageId = reply([result.summary, result.question].filter(Boolean).join('\n\n'))
        if (job.focusComment) this.store.put('run', { ...active, resultMessageId })
        this.finish(job, 'done', dirtyAtStart ? '本地改动已保留' : '已答复', { ...stats, summary: item.summary || result.summary,
          state: item.linked && work ? 'linked' : dirtyAtStart ? 'local' : 'done' })
        return
      }
      let decisions: Comment[] = []
      let instruction = job.input
      let summary = ''
      if (validation) {
        if (!validating.length) return this.finish(job, 'done', '没有新的评论')
        const result = await ask('validate', false, job.input, validating)
        const plan = planResponse(validating, result, writable && settings.autoFix)
        decisions = plan.decisions
        summary = result.summary
        if (plan.question) return wait({ ...result, question: plan.question }, { comments: mergeDecisions(this.store.get('item', item.id)!, decisions, true) })
        instruction = plan.instruction
        reply(summary)
      }
      let changed = false
      let verification = ''
      let published: Awaited<ReturnType<typeof publishTree>> | undefined
      const edit = writable && (!validation || !!instruction)
      if (edit) {
        tree ??= await allocate()
        const checkout = tree
        const kind = validation ? 'edit' : job.kind
        let result = await ask(kind, true, instruction)
        if (result.question) return wait(result)
        summary = result.summary
        let files = await changedFiles(checkout)
        changed = files.length > 0
        if (changed) {
          stage('验证代码变更')
          let verifiedDiff = await changesDigest(checkout)
          try {
            verification = await verifyChanges(checkout, project, signal)
          } catch (failure) {
            assertCurrent()
            stage('自动修复未通过的检查')
            result = await ask('edit', true, `${instruction}\n上次验证失败，按原要求修复；不能删改断言规避失败。检查日志：${messageOf(failure)}`)
            if (result.question) return wait(result)
            summary = result.summary
            stage('重新验证变更')
            verifiedDiff = await changesDigest(checkout)
            verification = await verifyChanges(checkout, project, signal)
          }
          if (verifiedDiff !== await changesDigest(checkout)) {
            ownedChanges = false
            throw new Error('测试期间文件发生变化，已保留工作树但不发布未验证的改动。')
          }
          files = await changedFiles(checkout)
          changed = files.length > 0
          assertCurrent()
          if (changed && publishing) {
            stage('验证通过，正在同步远端')
            const client = this.clientFor(project, settings)
            published = await publishTree(this.store, project, item, checkout, client, signal, assertCurrent, verifiedDiff, undefined, verifyOwner)
          }
        }
        reply([summary, verification && `ReviewFlow 验证：${verification}`, changed && !published ? '改动保存在本地独立工作树，未推送。' : ''].filter(Boolean).join('\n\n'))
      }
      assertCurrent()
      if (published?.createdPr) {
        const created = published.createdPr
        const linked = initialize(prId(project, created.number), project, 'mine', created.number)
        this.store.put('item', { ...linked, session: item.session, linked: item.id, title: item.title, author: project.account || '我', url: created.url, source: branch, target: item.target, base: sha, head: published.sha, updated: Date.now() })
        this.store.put('tree', { ...this.store.get('tree', published.id)!, item: linked.id })
        this.finish(job, 'done', `已创建 PR #${created.number}`, { state: 'linked', source: branch, linked: linked.id, summary, checkResult: verification })
        return
      }
      if (decisions.length) {
        const client = commenting && settings.autoReply ? this.clientFor(project, settings) : undefined
        await applyDecisions(this.store, published ? { ...item, head: published.sha } : item, decisions, changed, client, assertCurrent, verifyOwner)
        assertCurrent()
      }
      const latest = this.store.get('item', item.id)!
      const comments = mergeDecisions(latest, decisions)
      const note = published ? '已更新远端 PR' : changed ? '变更已保存在本地' : job.kind === 'validate' ? '已验证评论' : '处理完成，未修改文件'
      this.finish(job, 'done', note, { ...stats, comments, summary, checkResult: verification || undefined, state: changed && !published ? 'local' : 'done',
        source: work ? branch : item.source, fixToken: job.kind === 'edit' || job.kind === 'answer' ? published?.sha || item.head : item.fixToken,
        ...(published ? { head: published.sha, updated: Date.now() } : {}),
      })
      const saved = this.store.get('item', item.id)
      if (validation && saved && saved.state !== 'queued') queueValidation(this.store, saved)
    } catch (error) {
      if (signal.reason instanceof Superseded) this.finish(job, 'superseded', signal.reason.message, { state: 'ignored' })
      else this.finish(job, signal.aborted ? 'cancelled' : error instanceof Superseded ? 'superseded' : 'failed', signal.aborted ? '已取消并保留工作树' : messageOf(error))
    } finally {
      if (tree) {
        const saved = this.store.get('tree', tree.id)
        if (saved) {
          try {
            const status = await inspectTree(saved)
            const changeHash = status.changed && ownedChanges ? await changesDigest(saved) : saved.changeHash
            this.store.put('tree', { ...saved, changed: status.changed, changeHash })
          } catch (error) { this.store.put('tree', { ...saved, blocked: messageOf(error) }) }
        }
      }
    }
  }
}
