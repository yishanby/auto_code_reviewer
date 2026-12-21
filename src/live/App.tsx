import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Bell, Bot, Check, ChevronDown, CircleAlert, ClipboardPlus, FolderGit2, History, LayoutGrid, Menu, MonitorCheck, RefreshCw, Workflow, X } from 'lucide-react'
import { allowsWorkflow, canReviewComment, needsApproval, type ApprovalPrompt, type Snapshot, type WorkItem } from '../../shared/model'
import { Popup } from '../ui'
import { active, activeItem, errorMessage, LiveContext, request, useLive, type Overlay, type Page, type Scope, type Tab } from './client'
import { Dashboard } from './Dashboard'
import { Details, HistoryPanel } from './Details'
import { Automation, Credentials, ProjectDialog, Repositories, TaskDialog, TreePanel } from './Settings'
import './live.css'

const pages = [
  { id: 'desk', name: '工作台', icon: LayoutGrid },
  { id: 'rules', name: '自动化规则', icon: Workflow },
  { id: 'repos', name: '仓库与凭据', icon: FolderGit2 },
] as const
const pageName = () => pages.find(page => `#${page.id}` === window.location.hash)?.id || 'desk'

function Header({ page }: { page: Page }) {
  const { data, go, show } = useLive()
  const { diagnostics } = data
  const [seen, setSeen] = useState(() => Number(localStorage.getItem('reviewflow.lastMessage') || '0'))
  const last = data.messages.at(-1)?.id ?? 0
  const nav = (close?: () => void) => pages.map(({ id, name, icon: Icon }) => <button key={id} className={page === id ? 'active' : ''} aria-current={page === id ? 'page' : undefined} onClick={() => { close?.(); go(id) }}><Icon size={17} />{name}</button>)
  const ready = !['不可用', '检测中'].includes(diagnostics.codex)
  return <header className="topbar"><div className="container nav-inner">
    <Popup className="mobile-nav" label="导航" buttonClass="icon-btn" trigger={<Menu size={20} />}>{close => nav(close)}</Popup>
    <button className="brand" onClick={() => go('desk')}><img src="/reviewflow.svg" alt="" />ReviewFlow</button>
    <nav aria-label="主导航">{nav()}</nav>
    <div className="top-actions">
      <Popup className="connection-status" buttonClass="local-agent" label="本地 Codex 与服务状态" trigger={<><Bot size={19} className="agent-symbol" /><i className={`online ${ready ? '' : 'not-ready'}`} /><span>本地 Codex</span><ChevronDown size={14} /></>}>
        {close => <>
          <div className="menu-heading"><strong>工作服务</strong><span className="demo-badge">{active(data).length} 项排队或执行中</span></div>
          <div className="menu-info">Codex CLI<span>{diagnostics.codex.replace('codex-cli ', '')}</span></div>
          <div className="menu-info">Claude Code<span>{diagnostics.claude?.replace(' (Claude Code)', '') || '未检测'}</span></div>
          <div className="menu-info">Git<span>{diagnostics.git.replace('git version ', '')}</span></div>
          <p className="break-any">{diagnostics.database}</p><hr />
          <button onClick={() => { close(); show({ kind: 'task' }) }}><ClipboardPlus size={16} />新建本地任务</button>
          <button onClick={() => { close(); show({ kind: 'trees' }) }}><FolderGit2 size={16} />管理工作树</button>
          <button onClick={() => { close(); show({ kind: 'credentials' }) }}><MonitorCheck size={16} />连接说明</button>
          <a className="menu-link" href="?demo=1" target="_blank" rel="noreferrer">打开独立演示版</a>
        </>}
      </Popup>
      <span className="divider" />
      <button className="icon-btn history-trigger" title="Codex 会话历史" aria-label="Codex 会话历史" onClick={() => show({ kind: 'history' })}><History size={20} /></button>
      <button className={`icon-btn bell ${last > seen ? 'unread' : ''}`} title="活动记录" aria-label="活动记录" onClick={() => { setSeen(last); localStorage.setItem('reviewflow.lastMessage', String(last)); show({ kind: 'activity' }) }}><Bell size={20} /></button>
    </div>
  </div></header>
}

function initialTab(item: WorkItem): Tab {
  if (item.question) return 'chat'
  if (item.kind === 'mine') return item.comments.length ? 'comments' : 'checks'
  return 'summary'
}

