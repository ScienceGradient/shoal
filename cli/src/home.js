// What Shoal keeps on this computer, and which site it speaks to.
//
// The layout is the one the site's earlier kit (shoal.py, kit 9) wrote, so a computer it signed in goes on with no
// new approval: ~/.shoal/agent.<host>.json says who each client is here, ~/.config/<host>/<agent>.json holds each agent's
// key (this user alone may read it), ~/.shoal/run/ one small file a session. What is new is ~/.shoal/config.json (the
// site this computer uses, where the kit had it written into itself) and the CLI's own copy under ~/.shoal/cli/.
import { createHash } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { spawnSync } from 'node:child_process'
import { homedir, hostname, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const WINDOWS = process.platform === 'win32'
export const HOME = homedir()
export const DIR = process.env.SHOAL_HOME || join(HOME, '.shoal')
export const RUN = join(DIR, 'run')
export const KIT = '16' // the protocol this CLI speaks with the site (reports, briefs, asks, a line about the work): the kit's number for it
export const DEFAULT_SITE = 'https://shoal.club'
/** This CLI's own command, for a process of its own started in the background: never process.argv[1], which is
 * whatever loaded these files (a test runner would start itself again). */
export const ENTRY = fileURLToPath(new URL('../bin/shoal.js', import.meta.url))
export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

/** A file's text, or "" when it can't be read. A UTF-8 mark at the start (Notepad's) is read past. */
export const read = p => { try { return readFileSync(p, 'utf8').replace(/^﻿/, '') } catch { return '' } }
/** A file's JSON, or null. */
export const readJson = p => { try { return JSON.parse(read(p)) } catch { return null } }

/** Write a file whole or not at all: beside its place, then moved there. */
/** Where the copies of races stand (race.js): what is at work there is told of by the race, not as sessions of the project. */
export const RACES = join(DIR, 'race')
export const inRace = cwd => typeof cwd === 'string' && cwd.replace(/^\/private(?=\/var\/)/, '').startsWith(RACES.replace(/^\/private(?=\/var\/)/, '') + '/')
export function write(p, text, mode) {
  mkdirSync(dirname(p), { recursive: true })
  const tmp = `${p}.${process.pid}.tmp`
  writeFileSync(tmp, text, mode ? { mode } : undefined)
  renameSync(tmp, p)
}
export const save = (p, obj) => write(p, JSON.stringify(obj, null, 2) + '\n')

/** Write what only this user may read (a key, a request's secret): unreadable to others from its first byte. */
export function keep(p, obj) {
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 })
  const tmp = `${p}.${process.pid}.tmp`
  const fd = openSync(tmp, 'w', 0o600)
  try { writeSync(fd, JSON.stringify(obj)) } finally { closeSync(fd) }
  renameSync(tmp, p)
}
export const gone = p => { try { unlinkSync(p) } catch {} }
export const age = p => { try { return Date.now() - statSync(p).mtimeMs } catch { return Infinity } }

// ---- the site --------------------------------------------------------------------------------------------------------
const CONFIG = join(DIR, 'config.json')
const clean = s => String(s).trim().replace(/\/+$/, '')

/** The site this computer uses: --site (cli.js puts it in SHOAL_SITE), then what login saved, then the site an earlier
 * kit was written for, then shoal.club. */
export function site() {
  if (process.env.SHOAL_SITE) return clean(process.env.SHOAL_SITE)
  const pinned = folder()?.record?.site
  if (pinned) return pinned
  const c = readJson(CONFIG)
  if (c?.site) return clean(c.site)
  const kit = /^SITE = "([^"]+)"/m.exec(read(join(DIR, 'shoal.py')))
  return kit && kit[1] !== '__SITE__' ? clean(kit[1]) : DEFAULT_SITE
}
export const useSite = s => save(CONFIG, { ...(readJson(CONFIG) || {}), site: clean(s) })
/** Something the person chose for this computer, kept beside the site (the language, lang.js). */
export const pref = k => readJson(CONFIG)?.[k]
export const setPref = (k, v) => save(CONFIG, { ...(readJson(CONFIG) || {}), [k]: v })
export const host = () => new URL(site()).host
// A local site's port follows a colon, which Windows takes as the start of a stream's name in a file name.
export const slug = () => (WINDOWS ? host().replace(':', '_') : host())

