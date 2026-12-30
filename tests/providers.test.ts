import { test } from 'node:test'
import assert from 'node:assert/strict'
import { github } from '../server/providers/github'
import { azure } from '../server/providers/azure'
import { defaults } from '../server/store'
import { Service } from '../server/service'
import { buildStatus, visibleInReviewList } from '../shared/model'
import { repositorySlug } from '../shared/repository'
import { project, review, testStore } from './support'
import { identity, validIdentity } from '../server/auth'
import { githubAccounts, githubAccountAuthorization } from '../server/githubAccounts'
import { transport, type Transport } from '../server/providers/api'
import { promptFor } from '../server/codex'

const settings = defaults()
const githubRepo = project()
const githubUser = { login: 'owner' }
const sha = '1'.repeat(40)

test('legacy visualstudio.com and current Azure URLs resolve to the same repository, including spaces and PR links', () => {
  const expected = 'sample/Office Core/CopilotLumina'
  for (const input of [expected, 'sample/Office%20Core/CopilotLumina', 'https://sample.visualstudio.com/Office%20Core/_git/CopilotLumina',
    'https://sample.visualstudio.com/DefaultCollection/Office%20Core/_git/CopilotLumina/pullrequest/17?view=files',
    'https://dev.azure.com/sample/Office%20Core/_git/CopilotLumina?path=%2FREADME.md']) {
    assert.equal(repositorySlug('azure', input), expected)
  }
  assert.equal(repositorySlug('github', 'https://github.com/owner/repo/pull/9'), 'owner/repo')
  assert.equal(repositorySlug('github', 'https://github.com/owner/repo.git'), 'owner/repo')
  for (const input of ['https://sample.visualstudio.com.invalid/team/_git/repo', 'https://sample.visualstudio.com/team/_git/',
    'https://sample.visualstudio.com/team/_git/bad%2Fname', 'https://sample.visualstudio.com/team/_git/bad%zz',
    'https://user:private@dev.azure.com/org/team/_git/repo', 'https://github.com/owner/repo']) {
    assert.equal(repositorySlug('azure', input), '')
  }
})
const ghPull = {
  number: 314, title: 'Invite members', body: 'Update invite flow', author: githubUser, createdAt: '2025-11-10T00:00:00Z', updatedAt: '2026-01-02T00:00:00Z',
  url: 'https://github.com/example/repository/pull/314', isDraft: false, isCrossRepository: false, mergeable: 'CONFLICTING',
  headRefName: 'changes', baseRefName: 'main', headRefOid: sha, baseRefOid: '0'.repeat(40), additions: 3, deletions: 2, changedFiles: 2,
  closingIssuesReferences: { nodes: [{ number: 128, repository: { nameWithOwner: 'example/repository' } }] },
  reviewRequests: { nodes: [{ requestedReviewer: { login: 'Robin' } }] },
  reviews: { nodes: [
    { id: 'review-1', author: { login: 'Chris' }, state: 'APPROVED', body: '' },
    { id: 'review-2', author: { login: 'Mel' }, state: 'APPROVED', body: '' },
    { id: 'review-3', author: { login: 'Chris' }, state: 'CHANGES_REQUESTED', body: 'Please check for duplicates.' },
  ] },
  comments: { nodes: [{ id: 'self', author: githubUser, body: 'Updated' }, { id: 'auto', author: { login: 'bot' }, body: '[ReviewFlow] Replied' }] },
  reviewThreads: { nodes: [
    { path: 'src/invite.ts', line: 7, isResolved: false, isOutdated: false, comments: { nodes: [{ id: 'inline', databaseId: 442, author: { login: 'Chris' }, body: 'Deduplicate normalized emails' }] } },
    { path: 'src/invite.ts', line: 11, isResolved: true, isOutdated: false, comments: { nodes: [{ id: 'resolved', databaseId: 451, author: { login: 'Mel' }, body: 'Thanks' }] } },
  ] },
  commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [
    { name: 'test', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://github.com/example/repository/actions/runs/987' },
    { context: 'lint', state: 'SUCCESS' },
  ] } } } }] },
}

function graph(pulls: unknown[], more = false) {
  return { data: { viewer: githubUser, repository: { id: 'repo-id', defaultBranchRef: { name: 'main' },
    pullRequests: { nodes: pulls, pageInfo: { hasNextPage: more, endCursor: more ? 'page-2' : null } } } } }
}

test('GitHub limits PRs to the selected workflow after classifying the authenticated viewer', async () => {
  const config = { ...settings, pullIssues: false }
  const mock: Transport = async () => graph([ghPull, { ...ghPull, number: 315, author: { login: 'Taylor' } }])
  for (const reviewEnabled of [true, false]) {
    const repo = { ...githubRepo, reviewEnabled, manageEnabled: !reviewEnabled }
    const result = await github(repo, config, mock).sync(repo, config)
    assert.deepEqual(result.prs.map(item => item.number), [reviewEnabled ? 315 : 314])
  }
})

