import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { createHmac, randomUUID } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import { type AddressInfo } from 'node:net'
import { Store } from '../server/store'
import { Service } from '../server/service'
import { httpServer } from '../server/http'
import { prCommand } from '../server/prCommands'
import { cachedCommitTime, git, inspectTree, localReview, release, validateRoot } from '../server/git'
import { sampleSource } from '../server/sample'
import { reconcile } from '../server/reconcile'
import { promptFor, type Assistant } from '../server/codex'
import type { ThreadReader } from '../server/conversations'
import { initialize, type PlatformClient } from '../server/providers/api'
import { needsApproval, noFindings, reviewAuthorKey, reviewRequest, reviewToken, type WorkItem } from '../shared/model'
import { defaultPasses } from '../shared/review'
import { answer, directory, feed, project, review, ruleFor } from './support'

const mockProvider: PlatformClient = {
  async sync() { throw Error('No external sync in tests') },
  async checkHead(item) { return item.head },
  async reply() { throw Error('Unexpected publication') },
  async review() { throw Error('Unexpected publication') },
  async createPr() { throw Error('Unexpected publication') },
}

function setup(context: TestContext, assistant: Assistant, provider = mockProvider, threads?: ThreadReader) {
  const home: string = directory(context, async () => { await service.stop(); store.close() })
  const store: Store = new Store(join(home, 'data'))
  store.put('config', { ...store.settings, root: join(home, 'trees') })
  const service: Service = new Service(store, () => provider, assistant, threads)
  return { service, store, home }
}

async function settle(service: Service) {
  await service.sync()
  await service.worker.idle()
  await service.worker.idle()
}

test('read-only Git review uses a registered detached worktree, retains history and detects actual edits', async context => {
  let calls = 0
  const { service, store } = setup(context, async request => {
    calls++
    assert.equal(request.writable, false)
    assert.equal(request.kind, 'review')
    assert.match(request.patch, /-.*new Set/)
    request.onThread('test-thread')
    return answer({ summary: 'Removed duplicate check', findings: [{ file: 'invite.mjs', line: 2, priority: 'P2', text: 'Restore unique addresses.' }] })
  })
  const repo = await service.sample()
  await settle(service)
  const item = store.rows('item')[0]
  assert.equal(item.state, 'done', item.note)
  assert.equal(item.findings?.length, 1)
  assert.equal(store.rows('session')[0].thread, 'test-thread')
  const tree = store.rows('tree')[0]
  assert.notEqual(tree.path, repo.path)
  const diff = await service.diff(tree.id)
  assert.equal(diff.kind, 'review')
  assert.deepEqual(diff.files, ['invite.mjs'])
  assert.equal((await inspectTree(tree)).head, item.head)
  await settle(service)
  assert.equal(calls, 1)
  const external = join(tree.path, 'manual.txt')
  writeFileSync(external, 'preserve me')
  assert.match((await service.inspect())[0].blocked!, /未提交/)
  await assert.rejects(release(store, tree.id), /未提交/)
  assert.equal(readFileSync(external, 'utf8'), 'preserve me')
  assert.equal(await git(repo.path, ['status', '--porcelain']), '')
  assert.throws(() => validateRoot(join(repo.path, 'trees'), [repo], store.home), /数据目录/)
  assert.throws(() => validateRoot(join(repo.path, 'trees'), [repo], join(store.settings.root, 'other')), /源码目录/)
})

test('clean snapshots can be reclaimed and recreated without losing chat or touching the source', async context => {
  const { service, store } = setup(context, async () => answer())
  const repo = await service.sample()
  await settle(service)
  const tree = store.rows('tree')[0]
  const count = store.messages().length
  assert.equal((await service.inspect())[0].blocked, '')
  const response = await service.cleanup({ ids: [tree.id] })
  assert.deepEqual(response.skipped, [])
  assert.equal(existsSync(tree.path), false)
  assert.equal(existsSync(repo.path), true)
  assert.equal(store.messages().length, count)
  await assert.rejects(release(store, tree.id), /未登记/)
  const item = store.rows('item')[0]
  service.submit({ item: item.id, nonce: randomUUID(), intent: 'ask', text: 'What was checked?' })
  await service.worker.idle()
  assert.equal(store.rows('tree').length, 1)
  assert.equal(store.get('item', item.id)?.state, 'done')
})

test('local tasks ask one question, resume, pass a real test command and preserve isolated changes', async context => {
  const { service, store } = setup(context, async request => {
    if (request.kind === 'implement') return answer({ question: 'Case sensitive?', choices: ['Yes', 'No'] })
    if (request.kind === 'answer') {
      assert.equal(request.writable, true)
      assert.match(request.instruction, /No/)
      writeFileSync(join(request.cwd, 'invite.mjs'), 'export function inviteMembers(emails, send) { const unique = new Set(emails.map(email => email.trim().toLowerCase())); for (const email of unique) send(email); return unique.size }\n')
    }
    return answer({ summary: 'Updated' })
  })
  const path = await sampleSource(store.home)
  const repo = await service.project({ platform: 'local', path, slug: 'fixture', mode: 'edit', confirm: 'fixture', test: 'node' })
  await settle(service)
  const original = readFileSync(join(path, 'invite.mjs'), 'utf8')
  const item = service.localTask({ project: repo.id, title: 'deduplicate', description: 'Restore recipient normalization' })
  await service.worker.idle()
  assert.equal(store.get('item', item.id)?.state, 'waiting')
  const tree = store.rows('tree').find(entry => entry.item === item.id)!
  assert.ok(tree)
  service.submit({ item: item.id, nonce: randomUUID(), text: 'No', intent: 'answer' })
  await service.worker.idle()
  const updated = store.get('item', item.id)!
  assert.equal(updated.state, 'local', updated.note)
  assert.match(updated.checkResult!, /测试通过/)
  assert.equal(readFileSync(join(path, 'invite.mjs'), 'utf8'), original)
  const preview = await service.diff(tree.id)
  assert.deepEqual(preview.files, ['invite.mjs'])
  assert.match(preview.patch, /new Set/)
  assert.ok(store.messages(item.session).some(message => message.text === 'No'))
  assert.equal(store.rows('tree').filter(entry => entry.item === item.id).length, 1)
  assert.ok((await service.inspect()).find(entry => entry.id === tree.id)?.blocked)
})

test('a failing agent is reported, a deliberate retry runs once and repeated sync does not retry it', async context => {
  let attempts = 0
  const { service, store } = setup(context, async () => {
    if (++attempts === 1) throw new Error('CLI not logged in')
    return answer()
  })
  await service.sample()
  await settle(service)
  const job = store.rows('run')[0]
  assert.equal(job.state, 'failed')
  await settle(service)
  assert.equal(attempts, 1)
  service.worker.retry(job.id)
  await service.worker.idle()
  assert.equal(store.get('run', job.id)?.state, 'done')
  assert.equal(attempts, 2)
})

test('queued user feedback is serialized and duplicate message IDs do not trigger two runs', async context => {
  let running = 0
  let peak = 0
  const { service, store } = setup(context, async () => {
    running++
    peak = Math.max(peak, running)
    await new Promise(resolve => setTimeout(resolve, 5))
    running--
    return answer()
  })
  await service.sample()
  await settle(service)
  const input = { item: store.rows('item')[0].id, nonce: randomUUID(), text: 'Review edge cases', intent: 'suggest' }
  service.submit(input)
  service.submit(input)
  service.submit({ ...input, nonce: randomUUID(), text: 'What changed?', intent: 'ask' })
  await service.worker.idle()
  assert.equal(peak, 1)
  assert.equal(store.rows('run').length, 3)
  assert.deepEqual(store.rows('run').map(job => job.state), ['done', 'done', 'done'])
  assert.equal(store.messages().filter(message => message.role === 'user').length, 2)
})

test('own review decisions are applied to matched comments and replies are drafts by default', async context => {
  const { service, store } = setup(context, async request => {
    assert.equal(request.kind, 'validate')
    assert.equal(request.writable, false)
    return answer({ decisions: [{ id: 'c1', action: 'reply', reason: 'Already done', reply: 'Handled upstream.' }] })
  })
  const path = await sampleSource(store.home)
  const repo = project({ platform: 'local', slug: 'fixture', path })
  const item: WorkItem = { ...await localReview(repo), kind: 'mine', comments: [{ id: 'c1', thread: '12', body: 'Is this missing?', location: 'invite.mjs:4', author: 'Jo', updated: 20, incoming: true, resolved: false }] }
  reconcile(store, [feed(repo, [item])])
  service.worker.pump(); await service.worker.idle()
  assert.equal(store.get('item', item.id)?.comments[0].reply, 'Handled upstream.')
  assert.equal(store.get('item', item.id)?.comments[0].published, undefined)
  reconcile(store, [feed(repo, [item])])
  assert.equal(store.rows('run').length, 1)
})

