import { json } from 'node:stream/consumers'
import { spawnSync } from 'node:child_process'
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, watch } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { DIR, HOME, RUN, VERSION, inRace, keep, machine, readJson, stored, write } from './home.js'
import { activity, livePart } from './live.js'
import { claudeAgents, carriedOn, codexTurnEnded, givenName, inventoryOrigin, sessionHead } from './project.js'
import { maskSecrets } from './secrets.js'
import { logFiles, sha256 } from './sessions.js'
import { plain } from './term.js'

export const LIVE_TIMEOUT = 15000
const storage = join(DIR, 'session-devices')
const files = dir => { try { return readdirSync(dir, { withFileTypes: true }).filter(f => f.isFile()).map(f => f.name) } catch { return [] } }
const clean = value => plain(maskSecrets(String(value || ''))).replace(/(?:\/[^\s/]+){2,}|[A-Z]:\\\S+|\S+@\S+\.\S+/gi, '…').replace(/\s+/g, ' ').trim().slice(0, 120)
export function computer(host = machine(), registered = stored().device) {
  const name = clean(host.replace(/\.local$/i, ''))
  if (/^(localhost|bogon)$/i.test(name) && typeof registered === 'string') return clean(registered) || name
  return name || 'Local'
}
// What each session's log says of it, by its file as it was when read; kept on this computer between runs (its person's
// alone to read), since reading hundreds of logs again is what made the list slow to open.
const heads = new Map(), configs = new Map()
const known = join(RUN, 'session-heads.json')
let recalled = false, unsaved = false, saved = 0
function recall() {
  if (recalled) return
  recalled = true
  const had = readJson(known)
  if (had?.version !== VERSION || !Array.isArray(had.heads) || !Array.isArray(had.configs)) return
  for (const [log, head] of had.heads) if (!heads.has(log)) heads.set(log, head)
  for (const [root, config] of had.configs) if (!configs.has(root)) configs.set(root, config)
}
function remember(now = Date.now()) {
  if (!unsaved || now - saved < 60_000) return
  unsaved = false; saved = now
  try { keep(known, { version: VERSION, heads: [...heads], configs: [...configs] }) } catch {}
}

function projectRoot(cwd) {
  if (!cwd) return ''
  let d = cwd
  while (dirname(d) !== d) {
    const git = join(d, '.git')
    if (existsSync(git)) {
      try {
        if (statSync(git).isFile()) {
          const gitdir = resolve(d, readFileSync(git, 'utf8').trim().replace(/^gitdir: /, ''))
          const common = resolve(gitdir, readFileSync(join(gitdir, 'commondir'), 'utf8').trim())
          if (basename(common) === '.git') return dirname(common)
        }
      } catch {}
      return d
    }
    d = dirname(d)
  }
  return cwd
}

export function folderIssue(cwd) {
  if (typeof cwd !== 'string' || !isAbsolute(cwd)) return 'inaccessible'
  try {
    if (!statSync(cwd).isDirectory()) return 'missing'
  } catch (e) { return ['ENOENT', 'ENOTDIR'].includes(e.code) ? 'missing' : 'inaccessible' }
}

function catalog() {
  const claude = process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude')
  const codex = process.env.CODEX_HOME || join(homedir(), '.codex')
  return { claude, codex, archive: join(codex, 'archived_sessions'), logs: new Map(), roots: new Map(), origins: new Map() }
}

function titles(codex) {
  const names = new Map()
  try {
    for (const line of readFileSync(join(codex, 'session_index.jsonl'), 'utf8').split('\n')) {
      try {
        const entry = JSON.parse(line)
        if (entry.id && entry.thread_name && !carriedOn(entry.thread_name)) names.set(entry.id, entry.thread_name)
      } catch {}
    }
  } catch {}
  return names
}

function readLog(logs, kind, log, now) {
  const stem = basename(log, '.jsonl')
  if (stem.startsWith('agent-')) return
  let stat
  try { stat = lstatSync(log) } catch {}
  if (!stat?.size || !stat.isFile()) {
    logs.delete(log)
    heads.delete(log)
    return
  }
  let cached = heads.get(log)
  if (cached?.at !== stat.mtimeMs || cached?.size !== stat.size || cached?.ino !== stat.ino) {
    const head = sessionHead(kind, log)
    const ended = kind === 'codex' && now - stat.mtimeMs < 120000 && codexTurnEnded(log)
    const key = kind === 'codex' ? stem.match(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i)?.[0] || stem : stem
    cached = { kind, key, at: stat.mtimeMs, size: stat.size, ino: stat.ino, head, ended }
    heads.set(log, cached)
    unsaved = true
  }
  logs.set(log, cached)
}

