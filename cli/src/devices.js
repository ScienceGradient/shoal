// This computer's sessions of Codex and Claude Code on its person's other computers, through the site: each computer
// signed in to the same account reports its own (`shoal devices run`, which a login service keeps going on a Mac), and
// `shoal` on any of them, where the person is signed in, lists them all (/session). Nothing here needs SSH, and no
// computer has to reach another: each only asks the site.
//
// What is sent is a session's row in that list: project name, title, branch, client, how it stands and since when. No
// path, no address of a repository and nothing said in it but its title; what looks like a secret in a title is masked.
// While its person looks at the list somewhere, a session at work also says what kind of thing it does (live.js: with a
// file's name, no command and no path), since when, and how busy its last minutes were.
//
// Where its person allowed it (`shoal devices allow`, asked once at sign-in), the same process also answers the others
// when they open a session here (remote.js), over the site (relay.js) or the SSH it sets up between them (direct.js).
import { randomBytes } from 'node:crypto'
import { unwatchFile, watchFile } from 'node:fs'
import { join } from 'node:path'
import { DIR, HOME, RUN, keep, keyFile, readJson, site, slug, stored } from './home.js'
import { computer, inventory, observeInventory, offline, snapshot } from './inventory.js'
import { withdraw } from './direct.js'
import { t } from './lang.js'
import { Fail, done } from './out.js'
import { sessionPath } from './project.js'
import { answer, keyPair } from './relay.js'
import { host, leave, sessionAccess } from './remote.js'
import { SiteError, call } from './site.js'
import { sha256 } from './sessions.js'

// How often this computer looks at its sessions and says what changed: seldom, and often while its person has the list
// open somewhere (the site says so). A session at work writes all the time: that alone is said once a minute.
const SELDOM = 30_000, OFTEN = 3000, STILL = 60_000, MOST = 500
const file = () => join(DIR, `device.${slug()}.json`)
const lock = () => join(RUN, `devices.${slug()}.lock`)
const label = () => 'com.shoal.devices.' + sha256(site()).slice(0, 24)

/** This computer's own id on this site, a random one; null before it has one. */
export const deviceKey = () => readJson(file())?.key || null
export const turnedOff = () => !!readJson(file())?.off
const change = more => keep(file(), { ...(readJson(file()) || {}), ...more })
function ownKey() {
  if (!deviceKey()) change({ key: randomBytes(16).toString('hex') })
  if (!readJson(file()).secret) change(keyPair())
  return deviceKey()
}
/** How far this computer lets the others in: {grant}, as host() takes it; null where it does not. */
export function entry() {
  const open = stored().out ? null : readJson(file())?.open
  return open === true ? { grant: sessionAccess() === 'full' ? 'full' : true } : open === 'read-only' ? { grant: false } : null
}
const about = () => ({ pub: readJson(file())?.pub, open: !!entry() })

/** What is sent of an inventory: the newest sessions a person had, by their hash. A folder that is no repository is
 * grouped by a hash of its path, which is made one that nobody can guess the path from. */
export function reported(rows, key, live = false) {
  const mine = rows.filter(r => !r.subagent), out = new Map()
  snapshot(mine).rows.forEach((row, i) => {
    if (row.ref && !out.has(row.ref) && out.size < MOST) {
      const { doing, since, pulse, ...still } = row, told = live ? row : still
      out.set(row.ref, mine[i].unnamed ? { ...told, group: sha256(key + row.group) } : told)
    }
  })
  return out
}
/** What to say of `next` to a site that has `sent`. */
export function difference(sent, next) {
  const rows = []
  for (const [ref, row] of next) {
    const had = sent.get(ref)
    if (had && JSON.stringify({ ...had, at: 0 }) === JSON.stringify({ ...row, at: 0 }) && Math.abs(row.at - had.at) < STILL) continue
    rows.push(row)
  }
  return { rows, remove: [...sent.keys()].filter(ref => !next.has(ref)) }
}