test('GitHub: pagination, open assigned issues, PR identity, statuses, approvals, comments, and write paths', async () => {
  const writes: { path: string; body: unknown }[] = []
  const mock: Transport = async (path, data) => {
    if (path === '/graphql') {
      const { variables } = data as { variables: { after?: string } }
      if (variables.after) return graph([{ ...ghPull, number: 315, author: { login: 'Chris' } }])
      return graph([ghPull], true)
    }
    if (path.includes('/issues?')) {
      assert.match(path, /assignee=owner/)
      const row = { number: 128, title: 'Issue', html_url: 'https://github.com/example/repository/issues/128', updated_at: ghPull.updatedAt, user: githubUser }
      return [row, { ...row, number: 400, pull_request: {} }]
    }
    if (path.endsWith('/pulls/314')) return { state: 'open', head: { sha }, base: { ref: ghPull.baseRefName } }
    writes.push({ path, body: data })
    return { number: 401, html_url: 'https://github.com/example/repository/pull/401' }
  }
  const client = github(githubRepo, settings, mock)
  const feed = await client.sync(githubRepo, settings)
  const [mine, other] = feed.prs
  assert.equal(feed.prs.length, 2)
  assert.equal(mine.kind, 'mine')
  assert.equal(other.kind, 'review')
  assert.equal(mine.conflict, true)
  assert.equal(buildStatus(mine.checks), 'failed')
  assert.deepEqual(mine.approvals, ['Mel'])
  assert.deepEqual(mine.requested, ['Robin'])
  assert.deepEqual(mine.comments.filter(comment => comment.incoming).map(note => note.id), ['review-3', 'inline'])
  const inline = mine.comments.find(comment => comment.id === 'inline')!
  assert.equal(inline.location, 'src/invite.ts:7')
  assert.equal(feed.tasks.length, 1)
  assert.equal(feed.tasks[0].linked, mine.id)
  assert.equal(await client.checkHead(mine), sha)
  await assert.rejects(client.checkHead({ ...mine, target: 'other' }), /目标分支/)
  assert.equal(writes.length, 0)
  await client.reply(mine, inline, 'reply')
  await client.review(other, 'findings')
  const created = await client.createPr(feed.tasks[0], 'feature/change', 'main', 'test')
  assert.equal(created.number, 401)
  assert.match(writes[0].path, /pulls\/314\/comments\/442\/replies$/)
  assert.deepEqual(writes[1].body, { body: 'findings', event: 'COMMENT', commit_id: sha })
  assert.equal(writes[2].path, '/repos/example/repository/pulls')
})

test('inline findings start independent GitHub and Azure threads on the right side', async () => {
  const writes: { path: string; body: unknown }[] = []
  const mock: Transport = async (path, body) => { writes.push({ path, body }); return {} }
  const location = { file: 'src/example.ts', line: 7 }
  const item = review(githubRepo)
  await github(githubRepo, settings, mock).review(item, 'First issue', location)
  assert.match(writes[0].path, /\/pulls\/19\/comments$/)
  assert.deepEqual(writes[0].body, { body: 'First issue', commit_id: item.head, path: location.file, line: 7, side: 'RIGHT' })
  await azure(azureRepo, settings, mock).review(review(azureRepo), 'Second issue', location)
  assert.match(writes[1].path, /\/pullrequests\/19\/threads\?/)
  assert.deepEqual(writes[1].body, { comments: [{ parentCommentId: 0, content: 'Second issue', commentType: 1 }], status: 1,
    threadContext: { filePath: '/src/example.ts', rightFileStart: { line: 7, offset: 1 }, rightFileEnd: { line: 7, offset: 1 } } })
})

test('GitHub distinguishes PR creation from discussion updates and checks every commit page', async () => {
  const client = github(githubRepo, { ...settings, pullIssues: false }, async (_path, body) => {
    const { variables } = body as { variables: { number?: number; after?: string } }
    if (!variables.number) return graph([{ ...ghPull, author: { login: 'someone' } }])
    const more = !variables.after
    return { data: { repository: { pullRequest: { headRefOid: sha, baseRefOid: ghPull.baseRefOid, commits: {
      pageInfo: { hasNextPage: more, endCursor: more ? 'page2' : null },
      nodes: [{ commit: { committedDate: more ? '2025-11-12T00:00:00Z' : '2025-12-31T00:00:00Z' } }],
    } } } } }
  })
  const [item] = (await client.sync(githubRepo, settings)).prs
  assert.equal(item.createdAt, Date.parse(ghPull.createdAt))
  assert.equal(await client.latestCommitTime!(item), Date.parse('2025-12-31T00:00:00Z'))
})

