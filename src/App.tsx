import { useEffect, useReducer, useRef, useState, type SetStateAction } from 'react'
import { trackWork } from './local'
import { sendToCodex } from './assistant'
import { Bell, Bot, Check, ChevronDown, FolderGit2, History, LayoutGrid, Menu, RotateCcw, Workflow, Zap } from 'lucide-react'
import { AppContext, useApp, type Overlay, type Page, type Scope } from './context'
import { Dashboard } from './Dashboard'
import { demoWorkspace, pullNextTask, restoreWorkspace } from './demo'
import {
  advance, isTask, itemLabel, mine, pending, people, sourceStatus,
  type DetailTab, type Provider, type WorkItem, type Workspace,
} from './domain'
import { Avatar, Dialog, Popup, ProviderIcon } from './ui'
import { Automation, Repositories } from './Settings'
import { ActivityLog, AddIdentity, AddRepository, ManualReview, SimulateEvent } from './Forms'
import { Details } from './Details'
import { PathDialog, SessionHistory, Worktrees } from './Workspace'

const storageKey = 'reviewflow.demo.v2'
const pages = [
  { id: 'desk', name: '工作台', icon: LayoutGrid },
  { id: 'rules', name: '自动化规则', icon: Workflow },
  { id: 'repos', name: '仓库与凭据', icon: FolderGit2 },
] as const

function loadWorkspace(): Workspace {
  try {
    const saved = localStorage.getItem(storageKey)
    if (saved) {
      const state = restoreWorkspace(JSON.parse(saved) as Workspace, Date.now())
      return trackWork(state, advance(state, Date.now()))
    }
  } catch {
    return demoWorkspace(Date.now())
  }
  return demoWorkspace(Date.now())
}

function currentPage() {
  return pages.find(page => page.id === window.location.hash.slice(1))?.id ?? 'desk'
}

function defaultTab(item: WorkItem): DetailTab {
  if (isTask(item)) return 'task'
  if (!mine(item)) return 'review'
  if (item.conflict || (item.build === 'failed' && !pending(item).length)) return 'checks'
  return 'comments'
}

function Header({ page }: { page: Page }) {
  const { state, go, show, setState } = useApp()
  const unread = state.activity.some(event => event.time > state.lastRead)
  const running = state.prs.filter(pr => pr.validatingUntil || pr.editingUntil || pr.review?.phase === 'running').length + state.tasks.filter(task => task.phase === 'implementing').length
  const navigation = (close?: () => void) => pages.map(({ id, name, icon: Icon }) => <button key={id} className={id === page ? 'active' : ''} aria-current={id === page ? 'page' : undefined} onClick={() => { close?.(); go(id) }}>
    <Icon size={17} />{name}
  </button>)
  return <header className="topbar">
    <div className="nav-inner container">
      <Popup className="mobile-nav" buttonClass="icon-btn" label="导航" trigger={<Menu size={20} />}>{close => navigation(close)}</Popup>
      <button className="brand" onClick={() => go('desk')}><img src="/reviewflow.svg" alt="" />ReviewFlow</button>
      <nav aria-label="主导航">{navigation()}</nav>
      <div className="top-actions">
        <Popup className="connection-status" buttonClass="local-agent" label="本地 Codex 运行状态" trigger={<><Bot size={19} className="agent-symbol" /><i className="online" /><span>本地 Codex</span><span className="demo-badge">演示</span><ChevronDown size={14} /></>}>
          {close => <>
            <div className="menu-heading"><strong>本地 Codex</strong><span className="demo-badge">演示模式</span></div>
            <p>当前有 {running} 项工作正在运行。所有操作仅在浏览器内模拟。</p>
            <hr />
            {(['GitHub', 'Azure DevOps'] as const).map(provider => <div className="menu-info" key={provider}><ProviderIcon provider={provider} size={16} />{provider}<span>{sourceStatus(state, provider)}</span></div>)}
            <hr />
            <button onClick={() => { close(); show({ kind: 'manual' }) }}><FolderGit2 size={16} />通过链接导入 PR</button>
            <button onClick={() => { close(); show({ kind: 'simulate' }) }}><Zap size={16} />模拟事件</button>
            <button onClick={() => { close(); go('rules') }}><Workflow size={16} />管理自动化规则</button>
          </>}
        </Popup>
        <span className="divider" />
        <button className="icon-btn history-trigger" aria-label="Codex 会话历史" title="Codex 会话历史" onClick={() => show({ kind: 'history' })}><History size={19} strokeWidth={1.8} /></button>
        <button className={`icon-btn bell ${unread ? 'unread' : ''}`} aria-label={unread ? '活动记录，有未读通知' : '活动记录'} title="活动记录" onClick={() => {
          show({ kind: 'activity' })
          setState(previous => ({ ...previous, lastRead: Date.now() }))
        }}><Bell size={20} strokeWidth={1.8} /></button>
        <Popup className="profile-menu" label="个人菜单" buttonClass="profile" trigger={<Avatar person="you" size={34} />}>
          {close => <>
            <div className="menu-heading"><strong>{people.you.name}</strong><span className="demo-badge">演示模式</span></div>
            <p>数据只保存在当前浏览器中，不连接真实仓库或执行外部操作。</p><hr />
            <button onClick={() => { close(); go('repos') }}><FolderGit2 size={16} />仓库与凭据</button>
            <button onClick={() => { close(); show({ kind: 'reset' }) }}><RotateCcw size={16} />重置演示数据</button>
          </>}
        </Popup>
      </div>
    </div>
  </header>
}

