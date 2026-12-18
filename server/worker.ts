import { activeReviewRule, canComment, canEdit, isWork, jobNames, reviewToken, type Checkout, type Comment, type Project, type TaskRun, type WorkItem } from '../shared/model'
import { reviewerName, type ReviewPass, type ReviewReport } from '../shared/review'
import type { Assistant, AssistantOutput } from './codex'
import { Conversations, verifyLinkedTree } from './conversations'
import { changedFiles, changesDigest, compare, fetchCommit, inspectTree, prepareTree, previewChanges, remoteHead, revision, sourceFor, verifyChanges } from './git'
import type { ClientFactory } from './providers'
import { initialize, prId } from './providers/api'
import { assertHead, once, publishTree } from './publish'
import { commentToken, discussionToken, newComments, skipReason } from './reconcile'
import { reviewPanel } from './review'
import { identity } from './auth'
import { Store } from './store'
import { hash, InputError, messageOf } from './system'

class Superseded extends Error {}

function branchFor(item: WorkItem, project: Project) {
  if (!isWork(item)) return item.source
  return item.linkedBranch || `codex/reviewflow-${item.kind}-${item.number}-${hash(`${project.id}:${item.id}`).slice(0, 7)}`
}

function reviewBody(output: AssistantOutput) {
  const summary = output.findings.some(finding => finding.reviewers) ? `汇总 ${output.findings.length} 条评审建议` : output.summary
  return ['[ReviewFlow] 代码评审', summary, ...output.findings.map(finding => `- **${finding.priority}** \`${finding.file}:${finding.line}\` ${finding.text}`)].join('\n\n').slice(0, 18000)
}

function decisionsFor(comments: Comment[], result: AssistantOutput) {
  const decisions = new Map(result.decisions.map(entry => [entry.id, entry]))
  if (comments.some(comment => !decisions.has(comment.id)) || decisions.size !== comments.length || result.decisions.length !== comments.length) {
    throw new Error('评论判定不完整，未应用任何修改或发布回复。')
  }
  return comments.map(comment => {
    const decision = decisions.get(comment.id)!
    return { ...comment, decision: decision.action, reason: decision.reason, reply: decision.reply, deferred: false }
  })
}

export class Worker {
  private active?: { job: string; controller: AbortController }
  private draining?: Promise<void>
  private stopping = false
  constructor(readonly store: Store, readonly assistant: Assistant, readonly clientFor: ClientFactory, readonly conversations: Conversations, private readonly refresh: () => void) {}

  pump() {
    if (this.stopping || this.draining) return
    this.draining = this.drain().finally(() => { this.draining = undefined })
    this.draining.catch(error => console.error('队列错误:', messageOf(error)))
  }

  async idle() { await this.draining }

