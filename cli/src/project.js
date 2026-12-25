// The folder `shoal` was started in, as a project: the Claude Code and Codex sessions on this computer that work in it
// (in any worktree of the same repository), read from the clients' own logs. Shoal starts none of them and runs none:
// it lists them, and hands the terminal to the client that owns one (`claude --resume`, `codex resume`) when its person
// wants to go on in it.
import { execFile, spawnSync } from 'node:child_process'
import { closeSync, existsSync, fstatSync, openSync, readSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, delimiter, dirname, join, sep } from 'node:path'
import { which } from './clients.js'
import { inRace } from './home.js'
import { maskSecrets } from './secrets.js'
import { OFF, codexUserText, gitEnv, logFiles, parseSessionLine, sessionLogPath, sha256, skipUserText, textParts, turnCompleted, visibleUserText } from './sessions.js'
import { plain } from './term.js'

const DAYS = 14, MOST = 30, HEAD = 256 * 1024, TAIL = 512 * 1024, SCAN_LIMIT = 4 * 1024 * 1024
const real = p => { try { return realpathSync(p) } catch { return null } }
const json = s => { try { return JSON.parse(s) } catch { return null } }

/** The repository a folder is in, by the directory every worktree of it shares; a folder outside git is its own. */
const repoOf = dir => {
  const r = spawnSync('git', [...OFF, 'rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: dir, env: gitEnv(), encoding: 'utf8', timeout: 3000 })
  return r.status === 0 && r.stdout.trim() ? real(r.stdout.trim()) : null
}
/** A repository as its remote names it: owner/name in lower case, however it was cloned (ssh, https, a host alias). */
export const remoteNameOf = url => { const m = /([^/:@\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(String(url || '').trim()); return m ? `${m[1]}/${m[2]}`.toLowerCase() : null }
function remoteUrl(dir) {
  const r = spawnSync('git', [...OFF, 'config', '--get', 'remote.origin.url'], { cwd: dir, env: gitEnv(), encoding: 'utf8', timeout: 3000 })
  return r.status === 0 ? r.stdout.trim() : ''
}
export const remoteName = dir => remoteNameOf(remoteUrl(dir))

function originKey(raw) {
  if (typeof raw !== 'string' || !raw || /^[a-z]:[\\/]/i.test(raw)) return null
  try {
    const value = raw.includes('://') ? raw : raw.replace(/^(?:[^/@:\s]+@)?([^/:\s]+):/, 'ssh://$1/')
    const url = new URL(value)
    const path = url.pathname.replace(/\/+$/, '').replace(/\.git$/i, '')
    if (!['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol) || !url.host || !path) return null
    return sha256('origin:' + url.host.toLowerCase() + path)
  } catch { return null }
}
export const inventoryOrigin = dir => originKey(remoteUrl(dir))

/** What the site is told a session works in, and asked for the sessions of: a hash of that name, the same on every
 * computer with a clone of the repository. No path and no address leaves the computer; a folder with no remote has none. */
export const repoId = dir => { const n = remoteName(dir); return n ? sha256('repo:' + n) : null }
export function projectOf(cwd = process.cwd()) {
  const dir = real(cwd) || cwd, repo = repoOf(dir)
  // a repository is called by its main folder, also from a worktree of it
  return { dir, repo, id: repo ? repoId(dir) : null, name: repo && basename(repo) === '.git' ? basename(dirname(repo)) : basename(dir) }
}

/** Read past a large client preamble only while the session's folder or first question is missing. */
function* head(path, out) {
  let fd
  try {
    fd = openSync(path, 'r')
    const size = fstatSync(fd).size, limit = Math.min(size, SCAN_LIMIT)
    const buf = Buffer.alloc(Math.min(HEAD, limit)), decoder = new TextDecoder()
    let offset = 0, partial = ''
    while (offset < limit && !(out.cwd && out.title)) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, limit - offset), offset)
      if (!n) break
      offset += n
      const lines = (partial + decoder.decode(buf.subarray(0, n), { stream: offset < size })).split('\n')
      partial = lines.pop()
      yield* lines
    }
    if (offset === size && partial) yield partial
  } catch {} finally { if (fd !== undefined) closeSync(fd) }
}
/** What a client writes at the head of a session it carries on from an earlier one: its own summary, not a line of its person's. */
const CARRIED = /^This session is being continued from a previous conversation\b/
export const carriedOn = text => CARRIED.test(String(text || '').trimStart())
// what a person typed, not what a client put around it (its environment, a command's output, a reminder)
export function typed(text) {
  text = visibleUserText(String(text || '').trim()).replace(/^(?:\[external unsupported block: \w+\]\s*)+/, '')
  text = text.replace(/^# Files mentioned by the user:\r?\n[\s\S]*?\n## My request:\s*(?=\S)/, '')
  text = text.replace(/<pasted_content\b[^>]*>[\s\S]*?(?:<\/pasted_content[^>]*>|$)/g, ' ').trim() || text // what was pasted is not what was asked
  return text && !text.startsWith('<') && !skipUserText(text) && !CARRIED.test(text) ? text.replace(/\s+/g, ' ') : ''
}

/** What a session's log says of it: the folder, the branch, and a title (one its client gave it, else the first line its
 * person wrote: not the summary a client opens a carried-on session with). `headless`: a program started it with one
 * prompt and no window (claude -p, codex exec), as a script, a listener or a test does. */
export function sessionHead(kind, path) {
  const out = { cwd: null, branch: null, title: '' }
  let named = '', first
  for (const line of head(path, out)) {
    const o = json(line)
    if (!o || typeof o !== 'object') continue
    if (kind === 'codex') {
      const p = o.payload && typeof o.payload === 'object' ? o.payload : {}
      if (o.type === 'session_meta') {
        out.cwd ??= typeof p.cwd === 'string' ? p.cwd : null
        out.branch ??= typeof p.git?.branch === 'string' ? p.git.branch : null
        const origin = originKey(p.git?.repository_url)
        if (origin) out.origin = origin
        if (p.source === 'subagent' || p.source?.subagent) out.subagent = true
        if (p.source === 'exec' || p.originator === 'codex_exec') out.headless = true
      } else if (!out.title && p.type === 'user_message') out.title = typed(p.message)
      else if (!out.title && p.type === 'message' && p.role === 'user') out.title = typed(codexUserText(p.content))
    } else {
      if (o.isSidechain) return null // a subagent's log is not a session of its person's
      if (typeof o.cwd === 'string') out.cwd ??= o.cwd
      if (typeof o.gitBranch === 'string' && o.gitBranch) out.branch ??= o.gitBranch
      if (o.type === 'custom-title' || o.type === 'ai-title' || o.type === 'summary') named ||= String(o.customTitle || o.aiTitle || o.title || o.summary || '').replace(/\s+/g, ' ').trim()
      else if (o.type === 'user' && !o.isMeta) {
        if (first === undefined && (first = o.entrypoint || '') === 'sdk-cli') out.headless = true
        if (!out.title && !o.isCompactSummary) out.title = typed(textParts(o.message?.content).join('\n'))
      }
    }
    if (out.cwd && out.title && (kind === 'codex' || named)) break
  }
  // what a log holds reaches a terminal: no escape or control character of it does
  out.title = plain(maskSecrets(named || out.title)).slice(0, 200)
  out.branch = out.branch && plain(out.branch).slice(0, 100)
  return out
}

const repoIds = new Map()
/**
 * What a listener adds to a session it reports, so that its person finds it from another computer of theirs: the
 * repository it works in (repoId), its branch, and its title: the name its client gave it, else the first line its
 * person wrote, with what looks like a key masked. The site shows the title to that person alone. A session that is in
 * no repository with a remote is found from nowhere else, and nothing of it is added.
 */
export function sessionOrigin(kind, key) {
  const path = sessionLogPath(kind, key), h = path ? sessionHead(kind, path) : null
  if (!h) return {}
  const dir = h.cwd && real(h.cwd)
  if (dir && !repoIds.has(dir)) repoIds.set(dir, repoId(dir))
  const repo = dir ? repoIds.get(dir) : null
  const title = repo ? h.title.replaceAll(dir, '…').replace(/(?:\/(?:Users|home)\/|[A-Z]:\\Users\\)\S+/gi, '…').slice(0, 120).trim() : ''
  return { ...(repo ? { repo } : {}), ...(title ? { title } : {}), ...(h.branch ? { branch: h.branch } : {}) }
}

/** The Claude Code sessions running on this computer, as Claude Code itself says them: `claude agents --json`, the one
 * way it documents for a script to ask. [{sessionId, cwd, name, status, startedAt}], or null where it cannot be asked
 * (no `claude`, an older one, no answer in three seconds, an answer that is not the list): the caller then goes by the
 * logs alone. Nothing of Claude Code's own files is read for this, and nothing is sent to a session. */
export function claudeAgents(ask = spawnSync, bin = which('claude')) {
  if (!bin) return null
  let r
  try { r = ask(bin, ['agents', '--json'], { encoding: 'utf8', timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true }) } catch { return null }
  const list = !r || r.error || r.status !== 0 ? null : json(r.stdout)
  return Array.isArray(list) ? list.filter(a => a && typeof a === 'object' && typeof a.sessionId === 'string' && a.sessionId) : null
}
/** The same, without holding up whoever asks: for a screen, which must take keys meanwhile (`claude` can take seconds). */
export const claudeAgentsSoon = (bin = which('claude')) => new Promise(done => {
  if (!bin) return done(null)
  try {
    const p = execFile(bin, ['agents', '--json'], { encoding: 'utf8', timeout: 3000, maxBuffer: 8 * 1024 * 1024, windowsHide: true },
      (error, stdout) => done(claudeAgents(() => ({ error, status: error ? 1 : 0, stdout }), bin)))
    p.stdin?.end()
  } catch { done(null) }
})
/** The name a person gave a running session. One Claude Code made up from the folder (`project-34`) says less than what
 * the session was asked first, and would take that title's place a second after the screen came up: it is none. */
export const givenName = a => {
  const name = plain(typeof a?.name === 'string' ? a.name : '').replace(/\s+/g, ' ').trim().slice(0, 200), folder = basename(a?.cwd || '')
  return folder && name.startsWith(folder + '-') && /^[0-9a-f]{1,4}$/i.test(name.slice(folder.length + 1)) ? '' : name
}
/** How a running session stands, in this screen's words: working, waiting (for its person), idle. */
const standing = status => (status === 'busy' ? 'working' : /wait|input|permission|block/i.test(String(status)) ? 'waiting' : 'idle')

/** The sessions on this computer that work in this project, newest first: of the last two weeks, thirty at most. One
 * without a line of its person's (a run something else started) is left out. `running` is what Claude Code says is
 * running (claudeAgents()): with it a Claude Code session's state and name are its own (`live`), one that is not
 * running is `off`, and one that runs here and has written no log yet is listed too. Without it (null), and for Codex,
 * which has no such answer, a session whose log was written in the last two minutes is taken to be working. */
export function projectSessions(project, now = Date.now(), running = claudeAgents()) {
  const found = [], same = new Map()
  const inProject = cwd => {
    const dir = real(cwd)
    if (!dir || inRace(dir)) return false
    if (dir === project.dir || dir.startsWith(project.dir + sep)) return true
    if (!project.repo) return false
    if (!same.has(dir)) same.set(dir, repoOf(dir) === project.repo)
    return same.get(dir)
  }
  for (const kind of ['claude-code', 'codex']) for (const path of logFiles(kind)) {
    let at
    try { at = statSync(path).mtimeMs } catch { continue }
    if (now - at > DAYS * 86_400_000) continue
    found.push({ kind, path, at })
  }
  found.sort((a, b) => b.at - a.at)
  const alive = running && new Map(running.map(a => [a.sessionId, a]))
  const name = a => plain(typeof a?.name === 'string' ? a.name : '').replace(/\s+/g, ' ').trim().slice(0, 200)
  const where = dir => (dir === project.dir ? '' : basename(dir)) // which worktree, where it is not the folder shoal was started in
  const rows = [], told = new Set(), folders = new Map() // Claude Code keeps a folder's sessions together: one that is elsewhere tells of them all
  for (const f of found) {
    const stem = basename(f.path).replace(/\.jsonl$/, '')
    if (f.kind === 'claude-code' && (stem.startsWith('agent-') || folders.get(dirname(f.path)) === false)) continue
    if (rows.length >= MOST && !(f.kind === 'claude-code' && alive?.has(stem))) continue // past thirty, only the ones that are running are read
    const h = sessionHead(f.kind, f.path)
    if (!h?.cwd) continue
    const ours = inProject(h.cwd)
    if (f.kind === 'claude-code' && !folders.has(dirname(f.path))) folders.set(dirname(f.path), ours)
    const key = f.kind === 'codex' ? /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/.exec(stem)?.[0] || stem : stem
    const a = f.kind === 'claude-code' ? alive?.get(key) : undefined
    const id = f.kind + ':' + key
    if (!ours || !(h.title || name(a)) || told.has(id)) continue
    told.add(id)
    if (a) alive.delete(key) // told here, from its log
    const dir = real(h.cwd)
    const row = { kind: f.kind, key, hash: sha256(key), cwd: dir, at: Math.trunc(f.at), title: givenName(a) || h.title || name(a), branch: h.branch, where: where(dir), log: f.path,
      ...(a ? { state: standing(a.status), live: true } : { state: f.kind === 'claude-code' && alive ? 'off' : now - f.at < 120_000 ? 'working' : 'idle' }) }
    rows.push(row)
  }
  // running here, and nothing of it in the logs read above: just started, or quiet for longer than they go back
  for (const a of alive?.values() || []) {
    if (typeof a.cwd !== 'string' || !inProject(a.cwd)) continue
    const dir = real(a.cwd)
    rows.push({ kind: 'claude-code', key: a.sessionId, hash: sha256(a.sessionId), cwd: dir, at: Math.trunc(Number(a.startedAt) || now), title: name(a), branch: null, where: where(dir), log: null, state: standing(a.status), live: true })
  }
  return rows.sort((a, b) => b.at - a.at)
}

/** Complete lines newest first, preserving a record split across blocks, including UTF-8 characters. */
function* tail(path) {
  let fd
  try {
    fd = openSync(path, 'r')
    const size = fstatSync(fd).size, from = Math.max(0, size - SCAN_LIMIT)
    let end = size, partial = Buffer.alloc(0)
    while (end > from) {
      const start = Math.max(from, end - TAIL), block = Buffer.alloc(end - start)
      if (readSync(fd, block, 0, block.length, start) !== block.length) return
      end = start
      const bytes = partial.length ? Buffer.concat([block, partial]) : block
      const split = start ? bytes.indexOf(10) : -1
      if (start && split < 0) { partial = bytes; continue }
      partial = bytes.subarray(0, Math.max(0, split))
      yield* bytes.subarray(split + 1).toString('utf8').split('\n').reverse()
    }
  } catch {} finally { if (fd !== undefined) closeSync(fd) }
}
export function codexTurnEnded(path) {
  for (const line of tail(path)) {
    const event = json(line)
    if (turnCompleted('codex', event)) return true
    if (event?.type === 'event_msg' && ['task_started', 'turn_started', 'user_message'].includes(event.payload?.type)) return false
  }
  return false
}

/** Turns out of a session's events ({kind: 'user' | 'assistant', text}, in order): [{user, said}], what its person
 * wrote and the last thing the agent answered to it, oldest first, the last `most` of them. Each is one plain line. */
export function turnsOf(events, most = 3) {
  const turns = [], line = text => plain(maskSecrets(text || '').replace(/(^|\n)\s*[-*+] +(?=\S)/g, '$1· ')).replace(/\s+/g, ' ').trim()
  for (const e of events) {
    if (e?.kind === 'user') { const text = line(typed(e.text)); if (text) turns.push({ user: text, said: '' }) }
    else if (e?.kind === 'assistant') { const text = line(e.text); if (text && !turns.length) turns.push({ user: '', said: text }); else if (text) turns.at(-1).said = text }
  }
  return turns.slice(-most)
}
/** The last turns of a session of this computer, from the end of its log. Read for this screen alone, like a title. */
export const sessionTurns = (s, most = 3) => turnsOf(sessionEvents(s, most), most)
/** What was said in a session since its person's last `most` messages, oldest first. */
export function sessionEvents(s, most) {
  const path = s.log || sessionLogPath(s.kind, s.key)
  if (!path) return []
  const events = []
  let users = 0
  for (const line of tail(path)) {
    const batch = parseSessionLine(s.kind, json(line), 0, 0)
    events.push(...batch.reverse())
    if (batch.some(e => e.kind === 'user' && typed(e.text)) && ++users >= most) break
  }
  return events.reverse()
}

export const sessionPath = () => [dirname(process.execPath), join(homedir(), '.local', 'bin'), process.env.PATH].filter(Boolean).join(delimiter)
export const sessionBin = bin => which(bin, { absolutePathOnly: true, searchPath: sessionPath() }) || bin

/** The command that goes on in a session, or starts a new one, in the client's own interface. */
export const resumeCommand = s => s.kind === 'codex' ? [sessionBin('codex'), 'resume', s.key] : [sessionBin('claude'), '--resume', s.key]
export const startCommand = (kind, text = '') => [sessionBin(kind === 'codex' ? 'codex' : 'claude'), ...(text ? [text] : [])]
/** Going on from a copy of a session, which leaves the session itself as it is. */
export const forkCommand = s => s.kind === 'codex' ? [sessionBin('codex'), 'fork', s.key] : [sessionBin('claude'), '--resume', s.key, '--fork-session']
/**
 * Whether another program holds a Codex conversation now. Codex lets one program write to a conversation at a time, the
 * one holding its lock, and the Codex app keeps the lock of every conversation it has loaded: resumed from a terminal
 * meanwhile, the conversation shows and takes nothing ("This conversation is read-only or unavailable; no operation was
 * sent"). Asked before the terminal is handed over, so that its person is told here and not left to find out there.
 * Where it cannot be told (no lsof, or a slow one) the answer is no, and the resume goes ahead as before.
 */
function writerPids(s) {
  if (s?.kind !== 'codex' || !s.key) return []
  const lock = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'thread-writer-locks', s.key + '.lock')
  if (!existsSync(lock)) return []
  const r = spawnSync(which('lsof') || '/usr/sbin/lsof', ['-Fp', '--', lock], { encoding: 'utf8', timeout: 2000 })
  return r.status === 0 ? [...r.stdout.matchAll(/^p(\d+)$/gm)].map(m => m[1]) : []
}
export const heldElsewhere = s => writerPids(s).length > 0

export function idleSharedWriter(s) {
  if (!s.log || !codexTurnEnded(s.log)) return false
  const control = real(join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'app-server-control', 'app-server-control.sock'))
  if (!control) return false
  const owners = writerPids(s)
  if (owners.length !== 1) return false
  const r = spawnSync(which('lsof') || '/usr/sbin/lsof', ['-nP', '-a', '-p', owners[0], '-U', '-Fn'], {encoding:'utf8', timeout:2000})
  return r.status === 0 && r.stdout.split('\n').includes('n' + control)
}
/** Runs it with the terminal, and comes back when its person leaves it. */
export const launch = (argv, cwd) => spawnSync(argv[0], argv.slice(1), { cwd, stdio: 'inherit', env: { ...process.env, PATH: sessionPath() } })