test('a linked own PR resumes the original thread and reuses its clean worktree only for reading', async context => {
  const original = randomUUID()
  const records: Awaited<ReturnType<ThreadReader>> = []
  const reader: ThreadReader = async thread => records.filter(entry => !thread || entry.id === thread)
  const calls: string[] = []
  const { service, store } = setup(context, async request => {
    calls.push(request.kind)
    if (request.kind === 'chat') {
      assert.equal(request.thread, original)
      assert.equal(request.cwd, path)
      assert.equal(request.writable, false)
      assert.deepEqual(request.comments.map(note => note.id), ['follow-up'])
      assert.match(promptFor(request), /Original design intent/)
      request.onThread(original)
      return answer({ summary: 'Rechecked in original context' })
    }
    if (request.kind === 'validate') {
      assert.equal(request.thread, original)
      assert.equal(request.cwd, path)
      assert.equal(request.writable, false)
      assert.equal(store.rows('tree').length, 0)
      request.onThread(original)
      const prompt = promptFor(request)
      assert.match(prompt, /Original design intent/)
      assert.doesNotMatch(prompt, /Unrelated thread/)
      return answer({ decisions: [{ id: 'follow-up', action: 'fix', reason: 'Restore dedupe', reply: '' }] })
    }
    assert.equal(request.kind, 'edit')
    assert.equal(request.writable, true)
    assert.notEqual(request.cwd, path)
    assert.equal(request.thread, undefined)
    request.onThread('isolated-edit')
    return answer()
  }, mockProvider, reader)
  const path = await sampleSource(store.home)
  const repo = project({ path, mode: 'edit' })
  const comparison = await localReview({ ...repo, platform: 'local' })
  const branch = (await git(path, ['branch', '--show-current'])).trim()
  const originUrl = `https://github.com/${repo.slug}.git`
  await git(path, ['remote', 'add', 'origin', originUrl])
  const item = review(repo, { kind: 'mine', author: 'Owner', source: branch, head: comparison.head, base: comparison.base })
  const record = { id: original, cwd: path, name: 'Feature implementation', updatedAt: 55, gitInfo: { branch, originUrl } }
  records.push(record, { ...record, id: randomUUID(), gitInfo: { branch, originUrl: 'https://github.com/other/repo.git' } },
    { ...record, id: randomUUID(), gitInfo: { branch: 'other', originUrl } }, { ...record, id: randomUUID(), ephemeral: true })
  reconcile(store, [feed(repo, [item])])
  assert.deepEqual((await service.conversations.candidates(item.id)).map(candidate => candidate.thread), [original])
  const link = { item: item.id, head: item.head, thread: original }
  await assert.rejects(service.conversations.bind({ ...link, thread: records[1].id }), /找不到匹配/)
  await assert.rejects(service.conversations.bind({ ...link, head: 'old' }), /已更新/)
  await service.conversations.bind(link)
  assert.equal(store.rows('conversation')[0].cwd, path)
  const note = { id: 'prior', thread: '123', author: 'Owner', body: 'Original design intent', location: 'invite.mjs:2', incoming: false, resolved: false, updated: 10 }
  item.comments = [note, { ...note, id: 'other', thread: '124', body: 'Unrelated thread' },
    { ...note, id: 'follow-up', author: 'Taylor', incoming: true, body: 'What about duplicate invitations?', updated: 20 }]
  reconcile(store, [feed(repo, [item])])
  service.worker.pump(); await service.worker.idle()
  const saved = store.get('item', item.id)!
  assert.equal(saved.state, 'done', saved.note)
  assert.deepEqual(calls, ['validate', 'edit'])
  assert.equal(store.rows('tree').length, 1)
  assert.notEqual(store.rows('tree')[0].path, path)
  assert.equal(store.threadFor(item.session, repo.id, true), 'isolated-edit')
  assert.equal(store.threadFor(item.session, repo.id, false), undefined)
  const recheck = { item: item.id, head: item.head, comment: 'follow-up', updated: 20, nonce: randomUUID() }
  assert.throws(() => service.recheck({ ...recheck, head: 'stale' }), /已更新/)
  assert.throws(() => service.recheck({ ...recheck, comment: 'prior' }), /已更新/)
  assert.throws(() => service.recheck({ ...recheck, updated: 1 }), /已更新/)
  service.recheck(recheck)
  await service.worker.idle()
  service.recheck(recheck)
  await service.worker.idle()
  assert.deepEqual(calls, ['validate', 'edit', 'chat'])
  assert.equal(store.messages(item.session).at(-1)?.text, 'Rechecked in original context')
  assert.deepEqual(store.get('item', item.id)?.comments, saved.comments)
  assert.equal(store.rows('publication').length, 0)
  assert.equal(store.rows('tree').length, 1)
  assert.equal(await git(path, ['status', '--porcelain']), '')
  writeFileSync(join(path, 'keep.txt'), 'do not touch')
  assert.equal(await service.conversations.resolve(item, repo), undefined)
  assert.match(store.messages(item.session).at(-1)!.text, /未提交改动/)
  await service.conversations.bind({ ...link, thread: null })
  assert.equal(store.rows('conversation').length, 0)
  assert.equal(readFileSync(join(path, 'keep.txt'), 'utf8'), 'do not touch')
})

test('a linked clean checkout needs no managed worktree for repeated read-only checks', async context => {
  const original = randomUUID()
  const calls: string[] = []
  const records: Awaited<ReturnType<ThreadReader>> = []
  const { service, store } = setup(context, async request => {
    assert.equal(request.thread, original)
    request.onThread(original)
    calls.push(request.cwd)
    return answer()
  }, mockProvider, async () => records)
  const path = await sampleSource(store.home)
  const repo = project()
  const comparison = await localReview({ ...repo, path, platform: 'local' })
  const branch = (await git(path, ['branch', '--show-current'])).trim()
  const originUrl = `https://github.com/${repo.slug}.git`
  await git(path, ['remote', 'add', 'origin', originUrl])
  const pr = review(repo, { kind: 'mine', source: branch, head: comparison.head, base: comparison.base })
  const nested = join(path, 'src')
  mkdirSync(nested, { recursive: true })
  await git(path, ['checkout', '--detach', '--quiet', comparison.head])
  records.push({ id: original, cwd: nested, updatedAt: 55, gitInfo: { sha: comparison.head, originUrl } })
  reconcile(store, [feed(repo, [pr])])
  assert.equal((await service.conversations.candidates(pr.id))[0].cwd, nested)
  await service.conversations.bind({ item: pr.id, head: pr.head, thread: original })
  assert.equal(store.rows('conversation')[0].cwd, path)
  for (const text of ['First', 'Second']) {
    service.submit({ item: pr.id, intent: 'ask', nonce: randomUUID(), text })
    await service.worker.idle()
    const saved = store.get('item', pr.id)!
    assert.equal(saved.state, 'done', saved.note)
  }
  assert.deepEqual(calls, [path, path])
  assert.deepEqual(store.rows('tree'), [])
  assert.equal(existsSync(join(store.home, 'repositories')), false)
  assert.equal(await service.conversations.resolve({ ...pr, head: 'c'.repeat(40) }, repo), undefined)
  assert.equal(await service.conversations.resolve({ ...pr, source: 'different' }, repo), undefined)
  await assert.rejects(service.conversations.candidates('other'), /只能为/)
})

test('deferred Azure details preserve local work and reject an obsolete PR version', async context => {
  const repo = project({ platform: 'azure', slug: 'org/team/project' })
  const row = review(repo, { detailsDeferred: true })
  const { service, store } = setup(context, async () => answer(), {
    ...mockProvider,
    async reviewDetails() {
      return { description: 'Full PR', comments: [], checks: [{ name: 'ci', status: 'failed' }], updated: 123 }
    },
  })
  reconcile(store, [feed(repo, [row])])
  const pending = service.worker.loadReviewDetails(row.id)
  const changed = { ...row, head: 'e'.repeat(40) }
  reconcile(store, [feed(repo, [changed])])
  await assert.rejects(pending, /已变化/)
  assert.equal(store.get('item', row.id)?.detailsDeferred, true)
  await service.worker.loadReviewDetails(row.id)
  const loaded = store.get('item', row.id)!
  assert.equal(loaded.description, 'Full PR')
  assert.equal(loaded.head, changed.head)
  assert.equal(loaded.checks[0].status, 'failed')
  assert.equal(loaded.detailsDeferred, false)
  assert.equal(store.rows('run').length, 0)
})

