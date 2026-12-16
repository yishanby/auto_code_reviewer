import { Check, ChevronRight, ClipboardList, CodeXml, GitPullRequest, KeyRound, LockKeyhole, Pencil, Plus, Zap } from 'lucide-react'
import { useApp } from './context'
import { accessLabel, creators, defaultIdentity, identityFor, people, providers, repoKey, sourceStatus, withConnections, type Connections, type Provider, type Rules } from './domain'
import { Avatar, ProviderIcon, Select, Toggle } from './ui'
import { RootFolder } from './Workspace'
import { sourcePath } from './local'
import { changeRoute } from './routing'

function Rule({ label, description, value, onChange, disabled }: {
  label: string; description: string; value: boolean; onChange: (value: boolean) => void; disabled?: boolean
}) {
  return <div className={`rule ${disabled ? 'disabled' : ''}`}>
    <div><strong>{label}</strong><p>{description}</p></div>
    <Toggle label={label} checked={value} disabled={disabled} onChange={onChange} />
  </div>
}

export function Automation() {
  const { state, setState, show, go } = useApp()
  const { rules } = state
  function update(patch: Partial<Rules>) {
    setState(previous => ({ ...previous, rules: { ...previous.rules, ...patch } }))
  }
  return <main className="container settings-page automation">
    <div className="page-heading"><h1>自动化规则</h1><button className="btn primary" onClick={() => show({ kind: 'simulate' })}><Zap size={16} />模拟事件</button></div>
    <p className="settings-note">规则自动保存，从下一次事件开始生效。<button className="link" onClick={() => go('repos')}>管理监听来源与凭据</button></p>
    <section className="panel setting-block">
      <h2><CodeXml size={19} />我的评审</h2>
      <Rule label="自动评审新建或更新的 PR" description="仅评审有新代码的 PR，跳过草稿、描述更新和自己创建的 PR。" value={rules.autoReview} onChange={autoReview => update({ autoReview })} />
      {rules.autoReview && <div className="creator-choices">
        <strong>按创建人筛选</strong>
        <div>
          <button className={!rules.authors.length ? 'chosen' : ''} aria-pressed={!rules.authors.length} onClick={() => update({ authors: [] })}>所有创建人{!rules.authors.length && <Check size={14} />}</button>
          {creators.map(person => {
            const selected = rules.authors.includes(person)
            return <button key={person} className={selected ? 'chosen' : ''} aria-pressed={selected} onClick={() => update({ authors: selected ? rules.authors.filter(id => id !== person) : [...rules.authors, person] })}>
              <Avatar person={person} size={20} />{people[person].name}{selected && <Check size={14} />}
            </button>
          })}
        </div>
      </div>}
    </section>
    <section className="panel setting-block">
      <h2><GitPullRequest size={18} />我的 PR</h2>
      <Rule label="自动验证新评论" description="结合代码判断建议是否合理，无法确定的内容留给我确认。" value={rules.autoValidate} onChange={autoValidate => update({ autoValidate })} />
      <Rule label="合理建议自动修复" description="生成改动并重新检查构建。只读或仅可评论的身份只生成建议。" value={rules.autoFix} disabled={!rules.autoValidate} onChange={autoFix => update({ autoFix })} />
      <Rule label="不采纳时自动回复" description="在原评论下说明理由。只读身份仅生成回复草稿。" value={rules.autoReply} disabled={!rules.autoValidate} onChange={autoReply => update({ autoReply })} />
    </section>
    <section className="panel setting-block">
      <h2><ClipboardList size={18} />我的任务</h2>
      <Rule label="自动拉取分配给我的 ADO Task" description="使用 Azure DevOps 默认身份读取工作项，按目标仓库选择代码访问凭据。" value={rules.pullTasks} onChange={pullTasks => update({ pullTasks })} />
      <Rule label="自动拉取分配给我的 GitHub Issue" description="使用各 GitHub 仓库的身份读取 Issue，已关联的 PR 会沿用同一个会话。" value={rules.pullIssues} onChange={pullIssues => update({ pullIssues })} />
      <Rule label="自动实现并关联 PR" description="开始时绑定已有 PR 或独立 WT。需求不明确时提问，测试通过后自动创建或更新 PR。" value={rules.implement} onChange={implement => update({ implement })} />
      <details className="route-settings">
        <summary><ChevronRight size={15} />目标仓库匹配规则</summary>
        <p>优先沿用已关联的 PR 或分支。GitHub Issue 默认使用所在仓库，ADO Task 根据 Area Path 匹配。无法确定时先询问你。</p>
        {Object.entries(rules.routes ?? {}).map(([area, key]) => <label key={area}><span>{area}</span>
          <Select label={`${area} 的目标仓库`} value={key} options={[{ value: '', label: '询问我' }, ...state.connections.repos.map(repo => ({ value: repoKey(repo), label: `${repo.namespace}/${repo.repo}` }))]}
            onChange={value => { const time = Date.now(); setState(previous => changeRoute(previous, area, value, time)) }} />
        </label>)}
        <p>只影响新任务和未关联的任务，不会切换进行中任务的仓库。</p>
      </details>
    </section>
  </main>
}

