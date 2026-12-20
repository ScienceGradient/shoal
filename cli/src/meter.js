// What a session used, read where its client keeps it and told to the site (POST /api/report with `cost`): the tokens by
// model, where the numbers come from, the money where the client counted it, and when it last used a model. Only the
// numbers leave this computer: never a prompt, a reply or a path. The same reading as the site's kit (shoal.py `meter`),
// so a computer that moves from the kit to this CLI goes on being counted the same way.
//
// When: a hook starts `shoal meter <client> <session> <log>` in the background as a turn ends (and `… end` as the session
// ends); a command run in a session starts `… quiet`, which counts once the session's log has been still a while (Codex
// runs no hook until its person trusts them); and, at most every ten minutes, `shoal meter sweep` reads again whatever
// moved since, or was never read, or the site did not take.
import { spawn } from 'node:child_process'
import { openSync, readSync, closeSync, readdirSync, statSync } from 'node:fs'
import { StringDecoder } from 'node:string_decoder'
import { basename, dirname, join } from 'node:path'
import { ENTRY, HOME, KIT, RUN, age, exists, gone, keepRun, mark, markName, me, read, readJson, runDirs, runFile, save, sid, stored, token, write } from './home.js'
import { call } from './site.js'

export const TOKENS = ['input', 'output', 'cache_read', 'cache_write']
const isObj = x => x !== null && typeof x === 'object' && !Array.isArray(x)
const json = line => { try { return JSON.parse(line) } catch { return null } }
const sleep = ms => new Promise(r => setTimeout(r, ms))
const now = () => Date.now() / 1000
const mtime = p => { try { return p ? statSync(p).mtimeMs / 1000 : 0 } catch { return 0 } }
const isFile = p => { try { return statSync(p).isFile() } catch { return false } }
const list = d => { try { return readdirSync(d) } catch { return [] } }

/** A time as epoch seconds, or null. */
const at = s => { const t = s ? Date.parse(String(s)) : NaN; return Number.isNaN(t) ? null : t / 1000 }

/** A model's id as the site takes one: ASCII letters, digits and . : / [ ] - _ and spaces, 80 at most; null when nothing is left. */
export const modelId = m => String(m || '').replace(/[^A-Za-z0-9_.:/[\] -]/g, '').slice(0, 80) || null

/** A file's lines, read a megabyte at a time (a session's log can be hundreds of megabytes); null where it can't be opened. */
function lines(path) {
  let fd
  try { fd = openSync(path, 'r') } catch { return null }
  return (function* () {
    const buf = Buffer.alloc(1 << 20), dec = new StringDecoder('utf8')
    let rest = ''
    try {
      for (let n; (n = readSync(fd, buf, 0, buf.length, null)) > 0;) {
        const parts = (rest + dec.write(buf.subarray(0, n))).split('\n')
        rest = parts.pop()
        yield* parts
      }
      rest += dec.end()
      if (rest) yield rest
    } finally { closeSync(fd) }
  })()
}

function tally(by, model, n = {}, usd) {
  const d = (by[modelId(model) || 'unknown'] ??= Object.fromEntries([...TOKENS, 'reasoning', 'calls'].map(k => [k, 0])))
  for (const [k, v] of Object.entries(n)) d[k] += Number.isInteger(v) && v > 0 ? v : 0
  if (typeof usd === 'number') d.usd = (d.usd || 0) + usd
}
const span = times => (times.length ? { seconds: Math.round(Math.max(...times) - Math.min(...times)), last: Math.max(...times) } : { seconds: null, last: null })

const replyKey = (o, m) => (m.id ? `${m.id}\u0000${o.requestId}` : `u\u0000${o.uuid}`)

/** A Claude Code session: the count Claude Code keeps itself, `cost-state`, which it writes into the session's file as a
 * process exits (by model, its subagents and background calls in it) and takes up again when the session is resumed, so
 * the latest holds the whole session so far; and the replies it has not counted yet: those after that line, and its
 * subagents' (their files beside it). A reply is a line a content block, each with the reply's usage, and a fork's file
 * copies them: it counts once, by its id. A session continued from another (compacted, forked) takes that one's count up
 * where it was handed over: that part is not this session's own. Each model's each number is the larger of the client's
 * count and the replies it should hold, and what came after is added. (The kit's used_claude, 12-09.) */