/** Reads the logs nobody has read yet a few at a time, so that a screen keeps taking keys; the list then opens at once. */
export async function readAhead(signal) {
  recall()
  const c = catalog(), now = Date.now()
  let since = performance.now()
  for (const [kind, logs] of [['codex', logFiles('codex')], ['claude-code', logFiles('claude-code')]]) for (const log of logs) {
    if (signal?.aborted) return
    readLog(c.logs, kind, log, now)
    if (performance.now() - since > 8) { await new Promise(r => setTimeout(r, 4)); since = performance.now() }
  }
  remember()
}

function scan(c, now) {
  recall()
  c.roots.clear()
  c.origins.clear()
  c.names = titles(c.codex)
  c.logs.clear()
  for (const kind of ['codex', 'claude-code'])
    for (const log of logFiles(kind)) readLog(c.logs, kind, log, now)
  for (const f of files(c.archive)) if (f.endsWith('.jsonl')) readLog(c.logs, 'codex', join(c.archive, f), now)
  for (const log of heads.keys()) if (!c.logs.has(log)) heads.delete(log)
  remember(now)
}

export function inventory(running = claudeAgents(), now = Date.now()) {
  const c = catalog()
  scan(c, now)
  return list(c, running, now)
}

function originFor(origins, root) {
  if (!origins.has(root)) {
    // git is asked again only once the repository's own configuration was written
    const config = root && statSync(join(root, '.git', 'config'), { throwIfNoEntry: false }), had = configs.get(root)
    if (config && had?.at === config.mtimeMs && had.size === config.size) origins.set(root, had.origin)
    else {
      const origin = root && existsSync(join(root, '.git')) ? inventoryOrigin(root) : null
      origins.set(root, origin)
      if (config) { configs.set(root, { at: config.mtimeMs, size: config.size, origin }); unsaved = true }
    }
  }
  return origins.get(root)
}

function mainCheckout(root) {
  try { return lstatSync(join(root, '.git')).isDirectory() } catch { return false }
}

export function readOnlyProject(row) {
  const root = row.projectDir
  if (row.kind === 'codex' && !row.archived && row.projectReadOnly && root && row.group &&
    mainCheckout(root) && inventoryOrigin(root) === row.group) return root
}

function list({ roots, origins, names, archive, logs }, running, now) {
  const rows = new Map(), projects = new Map(), live = new Map((running || []).map(a => [a.sessionId, a]))
  const add = (kind, key, cwd, title, branch, at, log, head, ended) => {
    const a = kind === 'claude-code' && live.get(key), id = kind + ':' + key
    if (rows.get(id)?.at >= at) return
    if (inRace(cwd)) return
    if (!roots.has(cwd)) roots.set(cwd, { root: projectRoot(cwd), issue: folderIssue(cwd) })
    const { root, issue } = roots.get(cwd)
    if (!projects.has(root)) projects.set(root, {
      origin: originFor(origins, root),
      recorded: new Set(), fallback: sha256(root),
    })
    const project = projects.get(root)
    if (head?.origin) project.recorded.add(head.origin)
    const state = a ? a.status === 'busy' ? 'working' : /wait|input|permission|block/i.test(a.status) ? 'waiting' : 'idle'
      : kind === 'claude-code' && running ? 'off' : !ended && now - at < 120000 ? 'working' : 'idle'
    const row = { kind, key, log, cwd, at, state, ...(issue ? { folderIssue: issue } : {}), title: clean(givenName(a) || (kind === 'codex' && names.get(key)) || title || a?.name), branch: clean(branch),
      project: clean(basename(root)) || '…', group: project.origin || head?.origin, subagent: !!head?.subagent, ...(head?.headless ? { headless: true } : {}), archived: !!log && dirname(log) === archive }
    if (issue === 'missing' && head?.origin) row.group = head.origin
    rows.set(id, row)
  }
  for (const [log, { kind, key, head: h, at, ended }] of logs) {
    if (h) add(kind, key, h.cwd || '', h.title, h.branch, Math.trunc(at), log, h, ended)
  }
  for (const [key, a] of live) if (!rows.has('claude-code:' + key)) add('claude-code', key, a.cwd || '', a.name, '', Number(a.startedAt) || now, null)
  const checkouts = new Map()
  for (const [root, project] of projects) {
    if (project.origin && mainCheckout(root)) checkouts.set(project.origin, checkouts.has(project.origin) ? null : root)
  }
  for (const row of rows.values()) {
    if (row.kind === 'codex' && row.folderIssue === 'missing' && !row.archived && logs.get(row.log)?.head.origin) {
      const root = roots.get(row.cwd).root
      const dir = origins.get(root) === row.group && mainCheckout(root) ? root : checkouts.get(row.group)
      if (dir) { row.projectDir = dir; row.projectReadOnly = true }
    }
    if (row.group) continue
    const { recorded, fallback } = projects.get(roots.get(row.cwd).root)
    row.group = recorded.size === 1 ? recorded.values().next().value : fallback
    if (row.group === fallback) row.unnamed = true // grouped by its folder alone
  }
  return [...rows.values()].sort((a, b) => b.at - a.at)
}

