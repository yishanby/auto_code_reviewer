import { useState } from 'react'
import {
  Check, ChevronDown, ChevronRight, ClipboardList, Copy, FolderGit2, GitBranch, GitPullRequest,
  History, LockKeyhole, Pencil, Search, Sparkles, Trash2,
} from 'lucide-react'
import { useApp } from './context'
import { isTask, itemLabel, repoKey, timeAgo, type Repository, type WorkItem } from './domain'
import {
  currentItem, defaultRoot, pathError, pathValue, protection, releaseTrees, sourcePath,
  taskBySession, threadKey, treeFor, type Worktree,
} from './local'
import { Dialog, Empty, ProviderIcon, Select } from './ui'

function Path({ value }: { value: string }) {
  const [copied, setCopied] = useState(false)
  async function copy() {
    try {
      await navigator.clipboard.writeText(value)
      setCopied(true)
      setTimeout(() => setCopied(false), 1700)
    } catch {
      setCopied(false)
    }
  }
  return <div className="path"><code>{value}</code><button className="icon-btn" title={copied ? '已复制' : '复制路径'} aria-label={`复制路径 ${value}`} onClick={copy}>{copied ? <Check size={14} /> : <Copy size={14} />}</button></div>
}

export function PathDialog({ repo }: { repo?: Repository }) {
  const { state, setState, show, notify } = useApp()
  const [input, setInput] = useState(repo ? sourcePath(state.local, repo) : state.local.root)
  const error = pathError(input, state, repo)
  const title = repo ? `${repo.repo} · 本地源码目录` : '全局 Worktree 根目录'
  const submit = () => {
    if (error) return
    const path = pathValue(input)
    setState(previous => {
      const local = repo ? { ...previous.local, sources: { ...previous.local.sources, [repoKey(repo)]: path } } : { ...previous.local, root: path }
      return { ...previous, local }
    })
    show(null)
    notify('已保存演示路径，已有工作树保持原位')
  }
  return <Dialog title={title} close={() => show(null)}>
    <form onSubmit={event => { event.preventDefault(); submit() }}>
      <div className="form-body">
        <label>{repo ? '已有 Git 仓库的完整路径' : '所有项目共用的根目录'}<input aria-label={repo ? '本地源码目录' : '全局 Worktree 根目录'} autoFocus value={input} onChange={event => setInput(event.target.value)} placeholder={repo ? 'C:\\OpenSource\\web-console' : 'D:\\ReviewFlow\\worktrees'} /></label>
        {error && <p className="error">{error}</p>}
        {!repo && <button type="button" className="link" onClick={() => setInput(defaultRoot)}>恢复建议路径</button>}
        <p className="form-note"><FolderGit2 size={16} />{repo ? '只作为项目的 Git 来源。Codex 在独立工作树里执行，不切换本地分支。' : '新工作树按仓库和 PR / 任务分目录。修改路径不会搬迁旧工作树，清理预览仍会列出它们。'}</p>
        <p>演示仅保存路径，不读取或创建本地文件。</p>
      </div>
      <div className="form-actions"><button type="button" className="btn" onClick={() => show(null)}>取消</button><button type="submit" className="btn primary" disabled={!!error}>保存目录</button></div>
    </form>
  </Dialog>
}

export function RootFolder() {
  const { state, show } = useApp()
  const { local } = state
  const available = local.trees.filter(tree => !protection(state, tree)).length
  return <div className="panel root-folder">
    <div className="folder-mark"><GitBranch size={21} /></div>
    <div className="root-name"><h2>全局 Worktree 根目录</h2>
      <button className="path-edit" onClick={() => show({ kind: 'path' })} title="修改全局 Worktree 根目录"><code>{local.root}</code><Pencil size={13} /></button>
    </div>
    <span>{local.trees.length} 个工作树 · {available} 个可回收</span>
    <button className="btn small" onClick={() => show({ kind: 'trees' })}>预览清理<ChevronRight size={14} /></button>
  </div>
}

