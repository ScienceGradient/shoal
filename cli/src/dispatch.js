// Work given to a session on another of a person's computers, from wherever they are: a terminal, or a session here that
// they told to. It is said to that session as if they had typed it there, in its own folder and with its own history, and
// what it answers comes back here by itself.
//
// Nobody has to stay for it. There, a process of its own does the work and writes down how it stands (~/.shoal/terminal/
// jobs), so a connection that drops takes nothing with it; here, another follows it and writes down what it hears (…/sent),
// asking again under the same id, which starts nothing twice. Commands, the shell and a session's hooks read that file.
//
// It goes the way a terminal does (remote.js): as the person signed in here, to a computer whose person lets the others
// write. So it is not among the commands a client runs unasked (clients.js): a session's client asks its person first.
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { existsSync, readdirSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, isAbsolute, join } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { entry, otherComputers, together } from './devices.js'
import { mappedAnswer } from './drivers.js'
import { DIR, gone, keep, readJson, sid, site, write } from './home.js'
import { computer, folderIssue, inventory, offline, peers, routeFile, sessionRef } from './inventory.js'
import { Fail, done } from './out.js'
import { person } from './person.js'
import { clientName } from './people.js'
import { claudeAgents, heldElsewhere, sessionBin, sessionPath } from './project.js'
import { recalled } from './recall.js'
import { connectTo, leave, pump, resumeError, sessionAccess } from './remote.js'
import { maskSecrets } from './secrets.js'
import { SENT, again, all, ended, halt, heard, path, sent, tellOf } from './sent.js'
import { enqueue, openHistory } from './session-dialog.js'
import { cleanPrompt, killGroup, sessionLogState, sessionPrompt, tmuxPane, waitSessionTurn } from './sessions.js'
import { actAs, call } from './site.js'
import { SELF, takeLock } from './standby.js'
import { plain } from './term.js'

const JOBS = join(DIR, 'terminal', 'jobs')
const ID = /^[a-f0-9]{64}$/
const MOST_TEXT = 12_000, MOST_AT_ONCE = 4, LONGEST = 2 * 3600_000, KEPT = 7 * 86400_000
const alive = pid => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
const clip = (text, n) => (text.length > n ? text.slice(0, n - 4) + '\n[…]' : text)
/** A process of its own, which outlives the one that starts it. */
const apart = words => { const [bin, ...args] = SELF(); spawn(bin, [...args, 'dispatch', ...words], { detached: true, stdio: 'ignore', windowsHide: true }).unref() }
function tidy(dir) {
  try { for (const f of readdirSync(dir)) if (Date.now() - statSync(join(dir, f)).mtimeMs > KEPT) gone(join(dir, f)) } catch {}
}