test('GitHub: issue permission failure does not erase issues or prevent reading PRs', async () => {
  const client = github(githubRepo, settings, async path => {
    if (path === '/graphql') return graph([ghPull])
    throw new Error('Missing Issues read permissions')
  })
  const result = await client.sync(githubRepo, settings)
  assert.equal(result.tasksRead, false)
  assert.equal(result.prs.length, 1)
  assert.match(result.warning!, /Issues read/)
})

const azureRepo = project({ platform: 'azure', slug: 'org/Dev Team/console', id: 'azure' })
test('Azure directory lookups do not change the origin of repository requests', async context => {
  const repo = { ...azureRepo, identity: 'REVIEWFLOW_FIXTURE_PAT' }
  const previous = process.env.REVIEWFLOW_FIXTURE_PAT
  process.env.REVIEWFLOW_FIXTURE_PAT = 'fixture'
  context.after(() => {
    if (previous === undefined) delete process.env.REVIEWFLOW_FIXTURE_PAT
    else process.env.REVIEWFLOW_FIXTURE_PAT = previous
  })
  const urls: string[] = []
  context.mock.method(globalThis, 'fetch', async (url: string) => {
    urls.push(url)
    return Response.json({})
  })
  await transport(repo, settings, 'vssps')('/org/_apis/identities')
  await transport(repo, settings)('/org/_apis/git')
  assert.deepEqual(urls, ['https://vssps.dev.azure.com/org/_apis/identities', 'https://dev.azure.com/org/_apis/git'])
})

test('ADO respects successful Retry-After and 429 across clients without replaying writes', async context => {
  const repo = { ...azureRepo, slug: 'limit/team/repo', identity: 'REVIEWFLOW_LIMIT_PAT' }
  const previous = process.env.REVIEWFLOW_LIMIT_PAT
  process.env.REVIEWFLOW_LIMIT_PAT = 'fixture'
  context.after(() => {
    if (previous === undefined) delete process.env.REVIEWFLOW_LIMIT_PAT
    else process.env.REVIEWFLOW_LIMIT_PAT = previous
  })
  let now = Date.now()
  context.mock.method(Date, 'now', () => now)
  let calls = 0
  context.mock.method(globalThis, 'fetch', async () => {
    calls++
    if (calls === 1) return Response.json({}, { headers: { 'Retry-After': '5' } })
    if (calls === 2) return Response.json({}, { status: 429 })
    return Response.json({})
  })
  const first = transport(repo, settings)
  const second = transport({ ...repo, slug: 'LIMIT/team/other' }, settings)
  await first('/limit/read')
  await assert.rejects(second('/limit/comment', {}), /限流/)
  assert.equal(calls, 1)
  now += 5000
  await assert.rejects(second('/limit/read'), /429/)
  await assert.rejects(first('/limit/read'), /限流/)
  assert.equal(calls, 2)
  now += 60000
  await first('/limit/read')
  assert.equal(calls, 3)
})

test('Azure review roster accepts only exact active identities, never the viewer, a group or an ambiguous match', async () => {
  const id = '12345678-1234-4123-8123-123456789abc'
  const person = { id, isActive: true, properties: { Account: { $value: 'author@example.org' } } }
  let value: unknown[] = [person]
  const directory: Transport = async path => {
    assert.ok(path.startsWith('/org/_apis/identities?'))
    return { value }
  }
  const lookup = (viewer: string) => azure({ ...azureRepo, viewer }, settings, undefined, directory).resolveReviewAuthor!('Author@example.org')
  assert.equal(await lookup('me'), `azure:${id}`)
  await assert.rejects(lookup(id), /自己的 PR/)
  for (value of [[person, person], [{ ...person, isContainer: true }], [{ ...person, isActive: false }], [{ ...person, properties: { Mail: { $value: 'another@example.org' } } }]]) {
    await assert.rejects(lookup('me'), /无法唯一匹配/)
  }
})

const person = { id: 'me', displayName: 'Me', uniqueName: 'owner@example.invalid' }
const reviewer = { id: 'reviewer', displayName: 'Taylor', vote: 10 }
const adoPull = {
  pullRequestId: 12, status: 'active', title: 'New component', createdBy: person, reviewers: [reviewer], creationDate: '2026-10-10T00:00:00Z',
  sourceRefName: 'refs/heads/feat/action', targetRefName: 'refs/heads/main', lastMergeSourceCommit: { commitId: sha }, lastMergeTargetCommit: { commitId: 'f'.repeat(40) },
}

