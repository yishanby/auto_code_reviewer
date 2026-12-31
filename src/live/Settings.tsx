import { useEffect, useState, type FormEvent } from 'react'
import {
  ChevronRight, CircleAlert, ClipboardList, FolderGit2, GitBranch, GitPullRequest, KeyRound,
  LoaderCircle, LockKeyhole, Pencil, Plus, RefreshCw, Save, Settings2, Trash2,
} from 'lucide-react'
import { allowsWorkflow, canComment, canEdit, canReviewComment, checkNames, label, modeName, platformName, type Checkout, type GitHubAccounts, type Mode, type OcrEffort, type OcrMode, type Platform, type Project, type ProjectInput, type Settings, type Verification, type WorkItem } from '../../shared/model'
import { timeAgo } from '../domain'
import { repositorySlug } from '../../shared/repository'
import { Dialog, Empty, Select, Toggle } from '../ui'
import { useLive, request, errorMessage } from './client'
import { SourceIcon } from './Common'
import { FilePath } from './Details'
import { AuthorSettings } from './ReviewAuthors'

function accountLabel(reference: string) {
  const [provider, login] = reference.split(':')
  return `@${login} · ${provider === 'gh' ? 'GitHub CLI' : 'Git Credential Manager'}`
}

function Identity({ platform, value, onChange, inherit = false, accounts }: {
  platform: Platform; value: string; onChange: (value: string) => void; inherit?: boolean; accounts?: GitHubAccounts
}) {
  const { data } = useLive()
  const gh = platform === 'github'
  const defaultName = gh ? data.settings.githubIdentity : data.settings.azureIdentity
  const compatible = data.diagnostics.identities.filter(name => name.endsWith(gh ? '_TOKEN' : '_PAT'))
  const names = [...new Set([...(gh ? ['gh', 'REVIEWFLOW_GITHUB_TOKEN'] : ['az', 'REVIEWFLOW_ADO_PAT', 'AZURE_DEVOPS_EXT_PAT']), ...compatible, value].filter(Boolean))]
  const display = (name: string) => {
    if (name === 'gh') return 'GitHub CLI（跟随当前账号）'
    if (name === 'az') return 'Azure CLI（az）'
    if (gh && name.includes(':')) return accountLabel(name)
    return `${name}${data.diagnostics.identities.includes(name) ? '' : ' · 未设置'}`
  }
  const options = names.map(name => ({ value: name, label: display(name) }))
  if (inherit) {
    for (const account of accounts?.accounts ?? []) {
      if (!names.includes(account.reference)) options.push({ value: account.reference, label: accountLabel(account.reference) })
    }
    options.unshift({ value: '', label: `继承平台默认 · ${display(defaultName)}` })
  }
  return <Select label={`${platformName[platform]} 访问身份`} value={value} onChange={onChange} options={options} />
}

export function Credentials() {
  const { data, show } = useLive()
  return <Dialog title={<><KeyRound size={18} />连接说明</>} close={() => show(null)}>
    <div className="form-body connection-help">
      <h3>GitHub</h3><p>默认通过本机 GitHub CLI 访问。先在终端运行 <code>gh auth login</code>，或使用只授权目标仓库的令牌环境变量。</p>
      <h3>Azure DevOps</h3><p>先在终端运行 <code>az login</code>，或配置 <code>REVIEWFLOW_ADO_PAT</code>。需要代码、工作项和构建读取权限，自动发布另需对应的写入权限。</p>
      <h3>多账号</h3><p>添加或编辑 GitHub 仓库时，可选择本机 GitHub CLI 或 Git Credential Manager 中的指定账号。账号固定到该仓库，不切换全局登录。也可在服务启动前设置 <code>REVIEWFLOW_TEAM_TOKEN</code> 或 <code>REVIEWFLOW_TEAM_PAT</code>，按仓库选择变量名。</p>
      <h3>事件监听</h3><p>默认每 {data.settings.interval} 秒拉取一次。可选的 Webhook 只触发重新同步，不直接执行事件中的内容。</p>
      <div className="hook-line">GitHub · /hooks/github <span>{data.diagnostics.githubHook ? '已启用' : '未启用'}</span></div>
      <div className="hook-line">ADO · /hooks/azure <span>{data.diagnostics.azureHook ? '已启用' : '未启用'}</span></div>
    </div>
    <div className="form-actions"><button className="btn primary" onClick={() => show(null)}>知道了</button></div>
  </Dialog>
}

