import { useState } from 'react'
import { ArrowRight, ArrowUpRight, Check, CircleAlert, FolderGit2, GitBranch, LoaderCircle, MessageSquarePlus, Sparkles } from 'lucide-react'
import { canEdit, isWork, label, noFindings, openFindings, resolvedFindings, reviewBlocker, type Platform, type WorkItem } from '../../shared/model'
import { ProviderIcon, Select } from '../ui'
import { findProject, jobFor, linkedTree, useLive } from './client'

export function SourceIcon({ platform, size = 19 }: { platform: Platform; size?: number }) {
  if (platform === 'local') return <FolderGit2 className="local-git provider-icon" size={size} />
  return <ProviderIcon provider={platform === 'azure' ? 'Azure DevOps' : 'GitHub'} size={size} />
}

export function OriginalLink({ item, full }: { item: WorkItem; full?: boolean }) {
  if (!item.url) return null
  return <a className={`external-link ${full ? 'text-link' : ''}`} aria-label={`打开原始 ${label(item)}`} title="在原平台打开" href={item.url} target="_blank" rel="noreferrer" onClick={event => event.stopPropagation()}>{full && '原平台'}<ArrowUpRight size={15} /></a>
}

export function Initials({ name }: { name: string }) {
  const letters = name.split(/[\s._-]+/).filter(Boolean).map(part => part[0]).join('').toUpperCase()
  const colors = ['indigo', 'sea', 'sky', 'berry', 'sand']
  return <span className={`initials ${colors[(name.codePointAt(0) ?? 0) % colors.length]}`} title={name}>{letters.length > 1 ? letters.slice(0, 2) : name.slice(0, 2).toUpperCase()}</span>
}

export function itemStatus(item: WorkItem) {
  if (item.closed) return ['gray', '已关闭']
  if (item.state === 'waiting') return ['orange', item.project ? '待确认' : '待关联']
  if (item.state === 'failed') return ['red', '执行失败']
  if (item.state === 'running') return ['purple', isWork(item) ? '实现中' : item.kind === 'review' ? '评审中' : '处理中']
  if (item.state === 'queued') return ['blue', '排队中']
  if (item.draft) return ['gray', '草稿']
  if (item.kind === 'review' && !reviewBlocker(item) && (item.state === 'idle' || item.state === 'ignored')) return ['gray', '未评审']
  if (item.state === 'ignored') return ['gray', '已跳过']
  if (item.conflict) return ['red', '有冲突']
  if (item.state === 'linked') return ['green', '已关联 PR']
  if (item.state === 'local') return ['purple', '本地改动']
  if (noFindings(item)) return ['green', 'No findings']
  if (item.kind === 'mine') return item.approvals.length ? ['green', '已批准'] : ['blue', '待评审']
  if (item.state === 'done') {
    if (!item.findings?.length) return ['green', '已完成']
    const open = openFindings(item).length
    const resolved = resolvedFindings(item).length
    if (!open && resolved) return ['green', `已解决 ${resolved} 条`]
    return ['orange', resolved ? `${open} 条待解决` : `${open} 条建议`]
  }
  return ['gray', '待处理']
}

export function Pill({ item }: { item: WorkItem }) {
  const [color, text] = itemStatus(item)
  return <span className={`status-pill ${color}`} title={item.note}><i />{text}</span>
}

export function AccessNote({ item }: { item: WorkItem }) {
  const { data, go } = useLive()
  const project = findProject(data, item)
  if (!project || item.closed || item.kind === 'review' || (project.enabled && canEdit(project.mode) && !item.fork)) return null
  return <div className="access-info"><CircleAlert size={15} /><span>{item.fork ? '跨仓库 PR 不推送修改。' : !project.enabled ? '该仓库已暂停。' : project.mode === 'comment' ? '仅允许发布评论，不会修改仓库代码。' : '当前为只读模式，改动和回复只保留为建议。'}</span>
    {!item.fork && <button className="link" onClick={() => go('repos')}>管理仓库</button>}</div>
}

