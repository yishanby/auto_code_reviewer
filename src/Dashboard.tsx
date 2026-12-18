import { useEffect, useRef, useState } from 'react'
import {
  ArrowDown, ArrowRight, ArrowUp, Check, ChevronDown, ChevronLeft, ChevronRight, CircleCheck,
  ClipboardList, CodeXml, GitBranch, GitPullRequest, ListFilter, MessageSquare, MessageSquarePlus, MessagesSquare,
  Pause, Search, Sparkles, Timer, UserRound, X,
} from 'lucide-react'
import { useApp, type Scope } from './context'
import { DemoRuleAction } from './DemoReviewRules'
import { ApprovalBadge, ApprovalFilter } from './ApprovalBadge'
import { ReviewSelection } from './ReviewRules'
import { reviewBatchLimit } from '../shared/model'
import { questions, type Question } from './assistant'
import { treeFor, workItems } from './local'
import {
  activityFor, demoReviewRule, durationText, elapsed, identityFor, implementationStage, isTask, itemLabel, mine, needsAttention, needsVote, newReview, originOf, replacePr,
  pending, people, progress, sourceOf, stage, statusOf, timeAgo,
  type PullRequest, type Task, type WorkItem,
} from './domain'
import { AnswerChoices, Avatar, BuildState, Empty, ExternalLink, Popup, ProviderIcon, Select, StatusPill } from './ui'

const scopes = [
  { id: 'mine', label: '我的 PR', icon: GitPullRequest },
  { id: 'reviews', label: '我的评审', icon: CodeXml },
  { id: 'tasks', label: '我的任务', icon: ClipboardList },
] as const

function QuestionBanner({ queue }: { queue: Question[] }) {
  const { openItem } = useApp()
  const [position, setPosition] = useState(0)
  const index = position % queue.length
  const question = queue[index]
  const { item } = question
  return <section className="banner question-banner" aria-label="等待我回答">
    <div className="hero-art" aria-hidden="true" />
    <div className="hero-copy">
      <div className="hero-status">
        <Sparkles size={17} /><strong>Codex 等你确认</strong>
        {queue.length > 1 && <><span className="divider" /><div className="hero-switch">
          <button aria-label="上一个问题" onClick={() => setPosition((index + queue.length - 1) % queue.length)}><ChevronLeft size={15} /></button>
          <span>{index + 1} / {queue.length}</span>
          <button aria-label="下一个问题" onClick={() => setPosition((index + 1) % queue.length)}><ChevronRight size={15} /></button>
        </div></>}
      </div>
      <h2 aria-live="polite"><button onClick={() => openItem(item, 'review')}>{question.title}</button></h2>
      <button className="hero-meta question-source" onClick={() => openItem(item, isTask(item) ? 'task' : 'comments')}>
        <ProviderIcon provider={originOf(item)} size={16} />
        <span>{isTask(item) ? itemLabel(item) : item.repo} #{item.number}</span><b>·</b><span>{item.title}{isTask(item) && item.phase === 'routing' && ` · ${sourceOf(item)}`}</span><ChevronRight size={14} />
      </button>
      <AnswerChoices question={question}>
        <button className="link" onClick={() => openItem(item, 'review')}>自定义回答<ArrowRight size={14} /></button>
      </AnswerChoices>
    </div>
  </section>
}

