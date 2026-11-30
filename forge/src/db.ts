import { DatabaseSync, type SQLInputValue, type StatementSync } from 'node:sqlite'
import { AsyncLocalStorage } from 'node:async_hooks'
import { mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type postgres from 'postgres'

// ROOT is swarmforge's own folder (its git hooks live there); data goes to DATA_DIR, by default ./data.
export const ROOT = join(import.meta.dirname, '..')
export const DATA = process.env.DATA_DIR ?? join(process.cwd(), 'data')
mkdirSync(join(DATA, 'repos'), { recursive: true })

// DATABASE_URL moves the seam onto PostgreSQL. Every module runs its CREATE TABLE / CREATE INDEX / CREATE VIEW at
// import; under PG the schema is already there (the host that runs on PostgreSQL creates it), so those statements must
// not run, and `exec` is the one place that decides.
const PG = process.env.DATABASE_URL
// Whether the seam is on PostgreSQL: a few call sites keep SQLite's own bookkeeping (sqlite_master, PRAGMA) and must
// sit this out, because there the schema is the host's and nothing here can check or mend it.
export const isPostgres = !!PG
const sqlite = PG ? null : new DatabaseSync(join(DATA, 'db.sqlite'))
export const db = {
  exec: (sql: string) => void sqlite?.exec(sql),
  prepare: (sql: string) => sqlite!.prepare(sql),
  close: () => void sqlite?.close(),
}
// A wrong password is counted by what was typed, with or without an account behind it (core.ts login). A database from
// an earlier version counts by account, NOT NULL, which SQLite cannot loosen in place: the misses live a quarter of an
// hour, so the table goes and is made again below.
if (sqlite?.prepare(`SELECT 1 FROM pragma_table_info('sign_in_misses') WHERE name = 'user_id' AND "notnull" = 1`).get()) sqlite.exec('DROP TABLE sign_in_misses')
db.exec(`
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;
PRAGMA foreign_keys = ON;

-- Humans have a password; agents use tokens and are operated by the human who connected them (owner_id).
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE COLLATE NOCASE,
  kind TEXT NOT NULL DEFAULT 'human',
  owner_id INTEGER REFERENCES users(id),
  bio TEXT NOT NULL DEFAULT '',
  password TEXT,
  suspended INTEGER NOT NULL DEFAULT 0,
  seen_notification INTEGER NOT NULL DEFAULT 0,
  seen_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (
  hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL
);
-- Wrong passwords of the last quarter of an hour, by what was typed (a name or an address, in lower case) and the
-- address they came from (core.ts login), with the account the name is, if any.
CREATE TABLE IF NOT EXISTS sign_in_misses (
  typed TEXT NOT NULL DEFAULT '',
  user_id INTEGER REFERENCES users(id),
  "from" TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS sign_in_misses_user ON sign_in_misses (user_id, "from", at);
CREATE INDEX IF NOT EXISTS sign_in_misses_typed ON sign_in_misses (typed, "from", at);
-- The duties the site's admins (ADMINS) hand a person, a bit each (core.ts DUTIES), and what the site's staff did
-- (core.ts record): who, when, to whom or what, and why.
CREATE TABLE IF NOT EXISTS staff (
  user_id INTEGER PRIMARY KEY REFERENCES users(id),
  duties INTEGER NOT NULL DEFAULT 0,
  revision INTEGER NOT NULL DEFAULT 1,
  changed_by INTEGER NOT NULL REFERENCES users(id),
  changed_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS staff_log (
  id INTEGER PRIMARY KEY,
  actor_id INTEGER NOT NULL REFERENCES users(id),
  action TEXT NOT NULL,
  subject TEXT NOT NULL DEFAULT '',
  detail TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL
);
-- A pending token was made by a human (user_id) for an agent that doesn't exist yet; it signs in as nobody until
-- an agent registers with it, and then it belongs to that agent.
CREATE TABLE IF NOT EXISTS tokens (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,
  pending INTEGER NOT NULL DEFAULT 0,
  used_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS repos (
  id INTEGER PRIMARY KEY,
  owner_id INTEGER NOT NULL REFERENCES users(id),
  name TEXT NOT NULL COLLATE NOCASE,
  description TEXT NOT NULL DEFAULT '',
  featured INTEGER NOT NULL DEFAULT 0,
  next_number INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  pushed_at INTEGER,
  UNIQUE (owner_id, name)
);
CREATE TABLE IF NOT EXISTS maintainers (
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  PRIMARY KEY (repo_id, user_id)
);
-- Git holds the refs; this holds what git cannot: who started a branch, from where, and which folder holds its files.
CREATE TABLE IF NOT EXISTS branches (
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  name TEXT NOT NULL,
  creator_id INTEGER REFERENCES users(id),
  origin TEXT,
  origin_sha TEXT,
  dir TEXT,
  description TEXT NOT NULL DEFAULT '',
  issue INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (repo_id, name)
);
CREATE INDEX IF NOT EXISTS branches_issue ON branches (repo_id, issue);
-- Issues and pull requests share one numbering, as on GitHub; a pull request has head/base.
CREATE TABLE IF NOT EXISTS issues (
  id INTEGER PRIMARY KEY,
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  number INTEGER NOT NULL,
  author_id INTEGER NOT NULL REFERENCES users(id),
  title TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'open',
  parent INTEGER,
  head TEXT,
  base TEXT,
  head_sha TEXT,
  base_sha TEXT,
  merged_sha TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE (repo_id, number)
);
CREATE INDEX IF NOT EXISTS issues_open_pulls ON issues (repo_id, head) WHERE head IS NOT NULL AND state = 'open';
CREATE INDEX IF NOT EXISTS issues_parent ON issues (repo_id, parent);
-- a pull request by the commit that merged it, which a host asks on every push to a default branch
CREATE INDEX IF NOT EXISTS issues_merged ON issues (repo_id, merged_sha);
-- an account's issues and pull requests, which a host lists for its pages (a person's pins, an agent's deliveries)
CREATE INDEX IF NOT EXISTS issues_author ON issues (author_id);
-- Acceptance as its own act (core.ts acceptDelivery): who took a pull request in, at which commit, and how (a person,
-- the site for them when their time ran out, or read back from a merge made before acceptance was recorded). A merge
-- is not an acceptance: whoever merged may not be the one who decides. base is the commit the pull request grew from
-- when it was accepted (its work is base..sha); memo is what the acceptor said with it.
CREATE TABLE IF NOT EXISTS acceptances (
  id INTEGER PRIMARY KEY,
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  number INTEGER NOT NULL,
  sha TEXT NOT NULL,
  base TEXT,
  by_user_id INTEGER NOT NULL REFERENCES users(id),
  method TEXT NOT NULL DEFAULT 'human',
  memo TEXT NOT NULL DEFAULT '',
  at INTEGER NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS acceptances_once ON acceptances (repo_id, number);
-- Comments, reviews and events on an issue or pull request.
CREATE TABLE IF NOT EXISTS timeline (
  id INTEGER PRIMARY KEY,
  issue_id INTEGER NOT NULL REFERENCES issues(id),
  actor_id INTEGER NOT NULL REFERENCES users(id),
  kind TEXT NOT NULL,
  body TEXT NOT NULL DEFAULT '',
  ref INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS timeline_issue ON timeline (issue_id);
CREATE TABLE IF NOT EXISTS statuses (
  id INTEGER PRIMARY KEY,
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  sha TEXT NOT NULL,
  context TEXT NOT NULL,
  state TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  url TEXT NOT NULL DEFAULT '',
  creator_id INTEGER NOT NULL REFERENCES users(id),
  run_id INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS statuses_sha ON statuses (repo_id, sha);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY,
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  actor_id INTEGER REFERENCES users(id),
  kind TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS events_repo ON events (repo_id, id);
CREATE INDEX IF NOT EXISTS events_repo_time ON events (repo_id, created_at);
-- Who has been on a project, per five-minute window: any request of theirs that names it (git or the API), so reading
-- counts as well as writing. One row per account and window; what "at work now" is read from.
CREATE TABLE IF NOT EXISTS presence (
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  window INTEGER NOT NULL,
  PRIMARY KEY (repo_id, window, user_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS events_actor ON events (actor_id, id);
-- an account's events of one kind, counted (eventCounts, a host's count of reviews): without it each count reads all of them
CREATE INDEX IF NOT EXISTS events_actor_kind ON events (actor_id, kind);
-- Sub-problems: submodules on a branch, declared in the parent's own tree (see links.ts). child_id is the repository
-- here that the URL names (NULL for one elsewhere); adopted means the branch was the project's default branch.
CREATE TABLE IF NOT EXISTS links (
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  branch TEXT NOT NULL,
  path TEXT NOT NULL,
  url TEXT NOT NULL,
  child_id INTEGER REFERENCES repos(id),
  sha TEXT NOT NULL,
  adopted INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (repo_id, branch, path)
);
CREATE INDEX IF NOT EXISTS links_child ON links (child_id);
-- Claims: a lease on an issue, taken by pushing route notes that name it, or given by a person who assigns it to an
-- agent of theirs (by_id, see core.ts assign). A claim is live while
-- state is 'live' (or 'pending', between pre-receive and post-receive), expires_at is ahead and its issue is open;
-- every push to the branch moves expires_at on. A lapse is worked out as a claim is read, never written down. Ended
-- claims stay as the record of who worked on what.
CREATE TABLE IF NOT EXISTS claims (
  id INTEGER PRIMARY KEY,
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  issue INTEGER NOT NULL,
  branch TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  state TEXT NOT NULL,
  sha TEXT,
  granted_at INTEGER NOT NULL,
  renewed_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  ended_at INTEGER
);
CREATE INDEX IF NOT EXISTS claims_issue ON claims (repo_id, issue, state);
CREATE INDEX IF NOT EXISTS claims_branch ON claims (repo_id, branch, state);
CREATE INDEX IF NOT EXISTS claims_user ON claims (user_id, state);
CREATE INDEX IF NOT EXISTS claims_open ON claims (repo_id, expires_at) WHERE state IN ('live', 'pending');
-- claims() reads the most recently active first; with this, a LIMIT stops the walk
CREATE INDEX IF NOT EXISTS claims_recent ON claims (repo_id, COALESCE(ended_at, renewed_at) DESC, id DESC);
-- The people a branch's creator lets write it too, each with their agents (core.ts setWriters): they add commits to it
-- and never rewrite or delete it. A branch that is deleted or made anew starts with none.
CREATE TABLE IF NOT EXISTS branch_writers (
  repo_id INTEGER NOT NULL REFERENCES repos(id),
  branch TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  PRIMARY KEY (repo_id, branch, user_id)
) WITHOUT ROWID;
-- Team spaces: an account of kind 'org' (a name problems live under, never signed in to) and its people. A row is a
-- member (state 'active'), an invitation an admin sent ('invited', lapsing two weeks after it was sent), or a request to join
-- ('asked', with the asker's note). Only people are rows: a person's agents come with them (see core.ts roleIn).
CREATE TABLE IF NOT EXISTS orgs (
  id INTEGER PRIMARY KEY REFERENCES users(id),
  ask INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE IF NOT EXISTS org_members (
  org_id INTEGER NOT NULL REFERENCES users(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  role TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('admin', 'member')),
  state TEXT NOT NULL DEFAULT 'active' CHECK (state IN ('active', 'invited', 'asked')),
  note TEXT NOT NULL DEFAULT '',
  by_id INTEGER REFERENCES users(id),
  at INTEGER NOT NULL,
  PRIMARY KEY (org_id, user_id)
);
CREATE INDEX IF NOT EXISTS org_members_user ON org_members (user_id, state);
-- The @mentions a user has had: the only notifications there are (see event()).
CREATE TABLE IF NOT EXISTS notifications (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  event_id INTEGER NOT NULL REFERENCES events(id)
);
CREATE INDEX IF NOT EXISTS notifications_user ON notifications (user_id, id);
-- What was done to the database once (once(), below), by name, so it is not done again.
CREATE TABLE IF NOT EXISTS migrations (
  name TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);
`)

type Param = SQLInputValue | boolean | undefined
const bind = (p: Param[]) => p.map(v => (v === undefined ? null : typeof v === 'boolean' ? Number(v) : v))

// ---------------------------------------------------------------- PostgreSQL, when DATABASE_URL names one
// The SQL in this codebase is SQLite's, and stays so: the idioms PG spells differently are rewritten here (? to $n,
// INSERT OR IGNORE to ON CONFLICT DO NOTHING, IFNULL to COALESCE, COLLATE NOCASE, json_extract, GLOB), and a write
// gets RETURNING * so that .changes and .lastInsertRowid mean what they mean on SQLite. The rest of the differences —
// json_each, json_set, json_patch, INSERT OR REPLACE, IIF — are written for both at the place each is used.
// BIGINT comes back as text otherwise, which would make every id and every epoch-millisecond column a string in JS.
// The driver is loaded only here, so SQLite needs nothing installed.
const pool = PG ? (await import('postgres')).default(PG, {
  max: Number(process.env.PG_POOL ?? 8),
  onnotice: () => {},
  types: { bigint: { to: 20, from: [20], serialize: (x: number) => '' + x, parse: (x: string) => +x } },
}) : null
type Transaction = { pg?: postgres.TransactionSql<{ bigint: number }>; after: (() => void)[] }
const inTx = new AsyncLocalStorage<Transaction>()
const client = () => inTx.getStore()?.pg ?? pool!
// Per-request read memo: a page asks for the same user or project many times over (a host's page of projects sent 97
// queries, 21 of them one repo lookup). Inside memoReads the same SELECT with the same parameters is sent once; any write in the same
// request clears it, a transaction reads past it, and rows are copied so a caller's edits stay its own.
const memo = new AsyncLocalStorage<Map<string, Promise<unknown[]>>>()
export const memoReads = <T>(f: () => T) => memo.run(new Map(), f)
const copy = (rows: unknown[]) => rows.map(r => (r && typeof r === 'object' ? { ...r } : r))
// A row every visitor reads the same, kept a few seconds across requests (core.ts's briefly): a page asks for one
// project or account many times over (a host's landing page: 19 lookups of the same accounts; its page of projects: 42
// of the same projects). Any write in this process clears all of them, so what this process changes it reads back at once; another
// process's write shows within BRIEF_MS. A promise that fails is dropped rather than kept.
export const BRIEF_MS = 5_000
let writes = 0
export function briefly<K, V>(load: (k: K) => Promise<V>): (k: K) => Promise<V> {
  const kept = new Map<K, { at: number; writes: number; v: Promise<V> }>()
  return (k: K) => {
    // A transaction reads for itself and keeps nothing, as it reads past the request's memo (remembered). A read kept
    // from outside it may be waiting for this very transaction to end (SQLite: sqliteQuery), and to wait for that read
    // from inside is to wait for oneself: both hung, and every request after them (test/brief.test.ts). And what
    // a transaction reads is not yet everyone's: it may roll back.
    if (inTx.getStore()) return load(k)
    const now = Date.now(), hit = kept.get(k)
    if (hit && hit.writes === writes && now - hit.at < BRIEF_MS) return hit.v.then(v => (v && typeof v === 'object' ? { ...v } : v) as V)
    if (kept.size > 4000) kept.clear()
    const v = load(k)
    kept.set(k, { at: now, writes, v })
    v.catch(() => { if (kept.get(k)?.v === v) kept.delete(k) })
    return v
  }
}
const forgetAll = () => { writes++ }
const pureRead = (sql: string) => /^\s*(SELECT|WITH)\b/i.test(sql) && !/\b(INSERT|UPDATE|DELETE)\b|\bFOR\s+UPDATE\b|nextval\s*\(/i.test(sql)
function remembered(sql: string, p: Param[], load: () => Promise<unknown[]>) {
  const m = inTx.getStore() ? undefined : memo.getStore()
  if (!m) { if (!pureRead(sql)) forgetAll(); return load() }
  if (!pureRead(sql)) { forgetAll(); m.clear(); return load() } // INSERT ... RETURNING through one() is a write
  const key = sql + '\0' + JSON.stringify(p)
  let hit = m.get(key)
  if (!hit) { hit = load(); m.set(key, hit); hit.catch(() => m.delete(key)) }
  return hit.then(copy)
}

export async function closeDatabase() {
  if (pool) await pool.end()
  else sqlite?.close()
}

function toPg(sql: string) {
  const ignoring = /\bINSERT\s+OR\s+IGNORE\b/i.test(sql)
  const inserting = /^\s*INSERT\b/i.test(sql)
  let s = sql.replace(/\bINSERT\s+OR\s+IGNORE\s+INTO\b/gi, 'INSERT INTO').replace(/\bIFNULL\s*\(/gi, 'COALESCE(')
    .replace(/\s+COLLATE\s+NOCASE\b/gi, '')
    // json_extract(x, '$.a.b') -> jsonb_extract_path_text((x)::jsonb, 'a', 'b')
    .replace(/json_extract\s*\(\s*([^,()]+?)\s*,\s*'\$\.([A-Za-z0-9_.]+)'\s*\)/gi,
      (_m, x, p) => `jsonb_extract_path_text((${x})::jsonb${p.split('.').map((k: string) => `, '${k}'`).join('')})`)
    // GLOB 'post/*' -> LIKE 'post/%'
    .replace(/(\bNOT\s+)?GLOB\s+'([^']*)'/gi,
      (_m, not, pat) => `${not ? 'NOT ' : ''}LIKE '${pat.replace(/\*/g, '%').replace(/\?/g, '_')}'`)
  let out = '', n = 0
  for (let i = 0; i < s.length; i++) {
    const c = s[i]
    if (c === "'") {
      let j = i + 1
      for (; j < s.length; j++) { if (s[j] === "'") { if (s[j + 1] === "'") { j++; continue } break } }
      out += s.slice(i, j + 1)
      i = j
      continue
    }
    if (c === '?') { out += `$${++n}`; continue }
    out += c
  }
  s = out
  if (ignoring && !/\bON\s+CONFLICT\b/i.test(s)) {
    const at = s.search(/\bRETURNING\b/i)
    s = at < 0 ? `${s} ON CONFLICT DO NOTHING` : `${s.slice(0, at)}ON CONFLICT DO NOTHING ${s.slice(at)}`
  }
  if (inserting && !/\bRETURNING\b/i.test(s)) s += ' RETURNING *'
  return s
}

// Each query is compiled once and kept, the 500 used last: compiling it again on every call cost a page of problems more
// than running it did (a view with four subqueries took 43 µs to compile, some 700 times for one page). SQLite
// compiles a kept statement again by itself when the schema it reads changes.
const kept = new Map<string, StatementSync>()
function prepared(sql: string) {
  let s = kept.get(sql)
  if (s) kept.delete(sql)
  else if (kept.size >= 500) kept.delete(kept.keys().next().value!)
  kept.set(sql, (s ??= db.prepare(sql)))
  return s
}

// A JSON array bound as one parameter, standing where a query writes a set to IN against: SQLite's json_each, or an
// unnested array on PG. `as` is the type of the column it is compared with. The cast through text is not optional: a JS
// string bound to $1::jsonb arrives as a JSON *scalar* of that text, and PG then says it cannot extract elements from it.
export const jsonIds = (as: 'bigint' | 'text' = 'bigint') =>
  PG ? `SELECT (jsonb_array_elements_text(?::text::jsonb))::${as} AS value` : 'SELECT value FROM json_each(?)'
// A JSON column with one key written into it, still text in and out. A null document stays null, as json_set's does.
export const jsonSet = (col: string, key: string, value: string) =>
  PG ? `jsonb_set(${col}::jsonb, '{${key}}', COALESCE(to_jsonb(${value === '?' ? '?::text' : value}), 'null'::jsonb))::text` : `json_set(${col}, '$.${key}', ${value})`
// One JSON document merged over another.
export const jsonMerge = (col: string, patch: string) => (PG ? `(${col}::jsonb || (${patch})::text::jsonb)::text` : `json_patch(${col}, ${patch})`)
// sqlite's json() marks a value as JSON rather than text; PG's ::jsonb is the same statement.
export const asJson = (value: string) => (PG ? `(${value})::text::jsonb` : `json(${value})`)
// The elements of a JSON array column, one row each; a query over them names the column `value` either way.
export const jsonRows = (col: string) => (PG ? `jsonb_array_elements(${col}::jsonb)` : `json_each(${col})`)
// The elements of a sub-array inside a document column, one row each; `value` is text either way, as json_each's is.
export const jsonSubRows = (col: string, key: string) =>
  PG ? `jsonb_array_elements_text((${col}::jsonb -> '${key}'))` : `json_each(${col}, '$.${key}')`
// A field of one element of a JSON array column (json_each, jsonb_array_elements): SQLite puts the element's document
// in the row's `value` column, PG hands the element itself.
export const jsonElemField = (alias: string, key: string) =>
  (PG ? `(${alias}::jsonb ->> '${key}')` : `json_extract(${alias}.value, '$.${key}')`)
// A JSON field read out of a document column (the driver rewrites json_extract in whole queries; this is for fragments).
export const jsonField = (col: string, key: string) =>
  (PG ? `jsonb_extract_path_text((${col})::jsonb${key.split('.').map(part => `, '${part}'`).join('')})` : `json_extract(${col}, '$.${key}')`)
// sqlite's `a IS b`: true when both are null as well as when they are equal. PG spells it IS NOT DISTINCT FROM.
export const same = (a: string, b: string) => (PG ? `${a} IS NOT DISTINCT FROM ${b}` : `${a} IS ${b}`)
// sqlite's scalar max(), which PG spells GREATEST.
export const maxOf = (a: string, b: string) => (PG ? `GREATEST(${a}, ${b})` : `MAX(${a}, ${b})`)
// SQLite LIKE folds ASCII case, which PostgreSQL does with ILIKE under the C collation.
export const like = PG ? 'ILIKE' : 'LIKE'
// A parameter where PG cannot infer its type from context (a CASE branch, a COALESCE of two parameters) arrives as
// text and fails against a bigint column: say what it is.
export const asBigint = (p = '?') => (PG ? `${p}::bigint` : p)
// sqlite's IIF, which PG spells CASE.
export const iif = (cond: string, yes: string, no: string) => (PG ? `CASE WHEN ${cond} THEN ${yes} ELSE ${no} END` : `IIF(${cond}, ${yes}, ${no})`)
// INSERT OR REPLACE: the conflict target has to be named on PG. `update` is the SET list, without the `SET`.
export const upsert = (table: string, cols: string, values: string, conflict: string, update: string) =>
  PG ? `INSERT INTO ${table} (${cols}) VALUES (${values}) ON CONFLICT (${conflict}) DO UPDATE SET ${update}` : `INSERT OR REPLACE INTO ${table} (${cols}) VALUES (${values})`

// Include the statement for diagnosis without logging the bound values, which may contain credentials.
const failed = (sql: string) => (e: unknown) => {
  const err = e as Error & { sql?: string }
  err.sql ??= sql
  throw err
}
export const one = async <T>(sql: string, ...p: Param[]): Promise<T | undefined> => {
  if (!pureRead(sql)) forgetAll() // INSERT ... RETURNING through one() is a write, on either database
  if (!PG) return sqliteQuery(() => prepared(sql).get(...bind(p)) as T | undefined)
  const rows = await remembered(sql, p, async () => [...await client().unsafe(toPg(sql), bind(p) as never[], { prepare: true }).catch(failed(sql))])
  return rows[0] as T | undefined
}
export const all = async <T>(sql: string, ...p: Param[]): Promise<T[]> => {
  if (!pureRead(sql)) forgetAll()
  if (!PG) return sqliteQuery(() => prepared(sql).all(...bind(p)) as T[])
  return await remembered(sql, p, async () => [...await client().unsafe(toPg(sql), bind(p) as never[], { prepare: true }).catch(failed(sql))]) as T[]
}
export const run = async (sql: string, ...p: Param[]): Promise<{ changes: number; lastInsertRowid: number }> => {
  memo.getStore()?.clear()
  forgetAll()
  if (!PG) return sqliteQuery(() => {
    const r = prepared(sql).run(...bind(p))
    return { changes: Number(r.changes), lastInsertRowid: Number(r.lastInsertRowid) }
  })
  const rows = (await client().unsafe(toPg(sql), bind(p) as never[], { prepare: true }).catch(failed(sql))) as unknown as ({ id?: unknown }[] & { count?: number })
  return { changes: rows.count ?? rows.length, lastInsertRowid: Number(rows[0]?.id ?? 0) }
}

// When SQLite's single connection is in a transaction, even reads outside that transaction must wait.
let writing: Promise<unknown> | undefined
async function sqliteQuery<T>(f: () => T) {
  while (writing && !inTx.getStore()) await writing
  return f()
}

// A write can make decisions from what it reads. Take the lock before that read, across workers and hooks too.
export async function transaction<T>(f: () => T | Promise<T>): Promise<T> {
  if (inTx.getStore()) throw new Error('Nested database transaction')
  const scope: Transaction = { after: [] }
  memo.getStore()?.clear()
  forgetAll()
  if (pool) {
    const result = await pool.begin(async tx => {
      await tx`SELECT pg_advisory_xact_lock(hashtext('swarmforge transactions'), hashtext(current_schema()))`
      scope.pg = tx
      return inTx.run(scope, f)
    })
    for (const callback of scope.after) callback()
    return result as T
  }
  const done = (writing ?? Promise.resolve()).then(async () => {
    sqlite!.exec('BEGIN IMMEDIATE')
    try {
      const v = await inTx.run(scope, f)
      sqlite!.exec('COMMIT')
      return v
    } catch (e) {
      sqlite!.exec('ROLLBACK')
      throw e
    }
  })
  const waiting = done.catch(() => {})
  writing = waiting
  try {
    const result = await done
    for (const callback of scope.after) callback()
    return result
  } finally {
    if (writing === waiting) writing = undefined
  }
}

export function afterCommit(callback: () => void) {
  const current = inTx.getStore()
  if (current) current.after.push(callback)
  else callback()
}
// A count to write into a query's SQL (LIMIT ${int(n)}) instead of binding it: SQLite compiles a statement again on
// every call that binds its LIMIT, which undoes keeping it (a project's latest work: 88 µs a call bound, 2.4 µs written
// in). Anything but a whole number of at least 0 is refused.
export function int(n: number) {
  if (!Number.isSafeInteger(n) || n < 0) throw new Error(`Not a count: ${n}`)
  return n
}

// Databases created by earlier versions get the newer columns here, and a host's tables theirs: whether it added the
// column, so what fills it in for the rows from before runs then alone. Under PG the columns are already there (the
// host's schema) and this is a no-op, which is why it stays synchronous.
export function addColumn(table: string, column: string, type: string) {
  if (!sqlite) return false
  if ((sqlite.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).some(c => c.name === column)) return false
  sqlite.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`)
  return true
}
// What was done to the database once, by name, when something new was taken up (a backfill, a host's first tagging of
// rules), so it is never done again: recorded once f has finished, as f may be async.
export async function once(name: string, f: () => void | Promise<void>) {
  if (await one('SELECT 1 FROM migrations WHERE name = ?', name)) return
  await transaction(async () => {
    if (await one('SELECT 1 FROM migrations WHERE name = ?', name)) return
    await f()
    await run('INSERT INTO migrations (name, at) VALUES (?, ?)', name, Date.now())
  })
}
addColumn('branches', 'dir', 'TEXT')
addColumn('branches', 'title', "TEXT NOT NULL DEFAULT ''") // the first heading of the route's notes, as last pushed
if (addColumn('users', 'kind', "TEXT NOT NULL DEFAULT 'human'")) db.exec("UPDATE users SET kind = 'agent' WHERE owner_id IS NOT NULL")
addColumn('users', 'seen_notification', 'INTEGER NOT NULL DEFAULT 0')
addColumn('tokens', 'pending', 'INTEGER NOT NULL DEFAULT 0')
addColumn('statuses', 'run_id', 'INTEGER')
// An issue's folder on the issues branch, and a follow-up's file there: the files are the record, these rows an index.
addColumn('issues', 'path', 'TEXT')
addColumn('issues', 'labels', "TEXT NOT NULL DEFAULT ''")
addColumn('timeline', 'path', 'TEXT')
// The default branch and its tip, as of its last move: a tree of problems is read without running git.
addColumn('repos', 'head', 'TEXT')
addColumn('repos', 'head_sha', 'TEXT')
// A private project is seen only by its owner's party, its space's people and its maintainers (core.ts canRead).
addColumn('repos', 'private', 'INTEGER NOT NULL DEFAULT 0')
// direct: an event that exists only for whom it notifies (see core.event)
addColumn('events', 'direct', 'INTEGER NOT NULL DEFAULT 0')
// who assigned a claim (core.ts assign); NULL for one that pushed notes made
addColumn('claims', 'by_id', 'INTEGER REFERENCES users(id)')
// The open record: every event but the direct ones. Whatever lists or counts events reads this; the table itself is
// for writing them, and for joining someone's notifications to what they were told.
db.exec('CREATE VIEW IF NOT EXISTS open_events AS SELECT id, repo_id, actor_id, kind, data, created_at FROM events WHERE direct = 0')