const blank: ProjectInput = { platform: 'github', slug: '', path: '', mode: 'review', test: 'none', head: 'HEAD', base: 'HEAD~1', enabled: true, identity: '', user: '' }

function newProject(platform: Platform): ProjectInput {
  return platform === 'local' ? { ...blank, platform } :
    { ...blank, platform, reviewEnabled: true, manageEnabled: false, reviewMode: 'review' }
}

function projectValues(project?: Project): ProjectInput {
  if (!project) return newProject('github')
  const { platform, slug, path, mode, test, head, base, enabled, identity, user } = project
  const fields = { platform, slug, path, mode, test, head, base, enabled, identity, user }
  return platform === 'local' ? fields : {
    ...fields, reviewEnabled: allowsWorkflow(project, 'review'), manageEnabled: allowsWorkflow(project, 'mine'),
    reviewMode: project.reviewMode ?? (canComment(mode) ? 'comment' : 'review'),
  }
}

export function ProjectDialog({ project }: { project?: Project }) {
  const { show, post, busy, go, setScope, data } = useLive()
  const [form, setForm] = useState(() => projectValues(project))
  const [confirm, setConfirm] = useState('')
  const [attempted, setAttempted] = useState(false)
  const [accounts, setAccounts] = useState<GitHubAccounts>()
  const [refresh, setRefresh] = useState(0)
  useEffect(() => {
    if (form.platform !== 'github') return
    let current = true
    setAccounts(undefined)
    request<GitHubAccounts>('github-accounts').then(result => {
      if (current) setAccounts(result)
    }).catch(error => {
      if (current) setAccounts({ accounts: [], warnings: [errorMessage(error)] })
    })
    return () => { current = false }
  }, [form.platform, refresh])
  const update = (patch: Partial<ProjectInput>) => setForm(previous => ({ ...previous, ...patch }))
  const local = form.platform === 'local'
  const working = form.head === 'WORKTREE'
  const slug = local ? form.slug.trim() || form.path.trim().replace(/[\\/]+$/, '').split(/[\\/]/).at(-1) || '' : repositorySlug(form.platform, form.slug)
  const noWorkflow = !local && !form.reviewEnabled && !form.manageEnabled
  const needsTrust = form.mode !== 'review' || form.test !== 'none' || canReviewComment(form)
  const invalid = !local && !slug && (!!form.slug.trim() || attempted)
  const missingTest = form.mode === 'publish' && form.test === 'none'
  const unconfirmed = needsTrust && confirm.trim() !== slug
  const issue = !slug ? local ? '请填写本地 Git 仓库的绝对路径。' : form.platform === 'github' ? '请输入 owner/repo 或 github.com 的 HTTPS 链接。' : '请输入组织/项目/仓库，或 dev.azure.com、组织.visualstudio.com 的 HTTPS 仓库链接。'
    : noWorkflow ? '请至少选择一种 PR 用途。'
    : missingTest ? '自动发布必须先选择验证方式。' : unconfirmed ? '请在授权框内输入上方显示的完整仓库标识。' : ''
  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (issue) {
      setAttempted(true)
      const field = !slug ? local ? '[name="path"]' : '[name="slug"]' : noWorkflow ? '[name="reviewEnabled"]' : missingTest ? 'select[aria-label="验证方式"]' : '[name="confirm"]'
      const input = event.currentTarget.querySelector<HTMLElement>(field)
      input?.focus({ preventScroll: true })
      input?.scrollIntoView({ block: 'center' })
      return
    }
    const result = await post<Project>('projects', { ...form, path: form.path.trim(), slug, id: project?.id, confirm }, project ? '项目设置已保存' : '已添加仓库，正在同步')
    if (!result) return
    show(null)
    if (!project) { setScope(local || form.reviewEnabled ? 'review' : 'mine'); go('desk') }
  }
  const selected = form.identity || (form.platform === 'azure' ? data.settings.azureIdentity : data.settings.githubIdentity)
  return <Dialog title={project ? '编辑仓库' : '添加仓库'} close={() => show(null)} className="project-dialog">
    <form onSubmit={submit}>
      <div className="form-body">
        {!project ? <div className="platform-select">{(['github', 'azure', 'local'] as const).map(platform => <button key={platform} type="button" aria-pressed={form.platform === platform} onClick={() => { if (platform !== form.platform) { setForm(newProject(platform)); setConfirm(''); setAttempted(false) } }}><SourceIcon platform={platform} size={16} />{platformName[platform]}</button>)}</div>
          : <div className="project-id"><SourceIcon platform={project.platform} />{project.slug}{!project.enabled && <small>已暂停</small>}</div>}
        {!local && !project && <label>仓库地址或标识<input autoFocus name="slug" value={form.slug} aria-invalid={invalid} aria-describedby={invalid ? 'project-error' : undefined} placeholder={form.platform === 'github' ? 'owner/repository 或 GitHub 链接' : '组织/项目/仓库 或 Azure DevOps 链接'} onChange={event => { update({ slug: event.target.value }); setConfirm('') }} onBlur={() => { if (slug) update({ slug }) }} /></label>}
        {invalid && <p id="project-error" className="error" role="alert">{issue}</p>}
        {!local && <fieldset className="pr-workflows">
          <legend>仓库用途（可多选，之后可修改）</legend>
          <label className="check-field"><input type="checkbox" name="reviewEnabled" checked={!!form.reviewEnabled}
            onChange={event => { update({ reviewEnabled: event.target.checked }); setConfirm('') }} />评审他人的 PR（Auto Review）</label>
          <p>显示在「我的评审」。仅按已开启的作者规则自动评审。</p>
          {form.reviewEnabled && <label>评审权限<Select label="评审权限" value={form.reviewMode ?? 'review'}
            options={[{ value: 'review', label: '只读 · 建议仅保存在本地' }, { value: 'comment', label: '发布评审评论 · 允许手动批准' }]}
            onChange={value => { update({ reviewMode: value === 'comment' ? 'comment' : 'review' }); setConfirm('') }} /></label>}
          <label className="check-field"><input type="checkbox" name="manageEnabled" checked={!!form.manageEnabled}
            onChange={event => { update({ manageEnabled: event.target.checked }); setConfirm('') }} />管理我的 PR（Manage My PR）</label>
          <p>显示在「我的 PR」。按规则验证来评、处理构建和修复。关闭后保留历史。</p>
          {noWorkflow && <p className="error" role="alert">请至少选择一种用途。若要全部停用，请暂停仓库。</p>}
        </fieldset>}
        {!local && <><label>{form.platform === 'github' ? 'GitHub 账号与凭据' : '访问凭据'}<Identity platform={form.platform} value={form.identity} inherit accounts={form.platform === 'github' ? accounts : undefined} onChange={identity => { update({ identity }); setConfirm('') }} /></label>
          {form.platform === 'github' && <>
            <p>选择 @账号可固定此仓库的访问身份，不影响其他仓库。{' '}
              <button className="link" type="button" disabled={!accounts || busy} onClick={() => setRefresh(n => n + 1)}>{accounts ? '刷新账号' : '正在读取账号…'}</button>
            </p>
            {accounts?.warnings.map(warning => <p className="error" key={warning}>{warning}</p>)}
            {accounts && !accounts.accounts.length && <p>未找到已登录账号，请在终端登录 GitHub CLI 或 Git Credential Manager 后刷新。</p>}
            {accounts && selected.includes(':') && !accounts.accounts.some(account => account.reference === selected) &&
              <p className="error">未检测到已绑定的账号。请重新登录后刷新，不会改用默认账号。</p>}
          </>}
          {!selected.includes(':') && !['gh','az'].includes(selected) && !data.diagnostics.identities.includes(selected) && <p className="error break-any">服务未检测到 {selected}，配置环境变量并重启后才能同步。</p>}
        </>}
        <label>{local ? 'Git 仓库绝对路径' : '本地源码目录（可选）'}<input autoFocus={local} name="path" aria-invalid={local && attempted && !slug} readOnly={!!project && local} value={form.path} placeholder={local ? 'C:\\OpenSource\\my-project' : '留空时自动准备托管 Git 副本'} onChange={event => update({ path: event.target.value })} /></label>
        {local && attempted && !slug && <p className="error" role="alert">{issue}</p>}
        {local ? <>
          <div className="field-pair"><label>对比分支 / 基准<input disabled={working} value={working ? 'HEAD' : form.base} onChange={event => update({ base: event.target.value })} /></label><label>评审对象<input disabled={working} value={working ? '已跟踪的工作区变更' : form.head} onChange={event => update({ head: event.target.value })} /></label></div>
          <label className="check-field"><input type="checkbox" checked={working} onChange={event => update({ head: event.target.checked ? 'WORKTREE' : 'HEAD' })} />监听当前仓库已跟踪文件的未提交改动</label>
        </> : <label>PR 归属标识（可选，不改变登录身份）<input value={form.user} onChange={event => update({ user: event.target.value })} placeholder={form.platform === 'github' ? '留空使用所选 GitHub 账号' : '默认使用当前账号，可指定用户 ID 或账号名'} /></label>}
        <div className="field-pair">
          <label>{local ? '自动化权限' : form.manageEnabled ? '我的 PR 与任务权限' : '任务权限'}<Select label="自动化权限" value={form.mode} options={Object.entries(modeName).filter(([key]) => !local || ['review', 'edit'].includes(key)).map(([value, label]) => ({ value, label }))} onChange={input => { const mode = input as Mode; update({ mode, test: canEdit(mode) ? form.test : 'none' }); setConfirm('') }} /></label>
          <label>验证方式<Select label="验证方式" disabled={!canEdit(form.mode)} value={form.test} options={Object.entries(checkNames).map(([value, label]) => ({ value, label }))} onChange={test => update({ test: test as Verification })} /></label>
        </div>
        {needsTrust ? <div className="authorize">
          {canReviewComment(form) && <p>可发布评审建议。Approve 仍需手动确认。</p>}
          {form.manageEnabled && canComment(form.mode) && <p>可按规则回复自己 PR 的来评。</p>}
          {canEdit(form.mode) && <p><strong>{modeName[form.mode]}</strong>：允许 Codex 在独立工作树中编辑文件{form.test !== 'none' ? '，并在本机运行此仓库选定的测试命令' : ''}。仅对可信仓库启用。</p>}
          {form.mode === 'publish' && <p className="error">允许提交并推送{form.manageEnabled ? '修复和' : ''}任务改动、创建 PR。不自动批准或合并。{form.test === 'none' && '必须选择项目测试。'}</p>}
          <label>输入「{slug || '仓库标识'}」确认授权<input name="confirm" value={confirm} disabled={!slug} aria-invalid={attempted && !!slug && unconfirmed} placeholder={slug || '请先填写仓库'} autoComplete="off" onChange={event => setConfirm(event.target.value)} /></label>
          {attempted && slug && issue && !noWorkflow && <span className="error" role="alert">{issue}</span>}
        </div> : <p className="form-note"><LockKeyhole size={15} />评审会通过本机 CLI 将相关代码交给所选模型，默认使用 Codex。只读模式不推送或发布评论。</p>}
      </div>
      <div className="form-actions"><button className="btn" type="button" onClick={() => show(null)}>取消</button><button className="btn primary" disabled={busy}>{busy ? '正在保存…' : project ? '保存设置' : '添加并同步'}</button></div>
    </form>
  </Dialog>
}