/** `agents` says which Claude Code sessions run, at once or in its own time; `running` is what is known of that already. */
export function observeInventory(agents = claudeAgents, dir, running) {
  const c = catalog(), dirty = new Map(), watchers = []
  const here = projectRoot(dir)
  let rescan = true, names = false, checkAgents = false
  let rows, scanned, asked, lively = 0, asking = false, told = false, expires = Infinity
  const close = () => { for (const w of watchers.splice(0)) w.close() }
  function listen(dir, recursive, changed) {
    try {
      const w = watch(dir, { persistent: false, recursive }, (event, file) => {
        if (!file) rescan = true
        else changed(file.split(sep), event)
      })
      w.on('error', () => { rescan = true; w.close() })
      watchers.push(w)
    } catch {}
  }
  function start() {
    close()
    for (const home of new Set([c.codex, c.claude])) {
      if (!existsSync(home)) listen(dirname(home), false, ([file]) => { if (file === basename(home)) rescan = true })
    }
    listen(c.codex, false, ([file]) => {
      if (file === 'session_index.jsonl') names = true
      if (file === 'sessions' || file === 'archived_sessions') rescan = true
    })
    listen(c.claude, false, ([file]) => {
      if (file === 'projects') rescan = true
      if (file === 'sessions') checkAgents = true
    })
    listen(join(c.claude, 'sessions'), false, () => { checkAgents = true })
    for (const [kind, dir, depth] of [['codex', join(c.codex, 'sessions'), 4], ['codex', c.archive, 1], ['claude-code', join(c.claude, 'projects'), 2]]) {
      listen(dir, depth > 1, (parts, event) => {
        if (parts.some(p => !p || p.startsWith('.'))) return
        if (parts.length < depth && event === 'rename') rescan = true
        const file = parts.at(-1)
        if (parts.length !== depth || !file.endsWith('.jsonl') || (depth === 4 && !file.startsWith('rollout-'))) return
        dirty.set(join(dir, ...parts), kind)
        if (kind === 'claude-code') checkAgents = true
      })
    }
  }
  function read(now = Date.now(), force = false) {
    const full = rescan || force || now - scanned >= 30000
    const poll = full || ((checkAgents || running?.length) && now - asked >= 2000)
    // one at work is looked at again also while it writes nothing: its last minutes go by
    const aging = lively && now - lively >= 5000
    if (!poll && !names && !dirty.size && !told && !aging && now < expires) return rows
    if (full) {
      start()
      scan(c, now)
      scanned = now
      rescan = false
    } else {
      for (const [log, kind] of dirty) readLog(c.logs, kind, log, now)
      if (names) c.names = titles(c.codex)
    }
    dirty.clear()
    names = told = false
    if (poll) {
      asked = now
      checkAgents = false
      if (!asking) {
        const answer = agents()
        if (typeof answer?.then === 'function') {
          asking = true
          answer.then(list => { running = list; told = true }, () => {}).finally(() => { asking = false })
        } else running = answer
      }
    }
    const next = list(c, running, now)
    if (here && here !== HOME) { // one's home is where a terminal opens, not what is worked on
      const group = originFor(c.origins, here) || next.find(row => c.roots.get(row.cwd).root === here)?.group
      if (group) for (const row of next) if (row.group === group) row.current = true
    }
    lively = 0
    for (const row of next) if (row.log && ['working', 'waiting'].includes(row.state)) { Object.assign(row, activity(row.kind, row.log, now)); lively = now }
    expires = Infinity
    for (const r of next) if (r.state === 'working' && (r.kind === 'codex' || !running)) expires = Math.min(expires, r.at + 120000)
    if (!rows || JSON.stringify(next) !== JSON.stringify(rows)) rows = next
    return rows
  }
  return { read, close }
}

export const sessionRef = row => ['codex', 'claude-code'].includes(row.kind) && typeof row.key === 'string' && /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(row.key || '')
  ? sha256('shoal:' + row.kind + ':' + row.key) : undefined