test('HTTP integration: local-only API, signed webhook wakeups, validation, snapshot and project modes', async context => {
  const { service, store } = setup(context, async () => answer())
  const server = httpServer(service)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  const url = `http://127.0.0.1:${port}`
  const headers = { 'X-ReviewFlow-Client': 'local', 'Content-Type': 'application/json' }
  const post = (endpoint: string, value: unknown) => fetch(`${url}/api/${endpoint}`, { method: 'POST', headers, body: JSON.stringify(value) })
  const key = randomUUID()
  let signals = 0
  service.wake = () => { signals++ }
  const old = process.env.REVIEWFLOW_GITHUB_WEBHOOK_SECRET
  process.env.REVIEWFLOW_GITHUB_WEBHOOK_SECRET = key
  try {
    assert.equal((await fetch(`${url}/api/workspace`)).status, 403)
    const snapshot = await fetch(`${url}/api/workspace`, { headers }).then(response => response.json())
    assert.equal(snapshot.projects.length, 0)
    assert.equal(JSON.stringify(snapshot).includes(key), false)
    const hook = JSON.stringify({ action: 'opened' })
    const signature = `sha256=${createHmac('sha256', key).update(hook).digest('hex')}`
    const response = await fetch(`${url}/hooks/github`, { method: 'POST', headers: { 'x-hub-signature-256': signature, 'x-github-event': 'pull_request' }, body: hook })
    assert.equal(response.status, 202)
    assert.equal(signals, 1)
    assert.equal((await fetch(`${url}/hooks/github`, { method: 'POST', body: hook })).status, 401)
    assert.equal(signals, 1)
    assert.equal((await post('projects', { platform: 'github', slug: 'org/name', mode: 'publish' })).status, 400)
    assert.equal((await post('projects', { platform: 'github', slug: 'org/name', mode: 'publish', confirm: 'org/name' })).status, 400)
    assert.equal((await post('projects', { platform: 'github', slug: 'org/name', identity: 'plaintext' })).status, 400)
    assert.equal((await post('projects', { platform: 'github', slug: 'org/name', identity: 'REVIEWFLOW_ADO_PAT' })).status, 400)
    assert.equal((await post('projects', { platform: 'azure', slug: 'org/app/repo', identity: 'REVIEWFLOW_TEAM_TOKEN' })).status, 400)
    assert.equal((await post('sample', {})).status, 200)
    await settle(service)
    const saved = await fetch(`${url}/api/workspace`, { headers }).then(response => response.json())
    assert.equal(saved.items[0].state, 'done')
    assert.equal(saved.trees[0].readOnly, true)
    const same = await fetch(`${url}/api/workspace?since=${saved.version}`, { headers }).then(response => response.json())
    assert.deepEqual(same, { version: store.version })
    const repo = project()
    const first = review(repo, { draft: true })
    const second = review(repo, { id: 'other', author: 'Jo', draft: true })
    const mine = review(repo, { id: 'mine', author: 'Owner', kind: 'mine' })
    reconcile(store, [feed(repo, [first, second, mine])])
    const rule = (author: string, action = 'enable', project = repo.id) => post('review-rules', { project, author, action })
    assert.equal((await rule('github:owner')).status, 400)
    assert.equal((await rule('*')).status, 400)
    assert.equal((await rule('github:taylor', 'enable', 'different')).status, 400)
    assert.equal((await post('review-once', { item: first.id, token: reviewToken(first) })).status, 400)
    assert.equal((await post('review-once', { item: mine.id, token: reviewToken(mine) })).status, 400)
    for (const item of [first, second, first]) {
      assert.equal((await rule(reviewAuthorKey(item))).status, 200)
    }
    assert.deepEqual(store.settings.reviewRules, [ruleFor(first), ruleFor(second)])
    const stale = store.settings
    assert.equal((await rule('github:taylor', 'disable')).status, 200)
    assert.equal((await post('settings', { ...stale, interval: 90 })).status, 200)
    assert.deepEqual(store.settings.reviewRules, [{ ...ruleFor(first), enabled: false }, ruleFor(second)])
    assert.equal(store.settings.interval, 90)
    assert.equal((await rule('github:taylor')).status, 200)
    assert.equal((await rule('github:jo', 'delete')).status, 200)
    assert.deepEqual(store.settings.reviewRules, [ruleFor(first)])
    const target = { project: repo.id, author: reviewAuthorKey(first), action: 'configure' }
    const beforeCheck = store.rows('run').length
    assert.equal((await post('review-models/test', [])).status, 400)
    assert.deepEqual(await (await post('review-models/test', defaultPasses)).json(), defaultPasses)
    assert.equal(store.rows('run').length, beforeCheck)
    for (const passes of [[], [defaultPasses[0], defaultPasses[0]], [{ ...defaultPasses[0], model: '--help' }],
      [{ ...defaultPasses[0], reviewer: 'shell' }], [{ ...defaultPasses[0], focus: 'other' }], [{ ...defaultPasses[0], command: 'exec' }]]) {
      assert.equal((await post('review-rules', { ...target, passes })).status, 400)
    }
    assert.equal((await post('review-rules', { ...target, passes: [
      { reviewer: 'astra', model: 'gpt-6.3-astra', focus: 'correctness' },
      { reviewer: 'neon', model: 'gemini-4-neon', focus: 'performance' },
    ] })).status, 200)
    assert.deepEqual(store.settings.reviewRules[0].passes, defaultPasses.slice(0, 2))
    assert.equal((await post('review-rules', { ...target, passes: defaultPasses })).status, 200)
    assert.equal((await rule('github:taylor', 'disable')).status, 200)
    assert.deepEqual(store.settings.reviewRules[0], { ...ruleFor(first), enabled: false, passes: defaultPasses })
    const custom = [{ ...defaultPasses[0], model: 'sample/custom-astra' }, defaultPasses[2]]
    assert.equal((await post('review-rules', { ...target, passes: custom })).status, 200)
    assert.equal(store.settings.reviewRules[0].enabled, false)
    assert.equal((await rule('github:taylor')).status, 200)
    assert.equal((await post('settings', { ...stale, interval: 80 })).status, 200)
    assert.deepEqual(store.settings.reviewRules, [{ ...ruleFor(first), passes: custom }])
    assert.equal((await post('review-rules', target)).status, 200)
    assert.deepEqual(store.settings.reviewRules, [ruleFor(first)])
    assert.equal((await rule('github:taylor', 'delete')).status, 200)
    assert.equal((await post('review-rules', target)).status, 409)
    assert.deepEqual(store.settings.reviewRules, [])
    assert.equal((await post('review-batch', [])).status, 400)
    assert.equal((await post('review-batch', Array(101).fill(reviewRequest(first)))).status, 400)
  } finally {
    if (old === undefined) delete process.env.REVIEWFLOW_GITHUB_WEBHOOK_SECRET
    else process.env.REVIEWFLOW_GITHUB_WEBHOOK_SECRET = old
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
})

test('repository workflow edits retain history, rules and the other queue while blocking disabled PR commands', async context => {
  const { service, store } = setup(context, async () => answer(), {
    ...mockProvider,
    async sync(repo) {
      const other = review(repo)
      const mine = review(repo, { kind: 'mine', id: 'mine', session: 'mine', number: 20, comments: [
        { id: '42', thread: 'root', author: 'Jo', body: 'Check this', location: 'file:1', incoming: true, resolved: false, updated: 1 },
      ] })
      return feed(repo, [other, mine])
    },
  })
  context.mock.method(service.worker, 'pump', () => {})
  const input = { platform: 'github', slug: 'org/repo' }
  await assert.rejects(service.project({ ...input, reviewEnabled: false, manageEnabled: false }), /至少选择/)
  await assert.rejects(service.project({ ...input, reviewMode: 'comment' }), /确认/)
  const { id } = await service.project({ ...input, reviewEnabled: true, manageEnabled: false, reviewMode: 'review' })
  await settle(service)
  const visible = () => store.snapshot(service.diagnostics).items.map(item => item.kind).sort()
  const queued = () => store.rows('run').filter(job => job.state === 'queued').map(job => job.kind).sort()
  assert.deepEqual(visible(), ['review'])
  assert.deepEqual(queued(), [])
  const other = store.rows('item')[0]
  const rule = ruleFor(other)
  service.reviewRule({ project: id, author: rule.author, action: 'enable' })
  await settle(service)
  assert.deepEqual(queued(), ['review'])
  await service.project({ ...input, id, manageEnabled: true })
  await settle(service)
  assert.deepEqual(queued(), ['review', 'validate'])
  const original = store.get('item', 'mine')!
  await service.project({ ...input, id, reviewEnabled: false })
  await settle(service)
  assert.deepEqual(visible(), ['mine'])
  assert.deepEqual(queued(), ['validate'])
  assert.equal(store.get('item', 'mine')?.lastJob, original.lastJob)
  assert.equal(store.get('item', other.id)?.closed, false)
  assert.deepEqual(store.settings.reviewRules, [rule])
  assert.throws(() => service.reviewRule({ project: id, author: rule.author, action: 'enable' }), /开启/)
  assert.throws(() => service.reviewOnce(reviewRequest(other)), /未开启/)
  assert.throws(() => prCommand(service, { action: 'show', item: other.id }), /未找到/)
  assert.deepEqual(prCommand(service, { action: 'list', kind: 'review' }), { items: [], nextOffset: null })
  await service.project({ ...input, id })
  await settle(service)
  assert.deepEqual(visible(), ['mine'])
  await service.project({ ...input, id, reviewEnabled: true, manageEnabled: false })
  await settle(service)
  assert.deepEqual(visible(), ['review'])
  assert.deepEqual(queued(), ['review'])
  assert.equal(store.get('run', original.lastJob!)?.state, 'superseded')
  assert.throws(() => service.submit({ item: 'mine', text: 'check', nonce: randomUUID(), intent: 'ask' }), /未开启/)
  assert.throws(() => service.recheck({ item: 'mine', head: original.head, nonce: randomUUID(), comment: '42', updated: 1 }), /开启管理/)
  assert.equal(store.get('item', 'mine')?.comments[0].body, 'Check this')
})

test('per-repository GitHub account bindings survive sync and a failed change leaves the old binding intact', async context => {
  let deny = false
  const { service, store } = setup(context, async () => answer(), {
    ...mockProvider,
    async verifyAccess() { if (deny) throw new Error('Denied') },
    async sync(repo) { return feed({ ...repo, viewer: repo.identity.split(':')[1] }) },
  })
  const initial = store.settings.githubIdentity
  const first = await service.project({ platform: 'github', slug: 'org/one', identity: 'gh:personal' })
  await settle(service)
  const second = await service.project({ platform: 'github', slug: 'org/two', identity: 'gcm:work_org' })
  await settle(service)
  assert.equal(store.get('project', first.id)?.viewer, 'personal')
  assert.equal(store.get('project', second.id)?.viewer, 'work_org')
  deny = true
  await assert.rejects(service.project({ id: second.id, platform: 'github', slug: second.slug, identity: 'gh:personal' }), /Denied/)
  assert.equal(store.get('project', second.id)?.identity, 'gcm:work_org')
  assert.equal(store.get('project', first.id)?.identity, 'gh:personal')
  assert.equal(store.settings.githubIdentity, initial)
  await assert.rejects(service.project({ platform: 'azure', slug: 'org/team/repo', identity: 'gh:personal' }), /所选平台/)
})

test('model checks use a disposable example without PR data, history, credentials or review side effects', async context => {
  const gate = Promise.withResolvers<void>()
  const calls: Parameters<Assistant>[0][] = []
  const { service, store } = setup(context, async request => {
    calls.push(request)
    await gate.promise
    if (request.pass?.reviewer === 'opus') throw new Error('model unavailable')
    return answer()
  })
  const repo = project()
  const item = review(repo, { title: 'private PR title' })
  store.put('project', repo)
  store.put('item', item)
  store.message(item.session, 'user', 'private history')
  const results = service.testModels(defaultPasses)
  try {
    assert.equal(calls.length, 3)
    for (const request of calls) {
      assert.equal(request.probe, true)
      assert.equal(request.writable, false)
      assert.equal(request.thread, undefined)
      assert.ok(existsSync(request.cwd))
      assert.doesNotMatch(promptFor(request), /private history|private PR title|example\/repository/)
    }
    await assert.rejects(service.testModels(defaultPasses), /检测在进行/)
  } finally { gate.resolve() }
  const checked = await results
  assert.deepEqual(checked.slice(0, 2), defaultPasses.slice(0, 2))
  assert.equal(checked[2].error, 'model unavailable')
  assert.equal(existsSync(calls[0].cwd), false)
  assert.deepEqual(store.settings.reviewRules, [])
  assert.deepEqual(store.rows('item'), [item])
  assert.equal(store.rows('run').length, 0)
  assert.equal(store.rows('tree').length, 0)
  assert.equal(store.messages().length, 1)
})

async function startCli(context: TestContext, service: Service, apiOnly = true) {
  const server = httpServer(service, () => (_request, response) => {
    response.writeHead(200, { 'Content-Type': 'text/html' })
    response.end()
  }, apiOnly)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  context.after(() => { server.close() })
  const { port } = server.address() as AddressInfo
  const cli = async (...args: string[]) => {
    const { stdout, stderr } = await promisify(execFile)(process.execPath, ['--import', 'tsx', 'server/cli.ts', ...args],
      { env: { ...process.env, REVIEWFLOW_PORT: String(port) } })
    assert.equal(stderr, '')
    return JSON.parse(stdout)
  }
  return { port, cli }
}

test('CLI rules require a confirmed repository and author, reuse review scheduling and preserve disabled plans', async context => {
  const calls: string[] = []
  const prs: WorkItem[] = []
  const { service, store } = setup(context, async request => {
    calls.push(request.item.id)
    assert.equal(request.writable, false)
    return answer()
  }, { ...mockProvider, async sync(repo) { return feed(repo, prs) } })
  const path = await sampleSource(store.home)
  const repo = project({ path })
  const { head, base } = await localReview({ ...repo, platform: 'local' })
  await git(path, ['remote', 'add', 'origin', `https://github.com/${repo.slug}.git`])
  const pr = review(repo, { head, base, author: 'Twin', authorId: 'account-one' })
  prs.push(pr, { ...pr, id: 'another', authorId: 'account-two' }, { ...pr, id: 'mine', kind: 'mine', authorId: 'me' })
  reconcile(store, [feed(repo, prs)])
  const { cli } = await startCli(context, service)
  const { targets } = await cli('rules', 'targets')
  assert.deepEqual(targets.map((target: { author: string }) => target.author), ['github:account-one', 'github:account-two'])
  assert.equal((await cli('show', pr.id)).rule.version, targets[0].version)
  const key = [repo.id, reviewAuthorKey(pr)]
  await assert.rejects(cli('rules', 'enable', ...key, targets[0].version), /--confirm/)
  assert.throws(() => prCommand(service, { action: 'rule', operation: 'enable', project: repo.id, author: key[1], version: targets[0].version }))
  store.put('project', { ...repo, mode: 'comment' })
  await assert.rejects(cli('rules', 'enable', ...key, targets[0].version, '--confirm'), /已变化/)
  assert.deepEqual(store.settings.reviewRules, [])
  const preview = (await cli('show', pr.id)).rule
  assert.equal(preview.canComment, true)
  const enabled = (await cli('rules', 'enable', ...key, preview.version, '--confirm')).rule
  await settle(service)
  assert.deepEqual(calls, [pr.id])
  assert.equal(store.rows('run')[0].automatic, true)
  const disabled = (await cli('rules', 'disable', ...key, enabled.version, '--confirm')).rule
  await assert.rejects(cli('rules', 'delete', ...key, enabled.version, '--confirm'), /已变化/)
  await assert.rejects(cli('rules', 'configure', ...key, disabled.version, '[]', '--confirm'), /至少选择/)
  const plan = JSON.stringify(defaultPasses)
  const configured = (await cli('rules', 'configure', ...key, disabled.version, plan, '--confirm')).rule
  assert.equal(configured.enabled, false)
  assert.deepEqual((await cli('rules', 'list')).rules[0].passes, defaultPasses)
  const reset = (await cli('rules', 'configure', ...key, configured.version, 'default', '--confirm')).rule
  assert.equal(reset.passes, undefined)
  const deleted = (await cli('rules', 'delete', ...key, reset.version, '--confirm')).rule
  assert.equal(deleted.exists, false)
  assert.deepEqual(store.settings.reviewRules, [])
  assert.equal(store.get('item', pr.id)?.state, 'done')
})

test('verified Azure rules apply atomically to future authors and filter only the review list', async context => {
  const repo = project({ platform: 'azure', slug: 'org/team/repo', viewer: 'me', account: 'me', mode: 'comment' })
  const prs: WorkItem[] = []
  const { service, store } = setup(context, async () => answer(), {
    ...mockProvider, async sync() { return feed(repo, prs) },
    async resolveReviewAuthor(email) {
      if (email === 'unknown@example.org') throw new Error('Unknown account')
      return `azure:${email.split('@')[0]}`
    },
  })
  store.put('project', repo)
  const { cli } = await startCli(context, service)
  const passes = defaultPasses.slice(0, 2)
  const add = (emails: string) => cli('rules', 'azure-add', repo.id, repo.slug, repo.mode, emails, JSON.stringify(passes), '--confirm')
  await assert.rejects(add('alice@example.org,unknown@example.org'), /Unknown account/)
  assert.equal(store.settings.reviewRules.length, 0)
  assert.equal((await add('alice@example.org,bob@example.org')).added, 2)
  await service.sync()
  assert.deepEqual(store.settings.reviewRules[0].passes, passes)
  assert.equal(store.rows('run').length, 0)
  const pr = review(repo, { authorId: 'alice', myApproval: 'pending', createdAt: Date.now() })
  prs.push(pr, { ...pr, id: 'draft', draft: true }, { ...pr, id: 'different', authorId: 'other' }, { ...pr, id: 'own', kind: 'mine' })
  reconcile(store, [feed(repo, prs)])
  assert.deepEqual(store.rows('run').map(job => job.item), [pr.id])
  assert.equal((await cli('list', 'review')).items.length, 3)
  store.put('config', { ...store.settings, onlyAutoReviews: true })
  assert.deepEqual((await cli('list', 'review')).items.map((row: WorkItem) => row.id), [pr.id])
  assert.equal((await cli('list', 'mine')).items[0].id, 'own')
  store.put('item', { ...pr, state: 'done', reviewed: reviewToken(pr), findings: [] })
  assert.equal((await cli('show', pr.id)).readyToSignOff, true)
  store.put('item', { ...pr, state: 'done', reviewed: 'stale', findings: [] })
  assert.equal((await cli('show', pr.id)).readyToSignOff, false)
})

test('cached review activity includes a recent parent of a backdated tip and excludes commits on the target', async context => {
  const root = directory(context)
  const repo = project({ id: 'dates' })
  const dir = join(root, 'repositories', 'dates.git')
  await git(root, ['init', '--bare', '--quiet', dir])
  const tree = (await git(dir, ['mktree'], { input: '' })).trim()
  const commit = async (day: string, base?: string) => (await git(dir, ['-c', 'user.name=Sample', '-c', 'user.email=sample@example.org',
    'commit-tree', tree, ...(base ? ['-p', base] : []), '-m', 'Sample'], { env: { GIT_COMMITTER_DATE: `${day}T00:00:00Z` } })).trim()
  const base = await commit('2026-12-20')
  const parent = await commit('2026-12-12', base)
  const head = await commit('2026-11-01', parent)
  const pr = review(repo, { base, head })
  assert.equal(await cachedCommitTime(root, pr), Date.parse('2026-12-12T00:00:00Z'))
  assert.equal(await cachedCommitTime(root, { ...pr, head: '1'.repeat(40) }), undefined)
})

test('scoped sync only looks up older matching PRs, caching by revision and ignoring comment changes', async context => {
  const repo = project({ platform: 'azure', slug: 'org/team/repo' })
  const old = review(repo, { authorId: 'alice', createdAt: 1, updated: Date.now() })
  const fresh = { ...old, id: 'fresh', createdAt: Date.now() }
  const calls: string[] = []
  const { service, store } = setup(context, async () => answer(), {
    ...mockProvider,
    async sync() { return feed(repo, [{ ...old }, fresh, { ...old, id: 'draft', draft: true }, { ...old, id: 'other', authorId: 'bob' }]) },
    async latestCommitTime(item) { calls.push(item.id); return 1 },
  })
  store.put('project', repo)
  store.put('config', { ...store.settings, onlyAutoReviews: true, reviewRules: [ruleFor(old)] })
  store.put('item', { ...fresh, state: 'done', findings: [], reviewed: reviewToken(fresh) })
  const { cli } = await startCli(context, service)
  await service.sync()
  old.updated++
  await service.sync()
  assert.deepEqual(calls, [old.id])
  assert.deepEqual((await cli('list', 'review')).items.map((item: WorkItem) => item.id), ['fresh'])
  old.head = 'c'.repeat(40)
  await service.sync()
  assert.deepEqual(calls, [old.id, old.id])
  assert.equal(store.rows('run').length, 0)
})

test('CLI local review is a separate, versioned switch and never rewrites PR maintenance settings', async context => {
  const { service, store } = setup(context, async () => answer())
  const { cli } = await startCli(context, service)
  const before = store.settings
  const { local } = await cli('rules', 'list')
  const on = await cli('rules', 'local', 'on', local.version, '--confirm')
  assert.deepEqual(store.settings, { ...before, autoReviewLocal: true })
  await assert.rejects(cli('rules', 'local', 'off', local.version, '--confirm'), /已变化/)
  await cli('rules', 'local', 'off', on.local.version, '--confirm')
  assert.deepEqual(store.settings, before)
})

test('headless CLI scopes PRs, checks versions and returns only the requested read-only result', async context => {
  const calls: string[] = []
  const { service, store } = setup(context, async request => {
    assert.equal(request.writable, false)
    calls.push(request.kind)
    if (request.kind === 'review') {
      store.put('config', { ...store.settings, autoFix: false, autoReply: false })
      return answer({ findings: [{ file: 'invite.mjs', line: 2, priority: 'P1', text: 'Missing dedupe' }] })
    }
    assert.equal(request.comments[0].id, '42')
    return answer({ summary: 'Comment checked' })
  })
  const path = await sampleSource(store.home)
  const repo = project({ path, mode: 'publish', test: 'node' })
  const { head, base } = await localReview({ ...repo, platform: 'local' })
  await git(path, ['remote', 'add', 'origin', `https://github.com/${repo.slug}.git`])
  const other = review(repo, { head, base })
  const comment = { id: '42', thread: 't', updated: 1, author: 'Jo', location: 'invite.mjs:2', body: 'Why?', incoming: true, resolved: false }
  const mine = review(repo, { id: 'own', session: 'own', number: 20, kind: 'mine', head, base, comments: [comment] })
  store.put('config', { ...store.settings, autoValidate: false })
  reconcile(store, [feed(repo, [other, mine])])
  const { port, cli } = await startCli(context, service)
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 404)
  await assert.rejects(cli('dashboard', '--review'), /Dashboard 不可用/)
  assert.equal((await fetch(`http://127.0.0.1:${port}/api/pr-command`, { method: 'POST' })).status, 403)
  assert.deepEqual((await cli('list', 'mine')).items.map((item: WorkItem) => item.id), [mine.id])
  const snapshot = await cli('show', other.id)
  assert.equal('session' in snapshot, false)
  assert.equal('settings' in snapshot, false)
  const run = await cli('review', other.id, snapshot.version)
  await service.worker.idle()
  const done = await cli('job', run.job)
  assert.equal(done.state, 'done', done.stage)
  assert.equal(done.result.findings[0].text, 'Missing dedupe')
  await assert.rejects(cli('review', other.id, snapshot.version), /已变化/)
  const own = await cli('show', mine.id)
  await assert.rejects(cli('review', mine.id, own.version), /他人 PR/)
  store.put('item', { ...mine, comments: [{ ...comment, body: 'Updated question' }] })
  await assert.rejects(cli('recheck', mine.id, own.version, comment.id), /已变化/)
  const latest = await cli('show', mine.id)
  const check = await cli('recheck', mine.id, latest.version, comment.id)
  await service.worker.idle()
  store.message(mine.session, 'codex', 'Unrelated answer')
  const checked = await cli('job', check.job)
  assert.equal(checked.state, 'done', checked.stage)
  assert.equal(checked.result, 'Comment checked')
  assert.deepEqual(calls, ['review', 'chat'])
  assert.deepEqual(store.rows('publication'), [])
  assert.equal(store.get('item', mine.id)?.comments[0].decision, undefined)
})

