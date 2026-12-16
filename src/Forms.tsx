import { useState, type FormEvent, type ReactNode } from 'react'
import { ArrowRight, Bell, CircleAlert, LockKeyhole, Zap } from 'lucide-react'
import { useApp } from './context'
import { eventLabels, simulate, type EventKind } from './demo'
import {
  accessLabel, activityFor, creators, defaultIdentity, identityFor, makePr, mine, newReview, nextPrNumber, originOf, parsePrLink, people, providers, replacePr, repoKey, sourceStatus, timeAgo,
  type Access, type Person, type Provider, type Repository,
} from './domain'
import { IdentitySelect } from './Settings'
import { Dialog, Empty, ProviderIcon, Select } from './ui'

function FormDialog({ title, submit, children, action, disabled }: {
  title: string; submit: () => void; children: ReactNode; action: string; disabled?: boolean
}) {
  const { show } = useApp()
  const close = () => show(null)
  function handle(event: FormEvent) {
    event.preventDefault()
    if (!disabled) submit()
  }
  return <Dialog title={title} close={close}>
    <form onSubmit={handle}>
      <div className="form-body">{children}</div>
      <div className="form-actions"><button type="button" className="btn" onClick={close}>取消</button><button className="btn primary" type="submit" disabled={disabled}>{action}</button></div>
    </form>
  </Dialog>
}

function PlatformSelect({ provider, onChange }: { provider: Provider; onChange: (value: Provider) => void }) {
  return <div className="platform-select">
    {providers.map(source => <button key={source} type="button" aria-pressed={source === provider} onClick={() => onChange(source)}><ProviderIcon provider={source} size={17} />{source}</button>)}
  </div>
}

export function AddIdentity({ provider: initial }: { provider?: Provider }) {
  const { state, setState, show, notify } = useApp()
  const [provider, setProvider] = useState<Provider>(initial ?? 'GitHub')
  const [label, setLabel] = useState('')
  const [access, setAccess] = useState<Access>('read')
  const duplicate = state.connections.identities.some(identity => identity.provider === provider && identity.label === label.trim())
  function submit() {
    const identity = { id: crypto.randomUUID(), provider, label: label.trim(), access }
    setState(previous => ({ ...previous, connections: { ...previous.connections, identities: [...previous.connections.identities, identity] } }))
    show(null)
    notify('已添加演示身份，可在对应平台或仓库选择')
  }
  return <FormDialog title="添加演示凭据" action="添加" submit={submit} disabled={!label.trim() || duplicate}>
    <PlatformSelect provider={provider} onChange={setProvider} />
    <label>身份别名<input autoFocus placeholder="例如：工作账号" value={label} maxLength={24} onChange={event => setLabel(event.target.value)} /></label>
    {duplicate && <p className="error">此平台已有相同别名。</p>}
    <label>模拟权限<Select label="模拟权限" value={access} options={Object.entries(accessLabel).map(([value, text]) => ({ value, label: text }))} onChange={value => setAccess(value as Access)} /></label>
    <p className="form-note"><LockKeyhole size={15} />只填写便于识别的别名，不要输入密码、令牌或密钥。</p>
  </FormDialog>
}

