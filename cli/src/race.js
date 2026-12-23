// A race: one task given to several coding agents at once, each in a copy of the project of its own, and the person takes
// the result they like. race-view.js is what they watch it on; `/race` in the shell and `shoal race` both open that.
//
// Every copy starts from the project as it stands, changes not committed yet and new files with it: they are put in a
// commit nothing points to, through an index of our own, so the person's files, index and branches are left as they are.
// Each agent is run by a process of its own, which outlives the screen and writes down how it stands (~/.shoal/race/<id>/).
// Taking a result puts its changes in the person's folder, uncommitted, as one patch: all of it or none, and it can be
// taken back. The patches stay a week; the copies go once a result was taken or the race was dropped.
import { spawn, spawnSync } from 'node:child_process'
import { randomBytes, randomUUID } from 'node:crypto'
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { join, relative } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { mappedAnswer } from './drivers.js'
import { turnCommand } from './dispatch.js'
import { RACES, keep, readJson, write } from './home.js'
import { activity, doneSoFar } from './live.js'
import { Fail } from './out.js'
import { sessionBin, sessionPath } from './project.js'
import { maskSecrets } from './secrets.js'
import { OFF, cleanPrompt, killGroup, logFiles, sessionLogCwd, sessionLogPath, sessionPrompt } from './sessions.js'
import { plain } from './term.js'

