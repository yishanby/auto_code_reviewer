import { autoReviews, buildStatus, canEdit, isWork, label, reviewBlocker, reviewToken, type Comment, type Project, type Settings, type WorkItem } from '../shared/model'
import type { Feed } from './providers/api'
import { hash, InputError } from './system'
import { Store } from './store'

export const newComments = (item: WorkItem) => item.comments.filter(comment => comment.incoming && !comment.resolved && !comment.decision)
export const commentToken = (comments: Comment[]) => hash(JSON.stringify(comments.map(comment => [comment.id, comment.updated, comment.body]).sort()))
export function discussionToken(item: WorkItem, id: string) {
  const selected = item.comments.find(comment => comment.id === id && comment.incoming && !comment.resolved)
  if (!selected) return ''
  return commentToken(selected.thread ? item.comments.filter(comment => comment.thread === selected.thread) : [selected])
}

const same = (left?: string, right?: string) => !!left && left.toLowerCase() === right?.toLowerCase()

function mergeComments(item: WorkItem, previous?: WorkItem) {
  if (!previous) return item.comments
  const known = new Map(previous.comments.map(comment => [comment.id, comment]))
  return item.comments.map(comment => {
    const old = known.get(comment.id)
    if (!old || old.body !== comment.body || !old.decision) return comment
    return { ...comment, decision: old.decision, reason: old.reason, reply: old.reply, applied: old.applied, published: old.published, deferred: old.deferred }
  })
}

function cancelPending(store: Store, id: string, reason: string) {
  for (const run of store.rows('run')) {
    if (run.item === id && run.state === 'queued') store.put('run', { ...run, state: 'superseded', finished: Date.now(), stage: reason })
  }
}

export function skipReason(pr: WorkItem, settings: Settings) {
  const blocker = reviewBlocker(pr)
  if (blocker) return blocker
  if (pr.kind === 'review' && !autoReviews(pr, settings)) return pr.platform === 'local' ? '未开启本地自动评审' : '该仓库未开启此作者的自动评审'
  return ''
}