  private async drain() {
    while (!this.stopping) {
      const next = this.store.queued()
      if (!next) return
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

  enforceReviewRules() {
    const settings = this.store.settings
    for (const job of this.store.rows('run')) {
      if (job.kind !== 'review' || job.automatic === false || !['running', 'queued'].includes(job.state)) continue
      const item = this.store.get('item', job.item)
      const reason = item?.kind === 'review' && (job.state === 'queued' || item.lastJob === job.id) && item.head === job.head
        ? skipReason(item, settings) : '工作项或代码版本已更新'
      if (!reason) continue
      if (this.active?.job === job.id) this.active.controller.abort(new Superseded(reason))
      else this.finish(job, 'superseded', reason, { state: 'ignored' })
    }
  }

  retry(id: string) {
    const job = this.store.get('run', id)
    if (!job || !['failed', 'cancelled'].includes(job.state)) throw new InputError('此作业不可重试。')
    const item = this.store.get('item', job.item)
    if (!item || item.closed || job.head !== item.head || item.lastJob !== id) throw new InputError('工作项已更新，请查看新版本。')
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
    if (!item || !project?.enabled || item.closed || item.head !== job.head || item.draft && job.kind !== 'chat' || job.kind === 'review' && item.kind !== 'review' || !this.store.get('project', item.origin)?.enabled) {
      this.finish(job, 'superseded', '工作项已经更新、停用或关闭')
      return
    }
    const settings = this.store.settings
    const deferred = job.kind === 'answer' ? item.comments.filter(comment => comment.deferred && comment.incoming && !comment.resolved) : []
    const reviewing = job.kind === 'review' || job.kind === 'answer' && item.kind === 'review'
    const passes = reviewing ? activeReviewRule(item, settings)?.passes : undefined
    let reports: ReviewReport[] | undefined
    const validation = job.kind === 'validate' || deferred.length > 0
    const validating = deferred.length ? deferred : validation ? newComments(item).slice(0, 20) : []
    const writable = canEdit(project.mode) && item.kind !== 'review' && !item.fork && !item.draft
    const commenting = canComment(project.mode) && project.platform !== 'local'
    const publishing = project.mode === 'publish' && project.platform !== 'local'
    const assertCurrent = () => {
      signal.throwIfAborted()
      const current = this.store.get('item', item.id)
      const target = this.store.get('project', project.id)
      if (!current || current.closed || current.kind !== item.kind || !target?.enabled || !this.store.get('project', item.origin)?.enabled || current.head !== item.head || current.draft !== item.draft || current.project !== item.project ||
        reviewToken(current) !== reviewToken(item) || current.reviewRound !== item.reviewRound || target.mode !== project.mode || target.identity !== project.identity || target.path !== project.path || target.test !== project.test) {
        throw new Superseded('工作项或权限已变化，已停止旧任务。')
      }
      const rules = this.store.settings
      if (job.automatic !== false && (job.kind === 'review' && skipReason(current, rules) || job.kind === 'edit' && !rules.autoFix || job.kind === 'implement' && !rules.autoImplement ||
        validation && !rules.autoValidate || item.kind === 'issue' && !rules.pullIssues || item.kind === 'task' && item.platform === 'azure' && !rules.pullTasks)) {
        throw new Superseded('当前工作项已不符合自动化规则。')
      }
      if (identity(project, rules) !== identity(project, settings) || settings.autoFix && !rules.autoFix || settings.autoReply && !rules.autoReply ||
        validation && !rules.autoValidate) {
        throw new Error('执行期间自动化权限发生变化，已停止。请确认配置后重试。')
      }
      if (job.focusComment && (current.kind !== 'mine' || job.focusComment.version !== discussionToken(current, job.focusComment.id)) ||
        validating.some(original => !current.comments.some(note => note.id === original.id && note.body === original.body && note.incoming && !note.resolved))) {
        throw new Superseded('评审意见已更新或解决，未按旧评论继续处理。')
      }
    }
    let active: TaskRun = { ...job, state: 'running', stage: '准备代码', started: Date.now() }
    const stage = (name: string) => {
      if (signal.aborted) return
      active = { ...active, stage: name }
      this.store.put('run', active)
      const latest = this.store.get('item', item.id)
      if (latest?.lastJob === active.id && !latest.closed) this.store.put('item', { ...latest, note: name, ...(reports && { reviewReports: reports }) })
    }
    this.store.put('run', active)
    this.store.put('item', { ...item, lastJob: job.id, state: 'running', note: active.stage,
      ...(reviewing && { reviewed: undefined, summary: undefined, findings: undefined, reviewReports: undefined }) })
    let tree: Checkout | undefined
    let ownedChanges = false
    try {
      assertCurrent()
      const linked = validation || job.kind === 'chat' ? await this.conversations.resolve(item, project) : undefined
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
          if (legacy && (legacy.truncated || checkout.changeHash !== hash(legacy.patch)) || publishing && job.kind !== 'chat') throw new Error('工作树存在尚未确认的本地改动，未覆盖或推送。请先检查变更。')
        }
        ownedChanges = true
        return checkout
      }
      if (!linked) tree = await allocate()
      const ask = async (kind: TaskRun['kind'], canWrite: boolean, instruction: string, comments: Comment[] = []) => {
        assertCurrent()
        const original = !canWrite ? linked : undefined
        const cwd = original?.cwd || tree?.path
        if (!cwd) throw new Error('未准备评审工作树。')
        if (original) await verifyLinkedTree(project, item, original.cwd)
        const before = !canWrite && tree ? await changesDigest(tree) : undefined
        assertCurrent()
        const invoke = (pass?: ReviewPass) => {
          const session = pass ? `${item.session}:review:${hash(JSON.stringify([pass.reviewer, pass.model, pass.focus]))}` : item.session
          return this.assistant({
            item, cwd, kind, writable: canWrite, instruction, comments, patch, signal, pass,
            history: pass ? [] : this.store.messages(item.session, 12),
            thread: pass?.reviewer === 'opus' ? undefined : original?.thread ?? this.store.threadFor(session, project.id, canWrite),
            onStage: name => { if (!pass) stage(name) }, onThread: thread => {
              if (signal.aborted || pass?.reviewer === 'opus') return
              if (!original) this.store.rememberThread(session, project.id, canWrite, thread)
              if (pass) return
              active = { ...active, thread }
              this.store.put('run', active)
            },
          })
        }
        if (!passes) stage(`Codex · ${jobNames[kind]}${original ? ' · 原开发会话' : ''}`)
        const output = passes ? await reviewPanel(passes, invoke, progress => {
          reports = progress
          const pending = progress.filter(report => report.state === 'running')
          stage(pending.length ? `评审 ${progress.length - pending.length}/${progress.length} · ${pending.map(reviewerName).join('、')}` : '正在汇总评审结果')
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
        const result = await ask('review', false, job.input)
        assertCurrent()
        const failures = reports?.filter(report => report.state === 'failed')
        if (failures?.length) {
          const reason = `${failures.map(reviewerName).join('、')} 评审失败，未发布或生成待批准标识。${failures[0].summary}`
          return this.finish(job, 'failed', reason, { ...stats, reviewReports: reports, findings: result.findings })
        }
        const client = project.platform !== 'local' ? this.clientFor(project, settings) : undefined
        if (client) {
          stage('核对 PR 最新提交')
          try { await assertHead(client, item) } catch (error) {
            assertCurrent()
            this.refresh()
            throw error
          }
          assertCurrent()
        }
        if (result.question) return wait(result, { reviewReports: reports, findings: result.findings })
        reply([result.summary, ...result.findings.map(finding => `${finding.priority} · ${finding.file}:${finding.line} — ${finding.text}`)].join('\n\n'))
        if (client && commenting && result.findings.length) {
          await once(this.store, `review:${item.id}:${reviewToken(item)}`, marker => client.review(item, `${reviewBody(result)}\n\n${marker}`))
          assertCurrent()
        }
        this.finish(job, 'done', result.findings.length ? `${result.findings.length} 条评审建议${commenting ? '已发布' : ' · 仅本地'}` : 'No findings', {
          ...stats, findings: result.findings, reviewed: reviewToken(item), summary: result.summary, reviewReports: reports,
        })
        return
      }
      if (job.kind === 'chat' || job.kind === 'answer' && !writable && !validation) {
        const comments = job.focusComment ? item.comments.filter(comment => comment.id === job.focusComment!.id) : []
        const result = await ask(job.kind, false, job.input, comments)
        assertCurrent()
        if (result.question && !job.focusComment) return wait(result)
        reply([result.summary, result.question].filter(Boolean).join('\n\n'))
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
        decisions = decisionsFor(validating, result)
        const unclear = decisions.find(comment => comment.decision === 'ask')
        summary = result.summary
        const current = this.store.get('item', item.id)!
        const merged = current.comments.map(comment => {
          const decision = decisions.find(value => value.id === comment.id && value.body === comment.body)
          return decision ? { ...decision, deferred: true } : comment
        })
        if (result.question || unclear) return wait({ ...result, question: result.question || unclear?.reason || '请确认评审意见的处理方式。' }, { comments: merged })
        const fixes = decisions.filter(comment => comment.decision === 'fix')
        instruction = writable && settings.autoFix && fixes.length ? `只落实以下已验证的建议：${JSON.stringify(fixes.map(({ location, reason }) => ({ location, reason })))}` : ''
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
            published = await publishTree(this.store, project, item, checkout, client, signal, assertCurrent, verifiedDiff)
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
        for (const comment of decisions) {
          if (comment.decision === 'fix') comment.applied = changed
          if (commenting && settings.autoReply && comment.decision === 'reply' && comment.reply?.trim()) {
            const client = this.clientFor(project, settings)
            await assertHead(client, published ? { ...item, head: published.sha } : item)
            assertCurrent()
            await once(this.store, `reply:${item.id}:${comment.id}:${hash(comment.body)}`, marker => client.reply(item, comment, `[ReviewFlow] ${comment.reply}\n\n${marker}`))
            comment.published = true
          }
        }
      }
      const latest = this.store.get('item', item.id)!
      const comments = latest.comments.map(comment => decisions.find(value => value.id === comment.id && value.body === comment.body) ?? comment)
      const note = published ? '已更新远端 PR' : changed ? '变更已保存在本地' : job.kind === 'validate' ? '已验证评论' : '处理完成，未修改文件'
      this.finish(job, 'done', note, { ...stats, comments, summary, checkResult: verification || undefined, state: changed && !published ? 'local' : 'done',
        source: work ? branch : item.source, fixToken: job.kind === 'edit' || job.kind === 'answer' ? published?.sha || item.head : item.fixToken,
        ...(published ? { head: published.sha, updated: Date.now() } : {}),
      })
      const saved = this.store.get('item', item.id)
      if (validation && saved && saved.state !== 'queued' && newComments(saved).length) {
        this.store.enqueue(saved, 'validate', `${saved.head}:${commentToken(newComments(saved))}`)
      }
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
