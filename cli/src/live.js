// What a session is doing right now, read off the end of its own log as the client writes it: the kind of thing its
// agent does (editing shell.js, running tests), since when its turn runs, and how much happened in each of the last
// minutes. Never a command's text, a path or anything said: of a file only its name. The first screen (home.js) draws
// it, and while its person looks at that screen the other computers are told it too (devices.js).
import { closeSync, openSync, readSync, statSync } from 'node:fs'
import { t } from './lang.js'
import { maskSecrets } from './secrets.js'
import { textParts, turnCompleted } from './sessions.js'
import { plain } from './term.js'

export const ACTS = ['think', 'write', 'edit', 'read', 'search', 'test', 'git', 'build', 'run', 'web', 'agents', 'ask', 'tool']
export const MINUTES = 14
const FIRST = 3 * 1024 * 1024, EMPTY = Buffer.alloc(0)
const PULSE = new RegExp(`^[0-7]{${MINUTES}}$`)
const json = s => { try { return JSON.parse(s) } catch { return null } }

const nameOf = path => plain(maskSecrets(String(path || '').split(/[\\/]/).at(-1))).trim().slice(0, 40)
/** A command by what it is for: what it says itself is never told. */
function ofCommand(text) {
  let s = String(text || '').trim()
  s = s.replace(/^(?:(?:ba|z)?sh -l?c\s+["']?)/, '').replace(/^(?:cd\s+\S+\s*(?:&&|;)\s*)+/, '').trimStart()
  if (/\b(?:npm (?:run )?test|pnpm test|yarn test|pytest|vitest|jest|cargo test|go test|node --test|typecheck|tsc|eslint|ruff|mypy)\b/.test(s)) return 'test'
  if (/\bgit (?:commit|push|merge|rebase|pull|fetch|checkout|worktree|cherry-pick)\b|\bgh pr\b/.test(s)) return 'git'
  if (/\b(?:npm (?:ci|install|run build)|pnpm (?:i|install|build)|pip install|cargo build|make|docker build|xcodebuild)\b/.test(s)) return 'build'
  if (/^(?:rg|grep|find|ls|fd|git (?:grep|log|diff|status|show))\b/.test(s)) return 'search'
  if (/^(?:cat|sed -n|head|tail|less|nl)\b/.test(s)) return 'read'
  return 'run'
}
/** A tool's call as {act, file?}. */
export function actOf(tool, input) {
  const args = typeof input === 'string' ? json(input) ?? input : input || {}, name = String(tool || '')
  const text = typeof args === 'string' ? args : ''
  const patched = /\*\*\* (?:Update|Add|Delete) File: ([^\n"\\]+)/.exec(text || String(args.input || args.patch || ''))?.[1]
  const file = nameOf(patched || args.file_path || args.notebook_path || (/^(?:Read|Edit|Write|view_image)$/.test(name) ? args.path : ''))
  const with_ = act => (file ? { act, file } : { act })
  if (patched || /^(?:Edit|MultiEdit|Write|NotebookEdit|apply_patch)$/.test(name)) return with_('edit')
  if (/^(?:Read|NotebookRead|view_image)$/.test(name)) return with_('read')
  if (/^(?:Grep|Glob|LS|ToolSearch)$/.test(name)) return { act: 'search' }
  if (/^Web|browser|chrome|web_search/i.test(name)) return { act: 'web' }
  if (/^(?:Task|Agent|Workflow|spawn_agent)$/.test(name)) return { act: 'agents' }
  if (/^(?:AskUserQuestion|ExitPlanMode|request_user_input)$/.test(name)) return { act: 'ask' }
  if (/^(?:Bash|exec|exec_command|shell|local_shell|shell_command|container\.exec)$/.test(name)) {
    const said = typeof args === 'string' ? /["']?(?:cmd|command)["']?\s*:\s*["'`]([\s\S]*)/.exec(args)?.[1] ?? args : args.command ?? args.cmd
    return { act: ofCommand(Array.isArray(said) ? said.at(-1) : said) }
  }
  return { act: 'tool' }
}

/** Notes one thing done: how many there were, and the last of them with when (race-view.js reads them out). */
const did = (s, at, doing) => { s.steps++; s.trail = [...s.trail, { at, doing }].slice(-40) }
/** What a log's session did so far, as far as activity() has read it. */
export const doneSoFar = log => { const s = known.get(log); return s ? { steps: s.steps, trail: s.trail } : { steps: 0, trail: [] } }

const known = new Map() // each log by its path: how far it was read, and what that said
function take(s, kind, line) {
  if (line.length > 2_000_000 || !/"type":\s*"(?:assistant|user|event_msg|response_item)"/.test(line)) return
  const o = json(line), at = Date.parse(o?.timestamp)
  if (!at) return
  if (kind === 'codex') {
    const p = o.payload || {}
    if (p.type === 'token_count') return
    s.stamps.push(at)
    if (turnCompleted(kind, o)) { s.doing = null; s.since = null }
    else if (['task_started', 'turn_started', 'user_message'].includes(p.type)) { s.since = at; s.doing = { act: 'think' } }
    else if (['custom_tool_call', 'function_call', 'local_shell_call'].includes(p.type)) did(s, at, s.doing = actOf(p.name || 'shell', p.input ?? p.arguments ?? p.action))
    else if (p.type === 'web_search_call') did(s, at, s.doing = { act: 'web' })
    else if (/_output$|^reasoning$/.test(p.type)) s.doing = { act: 'think' }
    else if (p.type === 'agent_message') s.doing = { act: 'write' }
    return
  }
  if (o.isSidechain) return
  const parts = Array.isArray(o.message?.content) ? o.message.content : []
  s.stamps.push(at)
  if (turnCompleted(kind, o)) { s.doing = null; s.since = null; return }
  if (o.type === 'user') {
    if (!parts.some(p => p?.type === 'tool_result') && !o.isMeta && textParts(o.message?.content).join('').trim()) s.since = at
    s.doing = { act: 'think' }
    return
  }
  for (const p of parts) if (p?.type === 'tool_use') did(s, at, actOf(p.name, p.input))
  const call = parts.findLast(p => p?.type === 'tool_use')
  if (call) s.doing = actOf(call.name, call.input)
  else if (parts.at(-1)?.type === 'text') s.doing = { act: 'write' }
  else if (parts.at(-1)?.type === 'thinking') s.doing = { act: 'think' }
}

/** @returns {{doing?: {act: string, file?: string}, since?: number, pulse?: string}} what the log says of now. Each call
 * reads only what was written since the last one. */
export function activity(kind, log, now = Date.now()) {
  let fd
  try {
    const { size, ino } = statSync(log)
    let s = known.get(log)
    if (!s || s.ino !== ino || size < s.end) known.set(log, s = { ino, end: 0, rest: EMPTY, stamps: [], steps: 0, trail: [], doing: null, since: null })
    if (size > s.end) {
      const skipped = size - s.end > FIRST
      if (skipped) { s.end = size - FIRST; s.rest = EMPTY }
      const block = Buffer.alloc(size - s.end)
      fd = openSync(log, 'r')
      const n = readSync(fd, block, 0, block.length, s.end)
      s.end += n
      let bytes = Buffer.concat([s.rest, block.subarray(0, n)])
      if (skipped) bytes = bytes.subarray(bytes.indexOf(10) + 1)
      const last = bytes.lastIndexOf(10)
      s.rest = Buffer.from(bytes.subarray(last + 1))
      if (last >= 0) for (const line of bytes.subarray(0, last).toString('utf8').split('\n')) take(s, kind, line)
    }
    const from = now - MINUTES * 60_000, counts = Array(MINUTES).fill(0)
    s.stamps = s.stamps.filter(at => at > from)
    for (const at of s.stamps) counts[Math.min(MINUTES - 1, Math.floor((at - from) / 60_000))]++
    return { ...(s.doing ? { doing: s.doing } : {}), ...(s.since ? { since: s.since } : {}), pulse: counts.map(n => Math.min(7, Math.ceil(Math.log2(n + 1) * 1.4))).join('') }
  } catch { return {} } finally { if (fd !== undefined) closeSync(fd) }
}

/** The part of a session's row this is, with nothing in it that is not known here: what a computer sends, and takes. */
export function livePart({ doing, since, pulse } = {}) {
  const file = nameOf(doing?.file)
  return { ...(ACTS.includes(doing?.act) ? { doing: { act: doing.act, ...(file ? { file } : {}) } } : {}),
    ...(Number.isSafeInteger(since) && since > 0 ? { since } : {}), ...(PULSE.test(pulse) ? { pulse } : {}) }
}

/** In words: "editing shell.js". */
export function doingText(doing) {
  const file = doing?.file
  switch (doing?.act) {
    case 'think': return t('thinking')
    case 'write': return t('writing its answer')
    case 'edit': return file ? t('editing {file}', { file }) : t('editing files')
    case 'read': return file ? t('reading {file}', { file }) : t('reading files')
    case 'search': return t('looking through the code')
    case 'test': return t('running tests')
    case 'git': return t('working with git')
    case 'build': return t('building')
    case 'run': return t('running a command')
    case 'web': return t('on the web')
    case 'agents': return t('waiting for its agents')
    case 'ask': return t('asking you something')
    case 'tool': return t('using a tool')
  }
  return ''
}