test('Azure: assigned WIQL tasks, PR links, branch metadata, thread identities, checks and reply endpoint', async () => {
  const writes: { path: string; body: unknown }[] = []
  const mock: Transport = async (path, body) => {
    if (path.includes('/connectionData?')) return { authenticatedUser: person }
    assert.ok(path.includes('/org/Dev%20Team/'))
    if (path.includes('repositories/console?')) return { id: 'repo-guid', project: { id: 'project-guid' }, defaultBranch: 'refs/heads/main' }
    if (path.includes('searchCriteria.status=active')) return { value: [adoPull] }
    if (path.includes('/pullrequests/12?')) return adoPull
    if (path.includes('/threads?') && !body) return { value: [
      { id: 6, status: 'active', threadContext: { filePath: '/app.ts', rightFileStart: { line: 45 } }, comments: [
        { id: 1, content: 'Please rename', author: reviewer, commentType: 'text' }, { id: 2, content: 'system update', author: reviewer, commentType: 'system' },
      ] },
      { id: 9, status: 'fixed', comments: [{ id: 2, content: 'resolved', author: reviewer, commentType: 'text' }] },
    ] }
    if (path.includes('/statuses?')) return { value: [
      { context: { name: 'lint' }, state: 'succeeded' },
      { context: { name: 'policy' }, description: 'No status reported' },
      { context: { name: 'scan' }, state: null },
    ] }
    if (path.includes('/builds?')) return { value: [
      { id: 55, definition: { id: 2, name: 'ci' }, status: 'completed', result: 'failed' },
      { id: 44, definition: { id: 2, name: 'ci' }, status: 'completed', result: 'succeeded' },
    ] }
    if (path.includes('/wiql?')) { assert.match(JSON.stringify(body), /@Me/); return { workItems: [{ id: 1234 }] } }
    if (path.includes('/workitems?')) return { value: [{ id: 1234, fields: {
      'System.Title': 'Add dates', 'System.Description': '<div>Hello &amp; world</div>', 'System.AreaPath': 'Dev Team\\Finance',
    }, relations: [{ rel: 'ArtifactLink', url: 'vstfs:///Git/PullRequestId/project-guid%2Frepo-guid%2F12' }] }] }
    writes.push({ path, body })
    return { pullRequestId: 15 }
  }
  const client = azure(azureRepo, settings, mock)
  const result = await client.sync(azureRepo, settings)
  const [item] = result.prs
  assert.equal(item.kind, 'mine')
  assert.equal(item.authorId, person.id)
  assert.equal(item.authorAccount, person.uniqueName)
  assert.equal(item.source, 'feat/action')
  assert.equal(item.head, sha)
  assert.equal(await client.checkHead(item), sha)
  await assert.rejects(client.checkHead({ ...item, target: 'other' }), /目标分支/)
  assert.deepEqual(item.approvals, ['Taylor'])
  assert.equal(buildStatus(item.checks), 'failed')
  assert.deepEqual(item.checks.map(check => [check.name, check.status]), [
    ['ci', 'failed'], ['lint', 'passed'], ['policy', 'none'], ['scan', 'none'],
  ])
  assert.equal(item.checks[2].detail, 'No status reported')
  assert.equal(item.comments.length, 2)
  assert.equal(item.comments[0].location, '/app.ts:45')
  assert.equal(item.comments[1].incoming, false)
  const [task] = result.tasks
  assert.equal(task.area, 'org/Dev Team/Finance')
  assert.equal(task.linkedRepo, 'repo-guid')
  assert.equal(task.linkedNumber, 12)
  assert.equal(task.description, 'Hello & world')
  assert.equal(writes.length, 0)
  await client.reply(item, item.comments[0], 'new reply')
  await client.review(item, 'review')
  assert.equal((await client.createPr(task, 'feat/dates', 'main', 'description')).number, 15)
  assert.match(writes[0].path, /threads\/6\/comments/)
  assert.match(writes[1].path, /threads\?/)
  assert.deepEqual((writes[2].body as { workItemRefs: unknown }).workItemRefs, [{ id: '1234' }])
})

test('Azure skips own PR detail calls when only reviewing other authors', async () => {
  const repo = { ...azureRepo, manageEnabled: false }
  const config = { ...settings, onlyAutoReviews: true, pullTasks: false }
  const calls: string[] = []
  const client = azure(repo, config, async path => {
    calls.push(path)
    if (path.includes('/connectionData?')) return { authenticatedUser: person }
    if (path.includes('repositories/console?')) return { id: 'repo-guid', project: { id: 'project-guid' } }
    if (path.includes('searchCriteria.status=active')) return { value: [adoPull, { ...adoPull, pullRequestId: 13, createdBy: reviewer }] }
    throw Error(`Unexpected detail call: ${path}`)
  })
  const result = await client.sync(repo, config)
  assert.deepEqual(result.prs.map(item => item.number), [13])
  assert.equal(calls.length, 3)
})