export function TaskDialog() {
  const { show, post, busy, open, data, go, setScope } = useLive()
  const projects = data.projects.filter(project => project.enabled && project.platform === 'local' && project.mode === 'edit')
  const [project, setProject] = useState(projects[0]?.id || '')
  const [title, setTitle] = useState('')
  const [description, setDescription] = useState('')
  async function submit(event: FormEvent) {
    event.preventDefault()
    const task = await post<WorkItem>('tasks', { project, title, description })
    if (task) { go('desk'); setScope('tasks'); open(task, 'chat') }
  }
  return <Dialog title="本地开发任务" close={() => show(null)}>
    {!projects.length ? <div className="form-body"><p>先添加一个本地 Git 仓库，并在仓库设置中授权「本地修改」。远端任务会从对应平台自动同步。</p><button className="btn primary" onClick={() => go('repos')}>管理仓库</button></div> : <form onSubmit={submit}>
      <div className="form-body"><label>目标仓库<Select label="目标仓库" value={project} onChange={setProject} options={projects.map(item => ({ value: item.id, label: item.slug }))} /></label>
        <label>任务标题<input value={title} onChange={event => setTitle(event.target.value)} maxLength={160} autoFocus /></label>
        <label>需求与验收条件<textarea rows={5} value={description} onChange={event => setDescription(event.target.value)} maxLength={12000} placeholder="要修改什么？完成后应该满足哪些条件？" /></label>
        <p className="form-note"><GitBranch size={15} />基于仓库所选提交新建独立 WT，不包含原目录未提交的改动，也不发布到远端。</p>
      </div>
      <div className="form-actions"><button type="button" className="btn" onClick={() => show(null)}>取消</button><button className="btn primary" disabled={!title.trim() || !description.trim() || !project || busy}>交给 Codex</button></div>
    </form>}
  </Dialog>
}

