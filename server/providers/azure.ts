import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { allowsWorkflow, autoReviews, commitUrl, type Build, type Comment, type CommitEntry, type Project, type Settings, type WorkItem } from '../../shared/model'
import { azureCooldown, date, description, initialize, marker, prId, transport, webLink, type PlatformClient, type Transport } from './api'
import { hash, InputError, messageOf } from '../system'

const user = z.object({ id: z.string(), displayName: z.string().optional(), uniqueName: z.string().optional(), vote: z.number().optional() })
const field = z.object({ $value: z.string() }).nullish()
const directoryUser = z.object({
  id: z.guid(), isActive: z.boolean(), isContainer: z.boolean().optional(),
  properties: z.object({ Account: field, Mail: field }),
})
const commit = z.object({ commitId: z.string() })
const commitDetail = z.object({
  commitId: z.string(),
  comment: z.string().nullish(),
  author: z.object({ name: z.string().optional(), date: z.string().optional() }).nullish(),
  committer: z.object({ name: z.string().optional(), date: z.string().optional() }).nullish(),
})
const iterationSchema = z.object({
  id: z.number().int().positive(),
  hasMoreCommits: z.boolean().optional(),
  sourceRefCommit: commit.nullish(),
  commits: z.array(commitDetail).optional(),
})
const pull = z.object({
  pullRequestId: z.number().int().positive(), status: z.string(), title: z.string(), description: z.string().nullish(),
  createdBy: user, reviewers: z.array(user).default([]), creationDate: z.string(), isDraft: z.boolean().optional(),
  sourceRefName: z.string(), targetRefName: z.string(), lastMergeSourceCommit: commit.nullish(), lastMergeTargetCommit: commit.nullish(),
  mergeStatus: z.string().optional(), forkSource: z.unknown().optional(),
})
const thread = z.object({
  id: z.number(), status: z.union([z.string(), z.number()]).nullish(), isDeleted: z.boolean().optional(),
  threadContext: z.object({ filePath: z.string().optional(), rightFileStart: z.object({ line: z.number() }).nullish() }).nullish(),
  comments: z.array(z.object({
    id: z.number(), author: user.nullish(), content: z.string().nullish(), commentType: z.union([z.number(), z.string()]).optional(),
    isDeleted: z.boolean().optional(), lastUpdatedDate: z.string().optional(), publishedDate: z.string().optional(),
  })).default([]),
})
const statusSchema = z.object({ state: z.string().nullish(), description: z.string().nullish(), targetUrl: z.string().nullish(), context: z.object({ name: z.string(), genre: z.string().optional() }), updatedDate: z.string().optional() })
const buildSchema = z.object({ id: z.number(), status: z.string(), result: z.string().nullish(), definition: z.object({ id: z.number(), name: z.string() }), _links: z.object({ web: z.object({ href: z.string() }).optional() }).optional() })
const ticketSchema = z.object({ id: z.number().int().positive(), fields: z.record(z.string(), z.unknown()), relations: z.array(z.object({ rel: z.string(), url: z.string() })).optional() })

const text = (value: unknown) => typeof value === 'string' ? value : ''
const display = (person: z.infer<typeof user>) => person.displayName || person.uniqueName || person.id
const branch = (ref: string) => ref.replace(/^refs\/heads\//, '')
const unwrap = <Schema extends z.ZodType>(schema: Schema, raw: unknown) => z.object({ value: z.array(schema) }).parse(raw).value

function buildStatus(value: string): Build {
  switch (value.toLowerCase()) {
    case 'succeeded': return 'passed'
    case 'failed': case 'error': case 'partiallysucceeded': case 'canceled': return 'failed'
    case 'notapplicable': case 'notset': case 'none': return 'none'
    default: return 'running'
  }
}

function plain(source: string) {
  return description(source.replace(/<\/?(?:div|p|li|br|h[1-6])[^>]*>/gi, '\n').replace(/<[^>]*>/g, '').replace(/&nbsp;/g, ' ')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/\n{3,}/g, '\n\n').trim())
}