// ---- the computer that does it ---------------------------------------------------------------------------------------
/** How a job stands; one whose process is gone did not finish. */
function jobNow(id) {
  const j = readJson(path(JOBS, id))
  if (!j || ended(j) || (j.pid ? alive(j.pid) : Date.now() - j.at < 20_000)) return j
  return { ...j, state: 'failed', why: 'That computer stopped before it was done.' }
}
/** The nearest folder there still is: a session whose worktree was removed can be asked, though not go on. */
function standing(cwd) {
  let d = typeof cwd === 'string' && isAbsolute(cwd) ? cwd : homedir()
  while (folderIssue(d) && dirname(d) !== d) d = dirname(d)
  return d
}
/** Starts a job unless it was given before: 0, or why not. `grant` false lets a question be asked and nothing done. */
function begin({ id, ref, text, fresh, ask, by }, grant, bound = !!entry()) {
  if (!ID.test(id || '')) return 20
  if (jobNow(id)) return 0
  if (!grant && !ask) return 21
  if (!ID.test(ref || '') || typeof text !== 'string' || !text.trim() || text.length > MOST_TEXT) return 20
  const found = inventory([]).filter(r => sessionRef(r) === ref), s = found[0]
  if (found.length !== 1) return 20
  if (s.archived && !fresh && !ask) return resumeError.archived
  const issue = folderIssue(s.cwd)
  if (issue && !ask) return resumeError[issue]
  if (all(JOBS).filter(j => !ended(jobNow(j.id))).length >= MOST_AT_ONCE) return resumeError.full
  tidy(JOBS)
  keep(path(JOBS, id), { id, ref, kind: s.kind, key: s.key, cwd: ask ? standing(s.cwd) : s.cwd, log: s.log, text, fresh: fresh === true, ask: ask === true, by: plain(String(by || '')).slice(0, 80), grant, bound, state: 'starting', at: Date.now() })
  apart(['--work', id])
  return 0
}
/** Takes a job from another computer, or goes on with one it was given before, and says how it stands until it ends. */
export async function take(wire, grant, asked, shut) {
  const { id } = asked
  if (grant === 'full' && sessionAccess() !== 'full') grant = true
  const why = begin(asked, grant)
  if (why) return wire.send({ error: why })
  let over = false
  await pump(wire, async (send, read) => {
    async function hears() {
      for (;;) {
        const { type } = await read()
        if (type === 'stop') write(join(JOBS, id + '.stop'), '', 0o600)
        if (type === 'close') return
      }
    }
    async function tells() {
      for (let told = ''; !over; await sleep(300)) {
        const { state, since, said, answer, why, denied, aside } = jobNow(id) || { state: 'failed', why: 'That computer keeps no record of it.' }
        const now = { type: 'job', state, since, said, answer, why, denied, aside }
        if (JSON.stringify(now) !== told) { told = JSON.stringify(now); await send(now) }
        if (ended(now)) return
      }
    }
    const shutting = new Promise(r => { if (shut?.aborted) r(); else shut?.addEventListener('abort', r, { once: true }) })
      // this computer's service only stops, or starts again: the other asks once more, and the work goes on meanwhile
      .then(() => (entry()?.grant || !grant && entry() ? send({ type: 'bye' }) : send({ error: resumeError.shut })))
    return Promise.race([hears(), tells(), shutting])
  }).finally(() => { over = true })
}

/** The command for one turn nobody sits at: it may change its project, and is refused what it would have to ask for. */
export const turnCommand = (kind, full) => kind === 'codex'
  ? [sessionBin('codex'), 'exec', '--skip-git-repo-check', '--json', '--sandbox', full ? 'danger-full-access' : 'workspace-write', '-c', 'approval_policy="never"', '-']
  : [sessionBin('claude'), '-p', '--permission-mode', full ? 'bypassPermissions' : 'acceptEdits', '--output-format', 'json']

/** The command that asks a copy of a session, which is kept nowhere: the session itself, at work or open elsewhere, is
 * not touched. It may read its project's files where `look`, else has no tools at all; none of the person's own servers
 * and settings are loaded, which would be most of what such a turn costs. */
export const askCommand = (kind, key, look) => kind === 'codex'
  ? [sessionBin('codex'), '--sandbox', 'read-only', 'exec', 'fork', key, '--ephemeral', '--skip-git-repo-check', '--json', '-c', 'approval_policy="never"',
      ...(look ? ['hooks', 'plugins', 'apps', 'multi_agent'] : ['hooks', 'plugins', 'apps', 'multi_agent', 'shell_tool', 'unified_exec', 'image_generation']).flatMap(f => ['--disable', f]), '-']
  : [sessionBin('claude'), '-p', '--resume', key, '--fork-session', '--no-session-persistence', '--restricted', '--strict-mcp-config', '--tools', look ? 'Read,Grep,Glob' : '', '--output-format', 'json']

