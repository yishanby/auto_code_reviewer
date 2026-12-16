import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { createHmac, randomUUID } from 'node:crypto'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { once } from 'node:events'
import { type AddressInfo } from 'node:net'
import { Store } from '../server/store'
import { Service } from '../server/service'
import { httpServer } from '../server/http'
import { git, inspectTree, localReview, release, validateRoot } from '../server/git'
import { sampleSource } from '../server/sample'
import { reconcile } from '../server/reconcile'
import { type Assistant } from '../server/codex'
import { initialize, type PlatformClient } from '../server/providers/api'
import { needsApproval, noFindings, type WorkItem } from '../shared/model'
import { answer, directory, feed, project } from './support'

const mockProvider: PlatformClient = {
  async sync() { throw Error('No external sync in tests') },
  async checkHead(item) { return item.head },
  async reply() { throw Error('Unexpected publication') },
  async review() { throw Error('Unexpected publication') },
  async createPr() { throw Error('Unexpected publication') },
}

function setup(context: TestContext, assistant: Assistant, provider = mockProvider) {
  const home: string = directory(context, async () => { await service.stop(); store.close() })
  const store: Store = new Store(join(home, 'data'))
  store.put('config', { ...store.settings, root: join(home, 'trees') })
  const service: Service = new Service(store, () => provider, assistant)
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
  } finally {
    if (old === undefined) delete process.env.REVIEWFLOW_GITHUB_WEBHOOK_SECRET
    else process.env.REVIEWFLOW_GITHUB_WEBHOOK_SECRET = old
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
  }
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
  const work: WorkItem = { ...await localReview(local), platform: 'github', source: 'feat/invites', target: 'main', number: 4 }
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
  const pr: WorkItem = { ...await localReview(local), platform: 'github', source: 'feat/invites', target: 'main', number: 6, myApproval: 'pending', approvals: ['coworker'] }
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
  reconcile(store, [feed(repo, [item])])
  assert.equal(store.queued()?.item, item.id)
  service.enable({ id: repo.id, enabled: false })
  assert.equal(store.queued(), undefined)
  assert.equal(store.rows('run')[0].state, 'superseded')
  assert.equal(store.get('project', repo.id)?.enabled, false)
  assert.ok(store.messages(item.session).length)
})
