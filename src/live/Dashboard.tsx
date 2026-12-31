import { useEffect, useRef, useState } from 'react'
import { ArrowDown, ArrowRight, ArrowUp, Check, ChevronDown, ChevronLeft, ChevronRight, CircleAlert, ClipboardList, CodeXml, FolderPlus, GitPullRequest, ListFilter, LoaderCircle, MessageSquare, Plus, RefreshCw, Search, Sparkles, Timer, X } from 'lucide-react'
import { autoReviews, buildStatus, currentReview, isWork, jobNames, label, manualReviewReason, needsApproval, platformName, reviewAuthorKey, reviewAuthors, reviewBatchLimit, reviewRequest, reviewWindowDays, summarizeFlightEvals, visibleInReviewList, type Project, type ReviewBatchResult, type WorkItem } from '../../shared/model'
import { timeAgo } from '../domain'
import { ApprovalFilter } from '../ApprovalBadge'
import { ReviewSelection } from '../ReviewRules'
import { BuildState, Empty, Popup, Select } from '../ui'
import { active, activeItem, elapsedTime, findProject, jobFor, useLive, type Scope } from './client'
import { Association, Choices, Initials, ItemActions, itemStatus, OriginalLink, SourceIcon } from './Common'
import { ApprovalShortcut, BatchApprove, ReviewStatus } from './Approval'
import { authorLabel, AuthorReview, AuthorSummary, PrReviewRule } from './ReviewAuthors'

const scopes = [
  { id: 'mine', name: '我的 PR', icon: GitPullRequest },
  { id: 'review', name: '我的评审', icon: CodeXml },
  { id: 'tasks', name: '我的任务', icon: ClipboardList },
] as const

function Jobs() {
  const { data, open, time } = useLive()
  const jobs = active(data).sort((left, right) => left.created - right.created)
  const current = jobs.find(job => job.state === 'running') || jobs[0]
  const lastSync = Math.max(0, ...data.projects.map(project => project.lastSync || 0))
  if (!current) return <span className="last-sync">{data.diagnostics.syncing.length ? '同步中…' : lastSync ? `${timeAgo(lastSync, time)}同步` : '尚未同步'}</span>
  return <Popup buttonClass="run-trigger" className="running-jobs" label="查看执行队列" trigger={<>
    <span className="radial-loader" /><span>{current.stage}</span>{current.started && <strong>{elapsedTime(current.started, time)}</strong>}{jobs.length > 1 && <span className="more-jobs">+{jobs.length - 1}</span>}<ChevronDown size={14} />
  </>}>
    {close => <><div className="menu-heading"><strong>执行队列 · {jobs.length}</strong></div>
      {jobs.map(job => {
        const item = data.items.find(entry => entry.id === job.item)
        if (!item) return null
        return <button key={job.id} onClick={() => { close(); open(item) }}><SourceIcon platform={item.platform} size={16} />
          <span>{item.title}<small>{jobNames[job.kind]} · {job.stage}</small></span>
        </button>
      })}
    </>}
  </Popup>
}

function Start() {
  const { show, post, busy, setScope, data } = useLive()
  async function trial() {
    if (await post<Project>('sample', {}, '已接入独立的本地示例仓库')) setScope('review')
  }
  return <section className="banner start-banner">
    <div className="hero-art" aria-hidden="true" />
    <div className="hero-copy">
      <div className="hero-status"><Sparkles size={17} /><strong>本地 Codex</strong></div>
      <h2>{data.projects.length ? '还没有开放的工作项' : '接入第一个仓库'}</h2>
      <div className="progress-caption">{data.projects.length ? '新 PR、分配给你的任务和评论会自动出现在这里。' : '连接 GitHub、Azure DevOps，或直接评审本地分支。'}</div>
      <div className="answer-choices"><button className="btn primary small" onClick={() => show({ kind: 'project' })}><FolderPlus size={15} />添加仓库</button>
        {!data.projects.some(project => project.sample) && <button className="btn small" disabled={busy} onClick={trial}>用样例运行一次真实评审</button>}
      </div>
    </div>
  </section>
}