export function IdentitySelect({ provider, value, label, onChange, inherit }: {
  provider: Provider; value: string; label: string; onChange: (identity: string) => void; inherit?: boolean
}) {
  const { state: { connections } } = useApp()
  const accounts = connections.identities.filter(item => item.provider === provider)
  const fallback = accounts.find(account => account.id === connections.defaults[provider])
  const options = [
    ...(inherit ? [{ value: '', label: `默认 · ${fallback?.label ?? '未连接'}` }] : []),
    ...accounts.map(account => ({ value: account.id, label: account.label })),
    { value: 'none', label: '不连接' },
  ]
  return <Select value={value} label={label} options={options} onChange={onChange} />
}

export function Repositories() {
  const { state, show, setState, notify } = useApp()
  const { connections, rules } = state
  function update(next: Connections) {
    setState(previous => withConnections(previous, next, Date.now()))
    notify('已保存凭据配置')
  }
  return <main className="container settings-page">
    <div className="page-heading"><h1>仓库与凭据</h1><div className="page-actions">
      <button className="btn" onClick={() => show({ kind: 'identity' })}><KeyRound size={16} />添加凭据</button>
      <button className="btn primary" onClick={() => show({ kind: 'add-repo' })}><Plus size={17} />添加仓库</button>
    </div></div>
    <p className="settings-note">每个平台使用独立的默认身份，也可为单个仓库指定凭据。演示仅保存别名和权限，不读取密钥。</p>
    <div className="sources">{providers.map(provider => {
      const enabled = rules.sources[provider]
      const identity = defaultIdentity(connections, provider)
      return <section className="panel source-panel" key={provider}>
        <div className="source-head"><ProviderIcon provider={provider} size={22} /><h2>{provider}</h2><span>{sourceStatus(state, provider)}</span>
          <Toggle label={`监听 ${provider} 事件`} checked={enabled} onChange={value => setState(previous => ({ ...previous, rules: { ...previous.rules, sources: { ...previous.rules.sources, [provider]: value } } }))} />
        </div>
        <div className="source-identity"><span>默认凭据</span>
          <IdentitySelect provider={provider} label={`${provider} 默认凭据`} value={connections.defaults[provider]} onChange={value => update({ ...connections, defaults: { ...connections.defaults, [provider]: value } })} />
          <span className="access-label">{identity ? accessLabel[identity.access] : '无权限'}</span>
        </div>
      </section>
    })}</div>
    <RootFolder />
    <section className="panel repo-list">
      <h2>已配置仓库 <span>{connections.repos.length}</span></h2>
      <div className="repo-line repo-head"><span>仓库</span><span>本地源码目录</span><span>访问凭据</span><span>权限</span><span>事件</span></div>
      {connections.repos.map(repository => {
        const key = repoKey(repository)
        const identity = identityFor(connections, repository)
        const listening = rules.sources[repository.provider] && identity
        return <div className="repo-line" key={key}>
          <div className="repo-info"><ProviderIcon provider={repository.provider} /><div><strong>{repository.repo}</strong><span>{repository.namespace}</span></div></div>
          <button className="path-edit repo-code" aria-label={`编辑 ${repository.repo} 本地源码目录`} title={sourcePath(state.local, repository)} onClick={() => show({ kind: 'path', repo: repository })}><code>{sourcePath(state.local, repository)}</code><Pencil size={13} /></button>
          <IdentitySelect inherit provider={repository.provider} label={`${repository.namespace}/${repository.repo} 的凭据`} value={connections.overrides[key] ?? ''} onChange={value => update({ ...connections, overrides: { ...connections.overrides, [key]: value } })} />
          <span className="access-label"><LockKeyhole size={13} />{identity ? accessLabel[identity.access] : '无权限'}</span>
          <span className={`repo-status ${listening ? 'ok' : ''}`}><i />{!identity ? '未连接' : listening ? '监听中' : '已暂停'}</span>
        </div>
      })}
    </section>
  </main>
}