function AssignProject({ item }: { item: WorkItem }) {
  const { data, post, go, busy } = useLive()
  const [project, setProject] = useState('')
  const [remember, setRemember] = useState(false)
  const [link, setLink] = useState('')
  const options = data.projects.filter(entry => entry.enabled && !entry.sample)
  const prs = data.items.filter(pr => pr.kind === 'mine' && !pr.closed && !pr.fork && pr.project === project)
  const canAssign = !!project && (link || canEdit(options.find(entry => entry.id === project)?.mode))
  if (!options.length) return <div className="answer-choices"><button className="btn small primary" onClick={() => go('repos')}>先连接目标仓库</button></div>
  return <div className="repo-picker live-picker">
    <Select label="选择目标仓库" value={project} onChange={key => { setProject(key); setLink('') }} options={[{ value: '', label: '选择目标仓库…' }, ...options.map(entry => ({ value: entry.id, label: `${entry.slug}${!canEdit(entry.mode) ? '（代码只读）' : ''}` }))]} />
    {prs.length > 0 && <Select label="复用已有 PR" value={link} onChange={setLink} options={[{ value: '', label: '新建工作树' }, ...prs.map(pr => ({ value: pr.id, label: `#${pr.number} ${pr.title}` }))]} />}
    {item.area && <label title={item.area}><input type="checkbox" checked={remember} onChange={event => setRemember(event.target.checked)} />记住该区域</label>}
    <button className="btn small primary" disabled={!canAssign || busy} onClick={() => post('assign', { item: item.id, project, remember, link: link || undefined }, '已关联目标仓库')}>确认关联</button>
    {project && !canAssign && <button className="link" onClick={() => go('repos')}>请关联已有 PR 或启用本地修改</button>}
  </div>
}

export function Choices({ item, inline }: { item: WorkItem; inline?: boolean }) {
  const { tell, busy, open } = useLive()
  if (!item.project) return <AssignProject key={item.id} item={item} />
  return <div className="answer-choices">
    {item.choices?.filter(Boolean).map((answer, index) => <button key={`${answer}-${index}`} disabled={busy} className={`btn small ${index === 0 ? 'primary' : ''}`} onClick={() => tell(item, answer, 'answer')}>{answer}</button>)}
    {!inline && <button className={item.choices?.length ? 'link' : 'btn primary small'} onClick={() => open(item, 'chat')}>{item.choices?.length ? '自定义回答' : '回答 Codex'}<ArrowRight size={14} /></button>}
  </div>
}

export function JobControls({ item }: { item: WorkItem }) {
  const { data, busy, post } = useLive()
  const job = jobFor(data, item)
  if (!job || item.closed) return null
  const running = ['queued', 'running'].includes(job.state)
  const retry = ['cancelled', 'failed'].includes(job.state) && job.head === item.head
  if (!running && !retry) return null
  return <div className={`live-job ${retry ? 'issue' : ''}`}>
    <div>{running ? <LoaderCircle size={16} className="spin" /> : <CircleAlert size={16} />}<span>{job.error || job.stage}</span></div>
    <button className="quiet" disabled={busy} onClick={() => post(running ? 'cancel' : 'retry', { id: job.id })}>{running ? '停止' : '重试'}</button>
  </div>
}

export function Association({ item }: { item: WorkItem }) {
  const { data, open } = useLive()
  const link = data.items.find(entry => entry.id === item.linked)
  const tree = linkedTree(data, item)
  if (link) return <button className="link" title={link.title} onClick={event => { event.stopPropagation(); open(link) }}><Check size={13} />#{link.number}</button>
  if (tree) return <button className="link" title={tree.path} onClick={event => { event.stopPropagation(); open(item, 'changes') }}><GitBranch size={14} />WT</button>
  return <span className="dash">—</span>
}

export function ItemActions({ item }: { item: WorkItem }) {
  const { open } = useLive()
  return <button className="icon-btn chat-action" aria-label={`给 Codex 留言 ${label(item)}`} title="给 Codex 留言" onClick={event => { event.stopPropagation(); open(item, 'chat') }}>
    {item.question ? <Sparkles size={17} /> : <MessageSquarePlus size={17} />}
  </button>
}
