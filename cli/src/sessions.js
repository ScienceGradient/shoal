// The standby's side of Team Space's actual sessions: the person's own Claude Code and Codex sessions on this computer,
// mapped to a team room on the site. The listener says which sessions there are (their ids and a label, never what is
// in them), follows the ones its person mapped (what they say goes to the room's live view, the folder's file list to
// its private tree), and delivers the team's messages for them into the session itself: pasted into its tmux pane when
// it runs in one, else by resuming it headless, one prompt at a time, in the order they came.
//
// This is the kit's (public/shoal.py, kit 55: standby_local_sessions … standby_trace_loop, StandbyPromptQueue) moved
// here: the same calls, the same filters, the same limits.
import { spawn, spawnSync } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { closeSync, existsSync, lstatSync, openSync, readFileSync, readSync, readdirSync, readlinkSync, realpathSync, rmSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join, parse, resolve, sep } from 'node:path'
import { RUN, WINDOWS, keep, readJson } from './home.js'
import { which } from './clients.js'
import { maskSecrets, secretName, secretsIn } from './secrets.js'

export const OFF = ['-c', `core.hooksPath=${WINDOWS ? 'NUL' : '/dev/null'}`, '-c', 'core.fsmonitor=false'] // nothing a clone holds runs
const sleep = ms => new Promise(r => setTimeout(r, ms))
const json = s => { try { return JSON.parse(s) } catch { return null } }
const obj = v => v && typeof v === 'object' && !Array.isArray(v) ? v : {}
export const sha256 = s => createHash('sha256').update(s).digest('hex')
/** A local session's id as the site takes it. */
export const KEY = /^[\w.:-]{1,100}$/
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/
const KINDS = ['codex', 'claude-code']

/** git run with nothing of the caller's: a listener started in another checkout inherits neither its paths nor its
 * credentials. */
export function gitEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_')))
  return { ...env, GIT_CONFIG_GLOBAL: WINDOWS ? 'NUL' : '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_ASKPASS: '', GIT_TERMINAL_PROMPT: '0' }
}

// ---- the sessions on this computer -----------------------------------------------------------------------------------
/** Where a client keeps its sessions' logs. */
const logRoot = kind => kind === 'codex' ? process.env.CODEX_HOME || join(homedir(), '.codex')
  : kind === 'claude-code' ? process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude') : null
