import { z } from 'zod'
import { allowsWorkflow, commitUrl, type Build, type Check, type Comment, type CommitEntry, type Project, type Settings, type WorkItem } from '../../shared/model'
import { date, description, initialize, marker, prId, transport, webLink, type PlatformClient, type Transport } from './api'
import { InputError, messageOf } from '../system'
import { identity } from '../auth'
import { githubAccountRef } from '../githubAccounts'

const pullQuery = (teamNames: boolean) => `query ReviewFlow($owner:String!, $repo:String!, $after:String, $checks:Boolean!) {
  viewer { login }
  repository(owner:$owner,name:$repo) {
    id defaultBranchRef { name }
    pullRequests(states:[OPEN],first:15,after:$after,orderBy:{field:UPDATED_AT,direction:DESC}) {
      pageInfo { endCursor hasNextPage }
      nodes {
        number title body url createdAt updatedAt isDraft isCrossRepository mergeable headRefName baseRefName headRefOid baseRefOid
        additions deletions changedFiles author { login }
        closingIssuesReferences(first:20) { nodes { number repository { nameWithOwner } } }
        reviewRequests(first:50) { nodes { requestedReviewer { __typename ... on User { login } ${teamNames ? '... on Team { name }' : ''} } } }
        reviews(last:80) { pageInfo { hasPreviousPage } nodes { id author { login } state body updatedAt url commit { oid } } }
        comments(last:100) { nodes { id body updatedAt url author { login } } }
        reviewThreads(last:100) { nodes { isResolved isOutdated path line originalLine comments(first:50) {
          nodes { id databaseId body updatedAt url author { login } }
        } } }
        commits(last:1) @include(if:$checks) { nodes { commit { statusCheckRollup { contexts(first:100) { nodes {
          ... on CheckRun { name status conclusion detailsUrl title summary text annotations(first:10) { nodes { path annotationLevel title message } } }
          ... on StatusContext { context state description targetUrl }
        } } } } } }
      }
    }
  }
}`

export const githubQuery = pullQuery(true)
const graphErrors = z.object({ errors: z.array(z.object({ message: z.string(), path: z.array(z.union([z.number(), z.string()])).nullish() })) })

function requiresTeamScope(message: string) {
  return /['"]name['"] field requires/i.test(message) && /read:org|read:discussion/.test(message)
}

const optional = z.string().nullish()
const author = z.object({ login: z.string() }).nullish()
const commentSchema = z.object({ id: z.string(), databaseId: z.number().nullish(), author, state: optional, updatedAt: optional, body: optional, url: optional, commit: z.object({ oid: z.string() }).nullish() })
const commentList = z.object({ nodes: z.array(commentSchema), pageInfo: z.object({ hasPreviousPage: z.boolean() }).optional() })
const annotationSchema = z.object({ path: optional, annotationLevel: optional, title: optional, message: optional })
const checkSchema = z.object({
  name: optional, status: optional, conclusion: optional, detailsUrl: optional, title: optional, summary: optional, text: optional,
  annotations: z.object({ nodes: z.array(annotationSchema) }).nullish(),
  context: optional, state: optional, description: optional, targetUrl: optional,
})
const rollup = z.object({ contexts: z.object({ nodes: z.array(checkSchema) }) })
const pull = z.object({
  number: z.number().int().positive(), title: z.string(), body: optional, url: z.string(), createdAt: z.string(), updatedAt: z.string(), author,
  isDraft: z.boolean(), isCrossRepository: z.boolean(), mergeable: optional, headRefName: z.string(), baseRefName: z.string(), headRefOid: z.string(), baseRefOid: z.string(),
  additions: z.number(), deletions: z.number(), changedFiles: z.number(),
  closingIssuesReferences: z.object({ nodes: z.array(z.object({ number: z.number(), repository: z.object({ nameWithOwner: z.string() }) })) }).nullish(),
  reviews: commentList, comments: commentList,
  reviewRequests: z.object({ nodes: z.array(z.object({ requestedReviewer: z.object({ __typename: optional, login: optional, name: optional }).nullish() })) }).nullish(),
  reviewThreads: z.object({ nodes: z.array(z.object({ isResolved: z.boolean(), isOutdated: z.boolean(), path: z.string(), line: z.number().nullish(), originalLine: z.number().nullish(), comments: commentList })) }),
  commits: z.object({ nodes: z.array(z.object({ commit: z.object({ statusCheckRollup: rollup.nullish() }) })) }).optional(),
})
const graph = z.object({ data: z.object({ viewer: z.object({ login: z.string() }), repository: z.object({
  id: z.string(), defaultBranchRef: z.object({ name: z.string() }).nullish(), pullRequests: z.object({
    pageInfo: z.object({ endCursor: optional, hasNextPage: z.boolean() }), nodes: z.array(pull),
  }),
}) }) })

const issuesSchema = z.array(z.object({
  number: z.number().int().positive(), title: z.string(), body: optional, html_url: z.string(), updated_at: z.string(),
  user: author, pull_request: z.unknown().optional(),
}))
const githubCommitSchema = z.array(z.object({
  sha: z.string(),
  html_url: optional,
  author,
  commit: z.object({
    message: z.string(),
    author: z.object({ name: optional, date: optional }).nullish(),
    committer: z.object({ name: optional, date: optional }).nullish(),
  }),
}))

function stripMarkup(raw?: string | null) {
  if (!raw) return ''
  return raw
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/(tr|p|h[1-6]|li|div)>/gi, '\n')
    .replace(/<\/(td|th)>/gi, ' | ')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/[ \t]{2,}/g, ' ')
    .trim()
}