function Hero({ items }: { items: WorkItem[] }) {
  const { data, scope, open, time } = useLive()
  const [index, setIndex] = useState(0)
  const questions = items.filter(item => item.question && !item.closed).sort((left, right) => Number(isWork(right) === (scope === 'tasks')) - Number(isWork(left) === (scope === 'tasks')))
  const job = active(data).find(job => job.state === 'running')
  const running = items.find(entry => entry.id === job?.item)
  const answered = items.filter(item => item.summary || item.state === 'failed').sort((left, right) => (jobFor(data, right)?.finished ?? right.updated) - (jobFor(data, left)?.finished ?? left.updated))
  const approval = items.find(needsApproval)
  const current = questions[index % questions.length] ?? running ?? approval ?? answered[0] ?? items[0]
  if (!current) return <Start />
  const project = findProject(data, current)
  const pending = !!current.question
  const isRunning = !pending && !!running
  const failed = current.state === 'failed'
  const ready = needsApproval(current)
  const checks = buildStatus(current.checks)
  const state = pending ? '等你确认' : isRunning ? job!.stage : ready ? 'No findings · Ready to sign off' : failed ? '本次执行需要检查' : current.state === 'local' ? 'Codex 已完成本地修改' : current.reviewReports ? '最近完成的评审' : current.summary ? 'Codex 最近完成' : '已同步到工作台'
  return <section className={`banner live-hero ${pending ? 'question-banner' : ''}`} aria-label="Codex 工作进展">
    <div className="hero-art" aria-hidden="true" />
    <div className="hero-copy">
      <div className="hero-status">
        {isRunning ? <span className="radial-loader" /> : failed ? <CircleAlert size={17} /> : <Sparkles size={17} />}<strong>{state}</strong>
        {isRunning && job?.started && <span className="timer"><Timer size={14} />{elapsedTime(job.started, time)}</span>}
        {questions.length > 1 && <><span className="divider" /><div className="hero-switch">
          <button aria-label="上一个问题" onClick={() => setIndex((index + questions.length - 1) % questions.length)}><ChevronLeft size={15} /></button>
          {index % questions.length + 1} / {questions.length}
          <button aria-label="下一个问题" onClick={() => setIndex((index + 1) % questions.length)}><ChevronRight size={15} /></button>
        </div></>}
      </div>
      <h2><button onClick={() => open(current)}>{current.question || current.title}</button></h2>
      <button className="hero-meta question-source" onClick={() => open(current, 'summary')}>
        <SourceIcon platform={current.platform} size={16} /><span>{project?.sample ? '样例 · ' : ''}{project?.slug || current.area || '待关联仓库'}</span><b>·</b>
        <span>{label(current)}{pending ? ` · ${current.title}` : current.head ? ` · ${current.head.slice(0, 8)}` : ''}</span><ChevronRight size={14} />
      </button>
      {pending ? <Choices key={current.id} item={current} /> : <div className="live-hero-action">
        {ready && (current.conflict || checks === 'failed' || checks === 'running') && <button className="link check-warning" onClick={() => open(current, 'checks')}>
          <CircleAlert size={14} />{[current.conflict ? '有冲突' : '', checks === 'failed' ? '检查失败' : checks === 'running' ? '检查中' : ''].filter(Boolean).join(' · ')}
        </button>}
        {isRunning ? <span className="progress-track moving"><span /></span> : ready ? <ApprovalShortcut item={current} hero /> : <span className="summary-snippet">{current.note || current.summary || itemStatus(current)[1]}</span>}
        <button className="link" onClick={() => open(current, current.state === 'local' ? 'changes' : 'summary')}>{current.state === 'local' ? '查看改动' : '查看详情'}<ArrowRight size={14} /></button>
        <button className="link" onClick={() => open(current, 'chat')}>给 Codex 留言</button>
      </div>}
    </div>
  </section>
}