test('scoped Azure sync avoids per-PR fan-out and requires active published PRs even for tracked authors', async () => {
  const config = { ...settings, onlyAutoReviews: true, pullTasks: false, reviewRules: [{ project: azureRepo.id, author: 'azure:reviewer', enabled: true }] }
  const published = { ...adoPull, createdBy: reviewer, isDraft: false, creationDate: new Date().toISOString() }
  const entries = [published, { ...published, pullRequestId: 13, isDraft: true },
    { ...published, pullRequestId: 14, status: 'completed' }, { ...published, pullRequestId: 15, status: 'abandoned' },
    { ...published, pullRequestId: 16, isDraft: undefined }, { ...published, pullRequestId: 17, createdBy: { id: 'other' } }]
  const calls: string[] = []
  let fresh = published
  const mock: Transport = async path => {
    calls.push(path)
    if (path.includes('/connectionData?')) return { authenticatedUser: person }
    if (path.includes('repositories/console?')) return { id: 'repo-guid', project: { id: 'project-guid' } }
    if (path.includes('searchCriteria.status=active')) return { value: entries }
    if (path.includes('/pullrequests/12?')) return fresh
    return { value: [] }
  }
  const client = azure(azureRepo, config, mock)
  const feed = await client.sync(azureRepo, config, new Set(['azure:pr:12']))
  assert.equal(calls.length, 3)
  assert.deepEqual(feed.prs.filter(pr => visibleInReviewList(pr, config)).map(pr => pr.number), [12])
  const pr = feed.prs[0]
  assert.equal(pr.detailsDeferred, true)
  assert.equal(visibleInReviewList({ ...pr, closed: true }, config), false)
  const synced = azure(feed.project, config, mock)
  fresh = { ...published, isDraft: true }
  await assert.rejects(synced.reviewDetails!(pr), /已变化/)
  assert.equal(calls.length, 4)
  fresh = { ...published, status: 'completed' }
  await assert.rejects(synced.checkHead(pr), /已关闭/)
  assert.equal(calls.length, 5)
})

test('Azure PR activity uses the maximum committer time across pages, not the tip or the author date', async () => {
  const client = azure(azureRepo, settings, async (path, _body, _verb, page) => {
    const params = new URL(path, 'https://dev.azure.com').searchParams
    assert.ok(page)
    if (!params.has('continuationToken')) page.continuation = 'more+/='
    else assert.equal(params.get('continuationToken'), 'more+/=')
    return { value: [{ committer: { date: page.continuation ? '2026-12-01T00:00:00Z' : '2026-12-17T00:00:00Z' },
      author: { date: '2026-12-20T00:00:00Z' } }] }
  })
  assert.equal(await client.latestCommitTime!(review(azureRepo)), Date.parse('2026-12-17T00:00:00Z'))
})

test('Azure: sync reads beyond 600 active PRs and fetches overlapping page entries only once', async () => {
  const config = { ...settings, pullTasks: false, reviewRules: [{ project: azureRepo.id, author: 'azure:watched', enabled: true }] }
  const ids = Array.from({ length: 704 }, (_, i) => i + 1)
  ids.splice(500, 0, 500)
  const entry = (number: number) => ({
    ...adoPull, pullRequestId: number,
    createdBy: number === 1 ? person : number === 500 ? { id: 'watched' } : reviewer,
  })
  const details: number[] = []
  const mock: Transport = async path => {
    if (path.includes('/connectionData?')) return { authenticatedUser: person }
    if (path.includes('repositories/console?')) return { id: 'repo-guid', project: { id: 'project-guid' } }
    if (path.includes('searchCriteria.status=active')) {
      const params = new URL(path, 'https://dev.azure.com').searchParams
      const start = Number(params.get('$skip'))
      return { value: ids.slice(start, start + Number(params.get('$top'))).map(entry) }
    }
    const match = path.match(/\/pullrequests\/(\d+)\?/)
    if (!match) return { value: [] }
    const number = Number(match[1])
    details.push(number)
    return { ...entry(number), description: 'Full description' }
  }
  const client = azure(azureRepo, config, mock)
  const result = await client.sync(azureRepo, config, new Set([`${azureRepo.id}:pr:704`]))
  assert.deepEqual(details, [1, 500, 704])
  assert.deepEqual(result.prs.map(item => item.number), [...new Set(ids)])
  const deferred = result.prs[1]
  assert.equal(deferred.detailsDeferred, true)
  const synced = azure(result.project, config, mock)
  assert.ok(synced.reviewDetails)
  assert.equal((await synced.reviewDetails(deferred)).description, 'Full description')
  await assert.rejects(synced.reviewDetails({ ...deferred, head: 'a'.repeat(40) }), /已变化/)
})