async function work(id) {
  let job = readJson(path(JOBS, id))
  if (job?.state !== 'starting' || job.pid) return 0
  process.env.PATH = sessionPath()
  const set = more => { job = { ...job, ...more }; keep(path(JOBS, id), job) }
  set({ pid: process.pid })
  const children = new Set(), stop = join(JOBS, id + '.stop'), until = job.bound ? leave(job.grant) : null
  let over = null, history = null, reading = false
  const stopped = () => over !== null
  const watch = setInterval(() => {
    const why = existsSync(stop) ? 'stopped' : until?.signal.aborted ? 'shut' : null
    if (!why || over) return
    over = why
    for (const c of children) killGroup(c)
  }, 500)
  const listen = setInterval(() => { // what it says on the way, from its log
    if (!history || reading || job.state !== 'running') return
    reading = true
    history.read().then(more => { const last = more.findLast(m => m.role === 'assistant'); if (last && !stopped() && job.state === 'running') set({ said: clip(last.text, 1500) }) }).catch(() => {}).finally(() => { reading = false })
  }, 1000)
  try {
    // one at a time in one session, in the order they came
    const before = () => all(JOBS).some(j => j.id !== id && !j.fresh && !j.ask && j.key === job.key && (j.at < job.at || (j.at === job.at && j.id < id)) && !ended(jobNow(j.id)))
    const own = job.fresh || job.ask // a session of its own: nothing else is in it
    if (!own) while (!stopped() && before()) { if (job.state !== 'waiting') set({ state: 'waiting' }); await sleep(1000) }
    if (!own && job.log) { history = await openHistory(job.log); await history.read(0) }
    const text = cleanPrompt(job.ask
      ? `${job.text}\n\n(A question sent through Shoal from another session of your person's, ${job.by ? 'on ' + job.by : 'elsewhere'}. You are a copy of this conversation, made to answer it and not kept: change nothing. Answer from what was said and done here${job.grant ? ', reading the project\'s files where that helps' : ''}; say what you do not know, and what may have changed since.)`
      : `${job.text}\n\n(Sent through Shoal from your person's computer ${job.by || 'elsewhere'}. Your final answer goes back there.)`)
    const onStarted = () => set({ state: 'running', since: Date.now() })
    let raw = '', got = [false, 'It was stopped.']
    if (!stopped()) {
      if (job.ask) {
        got = await sessionPrompt(job.kind, askCommand(job.kind, job.key, !!job.grant), job.cwd, null, text,
          { onStarted, fresh: true, provider: true, children, stopped, readAnswer: out => { raw = out; return mappedAnswer(job.kind, out) } })
      } else if (job.kind === 'codex' && !job.fresh && heldElsewhere(job)) {
        // open in the Codex app or another terminal, which alone may write in it: handed to that one
        const state = sessionLogState('codex', job.key)
        if (!await enqueue(job.key, text).catch(() => false)) got = [false, 'Codex could not queue it in the open session.']
        else { onStarted(); got = await waitSessionTurn('codex', job.key, state, LONGEST, { stopped, expected: text }) }
      } else {
        const live = job.kind === 'claude-code' && !job.fresh && !tmuxPane(job.key, job.kind) && claudeAgents()?.find(a => a.sessionId === job.key)
        if (live?.status === 'busy') got = [false, 'That session is at work in a window there. Send it again once it is idle, or with --new for a session of its own.']
        else {
          if (live) set({ aside: true })
          got = await sessionPrompt(job.kind, turnCommand(job.kind, job.grant === 'full'), job.cwd, job.key, text,
            { onStarted, fresh: job.fresh, beside: !!live, waitLiveMs: 10_000, children, stopped, timeout: LONGEST, readAnswer: out => { raw = out; return mappedAnswer(job.kind, out) } })
        }
      }
    }
    const [ok, why, answer] = got
    let denied
    try { denied = [...new Set(JSON.parse(raw).permission_denials.map(d => String(d.tool_name).slice(0, 40)))].slice(0, 10) } catch {}
    if (ok) set({ state: 'done', answer: clip(maskSecrets(answer || ''), 8000), ...(denied?.length ? { denied } : {}), at_end: Date.now() })
    else if (over === 'stopped') set({ state: 'stopped', at_end: Date.now() })
    else set({ state: 'failed', why: over === 'shut' ? 'That computer lets no other computer in any more.' : why || 'It failed.', at_end: Date.now() })
  } catch (e) { set({ state: 'failed', why: 'It could not be run there.' }); if (process.env.SHOAL_DEBUG) throw e } finally {
    clearInterval(watch); clearInterval(listen); until?.end(); gone(stop)
    await history?.close().catch(() => {})
  }
  return 0
}