function status(context: z.infer<typeof checkSchema>): Check {
  const value = context.conclusion || context.state || context.status || ''
  const result: Build = ['SUCCESS', 'NEUTRAL'].includes(value) ? 'passed' : ['SKIPPED', 'STALE'].includes(value) ? 'none' :
    ['FAILURE', 'ERROR', 'TIMED_OUT', 'CANCELLED', 'ACTION_REQUIRED', 'STARTUP_FAILURE'].includes(value) ? 'failed' : 'running'
  let detail = context.description || context.title || value
  if (result === 'failed') {
    const annotations = (context.annotations?.nodes ?? [])
      .map(note => [note.path, note.title, note.message].filter(Boolean).join(': ').trim())
      .filter(Boolean)
    const parts = [context.title, stripMarkup(context.summary), stripMarkup(context.text), ...annotations, context.description]
      .map(part => (part || '').trim())
      .filter(Boolean)
    const unique = [...new Set(parts)]
    if (unique.length) detail = unique.join('\n').slice(0, 4000)
  }
  return { name: context.name || context.context || '检查', status: result, url: webLink(context.detailsUrl || context.targetUrl), detail }
}

function adapt(project: Project, data: z.infer<typeof pull>, current: string): WorkItem {
  const authorName = data.author?.login ?? 'unknown'
  const isMine = !!data.author && current.toLowerCase() === authorName.toLowerCase()
  const approvals = new Map<string, boolean>()
  let myApproval: WorkItem['myApproval'] = data.reviews.pageInfo?.hasPreviousPage ? 'unknown' : 'pending'
  const comments: Comment[] = []
  function note(row: z.infer<typeof commentSchema>, thread: string, location: string, resolved: boolean, threadStatus?: Comment['threadStatus']) {
    const body = description(row.body)
    if (!body.trim() || row.state === 'PENDING') return
    const name = row.author?.login ?? 'unknown'
    const incoming = !resolved && !!row.author && name.toLowerCase() !== current.toLowerCase() && !marker(body)
    comments.push({ id: row.id, thread, author: name, body, location, updated: date(row.updatedAt ?? undefined), incoming, resolved, ...(threadStatus ? { threadStatus } : {}), link: webLink(row.url) })
  }
  for (const review of data.reviews.nodes) {
    if (review.author && ['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED'].includes(review.state ?? '')) {
      approvals.set(review.author.login, review.state === 'APPROVED')
      if (review.author.login.toLowerCase() === project.viewer?.toLowerCase()) {
        if (review.state === 'APPROVED') myApproval = review.commit?.oid === data.headRefOid ? 'approved' : 'previous'
        else myApproval = review.state === 'CHANGES_REQUESTED' ? 'changes' : 'pending'
      }
    }
    note(review, '', '评审意见', review.state === 'DISMISSED', review.state === 'DISMISSED' ? 'resolved' : 'active')
  }
  for (const discussion of data.comments.nodes) note(discussion, '', 'PR 评论', false, 'active')
  for (const thread of data.reviewThreads.nodes) {
    const root = thread.comments.nodes[0]?.databaseId
    const line = thread.line ?? thread.originalLine
    const threadStatus: Comment['threadStatus'] = thread.isResolved ? 'resolved' : thread.isOutdated ? 'outdated' : 'active'
    for (const row of thread.comments.nodes) note(row, root ? String(root) : '', `${thread.path}${line ? `:${line}` : ''}`, thread.isResolved || thread.isOutdated, threadStatus)
  }
  const requests = data.reviewRequests?.nodes.flatMap(({ requestedReviewer: reviewer }) =>
    reviewer?.login || reviewer?.name || (reviewer?.__typename === 'Team' ? '团队（名称不可见）' : [])) ?? []
  return {
    ...initialize(prId(project, data.number), project, isMine ? 'mine' : 'review', data.number),
    title: data.title, description: description(data.body), author: authorName, authorId: authorName, url: webLink(data.url), createdAt: date(data.createdAt), updated: date(data.updatedAt),
    source: data.headRefName, target: data.baseRefName, base: data.baseRefOid, head: data.headRefOid, draft: data.isDraft, fork: data.isCrossRepository,
    conflict: data.mergeable === 'CONFLICTING', files: data.changedFiles, added: data.additions, removed: data.deletions,
    checks: (data.commits?.nodes[0]?.commit.statusCheckRollup?.contexts.nodes ?? []).map(status),
    myApproval, approvals: [...approvals].filter(([, approved]) => approved).map(([name]) => name), requested: requests,
    comments: comments.sort((left, right) => left.updated - right.updated),
  }
}