test('identity selection never shares credential aliases implicitly across providers', () => {
  const config = { ...settings, githubIdentity: 'REVIEWFLOW_DESIGN_TOKEN', azureIdentity: 'REVIEWFLOW_TEAM_PAT' }
  assert.equal(identity(githubRepo, config), config.githubIdentity)
  assert.equal(identity(azureRepo, config), config.azureIdentity)
  assert.equal(identity({ ...azureRepo, identity: 'REVIEWFLOW_FINANCE_PAT' }, config), 'REVIEWFLOW_FINANCE_PAT')
  assert.equal(validIdentity('github', 'REVIEWFLOW_ADO_PAT'), false)
  assert.equal(validIdentity('azure', 'REVIEWFLOW_DEV_TOKEN'), false)
  assert.equal(validIdentity('github', 'gh'), true)
  assert.equal(validIdentity('azure', 'az'), true)
  assert.equal(validIdentity('azure', 'gh'), false)
  assert.equal(validIdentity('github', 'gh:personal'), true)
  assert.equal(validIdentity('github', 'gcm:work_org'), true)
  for (const input of ['gh:', 'gcm:--help', 'gh:two names', 'gcm:name\nhost=other', 'gh:https://github.com', 'gh:github_pat_example']) {
    assert.equal(validIdentity('github', input), false)
  }
  assert.equal(validIdentity('azure', 'gh:personal'), false)
  assert.equal(validIdentity('local', 'gcm:work_org'), false)
})

test('GitHub account discovery separates sources and does not expose helper diagnostics', async () => {
  const result = await githubAccounts(async (program, args, options) => {
    if (program === 'gh') {
      assert.equal(args.includes('--show-token'), false)
      return 'Personal\npersonal\nnot a login\n'
    }
    assert.equal(options?.includeStderr, true)
    return 'work_org\r\nPersonal\r\n'
  })
  assert.deepEqual(result.accounts.map(account => account.reference), ['gh:Personal', 'gcm:work_org', 'gcm:Personal'])
  const partial = await githubAccounts(async program => {
    if (program === 'git') throw new Error('sensitive helper diagnostic')
    return 'Personal'
  })
  assert.deepEqual(partial.accounts.map(account => account.login), ['Personal'])
  assert.equal(partial.warnings.length, 1)
  assert.doesNotMatch(JSON.stringify(partial), /sensitive/)
})

test('concurrent GitHub account requests verify each viewer and never use the global fallback', async context => {
  const execute: Parameters<typeof githubAccountAuthorization>[2] = async (program, args, options) => {
    if (program === 'gh') {
      assert.deepEqual(args, ['auth', 'token', '--hostname', 'github.com', '--user', 'personal'])
      return 'personal-fixture\n'
    }
    assert.deepEqual(args, ['credential-manager', 'get'])
    assert.equal(options?.input, 'protocol=https\nhost=github.com\nusername=work_org\n\n')
    return 'username=work_org\r\npassword=work-fixture\r\n\r\n'
  }
  let mismatched = false
  context.mock.method(globalThis, 'fetch', async (url: string, options: RequestInit) => {
    assert.equal(url, 'https://api.github.com/user')
    assert.equal(options.redirect, 'error')
    const auth = new Headers(options.headers).get('authorization')
    return Response.json({ login: mismatched || auth === 'Bearer personal-fixture' ? 'Personal' : 'work_org' })
  })
  const [personal, work] = await Promise.all([
    githubAccountAuthorization('gh:personal', false, execute), githubAccountAuthorization('gcm:work_org', true, execute),
  ])
  assert.equal(personal, 'Bearer personal-fixture')
  assert.equal(work, `Basic ${Buffer.from('x-access-token:work-fixture').toString('base64')}`)
  mismatched = true
  await assert.rejects(githubAccountAuthorization('gcm:work_org', false, execute), /身份.*不符/)
  await assert.rejects(githubAccountAuthorization('gh:personal', false, async () => { throw new Error('private diagnostic') }),
    (error: Error) => error.message.includes('重新登录') && !error.message.includes('private diagnostic'))
})

test('GitHub sync rejects a viewer mismatch even when the PR classification override matches', async () => {
  const client = github({ ...githubRepo, identity: 'gh:work_org', user: githubUser.login }, settings, async () => graph([ghPull]))
  await assert.rejects(client.sync(githubRepo, settings), /账号.*绑定不一致/)
})