function adaptTask(project: Project, raw: z.infer<typeof ticketSchema>, projectPath: string): WorkItem {
  const fields = raw.fields
  const [organization, team] = project.slug.split('/')
  const id = `ado:${hash(organization.toLowerCase()).slice(0, 12)}:task:${raw.id}`
  const area = text(fields['System.AreaPath']).replaceAll('\\', '/') || team
  const created = user.safeParse(fields['System.CreatedBy'])
  const refs: { repo: string; number?: number; branch?: string }[] = []
  for (const relation of raw.relations ?? []) {
    if (relation.rel !== 'ArtifactLink') continue
    let url = relation.url
    try { url = decodeURIComponent(url) } catch { continue }
    const pr = url.match(/^vstfs:\/\/\/Git\/PullRequestId\/[^/]+\/([^/]+)\/(\d+)$/i)
    const ref = url.match(/^vstfs:\/\/\/Git\/Ref\/[^/]+\/([^/]+)\/GB(.+)$/i)
    if (pr) refs.push({ repo: pr[1], number: Number(pr[2]) })
    if (ref) refs.push({ repo: ref[1], branch: ref[2] })
  }
  const pulls = refs.filter(ref => ref.number)
  const candidates = pulls.length ? pulls : refs
  const link = candidates.length === 1 ? candidates[0] : undefined
  return {
    ...initialize(id, project, 'task', raw.id), project: '', area: `${organization}/${area}`,
    title: text(fields['System.Title']) || `Task #${raw.id}`, author: created.success ? display(created.data) : '',
    description: plain([text(fields['System.Description']), text(fields['Microsoft.VSTS.Common.AcceptanceCriteria'])].filter(Boolean).join('\n验收条件：\n')),
    priority: Number(fields['Microsoft.VSTS.Common.Priority']) || undefined, updated: date(text(fields['System.ChangedDate'])),
    url: `https://dev.azure.com${projectPath}/_workitems/edit/${raw.id}`, linkedRepo: link?.repo, linkedNumber: link?.number, linkedBranch: link?.branch,
    question: candidates.length > 1 ? '任务存在多个关联，需确认唯一的目标仓库。' : undefined,
  }
}