export function AddRepository() {
  const { state: { connections }, setState, notify, show } = useApp()
  const [provider, setProvider] = useState<Provider>('GitHub')
  const [path, setPath] = useState('')
  const [account, setAccount] = useState('')
  const github = provider === 'GitHub'
  const parts = path.trim().split('/').map(segment => segment.trim())
  const valid = parts.length === (github ? 2 : 3) && parts.every(segment => /^[\p{L}\p{N}_. -]+$/u.test(segment) && !/^\.+$/.test(segment))
  const repo = { provider, namespace: parts.slice(0, -1).join('/'), repo: parts.at(-1)! }
  const key = repoKey(repo)
  const duplicate = connections.repos.some(item => repoKey(item) === key)
  function submit() {
    setState(previous => ({ ...previous, connections: {
      ...previous.connections, repos: [repo, ...previous.connections.repos], overrides: { ...previous.connections.overrides, [key]: account },
    } }))
    show(null)
    notify('已添加示例仓库')
  }
  return <FormDialog title="添加仓库" action="添加仓库" submit={submit} disabled={!valid || duplicate}>
    <PlatformSelect provider={provider} onChange={value => { setProvider(value); setPath(''); setAccount('') }} />
    <label>{github ? '组织或用户 / 仓库' : '组织 / 项目 / 仓库'}<input autoFocus value={path} maxLength={150} placeholder={github ? 'orbit-labs/web-console' : 'orbit/Platform/auth-service'} onChange={event => setPath(event.target.value)} /></label>
    {duplicate && <p className="error">该仓库已配置，可在仓库列表更改凭据。</p>}
    {path && !valid && <p className="error">请填写完整的仓库路径，不要粘贴网址。</p>}
    <label>访问凭据<IdentitySelect provider={provider} label="仓库访问凭据" value={account} onChange={setAccount} inherit /></label>
    <p>仓库的独立凭据优先于平台默认凭据。</p>
  </FormDialog>
}