test('GitHub sync omits only unavailable team names for a restricted account and keeps pagination and checks', async () => {
  const queries: string[] = []
  const limited = { ...settings, pullIssues: false }
  const client = github(githubRepo, limited, async (_path, body) => {
    const { query, variables } = body as { query: string; variables: { after?: string; checks: boolean } }
    queries.push(query)
    assert.equal(variables.checks, true)
    if (queries.length === 1) return { errors: [{ message: "The 'name' field requires one of the following scopes: ['read:org', 'read:discussion']", path: null }] }
    return graph([{ ...ghPull, number: variables.after ? 222 : 111,
      reviewRequests: { nodes: [{ requestedReviewer: { login: 'Robin' } }, { requestedReviewer: { __typename: 'Team' } }] } }], !variables.after)
  })
  const result = await client.sync(githubRepo, limited)
  assert.equal(queries.length, 3)
  assert.match(queries[0], /on Team/)
  for (const query of queries.slice(1)) assert.doesNotMatch(query, /on Team/)
  assert.deepEqual(result.prs.map(pr => pr.number), [111, 222])
  assert.deepEqual(result.prs[0].requested, ['Robin', '团队（名称不可见）'])
  assert.equal(result.prs[0].checks.length, 2)
  const denied = github(githubRepo, limited, async () => ({ errors: [{ message: 'Repository access denied' }] }))
  await assert.rejects(denied.sync(githubRepo, limited), /Repository access denied/)
})

test('a GitHub approval on an old commit never marks the newly pushed one as approved', async () => {
  const provider = github(githubRepo, { ...settings, pullIssues: false }, async () => graph([{
    ...ghPull, author: { login: 'someoneelse' }, reviews: { nodes: [{ id: 'my-review', author: githubUser, state: 'APPROVED', body: '', commit: { oid: 'a'.repeat(40) } }] },
  }]))
  const [pr] = (await provider.sync(githubRepo, settings)).prs
  assert.equal(pr.myApproval, 'previous')
})

test('GitHub extracts failed check run HTML text and annotations and forwards them to Codex prompts', async () => {
  const provider = github(githubRepo, { ...settings, pullIssues: false }, async () => graph([{
    ...ghPull,
    commits: { nodes: [{ commit: { statusCheckRollup: { contexts: { nodes: [
      {
        name: 'GitOps/AdvancedSecurity', status: 'COMPLETED', conclusion: 'FAILURE', detailsUrl: 'https://aka.ms/1es-gitops',
        title: 'Dependency Review', summary: 'Dependency review detected vulnerable',
        text: '<table><tr><td>vite</td><td>tools/app/package-lock.json</td><td>8.3.0</td><td>Critical</td></tr></table>',
        annotations: { nodes: [{ path: 'tools/app/package-lock.json', annotationLevel: 'FAILURE', title: 'GHSA-1', message: 'Upgrade vite' }] },
      },
      { name: 'CodeQL', status: 'COMPLETED', conclusion: 'SUCCESS', title: 'No alerts', text: 'verbose passing text' },
    ] } } } }] },
  }]))
  const [pr] = (await provider.sync(githubRepo, settings)).prs
  const failed = pr.checks.find(check => check.name === 'GitOps/AdvancedSecurity')!
  assert.equal(failed.status, 'failed')
  assert.match(failed.detail || '', /Dependency Review/)
  assert.match(failed.detail || '', /vite \| tools\/app\/package-lock\.json \| 8\.3\.0 \| Critical/)
  assert.match(failed.detail || '', /GHSA-1: Upgrade vite/)
  assert.doesNotMatch(failed.detail || '', /<table>/)
  const passed = pr.checks.find(check => check.name === 'CodeQL')!
  assert.equal(passed.detail, 'No alerts')
  const prompt = promptFor({
    kind: 'edit', cwd: '.', writable: true, item: pr, patch: '', comments: [], history: [],
    instruction: 'Fix failing checks', signal: new AbortController().signal, onStage: () => {}, onThread: () => {},
  })
  assert.match(prompt, /tools\/app\/package-lock\.json/)
  assert.doesNotMatch(prompt, /verbose passing text/)
})