test('dashboard CLI links to the correct view or encoded PR without issuing jobs or opening a browser by default', async context => {
  const { service, store } = setup(context, async () => answer())
  const repo = project()
  const mine = review(repo, { id: 'own:42&test=#', kind: 'mine' })
  reconcile(store, [feed(repo, [mine])])
  const { port, cli } = await startCli(context, service, false)
  for (const scope of ['mine', 'review']) {
    assert.deepEqual(await cli('dashboard', `--${scope}`), { url: `http://127.0.0.1:${port}/?view=${scope}#desk`, launchRequested: false })
  }
  const link = new URL((await cli('dashboard', mine.id)).url)
  assert.equal(link.origin, `http://127.0.0.1:${port}`)
  assert.deepEqual([...link.searchParams], [['item', mine.id]])
  await assert.rejects(cli('dashboard', 'missing'), /未找到/)
  assert.equal(store.rows('run').length, 0)
})

test('edit-mine requires confirmation, ownership and a current version; publish mode still leaves edits local', async context => {
  const { service, store } = setup(context, async request => {
    assert.equal(request.kind, 'edit')
    assert.equal(request.writable, true)
    assert.equal(request.instruction, 'Restore deduplication')
    writeFileSync(join(request.cwd, 'invite.mjs'), await git(request.cwd, ['show', `${request.item.base}:invite.mjs`]))
    return answer({ summary: 'Restored deduplication' })
  })
  const path = await sampleSource(store.home)
  const repo = project({ path, mode: 'comment', test: 'none' })
  const { head, base } = await localReview({ ...repo, platform: 'local' })
  await git(path, ['remote', 'add', 'origin', `https://github.com/${repo.slug}.git`])
  const other = review(repo, { head, base })
  const mine = review(repo, { id: 'own', session: 'own', kind: 'mine', head, base })
  reconcile(store, [feed(repo, [other, mine])])
  const { cli } = await startCli(context, service)
  const edit = (item: string, version: string) => cli('edit-mine', item, version, 'Restore deduplication', '--confirm')
  const blocked = await cli('show', mine.id)
  assert.equal(blocked.maintenance.canEditLocally, false)
  await assert.rejects(edit(mine.id, blocked.version), /未授权/)
  store.put('project', { ...repo, mode: 'publish', test: 'node' })
  await assert.rejects(edit(mine.id, blocked.version), /已变化/)
  await assert.rejects(edit(other.id, (await cli('show', other.id)).version), /自己的开放 PR/)
  for (const patch of [{ draft: true }, { fork: true }, { state: 'waiting' as const, question: 'Continue?' }]) {
    store.put('item', { ...mine, ...patch })
    const snapshot = await cli('show', mine.id)
    assert.equal(snapshot.maintenance.canEditLocally, false)
    await assert.rejects(edit(mine.id, snapshot.version), /草稿|先完成/)
  }
  store.put('item', mine)
  const ready = await cli('show', mine.id)
  assert.equal(ready.maintenance.canEditLocally, true)
  await assert.rejects(cli('edit-mine', mine.id, ready.version, 'Restore deduplication'), /--confirm/)
  assert.throws(() => prCommand(service, { action: 'edit-mine', item: mine.id, version: ready.version, instruction: 'Restore deduplication' }))
  assert.equal(store.rows('run').length, 0)
  const run = await edit(mine.id, ready.version)
  await service.worker.idle()
  const completed = await cli('job', run.job)
  assert.equal(completed.state, 'done', completed.stage)
  assert.equal(completed.result.changed, true)
  assert.match(completed.result.checkResult, /测试通过/)
  assert.equal(store.get('item', mine.id)?.state, 'local')
  assert.equal(store.rows('tree')[0].pushed, undefined)
  assert.deepEqual(store.rows('publication'), [])
  assert.equal(await git(path, ['status', '--porcelain']), '')
  await assert.rejects(edit(mine.id, ready.version), /已变化/)
})