export function Worktrees({ repo, focus }: { repo?: Repository; focus?: string }) {
  const { state, show, setState, notify, openItem } = useApp()
  const [project, setProject] = useState(repo ? repoKey(repo) : '')
  const trees = state.local.trees.filter(tree => !project || tree.project === project)
    .sort((left, right) => Number(right.key === focus) - Number(left.key === focus))
  const eligible = trees.filter(tree => !protection(state, tree))
  const locked = trees.filter(tree => protection(state, tree))
  const [picked, setPicked] = useState<string[]>(() => eligible.map(tree => tree.key))
  const selected = eligible.filter(tree => picked.includes(tree.key)).map(tree => tree.key)
  function release() {
    setState(previous => releaseTrees(previous, selected))
    show(null)
    notify(`已模拟回收 ${selected.length} 个工作树，保留全部会话`)
  }
  function line(tree: Worktree) {
    const item = currentItem(state, tree.session)
    const reason = protection(state, tree)
    return <div className={`tree-line ${tree.key === focus ? 'focused' : ''}`} key={tree.key}>
      <div className="tree-choice">{reason ? <LockKeyhole size={15} /> : <input type="checkbox" aria-label={`选择 ${tree.path}`} checked={picked.includes(tree.key)} onChange={event => setPicked(event.target.checked ? [...picked, tree.key] : picked.filter(key => key !== tree.key))} />}</div>
      <div className="tree-data">
        <div className="tree-title">
          {item && <button onClick={() => openItem(item, 'review')}>{item.repo} · {itemLabel(item)} #{item.number}</button>}
          <span className={reason ? '' : 'ok'}>{reason || '可回收'}</span>
        </div>
        <div className="tree-ref"><GitBranch size={13} />{tree.readOnly ? '只读快照' : '可写分支'} · {tree.ref}</div>
        <Path value={tree.path} />
      </div>
    </div>
  }
  return <Dialog title={<><GitBranch size={19} />Worktree 管理</>} close={() => show(null)} drawer className="tree-manager">
    <div className="drawer-body">
      <div className="root-summary"><strong>默认根目录</strong><Path value={state.local.root} /></div>
      <Select label="筛选工作树项目" value={project} onChange={value => {
        setProject(value)
        setPicked(state.local.trees.filter(tree => (!value || tree.project === value) && !protection(state, tree)).map(tree => tree.key))
      }} options={[{ value: '', label: '全部项目' }, ...state.connections.repos.map(item => ({ value: repoKey(item), label: `${item.namespace}/${item.repo}` }))]} />
      {focus && locked.some(tree => tree.key === focus) && <>{locked.filter(tree => tree.key === focus).map(line)}</>}
      {!!eligible.length && <><div className="tree-group"><strong>可回收 · {eligible.length}</strong><button className="link" onClick={() => setPicked(selected.length === eligible.length ? [] : eligible.map(tree => tree.key))}>{selected.length === eligible.length ? '取消全选' : '全选'}</button></div>{eligible.map(line)}</>}
      {locked.some(tree => tree.key !== focus) && <><div className="tree-group"><strong>自动保留 · {locked.filter(tree => tree.key !== focus).length}</strong></div>{locked.filter(tree => tree.key !== focus).map(line)}</>}
      {!trees.length && <Empty title="还没有工作树"><span>开始评审或实现时将自动分配。</span></Empty>}
    </div>
    <div className="tree-footer"><p>只回收已完成且干净的托管工作树。保留源码、分支、会话及所有未提交或未推送的改动。</p>
      <button className="btn primary" disabled={!selected.length} onClick={release}><Trash2 size={15} />模拟清理 {selected.length} 项</button>
    </div>
  </Dialog>
}

export function SessionContext({ item }: { item: WorkItem }) {
  const { state, show, openItem } = useApp()
  const tree = treeFor(state, item)
  const source = taskBySession(state, item)
  const target = source?.prId ? state.prs.find(pr => pr.id === source.prId) : undefined
  return <div className="session-context">
    <details>
      <summary><FolderGit2 size={15} /><strong>{item.repo}</strong><span>{tree ? tree.readOnly ? `只读 · ${tree.ref}` : '独立 WT' : '会话记录'}</span><ChevronDown size={14} /></summary>
      <div className="session-paths"><small>本地源码</small><Path value={tree?.source ?? sourcePath(state.local, item)} />
        {tree && <><small>Worktree · {tree.ref}</small><Path value={tree.path} /></>}
        {source && target && <button className="link" onClick={() => openItem(isTask(item) ? target : source)}><GitPullRequest size={14} />{itemLabel(source)} #{source.number} 与 PR #{target.number} 共用会话</button>}
        {tree && <button className="link" onClick={() => show({ kind: 'trees', repo: item, focus: tree.key })}>查看工作树<ChevronRight size={14} /></button>}
      </div>
    </details>
    <button className="quiet" onClick={() => show({ kind: 'history', from: item })}><History size={15} />会话历史</button>
  </div>
}

export function SessionHistory({ from }: { from?: WorkItem }) {
  const { state, now, show, openItem } = useApp()
  const [query, setQuery] = useState('')
  const [project, setProject] = useState('')
  const sessions = Object.entries(state.chats).flatMap(([key, messages]) => {
    const item = currentItem(state, key)
    if (!item || !messages.length || (project && repoKey(item) !== project)) return []
    const task = taskBySession(state, item)
    const fields = [item.title, item.repo, item.namespace, `#${item.number}`, task?.title, task && `${itemLabel(task)} #${task.number}`, ...messages.map(message => `${message.text} ${message.revision ?? ''}`)]
    if (!fields.join(' ').toLowerCase().includes(query.trim().toLowerCase())) return []
    return [{ item, key, task, latest: messages[messages.length - 1] }]
  }).sort((left, right) => right.latest.time - left.latest.time)
  const projects = [...new Set(sessions.map(session => repoKey(session.item)))]
  const close = () => from ? openItem(from, 'review') : show(null)
  return <Dialog title={<><History size={18} />Codex 会话历史</>} drawer className="session-history" close={close}>
    <div className="history-tools"><label className="search-box"><Search size={16} /><input aria-label="搜索会话" placeholder="搜索 PR、任务或对话内容…" value={query} onChange={event => setQuery(event.target.value)} /></label>
      <Select label="筛选会话项目" value={project} onChange={setProject} options={[{ value: '', label: '全部项目' }, ...state.connections.repos.map(repo => ({ value: repoKey(repo), label: `${repo.namespace}/${repo.repo}` }))]} />
    </div>
    <div className="drawer-body">
      {projects.map(key => {
        const entries = sessions.filter(entry => repoKey(entry.item) === key)
        const project = entries[0].item
        return <section className="history-project" key={key}>
          <h3><ProviderIcon provider={project.provider} size={16} />{project.repo ? `${project.namespace} / ${project.repo}` : '待关联仓库'}<span>{entries.length}</span></h3>
          {entries.map(({ item, key, task, latest }) => <button className={`history-entry ${from && threadKey(from) === key ? 'current' : ''}`} key={key} onClick={() => openItem(item, 'review')}>
            {isTask(item) ? <ClipboardList size={16} /> : <GitPullRequest size={16} />}
            <span><strong>{item.title}</strong><small>{itemLabel(item)} #{item.number}{task && !isTask(item) ? ` · ${itemLabel(task)} #${task.number}` : ''} · {latest.text}</small></span>
            <time>{timeAgo(latest.time, now)}</time>
          </button>)}
        </section>
      })}
      {!sessions.length && <Empty title="没有匹配的会话" />}
    </div>
    <div className="history-footer"><Sparkles size={14} />仅显示 ReviewFlow 管理的本地会话，清理 WT 不会删除历史。</div>
  </Dialog>
}