test('Azure and GitHub providers load PR commit history with iteration numbers and worker caches by base:head', async t => {
  const adoRepo = project({ platform: 'azure', slug: 'org/team/repo' })
  const adoItem = review(adoRepo, {
    number: 42,
    url: 'https://dev.azure.com/org/team/_git/repo/pullrequest/42',
    base: 'a'.repeat(40),
    head: 'c'.repeat(40),
  })
  let adoCalls = 0
  const adoClient = azure(adoRepo, settings, async path => {
    adoCalls++
    assert.match(path, /\/pullrequests\/42\/iterations\?includeCommits=true&api-version=7\.1$/)
    return {
      value: [
        {
          id: 1,
          commits: [
            { commitId: 'b'.repeat(40), comment: 'Second commit\nbody', author: { name: 'Alice', date: '2026-12-20T02:00:00Z' } },
            { commitId: '1'.repeat(40), comment: 'First commit', author: { name: 'Alice', date: '2026-12-20T01:00:00Z' } },
          ],
        },
        {
          id: 2,
          commits: [
            { commitId: 'c'.repeat(40), comment: 'Address review', committer: { name: 'Alice', date: '2026-12-21T03:00:00Z' } },
          ],
        },
      ],
    }
  })
  const store = testStore(t)
  store.put('project', adoRepo)
  store.put('item', adoItem)
  const service = new Service(store, () => adoClient)
  const first = await service.worker.loadCommits(adoItem.id)
  assert.equal(first.source, 'remote')
  assert.equal(adoCalls, 1)
  assert.deepEqual(first.commits.map(c => [c.sha[0], c.iteration, c.title]), [
    ['1', 1, 'First commit'],
    ['b', 1, 'Second commit'],
    ['c', 2, 'Address review'],
  ])
  assert.equal(first.commits[2].url, `https://dev.azure.com/org/team/_git/repo/commit/${'c'.repeat(40)}`)

  // Second read hits cache with zero extra ADO calls.
  const second = await service.worker.loadCommits(adoItem.id)
  assert.equal(second.source, 'cache')
  assert.equal(adoCalls, 1)
  assert.equal(second.commits.length, 3)

  // GitHub commit history pagination and URL formatting.
  const ghItem = review(githubRepo, { number: 7, url: 'https://github.com/acme/repo/pull/7', base: 'a'.repeat(40), head: 'd'.repeat(40) })
  const ghClient = github(githubRepo, settings, async path => {
    assert.match(path, /\/pulls\/7\/commits\?per_page=100&page=1$/)
    return [{
      sha: 'd'.repeat(40),
      html_url: `https://github.com/acme/repo/commit/${'d'.repeat(40)}`,
      author: { login: 'octo' },
      commit: { message: 'Fix race condition\n\ndetails', author: { name: 'Octocat', date: '2026-12-22T05:00:00Z' } },
    }]
  })
  const ghCommits = await ghClient.commits!(ghItem)
  assert.equal(ghCommits.length, 1)
  assert.equal(ghCommits[0].title, 'Fix race condition')
  assert.equal(ghCommits[0].author, 'Octocat')
  assert.equal(ghCommits[0].url, `https://github.com/acme/repo/commit/${'d'.repeat(40)}`)
})

test('Azure reviewThreads parses thread statuses cleanly for lightweight resolution sync', async () => {
  const adoItem = review(azureRepo, { number: 42 })
  const calls: string[] = []
  const client = azure({ ...azureRepo, account: person.id, viewer: person.id }, settings, async path => {
    calls.push(path)
    return {
      value: [
        { id: 10, status: 'Closed', threadContext: { filePath: '/src/a.ts', rightFileStart: { line: 4 } }, comments: [{ id: 1, content: '[ReviewFlow] Code Review\n\n<!-- reviewflow:aaaaaaaaaaaaaaaaaaaaaaaa -->', author: person, publishedDate: '2026-12-30T10:00:00Z' }] },
        { id: 11, status: 'WontFix', threadContext: { filePath: '/src/b.ts', rightFileStart: { line: 8 } }, comments: [{ id: 1, content: '[ReviewFlow] Code Review\n\n<!-- reviewflow:bbbbbbbbbbbbbbbbbbbbbbbb -->', author: person, publishedDate: '2026-12-30T10:01:00Z' }] },
        { id: 12, status: 2, comments: [{ id: 1, content: '[ReviewFlow] Code Review\n\n<!-- reviewflow:cccccccccccccccccccccccc -->', author: person, publishedDate: '2026-12-30T10:02:00Z' }] },
        { id: 13, status: 'active', comments: [{ id: 1, content: '[ReviewFlow] Code Review\n\n<!-- reviewflow:dddddddddddddddddddddddd -->', author: person, publishedDate: '2026-12-30T10:03:00Z' }] },
      ],
    }
  })
  const comments = await client.reviewThreads!(adoItem)
  assert.equal(calls.length, 1)
  assert.match(calls[0], /\/pullrequests\/42\/threads\?api-version=7\.1$/)
  assert.deepEqual(comments.map(c => [c.thread, c.resolved, c.threadStatus]), [
    ['10', true, 'closed'],
    ['11', true, 'wontFix'],
    ['12', true, 'fixed'],
    ['13', false, 'active'],
  ])
})