test('an answer queued for review cannot become an edit after the PR changes ownership', async context => {
  const { service, store } = setup(context, async () => { throw Error('Unexpected assistant call') })
  const repo = project({ mode: 'edit' })
  const item = review(repo)
  store.put('project', repo)
  store.enqueue(item, 'answer', 'decision', 'Continue', false)
  store.put('item', { ...store.get('item', item.id)!, kind: 'mine' })
  service.worker.pump()
  await service.worker.idle()
  assert.equal(store.rows('run')[0].state, 'superseded')
  assert.equal(store.rows('tree').length, 0)
})

test('one-time review checks the revision, runs only once, and never subscribes to future updates', async context => {
  let calls = 0
  const { service, store } = setup(context, async () => { calls++; return answer() })
  const path = await sampleSource(store.home)
  const repo = project({ path })
  const comparison = await localReview({ ...repo, platform: 'local' })
  const pr = review(repo, { head: comparison.head, base: comparison.base, myApproval: 'pending' })
  await git(path, ['remote', 'add', 'origin', `https://github.com/${repo.slug}.git`])
  const sync = () => reconcile(store, [feed(repo, [pr])])
  sync()
  assert.equal(store.queued(), undefined)
  assert.throws(() => service.reviewOnce({ item: pr.id, token: 'wrong' }), /版本已更新/)
  const input = { item: pr.id, token: reviewToken(pr) }
  service.reviewOnce(input)
  assert.throws(() => service.reviewOnce(input), /正在处理/)
  sync()
  await service.worker.idle()
  sync()
  assert.equal(calls, 1)
  assert.equal(store.rows('run')[0].automatic, false)
  assert.ok(needsApproval(store.get('item', pr.id)!))
  assert.throws(() => service.reviewOnce(input), /已评审/)
  reconcile(store, [feed(repo, [{ ...pr, head: 'c'.repeat(40) }])])
  assert.equal(store.get('item', pr.id)?.state, 'ignored')
  assert.equal(store.queued(), undefined)
  assert.deepEqual(store.settings.reviewRules, [])
})