export function github(project: Project, settings: Settings, api: Transport = transport(project, settings)): PlatformClient {
  const [owner, repo] = project.slug.split('/')
  const root = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`
  const pinned = githubAccountRef.exec(identity(project, settings))?.[2]
  return {
    async verifyAccess() {
      const remote = z.object({ full_name: z.string() }).parse(await api(root))
      if (remote.full_name.toLowerCase() !== project.slug.toLowerCase()) throw new InputError('GitHub 返回的仓库与所选仓库不一致。', 409)
    },
    async latestCommitTime(item) {
      let latest = 0
      let after: string | null = null
      const query = `query ReviewFlowDates($owner:String!, $repo:String!, $number:Int!, $after:String) {
        repository(owner:$owner,name:$repo) { pullRequest(number:$number) {
          headRefOid baseRefOid commits(first:100,after:$after) { pageInfo { hasNextPage endCursor } nodes { commit { committedDate } } }
        } }
      }`
      for (let page = 0; page < 100; page++) {
        const raw = await api('/graphql', { query, variables: { owner, repo, number: item.number, after } })
        const pr = z.object({ data: z.object({ repository: z.object({ pullRequest: z.object({
          headRefOid: z.string(), baseRefOid: z.string(),
          commits: z.object({ pageInfo: z.object({ hasNextPage: z.boolean(), endCursor: optional }),
            nodes: z.array(z.object({ commit: z.object({ committedDate: z.string() }) })) }),
        }) }) }) }).parse(raw).data.repository.pullRequest
        if (pr.headRefOid !== item.head || pr.baseRefOid !== item.base) throw new Error('GitHub PR 版本已变化。')
        for (const { commit } of pr.commits.nodes) {
          const time = date(commit.committedDate)
          if (!time) throw new Error('GitHub 提交时间无效。')
          latest = Math.max(latest, time)
        }
        if (!pr.commits.pageInfo.hasNextPage) return latest
        const next = pr.commits.pageInfo.endCursor
        if (!next || next === after) break
        after = next
      }
      throw new Error('GitHub 提交分页不完整。')
    },
    async commits(item) {
      const entries: CommitEntry[] = []
      const seen = new Set<string>()
      for (let page = 1; page <= 3; page++) {
        const rows = githubCommitSchema.parse(await api(`${root}/pulls/${item.number}/commits?per_page=100&page=${page}`))
        for (const row of rows) {
          const sha = row.sha.toLowerCase()
          if (seen.has(sha)) continue
          seen.add(sha)
          entries.push({
            sha,
            author: description(row.commit.author?.name || row.author?.login || row.commit.committer?.name || 'unknown').slice(0, 120),
            date: date(row.commit.committer?.date || row.commit.author?.date || undefined),
            title: description((row.commit.message || '').split(/\r?\n/)[0] || '(no message)').slice(0, 300),
            url: webLink(row.html_url) || commitUrl(item, sha),
          })
        }
        if (rows.length < 100) break
      }
      return entries
    },
    async sync() {
      const prs: WorkItem[] = []
      const tasks: WorkItem[] = []
      const links = new Map<number, string[]>()
      let after: string | null = null
      let checks = true
      let teamNames = true
      let warning = ''
      let result = { ...project }
      for (let page = 0; page < 40; page++) {
        let raw: unknown
        for (;;) {
          try {
            raw = await api('/graphql', { query: teamNames ? githubQuery : pullQuery(false), variables: { owner, repo, after, checks } })
          } catch (error) {
            // gh api reports GraphQL errors on stderr instead of returning the response body.
            if (!teamNames || !requiresTeamScope(messageOf(error))) throw error
            teamNames = false
            continue
          }
          const errors = graphErrors.safeParse(raw)
          if (!errors.success || !errors.data.errors.length) break
          if (teamNames && errors.data.errors.every(error => requiresTeamScope(error.message))) {
            teamNames = false
          } else if (checks && errors.data.errors.every(error => error.path?.includes('statusCheckRollup'))) {
            checks = false
            warning = '当前身份无法读取检查状态。'
          } else throw new Error(`GitHub：${errors.data.errors[0].message}`)
        }
        const response = graph.parse(raw).data
        if (pinned && response.viewer.login.toLowerCase() !== pinned.toLowerCase()) throw new InputError('GitHub 返回的账号与仓库绑定不一致。', 403)
        const repository = response.repository
        const current = project.user || response.viewer.login
        result = { ...result, account: current, viewer: response.viewer.login, branch: repository.defaultBranchRef?.name, remoteId: repository.id }
        for (const entry of repository.pullRequests.nodes) {
          const pr = adapt(result, entry, current)
          if (allowsWorkflow(result, pr.kind)) prs.push(pr)
          if (pr.kind === 'mine' && !pr.fork) for (const issue of entry.closingIssuesReferences?.nodes ?? []) {
            if (issue.repository.nameWithOwner.toLowerCase() === project.slug.toLowerCase()) links.set(issue.number, [...(links.get(issue.number) ?? []), pr.id])
          }
        }
        const cursor = repository.pullRequests.pageInfo
        if (!cursor.hasNextPage) break
        if (!cursor.endCursor || page === 39) throw new Error('PR 列表超出单次同步上限，未替换原有数据。')
        after = cursor.endCursor
      }
      let tasksRead = false
      if (settings.pullIssues) {
        try {
          for (let page = 1; page <= 20; page++) {
            const entries = issuesSchema.parse(await api(`${root}/issues?state=open&assignee=${encodeURIComponent(result.account!)}&per_page=100&page=${page}`))
            for (const issue of entries) {
              if (issue.pull_request) continue
              const linksForIssue = links.get(issue.number) ?? []
              const item = initialize(`${project.id}:issue:${issue.number}`, result, 'issue', issue.number)
              tasks.push({ ...item, title: issue.title, description: description(issue.body), author: issue.user?.login ?? 'unknown',
                url: webLink(issue.html_url), updated: date(issue.updated_at), matchedBy: 'Issue 所在仓库',
                linked: linksForIssue.length === 1 ? linksForIssue[0] : undefined,
                question: linksForIssue.length > 1 ? '关联了多个 PR，请确认要继续的 PR。' : undefined,
                choices: linksForIssue.length > 1 ? linksForIssue : undefined })
            }
            if (entries.length < 100) { tasksRead = true; break }
          }
        } catch (error) { warning = `Issue 同步异常：${messageOf(error)}` }
      }
      return { project: result, prs, tasks, tasksRead, warning }
    },
    async checkHead(item) {
      const remote = z.object({ state: z.string(), draft: z.boolean().optional(), head: z.object({ sha: z.string(), ref: optional }), base: z.object({ ref: z.string() }), user: author }).parse(await api(`${root}/pulls/${item.number}`))
      if (remote.state !== 'open' || remote.draft) throw new Error('PR 已关闭或转为草稿。')
      if (remote.head.ref && remote.head.ref !== item.source) throw new Error('PR 源分支已经变化。')
      if (remote.base.ref !== item.target) throw new Error('PR 目标分支已经变化。')
      if (item.kind === 'mine' && remote.user && remote.user.login.toLowerCase() !== item.author.toLowerCase()) throw new Error('PR 作者已变化。')
      return remote.head.sha
    },
    async review(item, body, location) {
      if (location) {
        await api(`${root}/pulls/${item.number}/comments`, { body, commit_id: item.head, path: location.file, line: location.line, side: 'RIGHT' })
        return
      }
      await api(`${root}/pulls/${item.number}/reviews`, { body, event: 'COMMENT', commit_id: item.head })
    },
    async reply(item, comment, body) {
      const path = comment.thread ? `${root}/pulls/${item.number}/comments/${comment.thread}/replies` : `${root}/issues/${item.number}/comments`
      await api(path, { body: comment.thread ? body : `@${comment.author} ${body}` })
    },
    async createPr(task, head, base, body) {
      const created = z.object({ number: z.number().int().positive(), html_url: z.string() }).parse(await api(`${root}/pulls`, { title: task.title, head, base, body }))
      return { number: created.number, url: webLink(created.html_url)! }
    },
  }
}