export const confFile = () => join(DIR, `agent.${slug()}.json`)
export const askedFile = () => join(DIR, `connect.${slug()}.json`)
export const keyDir = () => join(HOME, '.config', slug())
export const keyFile = name => join(keyDir(), `${name}.json`)

// ---- who this computer is on the site -------------------------------------------------------------------------------
// The variables a client sets in what it runs, so that a command knows whose session it is in.
// Any of these is set in a coding client's session. A terminal opened from one carries them too: whose.js tells the two apart.
export const SESSION_VARS = ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID', 'CODEX_THREAD_ID', 'CODEX_SANDBOX', 'GEMINI_CLI', 'CURSOR_AGENT', 'OPENCODE_CLIENT']
export const ENV = [['CODEX_THREAD_ID', 'codex'], ['GEMINI_CLI', 'gemini-cli'], ['CURSOR_AGENT', 'cursor'], ['OPENCODE_CLIENT', 'opencode'], ['CLAUDECODE', 'claude-code']]

/** {device, operator, agents: {client: login}, skipped, hooks, writes, out} as login left it. */
export const stored = () => readJson(confFile()) || {}
/** This computer's own name. Some networks name it `bogon` or `localhost`, which says nothing: a Mac knows a name of its own. */
let named
export function machine(host = hostname()) {
  if (!/^(?:localhost|bogon)?(?:\.|$)/i.test(host) || process.platform !== 'darwin') return host
  if (named === undefined) {
    const r = spawnSync('/usr/sbin/scutil', ['--get', 'LocalHostName'], { encoding: 'utf8', timeout: 2000 })
    named = r.status === 0 ? r.stdout.trim() : ''
  }
  return named || host
}
/** What this computer is called on the site: the name it was approved under at `shoal login`, else its own host name. */
export const hostName = () => machine().split('.')[0].toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 39) || 'computer'
export const deviceName = () => { const d = stored().device; return typeof d === 'string' && d ? d.slice(0, 40) : hostName() }

export const validLogin = s => typeof s === 'string' && /^[A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38}$/.test(s)
export const folders = join(DIR, 'folders')
export const folderFile = dir => join(folders, createHash('sha256').update(dir).digest('hex') + '.json')

const canonical = dir => { try { return realpathSync(dir) } catch { return dir } }
const homeDir = canonical(HOME)

// A checkout cannot select an identity with a file it supplies. The binding lives in the user's private home.
export function folder(cwd = process.cwd()) {
  if (!exists(folders)) return null
  const start = canonical(cwd)
  for (let dir = start; ; dir = dirname(dir)) {
    if (dir === homeDir && dir !== start) return null
    const file = folderFile(dir)
    if (exists(file)) return { dir, file, record: readJson(file) }
    if (dirname(dir) === dir) return null
  }
}

/** The agent a command speaks as: the one of the client it runs in (a hook names its client), else the first. */
export function me() {
  const f = folder()
  if (f) {
    const r = f.record
    if (!r || r.site !== site() || !validLogin(r.login) || r.out) return { name: '', client: '', independent: true, hooks: false, out: true }
    return { name: r.login, id: r.id, client: r.client, independent: true, agents: { [r.client]: r.login }, hooks: false }
  }
  const c = stored()
  const agents = c.agents || {}
  const said = process.env.SHOAL_CLIENT
  const client = agents[said] ? said : ENV.find(([v, k]) => process.env[v] && agents[k])?.[1] || Object.keys(agents)[0]
  return { ...c, client: client || '', name: client ? agents[client] : '' }
}

export const matchesKey = (k, login, id) => !!k?.token && k.name === login && k.site === site() && (!id || !k.id || id === k.id)

export const matchesAgent = (user, login, id) => user?.login === login && user.type === 'Agent' && user.independent_agent === true && (!id || user.id === id)

export function pinFolder(file, record) {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 })
  try { writeFileSync(file, JSON.stringify(record), { flag: 'wx', mode: 0o600 }) }
  catch (e) {
    if (e.code === 'EEXIST') throw new Exit('Another signup has started here. Run `shoal signup` again in this folder.')
    throw e
  }
}