export function snapshot(rows, device = computer()) {
  return { device: clean(device), rows: rows.map(row => {
    const { kind, at, state, project, group, branch, title, archived, subagent } = row
    const ref = sessionRef(row) || (typeof row.ref === 'string' && /^[a-f0-9]{64}$/.test(row.ref) ? row.ref : null)
    return { kind, at, state, project: clean(project), group, branch: clean(branch), title: clean(title), archived: !!archived,
      ...(['missing', 'inaccessible'].includes(row.folderIssue) ? { folderIssue: row.folderIssue } : {}),
      ...(row.projectReadOnly === true && row.folderIssue === 'missing' && kind === 'codex' && !archived ? { projectReadOnly: true } : {}),
      ...(subagent === true ? { subagent: true } : {}), ...(['working', 'waiting'].includes(state) ? livePart(row) : {}), ...(ref ? { ref } : {}) }
  }) }
}

export const routeFile = device => join(DIR, 'terminal', sha256(device) + '.ssh')
export function sshArgs(host, action) {
  if (!/^[a-z0-9][a-z0-9_.-]*$/i.test(host || '') || !['host', 'exchange', 'reverse', 'watch-peer'].includes(action))
    throw new Error('Invalid Shoal SSH route')
  return ['-T', '-o', 'BatchMode=yes', '-o', 'StrictHostKeyChecking=yes', '-o', 'ConnectTimeout=5',
    '-o', 'ServerAliveInterval=10', '-o', 'ServerAliveCountMax=2', host,
    'PATH=/opt/homebrew/bin:/usr/local/bin:$PATH "$HOME/.shoal/bin/shoal" devices ' + action]
}

const indexPath = (device, dir = storage) => join(dir, sha256(device) + '.json')
const refresh = join(storage, '.refresh')
export const requestRefresh = () => write(refresh, '', 0o600)
export const lastRequest = () => statSync(refresh, { throwIfNoEntry: false })?.mtimeMs || 0
// a computer the site told of says itself whether it is there (devices.js); one kept over SSH by when it was last heard
export const offline = (peer, now) => typeof peer.online === 'boolean' ? !peer.online : peer.synced && now - peer.synced >= (peer.live ? LIVE_TIMEOUT : 180000)

export function receive(data, dir = storage, live = false) {
  if (typeof data?.device !== 'string' || !clean(data.device) || !Array.isArray(data.rows) || !data.rows.every(r => ['codex', 'claude-code'].includes(r?.kind) &&
    ['working', 'idle', 'waiting', 'off'].includes(r.state) && Number.isSafeInteger(r.at) && /^[a-f0-9]{64}$/.test(r.group)))
    throw new Error('Invalid session index')
  const peer = { ...snapshot(data.rows, data.device), synced: Date.now(), ...(live ? { live: true } : {}) }
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  write(indexPath(peer.device, dir), JSON.stringify(peer), 0o600)
  if (live) peer.ino = statSync(indexPath(peer.device, dir)).ino
  return peer
}

export function heartbeat(peer) {
  const file = indexPath(peer.device), now = new Date()
  if (statSync(file, { throwIfNoEntry: false })?.ino !== peer.ino) return false
  utimesSync(file, now, now)
  return true
}

const stamps = new WeakMap()
export function peers(dir = storage, previous = []) {
  const old = new Map(previous.map(p => [indexPath(p.device, dir), p]))
  return files(dir).filter(f => /^[a-f0-9]{64}\.json$/.test(f)).map(f => {
    const file = join(dir, f), stat = lstatSync(file, { throwIfNoEntry: false })
    if (!stat?.isFile()) return null
    const last = old.get(file), stamp = stamps.get(last)
    const same = stamp && stat.ino === stamp.ino && stat.birthtimeMs === stamp.birthtimeMs && stat.size === stamp.size
    if (same && stat.mtimeMs === stamp.mtimeMs) return last
    const peer = same && last.live ? { ...last } : readJson(file)
    if (!peer?.device || !Array.isArray(peer.rows)) return null
    if (peer.live) peer.synced = stat.mtimeMs
    stamps.set(peer, stat)
    return peer
  }).filter(Boolean)
}

export async function exchange(args) {
  const [action, host] = args
  if (action === 'exchange' && !process.stdin.isTTY) {
    receive(await json(process.stdin))
    process.stdout.write(JSON.stringify(snapshot(inventory())))
    return 0
  }
  if (action !== 'sync' || !/^[a-z0-9][a-z0-9_.-]*$/i.test(host || '')) throw new Error('shoal devices sync <ssh-host>')
  const local = snapshot(inventory())
  const result = spawnSync('ssh', sshArgs(host, 'exchange'),
    { input: JSON.stringify(local), encoding: 'utf8', timeout: 45000, maxBuffer: 32 * 1024 * 1024 })
  if (result.status !== 0) throw new Error('Session index sync failed. Check SSH and the CLI version on the other device.')
  const peer = receive(JSON.parse(result.stdout))
  keep(routeFile(peer.device), { host })
  console.log(local.device, local.rows.length, peer.device, peer.rows.length)
  return 0
}