export function ingestPr(store: Store, remote: WorkItem, project: Project) {
  const previous = store.get('item', remote.id)
  const changed = !previous || reviewToken(previous) !== reviewToken(remote) || previous.kind !== remote.kind
  const item: WorkItem = {
    ...remote, session: previous?.session ?? remote.session, linked: previous?.linked ?? remote.linked,
    state: previous?.state ?? 'idle', note: previous?.note ?? '', reviewed: previous?.reviewed, lastJob: previous?.lastJob,
    reviewReports: previous?.reviewReports, reviewRound: previous?.reviewRound,
    question: previous?.question, choices: previous?.choices, summary: previous?.summary, findings: previous?.findings,
    checkResult: previous?.checkResult, comments: mergeComments(remote, previous), fixToken: previous?.fixToken,
    updated: remote.platform === 'local' && previous && !changed ? previous.updated : remote.updated,
    added: remote.added ?? (changed ? undefined : previous?.added), removed: remote.removed ?? (changed ? undefined : previous?.removed),
    files: remote.files ?? (changed ? undefined : previous?.files), closed: false,
  }
  if (changed || previous?.closed || previous?.draft !== item.draft) {
    cancelPending(store, item.id, '代码版本已更新')
    item.state = !changed && previous.reviewed === reviewToken(remote) ? 'done' : 'idle'
    item.note = ''
    item.question = undefined
    item.choices = undefined
    if (changed) {
      if (previous && item.kind === 'review') item.reviewRound = (previous.reviewRound ?? 0) + 1
      item.reviewed = undefined; item.reviewReports = undefined
      if (item.kind === 'review') item.lastJob = undefined
      item.findings = undefined; item.summary = undefined; item.checkResult = undefined
      item.comments = item.comments.map(comment => comment.deferred ? { ...comment, decision: undefined, deferred: false } : comment)
    }
  }
  const settings = store.settings
  const trial = !previous && project.sample && item.platform === 'local' && item.kind === 'review'
  const blocker = reviewBlocker(item)
  const reason = trial ? blocker : skipReason(item, settings)
  const reviewed = item.reviewed === reviewToken(item) && Array.isArray(item.findings)
  if (item.state === 'ignored' && !blocker && (reviewed || !reason)) {
    item.state = reviewed ? 'done' : 'idle'
    item.note = reviewed && item.lastJob ? store.get('run', item.lastJob)?.stage || '' : ''
  }
  if (reason && item.state !== 'running') {
    const queued = item.state === 'queued' && item.lastJob ? store.get('run', item.lastJob) : undefined
    if (queued?.automatic && queued.state === 'queued') {
      store.put('run', { ...queued, state: 'superseded', finished: Date.now(), stage: reason })
      item.state = 'idle'
    }
    if (blocker || item.state === 'idle' || item.state === 'ignored') {
      item.state = 'ignored'
      item.note = reason
    }
  }
  store.put('item', item)
  if (!previous || changed || (!previous.draft && item.draft)) store.message(item.session, 'event', `${label(item)} · ${reason || (previous ? '更新代码' : '同步到工作台')}`, item.head)
  if (reason || item.state === 'waiting' || item.state === 'running') return
  if (item.kind === 'review') {
    const key = item.reviewRound ? `${reviewToken(item)}:${item.reviewRound}` : reviewToken(item)
    if (!reviewed && item.state !== 'queued') store.enqueue(item, 'review', key, '', !trial)
    return
  }
  const incoming = newComments(item)
  if (settings.autoValidate && incoming.length) {
    store.enqueue(item, 'validate', `${item.head}:${commentToken(incoming)}`)
  } else if (canEdit(project.mode) && !item.fork && settings.autoFix && (item.conflict || buildStatus(item.checks) === 'failed')) {
    if (item.fixToken === item.head) {
      if (item.state !== 'queued' && item.state !== 'local') {
        const question = '已尝试自动修复，但平台检查仍未通过。请补充处理要求，我不会重复推送。'
        store.put('item', { ...item, state: 'waiting', question, note: '等待处理建议' })
        store.message(item.session, 'codex', question, item.head)
      }
    } else {
      const details = item.conflict ? '存在合并冲突。只分析冲突并说明需要的决策，不执行 Git 合并。' : '构建失败。根据检查结果定位原因，在证据不足时先提问，不猜测。'
      store.enqueue(item, 'edit', `checks:${item.head}`, details)
    }
  }
}

function setTarget(store: Store, task: WorkItem, project: Project, reason: string) {
  const ready = { ...task, project: project.id, matchedBy: reason, target: project.branch || project.base || 'main',
    state: 'idle' as const, note: '', question: undefined, choices: undefined, closed: false }
  const pending = !project.enabled || !canEdit(project.mode) || !store.settings.autoImplement
  if (pending) ready.note = !store.settings.autoImplement ? '已关闭自动实现' : '目标仓库未启用本地修改，请在仓库设置中授权'
  store.put('item', ready)
  if (!pending && store.enqueue(ready, 'implement', `${project.id}:${task.linkedBranch ?? 'new'}`)) {
    store.message(ready.session, 'event', `${reason} → ${project.slug}，等待分配独立工作树`)
  }
}

function linkExisting(store: Store, item: WorkItem, pr: WorkItem) {
  if (pr.kind !== 'mine' || pr.closed || pr.fork) throw new InputError('只能关联同一仓库中自己的开放 PR。')
  const merged = { ...item, linked: pr.id, session: pr.session, project: pr.project, source: pr.source, target: pr.target,
    state: 'linked' as const, matchedBy: '已有 PR', note: `已关联 PR #${pr.number}`, question: undefined, choices: undefined }
  store.mergeHistory(item.session, pr.session)
  store.put('item', merged)
  store.put('item', { ...pr, linked: pr.linked ?? item.id })
  store.message(pr.session, 'event', `${label(item)} 已沿用 PR #${pr.number} 的会话`)
}