function RunningJobs() {
  const { state, openItem, now } = useApp()
  const jobs = workItems(state).filter(item => isTask(item) ? item.phase === 'implementing' : item.review?.phase === 'running' || item.validatingUntil || item.editingUntil)
  const label = (item: WorkItem) => isTask(item) ? '实现任务' : item.editingUntil ? '更新 PR' : item.validatingUntil ? '验证评论' : '评审 PR'
  const percent = (item: WorkItem) => {
    const run = isTask(item) ? item.work : item.review
    return run ? `${progress(run, now)}%` : ''
  }
  if (!jobs.length) return <span className="queue-quiet"><CircleCheck size={15} />自动处理已开启</span>
  return <Popup label="查看正在执行的工作" className="running-jobs" buttonClass="run-trigger" trigger={<>
    <span className="radial-loader" /><span>正在{label(jobs[0])} #{jobs[0].number}</span><strong>{percent(jobs[0])}</strong>
    {jobs.length > 1 && <span className="more-jobs">+{jobs.length - 1}</span>}<ChevronDown size={15} />
  </>}>
    {close => <><div className="menu-heading"><strong>Codex 正在执行 · {jobs.length}</strong></div>
      {jobs.map(item => <button key={item.id} onClick={() => { close(); openItem(item, 'review') }}>
        <ProviderIcon provider={originOf(item)} size={17} />
        <span>{item.title}<small>{label(item)} #{item.number} · {item.repo}</small></span><strong>{percent(item)}</strong>
      </button>)}
    </>}
  </Popup>
}

