import { DatabaseSync } from 'node:sqlite'
import { existsSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { z } from 'zod'
import { allowsWorkflow, type Checkout, type ConversationLink, type Diagnostics, type JobKind, type Message, type Project, type Settings, type Snapshot, type TaskRun, type WorkItem } from '../shared/model'
import { normalizeReviewPasses } from '../shared/review'
import { clean, defaultRoot, hash, privateDirectory, randomId } from './system'

interface Tables {
  project: Project
  item: WorkItem
  run: TaskRun
  tree: Checkout
  session: { id: string; thread: string; project: string; writable: boolean; alternate?: string }
  conversation: ConversationLink
  claim: { id: string; machine: string; revision: string; thread: string }
  publication: { id: string; state: 'sending' | 'sent'; result?: string; plan?: string }
  config: Settings & { autoReview?: boolean; authors?: string[] }
}

export function defaults(): Settings {
  return {
    root: defaultRoot, interval: 180, reviewRules: [], autoReviewLocal: false, autoValidate: true, autoFix: true, autoReply: true,
    pullIssues: true, pullTasks: true, autoImplement: true, routes: {},
    githubIdentity: process.env.REVIEWFLOW_GITHUB_TOKEN ? 'REVIEWFLOW_GITHUB_TOKEN' : 'gh',
    azureIdentity: process.env.REVIEWFLOW_ADO_PAT ? 'REVIEWFLOW_ADO_PAT' : process.env.AZURE_DEVOPS_EXT_PAT ? 'AZURE_DEVOPS_EXT_PAT' : 'az',
  }
}

export class Store {
  db: DatabaseSync
  version = Date.now()
  readonly location: string
  private machine?: string

  get machineId() {
    if (this.machine) return this.machine
    if (this.home === ':memory:') this.machine = randomId()
    else {
      const path = join(privateDirectory(this.machineHome), 'machine-id')
      if (!existsSync(path)) writeFileSync(path, randomId(), { flag: 'wx', mode: 0o600 })
      this.machine = z.uuid().parse(readFileSync(path, 'utf8').trim())
    }
    return this.machine
  }

  localClaim(item: WorkItem) {
    const claim = this.get('claim', item.id)
    const link = this.get('conversation', item.session)
    if (claim && link && claim.machine === this.machineId && link.machine === this.machineId &&
      link.item === item.id && link.project === item.project && link.thread === claim.thread && link.branch === item.source) return claim
  }
  constructor(readonly home: string, private readonly machineHome = home) {
    this.location = home === ':memory:' ? home : join(privateDirectory(home), 'reviewflow.sqlite')
    this.db = new DatabaseSync(this.location)
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=5000; PRAGMA synchronous=FULL;
      CREATE TABLE IF NOT EXISTS records (kind TEXT NOT NULL, id TEXT NOT NULL, data TEXT NOT NULL, PRIMARY KEY(kind,id));
      CREATE INDEX IF NOT EXISTS jobs_by_state ON records(json_extract(data,'$.state')) WHERE kind='run';
      CREATE TABLE IF NOT EXISTS messages (id INTEGER PRIMARY KEY AUTOINCREMENT, session TEXT NOT NULL, role TEXT NOT NULL, text TEXT NOT NULL, time INTEGER NOT NULL, ref TEXT);
      CREATE INDEX IF NOT EXISTS by_session ON messages(session,id);`)
  }

  get settings(): Settings {
    const saved = this.get('config', 'default')
    if (saved) {
      delete saved.autoReview
      delete saved.authors
    }
    const merged = { ...defaults(), ...saved }
    return {
      ...merged,
      reviewRules: merged.reviewRules.map(rule => rule.passes ? { ...rule, passes: normalizeReviewPasses(rule.passes) } : rule),
    }
  }

  transaction<Result>(operation: () => Result): Result {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      this.db.exec('COMMIT')
      return result
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }

  get<Key extends keyof Tables>(kind: Key, id: string): Tables[Key] | undefined {
    const row = this.db.prepare('SELECT data FROM records WHERE kind=? AND id=?').get(kind, id)
    if (row) return JSON.parse(String(row.data))
  }

  rows<Key extends keyof Tables>(kind: Key): Tables[Key][] {
    return this.db.prepare('SELECT data FROM records WHERE kind=? ORDER BY rowid').all(kind).map(row => JSON.parse(String(row.data)))
  }

  put<Key extends keyof Tables>(kind: Key, value: Tables[Key]) {
    const id = 'id' in value ? value.id : 'default'
    this.db.prepare('INSERT INTO records(kind,id,data) VALUES(?,?,?) ON CONFLICT(kind,id) DO UPDATE SET data=excluded.data').run(kind, id, JSON.stringify(value))
    this.version++
  }

  remove(kind: keyof Tables, id: string) {
    this.db.prepare('DELETE FROM records WHERE kind=? AND id=?').run(kind, id)
    this.version++
  }

  message(session: string, role: Message['role'], text: string, ref?: string) {
    if (!text.trim()) return
    const result = this.db.prepare('INSERT INTO messages(session,role,text,time,ref) VALUES(?,?,?,?,?)').run(session, role, clean(text).slice(0, 32000), Date.now(), ref?.slice(0, 12) ?? null)
    this.version++
    return Number(result.lastInsertRowid)
  }

  resultMessage(job: TaskRun) {
    if (job.resultMessageId === undefined) return
    const row = this.db.prepare("SELECT text FROM messages WHERE id=? AND session=? AND role='codex'").get(job.resultMessageId, job.session)
    if (row) return String(row.text)
  }

  messages(session?: string, limit = 500): Message[] {
    const rows = session
      ? this.db.prepare('SELECT * FROM messages WHERE session=? ORDER BY id DESC LIMIT ?').all(session, limit)
      : this.db.prepare('SELECT * FROM messages ORDER BY id DESC LIMIT ?').all(limit)
    return rows.reverse() as unknown as Message[]
  }

  search(query: string) {
    return this.db.prepare('SELECT DISTINCT session FROM messages WHERE instr(lower(text),lower(?)) > 0 LIMIT 300').all(query).map(row => String(row.session))
  }

  queued(): TaskRun | undefined {
    const row = this.db.prepare("SELECT data FROM records WHERE kind='run' AND json_extract(data,'$.state')='queued' ORDER BY rowid LIMIT 1").get()
    return row ? JSON.parse(String(row.data)) : undefined
  }

  enqueue(item: WorkItem, kind: JobKind, key: string, input = '', automatic = true, options: Pick<TaskRun, 'focusComment' | 'localOnly'> = {}) {
    const id = hash([item.id, kind, key].join('\0')).slice(0, 32)
    const previous = this.get('run', id)
    if (previous && previous.state !== 'superseded') return false
    const ownershipRevision = item.kind === 'mine' ? this.localClaim(item)?.revision : undefined
    const run: TaskRun = { id, kind, item: item.id, itemKind: item.kind, ownershipRevision, session: item.session, head: item.head, input, state: 'queued', stage: '排队中', created: Date.now(), automatic, ...options }
    this.put('run', run)
    const current = this.get('item', item.id) ?? item
    if (current.state !== 'running') this.put('item', { ...current, lastJob: id, state: 'queued', note: run.stage, question: undefined, choices: undefined })
    return true
  }

  mergeHistory(from: string, to: string) {
    if (from === to) return
    this.db.prepare('UPDATE messages SET session=? WHERE session=?').run(to, from)
    this.version++
  }

  threadFor(id: string, project: string, writable: boolean) {
    const session = this.get('session', id)
    if (session?.project !== project) return undefined
    return session.writable === writable ? session.thread : session.alternate
  }

  rememberThread(id: string, project: string, writable: boolean, thread: string) {
    this.put('session', { id, project, writable, thread, alternate: this.threadFor(id, project, !writable) })
  }

  recover() {
    this.transaction(() => {
      for (const job of this.rows('run')) {
        if (job.state !== 'running') continue
        const error = '上次执行中断。已保留工作树和历史，检查后可重试。'
        this.put('run', { ...job, state: 'failed', error, stage: '已中断', finished: Date.now() })
        const item = this.get('item', job.item)
        if (item?.lastJob === job.id) this.put('item', { ...item, state: 'failed', note: error })
        this.message(job.session, 'event', error)
      }
    })
  }

  snapshot(diagnostics: Diagnostics): Snapshot {
    const jobs = this.rows('run').reverse().map(job => ({ ...job, input: '' }))
    const projects = this.rows('project')
    const byId = new Map(projects.map(project => [project.id, project]))
    const items = this.rows('item').filter(item => {
      const project = byId.get(item.project)
      return !project || allowsWorkflow(project, item.kind)
    })
    return {
      version: this.version, settings: this.settings, projects, items,
      jobs: jobs.filter((job, index) => index < 120 || ['running', 'queued'].includes(job.state)),
      messages: this.messages(undefined, 300), trees: this.rows('tree'), conversations: this.rows('conversation'), diagnostics,
    }
  }

  close() { this.db.close() }
}