// ---- the computer that gives it --------------------------------------------------------------------------------------
const refusals = {
  20: 'That session is not on that computer any more.', 21: 'That computer lets the others read, not write: shoal devices allow, there.',
  [resumeError.missing]: 'The session’s folder is gone there.', [resumeError.inaccessible]: 'The session’s folder cannot be opened there.',
  [resumeError.archived]: 'That session is archived. Send it with --new for one of its own in the same folder.',
  [resumeError.full]: 'That computer has four of these under way. Send it again once one has ended.', [resumeError.shut]: 'That computer lets no other computer in any more.',
}
const AWAY = 'That computer could not be reached. Nothing was started there.'

async function follow(id) {
  const release = await takeLock(join(SENT, id + '.lock'))
  if (!release) return 0
  let s = readJson(path(SENT, id)), pause = 1000
  const stop = join(SENT, id + '.stop'), set = more => { s = { ...s, ...more }; keep(path(SENT, id), s) }
  if (s?.here && !ended(s)) {
    const why = begin({ ...s, by: '' }, true, false)
    if (why) set({ state: 'failed', why: refusals[why] || AWAY })
    while (!ended(s) && again(id)) {
      if (existsSync(stop)) write(join(JOBS, id + '.stop'), '', 0o600)
      const j = jobNow(id)
      if (j && j.state !== s.state) set({ state: j.state, since: j.since, answer: j.answer, why: j.why, denied: j.denied })
      if (!ended(s)) await sleep(300)
    }
  }
  while (s && !ended(s) && again(id)) { // its record taken away: nobody waits for it
    let wire, asking
    try {
      let hello
      ({ wire, hello } = await connectTo({ name: s.device, key: s.key, pub: s.pub }))
      if (hello.error) throw Object.assign(new Error('refused'), { status: 22 })
      await wire.send({ challenge: hello.challenge, device: hello.device, job: { id, ref: s.ref, text: s.text, fresh: s.fresh, ask: s.ask, by: computer() } })
      await pump(wire, async (send, read) => {
        let told = false
        asking = setInterval(() => { if (!told && existsSync(stop)) { told = true; send({ type: 'stop' }).catch(() => {}) } }, 300)
        for (;;) {
          const m = await read()
          if (m.error) throw Object.assign(new Error('refused'), { status: m.error })
          if (m.type === 'bye') return
          if (m.type !== 'job') continue
          const { state, since, said, answer, why, denied, aside } = m
          set({ reached: true, state, since, said, answer, why, denied, aside })
          pause = 1000
          if (ended(s)) return
        }
      })
    } catch (e) {
      if (refusals[e.status]) set({ state: 'failed', why: refusals[e.status] })
      else if (!s.reached && existsSync(stop)) set({ state: 'stopped' })
      else if (!s.reached && Date.now() - s.at > 45_000) set({ state: 'failed', why: AWAY })
      else if (Date.now() - s.at > 86400_000) set({ state: 'failed', why: 'That computer was not heard from for a day.' })
    } finally { clearInterval(asking); wire?.close() }
    if (ended(s)) break
    await sleep(pause)
    pause = Math.min(30_000, pause * 2)
  }
  gone(stop)
  release()
  return 0
}
/** One whose follower ended with this computer's last run is followed again. */
export function followAgain() { for (const s of all(SENT)) if (!ended(s)) apart(['--follow', s.id]) }