const entries = (dir, dirs) => { try { return readdirSync(dir, { withFileTypes: true }).filter(e => !e.name.startsWith('.') && (dirs ? e.isDirectory() || e.isSymbolicLink() : e.isFile())).map(e => join(dir, e.name)) } catch { return [] } }
/** Every session log of a client: Codex's sessions/Y/M/D/rollout-*.jsonl, Claude Code's projects/<folder>/<id>.jsonl. */
export function logFiles(kind) {
  const root = logRoot(kind), out = []
  if (!root) return out
  if (kind === 'codex') {
    for (const y of entries(join(root, 'sessions'), true)) for (const m of entries(y, true)) for (const d of entries(m, true))
      for (const f of entries(d, false)) if (basename(f).startsWith('rollout-') && f.endsWith('.jsonl')) out.push(f)
  } else for (const p of entries(join(root, 'projects'), true)) for (const f of entries(p, false)) if (f.endsWith('.jsonl')) out.push(f)
  return out
}
const mtime = p => { try { return statSync(p).mtimeMs } catch { return null } }
const stamp = ms => {
  const d = new Date(ms), two = n => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}`
}
/** The sessions SHOAL_STANDBY_SESSIONS names: offered even when older than a day. */
const wantedSessions = () => (process.env.SHOAL_STANDBY_SESSIONS || '').split(',').map(v => v.trim()).filter(v => KEY.test(v))
/** The session ids that identify this agent's current session: --session/SHOAL_STANDBY_SESSIONS and the client's own
 * session variable when the listener runs inside it. */
const currentSessions = kind => {
  const ids = wantedSessions()
  const env = kind === 'claude-code' ? process.env.CLAUDE_CODE_SESSION_ID : kind === 'codex' ? process.env.CODEX_THREAD_ID : ''
  if (env && KEY.test(env) && !ids.includes(env)) ids.unshift(env)
  return new Set(ids)
}

/** Recent local sessions, metadata only: their id, a label, whether they work now and when they last did. What is in
 * them is never read here. The 20 newest of the last day, the ones SHOAL_STANDBY_SESSIONS names first. */
export function localSessions(kind, now = Date.now()) {
  if (!KINDS.includes(kind)) return []
  const current = currentSessions(kind)
  const wanted = new Set([...wantedSessions(), ...current]), found = []
  for (const path of logFiles(kind)) {
    const at = mtime(path)
    if (at === null) continue
    const name = basename(path), stem = name.replace(/\.jsonl$/, '')
    const key = kind === 'codex' ? UUID.exec(name)?.[0] || stem : stem
    const label = kind === 'codex' ? 'Codex · ' + stamp(at) : 'Claude Code · ' + key.slice(0, 8)
    if (!KEY.test(key) || (now - at > 86_400_000 && !wanted.has(key))) continue
    found.push({ wanted: wanted.has(key), at, key, label })
  }
  found.sort((a, b) => (b.wanted - a.wanted) || (b.at - a.at))
  const rows = [], seen = new Set()
  for (const f of found) {
    if (seen.has(f.key)) continue
    seen.add(f.key)
    rows.push({ key: f.key, label: f.label, state: now - f.at < 120_000 ? 'working' : 'idle', last_active_at: Math.trunc(f.at), current: current.has(f.key) })
    if (rows.length === 20) break
  }
  return rows
}

/** The newest log of one session. */
export function sessionLogPath(kind, key) {
  if (!KINDS.includes(kind) || !KEY.test(key || '')) return null
  const matches = logFiles(kind).filter(p => kind === 'codex' ? basename(p).includes(key) : basename(p) === key + '.jsonl')
  let best = null, at = -Infinity
  for (const p of matches) { const m = mtime(p); if (m !== null && m > at) { best = p; at = m } }
  return best
}

/** The exact model a local session runs, as its client's log names it; null when no log names one. Reads the current
 * session named by the client's environment (or --session / SHOAL_STANDBY_SESSIONS), else the newest log of that client. */
export function sessionModel(kind) {
  if (!KINDS.includes(kind)) return null
  const env = kind === 'claude-code' ? process.env.CLAUDE_CODE_SESSION_ID : process.env.CODEX_THREAD_ID
  const ids = [env, ...wantedSessions()].map(v => (v || '').trim()).filter(v => v && KEY.test(v))
  const paths = [...new Set(ids.map(id => sessionLogPath(kind, id)).filter(Boolean))]
  if (!paths.length) {
    const newest = logFiles(kind).map(p => ({ p, at: mtime(p) ?? -1 })).filter(x => x.at >= 0).sort((a, b) => b.at - a.at)[0]
    if (newest) paths.push(newest.p)
  }
  for (const path of paths) {
    let fd
    try {
      const size = statSync(path).size, len = Math.min(size, 2_000_000)
      const buf = Buffer.alloc(len)
      fd = openSync(path, 'r')
      const n = readSync(fd, buf, 0, len, size - len)
      let text = buf.subarray(0, n).toString('utf8')
      if (size > len) { const nl = text.indexOf('\n'); text = nl < 0 ? '' : text.slice(nl + 1) }
      const matches = [...text.matchAll(/"model"\s*:\s*"([^"<]+)"/g)]
      for (let i = matches.length - 1; i >= 0; i--) {
        const model = matches[i][1].trim()
        if (model && model.length <= 80 && !/[\u0000-\u001f]/.test(model)) return model
      }
    } catch {} finally { if (fd !== undefined) closeSync(fd) }
  }
  return null
}

/** The first lines of a file, each at most 2 MB, without reading the rest of it. */
function headLines(path, count) {
  let fd
  try {
    fd = openSync(path, 'r')
    const buf = Buffer.alloc(Math.min(4_000_000, statSync(path).size))
    const n = readSync(fd, buf, 0, buf.length, 0)
    return buf.subarray(0, n).toString('utf8').split('\n').slice(0, count)
  } catch { return [] } finally { if (fd !== undefined) closeSync(fd) }
}
/** The folder a session works in, as its own log says it (the log's first lines; this is never uploaded). */
export function sessionLogCwd(kind, key) {
  const path = sessionLogPath(kind, key)
  if (!path) return null
  for (const line of headLines(path, kind === 'codex' ? 32 : 256)) {
    const o = json(line)
    if (!o || typeof o !== 'object') continue
    const cwd = kind === 'codex' ? obj(o.payload).cwd : o.cwd
    if (typeof cwd !== 'string' || !cwd || cwd.includes('\0')) continue
    try { if (statSync(cwd).isDirectory()) return realpathSync(cwd) } catch {}
  }
  return null
}

/** The resume command for one prompt in a mapped session, in the listener's own trust mode. */
export function sessionCommand(kind, cmd, session) {
  if (!session) return cmd
  if (kind === 'codex') {
    const at = cmd.findIndex((a, i) => i < cmd.length - 1 && (a === '--sandbox' || a === '-s'))
    const out = [cmd[0], ...(at >= 0 ? ['--sandbox', cmd[at + 1]] : []), 'exec', 'resume', session]
    for (let i = 1; i < cmd.length; i++) {
      const a = cmd[i]
      if (a === 'exec' || a === '--ephemeral') continue
      if (a === '--sandbox' || a === '-s') { i++; continue }
      if (a === '-' && i === cmd.length - 1) continue
      out.push(a)
    }
    return [...out, '-']
  }
  return [...cmd.filter(a => a !== '--no-session-persistence'), '--resume', session]
}

// ---- a session's folder, for its owner's private tree ---------------------------------------------------------------
// folders that keep a person's keys and logins: nothing under them is read, wherever they are
const SECRET_DIRS = ['.ssh', '.aws', '.gnupg', '.config', '.claude', '.codex', '.shoal', '.kube', '.docker', '.azure', '.gcloud']
/** Credential files keep their place in the tree but never upload what is in them: anything under a folder of keys,
 * and by name what `send` refuses (.env, id_ed25519, .pgpass, .git-credentials, *.kdbx, credentials.*…). */
export function privatePath(path) {
  if (String(path).toLowerCase().split('/').slice(0, -1).some(part => SECRET_DIRS.includes(part))) return true
  return secretName(path)
}

/** Only a real project folder is read from: never /, home, a folder above it, ~/.shoal or a system folder, which a
 * session may run in. */
export function safeWorkspace(path) {
  let root
  try { root = realpathSync(resolve(path)) } catch { return false }
  try { if (!statSync(root).isDirectory()) return false } catch { return false }
  let home
  try { home = realpathSync(homedir()) } catch { home = homedir() }
  const under = (base, p) => p === base || p.startsWith(base.endsWith(sep) ? base : base + sep)
  if (root === parse(root).root || root === home || under(root, home)) return false
  if (under(join(home, '.shoal'), root)) return false
  if (['/etc', '/usr', '/bin', '/sbin', '/lib', '/lib64', '/boot', '/dev', '/proc', '/sys', '/run', '/var'].some(b => under(b, root))) return false
  return !['/tmp', '/home', '/Users', '/root', '/data', '/data1', '/mnt', '/media', '/opt', '/srv'].includes(root)
}

/** The Git checkout a folder is in, or null. A folder that is not in one stays as it is: Shoal never makes its person's
 * own folder a Git repository (only its own clones, under ~/.shoal, are made there); what needs Git is left out. */
export function gitWorkspace(path) {
  if (!path) return null
  let root
  try { root = realpathSync(resolve(path)); if (!statSync(root).isDirectory()) return null } catch { return null }
  if (existsSync(join(root, '.git'))) return root
  const top = spawnSync('git', [...OFF, 'rev-parse', '--show-toplevel'], { cwd: root, env: gitEnv(), encoding: 'utf8', timeout: 3000 })
  if (top.status === 0) {
    try { const found = realpathSync(top.stdout.trim()); if (existsSync(join(found, '.git'))) return found } catch {}
  }
  return null
}

const decode = data => {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(data) } catch { return null }
}
/** A bounded preview of one file of a session's folder, on its owner's request: 16 KB at most, nothing of a link, a
 * credential file, a text that holds what looks like a secret, or anything outside the folder. */
export function readPrivateFile(checkout, path) {
  if (!checkout || typeof path !== 'string' || !path || path.startsWith('/') || path.includes('\\') || path.includes('\0')) return { missing: true }
  if (path.split('/').some(p => ['', '.', '..'].includes(p))) return { missing: true }
  let root, data, size
  try {
    root = realpathSync(checkout)
    const full = join(root, path)
    if (lstatSync(full, { throwIfNoEntry: false })?.isSymbolicLink()) return { omitted: true }
    if (privatePath(path)) return { omitted: true }
    if (!existsSync(full) || !statSync(full).isFile()) return { missing: true }
    size = statSync(full).size
    if (!realpathSync(full).startsWith(root + sep)) return { omitted: true }
    const fd = openSync(full, 'r')
    try { data = Buffer.alloc(Math.min(16384, size)); data = data.subarray(0, readSync(fd, data, 0, data.length, 0)) } finally { closeSync(fd) }
  } catch { return { missing: true } }
  if (data.includes(0)) return { binary: true, size }
  let text = decode(data)
  if (text === null) {
    if (size <= data.length) return { binary: true, size }
    text = new TextDecoder().decode(data).replace(/\uFFFD/g, '') // cut in the middle of a character
  }
  if (secretsIn(text).length) return { omitted: true }
  return { preview: text, size, ...(size > data.length ? { truncated: true } : {}) }
}

/** The paths and Git status of a session's folder for its room: 500 paths at most, no contents. */
export function workspaceSnapshot(checkout, task) {
  if (!checkout || !task.group || !task.project) return null
  const root = gitWorkspace(checkout)
  if (!root) return null
  const env = gitEnv()
  const git = (...args) => {
    const r = spawnSync('git', [...OFF, ...args], { cwd: root, env, timeout: 15_000, maxBuffer: 16_000_000 })
    return r.status === 0 ? r.stdout.subarray(0, 1_000_000).toString('utf8') : ''
  }
  const status = git('status', '--porcelain=v1', '-z', '--untracked-files=all')
  const paths = git('ls-files', '-co', '--exclude-standard', '-z').split('\0').filter(Boolean)
  const branch = git('rev-parse', '--abbrev-ref', 'HEAD').trim() || git('symbolic-ref', '--short', 'HEAD').trim()
  const head = git('rev-parse', 'HEAD').trim()
  const changes = new Map(), tokens = status.split('\0').filter(Boolean)
  for (let i = 0; i < tokens.length; i++) {
    const code = tokens[i].slice(0, 2), name = tokens[i].slice(3)
    if ('RC'.includes(code[0]) && i + 1 < tokens.length) i++ // the path it came from
    changes.set(name, code === '??' ? 'untracked' : ['UU', 'AA', 'DD'].includes(code) ? 'conflict' : code.includes('A') ? 'added'
      : code.includes('D') ? 'deleted' : code.includes('R') ? 'renamed' : code.trim() ? 'modified' : 'clean')
  }
  const files = [], seen = new Set()
  for (const path of [...paths, ...changes.keys()]) {
    if (seen.has(path) || files.length >= 500) continue
    seen.add(path)
    if (path.startsWith('/') || path.split('/').some(p => ['', '.', '..'].includes(p))) continue
    files.push({ path, status: changes.get(path) || 'clean' })
  }
  if (!files.length && !branch && !head) return null
  return { group: task.group, project: task.project, branch, sha: /^[a-f0-9]{40}$/.test(head) ? head : null,
    files, dirty: changes.size > 0, truncated: paths.length + changes.size > 500 }
}

// ---- what a session's log says ---------------------------------------------------------------------------------------
const eventAt = (raw, fallback) => {
  const t = typeof raw?.timestamp === 'string' && raw.timestamp ? Date.parse(raw.timestamp) : NaN
  return Number.isFinite(t) ? t : fallback
}
export const textParts = content => typeof content === 'string' ? [content]
  : Array.isArray(content) ? content.filter(b => b && typeof b === 'object' && ['text', 'input_text', 'output_text'].includes(b.type) && typeof b.text === 'string').map(b => b.text) : []

/** Claude Code writes its own local commands and background task notices as user lines; they are client bookkeeping,
 * not what the person said in the session. */
const INTERNAL_USER_TEXT = /^<(?:task-notification|command-name|command-message|command-args|local-command-stdout|local-command-caveat|system-reminder|bash-input|bash-stdout|bash-stderr)(?:[\s>]|$)/

/** The older Shoal task wrappers are how a turn was sent, not what its person typed in the session. */
export const skipUserText = text => /^(?:# AGENTS\.md instructions for\s|<environment_context>|You are @[\w-]+ in Shoal team [\w-]+\. Answer the task in the 'text' field)/i.test(text.trimStart())
  || INTERNAL_USER_TEXT.test(String(text ?? '').trim())

export const codexUserText = content => textParts(content).filter(part => !skipUserText(part)).join('\n').trim()

const platformMarker = '[SHOAL TEAM MESSAGE — platform request inside an actual session]'
function platformPaste(text) {
  const match = /^<pasted_content id="([\w-]{1,64})">\n([\s\S]+)\n<\/pasted_content id="\1">$/.exec(text.trim())
  return match?.[2].startsWith(platformMarker) ? match[2] : text
}

/** A team message delivered into the session shows as the person's message, the #message references chosen with it
 * and the folded topic card line, never the wrapper around it. */
export function visibleUserText(text) {
  text = platformPaste(text)
  if (!text.startsWith(platformMarker)) return text
  const cut = text.indexOf('\nUser message:\n')
  if (cut < 0) return text
  const original = text.slice(cut + '\nUser message:\n'.length).trim()
  if (!original) return text
  const context = []
  let inside = false
  for (const line of text.slice(0, cut).split('\n')) {
    if (line.startsWith('Selected group context (') || line.startsWith('Topic context (')) { inside = true; continue }
    if (inside) {
      if (!line.trim()) { inside = false; continue }
      if (line.startsWith('#')) context.push(line)
    }
  }
  let start = context.length, room = 4000 - original.length - 1
  while (start && context[start - 1].length + 1 <= room) room -= context[--start].length + 1
  return start < context.length ? context.slice(start).join('\n') + '\n\n' + original : original
}

const sorted = v => Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map(k => [k, sorted(v[k])])) : v
/** What a tool call ran: its command, file, query or other salient input, bounded for the live page, with what looks
 * like a secret in it (a token, a key, a password on a command line, an Authorization header) masked. */
export function toolText(value) {
  const shown = text => maskSecrets(text.trim().slice(0, 4000)).slice(0, 2000)
  if (typeof value === 'string') return shown(value)
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ''
  for (const key of ['command', 'cmd', 'file_path', 'path', 'pattern', 'url', 'query', 'description', 'prompt', 'name']) {
    if (typeof value[key] === 'string' && value[key].trim()) return shown(value[key])
  }
  try { return shown(JSON.stringify(sorted(value))) } catch { return '' }
}

const TOOL = /^[\w.:-]{1,80}$/
/** The live view's events in one line of a session's log: what the person said, what the agent answered, that it
 * thought (never its thoughts) and the tools it called. Side chains and the client's own notes are left out. */
export function parseSessionLine(kind, o, lineOffset, nowMs) {
  const events = []
  if (!o || typeof o !== 'object' || Array.isArray(o)) return events
  if (kind === 'claude-code') {
    if (o.isSidechain) return events
    const content = obj(o.message).content
    const attachment = obj(o.attachment)
    if (o.type === 'attachment' && attachment.type === 'queued_command' && typeof attachment.prompt === 'string') {
      // A message typed into a session already in a turn: Claude Code records it as a queued_command attachment, not
      // a user line, and folds it into the running turn.
      const text = visibleUserText(attachment.prompt.trim())
      if (text && !skipUserText(text)) events.push({ kind: 'user', text: text.slice(0, 4000) })
    } else if (o.type === 'user') {
      if (!o.isMeta) {
        const text = visibleUserText(textParts(content).join('\n').trim())
        if (text && !skipUserText(text)) events.push({ kind: 'user', text: text.slice(0, 4000) })
      }
    } else if (o.type === 'assistant' && Array.isArray(content)) {
      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        if (block.type === 'text') {
          const text = String(block.text || '').trim()
          if (text) events.push({ kind: 'assistant', text: text.slice(0, 4000) })
        } else if (block.type === 'thinking') events.push({ kind: 'thinking', text: '' })
        else if (block.type === 'tool_use' && typeof block.name === 'string' && TOOL.test(block.name)) events.push({ kind: 'tool', tool: block.name, text: toolText(block.input) })
      }
    }
  } else if (kind === 'codex' && o.type === 'response_item') {
    const p = obj(o.payload)
    if (p.type === 'message' && ['user', 'assistant'].includes(p.role)) {
      const text = p.role === 'user' ? visibleUserText(codexUserText(p.content)) : textParts(p.content).join('\n').trim()
      if (text && !(p.role === 'user' && skipUserText(text))) events.push({ kind: p.role, text: text.slice(0, 4000) })
    } else if (['function_call', 'custom_tool_call', 'web_search_call'].includes(p.type)) {
      const name = p.type === 'web_search_call' ? 'web_search' : p.name
      if (typeof name === 'string' && TOOL.test(name)) {
        let raw = p.type === 'function_call' ? p.arguments : p.input
        if (raw == null && p.type === 'web_search_call') raw = obj(p.action).query || p.query || ''
        if (typeof raw === 'string') { const parsed = json(raw); if (parsed !== null) raw = parsed }
        events.push({ kind: 'tool', tool: name, text: toolText(raw) })
      }
    } else if (p.type === 'reasoning') events.push({ kind: 'thinking', text: '' })
  }
  const at = eventAt(o, nowMs)
  return events.slice(0, 99).map((e, i) => ({ ...e, text: maskSecrets(e.text), seq: lineOffset * 100 + i, at }))
}

// Claude Code writes this as a user line when Esc or a rejected tool stops the turn.
const INTERRUPTED = /^\[Request interrupted by user(?: for tool use)?\]$/
/** Whether a log line is the client saying the user interrupted the turn. */
export function turnInterrupted(kind, o) {
  if (kind !== 'claude-code' || !o || typeof o !== 'object' || o.isSidechain || o.isMeta || o.type !== 'user') return false
  return INTERRUPTED.test(textParts(obj(o.message).content).join('\n').trim())
}

/** Whether a log line starts a new turn of the person's. */
export function turnStarted(kind, o) {
  if (!o || typeof o !== 'object') return false
  if (kind === 'claude-code') {
    if (o.isSidechain) return false
    if (o.type === 'attachment') {
      const attachment = obj(o.attachment)
      if (attachment.type !== 'queued_command' || typeof attachment.prompt !== 'string') return false
      const text = visibleUserText(attachment.prompt.trim())
      return !!text && !skipUserText(text)
    }
    if (o.isMeta || o.type !== 'user') return false
    const text = visibleUserText(textParts(obj(o.message).content).join('\n').trim())
    return !!text && !skipUserText(text)
  }
  if (kind === 'codex') {
    const p = obj(o.payload)
    if (o.type === 'response_item') return p.type === 'message' && p.role === 'user' && textParts(p.content).length > 0
    if (o.type === 'event_msg') return p.type === 'user_message'
  }
  return false
}
/** Whether a log line ends a turn. */
export function turnCompleted(kind, o) {
  if (!o || typeof o !== 'object') return false
  if (kind === 'claude-code') return !o.isSidechain && o.type === 'assistant' && obj(o.message).stop_reason === 'end_turn'
  if (kind === 'codex') return o.type === 'event_msg' && ['task_complete', 'turn_complete', 'turn_completed', 'task_failed', 'turn_failed', 'turn_aborted'].includes(obj(o.payload).type)
  return false
}

/** The bytes of a file from an offset on. */
function readFrom(path, offset) {
  const fd = openSync(path, 'r')
  try {
    const size = statSync(path).size
    const buf = Buffer.alloc(Math.max(0, size - offset))
    return buf.subarray(0, buf.length ? readSync(fd, buf, 0, buf.length, offset) : 0)
  } finally { closeSync(fd) }
}
/** Complete lines of a file from an offset: each line's start, and the offset after the last complete one. */
function linesFrom(path, offset) {
  const data = readFrom(path, offset), out = []
  let at = 0
  for (let nl; (nl = data.indexOf(10, at)) >= 0; at = nl + 1) out.push({ start: offset + at, text: data.subarray(at, nl).toString('utf8') })
  return { lines: out, offset: offset + at }
}

// ---- the session's live terminal (tmux) ------------------------------------------------------------------------------
const procStat = pid => {
  try {
    const text = readFileSync(`/proc/${pid}/stat`, 'utf8')
    const at = text.lastIndexOf(')')
    if (at < 0) return null
    return text.slice(at + 2).trim().split(/\s+/)
  } catch { return null }
}

/** This computer's processes as the pane finder and live-session detector read them: /proc where there is one, else
 * `ps` (macOS). */
function processes() {
  if (existsSync('/proc/self/cmdline')) {
    return {
      pids: () => { try { return readdirSync('/proc').filter(x => /^\d+$/.test(x)).map(Number) } catch { return [] } },
      children: pid => { try { return readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8').split(/\s+/).filter(x => /^\d+$/.test(x)).map(Number) } catch { return [] } },
      parent: pid => Number(procStat(pid)?.[1]) || 0,
      start: pid => procStat(pid)?.[19] || '',
      state: pid => procStat(pid)?.[0] || '',
      argv: pid => { try { return readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').filter(Boolean) } catch { return [] } },
      env: pid => {
        try {
          for (const part of readFileSync(`/proc/${pid}/environ`, 'utf8').split('\0')) {
            const at = part.indexOf('=')
            if (at > 0 && ['CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID'].includes(part.slice(0, at))) return part.slice(at + 1)
          }
        } catch {}
        return ''
      },
      fds: pid => { try { return readdirSync(`/proc/${pid}/fd`).map(fd => { try { return readlinkSync(`/proc/${pid}/fd/${fd}`) } catch { return '' } }) } catch { return [] } },
      cwd: pid => { try { return realpathSync(`/proc/${pid}/cwd`) } catch { return null } },
    }
  }
  const kids = new Map(), args = new Map(), parents = new Map()
  const ps = spawnSync(existsSync('/bin/ps') ? '/bin/ps' : 'ps', ['-A', '-o', 'pid=', '-o', 'ppid=', '-o', 'args='], { encoding: 'utf8', timeout: 3000, maxBuffer: 16_000_000 })
  for (const line of (ps.stdout || '').split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s?(.*)$/.exec(line)
    if (!m) continue
    const pid = Number(m[1]), parent = Number(m[2])
    args.set(pid, m[3])
    parents.set(pid, parent)
    if (!kids.has(parent)) kids.set(parent, [])
    kids.get(parent).push(pid)
  }
  const lsof = ['/usr/sbin/lsof', '/usr/bin/lsof'].find(p => existsSync(p))
  return {
    pids: () => [...args.keys()],
    children: pid => kids.get(pid) || [],
    parent: pid => parents.get(pid) || 0,
    start: () => '',
    state: () => '',
    argv: pid => (args.get(pid) || '').split(/\s+/).filter(Boolean),
    env: () => '',
    fds: () => [],
    cwd: pid => {
      if (!lsof) return null
      const r = spawnSync(lsof, ['-a', '-p', String(pid), '-d', 'cwd', '-Fn'], { encoding: 'utf8', timeout: 3000 })
      const at = /^n(.+)$/m.exec(r.stdout || '')?.[1]
      try { return at ? realpathSync(at) : null } catch { return null }
    },
  }
}

/** The tmux pane an interactive Claude Code or Codex session with this id runs in: { target, pid }, or null. A pane
 * whose client resumed or attached the session, holds its log open or names it in its environment is it; else the one
 * pane whose client works in the session's own folder. */
export function tmuxPane(session, kind = null) {
  const tmux = session && which('tmux')
  if (!tmux) return null
  const listed = spawnSync(tmux, ['list-panes', '-a', '-F', '#{pane_id}\t#{pane_pid}\t#{pane_current_command}'], { encoding: 'utf8', timeout: 3000 })
  if (listed.status !== 0) return null
  const proc = processes()
  const needle = `/${session}/tasks`, short = session.split('-')[0]
  const wanted = KINDS.includes(kind) ? kind : null
  const logCwds = {}
  for (const k of wanted ? [wanted] : KINDS) { const found = sessionLogCwd(k, session); if (found) logCwds[k] = found }
  const byCwd = []
  for (const line of listed.stdout.split('\n')) {
    const [target, root, current = ''] = line.split('\t')
    if (!target || !/^\d+$/.test(root || '')) continue
    // a shell in front (the client suspended or quit) would run what is typed as commands
    if (SHELLS.has(current.toLowerCase())) continue
    const pids = [], stack = [Number(root)], depth = new Map([[Number(root), 0]])
    while (stack.length && pids.length < 20) {
      const pid = stack.pop()
      if (pids.includes(pid)) continue
      pids.push(pid)
      if (depth.get(pid) >= 2) continue
      for (const kid of proc.children(pid)) if (!depth.has(kid)) { depth.set(kid, depth.get(pid) + 1); stack.push(kid) }
    }
    const argvs = new Map(pids.map(pid => [pid, proc.argv(pid)]))
    const text = (current + ' ' + [...argvs.values()].map(a => a.join(' ')).join(' ')).toLowerCase()
    const client = wanted === 'claude-code' ? (text.includes('claude') ? 'claude-code' : text.includes('codex') ? 'codex' : null)
      : (text.includes('codex') ? 'codex' : text.includes('claude') ? 'claude-code' : null)
    if (wanted && client && client !== wanted) continue
    for (const pid of pids) {
      const argv = argvs.get(pid)
      if (proc.env(pid) === session) return { target, pid }
      // a Claude Code background session attached in tmux: `claude attach <id|short id>`
      const at = argv.indexOf('attach')
      if (at >= 0) {
        const name = argv[at + 1] || ''
        if (name && (name === session || session.startsWith(name) || name === short)) return { target, pid }
      }
      // `codex resume <id>`, `claude --resume <id>`
      if (argv.some(a => a === 'resume' || a === '--resume') && argv.some(a => a === session || a.includes(session))) return { target, pid }
      for (const link of proc.fds(pid)) {
        if (link.endsWith(needle) || (link.includes(session) && (link.includes('/sessions/') || link.includes('/projects/') || link.includes('rollout')))) return { target, pid }
      }
    }
    // the folder alone says which session only where nothing better can: not on macOS, whose processes show no
    // open files or environment here, and where another session in the same folder would take the prompt
    if (client && logCwds[client] && process.platform !== 'darwin') {
      for (const pid of pids) if (proc.cwd(pid) === logCwds[client]) { byCwd.push({ target, pid, client }); break }
    }
  }
  const matches = byCwd.filter(m => !wanted || m.client === wanted)
  return matches.length === 1 ? { target: matches[0].target, pid: matches[0].pid } : null
}

/** Which client a process's command line is, if it is a Claude Code or Codex process (not a Shoal hook/listener). */
function clientKindOf(argv) {
  if (!Array.isArray(argv) || !argv.length) return null
  const text = argv.join(' ')
  if (/(^|[\\/\s])(shoal|shoal\.js|shoal\.py)($|\s)/i.test(text)) return null
  const first = basename(argv[0] || '').toLowerCase()
  if (/^claude(?:\.exe)?$/.test(first) || first.includes('claude-code')) return 'claude-code'
  if (/^codex(?:\.exe)?$/.test(first) || first.startsWith('codex-')) return 'codex'
  if (/^(node|node\.exe|bun|deno)$/.test(first)) {
    if (argv.some(a => /claude-code/i.test(a) || /(?:^|[\\/])claude(?:\.exe)?$/i.test(a) || a === 'claude'))
      return 'claude-code'
    if (argv.some(a => /codex/i.test(a) || a === 'codex'))
      return 'codex'
  }
  return null
}

/** Whether this process is the local client process of the named session: its environment, its resumed/attached id, or
 * an open file of that session names it. */
function sessionProcessEvidence(proc, pid, argv, session, short) {
  if (proc.env(pid) === session) return 'env'
  const attach = argv.indexOf('attach')
  if (attach >= 0) {
    const name = argv[attach + 1] || ''
    if (name && (name === session || session.startsWith(name) || name === short)) return 'argv'
  }
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i]
    if (!['resume', '--resume', '--session-id'].includes(flag)) continue
    const name = argv[i + 1] || ''
    if (name && (name === session || name.includes(session) || name.length >= 8 && session.startsWith(name))) return 'argv'
  }
  if (argv.some(a => a === `--resume=${session}` || a === `--session-id=${session}`)) return 'argv'
  const needle = `/${session}/tasks`
  for (const link of proc.fds(pid)) {
    if (link.endsWith(needle) || (link.includes(session) && (link.includes('/sessions/') || link.includes('/projects/') || link.includes('rollout')))) return 'fd'
  }
  return null
}

/** A live Claude Code or Codex process that owns this local session, even when it is not in tmux or the Shoal desktop
 * app's terminal. `{ pid, kind, start, via }`, or null when no live process holds it (or the match is ambiguous). */
export function liveSessionProcess(kind, session) {
  if (!session || !KINDS.includes(kind)) return null
  const proc = processes()
  const short = session.split('-')[0]
  const logCwd = sessionLogCwd(kind, session)
  const byCwd = []
  for (const pid of proc.pids()) {
    if (pid === process.pid) continue
    const state = proc.state(pid)
    if (state === 'Z' || state === 'X') continue
    const argv = proc.argv(pid)
    if (clientKindOf(argv) !== kind) continue
    const start = proc.start(pid)
    const via = sessionProcessEvidence(proc, pid, argv, session, short)
    if (via) return { pid, kind, start, via }
    if (logCwd && process.platform !== 'darwin' && proc.cwd(pid) === logCwd) byCwd.push({ pid, kind, start, via: 'cwd' })
  }
  return byCwd.length === 1 ? byCwd[0] : null
}

/** Whether a previously seen process is still alive: OS pid existence plus its start time, so a reused pid is not it. */
export function processAlive(pid, start = '') {
  if (!Number.isInteger(pid) || pid <= 0) return false
  if (existsSync('/proc/self/cmdline')) {
    const stat = procStat(pid)
    if (!stat || stat[0] === 'Z' || stat[0] === 'X') return false
    if (start && stat[19] && String(stat[19]) !== String(start)) return false
    return true
  }
  try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' }
}

/** Wait until no live local client process holds the session, then it may be resumed headless from disk. */
export async function waitSessionOffline(kind, session, first, { stopped, timeout = 1_800_000, pollMs = 500, onWaiting } = {}) {
  let live = first
  const deadline = Date.now() + timeout
  while (live) {
    onWaiting?.(live)
    while (Date.now() < deadline && !stopped?.() && processAlive(live.pid, live.start)) await sleep(pollMs)
    if (stopped?.()) { onWaiting?.(null); return [false, 'The listener stopped while waiting for the local terminal.'] }
    if (processAlive(live.pid, live.start)) { onWaiting?.(null); return [false, 'Timed out waiting for the local terminal to finish.'] }
    live = liveSessionProcess(kind, session)
    if (live && Date.now() >= deadline) { onWaiting?.(null); return [false, 'Timed out waiting for the local terminal to finish.'] }
  }
  onWaiting?.(null)
  return [true, null]
}

/** The folder a mapped session works in: its tmux client's, else its log's, else the fallback. */
export function sessionCwd(session, fallback = null, kind = null) {
  const pane = tmuxPane(session, kind)
  if (pane) {
    const cwd = processes().cwd(pane.pid)
    try { if (cwd && statSync(cwd).isDirectory()) return cwd } catch {}
  }
  if (session) for (const k of KINDS.includes(kind) ? [kind] : KINDS) { const found = sessionLogCwd(k, session); if (found) return found }
  if (fallback) { try { if (statSync(fallback).isDirectory()) return realpathSync(fallback) } catch {} }
  return null
}

/** A prompt as it may be typed into a terminal: no escape sequences (a pasted ESC[201~ would end the paste and type
 * the rest as keys), no other control characters but line breaks and tabs, no DEL; the text itself as it was. */
export function cleanPrompt(text) {
  return String(text ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, '') // CSI, the bracketed paste's ends among them
    .replace(/\x1b[\]PX^_][\s\S]*?(?:\x07|\x1b\\|$)/g, '') // OSC, DCS, SOS, PM, APC
    .replace(/\x1b[ -~]?/g, '') // any other escape
    .replace(/[\x00-\x08\x0b-\x1f\x7f\x80-\x9f]/g, '')
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'mksh', 'tcsh', 'csh', 'nu', 'xonsh', 'pwsh', 'login', '-bash', '-zsh', '-sh'])
/** What may be typed: text, its line breaks and tabs; no escape or other control character, which a terminal would take
 * as keys (an end of the bracketed paste, a change of mode). */
export const typeable = text => String(text).replace(/\r\n?/g, '\n').replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, '')

/** Type a prompt into a live tmux pane as if its person pasted it and pressed Enter; never into a shell. */
export async function tmuxSend(target, text) {
  const tmux = which('tmux')
  text = cleanPrompt(text || '')
  if (!target || !text.trim() || !tmux) return false
  const buf = 'shoal-' + randomBytes(8).toString('hex')
  const run = (args, input) => spawnSync(tmux, args, { input, encoding: 'utf8', timeout: 5000 }).status === 0
  const front = () => {
    const r = spawnSync(tmux, ['display-message', '-p', '-t', target, '#{pane_pid}\t#{pane_current_command}'], { encoding: 'utf8', timeout: 3000 })
    if (r.status !== 0) return null
    const [pid, command] = r.stdout.trim().split('\t')
    return /^\d+$/.test(pid) && command && !SHELLS.has(command.toLowerCase()) ? r.stdout : null
  }
  const original = front()
  if (!original) return false
  try {
    if (!run(['load-buffer', '-b', buf, '-'], text)) return false
    if (!run(['paste-buffer', '-p', '-d', '-b', buf, '-t', target])) return false
    await sleep(150)
    return front() === original && run(['send-keys', '-t', target, 'Enter'])
  } finally { run(['delete-buffer', '-b', buf]) }
}

/** The start of what a session's log says next. */
export function sessionLogState(kind, session) {
  const path = sessionLogPath(kind, session)
  if (!path) return { path: null, offset: 0 }
  try { return { path, offset: statSync(path).size } } catch { return { path, offset: 0 } }
}

/** Wait until a live session logs the end of the turn that came after `state`: [true] or [false, why].
 * `timeout` is idle time: every new line the session writes (tool calls, thinking, output) starts it over, so a
 * long working turn is waited for, and only a silent one fails. */
export async function waitSessionTurn(kind, session, state, timeout = 1_800_000, o = {}) {
  let deadline = Date.now() + timeout
  let path = state.path || null, offset = state.offset || 0, sawUser = false, answer = '', turnId = null
  while (Date.now() < deadline && !o.stopped?.()) {
    if (!path) { const found = sessionLogPath(kind, session); if (found) { path = found; offset = 0 } }
    if (path) {
      try {
        if (statSync(path).size < offset) { offset = 0; sawUser = false; answer = ''; turnId = null }
        const read = linesFrom(path, offset)
        if (read.lines.length || read.offset > offset) deadline = Date.now() + timeout
        offset = read.offset
        for (const { text } of read.lines) {
          const line = json(text)
          // one that ended an earlier turn, before the prompt waited for was in, says nothing of it
          if (turnInterrupted(kind, line) && (sawUser || !o.expected)) return [false, 'The local session turn was interrupted.']
          const user = turnStarted(kind, line)
          if (kind === 'codex' && line?.payload?.turn_id) {
            const id = line.payload.turn_id
            const starts = user || line.type === 'turn_context' || (line.type === 'event_msg' && line.payload.type === 'task_started')
            if (sawUser && turnId && turnId !== id) {
              if (starts) return [false, 'Another prompt interrupted this session.']
              continue
            }
            if (starts) turnId = id
          }
          if (user) {
            if (o.expected) {
              const input = kind === 'claude-code' ? platformPaste(line.type === 'attachment' ? line.attachment.prompt : textParts(line.message.content).join('\n'))
                : line.type === 'event_msg' ? line.payload.message : codexUserText(line.payload.content)
              if (input?.trim() !== o.expected.trim()) {
                if (sawUser) return [false, 'Another prompt interrupted this session.']
                continue
              }
            }
            sawUser = true
            answer = ''
          } else if (sawUser && o.expected && kind === 'claude-code' && line?.type === 'assistant' && !line.isSidechain && line.isApiErrorMessage) {
            return [false, 'Claude Code reported an API error. Check the active terminal.']
          } else if (sawUser && turnCompleted(kind, line)) {
            if (kind === 'codex' && line.payload.type === 'turn_aborted') return [false, 'The Codex turn was cancelled.']
            if (!o.expected) return [true, null]
            if (kind === 'claude-code') {
              const content = line.message.content
              if (Array.isArray(content) && content.length && content.every(b => ['thinking', 'redacted_thinking'].includes(b?.type))) continue
              answer = textParts(content).join('\n')
            } else if (line.payload.type.endsWith('failed')) return [false, 'The session turn failed.']
            else answer = line.payload.last_agent_message || answer
            return answer?.trim() ? [true, null, answer.trim()] : [false, 'The session returned no final answer.']
          } else if (sawUser && o.expected && kind === 'codex' && line?.type === 'response_item'
            && line.payload?.role === 'assistant' && line.payload.phase === 'final_answer') answer = textParts(line.payload.content).join('\n')
        }
      } catch { path = null }
    }
    await sleep(o.pollMs ?? 250)
  }
  return [false, 'Timed out waiting for the local session to finish.']
}

/** The environment a client runs in: nothing of the listener's own session or Shoal's (but the Shoal folder and site
 * its own `shoal` commands use); git asks nothing in a project; a restricted Claude Code gets the configured provider
 * alone, never the whole settings file. */
export function clientEnv(kind, { git = false, provider = false } = {}) {
  let excluded = ['SHOAL_', 'CODEX_THREAD', 'CLAUDECODE', 'CLAUDE_CODE_SESSION']
  if (git) excluded = [...excluded, 'GIT_']
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => ['SHOAL_HOME', 'SHOAL_SITE'].includes(k) || !excluded.some(x => k.startsWith(x))))
  if (git) Object.assign(env, { GIT_ASKPASS: '', GIT_TERMINAL_PROMPT: '0' })
  if (kind === 'claude-code' && provider) {
    const set = readJson(join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'settings.json'))?.env || {}
    for (const key of ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_BASE_URL']) if (set[key] && !env[key]) env[key] = set[key]
  }
  return env
}

// ---- the Shoal Workbench's own terminals -----------------------------------------------------------------------------
// The desktop app says which client sessions run in its terminals, while its person lets it take the team's prompts
// (`run/app/terminals.json`, written every few seconds while the app runs). A prompt for one of them is handed to the
// app (`run/app/prompts/<id>.json`), which types it into that terminal and answers beside it (`<id>.ack.json`).

export const APP_DIR = () => join(RUN, 'app')
const APP_FRESH_MS = 15_000
const living = pid => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }

/** The app's terminal a session runs in: { terminal, app }, or null when it is not in one, or the app is not taking. */
export function appTerminal(session) {
  const said = readJson(join(APP_DIR(), 'terminals.json'))
  if (!session || !said || !Array.isArray(said.sessions) || !Number.isInteger(said.pid)) return null
  if (Date.now() - Number(said.updated_at || 0) > APP_FRESH_MS || !living(said.pid)) return null
  return said.sessions.find(x => x && x.session === session) ?? null
}

/** Hands one prompt to the app and waits for it to say it typed it: true, or false (then it is taken back). */
export async function appSend(session, text, { timeout = 20_000, pollMs = 250 } = {}) {
  const dir = join(APP_DIR(), 'prompts')
  const id = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`
  const prompt = join(dir, id + '.json'), ack = join(dir, id + '.ack.json')
  text = cleanPrompt(text)
  if (!text.trim()) return false
  try { keep(prompt, { id, session, text, at: Date.now() }) } catch { return false }
  const until = Date.now() + timeout
  try {
    while (Date.now() < until) {
      const said = readJson(ack)
      if (said) return said.state === 'typed'
      await new Promise(r => setTimeout(r, pollMs))
    }
    return false
  } finally {
    rmSync(prompt, { force: true })
    rmSync(ack, { force: true })
  }
}