export default function App() {
  const [state, setState] = useReducer((previous: Workspace, action: SetStateAction<Workspace>) => {
    return typeof action === 'function' ? trackWork(previous, action(previous)) : action
  }, undefined, loadWorkspace)
  const [now, setNow] = useState(Date.now)
  const [page, setPage] = useState<Page>(currentPage)
  const deepLink = new URLSearchParams(window.location.search).get('item')
  const initial = [...state.prs, ...state.tasks].find(item => item.id === deepLink)
  const [scope, setScope] = useState<Scope>(initial && isTask(initial) ? 'tasks' : initial && !mine(initial) || new URLSearchParams(location.search).get('view') === 'reviews' ? 'reviews' : 'mine')
  const [overlay, setOverlay] = useState<Overlay>(() => initial ? { kind: 'details', id: initial.id, tab: defaultTab(initial) } : null)
  const [toast, setToast] = useState('')
  const hideToast = useRef(0)
  const [storageFailed, setStorageFailed] = useState(false)
  const selected = overlay?.kind === 'details' ? [...state.prs, ...state.tasks].find(item => item.id === overlay.id) : undefined

  useEffect(() => {
    const timer = window.setInterval(() => {
      const time = Date.now()
      setNow(time)
      setState(previous => advance(previous, time))
    }, 1000)
    const navigate = () => { setPage(currentPage()); setOverlay(null) }
    const sync = (event: StorageEvent) => {
      if (event.key === storageKey && event.newValue) setState(loadWorkspace())
    }
    window.addEventListener('hashchange', navigate)
    window.addEventListener('storage', sync)
    return () => {
      window.clearInterval(timer)
      window.clearTimeout(hideToast.current)
      window.removeEventListener('hashchange', navigate)
      window.removeEventListener('storage', sync)
    }
  }, [])

  useEffect(() => {
    try {
      localStorage.setItem(storageKey, JSON.stringify(state))
    } catch {
      setStorageFailed(true)
    }
  }, [state])

  useEffect(() => {
    document.title = `${selected ? selected.title : pages.find(entry => entry.id === page)?.name} · ReviewFlow`
  }, [page, selected])

  function show(next: Overlay) {
    if (deepLink && next?.kind !== 'details') history.replaceState(null, '', window.location.pathname + '?demo=1' + window.location.hash)
    setOverlay(next)
  }

  function go(next: Page) {
    show(null)
    setPage(next)
    if (next !== currentPage()) history.pushState(null, '', window.location.pathname + '?demo=1' + (next === 'desk' ? '' : `#${next}`))
    window.scrollTo({ top: 0 })
  }

  function openItem(item: WorkItem, tab = defaultTab(item)) {
    show({ kind: 'details', id: item.id, tab })
  }

  function notify(message: string) {
    window.clearTimeout(hideToast.current)
    setToast(message)
    hideToast.current = window.setTimeout(() => setToast(''), 2900)
  }


  function pullTasks(origin: Provider) {
    const updated = pullNextTask(state, Date.now(), origin)
    if (state === updated) return notify('已是最新，没有新分配的任务')
    setState(() => updated)
    const task = updated.tasks[0]
    notify(`已拉取 ${itemLabel(task)} #${task.number} · ${task.phase === 'implementing' ? 'Codex 开始实现' : task.phase === 'question' ? '待确认' : task.phase === 'routing' ? '等待关联仓库' : '待实现'}`)
  }

  function tellCodex(item: WorkItem, text: string, answering = false) {
    const time = Date.now()
    setState(previous => sendToCodex(previous, item, text, time, answering))
    if (answering && !overlay) notify('已回复 Codex，后续流程将自动执行')
  }

  const close = () => show(null)
  return <AppContext.Provider value={{ state, now, setState, scope, setScope, go, show, openItem, pullTasks, tellCodex, notify }}>
    <Header page={page} />
    {page === 'desk' && <Dashboard />}
    {page === 'rules' && <Automation />}
    {page === 'repos' && <Repositories />}
    <footer className="container footer"><span>演示模式</span>{storageFailed ? '浏览器存储不可用，刷新后将丢失改动' : '仅使用本地示例数据，不会修改真实仓库'}</footer>
    {overlay?.kind === 'details' && selected && <Details key={selected.id} item={selected} tab={overlay.tab} />}
    {overlay?.kind === 'manual' && <ManualReview />}
    {overlay?.kind === 'activity' && <ActivityLog />}
    {overlay?.kind === 'simulate' && <SimulateEvent />}
    {overlay?.kind === 'add-repo' && <AddRepository />}
    {overlay?.kind === 'identity' && <AddIdentity provider={overlay.provider} />}
    {overlay?.kind === 'history' && <SessionHistory from={overlay.from} />}
    {overlay?.kind === 'path' && <PathDialog repo={overlay.repo} />}
    {overlay?.kind === 'trees' && <Worktrees repo={overlay.repo} focus={overlay.focus} />}
    {overlay?.kind === 'reset' && <Dialog title="重置演示数据？" close={close}>
      <div className="form-body"><p>将恢复初始 PR、任务和规则，并清除本地对话与示例凭据配置。此操作无法撤销。</p></div>
      <div className="form-actions"><button className="btn" onClick={close}>取消</button><button className="btn primary" onClick={() => {
        setState(demoWorkspace(Date.now())); setScope('mine'); go('desk'); notify('已恢复初始演示数据')
      }}>重置</button></div>
    </Dialog>}
    {toast && !overlay && <div className="toast" role="status"><Check size={16} />{toast}</div>}
  </AppContext.Provider>
}