const ENTRY = fileURLToPath(new URL('../bin/shoal.js', import.meta.url))
const ID = /^[a-f0-9]{8}$/, MOST = 4, LONGEST = 2 * 3600_000, CHECK_FOR = 15 * 60_000, KEPT = 7 * 86400_000
const KINDS = { claude: 'claude-code', 'claude-code': 'claude-code', codex: 'codex' }
export const OVER = ['done', 'failed', 'stopped']
const alive = pid => { try { process.kill(pid, 0); return true } catch (e) { return e.code === 'EPERM' } }
const clip = (text, n) => (text.length > n ? text.slice(0, n - 4) + '\n[…]' : text)
const env = more => ({ ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', GIT_OPTIONAL_LOCKS: '0', ...more })
function git(cwd, args, { index, input, raw = false } = {}) {
  const r = spawnSync('git', [...OFF, ...args], { cwd, input, env: env(index ? { GIT_INDEX_FILE: index } : {}), maxBuffer: 256 * 1024 * 1024, timeout: 120_000 })
  if (r.status !== 0) throw Object.assign(new Error(plain(String(r.stderr || r.error?.message || 'git failed')).trim().split('\n')[0].slice(0, 300)), { git: true })
  return raw ? r.stdout : String(r.stdout).trim()
}

// ---- what is asked for ------------------------------------------------------------------------------------------------
/** `claude codex*2 fix the rounding && npm test`: who runs, what they are to do, and what is run on each result. Only
 * names before the first other word are runners, so a task may speak of Codex. */
export function parseRace(text) {
  let rest = String(text || '').trim()
  const kinds = []
  for (let m; (m = /^(claude(?:-code)?|codex)(?:\s*[*x×]\s*([1-4]))?(?=[\s,]|$)[\s,]*/i.exec(rest));) {
    for (let i = 0; i < Number(m[2] || 1); i++) kinds.push(KINDS[m[1].toLowerCase()])
    rest = rest.slice(m[0].length)
  }
  const at = rest.lastIndexOf(' && ')
  const task = (at > 0 ? rest.slice(0, at) : rest).trim(), check = at > 0 ? rest.slice(at + 4).trim() : ''
  return { kinds, task, check }
}

const folder = id => join(RACES, id)
const raceFile = id => join(folder(id), 'race.json'), laneFile = (id, n) => join(folder(id), `${n}.json`)
export const patchFile = (id, n) => join(folder(id), `${n}.patch`)
export const copyOf = (id, n) => join(folder(id), 'copy', String(n))

/** The project as it stands, in a commit nothing points to. The index is a copy of the person's, so that git looks again
 * only at what changed. */
export function snapshot(root, scratch) {
  const own = git(root, ['rev-parse', '--git-path', 'index']), index = join(scratch, 'index')
  const from = own.startsWith('/') ? own : join(root, own)
  if (existsSync(from)) copyFileSync(from, index)
  git(root, ['add', '-A'], { index })
  const tree = git(root, ['write-tree'], { index })
  rmSync(index, { force: true })
  let head = null
  try { head = git(root, ['rev-parse', '--verify', 'HEAD^{commit}']) } catch {}
  return git(root, ['-c', 'user.name=shoal', '-c', 'user.email=shoal@localhost', '-c', 'commit.gpgsign=false', 'commit-tree', tree, ...(head ? ['-p', head] : []), '-m', 'shoal race'])
}

/** Starts one: the record of it, with a lane for each runner. */
export function start({ task, check = '', kinds = [], cwd = process.cwd() }) {
  if (process.env.SHOAL_RACE) throw new Fail('invalid', 'You are in a race yourself: do the task here.')
  task = cleanPrompt(task || '').trim(); check = String(check || '').trim()
  if (!task) throw new Fail('invalid', 'Say what they are to do.')
  if (task.length > 12_000) throw new Fail('invalid', 'That is longer than 12000 characters: put the rest in a file of the project.')
  const here = kind => existsSync(sessionBin(kind === 'codex' ? 'codex' : 'claude'))
  if (!kinds.length) kinds = ['claude-code', 'codex'].filter(here)
  const missing = kinds.find(k => !here(k))
  if (missing || !kinds.length) throw new Fail('invalid', `${missing === 'codex' ? 'Codex' : missing ? 'Claude Code' : 'No coding agent'} is not on this computer.`)
  if (kinds.length === 1) kinds = [kinds[0], kinds[0]] // nobody races alone
  if (kinds.length > MOST) throw new Fail('invalid', `At most ${MOST} run at once.`)
  let root
  try { root = realpathSync(git(cwd, ['rev-parse', '--show-toplevel'])) } catch { throw new Fail('invalid', 'A race needs a git project: each runs in a copy of it. Go to one, or run `git init`.') }
  tidy()
  const id = randomBytes(4).toString('hex')
  mkdirSync(join(folder(id), 'copy'), { recursive: true, mode: 0o700 })
  try {
    const base = snapshot(root, folder(id))
    const race = { id, task, check, root, sub: relative(root, realpathSync(cwd)), base, at: Date.now(), lanes: kinds.map((kind, i) => ({ n: i + 1, kind })) }
    for (const { n } of race.lanes) git(root, ['worktree', 'add', '--detach', '--quiet', copyOf(id, n), base])
    keep(raceFile(id), race)
    for (const l of race.lanes) {
      keep(laneFile(id, l.n), { ...l, state: 'starting', at: Date.now() })
      spawn(process.execPath, [ENTRY, 'race', '--run', id, String(l.n)], { detached: true, stdio: 'ignore', windowsHide: true, cwd: root, env: { ...process.env, SHOAL_RACE: id } }).unref()
    }
    return race
  } catch (e) {
    clear({ id, root, lanes: kinds.map((_, i) => ({ n: i + 1 })) })
    rmSync(folder(id), { recursive: true, force: true })
    throw e.git ? new Fail('invalid', `git could not copy the project: ${e.message}`) : e
  }
}

// ---- how it stands ----------------------------------------------------------------------------------------------------
/** A race with its lanes as they stand; one whose process is gone did not finish. */
export function look(id) {
  const race = ID.test(id || '') ? readJson(raceFile(id)) : null
  if (!race) return null
  const lanes = race.lanes.map(l => {
    const now = readJson(laneFile(id, l.n)) || { ...l, state: 'failed', why: 'gone' }
    return OVER.includes(now.state) || (now.pid ? alive(now.pid) : Date.now() - now.at < 20_000) ? now : { ...now, state: 'failed', why: 'gone' }
  })
  return { ...race, lanes }
}
export const under = race => race.lanes.some(l => !OVER.includes(l.state))
/** All that are kept, the newest first; those of one project where `root` is given. */
export function races(root = null) {
  let ids = []
  try { ids = readdirSync(RACES).filter(f => ID.test(f)) } catch {}
  return ids.map(look).filter(r => r && (!root || r.root === root)).sort((a, b) => b.at - a.at)
}
/** The project a folder is in, as a race names it; null outside git. */
export const rootOf = cwd => { try { return realpathSync(git(cwd, ['rev-parse', '--show-toplevel'])) } catch { return null } }

// ---- one runner ---------------------------------------------------------------------------------------------------------
/** What was installed for the project and git does not hold comes along, where the disk can share it without a real copy
 * (APFS, btrfs, xfs): without it no test runs there. */
function bringInstalled(root, copy) {
  const cp = process.platform === 'darwin' ? ['-cR'] : ['-R', '--reflink=always']
  for (const name of ['node_modules', '.venv', 'venv', 'vendor']) {
    const from = join(root, name)
    try {
      if (!statSync(from).isDirectory() || existsSync(join(copy, name))) continue
      git(root, ['check-ignore', '-q', name])
      if (spawnSync('cp', [...cp, from, join(copy, name)], { stdio: 'ignore', timeout: 120_000 }).status !== 0) rmSync(join(copy, name), { recursive: true, force: true })
    } catch {}
  }
}
/** What a copy holds against where it began: its tree, and the count of it. */
function changesOf(copy, base, index) {
  if (!existsSync(index)) git(copy, ['read-tree', base], { index })
  git(copy, ['add', '-A'], { index })
  const tree = git(copy, ['write-tree'], { index })
  const files = git(copy, ['diff', '--numstat', '-z', '--no-renames', base, tree]).split('\0').filter(Boolean).map(l => { const [plus, minus, ...name] = l.split('\t'); return { name: name.join('\t'), plus: Number(plus) || 0, minus: Number(minus) || 0 } })
  return { tree, files }
}
const NOTE = race => `\n\n(Given through Shoal to ${race.lanes.length} agents at once, each in a copy of the project of its own; your person compares what comes of it and takes one. This folder is yours: work only in it, leave your changes uncommitted, push nothing and ask nothing, for nobody is there to answer.${race.check ? ` When you are done \`${race.check}\` is run on the result.` : ''} End with a few lines on what you did and why that way.)`

/** What runs one agent through its lane, apart from any screen. */
export async function runLane(id, n) {
  const race = readJson(raceFile(id))
  let lane = race && readJson(laneFile(id, n))
  if (lane?.state !== 'starting' || lane.pid) return 0
  process.env.PATH = sessionPath()
  const set = more => { lane = { ...lane, ...more }; try { keep(laneFile(id, n), lane) } catch {} }
  const copy = copyOf(id, n), cwd = join(copy, race.sub || ''), index = join(folder(id), `${n}.index`), stop = join(folder(id), `${n}.stop`)
  const children = new Set(), known = lane.kind === 'codex' ? new Set(logFiles('codex')) : null
  let over = false
  set({ pid: process.pid, state: 'preparing', since: Date.now() })
  const watch = setInterval(() => { if (!over && (existsSync(stop) || !existsSync(copy))) { over = true; for (const c of children) killGroup(c) } }, 400)
  let log = null, beat = 0
  const look = () => {
    if (lane.state !== 'running') return
    if (!log) log = lane.kind === 'codex' ? logFiles('codex').find(f => !known.has(f) && codexKey(f) && sessionLogCwd('codex', codexKey(f)) === realpathSync(cwd)) || null : sessionLogPath('claude-code', lane.key)
    const more = {}
    if (log) {
      if (lane.kind === 'codex' && !lane.key) more.key = codexKey(log)
      const { doing, pulse } = activity(lane.kind, log)
      Object.assign(more, { doing: doing || null, pulse, ...doneSoFar(log), log })
    }
    // git reads the copy anew every few seconds only: a large project takes it a while
    if (beat++ % 4 === 3) try { Object.assign(more, { files: changesOf(copy, race.base, index).files }) } catch {}
    if (Object.keys(more).some(k => JSON.stringify(more[k]) !== JSON.stringify(lane[k]))) set(more)
  }
  let listen = null
  const finish = () => { // what it made, whatever became of it: kept even if it was stopped half way
    const { tree, files } = changesOf(copy, race.base, index)
    write(patchFile(id, n), git(copy, ['diff', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', race.base, tree], { raw: true }), 0o600)
    return files
  }
  try {
    bringInstalled(race.root, copy)
    if (lane.kind === 'claude-code') set({ key: randomUUID() })
    const cmd = turnCommand(lane.kind, false)
    if (lane.kind === 'claude-code') cmd.splice(cmd.indexOf('--output-format'), 0, '--session-id', lane.key, ...(race.check ? ['--allowedTools', `Bash(${race.check})`] : []))
    listen = setInterval(look, 900)
    const [ok, why, answer] = over ? [false, 'stopped'] : await sessionPrompt(lane.kind, cmd, cwd, null, race.task + NOTE(race),
      { onStarted: () => set({ state: 'running', since: Date.now() }), fresh: true, provider: true, children, stopped: () => over, timeout: LONGEST, readAnswer: out => mappedAnswer(lane.kind, out) })
    look()
    clearInterval(listen)
    const files = finish(), ran = Date.now()
    if (over) { set({ state: 'stopped', files, ended: ran, doing: null }); return 0 }
    if (!ok) { set({ state: 'failed', why, files, ended: ran, doing: null }); return 0 }
    const said = clip(maskSecrets(answer || ''), 8000)
    if (race.check && files.length) {
      set({ state: 'checking', files, answer: said, ended: ran, doing: null })
      const r = await run(race.check, cwd, children)
      if (over) { set({ state: 'stopped' }); return 0 }
      set({ state: 'done', passed: r.code === 0, checked: clip(maskSecrets(plain(r.said, true)).split('\n').slice(-60).join('\n'), 6000), arrived: Date.now() })
    } else set({ state: 'done', files, answer: said, ended: ran, doing: null, arrived: Date.now() })
  } catch (e) { set({ state: over ? 'stopped' : 'failed', why: plain(e.message || '').slice(0, 300), ended: Date.now(), doing: null }) } finally {
    clearInterval(watch); clearInterval(listen); rmSync(index, { force: true })
  }
  return 0
}
const codexKey = log => /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl$/.exec(log)?.[1]
/** The person's own command, on one result. */
function run(command, cwd, children) {
  return new Promise(done => {
    const child = spawn('/bin/sh', ['-c', command], { cwd, env: env({ CI: '1' }), stdio: ['ignore', 'pipe', 'pipe'], detached: true })
    children.add(child)
    let said = ''
    const take = b => { said = (said + b).slice(-200_000) }
    child.stdout.on('data', take); child.stderr.on('data', take)
    const timer = setTimeout(() => { said += '\n(stopped after 15 minutes)'; killGroup(child) }, CHECK_FOR)
    const end = code => { clearTimeout(timer); children.delete(child); done({ code, said }) }
    child.on('close', code => end(code ?? -1)); child.on('error', () => end(-1))
  })
}

// ---- what comes of it ---------------------------------------------------------------------------------------------------
export const halt = (id, n) => write(join(folder(id), `${n}.stop`), '', 0o600)
function clear(race) {
  for (const { n } of race.lanes) try { git(race.root, ['worktree', 'remove', '--force', copyOf(race.id, n)]) } catch { rmSync(copyOf(race.id, n), { recursive: true, force: true }) }
  try { git(race.root, ['worktree', 'prune']) } catch {}
}
/** Stops who still runs, and waits until they wrote down what they had. */
async function settle(id) {
  for (const l of look(id).lanes) if (!OVER.includes(l.state)) halt(id, l.n)
  for (let i = 0; i < 100 && under(look(id)); i++) await sleep(100)
}
/** Puts one result in the person's folder, uncommitted. All of it or none: where their files moved on so that it does not
 * fit, nothing is touched and the patch stays. */
export async function take(id, n) {
  const race = look(id), lane = race?.lanes.find(l => l.n === n)
  if (!lane) throw new Fail('not-found', 'No such result.')
  if (race.taken) throw new Fail('invalid', 'One of these was taken already. Take it back first.')
  if (!OVER.includes(lane.state)) throw new Fail('invalid', 'It is still at work.')
  if (!lane.files?.length) throw new Fail('invalid', 'It changed nothing.')
  apply(race.root, patchFile(id, n))
  await settle(id)
  keep(raceFile(id), { ...readJson(raceFile(id)), taken: n, taken_at: Date.now() })
  clear(race)
  return lane
}
export function giveBack(id) {
  const race = look(id)
  if (!race?.taken) throw new Fail('invalid', 'Nothing was taken from it.')
  apply(race.root, patchFile(id, race.taken), ['-R'])
  const { taken, taken_at, ...rest } = readJson(raceFile(id))
  keep(raceFile(id), { ...rest, cleared: true })
  return race
}
function apply(root, patch, how = []) {
  for (const check of [['--check'], []]) try { git(root, ['apply', '--binary', '--whitespace=nowarn', ...how, ...check, patch]) } catch (e) {
    throw new Fail('conflict', `Your files have changed since, and it does not fit any more: nothing was touched. (${e.message}) The changes are in ${patch}`)
  }
}
/** Drops a race: whoever still runs is stopped, and every copy goes. Its patches stay the week. */
export async function drop(id) {
  const race = look(id)
  if (!race) return
  await settle(id)
  keep(raceFile(id), { ...readJson(raceFile(id)), dropped: Date.now() })
  clear(race)
}
function tidy() {
  for (const r of races()) if (Date.now() - r.at > KEPT && !under(r)) { clear(r); rmSync(folder(r.id), { recursive: true, force: true }) }
}
/** A session its person went on in: what its copy holds now is its result, and the check has not seen that. */
export function renew(id, n) {
  const race = look(id), lane = readJson(laneFile(id, n)), index = join(folder(id), `${n}.peek`)
  try {
    const { tree, files } = changesOf(copyOf(id, n), race.base, index)
    const patch = git(copyOf(id, n), ['diff', '--binary', '--full-index', '--no-renames', '--no-ext-diff', '--no-textconv', race.base, tree], { raw: true })
    if (existsSync(patchFile(id, n)) && patch.equals(readFileSync(patchFile(id, n)))) return
    write(patchFile(id, n), patch, 0o600)
    const { passed, checked, ...rest } = lane
    keep(laneFile(id, n), { ...rest, files })
  } finally { rmSync(index, { force: true }) }
}
/** The changes of a lane as text; those of one at work, as they stand. */
export function patchOf(id, n) {
  try { return readFileSync(patchFile(id, n), 'utf8') } catch {}
  const race = look(id), index = join(folder(id), `${n}.peek`)
  try {
    const { tree } = changesOf(copyOf(id, n), race.base, index)
    return git(copyOf(id, n), ['diff', '--no-renames', '--no-ext-diff', '--no-textconv', race.base, tree])
  } catch { return '' } finally { rmSync(index, { force: true }) }
}
