import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { z } from 'zod'
import { git, localReview } from '../server/git'
import { prCommand } from '../server/prCommands'
import type { PlatformClient, Transport } from '../server/providers/api'
import { reconcile } from '../server/reconcile'
import { sampleSource } from '../server/sample'
import { Service } from '../server/service'
import { Store } from '../server/store'
import { answer, directory, feed, project, review, testStore } from './support'

const ref = 'refs/heads/users/testuser/reviewflow/ownership'
const file = 'reviewflow-ownership.json'
const push = z.object({
  refUpdates: z.tuple([z.object({ name: z.literal(ref), oldObjectId: z.string() })]),
  commits: z.tuple([z.object({ changes: z.tuple([z.object({
    item: z.object({ path: z.literal(`/${file}`) }), newContent: z.object({ content: z.string() }),
  })]) })]),
})

// Serve the ADO REST contract against a real disposable bare repository, including atomic update-ref.
async function remote(context: TestContext) {
  const parent = directory(context)
  const cwd = join(parent, 'coordination.git')
  await git(parent, ['init', '--bare', '--quiet', cwd])
  const writes: string[] = []
  let offline = false
  let viewer = 'owner'
  let race = false
  const barrier = Promise.withResolvers<void>()
  const transport: Transport = async (path, body) => {
    if (offline) throw new Error('offline')
    const url = new URL(path, 'https://dev.azure.com')
    if (url.pathname.endsWith('/connectionData')) return { authenticatedUser: { id: viewer } }
    if (url.pathname.endsWith('/refs')) {
      assert.equal(url.searchParams.get('filter'), ref.slice(5))
      const head = (await git(cwd, ['for-each-ref', '--format=%(objectname)', ref])).trim()
      return { value: head ? [{ name: ref, objectId: head }] : [] }
    }
    if (url.pathname.endsWith('/items')) {
      const commitId = url.searchParams.get('versionDescriptor.version')
      assert.equal(url.searchParams.get('versionDescriptor.versionType'), 'commit')
      assert.equal(url.searchParams.get('path'), `/${file}`)
      return { commitId, content: await git(cwd, ['show', `${commitId}:${file}`]) }
    }
    assert.ok(url.pathname.endsWith('/pushes'))
    const payload = push.parse(body)
    const old = payload.refUpdates[0].oldObjectId
    const content = payload.commits[0].changes[0].newContent.content
    writes.push(content)
    if (race) {
      if (writes.length === 2) barrier.resolve()
      await barrier.promise
    }
    const blob = (await git(cwd, ['hash-object', '-w', '--stdin'], { input: content })).trim()
    const tree = (await git(cwd, ['mktree'], { input: `100644 blob ${blob}\t${file}\n` })).trim()
    const parents = old === '0'.repeat(40) ? [] : ['-p', old]
    const next = (await git(cwd, ['-c', 'user.name=Test', '-c', 'user.email=test@example.org', 'commit-tree', tree, ...parents, '-m', 'CAS'])).trim()
    await git(cwd, ['update-ref', ref, next, old])
    return { refUpdates: [{ name: ref, oldObjectId: old, newObjectId: next }] }
  }
  return { transport, writes, disconnect() { offline = true }, race() { race = true }, switchTo(id: string) { viewer = id } }
}