export function ingestTask(store: Store, remote: WorkItem) {
  const old = store.get('item', remote.id)
  const task: WorkItem = old ? { ...old, title: remote.title, description: remote.description, area: remote.area, priority: remote.priority,
    updated: remote.updated, url: remote.url, closed: false } : { ...remote }
  const projects = store.rows('project')
  if (old?.linked || old && !['idle', 'closed'].includes(old.state) && old.project) {
    if (task.linked) task.state = 'linked'
    store.put('item', task)
    return
  }
  const projectsByGuid = projects.filter(project => same(project.remoteId, remote.linkedRepo))
  const linkedRepo = projectsByGuid.length === 1 ? projectsByGuid[0] : undefined
  const associatedId = remote.linked || (linkedRepo && remote.linkedNumber ? `${linkedRepo.id}:pr:${remote.linkedNumber}` : '')
  const pr = associatedId ? store.get('item', associatedId) : undefined
  if (pr && pr.kind === 'mine' && !pr.closed && !pr.fork) return linkExisting(store, task, pr)
  const route = remote.area ? store.settings.routes[remote.area] : undefined
  const mapped = projects.find(project => project.id === route)
  const issueRepo = remote.kind === 'issue' ? projects.find(project => project.id === remote.origin) : undefined
  const confirmed = old?.matchedBy === '你已确认' && projects.find(project => project.id === old.project)
  if (confirmed) return setTarget(store, task, confirmed, '你已确认')
  const target = remote.linkedRepo || remote.linkedNumber ? linkedRepo : issueRepo || mapped
  if (target && !remote.question && !remote.linkedNumber && !remote.linked) {
    if (old?.project === target.id && old.note && (!canEdit(target.mode) || !store.settings.autoImplement)) return
    return setTarget(store, { ...task, linkedBranch: remote.linkedBranch }, target, linkedRepo ? '关联分支' : issueRepo ? 'Issue 所在仓库' : 'Area Path 规则')
  }
  const question = remote.question || (remote.linkedNumber || remote.linkedRepo ? '未找到可用的已关联仓库或 PR，请检查连接或明确指定目标仓库。' : '这个任务应该在哪个仓库实现？')
  store.put('item', { ...task, project: '', linked: undefined, state: 'waiting', question, choices: remote.choices, note: '待关联仓库' })
  if (old?.question !== question) store.message(task.session, 'codex', question)
}

export function assign(store: Store, id: string, projectId: string, remember: boolean, link?: string) {
  const task = store.get('item', id)
  const project = store.get('project', projectId)
  if (!task || !isWork(task) || task.project || task.closed || task.state !== 'waiting') throw new InputError('此任务不再等待指定仓库。', 409)
  if (!project?.enabled) throw new InputError('请选择已连接的仓库。')
  const pr = link ? store.get('item', link) : undefined
  if (link && (!pr || pr.project !== projectId)) throw new InputError('选中的 PR 不属于目标仓库。')
  if (!pr && !canEdit(project.mode)) throw new InputError('请选择已允许本地修改的仓库。')
  store.transaction(() => {
    store.message(task.session, 'user', `目标仓库：${project.slug}${pr ? ` · PR #${pr.number}` : ''}`)
    if (pr) linkExisting(store, task, pr)
    else setTarget(store, { ...task, linkedBranch: undefined }, project, '你已确认')
    if (remember && task.area) {
      store.put('config', { ...store.settings, routes: { ...store.settings.routes, [task.area]: project.id } })
      for (const related of store.rows('item')) {
        if (related.area === task.area && !related.project && related.state === 'waiting' && !related.closed && !related.linkedRepo && !related.linkedNumber && !related.choices?.length) setTarget(store, related, project, 'Area Path 规则')
      }
    }
  })
}

export function reconcile(store: Store, feeds: Feed[]) {
  store.transaction(() => {
    for (const feed of feeds) {
      store.put('project', { ...feed.project, lastSync: Date.now(), syncError: feed.warning || undefined })
      for (const pr of feed.prs) ingestPr(store, pr, feed.project)
    }
    const seen = new Set(feeds.flatMap(feed => [...feed.prs, ...feed.tasks].map(item => item.id)))
    for (const feed of feeds) {
      for (const task of feed.tasks) ingestTask(store, task)
      for (const item of store.rows('item')) {
        if (item.origin !== feed.project.id || item.closed || seen.has(item.id) || (isWork(item) && !feed.tasksRead)) continue
        const reason = isWork(item) ? '工作项已完成或不再分配给我' : 'PR 已关闭或合并'
        cancelPending(store, item.id, reason)
        store.put('item', { ...item, closed: true, state: 'closed', question: undefined, note: reason })
        store.message(item.session, 'event', reason)
      }
    }
  })
}