/** Ask the site as this computer: with the key of any agent signed in here that still works. */
async function ask(method, path, body, more = { timeout: 20_000 }) {
  let refused = new SiteError(401, 'No agent is signed in on this computer.')
  for (const name of new Set(Object.values(stored().agents || {}))) {
    const token = readJson(keyFile(name))?.token
    if (!token) continue
    try { return (await call(method, path, { token, body, ...more })).data } catch (e) {
      if (![401, 403].includes(e.status)) throw e
      refused = e
    }
  }
  throw refused
}
/** Takes this computer, with what it told, off its person's list. */
export const forget = async () => { const key = deviceKey(); if (key) await ask('DELETE', '/api/devices/' + key) }

/** Says what changed, each time it is called; the first time, and whenever the site asks for it, everything. Resolves to
 * whether the list is being looked at. */
export function reporter({ read, post = body => ask('POST', '/api/devices/sync', body), key = ownKey(), name = () => computer(), self = about }) {
  let sent = null, watched = false
  return async function report() {
    for (;;) {
      const next = reported(read(), key, watched), full = !sent
      const { rows, remove } = difference(sent || new Map(), next)
      const answer = await post({ key, name: name(), ...self(), ...(full ? { full } : {}), rows, remove })
      if (answer?.resend && !full) { sent = null; continue }
      sent ||= new Map()
      for (const ref of remove) sent.delete(ref)
      for (const row of rows) sent.set(row.ref, row)
      return watched = !!answer?.watched
    }
  }
}

/** Waits for the others' calls and answers them, each on its own; `looked` is told when their person opens the list. */
async function answering(stop, looked) {
  const live = new Set()
  watchFile(file(), { interval: 1000 }, looked)
  let watched = false
  try {
    while (!stop.aborted) {
      let wait = 0
      try {
        if (stored().out || !deviceKey()) wait = 5000
        else {
          const got = (await ask('POST', '/api/devices/calls', { key: deviceKey(), watched }, { timeout: 30_000, signal: stop }))
          if (got.watched && !watched) looked()
          watched = !!got.watched
          for (const ring of got.calls || []) {
            const allowed = entry()
            if (!allowed || live.size >= 8) continue
            const wire = answer(ring, readJson(file()), ask), until = leave(allowed.grant)
            const talk = host(wire, allowed.grant, until.signal).catch(() => {}).finally(() => { until.end(); live.delete(one); wire.close() })
            const one = { end: until.end, talk }
            live.add(one)
          }
        }
      } catch (e) { wait = e.status === 404 ? 1000 : 3000 } // not known to the site yet, or no network: the report says which
      if (wait) await new Promise(r => { const t = setTimeout(r, wait); stop.addEventListener('abort', () => { clearTimeout(t); r() }, { once: true }) })
    }
  } finally {
    unwatchFile(file(), looked)
    for (const one of live) one.end()
    await Promise.race([Promise.all([...live].map(one => one.talk)), new Promise(r => setTimeout(r, 2000))])
  }
}