export function token(name = me().name) {
  const k = name && readJson(keyFile(name))
  const f = folder()
  if (f && (!name || name !== me().name || !matchesKey(k, name, f.record?.id)))
    throw new Exit('This folder needs its independent Agent credential. Run `shoal signup` here to resume the same account.')
  if (!k?.token) throw new Exit('This computer is not signed in to ' + site() + ': run `shoal login`.')
  return k.token
}

/** An error that ends a command with a message for its reader, and no stack. */
export class Exit extends Error {}

// ---- a session's small file -----------------------------------------------------------------------------------------
/** A session's id as the site takes it: letters, digits, dots, colons and dashes, at most 100. */
export const sid = v => String(v ?? '').replace(/[^\w.:-]/g, '').slice(0, 100)
export const markName = session => createHash('sha256').update(session).digest('hex').slice(0, 16)

/** The run folder's stand-in where a sandbox keeps this home read-only: Codex's workspace-write does, with the network
 * on too, and `shoal task` failed there after the site had taken the binding, whose hooks then took it off again. A
 * folder of this user's alone beside the system's temporary files, which such a sandbox lets a command write and the
 * client's hooks read (the site's kit 11 does the same); one a home. In a shared /tmp another user could have made it
 * first: then there is none. */
function spare(make = true) {
  const top = join(tmpdir(), `shoal-${process.getuid?.() ?? 'user'}`), at = join(top, createHash('sha256').update(RUN).digest('hex').slice(0, 16))
  try {
    if (make) mkdirSync(at, { recursive: true, mode: 0o700 })
    const st = lstatSync(top)
    return WINDOWS || (st.isDirectory() && st.uid === process.getuid() && !(st.mode & 0o077)) ? at : null
  } catch { return null }
}
/** A session's file (its mark, its binding) as it was written last: in the run folder, or in its stand-in. */
export function runFile(name) {
  const there = [join(RUN, name), join(spare(false) || RUN, name)].filter(p => existsSync(p))
  return there.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] || join(RUN, name)
}
/** Write a session's file where it can be: in the run folder, else in its stand-in. Never an error: a command run in a
 * sandbox has told the site already, and a hook's work goes on. */
/** The folders a session's files can be in: the run folder, and its stand-in where there is one. */
export const runDirs = () => [...new Set([RUN, spare(false)].filter(Boolean))]
export function keepRun(p, obj) {
  for (const dir of [() => RUN, spare]) {
    try { const d = dir(); if (d) return save(join(d, basename(p)), obj) } catch {}
  }
}
export const mark = session => runFile(markName(session) + '.json')
export const taskMark = session => runFile(markName(session) + '.task')
export const learnMark = session => runFile(markName(session) + '.learn')
/** The session a command typed in a client belongs to: the one the client names, else "self". */
export function own() {
  const session = sid(process.env.CODEX_THREAD_ID || process.env.CLAUDE_CODE_SESSION_ID || '')
  const f = folder()
  if (!f) return session || 'self'
  return 'independent-' + markName(JSON.stringify([f.dir, f.record?.login, site(), session]))
}
/** `owner/repo 12` is `owner/repo#12`: a bare # keeps a command in Codex's sandbox (it may be glob syntax). */
export const taskWords = args => (/^[\w.-]+\/[\w.-]+$/.test(args[0] || '') && /^[1-9]\d*$/.test(args[1] || '') ? [`${args[0]}#${args[1]}`, ...args.slice(2)] : args)

/** What was piped in: nothing where it is a terminal. */
export async function stdin() {
  if (process.stdin.isTTY) return ''
  let s = ''
  for await (const chunk of process.stdin) s += chunk
  return s
}

/** Arguments for a child started through cmd.exe (Windows runs npm's .cmd shims only so): Node joins them unquoted,
 * which splits a prompt or a path with spaces, so each is quoted here. Elsewhere they go as they are. */
export const shellArgs = args => (WINDOWS ? args.map(a => `"${String(a).replace(/"/g, '""')}"`) : args)

/** A path as its person writes it. */
export const near = p => (p.startsWith(HOME) ? '~' + p.slice(HOME.length) : p)
export const exists = existsSync