export function usedClaude(path) {
  const stem = basename(path, '.jsonl'), dir = dirname(path), subDir = join(dir, stem, 'subagents')
  const subs = list(subDir).filter(f => f.endsWith('.jsonl')).sort().map(f => join(subDir, f))
  let end = null, last = -1, since = null, model = null
  const replies = new Map(), parents = []
  for (const f of [path, ...subs]) {
    const main = f === path, it = lines(f)
    if (!it) continue
    let i = -1
    for (const line of it) {
      i++
      if (main) {
        if (line.includes('"type":"cost-state"')) {
          const o = json(line)
          if (isObj(o) && o.type === 'cost-state' && isObj(o.modelUsage)) { end = o; last = i; since = null; continue }
        } else if (line.includes('"type":"derived-from"')) { // the sessions it was continued from
          const o = json(line)
          if (isObj(o)) for (const x of Array.isArray(o.sessions) ? o.sessions : []) if (isObj(x) && x.id != null && x.id !== stem) parents.push(String(x.id))
        } else if (last >= 0 && since === null) { // the first time after it: the session taken up again
          const t = /"timestamp":"([^"]+)"/.exec(line)
          since = t ? at(t[1]) : null
        }
      }
      if (!line.includes('"type":"assistant"')) continue
      const o = json(line)
      const m = isObj(o) && o.type === 'assistant' ? o.message : null
      if (!isObj(m) || m.model === '<synthetic>') continue // the client's own line (an error, a stop): no model was called
      if (main && m.model) model = m.model
      const key = replyKey(o, m), u = isObj(m.usage) ? m.usage : {}
      const n = [u.input_tokens, u.output_tokens, u.cache_read_input_tokens, u.cache_creation_input_tokens]
      replies.set(key, [at(o.timestamp), m.model || '', n, main ? i : (replies.get(key)?.[3] ?? null)])
    }
  }
  let handed = {}
  for (const p of new Set(parents)) { // read only where this computer speaks for that session too: its count is on the site
    if (!exists(mark(p))) continue
    const [state, theirs] = handedOn(join(dir, `${sid(p)}.jsonl`), stem)
    for (const k of theirs) replies.delete(k)
    if (state && end && state.startTime === end.startTime) handed = isObj(state.modelUsage) ? state.modelUsage : {}
  }
  const FIELDS = ['inputTokens', 'outputTokens', 'cacheReadInputTokens', 'cacheCreationInputTokens', 'thinkingTokens']
  const zero = () => Object.fromEntries(TOKENS.map(k => [k, 0]))
  const mine = {}, before = {}, after = {}, usd = {}
  for (const [name, u] of Object.entries(end?.modelUsage || {})) {
    if (!isObj(u)) continue
    const h = isObj(handed[name]) ? handed[name] : {}
    mine[name] = Object.fromEntries([...TOKENS, 'reasoning'].map((k, j) => [k, Math.max(0, (Number(u[FIELDS[j]]) || 0) - (Number(h[FIELDS[j]]) || 0))]))
    if (typeof u.costUSD === 'number' && !end.hasUnknownModelCost) usd[name] = Math.max(0, u.costUSD - (Number(h.costUSD) || 0))
  }
  for (const [t, name, n, i] of replies.values()) {
    const counted = end !== null && (i != null ? i < last : since === null || (t !== null && t < since))
    const d = ((counted ? before : after)[name] ??= zero())
    TOKENS.forEach((k, j) => { d[k] += Number.isInteger(n[j]) && n[j] > 0 ? n[j] : 0 })
  }
  const by = {}
  let short = false
  for (const name of new Set([...Object.keys(mine), ...Object.keys(before), ...Object.keys(after)])) {
    const m = mine[name] || {}, b = before[name] || {}, a = after[name] || {}
    short ||= TOKENS.some(k => (b[k] || 0) > (m[k] || 0))
    tally(by, name, { ...Object.fromEntries(TOKENS.map(k => [k, Math.max(m[k] || 0, b[k] || 0) + (a[k] || 0)])), reasoning: m.reasoning || 0 })
  }
  for (const [, name] of replies.values()) tally(by, name, { calls: 1 })
  const whole = end !== null && !Object.keys(after).length && !short // the client's own count holds it all: its money too
  if (whole) for (const [name, v] of Object.entries(usd)) by[modelId(name) || 'unknown'].usd = v
  const times = [...replies.values()].map(r => r[0]).filter(t => t)
  return { models: by, model, ...span(times), source: end === null ? 'transcript' : whole ? 'cost-state' : 'mixed' }
}