function Banner({ items }: { items: WorkItem[] }) {
  const { now, openItem } = useApp()
  const [position, setPosition] = useState(0)
  const jobs = items.filter(item => isTask(item) ? item.phase === 'implementing' : item.review?.phase === 'running')
  const taskNeedsInput = items.find(item => isTask(item) && item.phase === 'question')
  const paused = items.find(item => isTask(item) ? item.phase === 'paused' : item.review?.phase === 'paused')
  const recent = items.filter(item => isTask(item) ? item.phase === 'verified' : item.review?.phase === 'complete')
    .sort((left, right) => right.updated - left.updated)[0]
  const index = position % (jobs.length || 1)
  const item = jobs[index] ?? taskNeedsInput ?? paused ?? recent
  const task = item && isTask(item)
  const run = item && (task ? item.work : item.review)
  const active = run?.phase === 'running'
  const waiting = task && item.phase === 'question'
  const percent = run ? progress(run, now) : 100
  const heading = active ? `Codex 正在${task ? '实现' : '评审'}` : waiting ? 'Codex 等待确认' : run?.phase === 'paused' ? 'Codex 已暂停' : item ? `Codex 已完成${task ? '实现' : '评审'}` : 'Codex 已就绪'
  const open = () => item && openItem(item, task ? 'task' : 'review')
  return <section className="banner" aria-label="Codex 当前进度">
    <div className="hero-art" aria-hidden="true" />
    <div className="hero-copy">
      <div className="hero-status">
        {active ? <span className="radial-loader" /> : waiting ? <MessagesSquare size={17} /> : run?.phase === 'paused' ? <Pause size={16} /> : <CircleCheck size={17} />}
        <strong>{heading}</strong>
        {run && <><span className="divider" /><span className="timer"><Timer size={14} />{durationText(elapsed(run, now))}</span></>}
        {jobs.length > 1 && <div className="hero-switch">
          <button aria-label="上一个运行项" onClick={() => setPosition((index + jobs.length - 1) % jobs.length)}><ChevronLeft size={14} /></button>
          {index + 1}/{jobs.length}
          <button aria-label="下一个运行项" onClick={() => setPosition((index + 1) % jobs.length)}><ChevronRight size={14} /></button>
        </div>}
      </div>
      {item ? <>
        <h2><button onClick={open}>{item.title}</button></h2>
        <div className="hero-meta">
          {task && <><ProviderIcon provider={originOf(item)} size={16} /><span>{itemLabel(item)} #{item.number}</span><b>·</b></>}
          <ProviderIcon provider={item.provider} size={16} /><span>{item.repo}</span>
          {!task && <><span className="muted">#{item.number}</span><b>·</b><Avatar person={item.author} size={19} /><span>{people[item.author].name}</span>
            {item.files > 0 && <><b className="change-stat">·</b><span className="added change-stat">+{item.added}</span><span className="removed change-stat">−{item.removed}</span></>}</>}
        </div>
        <div className="hero-progress">
          {run && <><div className="progress-track" role="progressbar" aria-label="Codex 进度" aria-valuenow={percent} aria-valuemin={0} aria-valuemax={100}>
            <span style={{ width: `${percent}%` }} />
          </div><strong>{percent}%</strong></>}
          <span className="progress-caption">{waiting ? item.question : run?.phase === 'paused' ? '等待继续' : task ? implementationStage(percent) : `${stage(percent)}${active && item.files ? ` · ${Math.floor(item.files * percent / 100)}/${item.files} 个文件` : ''}`}</span>
          <button className="link detail-link" onClick={open}>{waiting ? '去确认' : '查看详情'}<ArrowRight size={15} /></button>
        </div>
      </> : <>
        <h2>暂时没有需要你确认的问题</h2>
        <span className="muted">新事件将按自动化规则处理。</span>
      </>}
    </div>
  </section>
}

function ChatAction({ item }: { item: WorkItem }) {
  const { openItem } = useApp()
  return <button className="icon-btn chat-action" aria-label={`给 Codex 留言 #${item.number}`} title="给 Codex 留言" onClick={event => { event.stopPropagation(); openItem(item, 'review') }}>
    <MessageSquarePlus size={17} />
  </button>
}

function ItemTitle({ item }: { item: WorkItem }) {
  const { openItem } = useApp()
  const task = isTask(item)
  return <div className="item-heading">
    <ProviderIcon provider={originOf(item)} size={22} />
    <div className="item-main">
      <div className="item-title">
        <button onClick={event => { event.stopPropagation(); openItem(item) }} title={item.title}>{item.title}</button>
        <ExternalLink pr={item} />
      </div>
      <div className="item-meta">
        <span>{task ? itemLabel(item) : item.repo}</span><span>#{item.number}</span>
        {task && <><span className="meta-separator" /><span className="task-origin">{sourceOf(item)}</span></>}
        {!task && item.files > 0 && <><span className="meta-separator" /><span className="added">+{item.added}</span><span className="removed">−{item.removed}</span></>}
      </div>
    </div>
  </div>
}

function PrRow({ pr, selected, toggle }: { pr: PullRequest; selected: boolean; toggle?: () => void }) {
  const { openItem, now } = useApp()
  const approved = pr.approved.map(id => people[id].name).join('、')
  const approvalLabel = approved ? `${approved} 已批准` : '暂无批准人'
  const open = pending(pr).length
  return <tr onClick={() => openItem(pr)}>
    <td>{mine(pr) ? <ItemTitle item={pr} /> : <div className="review-title"><input type="checkbox" aria-label={`选择 PR #${pr.number} ${pr.title}`} checked={selected} disabled={!toggle} onClick={event => event.stopPropagation()} onChange={toggle} /><ItemTitle item={pr} /></div>}</td>
    <td><div className="review-signals">{needsVote(pr) ? <ApprovalBadge number={pr.number} conflict={pr.conflict} activate={() => openItem(pr, 'approvals')} /> : <StatusPill pr={pr} />}
      {!mine(pr) && pr.approved.includes('you') && <span className="approval-tag ok"><Check size={12} />Approved</span>}
    </div></td>
    <td><button className="cell-action" title={`查看 #${pr.number} 的构建与检查`} onClick={event => { event.stopPropagation(); openItem(pr, 'checks') }}>
      <BuildState build={pr.build} />
    </button></td>
    <td className="person-cell">{mine(pr) ? <button className="avatars cell-action" title={approvalLabel} aria-label={`#${pr.number} ${approvalLabel}`} onClick={event => { event.stopPropagation(); openItem(pr, 'approvals') }}>
      {pr.approved.length ? pr.approved.map(person => <span key={person} className="approved-avatar"><Avatar person={person} size={27} /><span><Check size={8} strokeWidth={3.5} /></span></span>) : <span className="dash">—</span>}
    </button> : <div className="author-cell"><span className="author"><Avatar person={pr.author} size={25} />{people[pr.author].name}</span><DemoRuleAction pr={pr} compact /></div>}</td>
    <td className="comments-cell"><button className={`comment-count cell-action ${open && mine(pr) ? 'unread' : ''}`} onClick={event => { event.stopPropagation(); openItem(pr, 'comments') }} aria-label={`#${pr.number} ${pr.threads.length} 条评论，${open} 条未解决`} title={`${open} 条未解决`}>
      <MessageSquare size={16} />{pr.threads.length}
    </button></td>
    <td className="updated-cell"><TimeLabel time={pr.updated} now={now} /></td>
    <td><ChatAction item={pr} /></td>
  </tr>
}

function TimeLabel({ time, now }: { time: number; now: number }) {
  return <time title={new Date(time).toLocaleString('zh-CN')} dateTime={new Date(time).toISOString()}>{timeAgo(time, now)}</time>
}

function TaskRow({ task }: { task: Task }) {
  const { openItem, now, state, show } = useApp()
  const linked = state.prs.find(pr => pr.id === task.prId)
  const tree = treeFor(state, task)
  return <tr onClick={() => openItem(task)}>
    <td><ItemTitle item={task} /></td>
    <td><StatusPill pr={task} /></td>
    <td className="task-repo">{task.phase === 'routing' ? <button className="link" onClick={event => { event.stopPropagation(); openItem(task, 'task') }}>选择仓库<ChevronRight size={14} /></button>
      : <span title={`${task.namespace}/${task.repo}`}><ProviderIcon provider={task.provider} size={16} />{task.repo}</span>}</td>
    <td className="priority-cell"><span className={`priority p${task.priority}`}>P{task.priority}</span></td>
    <td className="task-pr">{linked ? <button className="link" onClick={event => { event.stopPropagation(); openItem(linked) }}><GitPullRequest size={14} />#{linked.number}</button>
      : tree ? <button className="link" title={tree.path} aria-label={`查看任务 #${task.number} 的工作树`} onClick={event => { event.stopPropagation(); show({ kind: 'trees', repo: task, focus: tree.key }) }}><GitBranch size={14} />WT</button>
      : <span className="dash">—</span>}</td>
    <td className="updated-cell"><TimeLabel time={task.updated} now={now} /></td>
    <td><ChatAction item={task} /></td>
  </tr>
}

const cleanFilter = { query: '', status: '', provider: '', origin: '', build: '', author: '', attention: false, approvals: false, asc: false }
type Filter = typeof cleanFilter

function matches(item: WorkItem, filter: Filter) {
  const task = isTask(item)
  const searchable = [item.title, item.repo, `#${item.number}`, item.branch, item.namespace, task ? `${sourceOf(item)} ${itemLabel(item)}` : people[item.author].name].join(' ').toLowerCase()
  return searchable.includes(filter.query.trim().toLowerCase()) &&
    (!filter.author || (!task && item.author === filter.author)) &&
    (!filter.origin || filter.origin === originOf(item)) &&
    (!filter.status || filter.status === statusOf(item).label) &&
    (!filter.provider || (!!item.repo && filter.provider === item.provider)) &&
    (!filter.build || (!task && filter.build === item.build)) &&
    (!filter.approvals || (!task && needsVote(item))) &&
    (!filter.attention || needsAttention(item))
}

function ListTools({ items, filter, update }: { items: WorkItem[]; filter: Filter; update: (patch: Partial<Filter>) => void }) {
  const { scope } = useApp()
  const statuses = [...new Set(items.map(item => statusOf(item).label))]
  const authors = [...new Set(items.flatMap(item => isTask(item) ? [] : item.author))]
  const input = useRef<HTMLInputElement>(null)
  const active = [filter.status, filter.build, filter.provider, filter.attention].filter(Boolean).length
  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (document.querySelector('dialog[open]') || event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return
      if (event.key === '/' || ((event.ctrlKey || event.metaKey) && event.key === 'k')) {
        event.preventDefault()
        input.current?.focus()
      }
    }
    window.addEventListener('keydown', handle)
    return () => window.removeEventListener('keydown', handle)
  }, [])
  return <div className="list-tools">
    <label className="search-box"><Search size={16} />
      <input ref={input} type="text" value={filter.query} aria-label={scope === 'tasks' ? '搜索任务' : '搜索 PR'} placeholder={scope === 'tasks' ? '搜索任务...' : '搜索 PR...'} onChange={event => update({ query: event.target.value })} onKeyDown={event => {
        if (event.key === 'Escape') { update({ query: '' }); input.current?.blur() }
      }} />
      {filter.query ? <button aria-label="清除搜索" onClick={() => update({ query: '' })}><X size={14} /></button> : <kbd>/</kbd>}
    </label>
    {scope === 'tasks' && <Select className="source-select" label="任务来源" value={filter.origin} onChange={origin => update({ origin })}
      options={[{ value: '', label: '全部来源' }, { value: 'Azure DevOps', label: 'ADO Task' }, { value: 'GitHub', label: 'GitHub Issue' }]} />}
    {scope === 'reviews' && <Popup label="按创建人筛选" className="author-picker" buttonClass={`btn small ${filter.author ? 'selected' : ''}`} trigger={<><UserRound size={15} />{filter.author ? people[filter.author as keyof typeof people].name : '创建人'}<ChevronDown size={14} /></>}>
      {close => <>
        <button onClick={() => { update({ author: '' }); close() }}>所有创建人{!filter.author && <Check size={15} />}</button>
        {authors.map(person => <button key={person} onClick={() => { update({ author: person }); close() }}><Avatar person={person} size={21} />{people[person].name}{filter.author === person && <Check size={15} />}</button>)}
      </>}
    </Popup>}
    <Popup label="筛选" className="filter-menu" buttonClass={`btn small ${active ? 'selected' : ''}`} trigger={<><ListFilter size={16} />筛选{active ? <span className="filter-count">{active}</span> : null}</>}>
      {close => <>
        <div className="filter-head"><strong>筛选</strong><button className="link" onClick={() => update({ ...cleanFilter, query: filter.query, asc: filter.asc })}>重置</button></div>
        <label className="checkbox-line"><input type="checkbox" checked={filter.attention} onChange={event => update({ attention: event.target.checked })} />仅看等我回答的</label>
        <label>状态<Select label="筛选状态" options={['', ...statuses].map(value => ({ value, label: value || '全部状态' }))} value={filter.status} onChange={status => update({ status })} /></label>
        <label>{scope === 'tasks' ? '目标仓库平台' : '平台'}<Select label="筛选平台" options={['', 'GitHub', 'Azure DevOps'].map(value => ({ value, label: value || '全部平台' }))} value={filter.provider} onChange={provider => update({ provider })} /></label>
        {scope !== 'tasks' && <label>构建<Select label="筛选构建" options={[{ value: '', label: '全部构建' }, { value: 'passed', label: '通过' }, { value: 'failed', label: '失败' }, { value: 'running', label: '构建中' }, { value: 'none', label: '未运行' }]} value={filter.build} onChange={build => update({ build })} /></label>}
        <button className="btn primary" onClick={close}>查看 {items.filter(item => matches(item, filter)).length} 条结果</button>
      </>}
    </Popup>
  </div>
}