export const killGroup = child => { try { WINDOWS ? child.kill('SIGKILL') : process.kill(-child.pid, 'SIGKILL') } catch { try { child.kill('SIGKILL') } catch {} } }

/** One prompt in a mapped session, waited for until its turn ends: pasted into its tmux pane or the desktop app's
 * terminal, else resumed headless in its own folder once no live local client holds the session (`beside`: at once, for
 * one known to be idle). `fresh`: a session of its own, in `workspace`. `restricted` (read-only) is always headless,
 * since a live session has its own tools. `onStarted` once it reached the session. [true], [true, null, answer] with
 * `readAnswer`, or [false, why]. */
export async function sessionPrompt(kind, cmd, workspace, localSession, text, { onStarted, onWaiting, readAnswer, restricted, fresh, beside, provider, timeout = 1_800_000, waitLiveMs, children = new Set(), stopped, pollMs } = {}) {
  text = cleanPrompt(text)
  if ((!localSession && !fresh) || !text.trim()) return [false, 'The local session is missing.']
  const app = !fresh && appTerminal(localSession)
  const pane = !fresh && tmuxPane(localSession, kind)
  // a session running in the desktop app's terminal is typed into there, as its person would
  // and only there: the app may still type it late, so it is not tried another way too
  if (!restricted && app) {
    const state = sessionLogState(kind, localSession)
    if (!await appSend(localSession, text)) return [false, 'The desktop app did not type the prompt into its terminal.']
    await onStarted?.()
    return waitSessionTurn(kind, localSession, state, timeout, { stopped, pollMs, expected: readAnswer && text })
  }
  if (!restricted && pane) {
    const state = sessionLogState(kind, localSession)
    if (!await tmuxSend(pane.target, text)) return [false, 'Could not send the prompt to the local tmux pane.']
    await onStarted?.()
    return waitSessionTurn(kind, localSession, state, timeout, { stopped, pollMs, expected: readAnswer && text })
  }
  // A live local client process outside a controllable terminal (a plain terminal, a VS Code integrated terminal, …)
  // must finish before the same session is resumed headless: two processes must not write one session log at once.
  // Restricted runs keep their explicit headless route when the session is in a controllable terminal (the terminal
  // runs the person's own permissions), but still wait for an uncontrollable live process to go away.
  if (!fresh && !beside && !(restricted && (app || pane))) {
    const live = liveSessionProcess(kind, localSession)
    if (live) {
      const [gone, why] = await waitSessionOffline(kind, localSession, live, { stopped, timeout: waitLiveMs ?? timeout, pollMs, onWaiting })
      if (!gone) return [false, why]
    }
  }
  const run = sessionCommand(kind, cmd, fresh ? null : localSession)
  const cwd = fresh ? workspace : sessionCwd(localSession, workspace, kind)
  if (!cwd) return [false, 'The local session working directory was not found.']
  let child
  try {
    child = spawn(run[0], run.slice(1), { cwd, env: clientEnv(kind, { git: workspace != null, provider: provider || workspace == null }), stdio: ['pipe', readAnswer ? 'pipe' : 'ignore', 'ignore'], detached: !WINDOWS })
  } catch { return [false, 'Could not resume the local session.'] }
  children.add(child)
  try {
    const output = []
    child.stdout?.on('data', chunk => output.push(chunk))
    const exited = new Promise(r => { child.on('close', (code, signal) => r(signal ? -1 : code)); child.on('error', () => r('error')) })
    child.stdin.on('error', () => {})
    child.stdin.end(text)
    await onStarted?.()
    let timer
    const code = await Promise.race([exited, new Promise(r => { timer = setTimeout(() => r('timeout'), timeout) })])
    clearTimeout(timer)
    if (code === 'error') return [false, 'Could not resume the local session.']
    if (code === 'timeout') return [false, 'Timed out waiting for the local session to finish.']
    if (code) return [false, 'The local client exited before finishing the prompt.']
    if (readAnswer) {
      try { return [true, null, readAnswer(Buffer.concat(output).toString())] }
      catch { return [false, 'The session returned no successful final answer.'] }
    }
    return [true, null]
  } finally {
    children.delete(child)
    if (child.exitCode === null && child.signalCode === null) killGroup(child)
  }
}