export function Repositories() {
  const { data, show, post, busy, time } = useLive()
  const [root, setRoot] = useState(data.settings.root)
  const [github, setGithub] = useState(data.settings.githubIdentity)
  const [azure, setAzure] = useState(data.settings.azureIdentity)
  const changed = root !== data.settings.root || github !== data.settings.githubIdentity || azure !== data.settings.azureIdentity
  return <main className="container settings-page live-projects">
    <div className="page-heading"><h1>仓库与凭据</h1><div className="page-actions"><button className="btn" onClick={() => show({ kind: 'credentials' })}><KeyRound size={15} />连接说明</button><button className="btn primary" onClick={() => show({ kind: 'project' })}><Plus size={16} />添加仓库</button></div></div>
    <p className="settings-note">按平台设置默认身份，单个仓库可覆盖。只保存凭据引用，不在页面输入或存储令牌。</p>
    <div className="sources">{(['github', 'azure'] as const).map(platform => <section key={platform} className="panel source-panel">
      <div className="source-head"><SourceIcon platform={platform} size={22} /><h2>{platformName[platform]}</h2><span>{data.projects.filter(project => project.platform === platform && project.enabled).length} 个已启用</span></div>
      <div className="source-identity"><span>默认凭据</span><Identity platform={platform} value={platform === 'github' ? github : azure} onChange={platform === 'github' ? setGithub : setAzure} /></div>
    </section>)}</div>
    <div className="panel root-folder"><div className="folder-mark"><GitBranch size={21} /></div><label className="root-name"><strong>全局 Worktree 根目录</strong>
      <input value={root} onChange={event => setRoot(event.target.value)} aria-label="全局 Worktree 根目录" /></label>
      <span>{data.trees.length} 个已登记的 WT</span><button className="btn small" onClick={() => show({ kind: 'trees' })}>预览清理<ChevronRight size={14} /></button>
    </div>
    {changed && <div className="settings-save"><span>只影响后续操作，不迁移已有工作树。</span><button className="btn primary" disabled={busy || !root} onClick={() => post('settings', { ...data.settings, root, githubIdentity: github, azureIdentity: azure }, '全局设置已保存')}>保存全局设置</button></div>}
    <section className="panel connected-list"><h2>项目 <span>{data.projects.length}</span><button className="quiet" onClick={() => post('sync', {}, '已开始同步')} disabled={busy || !!data.diagnostics.syncing.length}><RefreshCw size={14} />同步</button></h2>
      {data.projects.map(project => <div className="connected-row" key={project.id}>
        <SourceIcon platform={project.platform} size={22} />
        <div><strong>{project.slug}{project.sample && <small>本地样例</small>}</strong><div className="code-path" title={project.path}>{project.path || '按需准备托管 Git 副本'}</div>
          <div className="subtle">{project.platform === 'local' ? `${project.head} 对比 ${project.base}` : project.platform === 'github'
            ? `${project.identity.includes(':') ? accountLabel(project.identity) : project.identity || '继承平台身份'}${project.viewer ? ` · 已同步 @${project.viewer}` : ''}`
            : `${project.identity || '继承平台身份'}${project.account ? ` · ${project.account}` : ''}`}</div>
          {project.platform !== 'local' && <div className="workflow-tags">
            {allowsWorkflow(project, 'review') && <span>评审他人 · {canReviewComment(project) ? '可评论' : '只读'}</span>}
            {allowsWorkflow(project, 'mine') && <span>管理我的 PR · {modeName[project.mode]}</span>}
          </div>}
        </div>
        <span className="access-label"><LockKeyhole size={13} />{project.platform === 'local' ? modeName[project.mode] : `任务 · ${canEdit(project.mode) ? modeName[project.mode] : '只读'}`}</span>
        <span className={`repo-status ${project.enabled && !project.syncError ? 'ok' : ''}`}><i />{!project.enabled ? '已暂停' : data.diagnostics.syncing.includes(project.id) ? '同步中' : project.syncError ? '同步异常' : project.lastSync ? `${timeAgo(project.lastSync, time)}同步` : '待同步'}</span>
        <div className="project-controls"><Toggle label={`启用 ${project.slug}`} disabled={busy} checked={project.enabled} onChange={enabled => post('projects/enable', { id: project.id, enabled }, enabled ? '已启用项目并开始同步' : '已暂停项目，保留工作树与历史')} />
          <button className="icon-btn" title={`编辑 ${project.slug}`} aria-label={`编辑 ${project.slug}`} onClick={() => show({ kind: 'project', project })}><Pencil size={16} /></button>
        </div>
        {project.syncError && <div className="project-error"><CircleAlert size={14} />{project.syncError}</div>}
      </div>)}
      {!data.projects.length && <Empty title="还没有连接仓库" />}
    </section>
  </main>
}