/** The person's other computers, each with its list. */
export async function computers() {
  const user = person()
  if (!user) throw new Fail('auth', `Nobody is signed in here as themself, and only a person reaches their other computers.`, { hint: 'Your person runs `shoal` once, in a terminal of their own, and signs in.' })
  actAs(user)
  return together(peers(), await otherComputers(async p => (await call('GET', p)).data)())
}
const byTime = (a, b) => b.row.at - a.row.at
/** The sessions on them, [{device, row}], the last at work first, with those `recall` found that are too old for a list. */
export async function elsewhere(old = []) {
  const all = (await computers()).flatMap(d => (d.rows || []).filter(r => ID.test(r.ref || '') && !r.subagent).map(row => ({ device: d, row })))
  return [...all, ...old.filter(x => !x.device.here && !all.some(y => y.row.ref === x.row.ref))].sort(byTime)
}
/** Those and this computer's own, but for the session that asks. */
export async function everySession(old = recalled()) {
  const mine = inventory([]).filter(r => ID.test(sessionRef(r) || '') && !r.subagent && r.key !== session()).map(r => ({ device: { device: computer(), here: true }, row: { ...r, ref: sessionRef(r) } }))
  let others = [], why = null
  try { others = await elsewhere(old) } catch (e) { why = e }
  return { list: [...mine, ...others].sort(byTime), why }
}
const words = x => `${x.device.device} ${x.row.project} ${x.row.title} ${x.row.branch || ''} ${clientName(x.row.kind)}`.toLowerCase()
export const matching = (list, q) => list.filter(x => (/^[a-f0-9]{6,64}$/.test(q) && x.row.ref.startsWith(q)) || q.toLowerCase().split(/\s+/).filter(Boolean).every(w => words(x).includes(w)))
export const addressOf = row => row.ref.slice(0, 8)
const lineOf = ({ device: d, row }) => `${addressOf(row)}  ${d.device}${!d.here && offline(d, Date.now()) ? ' (away)' : ''} · ${row.project} · ${row.title || row.branch || 'untitled'} · ${clientName(row.kind)}${row.state === 'working' ? ', at work' : ''}`