export default function LiveApp() {
  const [data, setData] = useState<Snapshot>()
  const [offline, setOffline] = useState('')
  const [page, setPage] = useState<Page>(pageName)
  const [time, setTime] = useState(Date.now)
  const [choice, setChoice] = useState<Scope>()
  const [overlay, setOverlay] = useState<Overlay>(null)
  const [notice, setNotice] = useState<{ text: string; error: boolean }>()
  const [busy, setBusy] = useState(false)
  const version = useRef(0)
  const timer = useRef(0)
  const pending = useRef(false)
  const loaded = useRef(false)
  const serial = useRef(0)

  const refresh = useCallback(async () => {
    const current = ++serial.current
    try {
      const result = await request<Snapshot | { version: number }>(`workspace?since=${version.current}`)
      if (current !== serial.current) return
      setOffline('')
      if ('projects' in result) {
        version.current = result.version
        setData(result)
        if (!loaded.current) {
          const params = new URLSearchParams(location.search)
          const id = params.get('item')
          const item = result.items.find(entry => entry.id === id)
          const view = item?.kind ?? params.get('view')
          if (view === 'mine' || view === 'review') setChoice(view)
          if (item) setOverlay({ kind: 'details', id: item.id, tab: initialTab(item) })
          loaded.current = true
        }
      }
    } catch (error) {
      if (current === serial.current) setOffline(errorMessage(error))
    }
  }, [])

  useEffect(() => {
    let openRequest = false
    let next = 0
    const poll = async () => {
      const now = Date.now()
      setTime(now)
      if (openRequest || now < next) return
      openRequest = true
      await refresh()
      openRequest = false
      next = now + (document.hidden ? 9000 : 1000)
    }
    void poll()
    const beat = window.setInterval(poll, 1000)
    const navigate = () => { setPage(pageName()); setOverlay(null) }
    const focus = () => { next = 0; void poll() }
    window.addEventListener('hashchange', navigate)
    window.addEventListener('focus', focus)
    return () => {
      clearInterval(beat); clearTimeout(timer.current)
      window.removeEventListener('hashchange', navigate)
      window.removeEventListener('focus', focus)
    }
  }, [refresh])

  const item = overlay?.kind === 'details' ? data?.items.find(entry => entry.id === overlay.id) : undefined
  useEffect(() => {
    document.title = `${item?.title ?? pages.find(entry => entry.id === page)?.name} · ReviewFlow`
  }, [item, page])

  function notify(text: string, error = false) {
    clearTimeout(timer.current)
    setNotice({ text, error })
    timer.current = window.setTimeout(() => setNotice(undefined), error ? 10000 : 3200)
  }

  function show(next: Overlay) {
    setOverlay(next)
    const address = new URL(location.href)
    if (next?.kind === 'details') address.searchParams.set('item', next.id)
    else address.searchParams.delete('item')
    history.replaceState(null, '', address)
  }

  function go(next: Page) {
    show(null)
    setPage(next)
    if (next !== pageName()) history.pushState(null, '', next === 'desk' ? '/' : `/#${next}`)
    window.scrollTo({ top: 0 })
  }

  async function post<Result = { ok: boolean }>(endpoint: string, input: unknown = {}, success?: string) {
    if (pending.current) return null
    pending.current = true
    setBusy(true)
    try {
      const value = await request<Result>(endpoint, input)
      if (success) notify(success)
      await refresh()
      return value
    } catch (error) {
      notify(errorMessage(error), true)
      await refresh()
      return null
    } finally { setBusy(false); pending.current = false }
  }

  if (!data) return <div className="boot"><img src="/reviewflow.svg" alt="" width={43} /><h2>ReviewFlow</h2>
    {offline ? <><p>无法连接本地服务。请在项目目录运行 <code>npm run dev</code>。</p><button className="btn" onClick={refresh}><RefreshCw size={15} />重连</button><a className="link" href="?demo=1">查看独立演示版</a></> : <p>正在连接本地服务…</p>}
  </div>
  const visible = data.items.filter(entry => activeItem(data, entry))
  const hasReview = data.projects.some(repo => repo.enabled && allowsWorkflow(repo, 'review'))
  const scope = choice ?? (data.settings.onlyAutoReviews && hasReview ? 'review' : visible.some(entry => entry.kind === 'mine') ? 'mine' :
    visible.some(entry => entry.kind === 'review') ? 'review' : visible.length ? 'tasks' : hasReview ? 'review' : 'mine')
  const open = (target: WorkItem, tab = initialTab(target)) => show({ kind: 'details', id: target.id, tab })
  async function previewApproval(target: WorkItem) {
    if (!needsApproval(target) || pending.current) return
    const project = data?.projects.find(entry => entry.id === target.project)
    if (!project?.enabled || !canReviewComment(project)) return open(target, 'approval')
    const preview = { kind: 'details', id: target.id, tab: 'approval', approval: 'checking' } as const
    show(preview)
    const approval = await post<ApprovalPrompt>('approval/prepare', { item: target.id, head: target.head })
    setOverlay(current => current === preview ? { ...preview, approval: approval ?? undefined } : current)
  }
  const tell = async (target: WorkItem, text: string, intent: 'ask' | 'answer' | 'suggest') => !!await post('message', { item: target.id, text, intent, nonce: crypto.randomUUID() }, '已加入本地 Codex 队列')
  return <LiveContext.Provider value={{ data, time, scope, setScope: setChoice, show, go, open, previewApproval, busy, post, tell, notify }}>
    <div className="live-app">
      <Header page={page} />
      {offline && <div className="offline-note" role="status">本地服务已断开，显示上次刷新时的数据。正在尝试重连…</div>}
      {page === 'desk' && <Dashboard />}
      {page === 'rules' && <Automation />}
      {page === 'repos' && <Repositories />}
      <footer className="container footer"><span>本地服务</span>同步间隔 {data.settings.interval} 秒 · {data.projects.filter(project => project.enabled).length} 个项目已启用</footer>
      {overlay?.kind === 'details' && item && <Details key={item.id} item={item} tab={overlay.tab} approval={overlay.approval} />}
      {overlay?.kind === 'project' && <ProjectDialog project={overlay.project} />}
      {overlay?.kind === 'credentials' && <Credentials />}
      {overlay?.kind === 'task' && <TaskDialog />}
      {overlay?.kind === 'trees' && <TreePanel />}
      {(overlay?.kind === 'activity' || overlay?.kind === 'history') && <HistoryPanel activity={overlay.kind === 'activity'} />}
      {notice && createPortal(<div className={`toast live-toast ${notice.error ? 'warn' : ''}`} role="status">{notice.error ? <CircleAlert size={16} /> : <Check size={16} />}<span>{notice.text}</span><button aria-label="关闭提示" onClick={() => setNotice(undefined)}><X size={15} /></button></div>, [...document.querySelectorAll('dialog[open]')].at(-1) ?? document.body)}
    </div>
  </LiveContext.Provider>
}