function Row({ item, selectAuthor, checked, toggle, full }: { item: WorkItem; selectAuthor: (author: string) => void; checked: boolean; toggle: () => void; full: boolean }) {
  const { data, open, time } = useLive()
  const project = findProject(data, item)
  const task = isWork(item)
  const taskOrigin = data.projects.find(entry => entry.id === item.origin)
  const local = item.platform === 'local'
  const author = reviewAuthorKey(item)
  const automatic = autoReviews(item, data.settings)
  const disabled = manualReviewReason(item, project) || (full && !checked ? `每次最多选择 ${reviewBatchLimit} 项` : '')
  const title = local && item.kind === 'review' ? `${project?.slug} · ${item.title}` : item.title
  const comments = item.comments.length
  const findings = local && !task ? item.findings?.length || 0 : comments
  return <tr className={checked ? 'picked' : ''} onClick={() => open(item)}>
    <td><div className="item-heading">
      {item.kind === 'review' && <input type="checkbox" checked={checked} disabled={!!disabled} title={disabled || `选择 ${label(item)}`} aria-label={`选择 ${label(item)} ${item.title}`} onClick={event => event.stopPropagation()} onChange={toggle} />}
      <SourceIcon platform={item.platform} size={22} />
      <div className="item-main"><div className="item-title"><button title={title} onClick={event => { event.stopPropagation(); open(item) }}>{title}</button><OriginalLink item={item} /></div>
        <div className="item-meta"><span title={task ? item.area || taskOrigin?.slug : project?.slug}>{task ? label(item) : project?.sample ? '本地样例' : project?.slug}</span>
          {!task && <span>{local ? item.head.slice(0, 8) : `#${item.number}`}</span>}
          {task && <><span className="meta-separator" /><span className="task-origin">{item.area || taskOrigin?.slug}</span></>}
          {!task && item.added != null && <><span className="meta-separator" /><span className="added">+{item.added}</span><span className="removed">−{item.removed}</span></>}
        </div>
      </div>
    </div></td>
    <td><ReviewStatus item={item} /></td>
    {task ? <>
      <td className="task-repo">{project ? <span title={project.slug}><SourceIcon platform={project.platform} size={16} /><span className="repo-short">{project.slug.split('/').at(-1)}</span></span> : <button className="link" onClick={event => { event.stopPropagation(); open(item, 'chat') }}>选择仓库</button>}</td>
      <td className="priority-cell">{item.priority ? <span className={`priority p${item.priority}`}>P{item.priority}</span> : '—'}</td>
      <td className="task-pr"><Association item={item} /></td>
    </> : <>
      <td><button className="cell-action" title="查看构建与检查" onClick={event => { event.stopPropagation(); open(item, 'checks') }}>{item.detailsDeferred ? '点击加载' : <BuildState build={buildStatus(item.checks)} />}</button></td>
      <td className="person-cell">{item.kind === 'mine' ? <button className="avatars cell-action" aria-label={`审批人 ${item.approvals.join('、') || '无'}`} onClick={event => { event.stopPropagation(); open(item, 'approval') }}>
        {item.approvals.length ? item.approvals.slice(0, 3).map((name, index) => <span className="reviewer" key={`${name}-${index}`}><Initials name={name} /><i><Check size={8} strokeWidth={3} /></i></span>) : <span className="dash">—</span>}
        {item.approvals.length > 3 && `+${item.approvals.length - 3}`}
      </button> : author ? <div className="author-cell"><button className={`author select-author ${automatic ? 'enabled' : ''}`} title={`${authorLabel(item)} · ${automatic ? '自动评审已开启' : '选择作者并管理自动评审'}`}
        aria-label={`筛选 ${authorLabel(item)} 的 PR${automatic ? '，此仓库已开启自动评审' : ''}`} onClick={event => { event.stopPropagation(); selectAuthor(author) }}>
        <Initials name={item.author} /><span>{item.author}</span>
      </button><PrReviewRule item={item} compact /></div> : <span className="author"><Initials name={item.author} />{!local && <span>{item.author}</span>}</span>}</td>
      <td className="comments-cell"><button className={`comment-count cell-action ${item.question ? 'unread' : ''}`} aria-label={item.detailsDeferred ? `加载 ${label(item)} 评论` : `${label(item)} ${findings} 条${local ? '建议' : '评论'}`} onClick={event => { event.stopPropagation(); open(item, local ? 'summary' : 'comments') }}><MessageSquare size={16} />{item.detailsDeferred ? '…' : findings}</button></td>
    </>}
    <td className="updated-cell"><time title={new Date(item.updated).toLocaleString()}>{item.updated ? timeAgo(item.updated, time) : '—'}</time></td>
    <td><ItemActions item={item} /></td>
  </tr>
}