/** Gives `text` to that session, or to a new one beside it. Returns the record of it, which its follower keeps up. */
export function give({ device: d, row }, text, { fresh = false, ask = false, from = null } = {}) {
  text = cleanPrompt(text).trim()
  if (!text) throw new Fail('invalid', ask ? 'Say what you want to know.' : 'Say what is to be done.')
  if (text.length > MOST_TEXT) throw new Fail('invalid', `That is longer than ${MOST_TEXT} characters: put the rest in a file of the project.`)
  if (!d.here && offline(d, Date.now())) throw new Fail('unavailable', `${d.device} is away: asleep, or without a network.`, { retryable: true })
  if (!d.here && !d.open && !readJson(routeFile(d.device))?.host) throw new Fail('denied', `${d.device} lets no other computer in yet.`, { hint: 'Your person runs `shoal devices allow` on it.' })
  tidy(SENT)
  const s = { id: randomBytes(32).toString('hex'), key: d.key, pub: d.pub, device: d.device, ref: row.ref, kind: row.kind, title: row.title || row.branch || '', project: row.project, text, fresh, ask, here: !!d.here, from, site: site(), at: Date.now(), state: 'sending' }
  keep(path(SENT, s.id), s)
  apart(['--follow', s.id])
  return s
}
const USE = 'dispatch list [words] | <session> "<what to do>" [--new] [--wait SECONDS] | status [id] [--wait SECONDS] | stop <id>  [--json]'
export const session = () => { const s = sid(process.env.CODEX_THREAD_ID || process.env.CLAUDE_CODE_SESSION_ID || ''); return ['', 'self', 'session'].includes(s) ? null : s }
function given(name) {
  const found = sent().filter(s => /^[a-f0-9]{4,64}$/.test(name) && s.id.startsWith(name))
  if (found.length !== 1) throw new Fail('not_found', found.length ? `More than one begins with ${name}.` : `Nothing given from here is ${name}.`, { hint: 'shoal dispatch status lists them.' })
  return found[0]
}
async function until(id, seconds, json) {
  let s = again(id)
  for (const end = Date.now() + seconds * 1000; !ended(s) && Date.now() < end; s = again(id)) await sleep(250)
  if (ended(s)) heard(id)
  const { state, answer = null, why = null, denied = [], device, title, text } = s
  done(json, { id, state, device, title, text, answer, why, denied }, tellOf(s))
  return state === 'failed' ? 1 : 0
}
const notOne = (found, what, where, hint) => new Fail(found.length ? 'conflict' : 'not_found', found.length ? `${found.length} sessions match “${what}”:\n${found.slice(0, 8).map(lineOf).join('\n')}` : `No session ${where} matches “${what}”.`, { hint: found.length ? 'Name one by the eight characters it begins with.' : hint })
/** `shoal consult <session> "<question>"`: a copy of that session answers from what it knows. */
export async function consult(args, stdin) {
  const json = args.includes('--json'), w = args.indexOf('--wait'), wait = w < 0 ? 100 : Number(args[w + 1])
  if (!(wait >= 0 && wait <= 7200)) throw new Fail('invalid', '--wait takes seconds, 7200 at most.')
  const [what, ...more] = args.filter((a, i) => a !== '--json' && (w < 0 || (i !== w && i !== w + 1)))
  const text = more.length === 1 && more[0] === '-' ? String(await stdin()) : more.join(' ')
  if (!what || !text.trim()) throw new Fail('invalid', 'consult <session> "<question>" [--wait SECONDS] [--json]')
  const { list, why } = await everySession(), found = matching(list, what)
  if (!found.length && why) throw why
  if (found.length !== 1) throw notOne(found, what, 'on any of your computers', 'shoal recall "<words>" finds one by what was said in it.')
  return until(give(found[0], text, { ask: true, from: session() }).id, wait, json)
}
export async function dispatch(args, stdin) {
  if (args[0] === '--work' && ID.test(args[1] || '')) return work(args[1])
  if (args[0] === '--follow' && ID.test(args[1] || '')) return follow(args[1])
  const json = args.includes('--json'), fresh = args.includes('--new'), w = args.indexOf('--wait')
  const wait = w < 0 ? null : Number(args[w + 1])
  if (w >= 0 && !(wait >= 0 && wait <= 7200)) throw new Fail('invalid', '--wait takes seconds, 7200 at most.')
  const rest = args.filter((a, i) => !['--json', '--new', '--wait'].includes(a) && (w < 0 || i !== w + 1))
  if (rest.some(a => /^--\w/.test(a)) || !rest.length) throw new Fail('invalid', USE)
  const [what, ...more] = rest
  if (what === 'status') {
    if (more[0]) { const s = given(more[0]); if (!ended(s)) apart(['--follow', s.id]); return until(s.id, wait ?? 0, json) }
    const list = sent().slice(0, 20)
    return done(json, list.map(({ id, state, device, title, text, at }) => ({ id, state, device, title, text, at })), list.map(s => `${s.id.slice(0, 8)}  ${s.state} · ${s.device} · ${s.title} · ${s.text.split('\n')[0].slice(0, 60)}`).join('\n') || 'Nothing was given to another computer from here.')
  }
  if (what === 'stop') { const s = given(more[0] || ''); if (ended(s)) return done(json, { id: s.id, state: s.state }, 'It has ended already.'); halt(s.id); apart(['--follow', s.id]); return until(s.id, wait ?? 20, json) }
  if (what === 'list') {
    const list = matching(await elsewhere(), more.join(' ')).slice(0, 40)
    return done(json, list.map(({ device: d, row }) => ({ session: addressOf(row), computer: d.device, away: !!offline(d, Date.now()), open: !!d.open, project: row.project, title: row.title, branch: row.branch, client: row.kind, state: row.state, at: row.at })), list.map(lineOf).join('\n') || 'No such session on your other computers.')
  }
  const text = more.length === 1 && more[0] === '-' ? String(await stdin()) : more.join(' ')
  if (!text.trim()) throw new Fail('invalid', USE)
  const found = matching(await elsewhere(recalled()), what)
  if (found.length !== 1) throw notOne(found, what, 'on your other computers', 'shoal dispatch list shows them.')
  const s = give(found[0], text, { fresh, from: session() })
  return until(s.id, wait ?? 100, json)
}