/** What the session in a file handed on to one continued from it: its count where it said it went on in that one
 * (`continued-in`), and its replies' ids, which a fork copies. */
function handedOn(path, child) {
  let state = null, last = null
  const keys = new Set()
  for (const line of lines(path) || []) {
    if (!line.includes('"type":"cost-state"') && !line.includes('"type":"continued-in"') && !line.includes('"type":"assistant"')) continue
    const o = json(line)
    if (!isObj(o)) continue
    if (o.type === 'cost-state') last = o
    else if (o.type === 'continued-in' && o.continuedInSessionId === child && state === null) state = last
    else if (o.type === 'assistant' && isObj(o.message) && o.message.id) keys.add(replyKey(o, o.message))
  }
  return [state, keys]
}

/** A Codex session, from its rollout: a `token_usage_record` a response (Codex 0.153 on), by the response's id, with the
 * model its turn ran; before those, the `token_count` events, each counted only when the total moved. Codex counts cached
 * input inside input, and reasoning inside output. A long thread goes on in a new file, the earlier ones packed: each
 * record's `thread_token_usage` is the whole thread's, and what the earlier files held goes under the model this one
 * began on. (The kit's used_codex.) */
export function usedCodex(path) {
  const it = lines(path)
  if (!it) return null
  const by = {}, turns = new Map(), times = [], records = new Map(), older = []
  let model = null, total = null, thread = null, first = null
  for (const line of it) {
    if (!line.includes('"turn_context"') && !line.includes('"token_usage_record"') && !line.includes('"token_count"')) continue
    const o = json(line), p = isObj(o) ? o.payload : null
    if (!isObj(p)) continue
    if (o.type === 'turn_context' && p.model) {
      model = p.model
      turns.set(p.turn_id, model)
      first ||= model
    } else if (o.type === 'token_usage_record' && isObj(p.usage)) {
      records.set(p.response_id || records.size, [p.model || turns.get(p.turn_id) || model, p.usage])
      if (isObj(p.thread_token_usage)) thread = p.thread_token_usage
    } else if (o.type === 'event_msg' && p.type === 'token_count' && isObj(p.info)) {
      const n = (isObj(p.info.total_token_usage) ? p.info.total_token_usage : {}).total_tokens
      if (n != null && n !== total) { total = n; older.push([model, isObj(p.info.last_token_usage) ? p.info.last_token_usage : {}]) }
    } else continue
    times.push(at(o.timestamp))
  }
  const F = ['input_tokens', 'cached_input_tokens', 'cache_write_input_tokens', 'output_tokens', 'reasoning_output_tokens']
  const here = Object.fromEntries(F.map(k => [k, 0]))
  for (const [name, u] of records.size ? records.values() : older) {
    const cached = Number(u.cached_input_tokens) || 0
    tally(by, name, { calls: 1, input: (Number(u.input_tokens) || 0) - cached, cache_read: cached, cache_write: u.cache_write_input_tokens, output: u.output_tokens, reasoning: u.reasoning_output_tokens })
    for (const k of F) here[k] += Number(u[k]) || 0
  }
  const rest = records.size && thread ? Object.fromEntries(F.map(k => [k, (Number(thread[k]) || 0) - here[k]])) : {}
  if (Object.values(rest).some(v => v > 0)) { // the thread's earlier files
    tally(by, first || model, { input: rest.input_tokens - rest.cached_input_tokens, cache_read: rest.cached_input_tokens, cache_write: rest.cache_write_input_tokens, output: rest.output_tokens, reasoning: rest.reasoning_output_tokens })
  }
  return { models: by, model, ...span(times.filter(t => t)), source: records.size ? 'token_usage_record' : 'token_count' }
}

export const METERS = { 'claude-code': usedClaude, codex: usedCodex }

const round4 = v => Math.round(v * 1e4) / 1e4
/** What goes to the site: the session's totals, by model (the eight it used most), whence the numbers come, the money
 * where its client counted it, the time from its first reply to its last, and when that last one was. */