export function Automation() {
  const { data, post, busy, go, notify } = useLive()
  const [settings, set] = useState(data.settings)
  const [area, setArea] = useState('')
  const update = (patch: Partial<Settings>) => set(previous => ({ ...previous, ...patch }))
  function rule(key: 'autoReviewLocal' | 'autoValidate' | 'autoFix' | 'autoReply' | 'pullIssues' | 'pullTasks' | 'autoImplement', name: string, description: string) {
    return <div className="rule"><div><strong>{name}</strong><p>{description}</p></div><Toggle label={name} checked={settings[key]} onChange={value => update({ [key]: value })} /></div>
  }
  async function save() {
    const draft = { ...settings, reviewRules: data.settings.reviewRules }
    if (draft.interval < 30 || draft.interval > 86400) { notify('同步间隔为 30 至 86400 秒。', true); return }
    if (await post('settings', draft, '已保存规则并开始同步')) set(draft)
  }
  const areas = [...new Set([...Object.keys(settings.routes), ...data.items.flatMap(item => item.area ? [item.area] : [])])]
  return <main className="container settings-page automation">
    <div className="page-heading"><h1>自动化规则</h1><button className="btn primary" disabled={busy} onClick={save}><Save size={15} />保存规则</button></div>
    <p className="settings-note">按仓库授予的权限自动执行。<button className="link" onClick={() => go('repos')}>管理仓库与凭据</button></p>
    <section className="panel setting-block"><h2><Settings2 size={18} />事件同步</h2>
      <div className="rule"><div><strong>定期同步与 Webhook</strong><p>当前每 {data.settings.interval} 秒同步一次。GitHub Webhook {data.diagnostics.githubHook ? '已启用' : '未启用'}，ADO Webhook {data.diagnostics.azureHook ? '已启用' : '未启用'}。</p></div>
        <label className="seconds"><input type="number" min={30} max={86400} value={settings.interval || ''} onChange={event => update({ interval: Number(event.target.value) })} />秒</label></div>
    </section>
    <section className="panel setting-block">
      <AuthorSettings />
      <div className="rule">
        <div>
          <strong>评审引擎 · Open Code Review (OCR CLI)</strong>
          <p>
            {settings.ocrMode === 'flight'
              ? 'Flight 对比评估：每个 PR 同时并行运行原生双/三通道（Control，正常发布）和 OCR 通道（Treatment，仅本地记录对比，绝不重复发帖）。'
              : settings.ocrMode === 'on'
                ? '全量开启：所有双/三通道均通过 OCR CLI 引擎执行，按原权限与英文规范发布。'
                : '关闭：沿用原有原生 Codex / Claude Code 通道。'}
            {' '}本机 CLI：{data.diagnostics.ocr || '检测中'}。
          </p>
          {(settings.ocrMode === 'flight' || settings.ocrMode === 'on') && data.diagnostics.ocr === '不可用' && (
            <p className="error" role="alert">未检测到 ocr CLI，请先安装 @alibaba-group/open-code-review 或设置 REVIEWFLOW_OCR_BIN。</p>
          )}
        </div>
        <div className="ocr-controls">
          <Select label="OCR 评审引擎模式" value={settings.ocrMode ?? 'off'} onChange={value => update({ ocrMode: value as OcrMode })} options={[
            { value: 'off', label: '关闭 (OFF)' },
            { value: 'flight', label: 'Flight 对比评估' },
            { value: 'on', label: '全量开启 (ON)' },
          ]} />
          {(settings.ocrMode === 'flight' || settings.ocrMode === 'on') && (
            <Select label="OCR 评审深度" value={settings.ocrEffort ?? 'medium'} onChange={value => update({ ocrEffort: value as OcrEffort })} options={[
              { value: 'low', label: '深度：Low（快）' },
              { value: 'medium', label: '深度：Medium（默认）' },
              { value: 'high', label: '深度：High（深）' },
            ]} />
          )}
        </div>
      </div>
      <div className="rule"><div><strong>仅显示自动评审范围</strong><p>默认进入「我的评审」。只显示和自动评审规则匹配、已发布且近 14 天创建或有代码提交的开放 PR。ADO 详情按需加载。</p></div>
        <Toggle label="仅显示自动评审范围" checked={!!settings.onlyAutoReviews} onChange={onlyAutoReviews => update({ onlyAutoReviews })} /></div>
      {data.projects.some(project => project.platform === 'local' && !project.sample) && rule('autoReviewLocal', '自动评审本地 Git 变更', '只适用于本地 Git 对比，不影响 GitHub 或 Azure DevOps 的 PR。')}
    </section>
    <section className="panel setting-block"><h2><GitPullRequest size={18} />我的 PR</h2>
      {rule('autoValidate', '自动验证新评论', '只检查其他人发来的有效评论，已处理的内容不会重复运行。')}
      {rule('autoFix', '自动落实合理建议', '需开启仓库写入权限。构建失败时尝试修复，信息不完整时先提问。')}
      {rule('autoReply', '自动解释不采纳的建议', '仅发布评论、自动发布两种模式可以向原 PR 发送回复，其他模式保留草稿。')}
    </section>
    <section className="panel setting-block"><h2><ClipboardList size={18} />我的任务</h2>
      {rule('pullTasks', '同步分配给我的 ADO Task', '按 Azure DevOps 当前身份获取未完成的 Task。')}
      {rule('pullIssues', '同步分配给我的 GitHub Issue', '默认使用 Issue 所在仓库。')}
      {rule('autoImplement', '自动实现任务', '优先关联已有 PR，未关联时在独立 WT 中实现。只有自动发布模式会创建远端 PR。')}
      <div className="route-settings"><strong>ADO Area Path → 目标仓库</strong><p>已有 PR 或分支优先；无法确定时先询问。更改映射不移动现有工作树。</p>
        {areas.map(path => <label key={path}><span>{path}</span><Select label={`${path} 的目标仓库`} value={settings.routes[path] || ''} onChange={value => update({ routes: { ...settings.routes, [path]: value } })} options={[{ value: '', label: '询问我' }, ...data.projects.filter(project => !project.sample).map(project => ({ value: project.id, label: project.slug }))]} /></label>)}
        <div className="add-area"><input placeholder="组织/项目/区域" value={area} onChange={event => setArea(event.target.value)} /><button className="btn small" disabled={!area.trim()} onClick={() => { update({ routes: { ...settings.routes, [area.trim().replaceAll('\\', '/')]: '' } }); setArea('') }}><Plus size={14} />添加区域</button></div>
      </div>
    </section>
    <div className="settings-save"><button className="btn primary" onClick={save} disabled={busy}><Save size={15} />保存规则</button></div>
  </main>
}