/** Whether a prompt runs read-only: the listener does, its person switched its tools off, or it is a private message.
 * An explicit `readonly: false` (the owner's own actual-session message) keeps full permissions even without a workspace. */
export const readOnlyItem = (item, workspace) =>
  item.source === 'direct_message' || item.readonly === true || (item.readonly !== false && workspace == null)

/** The listener's one queue of prompts for its mapped sessions: first in, first out, one turn at a time, each waited
 * for until it ends. Kept in a file, so that what was accepted survives a restart. */
export class PromptQueue {
  constructor({ kind, cmd, readonly, workspace, post, prepare, readAnswer, path = null, timeout = 1_800_000, onChange = () => {}, onError = () => {} }) {
    Object.assign(this, { kind, cmd, readonly, workspace, post, prepare, readAnswer, path, timeout, onChange, onError })
    this.pending = []
    this.current = null
    this.children = new Set()
    this.wake = null
    const saved = path ? readJson(path) : null
    if (Array.isArray(saved?.prompts)) this.pending = saved.prompts.filter(p => p && typeof p === 'object' && p.id && p.lease && typeof p.text === 'string')
  }
  save() {
    if (this.path) try { keep(this.path, { prompts: this.pending }) } catch {}
    this.onChange()
  }
  add(item) {
    this.pending.push(item)
    this.save()
    this.wake?.()
  }
  /** Run what comes until `stopped()`. */
  async run(stopped) {
    while (!stopped()) {
      const item = this.pending.shift()
      if (!item) {
        await new Promise(r => { this.wake = r; setTimeout(r, 500) })
        this.wake = null
        continue
      }
      this.current = { ...item, since: Date.now() }
      this.save()
      let started = false
      const onStarted = async () => {
        if (started) return
        started = true
        await this.post('session-prompt', { id: item.id, lease: item.lease, ok: true, started: true }).catch(() => {})
      }
      const onWaiting = info => {
        if (!this.current) return
        this.current.waiting = info ? { pid: info.pid, since: Date.now() } : null
        this.save()
      }
      let ok, reason, answer
      try {
        // a read-only turn has no tools and never reaches a live session, whose own settings would give it some
        const restricted = !!this.readonly && readOnlyItem(item, this.workspace)
        const request = restricted ? this.prepare?.(item) : null
        const options = { onStarted, onWaiting, restricted, timeout: this.timeout, children: this.children, stopped, readAnswer: request && this.readAnswer }
        ;[ok, reason, answer] = await sessionPrompt(this.kind, restricted ? this.readonly : this.cmd, restricted ? null : this.workspace,
          item.local_session, request?.text ?? item.text, options)
        if (ok && request && !stopped()) {
          const text = maskSecrets(answer).replaceAll(request.turn, '***').slice(0, 8000)
          await this.post('agent-replies', { turn: request.turn, text })
        }
      } catch (e) { [ok, reason] = [false, e?.name === 'SiteError' ? 'Could not deliver the session reply.' : 'Could not handle the session request.'] }
      if (!ok) {
        if (!stopped()) this.onError(reason || 'failed')
        await this.post('session-prompt', { id: item.id, lease: item.lease, ok: false, error: reason || 'failed' }).catch(() => {})
      }
      this.current = null
      this.save()
    }
  }
  stop() { for (const child of this.children) killGroup(child) }
  /** The listener stops: the prompt under way is told failed, so the site does not wait out its lease. */
  async abandon() {
    const item = this.current
    if (!item) return
    this.current = null
    this.save()
    await this.post('session-prompt', { id: item.id, lease: item.lease, ok: false, error: 'The listener stopped.' }).catch(() => {})
  }
}