test('batch review queues only eligible versions once, allows deliberate reruns, and does not create any rules', async context => {
  const calls: string[] = []
  const { service, store } = setup(context, async request => { calls.push(request.item.id); return answer() })
  const path = await sampleSource(store.home)
  const repo = project({ path })
  const comparison = await localReview({ ...repo, platform: 'local' })
  await git(path, ['remote', 'add', 'origin', `https://github.com/${repo.slug}.git`])
  const first = review(repo, { head: comparison.head, base: comparison.base })
  const second = { ...first, id: 'second', session: 'second', author: 'Jo', number: 20 }
  const draft = { ...first, id: 'draft', draft: true }
  const own = { ...first, id: 'own', kind: 'mine' as const }
  const stale = { ...first, id: 'stale' }
  reconcile(store, [feed(repo, [first, second, draft, own, stale])])
  const selected = [first, second, first, draft, own, { ...stale, head: 'changed' }].map(reviewRequest)
  const result = service.reviewBatch(selected)
  assert.equal(result.queued, 2)
  assert.deepEqual(result.skipped.map(entry => entry.item), [first.id, draft.id, own.id, stale.id])
  assert.equal(service.reviewBatch(selected).queued, 0)
  await service.worker.idle()
  assert.equal(service.reviewBatch(selected).queued, 0)
  const latest = store.get('item', first.id)!
  assert.ok(noFindings(latest))
  assert.equal(service.reviewBatch([reviewRequest(latest)]).queued, 1)
  await service.worker.idle()
  assert.deepEqual(calls, [first.id, second.id, first.id])
  assert.ok(store.rows('run').every(job => job.automatic === false))
  assert.deepEqual(store.settings.reviewRules, [])
})

test('a new remote commit gets a fresh review in the same clean worktree and Codex thread', async context => {
  const calls: string[] = []
  const { service, store } = setup(context, async request => {
    assert.equal(request.thread, calls.length ? 'prior-thread' : undefined)
    assert.equal((await git(request.cwd, ['rev-parse', 'HEAD'])).trim(), request.item.head)
    calls.push(request.cwd)
    request.onThread('prior-thread')
    return answer()
  })
  const path = await sampleSource(store.home)
  const repo = project({ path })
  const comparison = await localReview({ ...repo, platform: 'local' })
  await git(path, ['remote', 'add', 'origin', `https://github.com/${repo.slug}.git`])
  const pr = review(repo, { head: comparison.head, base: comparison.base, myApproval: 'pending' })
  store.put('config', { ...store.settings, reviewRules: [ruleFor(pr)] })
  reconcile(store, [feed(repo, [pr])])
  service.worker.pump(); await service.worker.idle()
  assert.ok(needsApproval(store.get('item', pr.id)!))
  writeFileSync(join(path, 'next.txt'), 'updated')
  await git(path, ['add', 'next.txt'])
  await git(path, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Update'])
  const next = { ...pr, head: (await git(path, ['rev-parse', 'HEAD'])).trim() }
  reconcile(store, [feed(repo, [next])])
  assert.equal(needsApproval(store.get('item', pr.id)!), false)
  service.worker.pump(); await service.worker.idle()
  reconcile(store, [feed(repo, [next])])
  assert.deepEqual(store.rows('run').map(job => job.state), ['done', 'done'])
  assert.equal(calls[0], calls[1])
  assert.equal(store.rows('tree').length, 1)
  assert.equal(store.rows('tree')[0].sha, next.head)
  assert.ok(needsApproval(store.get('item', pr.id)!))
})

test('a commit arriving between polls invalidates even a clean result and wakes an automatic review of the latest version', { timeout: 90000 }, async context => {
  const entered = Promise.withResolvers<void>()
  const calls: string[] = []
  let next: WorkItem
  const provider = { ...mockProvider,
    async checkHead() { return next.head },
    async sync(repo: Parameters<PlatformClient['sync']>[0]) { return feed(repo, [next]) },
  }
  const { service, store } = setup(context, async request => {
    calls.push(request.item.head)
    if (request.item.head === next.head) entered.resolve()
    return answer({ summary: calls.length === 1 ? 'outdated clean result' : 'current clean result' })
  }, provider)
  const path = await sampleSource(store.home)
  const repo = project({ path })
  const initial = await localReview({ ...repo, platform: 'local' })
  const first = review(repo, { head: initial.head, base: initial.base, myApproval: 'pending' })
  await git(path, ['remote', 'add', 'origin', `https://github.com/${repo.slug}.git`])
  await git(path, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '--allow-empty', '-m', 'Update'])
  next = { ...first, head: (await git(path, ['rev-parse', 'HEAD'])).trim() }
  store.put('config', { ...store.settings, reviewRules: [ruleFor(first)] })
  reconcile(store, [feed(repo, [first])])
  service.worker.pump(); await service.worker.idle()
  assert.equal(needsApproval(store.get('item', first.id)!), false)
  assert.ok(!store.messages().some(message => message.text.includes('outdated clean result')))
  await entered.promise
  await service.worker.idle()
  assert.deepEqual(calls, [first.head, next.head])
  assert.equal(store.get('item', next.id)!.reviewed, reviewToken(next))
  assert.equal(needsApproval(store.get('item', next.id)!), true)
  assert.equal(store.rows('publication').length, 0)
})

