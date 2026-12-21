import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { changesDigest, git, inspectTree, localReview, prepareTree, revision, verifyChanges } from '../server/git'
import { publishTree, type PushTarget } from '../server/publish'
import { sampleSource } from '../server/sample'
import { initialize, type PlatformClient } from '../server/providers/api'
import { Service } from '../server/service'
import { project, testStore } from './support'

test('publish only verified changes to a disposable local Git sink, then associate the returned PR', async context => {
  const store = testStore(context)
  const source = await sampleSource(store.home)
  const sink = join(store.home, 'test-receiver.git')
  await git(store.home, ['init', '--bare', '--quiet', sink])
  await git(source, ['config', '--local', 'user.name', 'ReviewFlow Test'])
  await git(source, ['config', '--local', 'user.email', 'test@example.invalid'])
  const repo = project({ path: source, mode: 'publish', test: 'node' })
  const local = await localReview({ ...repo, platform: 'local' })
  const item = { ...initialize('test-92', repo, 'issue', 92), title: 'Fix case folding' }
  const branch = 'codex/reviewflow-issue-92-test'
  const tree = await prepareTree(store, repo, source, item, local.head, false, branch)
  const fixed = await git(source, ['show', `${local.base}:invite.mjs`])
  writeFileSync(join(tree.path, 'invite.mjs'), fixed)
  const signal = new AbortController().signal
  const digest = await changesDigest(tree)
  await verifyChanges(tree, repo, signal)
  let pushes = 0
  let requests = 0
  const target: PushTarget = {
    current: () => revision(sink, `refs/heads/${branch}`).catch(() => ''),
    async send(sha) {
      pushes++
      assert.notEqual(sha, local.head)
      await git(tree.path, ['push', '--quiet', sink, `${sha}:refs/heads/${branch}`])
    },
  }
  const provider: PlatformClient = {
    async sync() { throw Error('No network') }, async checkHead() { throw Error('No network') },
    async review() { throw Error('No network') }, async reply() { throw Error('No network') },
    async createPr(task, head, base, body) {
      requests++
      assert.equal(task.number, 92)
      assert.equal(head, branch)
      assert.equal(base, 'main')
      assert.ok(await target.current())
      assert.match(body, /Closes #92/)
      return { number: 93, url: 'https://github.com/example/repository/pull/93' }
    },
  }
  const guard = () => signal.throwIfAborted()
  await assert.rejects(publishTree(store, repo, item, tree, provider, signal, guard, 'stale', target), /验证时/)
  assert.equal(pushes, 0)
  assert.equal(requests, 0)
  const pushed = await publishTree(store, repo, item, tree, provider, signal, guard, digest, target)
  assert.equal(pushed.createdPr?.number, 93)
  assert.equal((await target.current()), pushed.pushed)
  assert.equal((await inspectTree(tree)).changed, false)
  assert.equal(pushes, 1)
  assert.equal(requests, 1)
  assert.equal(await revision(source, 'HEAD'), local.head)
  assert.equal(await git(source, ['status', '--porcelain']), '')
})

test('auto verification runs the subproject test script for changed files and publishLocal validates changeHash', async context => {
  const store = testStore(context)
  const source = await sampleSource(store.home)
  const repo = project({ path: source, mode: 'publish', test: 'auto' })
  store.put('project', repo)
  const local = await localReview({ ...repo, platform: 'local' })
  const item = { ...initialize(`${repo.id}:pr:83`, repo, 'mine', 83), title: 'Fix subproject', source: 'users/test/sub', target: 'main', head: local.head, base: local.base }
  store.put('item', item)
  const tree = await prepareTree(store, repo, source, item, local.head, false, item.source)
  const sub = join(tree.path, 'tools', 'demo')
  mkdirSync(sub, { recursive: true })
  writeFileSync(join(sub, 'package.json'), JSON.stringify({ name: 'demo', scripts: { test: 'node -e "process.exit(0)"' } }))
  writeFileSync(join(sub, 'index.js'), 'export const ok = true\n')
  const signal = new AbortController().signal
  const result = await verifyChanges(tree, repo, signal)
  assert.match(result, /auto 验证通过：npm test \(tools\/demo\)/)
  const digest = await changesDigest(tree)
  store.put('tree', { ...tree, changed: true, changeHash: digest })
  const service = new Service(store, () => ({
    async sync() { throw Error('No network') }, async checkHead() { return local.head },
    async review() { throw Error('No network') }, async reply() { throw Error('No network') }, async createPr() { throw Error('No network') },
  }), async () => { throw Error('Codex should not run for publishLocal') })
  assert.throws(() => service.publishLocal({ item: item.id, head: item.head, changeHash: 'stale', nonce: randomUUID() }), /已变化/)
  assert.throws(() => service.publishLocal({ item: item.id, head: 'wrong', changeHash: digest, nonce: randomUUID() }), /提交已变化/)
  const prevPump = service.worker.pump.bind(service.worker)
  service.worker.pump = () => {}
  try {
    service.publishLocal({ item: item.id, head: item.head, changeHash: digest, nonce: randomUUID() })
  } finally {
    service.worker.pump = prevPump
  }
  const queued = store.queued()
  assert.equal(queued?.kind, 'publish')
  assert.equal(queued?.input, digest)
})