const cleanFilter = { text: '', person: '', platform: '', status: '', build: '', asc: false, archived: false, approvals: false }

function selectionKey(item: WorkItem) {
  return JSON.stringify(reviewRequest(item))
}

function ReviewToolbar({ eligible, picked, choose, author, local, approvalCount, selected, toggle }: {
  eligible: WorkItem[]; picked: WorkItem[]; choose: (items: WorkItem[]) => void; author?: WorkItem; local: boolean
  approvalCount: number; selected: boolean; toggle: () => void
}) {
  const { data, post, busy, notify } = useLive()
  const multiple = author && data.items.some(item => item.project !== author.project && reviewAuthorKey(item) === reviewAuthorKey(author))
  async function review() {
    const result = await post<ReviewBatchResult>('review-batch', picked.map(reviewRequest))
    if (!result) return
    choose([])
    const skipped = result.skipped.length ? `，跳过 ${result.skipped.length} 项：${result.skipped[0].reason}` : ''
    notify(`已将 ${result.queued} 项加入评审队列${skipped}`, !!skipped)
  }
  return <ReviewSelection eligible={eligible} picked={picked} repeat={picked.filter(currentReview).length} choose={choose} review={review} busy={busy}
    approval={<BatchApprove picked={picked} clear={() => choose([])} />}
    quickFilter={<ApprovalFilter count={approvalCount} selected={selected} change={toggle} />}>
    {!local && (author && !multiple ? <AuthorReview item={author} /> : <AuthorSummary author={author} />)}
  </ReviewSelection>
}