export function TreePanel() {
  const { data, show, busy, post, notify, open } = useLive()
  const [trees, setTrees] = useState<Checkout[]>()
  const [selected, select] = useState<string[]>([])
  const [confirm, setConfirm] = useState(false)
  const [message, setMessage] = useState('')
  const load = () => request<Checkout[]>('trees').then(setTrees).catch(error => setMessage(errorMessage(error)))
  useEffect(() => { void load() }, [])
  async function clean() {
    if (!confirm) { setConfirm(true); return }
    const result = await post<{ skipped: string[] }>('cleanup', { ids: selected })
    if (!result) return
    const count = selected.length - result.skipped.length
    setMessage(result.skipped.join(' · '))
    select([]); setConfirm(false)
    notify(`已回收 ${count} 个工作树，保留 ${result.skipped.length} 个`)
    await load()
  }
  return <Dialog drawer title={<><GitBranch size={18} />Worktree 管理</>} className="tree-manager" close={() => show(null)}>
    <div className="drawer-body">
      <div className="root-summary"><strong>新工作树根目录</strong><FilePath path={data.settings.root} /></div>
      {message && <p className="error">{message}</p>}
      {!trees && !message && <div className="info-strip"><LoaderCircle className="spin" size={15} />检查本地改动与提交…</div>}
      {trees?.map(tree => {
        const item = data.items.find(entry => entry.id === tree.item)
        return <div className="tree-line" key={tree.id}>
          <div className="tree-choice">{tree.blocked ? <LockKeyhole size={15} /> : <input type="checkbox" aria-label={`选择 ${tree.path}`} checked={selected.includes(tree.id)} onChange={event => { setConfirm(false); select(event.target.checked ? [...selected, tree.id] : selected.filter(id => id !== tree.id)) }} />}</div>
          <div className="tree-data"><div className="tree-title"><button onClick={() => item && open(item, 'changes')}>{item ? `${label(item)} · ${item.title}` : tree.id}</button><span className={tree.blocked ? '' : 'ok'}>{tree.blocked || '可回收'}</span></div>
            <div className="tree-ref"><FolderGit2 size={14} />{tree.readOnly ? '只读快照' : '开发工作树'} · {tree.sha.slice(0, 10)}</div><FilePath path={tree.path} />
          </div>
        </div>
      })}
      {!trees?.length && trees && <Empty title="暂无托管工作树" />}
    </div>
    <div className="tree-footer"><p>{confirm ? '确认移除选中的本地工作树？执行前将再次检查。保留会话与源仓库。' : '只回收已登记且无改动的工作树。任何未提交、未推送或使用中的工作树都会保留。'}</p>
      <button className={`btn ${confirm ? 'danger' : 'primary'}`} disabled={busy || !selected.length} onClick={clean}><Trash2 size={15} />{confirm ? '确认移除' : '清理预览'} · {selected.length}</button>
    </div>
  </Dialog>
}