export function Dashboard() {
  const { state, scope, setScope, setState, go, now } = useApp()
  const [selection, setSelection] = useState<string[]>([])
  const keyFor = (pr: PullRequest) => `${pr.id}:${pr.revision ?? 0}`
  const choose = (items: PullRequest[]) => setSelection(items.map(keyFor))
  const [filters, setFilters] = useState<Record<Scope, Filter>>({ mine: cleanFilter, reviews: cleanFilter, tasks: cleanFilter })
  const queue = questions(state).sort((left, right) => Number(isTask(right.item) === (scope === 'tasks')) - Number(isTask(left.item) === (scope === 'tasks')))
  const groups = { mine: state.prs.filter(mine), reviews: state.prs.filter(pr => !mine(pr)), tasks: state.tasks }
  const tasks = scope === 'tasks'
  const filter = filters[scope]
  const update = (patch: Partial<Filter>) => {
    if (patch.asc === undefined || patch === cleanFilter) choose([])
    setFilters(previous => ({ ...previous, [scope]: { ...previous[scope], ...patch } }))
  }
  const visible = groups[scope].filter(item => matches(item, filter)).sort((left, right) => (left.updated - right.updated) * (filter.asc ? 1 : -1))
  const eligible = visible.filter((item): item is PullRequest => !isTask(item) && !mine(item) && !item.draft && item.review?.phase !== 'running' && !!identityFor(state.connections, item))
  const picked = eligible.filter(item => selection.includes(keyFor(item)))
  function review() {
    setState(previous => picked.reduce((next, pr) => {
      const run = newReview('running', now, '手动评审当前版本', demoReviewRule(pr, previous.rules)?.passes)
      return replacePr(next, { ...pr, review: run }, activityFor(pr, run.reason, 'review', now))
    }, previous))
    choose([])
  }
  return <main className="container dashboard">
    <div className="page-heading">
      <h1>工作台</h1>
      <RunningJobs />
    </div>
    {queue.length ? <QuestionBanner key={scope} queue={queue} /> : <Banner items={[...groups.reviews, ...groups.tasks]} />}
    <section className="workspace-list panel" aria-label="工作列表">
      <div className="list-bar">
        <div className="tabs" role="group" aria-label="工作分类">
          {scopes.map(({ id, label, icon: Icon }) => <button key={id} className={scope === id ? 'active' : ''} aria-pressed={scope === id} onClick={() => { choose([]); setScope(id) }}>
            <Icon size={17} strokeWidth={1.9} />{label}<span>{groups[id].length}</span>
          </button>)}
        </div>
        <ListTools key={scope} items={groups[scope]} filter={filter} update={update} />
      </div>
      {scope === 'reviews' && <ReviewSelection eligible={eligible} picked={picked} repeat={picked.filter(pr => pr.review?.phase === 'complete').length} choose={choose} review={review}
        quickFilter={<ApprovalFilter count={visible.filter(item => !isTask(item) && needsVote(item)).length} selected={filter.approvals} change={() => update({ approvals: !filter.approvals })} />}>
        <div className="author-summary"><button className="link" onClick={() => go('rules')}>管理自动评审规则</button></div>
      </ReviewSelection>}
      <table className={`work-table ${scope}`}>
        <thead><tr>
          <th>{tasks ? '任务' : 'Pull Request'}</th><th>状态</th><th>{tasks ? '目标仓库' : '构建'}</th>
          <th>{tasks ? '优先级' : scope === 'mine' ? '批准人' : '创建人'}</th><th>{tasks ? 'PR / WT' : '评论'}</th>
          <th aria-sort={filter.asc ? 'ascending' : 'descending'}><button onClick={() => update({ asc: !filter.asc })}>更新时间{filter.asc ? <ArrowUp size={13} /> : <ArrowDown size={13} />}</button></th>
          <th aria-label="操作" />
        </tr></thead>
        <tbody>{visible.map(item => isTask(item) ? <TaskRow key={item.id} task={item} /> : <PrRow key={item.id} pr={item} selected={picked.includes(item)}
          toggle={!eligible.includes(item) || picked.length >= reviewBatchLimit && !picked.includes(item) ? undefined : () => choose(picked.includes(item) ? picked.filter(entry => entry !== item) : [...picked, item])} />)}</tbody>
      </table>
      {!visible.length && <Empty title="没有符合条件的结果"><button className="link" onClick={() => update(cleanFilter)}>清空筛选与搜索</button></Empty>}
    </section>
  </main>
}