export function Dashboard() {
  const { data, scope, setScope, show, go, busy, post, time } = useLive()
  const [filters, setFilters] = useState<Record<Scope, typeof cleanFilter>>({ mine: cleanFilter, review: cleanFilter, tasks: cleanFilter })
  const [selection, setSelection] = useState<Set<string>>(new Set())
  const choose = (items: WorkItem[]) => setSelection(new Set(items.map(selectionKey)))
  const input = useRef<HTMLInputElement>(null)
  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key !== '/' || document.querySelector('dialog[open]') || event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return
      event.preventDefault(); input.current?.focus()
    }
    window.addEventListener('keydown', handler)
    return () => window.removeEventListener('keydown', handler)
  }, [])
  const filter = filters[scope]
  const update = (patch: Partial<typeof cleanFilter>) => {
    if (patch.asc === undefined || patch === cleanFilter) choose([])
    setFilters(previous => ({ ...previous, [scope]: { ...previous[scope], ...patch } }))
  }
  const tasks = scope === 'tasks'
  const activeOnly = scope === 'review' && data.settings.onlyAutoReviews
  const scoped = data.items.filter(item => visibleInReviewList(item, data.settings, time))
  const list = scoped.filter(item => tasks ? isWork(item) : item.kind === scope)
  const authors = reviewAuthors(list)
  const selected = authors.get(filter.person)
  const statuses = [...new Set(list.map(item => itemStatus(item)[1]))]
  const visible = list.filter(item => {
    const match = [item.title, label(item), item.source, findProject(data, item)?.slug, item.author, item.authorAccount, item.area, item.head].join(' ').toLowerCase()
    return match.includes(filter.text.trim().toLowerCase()) && (!filter.platform || item.platform === filter.platform) &&
      (!filter.person || (item.platform === 'local' ? 'local' : reviewAuthorKey(item)) === filter.person) && (!filter.status || itemStatus(item)[1] === filter.status) &&
      (!filter.build || !item.detailsDeferred && buildStatus(item.checks) === filter.build) && (!filter.approvals || needsApproval(item)) && (!activeOnly && filter.archived || activeItem(data, item))
  }).sort((left, right) => (left.updated - right.updated) * (filter.asc ? 1 : -1))
  const eligible = scope === 'review' ? visible.filter(item => !manualReviewReason(item, findProject(data, item))) : []
  const picked = eligible.filter(item => selection.has(selectionKey(item)))
  const flightSummary = scope === 'review' ? summarizeFlightEvals(list) : undefined
  const errors = data.projects.filter(project => project.enabled && project.syncError)
  const syncing = !!data.diagnostics.syncing.length
  const pending = [filter.status, filter.build, !activeOnly && filter.archived, filter.approvals].filter(Boolean).length
  return <main className="container dashboard live-dashboard">
    <div className="page-heading"><h1>工作台</h1><div className="page-actions"><Jobs />
      {data.projects.length > 0 && <button title="同步所有已启用项目" className="btn small sync-now" disabled={busy || syncing} onClick={() => post('sync', {}, '已触发同步')}><RefreshCw size={15} className={syncing ? 'spin' : ''} /><span>同步</span></button>}
      {data.projects.length > 0 && <button className="btn primary small" onClick={() => tasks ? show({ kind: 'task' }) : show({ kind: 'project' })}><Plus size={16} />{tasks ? '本地任务' : '添加仓库'}</button>}
    </div></div>
    {!!errors.length && <button className="sync-error" onClick={() => go('repos')}><CircleAlert size={16} /><span>{errors[0].slug}：{errors[0].syncError}</span><strong>检查配置</strong></button>}
    <Hero key={scope} items={(activeOnly ? list : scoped).filter(item => activeItem(data, item))} />
    <section className="panel workspace-list" aria-label="工作列表">
      <div className="list-bar"><div className="tabs" role="group" aria-label="工作分类">
        {scopes.map(({ id, name, icon: Icon }) => <button key={id} className={scope === id ? 'active' : ''} aria-pressed={scope === id} onClick={() => { choose([]); setScope(id) }}>
          <Icon size={17} />{name}<span>{scoped.filter(item => activeItem(data, item) && (id === 'tasks' ? isWork(item) : item.kind === id)).length}</span>
        </button>)}
      </div><div className="list-tools">
        <label className="search-box"><Search size={16} /><input ref={input} type="text" value={filter.text} onChange={event => update({ text: event.target.value })} onKeyDown={event => { if (event.key === 'Escape') update({ text: '' }) }} placeholder={tasks ? '搜索任务…' : '搜索 PR…'} aria-label="搜索工作项" />{filter.text ? <button onClick={() => update({ text: '' })} aria-label="清空搜索"><X size={14} /></button> : <kbd>/</kbd>}</label>
        {tasks && <Select className="source-select" label="任务来源" value={filter.platform} options={[{ value: '', label: '全部来源' }, { value: 'azure', label: 'ADO Task' }, { value: 'github', label: 'GitHub Issue' }, { value: 'local', label: '本地任务' }]} onChange={platform => update({ platform })} />}
        {scope === 'review' && <Select className="source-select" label="按创建人筛选" value={filter.person} onChange={person => update({ person })} options={[
          { value: '', label: '所有创建人' }, ...[...authors].map(([value, item]) => ({ value, label: `${authorLabel(item)} · ${platformName[item.platform]}` })).sort((left, right) => left.label.localeCompare(right.label)),
          ...(list.some(item => item.platform === 'local') ? [{ value: 'local', label: '本地 Git' }] : []),
        ]} />}
        <Popup label="筛选" className="filter-menu" buttonClass={`btn small ${pending || activeOnly ? 'selected' : ''}`} trigger={<><ListFilter size={16} />{activeOnly ? `近 ${reviewWindowDays} 天 · ` : ''}筛选{pending || ''}</>}>
          {close => <><div className="filter-head"><strong>筛选</strong><button className="link" onClick={() => update(cleanFilter)}>重置</button></div>
            {activeOnly && <p className="subtle">只显示近 {reviewWindowDays} 天创建或有代码提交的开放 PR。评论、构建和审批不计入。</p>}
            {!activeOnly && <label className="checkbox-line"><input type="checkbox" checked={filter.archived} onChange={event => update({ archived: event.target.checked })} />包含已关闭或暂停的工作项</label>}
            {scope === 'review' && <label className="checkbox-line"><input type="checkbox" checked={filter.approvals} onChange={event => update({ approvals: event.target.checked })} />仅看待我批准的 PR</label>}
            <label>状态<Select label="状态" value={filter.status} onChange={status => update({ status })} options={['', ...statuses].map(value => ({ value, label: value || '全部状态' }))} /></label>
            {!tasks && <label>构建<Select label="构建" value={filter.build} onChange={build => update({ build })} options={[{ value: '', label: '全部构建' }, { value: 'failed', label: '失败' }, { value: 'running', label: '运行中' }, { value: 'passed', label: '通过' }, { value: 'none', label: '未运行' }]} /></label>}
            <button className="btn primary" onClick={close}>显示 {visible.length} 条结果</button>
          </>}
        </Popup>
      </div></div>
      {scope === 'review' && <ReviewToolbar eligible={eligible} picked={picked} choose={choose} author={selected} local={filter.person === 'local'}
        approvalCount={visible.filter(needsApproval).length} selected={filter.approvals} toggle={() => update({ approvals: !filter.approvals })} />}
      {scope === 'review' && (flightSummary || data.settings.ocrMode === 'flight' || data.settings.ocrMode === 'on') && <div className="flight-bar">
        <strong><Sparkles size={14} />{data.settings.ocrMode === 'flight' ? 'OCR Flight 评估中' : data.settings.ocrMode === 'on' ? 'OCR 引擎已全量开启' : 'OCR Flight 评估汇总'}</strong>
        {flightSummary ? <>
          <span>已评估 {flightSummary.prs} 个 PR（OCR 成功 {flightSummary.ocrSucceeded}{flightSummary.ocrFailed ? ` · 失败 ${flightSummary.ocrFailed}` : ''}）</span>
          <span>平均耗时：原生 {(flightSummary.avgBaselineMs / 1000).toFixed(1)}s vs OCR {(flightSummary.avgOcrMs / 1000).toFixed(1)}s</span>
          <span>发现：原生 {flightSummary.baselineFindings}（行内 {flightSummary.baselineInline}） vs OCR {flightSummary.ocrFindings}（行内 {flightSummary.ocrInline}）</span>
          <span>共识 {flightSummary.shared} · 仅原生 {flightSummary.baselineOnly} · 仅 OCR {flightSummary.ocrOnly}</span>
        </> : <span>当前还没有完成 Flight 对比的 PR，触发评审后将自动生成逐 PR 评估。</span>}
        <button className="link" onClick={() => go('rules')}>引擎设置</button>
      </div>}
      <table className={`work-table ${tasks ? 'tasks' : scope === 'mine' ? 'mine' : 'reviews'}`}>
        <thead><tr><th>{tasks ? '任务' : scope === 'mine' ? 'Pull Request' : 'Pull Request / 本地变更'}</th><th>状态</th><th>{tasks ? '目标仓库' : '构建'}</th>
          <th>{tasks ? '优先级' : scope === 'mine' ? '批准人' : '创建人'}</th><th>{tasks ? 'PR / WT' : scope === 'review' ? '评论 / 建议' : '评论'}</th>
          <th><button onClick={() => update({ asc: !filter.asc })}>更新时间{filter.asc ? <ArrowUp size={13} /> : <ArrowDown size={13} />}</button></th><th aria-label="留言" /></tr></thead>
        <tbody>{visible.map(item => <Row item={item} key={item.id} selectAuthor={person => update({ person })} checked={picked.includes(item)} full={picked.length >= reviewBatchLimit}
          toggle={() => choose(picked.includes(item) ? picked.filter(entry => entry !== item) : [...picked, item])} />)}</tbody>
      </table>
      {!visible.length && <Empty title={list.length ? '没有符合条件的工作项' : syncing ? '正在同步…' : tasks ? '暂无分配给你的任务' : scope === 'mine' ? '暂无你创建的 PR' : '暂无评审记录'}>
        {syncing ? <LoaderCircle className="spin" size={17} /> : list.length ? <button className="link" onClick={() => update(cleanFilter)}>重置筛选</button> : <button className="link" onClick={() => go('repos')}>管理仓库与凭据<ArrowRight size={14} /></button>}
      </Empty>}
    </section>
  </main>
}