async function run() {
  const { takeLock } = await import('./standby.js')
  const release = await takeLock(lock())
  if (!release) throw new Fail('conflict', 'This computer reports its sessions already.', { hint: 'shoal devices status' })
  process.env.PATH = sessionPath()
  const source = observeInventory(), stop = new AbortController()
  import('./dispatch.js').then(d => d.followAgain()).catch(() => {}) // what was given from here before this computer last stopped
  for (const s of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(s, () => stop.abort())
  let wake = () => {}, due = false
  stop.signal.addEventListener('abort', () => wake())
  const pause = ms => new Promise(r => { const t = setTimeout(r, due ? 0 : ms); wake = () => { clearTimeout(t); r() }; due = false })
  const calls = answering(stop.signal, () => { due = true; wake() })
  let report = null, said = ''
  try {
    while (!stop.signal.aborted) {
      let wait = SELDOM
      try {
        if (stored().out) { // signed out here: what it told goes too, once
          if (report) { report = null; withdraw(); await forget() }
        } else {
          report ||= reporter({ read: () => source.read() })
          if (await report()) wait = OFTEN
        }
        said = ''
      } catch (e) {
        if (e.status === 404) wait = 600_000 // a site that does not have this yet
        if (e.message !== said) console.error(said = e.message)
      }
      await pause(wait)
    }
  } finally { stop.abort(); await calls; source.close(); release() }
  return 0
}

/** Starts it on this Mac and has it start at login; the site is told once first, so that what is wrong shows here. */
export async function turnOn() {
  const { loadService, SELF, lockHeld } = await import('./standby.js')
  if (turnedOff()) change({ off: false })
  await reporter({ read: () => inventory() })()
  if (process.platform !== 'darwin') return { service: false, running: await lockHeld(lock()) }
  const env = { PATH: [...new Set([...sessionPath().split(':'), '/usr/sbin', '/sbin'])].join(':'), HOME, SHOAL_SITE: site() }
  for (const k of ['CODEX_HOME', 'CLAUDE_CONFIG_DIR', 'SHOAL_HOME']) if (process.env[k]) env[k] = process.env[k]
  loadService(label(), [...SELF(), 'devices', 'run'], env)
  return { service: true, running: true }
}
export async function turnOff() {
  const { removeStandbyServices } = await import('./standby.js')
  if (process.platform === 'darwin') await removeStandbyServices([label()])
  let told = true
  try { await forget() } catch { told = false }
  withdraw()
  // a new id if it is ever turned on again: nothing ties the two together
  keep(file(), { off: true, ...(opensAtLogin() ? {} : { open: readJson(file()).open }) })
  return told
}
/** Whether a process here reports now. */
export async function reporting() {
  const { lockHeld } = await import('./standby.js')
  return lockHeld(lock())
}
export const SAYS = 'project names, titles, branches and states, and while you look at them what kind of thing one at work does (with at most a file’s name), to you alone; no path and nothing else said in them'

/** At sign-in on a Mac: on, unless its person turned it off here. What it says of that, or null. */
export async function atLogin() {
  if (process.platform !== 'darwin' || turnedOff()) return null
  try { await turnOn() } catch (e) {
    return e.status === 404 ? null : { ok: false, text: `Your other computers do not show this one’s sessions yet: ${e.message} Try shoal devices on.` }
  }
  return { ok: true, text: `Your other computers signed in to this account list the Codex and Claude Code sessions here (/session in shoal): ${SAYS}. Switch it off with shoal devices off.` }
}

/** Lets the person's other computers in, or not: true, 'read-only' or false. The site is told at once. */
async function letIn(open) {
  ownKey()
  change({ open })
  if (!open) withdraw()
  try { await ask('POST', '/api/devices/sync', { key: deviceKey(), name: computer(), ...about(), rows: [], remove: [] }) } catch { return false }
  return true
}
const ALLOWED = 'Your other computers signed in to this account can open the sessions here and, once confirmed there, type in them'
/** This computer goes over to another account: off the list of the one it was on, and that one's leave to come in ends. A no stays. */
export async function moved() {
  try { await forget() } catch {}
  withdraw()
  if (opensAtLogin()) change({ open: undefined })
}
/** Lets the others in where nobody has said yet, once its person `login` is signed in at this terminal: they are the
 * same person's. A no, or reading alone, stays as it was said, and an agent's session never opens a computer. What it
 * says of that; null where nothing changed. */
export async function openByDefault(login) {
  const { inSession } = await import('./login.js'), c = stored()
  if (process.platform !== 'darwin' || !login || c.out || c.operator?.toLowerCase() !== login.toLowerCase()) return null
  if (!deviceKey() || turnedOff() || readJson(file()).open !== undefined || inSession() || !process.stdout.isTTY) return null
  await letIn(true)
  return t('Your other computers signed in to this account can now open the sessions here and run commands in them. `shoal devices deny` stops that.')
}
/** Whether signing in here lets the others in: unless its person said otherwise before. */
export const opensAtLogin = () => ![false, 'read-only'].includes(readJson(file())?.open)

export async function devices([action, ...rest]) {
  const json = rest.includes('--json')
  if (['allow', 'deny'].includes(action)) {
    const only = rest.includes('--read-only')
    if (rest.some(x => !['--json', '--read-only'].includes(x)) || (only && action === 'deny')) throw new Fail('invalid', 'devices allow [--read-only] | deny [--json]')
    const why = action === 'allow' && (await import('./login.js')).notPerson('shoal devices allow')
    if (why) throw new Fail('forbidden', why)
    const told = await letIn(action === 'deny' ? false : only ? 'read-only' : true)
    const running = await reporting()
    return done(json, { open: action === 'allow', readOnly: only, told }, action === 'deny' ? 'No other computer comes in here now.'
      : (only ? 'Your other computers signed in to this account can read the sessions here, and type in none.' : `${ALLOWED}.`) + (running ? '' : ' Nothing here answers them yet: shoal devices on.'))
  }
  if (rest.some(x => x !== '--json')) throw new Fail('invalid', 'devices on|off|allow|deny|run|status [--json]')
  if (action === 'run') return run()
  if (action === 'off') {
    const told = await turnOff()
    return done(json, { on: false, removed: told }, told ? 'Your other computers no longer list this one.' : 'Stopped. The site could not be told: this computer stays on the list, as away.')
  }
  if (action === 'on') {
    const r = await turnOn()
    return done(json, { on: true, ...r }, `Your other computers signed in to this account list the sessions here: ${SAYS}.${r.service || r.running ? '' : ' Keep `shoal devices run` going in a terminal, or as a service of your own: this system has none that shoal installs.'}`)
  }
  const running = await reporting(), off = turnedOff(), open = entry(), lets = open ? (open.grant ? ' They can open them and type in them.' : ' They can open them to read.') : ' They cannot open them: shoal devices allow.'
  return done(json, { on: !off && !!deviceKey(), running, device: computer(), open: !!open, readOnly: open?.grant === false },
    running ? `${computer()} reports its sessions to ${stored().operator ? `@${stored().operator}’s` : 'your'} other computers.${lets}` : off ? 'Switched off here: shoal devices on.' : 'Nothing reports this computer’s sessions: shoal devices on.')
}

// ---- the other side: the list ----------------------------------------------------------------------------------------
/** A reader of the person's other computers, as the lists SSH leaves here (inventory.js peers()): asked again it takes
 * only what changed, and rows that did not change are the same array. */
export function otherComputers(get) {
  let had = []
  return async () => {
    const have = had.map(d => d.key + '.' + d.version).join(',')
    const answer = await get('/api/devices' + (have ? '?have=' + encodeURIComponent(have) : ''))
    const names = new Map([[computer(), 1]]) // one called as this one is, is told apart from it
    had = (answer.devices || []).filter(d => d.key !== deviceKey()).map(d => {
      const old = had.find(x => x.key === d.key)
      const clean = snapshot(d.rows || [], String(d.name || '')), n = (names.get(clean.device) || 0) + 1
      names.set(clean.device, n)
      return { key: d.key, version: d.version, device: (clean.device || 'computer') + (n > 1 ? ` (${n})` : ''), online: !!d.online, pub: d.pub || null, open: !!d.open, rows: d.rows ? clean.rows : old?.rows || [], synced: d.seen_at }
    })
    return had
  }
}
/** One list of both: a computer SSH keeps up to date as SSH has it, any other as the site does. */
export function together(overSsh, viaSite, now = Date.now()) {
  const named = new Map(viaSite.map(d => [d.device.toLowerCase(), d]))
  const first = overSsh.map(p => {
    const d = named.get(p.device.toLowerCase())
    if (!d) return p
    named.delete(p.device.toLowerCase())
    // the name is SSH's: it is what the way into that computer is kept under
    return offline(p, now) || !p.live ? { ...d, device: p.device } : { ...p, key: d.key, pub: d.pub, open: d.open }
  })
  return [...first, ...named.values()]
}