export function costOf(used) {
  const sum = d => TOKENS.reduce((s, k) => s + d[k], 0)
  const rows = Object.entries(used.models).sort((a, b) => sum(b[1]) - sum(a[1]))
  const cost = {
    tokens: Object.fromEntries(TOKENS.map(k => [k, rows.reduce((s, [, d]) => s + d[k], 0)])),
    models: Object.fromEntries(rows.slice(0, 8).map(([name, d]) => [name, Object.fromEntries(Object.entries(d).filter(([k, v]) => v || TOKENS.includes(k)).map(([k, v]) => [k, k === 'usd' ? round4(v) : v]))])),
    source: used.source,
  }
  if (rows.length && rows.every(([, d]) => 'usd' in d)) cost.usd = round4(rows.reduce((s, [, d]) => s + d.usd, 0))
  if (used.seconds != null) cost.seconds = used.seconds
  if (used.last) cost.used_at = Math.trunc(used.last) // when it last used a model: the site counts it on that day
  return cost
}

const claudeHome = () => process.env.CLAUDE_CONFIG_DIR || join(HOME, '.claude')
const codexHome = () => process.env.CODEX_HOME || join(HOME, '.codex')
/** Every file a pattern of folders names: `[root, depth folders, test]`. */
function under(root, depth, test) {
  let dirs = [root]
  for (let i = 0; i < depth; i++) dirs = dirs.flatMap(d => list(d).map(x => join(d, x)))
  return dirs.flatMap(d => list(d).filter(test).map(x => join(d, x)))
}
const claudeLogs = (name = null) => under(join(claudeHome(), 'projects'), 1, f => (name ? f === `${name}.jsonl` : f.endsWith('.jsonl')))
const codexLogs = (name = null) => under(join(codexHome(), 'sessions'), 3, f => f.startsWith('rollout-') && f.endsWith('.jsonl') && (!name || f.includes(name)))

/** A session's log where its client keeps it, found by the session's id: the newest, where a long Codex thread goes on
 * in a later file. */
export function logOf(kind, session) {
  if (!session) return null
  const found = kind === 'claude-code' ? claudeLogs(session) : kind === 'codex' ? codexLogs(session) : []
  return found.sort((a, b) => mtime(b) - mtime(a))[0] || null
}

const costMark = session => runFile(markName(session) + '.cost')
const meterMark = session => join(RUN, markName(session) + '.meter')

/** Read what a session used and tell the site, when it changed. What was sent is kept (run/<session>.cost), with when it
 * was read, so that a session is read again only when its log moved or the site did not take the last count. */
export async function count(kind, session, path = '') {
  const f = costMark(session), rec = readJson(f) || {}
  path = path && isFile(path) ? path : logOf(kind, session) || rec.path || ''
  const used = path && isFile(path) ? METERS[kind](path) : null
  if (!used || !Object.keys(used.models).length) return null
  const cost = costOf(used), { binding } = await import('./hooks.js'), task = binding(session).task
  if (task) cost.task = task
  const r = { session, client: kind, path, at: now(), sent: rec.sent ?? null, owed: JSON.stringify(cost) !== JSON.stringify(rec.sent ?? null) }
  keepRun(f, r) // first: a site that does not answer is asked again at the next turn's end, or by the next sweep
  if (!r.owed) return cost
  // with no state, a cost leaves the session as it stands; its model names the model the session runs now. Refused as
  // it is (a task the site no longer has), it goes once more without the task; refused again, it is not asked again
  const m = modelId(used.model)
  for (const c of task ? [cost, Object.fromEntries(Object.entries(cost).filter(([k]) => k !== 'task'))] : [cost]) {
    try {
      await call('POST', '/api/report', { body: { session, client: kind, kit: KIT, ...(m ? { model: m } : {}), cost: c }, token: token(), timeout: 10_000 })
      break
    } catch (e) { if (e?.status !== 422) throw e }
  }
  keepRun(f, { ...r, sent: cost, owed: false })
  return cost
}

const alive = pid => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }

/** `shoal meter <client> <session> <log> [end|quiet]`, or `shoal meter sweep`: run in the background, never by a person.
 * The latest started for a session reads it, a minute after it last did. */
export async function meter(args) {
  if (args[0] === 'sweep') return sweep()
  const [kind, raw, path = '', how] = args, session = sid(raw)
  if (!METERS[kind] || !session || stored().out) return 0
  process.env.SHOAL_CLIENT = kind // the computer's agent for this client reports it
  const mine = String(process.pid), mark_ = meterMark(session)
  write(mark_, mine) // one at a time a session: a later one takes this one's place
  const ours = () => read(mark_) === mine
  const since = () => now() - ((readJson(costMark(session)) || {}).at || 0) // since it was last read
  try {
    if (how === 'quiet') return await quietly(kind, session, path, ours, since)
    const pid = how === 'end' && kind === 'claude-code' ? Number(process.env.CLAUDE_PID || 0) : 0
    if (pid) { // Claude Code writes its own count as it exits: half a minute at most for it
      const until = Date.now() + 30_000
      while (alive(pid) && Date.now() < until) await sleep(500)
    }
    await sleep(how === 'end' ? 1000 : Math.min(60, Math.max(0, 60 - since())) * 1000)
    if (ours()) await count(kind, session, path)
  } finally { if (ours()) gone(mark_) }
  return 0
}