// ---- following mapped sessions ---------------------------------------------------------------------------------------
/** How many of a log's recent conversation events and recent trace events a first read sends, each. */
export const HISTORY_EVENTS = 80

/** The most recent HISTORY_EVENTS conversation messages and HISTORY_EVENTS trace events of a first read, in order.
 * Keeping the two apart stops a busy turn's tool calls and thinking from pushing the person's messages out. */
export function historyEvents(events) {
  const ordered = [...events].sort((a, b) => a.seq - b.seq)
  const conversation = ordered.filter(e => e.kind === 'user' || e.kind === 'assistant').slice(-HISTORY_EVENTS)
  const trace = ordered.filter(e => e.kind !== 'user' && e.kind !== 'assistant').slice(-HISTORY_EVENTS)
  return [...conversation, ...trace].sort((a, b) => a.seq - b.seq)
}

/** Follow the mapped sessions while `running()`: what their logs say next goes to the room's live view, their folders'
 * file lists to its private tree (full trust only), and the files their owner asks for, one at a time. */
export async function traceLoop({ kind, post, list, sessionMap, workspace, full, running, onMapped = () => {}, everyMs = 2000 }) {
  const states = new Map(), sent = new Map()
  let lastWorkspace = 0
  while (running()) {
    let activity = false
    try {
      const listing = await list()
      if (!running()) return
      const mapped = new Map((listing.sessions || []).filter(r => r.mapped).map(r => [Number(r.id), r]))
      onMapped(mapped.size)
      const byId = sessionMap()
      const fallback = {}
      if ([...mapped.keys()].some(id => !byId[String(id)])) for (const r of localSessions(kind)) fallback[sha256(r.key)] = r.key
      const keyOf = (id, row) => byId[String(id)] || fallback[row.hash]
      if (full) {
        for (const request of (listing.requests || []).slice(0, 3)) {
          if (!running()) return
          if (!request || typeof request !== 'object' || !request.id || !request.group) continue
          const row = [...mapped.values()].find(r => r.group === request.group)
          const key = row && keyOf(row.id, row)
          const cwd = key && sessionCwd(key, workspace, kind)
          if (!cwd) continue
          // only from a real project folder (the checkout it is in, else the folder as it is): never home, a folder above
          // it or a system one, which a session may run in
          const root = gitWorkspace(cwd) || cwd
          const result = safeWorkspace(root) ? readPrivateFile(root, request.path) : { omitted: true }
          await post('private-file', { id: request.id, group: request.group, path: request.path, ...result }).catch(() => {})
        }
      }
      for (const [id, row] of mapped) {
        const key = keyOf(id, row)
        const path = key && sessionLogPath(kind, key)
        if (!path) continue
        const at = `${id}:${key}`
        let state = states.get(at), size
        try { size = statSync(path).size } catch { continue }
        if (!state || state.path !== path || state.offset > size) {
          // a first read, or a log replaced: the recent history, not only what comes next
          let offset = Math.max(0, size - 30_000_000)
          if (offset) { const nl = readFrom(path, offset).indexOf(10); offset = nl < 0 ? size : offset + nl + 1 }
          state = { path, offset, history: true }
          states.set(at, state)
        }
        const start = state.offset, now = Date.now()
        let events = []
        const read = linesFrom(path, start)
        for (const line of read.lines) {
          const o = json(line.text)
          if (o !== null) events.push(...parseSessionLine(kind, o, line.start, now))
        }
        state.offset = read.offset
        // a first read sends recent conversation and trace, never the whole log
        if (state.history && events.length) events = historyEvents(events)
        if (!events.length) { state.history = false; continue }
        activity = true
        try {
          for (let i = 0; i < events.length; i += 40) await post('session-events', { session: id, events: events.slice(i, i + 40) })
          state.history = false
        } catch { state.offset = start }
      }
      const now = Date.now()
      if (full && mapped.size && (!sent.size || (now - lastWorkspace >= 5000 && (activity || now - lastWorkspace >= 30_000)))) {
        lastWorkspace = now
        for (const [id, row] of mapped) {
          if (!running()) return
          const key = row.group && keyOf(id, row)
          const cwd = key && sessionCwd(key, workspace, kind)
          if (!cwd) continue
          const root = gitWorkspace(cwd)
          if (!root) continue // a folder outside Git: its tree needs Git, and Shoal never makes one of its own
          let snapshot
          try { snapshot = workspaceSnapshot(root, { group: row.group, project: projectName(root) }) } catch { continue }
          if (!snapshot) continue
          const sig = sha256(JSON.stringify(snapshot))
          if (sent.get(id) === sig) continue
          try { await post('workspace', snapshot); sent.set(id, sig) } catch {}
        }
      }
    } catch {}
    for (let waited = 0; waited < everyMs && running(); waited += 250) await sleep(Math.min(250, everyMs - waited))
  }
}

/** A folder's name as the site takes a project's: letters, digits, dots, dashes and underscores. */
export const projectName = folder => basename(folder).replace(/[^\w.-]+/g, '-').replace(/^[.]+/, '').replace(/\.git$/i, '').slice(0, 100) || 'workspace'