export function azure(project: Project, settings: Settings, api: Transport = transport(project, settings),
  directory: Transport = transport(project, settings, 'vssps')): PlatformClient {
  const [organization, team, repo] = project.slug.split('/').map(encodeURIComponent)
  const projectPath = `/${organization}/${team}`
  const root = `${projectPath}/_apis/git/repositories/${repo}`
  const prRoot = `${root}/pullrequests`
  const prLink = (number: number) => `https://dev.azure.com${projectPath}/_git/${repo}/pullrequest/${number}`
  const path = (number: number) => `${prRoot}/${number}`
  const request = (endpoint: string, body?: unknown) => api(`${endpoint}${endpoint.includes('?') ? '&' : '?'}api-version=7.1`, body)

  // Successful ADO reads and writes can both request a delay before the next call.
  async function waitForAzureQuota(signal?: AbortSignal) {
    let remaining = azureCooldown(project)
    while (remaining > 0) {
      await delay(Math.min(remaining, 300000), undefined, { signal })
      remaining = azureCooldown(project)
    }
    signal?.throwIfAborted()
  }

  async function getTasks(result: Project) {
    const sql = `SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.WorkItemType] = 'Task' AND [System.AssignedTo] = @Me AND [System.State] NOT IN ('Done', 'Closed', 'Removed', 'Resolved') ORDER BY [System.ChangedDate] DESC`
    const query = z.object({ workItems: z.array(z.object({ id: z.number().int() })) }).parse(await request(`${projectPath}/_apis/wit/wiql`, { query: sql }))
    const tasks: WorkItem[] = []
    for (let offset = 0; offset < query.workItems.length; offset += 100) {
      const ids = query.workItems.slice(offset, offset + 100).map(item => item.id).join(',')
      const rows = unwrap(ticketSchema, await request(`${projectPath}/_apis/wit/workitems?ids=${ids}&$expand=Relations`))
      for (const row of rows) tasks.push(adaptTask(result, row, projectPath))
    }
    return tasks
  }

  function isMine(person: z.infer<typeof user>, repo: Project) {
    return !!repo.account && [person.id, person.uniqueName].some(name => name?.toLowerCase() === repo.account?.toLowerCase())
  }

  function summary(detail: z.infer<typeof pull>, repo: Project): WorkItem {
    const number = detail.pullRequestId
    const mine = isMine(detail.createdBy, repo)
    const vote = detail.reviewers.find(person => person.id.toLowerCase() === repo.viewer?.toLowerCase())?.vote || 0
    return { ...initialize(prId(project, number), repo, mine ? 'mine' : 'review', number),
      myApproval: vote >= 5 ? 'approved' : vote < 0 ? 'changes' : 'pending',
      title: detail.title, description: description(detail.description), createdAt: date(detail.creationDate), updated: date(detail.creationDate), url: prLink(number), author: display(detail.createdBy),
      authorId: detail.createdBy.id, authorAccount: detail.createdBy.uniqueName, source: branch(detail.sourceRefName), target: branch(detail.targetRefName),
      head: detail.lastMergeSourceCommit?.commitId ?? '', base: detail.lastMergeTargetCommit?.commitId ?? '', fork: !!detail.forkSource,
      draft: !mine && settings.onlyAutoReviews ? detail.isDraft !== false : detail.isDraft, conflict: detail.mergeStatus === 'conflicts',
      approvals: detail.reviewers.filter(reviewer => (reviewer.vote ?? 0) >= 5).map(display),
      requested: detail.reviewers.filter(reviewer => (reviewer.vote ?? 0) < 5).map(display),
    }
  }

  function azureThreadStatus(value: string | number | null | undefined): Comment['threadStatus'] {
    if (value === 1) return 'active'
    if (value === 2) return 'fixed'
    if (value === 3) return 'wontFix'
    if (value === 4) return 'closed'
    if (value === 5) return 'byDesign'
    if (value === 6) return 'pending'
    if (typeof value !== 'string') return undefined
    const normalized = value.trim().toLowerCase()
    if (normalized === 'active') return 'active'
    if (normalized === 'fixed') return 'fixed'
    if (normalized === 'wontfix') return 'wontFix'
    if (normalized === 'closed') return 'closed'
    if (normalized === 'bydesign') return 'byDesign'
    if (normalized === 'pending') return 'pending'
    return undefined
  }

  function parseThreads(notes: unknown, number: number, repo: Project) {
    const comments: Comment[] = []
    let latest = 0
    for (const group of unwrap(thread, notes)) {
      if (group.isDeleted) continue
      const threadStatus = azureThreadStatus(group.status)
      const rawStatus = typeof group.status === 'string' ? group.status.trim().toLowerCase() : group.status
      const resolved = !!rawStatus && !['active', 'pending', 'unknown', 0, 1, 6].includes(rawStatus)
      const location = group.threadContext?.filePath || 'PR 评论'
      const line = group.threadContext?.rightFileStart?.line
      for (const note of group.comments) {
        const time = date(note.lastUpdatedDate ?? note.publishedDate)
        latest = Math.max(latest, time)
        if (note.isDeleted || !note.content || !note.author || !['text', 1, undefined].includes(note.commentType)) continue
        comments.push({ id: `${group.id}:${note.id}`, thread: String(group.id), author: display(note.author), body: description(note.content),
          updated: time, resolved, ...(threadStatus ? { threadStatus } : {}), incoming: !resolved && !isMine(note.author, repo) && !marker(note.content),
          location: line ? `${location}:${line}` : location, link: `${prLink(number)}?discussionId=${group.id}` })
      }
    }
    return { comments, latest }
  }

  async function readPull(number: number, repo: Project, warn?: (message: string) => void, beforeDetails?: () => Promise<void>) {
    if (!repo.remoteId || !repo.viewer || !repo.account) throw new Error('请先同步仓库身份。')
    const optional = async (endpoint: string, message: string) => {
      try { return await request(endpoint) } catch (error) {
        if (!warn || error instanceof InputError && error.status === 429) throw error
        warn(message)
        return { value: [] }
      }
    }
    const detail = pull.parse(await request(path(number)))
    if (detail.pullRequestId !== number) throw new Error('Azure DevOps 返回的 PR 编号不匹配。')
    if (detail.status !== 'active') return
    const item = summary(detail, repo)
    if (settings.onlyAutoReviews && item.kind === 'review' && item.draft) return item
    await beforeDetails?.()
    const [notes, statuses, builds] = await Promise.all([
      request(`${path(number)}/threads`),
      optional(`${path(number)}/statuses?latestOnly=true`, '缺少 PR 状态读取权限或状态服务暂不可用。'),
      optional(`${projectPath}/_apis/build/builds?branchName=${encodeURIComponent(`refs/pull/${number}/merge`)}&repositoryId=${encodeURIComponent(repo.remoteId)}&repositoryType=TfsGit&$top=20`, '无法读取流水线，请检查 Build 读取权限。'),
    ])
    const parsed = parseThreads(notes, number, repo)
    item.comments.push(...parsed.comments)
    item.updated = Math.max(item.updated, parsed.latest)
    const definitions = new Set<number>()
    for (const build of unwrap(buildSchema, builds)) {
      if (definitions.has(build.definition.id)) continue
      definitions.add(build.definition.id)
      item.checks.push({ name: build.definition.name, status: buildStatus(build.result || build.status), url: webLink(build._links?.web?.href) })
    }
    for (const status of unwrap(statusSchema, statuses)) {
      item.checks.push({ name: status.context.name, status: buildStatus(status.state ?? 'notSet'), detail: description(status.description), url: webLink(status.targetUrl) })
    }
    return item
  }

  return {
    async latestCommitTime(item) {
      const seen = new Set<string>()
      let latest = 0
      let cursor = ''
      do {
        if (seen.has(cursor) || seen.size >= 100) throw new Error('ADO 提交分页不完整，未采用不完整的时间。')
        seen.add(cursor)
        const page: { continuation?: string } = {}
        const params = new URLSearchParams({ '$top': '100', 'api-version': '7.1' })
        if (cursor) params.set('continuationToken', cursor)
        const raw = await api(`${path(item.number)}/commits?${params}`, undefined, undefined, page)
        for (const commit of unwrap(z.object({ committer: z.object({ date: z.string() }) }), raw)) {
          const time = date(commit.committer.date)
          if (!time) throw new Error('ADO 提交时间无效。')
          latest = Math.max(latest, time)
        }
        cursor = page.continuation || ''
      } while (cursor)
      return latest
    },
    async commits(item, signal) {
      await waitForAzureQuota(signal)
      const commitEntry = (entry: z.infer<typeof commitDetail>, iteration?: number): CommitEntry => {
        const sha = entry.commitId.toLowerCase()
        const title = description((entry.comment || '').split(/\r?\n/)[0] || '(no message)').slice(0, 300)
        return {
          sha,
          author: description(entry.author?.name || entry.committer?.name || 'unknown').slice(0, 120),
          date: date(entry.committer?.date || entry.author?.date),
          title,
          iteration,
          url: commitUrl(item, sha),
        }
      }
      const iterations = unwrap(iterationSchema, await request(`${path(item.number)}/iterations?includeCommits=true`))
        .sort((left, right) => left.id - right.id)
      const bySha = new Map<string, CommitEntry>()
      const iterationBySha = new Map<string, number>()
      for (const iter of iterations) {
        const tip = iter.sourceRefCommit?.commitId?.toLowerCase()
        if (tip && !iterationBySha.has(tip)) iterationBySha.set(tip, iter.id)
        for (const entry of iter.commits ?? []) {
          const sha = entry.commitId.toLowerCase()
          if (!iterationBySha.has(sha)) iterationBySha.set(sha, iter.id)
        }
      }
      const incomplete = !iterations.length || iterations.some(entry => entry.hasMoreCommits || !entry.commits)
      if (!incomplete) {
        for (const iter of iterations) {
          for (const entry of [...(iter.commits ?? [])].reverse()) {
            const parsed = commitEntry(entry, iter.id)
            if (!bySha.has(parsed.sha)) bySha.set(parsed.sha, parsed)
          }
        }
        return [...bySha.values()]
      }
      const seen = new Set<string>()
      const all: CommitEntry[] = []
      let cursor = ''
      do {
        if (seen.has(cursor) || seen.size >= 10) break
        seen.add(cursor)
        await waitForAzureQuota(signal)
        const page: { continuation?: string } = {}
        const params = new URLSearchParams({ '$top': '100', 'api-version': '7.1' })
        if (cursor) params.set('continuationToken', cursor)
        const raw = await api(`${path(item.number)}/commits?${params}`, undefined, undefined, page)
        for (const entry of unwrap(commitDetail, raw)) {
          const parsed = commitEntry(entry, iterationBySha.get(entry.commitId.toLowerCase()))
          if (!bySha.has(parsed.sha)) { bySha.set(parsed.sha, parsed); all.push(parsed) }
        }
        cursor = page.continuation || ''
      } while (cursor)
      return all.reverse()
    },
    async resolveReviewAuthor(email) {
      const path = `/${organization}/_apis/identities?searchFilter=MailAddress&filterValue=${encodeURIComponent(email)}&queryMembership=None&api-version=7.1`
      const matches = unwrap(directoryUser, await directory(path)).filter(person =>
        person.isActive && !person.isContainer && [person.properties.Account, person.properties.Mail]
          .some(entry => entry?.$value.toLowerCase() === email.toLowerCase()))
      if (matches.length !== 1) throw new InputError(`无法唯一匹配有效的 Azure DevOps 账号：${email}`)
      const person = matches[0]
      if ([person.id, person.properties.Account?.$value, person.properties.Mail?.$value].some(value =>
        value && [project.viewer, project.account, project.user].some(me => me && me.toLowerCase() === value.toLowerCase()))) {
        throw new InputError('不能为自己的 PR 创建自动评审规则。')
      }
      return `azure:${person.id.toLowerCase()}`
    },
    async reviewDetails(item) {
      const fresh = await readPull(item.number, project)
      if (!fresh || fresh.kind !== 'review' || fresh.head !== item.head || fresh.base !== item.base ||
          fresh.source !== item.source || fresh.target !== item.target || fresh.draft !== item.draft || fresh.authorId !== item.authorId) {
        throw new Error('PR 状态或版本已变化，请先重新同步。')
      }
      return { description: fresh.description, comments: fresh.comments, checks: fresh.checks, updated: fresh.updated }
    },
    async reviewThreads(item) {
      const notes = await request(`${path(item.number)}/threads`)
      return parseThreads(notes, item.number, project).comments
    },
    waitForQuota: waitForAzureQuota,
    async sync(_project, _settings, tracked, signal) {
      const waitForQuota = () => waitForAzureQuota(signal)
      await waitForQuota()
      const [metadata, connection] = await Promise.all([
        request(root), api(`/${organization}/_apis/connectionData?connectOptions=1&api-version=7.1-preview.1`),
      ])
      const repository = z.object({ id: z.string(), defaultBranch: z.string().optional(), project: z.object({ id: z.string() }) }).parse(metadata)
      const account = z.object({ authenticatedUser: user, authorizedUser: user.optional() }).parse(connection)
      const current = project.user || account.authorizedUser?.id || account.authenticatedUser.id
      const viewer = account.authorizedUser?.id || account.authenticatedUser.id
      const result = { ...project, remoteId: repository.id, projectGuid: repository.project.id, account: current, viewer, branch: branch(repository.defaultBranch || 'refs/heads/main') }
      const prs: WorkItem[] = []
      let warning = ''
      const active = new Map<number, WorkItem>()
      const pageSize = settings.onlyAutoReviews ? 1000 : 500
      for (let offset = 0; ; offset += pageSize) {
        await waitForQuota()
        const page = unwrap(pull, await request(`${prRoot}?searchCriteria.status=active&$top=${pageSize}&$skip=${offset}`))
        const previous = active.size
        for (const entry of page) {
          if (entry.status === 'active') active.set(entry.pullRequestId, summary(entry, result))
        }
        if (page.length < pageSize) break
        if (active.size === previous) throw new Error('Azure DevOps 重复返回同一页 PR，未替换原有数据。')
      }

      for (const item of active.values()) {
        if (!allowsWorkflow(result, item.kind)) continue
        if (item.kind === 'review' && (settings.onlyAutoReviews || active.size > 600 && !autoReviews(item, settings) && !tracked?.has(item.id))) {
          prs.push({ ...item, detailsDeferred: true })
          continue
        }
        await waitForQuota()
        const full = await readPull(item.number, result, message => { warning = message }, waitForQuota)
        if (full) prs.push(full)
      }
      let tasks: WorkItem[] = []
      let tasksRead = false
      if (settings.pullTasks && azureCooldown(project)) {
        warning = 'ADO 要求暂停请求，已保留上次同步的工作项。'
      } else if (settings.pullTasks) {
        try { tasks = await getTasks(result); tasksRead = true } catch (error) {
          warning = `工作项同步失败：${messageOf(error)}`
        }
      }
      return { project: result, prs, tasks, warning, tasksRead }
    },
    async checkHead(item) {
      const detail = pull.parse(await request(path(item.number)))
      if (detail.status !== 'active' || detail.isDraft || settings.onlyAutoReviews && item.kind === 'review' && detail.isDraft !== false) throw new Error('PR 已关闭或未发布。')
      if (branch(detail.sourceRefName) !== item.source) throw new Error('PR 源分支已经变化。')
      if (branch(detail.targetRefName) !== item.target) throw new Error('PR 目标分支已经变化。')
      return detail.lastMergeSourceCommit?.commitId ?? ''
    },
    async review(item, body, location) {
      const position = location && { line: location.line, offset: 1 }
      const threadContext = location && { filePath: `/${location.file}`, rightFileStart: position, rightFileEnd: position }
      await request(`${path(item.number)}/threads`, { comments: [{ parentCommentId: 0, content: body, commentType: 1 }], status: 1, threadContext })
    },
    async reply(item, comment, body) {
      await request(`${path(item.number)}/threads/${encodeURIComponent(comment.thread)}/comments`, { content: body, parentCommentId: Number(comment.id.split(':')[1]), commentType: 1 })
    },
    async createPr(task, head, base, body) {
      const related = task.kind === 'task' && task.area?.split('/')[0].toLowerCase() === project.slug.split('/')[0].toLowerCase()
      const response = await request(prRoot, {
        title: task.title, description: body, sourceRefName: `refs/heads/${head}`, targetRefName: `refs/heads/${base}`,
        ...(related ? { workItemRefs: [{ id: String(task.number) }] } : {}),
      })
      const number = z.object({ pullRequestId: z.number().int().positive() }).parse(response).pullRequestId
      return { number, url: prLink(number) }
    },
  }
}