async function machine(context: TestContext, registry: Awaited<ReturnType<typeof remote>>) {
  const store = testStore(context)
  const path = await sampleSource(store.home)
  const repo = project({ path, mode: 'comment', platform: 'azure', slug: 'org/team/repo', viewer: 'owner', account: 'owner', remoteId: 'repo-id' })
  const comparison = await localReview({ ...repo, platform: 'local' })
  const branch = (await git(path, ['branch', '--show-current'])).trim()
  const originUrl = 'https://dev.azure.com/org/team/_git/repo'
  await git(path, ['remote', 'add', 'origin', originUrl])
  const pr = review(repo, { kind: 'mine', authorId: 'owner', head: comparison.head, base: comparison.base, source: branch, target: 'release' })
  const thread = randomUUID()
  let busy = false
  let models = 0
  let replies = 0
  const provider: PlatformClient = {
    async sync(project) { return feed(project, [pr]) },
    async checkHead(item) { return item.head },
    async review() { throw Error('unexpected review') },
    async reply() { replies++ },
    async createPr() { throw Error('unexpected publication') },
  }
  const service = new Service(store, () => provider, async request => {
    models++
    assert.equal(request.thread, thread)
    assert.equal(request.writable, false)
    request.onThread(thread)
    return answer({ decisions: [{ id: '1', action: 'reply', reason: 'covered', reply: 'Already covered.' }] })
  }, async () => [{ id: thread, updatedAt: 1, cwd: path, gitInfo: { originUrl, branch }, status: { type: busy ? 'active' : 'idle' } }], () => registry.transport)
  context.after(() => service.stop())
  reconcile(store, [feed(repo, [pr])])
  const action = async (request: object) => prCommand(service, { action: 'ownership', request })
  await action({ operation: 'enable', project: repo.id, repository: repo.slug, alias: 'testuser', confirm: true })
  const status = async () => {
    const value = await action({ operation: 'status', item: pr.id })
    assert.ok('claimedHere' in value)
    return value
  }
  const bind = () => action({ operation: 'bind', item: pr.id, head: pr.head, thread, confirm: true })
  const change = (operation: string, version: string, machine?: string) =>
    action({ operation, item: pr.id, version, confirm: true, ...(machine && { machine }) })
  function comment() {
    pr.comments = [{ id: '1', author: 'someone', body: 'Why?', updated: 1, location: 'line', thread: 't', incoming: true, resolved: false }]
    reconcile(store, [feed(store.get('project', repo.id)!, [pr])])
  }
  async function drain() { service.worker.pump(); await service.worker.idle() }
  return { store, pr, thread, service, status, bind, change, comment, drain, busy(value: boolean) { busy = value }, count: () => ({ models, replies }) }
}

test('two machines racing to claim one PR yield one owner; only it may hand off or release', { timeout: 90000 }, async context => {
  const registry = await remote(context)
  const a = await machine(context, registry)
  const b = await machine(context, registry)
  assert.notEqual(a.store.machineId, b.store.machineId)
  const reopened = new Store(a.store.home)
  try { assert.equal(reopened.machineId, a.store.machineId) } finally { reopened.close() }
  await assert.rejects(a.change('claim', (await a.status()).version), /关联/)
  await Promise.all([a.bind(), b.bind()])
  const [beforeA, beforeB] = await Promise.all([a.status(), b.status()])
  registry.switchTo('different-user')
  await assert.rejects(a.change('claim', beforeA.version), /登录账号/)
  assert.equal(registry.writes.length, 0)
  registry.switchTo('owner')
  registry.race()
  const results = await Promise.allSettled([a.change('claim', beforeA.version), b.change('claim', beforeB.version)])
  assert.equal(results.filter(r => r.status === 'fulfilled').length, 1)
  const [winner, loser] = results[0].status === 'fulfilled' ? [a, b] : [b, a]
  const held = await winner.status()
  assert.equal(held.claimedHere, true)
  const other = await loser.status()
  assert.equal(other.state, 'other')
  await assert.rejects(loser.change('claim', other.version), /其他机器/)
  await assert.rejects(loser.change('release', other.version), /持有机器/)
  const previous = winner.store.localClaim(winner.pr)!
  await winner.change('transfer', held.version, loser.store.machineId)
  await assert.rejects(winner.change('claim', held.version), /已变化/)
  const transferred = await loser.status()
  assert.equal(transferred.claimedHere, false)
  await loser.change('claim', transferred.version)
  winner.store.put('claim', previous)
  await assert.rejects(winner.service.ownership.verify(winner.pr, previous.revision), /归属已变更/)
  await loser.change('release', (await loser.status()).version)
  assert.equal((await winner.status()).state, 'unclaimed')
  assert.equal(registry.writes.length, 4)
  for (const text of registry.writes) {
    for (const local of [a, b]) {
      assert.ok(!text.includes(local.thread))
      assert.ok(!text.includes(local.store.home))
    }
  }
})

test('coordinated maintenance fails closed on missing, busy or unreachable sessions and resumes at next sync', async context => {
  const registry = await remote(context)
  const app = await machine(context, registry)
  app.comment()
  assert.equal(app.store.queued(), undefined)
  await app.bind()
  await app.change('claim', (await app.status()).version)
  app.busy(true)
  app.comment()
  assert.equal(app.store.queued()?.kind, 'validate')
  await app.drain()
  assert.deepEqual(app.count(), { models: 0, replies: 0 })
  app.busy(false)
  app.comment()
  await app.drain()
  assert.deepEqual(app.count(), { models: 1, replies: 1 })
  registry.disconnect()
  app.pr.comments[0].body = 'Changed'
  reconcile(app.store, [feed(app.store.get('project', app.pr.project)!, [app.pr])])
  await app.drain()
  assert.deepEqual(app.count(), { models: 1, replies: 1 })
  assert.match(app.store.get('item', app.pr.id)!.note, /offline/)
})
