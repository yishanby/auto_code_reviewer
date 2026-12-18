import assert from 'node:assert/strict'
import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { TestContext } from 'node:test'
import { reviewAuthorKey, type Project, type WorkItem } from '../shared/model'
import type { AssistantOutput } from '../server/codex'
import { initialize, prId, type Feed } from '../server/providers/api'
import { Store } from '../server/store'

export function directory(context: TestContext, dispose?: () => void | Promise<void>) {
  const parent = realpathSync.native(tmpdir())
  const root = mkdtempSync(join(parent, 'reviewflow-test-'))
  context.after(async () => {
    await dispose?.()
    const actual = realpathSync.native(root)
    assert.equal(dirname(actual), parent)
    assert.match(basename(actual), /^reviewflow-test-[\w-]+$/)
    rmSync(actual, { recursive: true, force: true, maxRetries: 3 })
  })
  return root
}

export function testStore(context: TestContext) {
  const root: string = directory(context, () => store.close())
  const store = new Store(join(root, 'data'))
  store.put('config', { ...store.settings, root: join(root, 'trees') })
  return store
}

export function project(details: Partial<Project> = {}): Project {
  return { id: 'example', platform: 'github', slug: 'example/repository', enabled: true, path: '', user: '', base: 'HEAD~1', head: 'HEAD',
    mode: 'review', test: 'none', identity: '', branch: 'main', ...details }
}

export function review(repo: Project, details: Partial<WorkItem> = {}): WorkItem {
  return {
    ...initialize(prId(repo, 19), repo, 'review', 19), head: 'b'.repeat(40), base: 'a'.repeat(40), title: 'Update invite flow',
    author: 'Taylor', source: 'feat/invites', updated: 100, ...details,
  }
}

export function ruleFor(item: WorkItem) {
  return { project: item.project, author: reviewAuthorKey(item), enabled: true }
}

export function feed(project: Project, prs: WorkItem[] = [], tasks: WorkItem[] = []): Feed {
  return { project, prs, tasks, tasksRead: true }
}

export function answer(details: Partial<AssistantOutput> = {}): AssistantOutput {
  return { summary: 'No changes required', question: '', choices: [], findings: [], decisions: [], ...details }
}