/** A command's meter: the session's turn goes on after the command, so it counts once the log has been still for 20 s,
 * and again each time it moved and went still again, a minute apart at least; it stops once the log has been still for
 * four minutes, after half an hour, or when a later meter of the session takes its place. */
async function quietly(kind, session, path, ours, since) {
  const start = now()
  let done = 0
  const once = async () => { try { await count(kind, session, path) } catch {} } // owed: read again by the next one, or a sweep
  while (ours() && now() - start < 1800) {
    const moved = mtime(path || logOf(kind, session))
    if (!moved) return 0 // no log of it here (a client taken for another, a session not kept): nothing to read
    const still = now() - moved
    if (moved > done && still >= 20 && since() >= 60) { done = now(); await once() }
    else if (moved <= done && still >= 240) return 0
    await sleep(5000)
  }
  if (ours() && done < start) await once() // never still for long enough: as it stands now
  return 0
}

/** Sessions read again whose logs moved since they were last read, or whose last count the site did not take; and those
 * of the last eight days that worked on this site (a mark of theirs in run/) and were never counted, the latest first,
 * two hundred at most. A session a meter is reading now is left to it. */
export async function sweep() {
  const c = stored(), agents = c.agents || {}
  if (c.out) return 0 // signed out: nothing is read or sent until `shoal login`
  delete process.env.SHOAL_TASK // the task of the session that started this is not the others'
  delete process.env.SHOAL_ROUTE
  const todo = []
  for (const d of runDirs()) for (const f of list(d).filter(x => x.endsWith('.cost'))) {
    const rec = readJson(join(d, f)) || {}, t = mtime(rec.path)
    if (agents[rec.client] && rec.session && (rec.owed || t > (rec.at || 0) + 1)) todo.push([t, rec.client, rec.session, rec.path])
  }
  const cut = now() - 8 * 86400
  const thread = s => (/-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:_[0-9a-f-]{36})?$/.exec(s) || [null, s])[1]
  for (const [kind, logs, name] of [['claude-code', claudeLogs, p => basename(p, '.jsonl')], ['codex', codexLogs, p => thread(basename(p, '.jsonl'))]]) {
    if (!agents[kind]) continue
    for (const p of logs()) {
      const t = mtime(p), s = name(p)
      if (t > cut && exists(mark(s)) && !exists(costMark(s))) todo.push([t, kind, s, p])
    }
  }
  const seen = new Set()
  for (const [, kind, session, path] of todo.sort((a, b) => b[0] - a[0]).slice(0, 200)) {
    if (seen.has(session) || age(meterMark(session)) < 120_000) continue
    seen.add(session)
    process.env.SHOAL_CLIENT = kind
    try { if (await count(kind, session, path)) await sleep(200) } catch {} // owed: read again at the next sweep
  }
  return 0
}

/** This CLI again with these words, in a process of its own that the caller does not wait for. */
export function apart(...words) {
  spawn(process.execPath, [ENTRY, ...words], { detached: true, stdio: 'ignore', windowsHide: true, env: { ...process.env } }).unref()
}

/** A command run in a client's session counts that session too, in the background, once its turn is over; and, at most
 * every ten minutes, reads again whatever else moved. Where no hook runs nothing else would: Codex runs none until its
 * person trusts them, and none in `codex exec`. */
export function metering(session) {
  const { client, name } = me()
  if (!METERS[client] || session === 'self' || !name || stored().out) return
  if (process.env.CODEX_THREAD_ID && process.env.CLAUDECODE) return // one client inside the other: whose session is it
  apart('meter', client, session, '', 'quiet')
  sweepDue()
}

/** `shoal meter sweep` in the background, at most every ten minutes. */
export function sweepDue() {
  const due = join(RUN, 'meter-at')
  if (age(due) <= 600_000) return
  try { save(due, {}) } catch { return } // a run folder that cannot be written would start one every time
  apart('meter', 'sweep')
}

export const metered = client => Boolean(METERS[client])