test('model panels resync, interrupt stale work and publish identical findings from separate reviewers independently', async context => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const calls: Parameters<Assistant>[0][] = []
  const published: string[] = []
  let remote: WorkItem
  const provider = { ...mockProvider, async sync(repo: Parameters<PlatformClient['sync']>[0]) { return feed(repo, [remote]) },
    async review(item: WorkItem, text: string) { assert.equal(item.head, remote.head); published.push(text) } }
  const { service, store } = setup(context, async request => {
    const pass = request.pass!
    calls.push(request)
    if (pass.reviewer !== 'opus') request.onThread(`thread-${pass.reviewer}`)
    if (calls.length <= 3) {
      if (calls.length === 3) entered.resolve()
      await release.promise
      return answer({ summary: 'stale output' })
    }
    return answer({ summary: 'checked', findings: [{ file: 'invite.mjs', line: 2, priority: 'P1', text: 'One shared issue' }] })
  }, provider)
  const path = await sampleSource(store.home)
  const repo = project({ path, mode: 'comment' })
  const initial = await localReview({ ...repo, platform: 'local' })
  await git(path, ['remote', 'add', 'origin', `https://github.com/${repo.slug}.git`])
  remote = review(repo, { head: initial.head, base: initial.base, myApproval: 'pending' })
  reconcile(store, [feed(repo, [remote])])
  store.message(remote.session, 'user', 'Not for model panel')
  service.reviewRule({ project: repo.id, author: reviewAuthorKey(remote), action: 'enable', passes: defaultPasses })
  await entered.promise
  try {
    assert.equal(store.get('item', remote.id)!.reviewReports?.filter(report => report.state === 'running').length, 3)
    writeFileSync(join(path, 'update.txt'), 'second snapshot')
    await git(path, ['add', 'update.txt'])
    await git(path, ['-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-m', 'Updated'])
    remote = { ...remote, head: (await git(path, ['rev-parse', 'HEAD'])).trim() }
    await service.sync()
    await service.sync()
    assert.ok(calls.every(call => call.signal.aborted))
    assert.equal(store.get('item', remote.id)!.reviewReports, undefined)
    assert.equal(store.queued()!.head, remote.head)
  } finally { release.resolve() }
  await service.worker.idle()
  const done = store.get('item', remote.id)!
  assert.equal(done.state, 'done', done.note)
  assert.equal(done.reviewed, reviewToken(remote))
  assert.deepEqual(done.findings?.map(finding => finding.reviewers), [['astra'], ['neon'], ['opus']])
  assert.ok(!needsApproval(done))
  assert.equal(published.length, 3)
  assert.equal(new Set(published).size, 3)
  for (const body of published) {
    assert.match(body, /^\[ReviewFlow\] Code Review\n\n\*\*P1\*\* `invite.mjs:2` One shared issue\n\n<!-- reviewflow:[a-f0-9]{24} -->$/)
  }
  assert.equal(store.rows('tree').length, 1)
  assert.deepEqual(calls.slice(3).map(call => call.thread), ['thread-astra', 'thread-neon', undefined])
  assert.ok(calls.every(call => !call.writable && call.history.length === 0))
  assert.equal(store.threadFor(remote.session, repo.id, false), undefined)
  remote = { ...remote, title: 'Renamed', checks: [{ name: 'CI', status: 'passed' }], updated: 800 }
  await settle(service)
  assert.deepEqual(store.get('item', remote.id)!.reviewReports, done.reviewReports)
  assert.deepEqual(store.rows('run').map(job => job.state), ['superseded', 'done'])
  assert.equal(calls.length, 6)
})

test('partial model failures are visible, never publish or approve, and a clean retry unlocks the manual shortcut', async context => {
  let fail = true
  let checks = 0
  let posts = 0
  const provider = { ...mockProvider, async review() { posts++ } }
  const { service, store } = setup(context, async request => {
    checks++
    if (fail && request.pass?.reviewer === 'opus') throw new Error('model unavailable')
    return answer({ findings: fail ? [{ file: 'invite.mjs', line: 1, text: 'Unpublished', priority: 'P2' }] : [] })
  }, provider)
  const path = await sampleSource(store.home)
  const repo = project({ path, mode: 'comment' })
  const initial = await localReview({ ...repo, platform: 'local' })
  await git(path, ['remote', 'add', 'origin', `https://github.com/${repo.slug}.git`])
  const pr = review(repo, { head: initial.head, base: initial.base, myApproval: 'pending' })
  store.put('config', { ...store.settings, reviewRules: [{ ...ruleFor(pr), passes: defaultPasses }] })
  const sync = () => reconcile(store, [feed(repo, [pr])])
  sync()
  service.worker.pump(); await service.worker.idle()
  sync()
  const partial = store.get('item', pr.id)!
  assert.equal(partial.state, 'failed', partial.note)
  assert.equal(partial.reviewed, undefined)
  assert.equal(partial.reviewReports?.[2].summary, 'model unavailable')
  assert.deepEqual(partial.findings?.map(finding => finding.reviewers), [['astra'], ['neon']])
  assert.equal(needsApproval(partial), false)
  assert.equal(store.queued(), undefined)
  await assert.rejects(service.approvals.prepare({ item: pr.id, head: pr.head }), /已完成/)
  fail = false
  service.worker.retry(partial.lastJob!)
  await service.worker.idle()
  sync()
  const clean = store.get('item', pr.id)!
  assert.equal(clean.state, 'done', clean.note)
  assert.equal(clean.reviewReports?.filter(report => report.state === 'done').length, 3)
  assert.equal(needsApproval(clean), true)
  assert.equal(clean.myApproval, 'pending')
  assert.equal(checks, 6)
  assert.equal(posts, 0)
  assert.equal(store.rows('publication').length, 0)
})

test('disabling an author interrupts that review, removes pending automatic work and lets explicit requests finish', async context => {
  const entered = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  const calls: string[] = []
  let posts = 0
  let items: WorkItem[] = []
  const provider = { ...mockProvider, async sync(repo: Parameters<PlatformClient['sync']>[0]) { return feed(repo, items) }, async review() { posts++ } }
  const { service, store } = setup(context, async request => {
    calls.push(request.item.id)
    if (calls.length === 1) {
      entered.resolve()
      await proceed.promise
      assert.ok(request.signal.aborted)
      return answer({ findings: [{ file: 'invite.mjs', line: 2, priority: 'P1', text: 'Do not publish' }] })
    }
    return answer()
  }, provider)
  const path = await sampleSource(store.home)
  const repo = project({ path, mode: 'comment' })
  const comparison = await localReview({ ...repo, platform: 'local' })
  await git(path, ['remote', 'add', 'origin', `https://github.com/${repo.slug}.git`])
  const first = review(repo, { head: comparison.head, base: comparison.base })
  const second = { ...first, id: 'second', session: 'second', number: 20 }
  const manual = { ...first, id: 'manual', session: 'manual', number: 21, author: 'Jo' }
  items = [first, second, manual]
  reconcile(store, [feed(repo, items)])
  const target = { project: repo.id, author: reviewAuthorKey(first) }
  service.reviewRule({ ...target, action: 'enable' })
  await entered.promise
  try {
    assert.equal(store.queued()?.item, second.id)
    service.reviewOnce({ item: manual.id, token: reviewToken(manual) })
    service.reviewRule({ ...target, action: 'disable' })
    assert.equal(store.queued()?.item, manual.id)
    assert.deepEqual(store.settings.reviewRules, [{ ...target, enabled: false }])
  } finally { proceed.resolve() }
  await settle(service)
  assert.deepEqual(calls, [first.id, manual.id])
  assert.equal(posts, 0)
  assert.deepEqual(store.rows('run').map(job => job.state), ['superseded', 'superseded', 'done'])
  assert.ok(noFindings(store.get('item', manual.id)!))
  service.reviewRule({ ...target, action: 'enable' })
  await settle(service)
  assert.deepEqual(calls, [first.id, manual.id, first.id, second.id])
  assert.equal(store.rows('run').length, 3)
  service.reviewRule({ ...target, action: 'delete' })
  await settle(service)
  assert.ok(noFindings(store.get('item', first.id)!))
  assert.ok(noFindings(store.get('item', second.id)!))
})

test('a newer tracked working change supersedes an in-flight review before any result is applied', async context => {
  const entered = Promise.withResolvers<void>()
  const proceed = Promise.withResolvers<void>()
  let calls = 0
  const { service, store } = setup(context, async () => {
    if (++calls === 1) { entered.resolve(); await proceed.promise }
    return answer({ summary: `Result ${calls}` })
  })
  const path = await sampleSource(store.home)
  const file = join(path, 'invite.mjs')
  const initial = readFileSync(file, 'utf8')
  const repo = project({ path, platform: 'local', slug: 'fixture', head: 'WORKTREE' })
  store.put('config', { ...store.settings, autoReviewLocal: true })
  writeFileSync(file, `${initial}\nexport const version = 1\n`)
  reconcile(store, [feed(repo, [await localReview(repo)])])
  service.worker.pump()
  await entered.promise
  try {
    writeFileSync(file, `${initial}\nexport const version = 2\n`)
    reconcile(store, [feed(repo, [await localReview(repo)])])
  } finally { proceed.resolve() }
  await service.worker.idle()
  assert.deepEqual(store.rows('run').map(run => run.state), ['superseded', 'done'])
  assert.equal(store.rows('item')[0].summary, 'Result 2')
  assert.equal(store.messages().filter(message => message.text === 'Result 1').length, 0)
})