export function ManualReview() {
  const { state, setState, openItem, setScope, go } = useApp()
  const [link, setLink] = useState('')
  const parsed = parsePrLink(link)
  const repo = parsed && repoKey(parsed)
  const identity = parsed && identityFor(state.connections, parsed)
  const existing = parsed && state.prs.find(item => repoKey(item) === repo && parsed.number === item.number)
  function submit() {
    if (!parsed || !identity) return
    const registered = state.connections.repos.some(item => repoKey(item) === repo)
    const { provider, namespace, repo: name } = parsed
    if (!registered) setState(previous => ({ ...previous, connections: { ...previous.connections, repos: [{ provider, namespace, repo: name }, ...previous.connections.repos] } }))
    const time = Date.now()
    const pr = existing ? { ...existing, url: parsed.url } : makePr(parsed, parsed.number, `导入的 PR · ${parsed.repo} #${parsed.number}`, 'guest', time, {
      url: parsed.url, build: 'none', added: 0, removed: 0, files: 0, review: newReview('running', time, '已导入链接，正在模拟评审流程'),
    })
    go('desk')
    setScope(mine(pr) ? 'mine' : 'reviews')
    setState(previous => existing ? replacePr(previous, pr) : replacePr(previous, pr, activityFor(pr, '导入 PR · Codex 自动评审', 'review', time)))
    openItem(pr)
  }
  return <FormDialog title="导入 PR" submit={submit} action={existing ? '查看 PR' : '导入工作台'} disabled={!identity}>
    <label>PR 链接<input autoFocus type="url" placeholder="粘贴 GitHub 或 Azure DevOps 的 PR 链接" value={link} onChange={event => setLink(event.target.value)} /></label>
    {link && !parsed && <p className="error">请输入有效的 GitHub 或 Azure DevOps PR 链接。</p>}
    {parsed && <div className="manual-repo"><ProviderIcon provider={parsed.provider} size={18} /><strong>{parsed.repo} #{parsed.number}</strong><span>{identity ? `${identity.label} · ${accessLabel[identity.access]}` : '未配置访问凭据'}</span></div>}
    {parsed && !identity && <button type="button" className="link" onClick={() => go('repos')}>管理仓库凭据<ArrowRight size={14} /></button>}
    <p className="form-note"><CircleAlert size={15} />仅模拟本地 Codex 评审流程。链接用于跳转，不会下载代码或对外发布。</p>
  </FormDialog>
}

export function ActivityLog() {
  const { state, show, openItem, now } = useApp()
  return <Dialog title={<><Bell size={19} />活动记录</>} drawer className="activity-drawer" actions={<button className="btn small" onClick={() => show({ kind: 'simulate' })}><Zap size={14} />模拟事件</button>} close={() => show(null)}>
    <div className="drawer-body activity-list">
      {state.activity.map((event, index) => {
        const item = [...state.prs, ...state.tasks].find(entry => entry.id === event.target)
        if (!item) return null
        return <button key={`${event.time}-${index}`} onClick={() => openItem(item, event.tab)}>
          <ProviderIcon provider={originOf(item)} size={18} />
          <span><strong>{event.text}</strong><small>{item.repo} #{item.number} · {item.title}</small></span>
          <time title={new Date(event.time).toLocaleString('zh-CN')}>{timeAgo(event.time, now)}</time>
        </button>
      })}
      {!state.activity.length && <Empty title="暂无活动" />}
    </div>
  </Dialog>
}

export function SimulateEvent() {
  const { state, setState, openItem, show, setScope, pullTasks, go } = useApp()
  const [kind, setKind] = useState<EventKind | 'task' | 'issue'>('create')
  const [author, setAuthor] = useState<Person>('alex')
  const [target, setTarget] = useState('')
  const creating = kind === 'create'
  const task = kind === 'task' || kind === 'issue'
  const origin = kind === 'issue' ? 'GitHub' : 'Azure DevOps'
  const prs = state.prs.filter(pr => kind === 'comment' ? mine(pr) && !pr.draft : true)
  const repository = state.connections.repos.find(item => repoKey(item) === target) ?? state.connections.repos[0]
  const pr = prs.find(item => item.id === target) ?? prs[0]
  const source: Repository = creating ? repository : pr
  const enabled = task ? state.rules.sources[origin] && (kind === 'task' ? !!defaultIdentity(state.connections, origin) : sourceStatus(state, origin) !== '未连接')
    : state.rules.sources[source.provider] && !!identityFor(state.connections, source)
  const canPull = !task || (kind === 'issue' ? state.rules.pullIssues : state.rules.pullTasks)
  function submit() {
    if (task) {
      go('desk')
      setScope('tasks')
      pullTasks(origin)
      return
    }
    const time = Date.now()
    const number = nextPrNumber(state, repository)
    const item = creating ? makePr(repository, number, 'feat: 支持按环境切换配置', author, time, { build: 'running', buildFinish: time + 8500 }) : pr
    const updated = simulate(state, item, kind, time)
    setState(() => updated)
    go('desk')
    setScope(mine(item) ? 'mine' : 'reviews')
    if (kind === 'metadata') show({ kind: 'activity' })
    else openItem(item, kind === 'failed' ? 'checks' : mine(item) ? 'comments' : 'review')
  }
  return <FormDialog title="模拟事件" action="触发事件" disabled={!enabled || !canPull} submit={submit}>
    <label>事件类型<Select label="事件类型" value={kind} onChange={value => { setKind(value as typeof kind); setTarget('') }} options={[...Object.entries(eventLabels).map(([value, label]) => ({ value, label })), { value: 'task', label: 'ADO 分配新 Task' }, { value: 'issue', label: 'GitHub 分配新 Issue' }]} /></label>
    {creating ? <>
      <label>仓库<Select label="事件仓库" value={repoKey(repository)} options={state.connections.repos.map(item => ({ value: repoKey(item), label: `${item.namespace}/${item.repo}` }))} onChange={setTarget} /></label>
      <label>创建人<Select label="创建人" value={author} options={creators.map(person => ({ value: person, label: people[person].name }))} onChange={person => setAuthor(person as Person)} /></label>
    </> : !task && <label>选择 PR<Select label="选择 PR" value={pr.id} options={prs.map(item => ({ value: item.id, label: `#${item.number} ${item.title}` }))} onChange={setTarget} /></label>}
    <p className="form-note"><Zap size={15} />{!enabled ? '该来源已暂停或未关联凭据，请先在仓库设置中连接。' : !canPull ? '请先开启自动拉取分配给我的任务。' : '按当前规则处理这次事件，不会连接真实平台。'}</p>
  </FormDialog>
}