test('answering a pending product decision resumes the same validation batch, not an unrelated edit', async context => {
  let rounds = 0
  const { service, store } = setup(context, async request => {
    assert.equal(request.kind, 'validate')
    assert.equal(request.comments[0]?.id, 'comment')
    assert.equal(request.writable, false)
    if (++rounds === 1) return answer({ question: 'Keep partial successes?', choices: ['Keep', 'Revert'], decisions: [{ id: 'comment', action: 'ask', reason: 'Policy', reply: '' }] })
    assert.match(request.instruction, /Keep/)
    return answer({ decisions: [{ id: 'comment', action: 'reply', reason: 'existing behavior matches decision', reply: 'Preserving successful invitations is intentional.' }] })
  })
  const path = await sampleSource(store.home)
  const repo = project({ path, platform: 'local', slug: 'fixture' })
  const item: WorkItem = { ...await localReview(repo), kind: 'mine', comments: [{ id: 'comment', thread: '12', body: 'Roll back partial success?', location: 'src.ts:5', author: 'Jo', updated: 20, incoming: true, resolved: false }] }
  reconcile(store, [feed(repo, [item])])
  service.worker.pump(); await service.worker.idle()
  assert.equal(store.get('item', item.id)?.state, 'waiting')
  reconcile(store, [feed(repo, [item])])
  service.submit({ item: item.id, nonce: randomUUID(), text: 'Keep', intent: 'answer' })
  await service.worker.idle()
  const updated = store.get('item', item.id)!
  assert.equal(updated.state, 'done', updated.note)
  assert.equal(updated.comments[0].deferred, false)
  assert.equal(updated.comments[0].decision, 'reply')
  assert.equal(rounds, 2)
})

test('mocked remote writeback posts once on a current commit and rejects a stale commit', async context => {
  const calls: string[] = []
  let current = true
  const provider = { ...mockProvider,
    async checkHead(item: WorkItem) { return current ? item.head : 'c'.repeat(40) },
    async review(_item: WorkItem, text: string) { calls.push(text) },
  }
  const { service, store } = setup(context, async () => answer({ findings: [{ file: 'invite.mjs', line: 2, priority: 'P1', text: 'Missing dedupe' }] }), provider)
  const path = await sampleSource(store.home)
  const local = project({ path, platform: 'local', slug: 'fixture' })
  const repo = project({ path, mode: 'comment', test: 'none' })
  const work: WorkItem = { ...await localReview(local), platform: 'github', author: 'Taylor', source: 'feat/invites', target: 'main', number: 4 }
  store.put('config', { ...store.settings, reviewRules: [ruleFor(work)] })
  await git(path, ['remote', 'add', 'origin', `https://github.com/${repo.slug}.git`])
  reconcile(store, [feed(repo, [work])])
  service.worker.pump(); await service.worker.idle()
  assert.equal(store.get('item', work.id)?.state, 'done', store.get('item', work.id)?.note)
  assert.equal(calls.length, 1)
  assert.match(calls[0], /Missing dedupe/)
  reconcile(store, [feed(repo, [work])])
  service.worker.pump(); await service.worker.idle()
  assert.equal(calls.length, 1)
  current = false
  service.submit({ item: work.id, text: 'review failure paths', intent: 'suggest', nonce: randomUUID() })
  await service.worker.idle()
  assert.equal(store.get('item', work.id)?.state, 'failed')
  assert.match(store.get('item', work.id)!.note, /提交已变化/)
  assert.equal(calls.length, 1)
})

test('a clean automatic remote review reports No findings and Need approval without calling any write API', async context => {
  let calls = 0
  const provider = { ...mockProvider, async review() { calls++ } }
  const { service, store } = setup(context, async request => {
    assert.equal(request.writable, false)
    return answer({ findings: [], summary: 'No defects found' })
  }, provider)
  const path = await sampleSource(store.home)
  const local = project({ path, platform: 'local', slug: 'fixture' })
  const repo = project({ path, mode: 'comment', viewer: 'me' })
  const pr: WorkItem = { ...await localReview(local), platform: 'github', author: 'Taylor', source: 'feat/invites', target: 'main', number: 6, myApproval: 'pending', approvals: ['coworker'] }
  store.put('config', { ...store.settings, reviewRules: [ruleFor(pr)] })
  await git(path, ['remote', 'add', 'origin', `https://github.com/${repo.slug}.git`])
  reconcile(store, [feed(repo, [pr])])
  service.worker.pump(); await service.worker.idle()
  const finished = store.get('item', pr.id)!
  assert.equal(noFindings(finished), true, finished.note)
  assert.equal(needsApproval(finished), true)
  assert.equal(calls, 0)
  assert.equal(store.rows('publication').length, 0)
  reconcile(store, [feed(repo, [{ ...pr, myApproval: 'approved', approvals: ['me', 'coworker'] }])])
  const voted = store.get('item', pr.id)!
  assert.equal(noFindings(voted), true)
  assert.equal(needsApproval(voted), false)
  assert.equal(store.rows('run').length, 1)
})

test('pausing a project prevents queued work without removing its activity or chat', async context => {
  const { service, store } = setup(context, async () => { throw Error('Must not execute') })
  const repo = project()
  const item = { ...initialize('pr-1', repo, 'review', 1), head: 'c'.repeat(40), base: 'd'.repeat(40), author: 'A' }
  store.put('config', { ...store.settings, reviewRules: [ruleFor(item)] })
  reconcile(store, [feed(repo, [item])])
  assert.equal(store.queued()?.item, item.id)
  service.enable({ id: repo.id, enabled: false })
  assert.equal(store.queued(), undefined)
  assert.equal(store.rows('run')[0].state, 'superseded')
  assert.equal(store.get('project', repo.id)?.enabled, false)
  assert.ok(store.messages(item.session).length)
})

test('Worker executes ocrMode flight (publishes only control, isolates shadow OCR failures) and ocrMode on', async context => {
  const calls: { engine?: string; reviewer?: string }[] = []
  const posted: string[] = []
  let failOcr = false
  const { service, store } = setup(context, async request => {
    calls.push({ engine: request.engine, reviewer: request.pass?.reviewer })
    if (request.engine === 'ocr') {
      if (failOcr) throw new Error('OCR gateway timeout')
      return {
        ...answer({
          summary: 'OCR complete',
          findings: [{ file: 'invite.mjs', line: 1, priority: 'P2', text: `OCR finding from ${request.pass?.reviewer || 'default'}` }],
        }),
        meta: { totalTokens: 5000, filesReviewed: 1, coverageComplete: true },
      }
    }
    return answer({
      summary: 'Native complete',
      findings: [{ file: 'invite.mjs', line: 1, priority: 'P2', text: `Native finding from ${request.pass?.reviewer || 'default'}` }],
    })
  }, {
    ...mockProvider,
    async review(_item, body) { posted.push(body) },
  })
  const path = await sampleSource(store.home)
  const repo = project({ path, mode: 'comment', reviewMode: 'comment' })
  const { head, base } = await localReview({ ...repo, platform: 'local' })
  await git(path, ['remote', 'add', 'origin', `https://github.com/${repo.slug}.git`])
  const pr = review(repo, { head, base })
  const passes = defaultPasses.slice(0, 2)
  store.put('config', {
    ...store.settings,
    ocrMode: 'flight',
    ocrEffort: 'low',
    reviewRules: [{ project: repo.id, author: 'github:taylor', enabled: true, passes }],
  })
  reconcile(store, [feed(repo, [pr])])
  await settle(service)

  const afterFlight = store.get('item', pr.id)!
  assert.equal(afterFlight.state, 'done')
  assert.equal(calls.filter(c => c.engine === 'native').length, 2)
  assert.equal(calls.filter(c => c.engine === 'ocr').length, 2)
  assert.equal(posted.length, 2)
  assert.ok(posted.every(body => body.includes('Native finding')))
  assert.ok(posted.every(body => !body.includes('OCR finding')))
  assert.ok(afterFlight.flightEval)
  assert.equal(afterFlight.flightEval!.baseline.state, 'done')
  assert.equal(afterFlight.flightEval!.ocr.state, 'done')
  assert.equal(afterFlight.flightEval!.ocr.totalTokens, 10000)
  assert.equal(afterFlight.reviewHistory?.at(-1)?.engine, 'flight')
  assert.ok(afterFlight.reviewHistory?.at(-1)?.flightEval)

  failOcr = true
  calls.length = 0
  service.reviewOnce({ item: pr.id, token: reviewToken(afterFlight), previous: afterFlight.lastJob || '' })
  await settle(service)
  const afterShadowFail = store.get('item', pr.id)!
  assert.equal(afterShadowFail.state, 'done')
  assert.equal(afterShadowFail.flightEval?.baseline.state, 'done')
  assert.equal(afterShadowFail.flightEval?.ocr.state, 'failed')
  assert.match(afterShadowFail.flightEval?.ocr.error || '', /OCR gateway timeout/)

  failOcr = false
  calls.length = 0
  posted.length = 0
  store.put('config', { ...store.settings, ocrMode: 'on' })
  const pr2 = review(repo, { id: 'gh-2', session: 'gh-2', number: 13, head, base })
  reconcile(store, [feed(repo, [pr, pr2])])
  await settle(service)
  const afterOn = store.get('item', pr2.id)!
  assert.equal(afterOn.state, 'done')
  assert.equal(calls.filter(c => c.engine === 'native').length, 0)
  assert.equal(calls.filter(c => c.engine === 'ocr').length, 2)
  assert.equal(posted.length, 2)
  assert.ok(posted.every(body => body.includes('OCR finding')))
  assert.equal(afterOn.reviewHistory?.at(-1)?.engine, 'ocr')
})
