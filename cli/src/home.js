// What Shoal keeps on this computer, and which site it speaks to.
//
// The layout is the one the site's earlier kit (shoal.py, kit 9) wrote, so a computer it signed in goes on with no
// new approval: ~/.shoal/agent.<host>.json says who each client is here, ~/.config/<host>/<agent>.json holds each agent's
// key (this user alone may read it), ~/.shoal/run/ one small file a session. What is new is ~/.shoal/config.json (the
// site this computer uses, where the kit had it written into itself) and the CLI's own copy under ~/.shoal/cli/.
import { createHash } from 'node:crypto'
import { closeSync, existsSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { homedir, tmpdir, userInfo } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

export const WINDOWS = process.platform === 'win32'
/** Linux in WSL: a Linux computer of its own, whose PATH also holds the Windows side's programs (/mnt/c/…). */
export const WSL = process.platform === 'linux' && !!(process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP)
export const HOME = homedir() // on Windows from USERPROFILE: HOME there is Git Bash's, and may be written /c/Users/…
export const DIR = process.env.SHOAL_HOME || join(HOME, '.shoal')
export const RUN = join(DIR, 'run')
export const KIT = '11' // the protocol this CLI speaks with the site (reports, briefs, asks, a line about the work): the kit's number for it
export const DEFAULT_SITE = 'https://shoal.club'
export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

// What the Git Bash launcher (install.js) says before it starts this command: whether its output is a terminal (Git
// Bash's own window, MinTTY, shows Node a pipe), and that it kept Git Bash from rewriting words that look like paths
// (`shoal get /`). Read once, and kept from what this command starts in turn.
export const SHELL_TTY = process.env.SHOAL_SH_TTY === '1'
if (process.env.SHOAL_SH_PATHCONV === 'off') { delete process.env.MSYS_NO_PATHCONV; delete process.env.MSYS2_ARG_CONV_EXCL }
delete process.env.SHOAL_SH_TTY
delete process.env.SHOAL_SH_PATHCONV

/** A file's text, or "" when it can't be read. A UTF-8 mark at the start (Notepad's) is read past. */
export const read = p => { try { return readFileSync(p, 'utf8').replace(/^\ufeff/, '') } catch { return '' } }
/** A file's JSON, or null. */
export const readJson = p => { try { return JSON.parse(read(p)) } catch { return null } }

/** A text a person or an agent wrote into a file, whatever wrote it: UTF-8 with or without its mark, or UTF-16 with its
 * mark (what Windows PowerShell 5.1's `>` and Out-File write). Throws when the file can't be read. */
export function readText(p) {
  const b = readFileSync(p)
  if (b[0] === 0xff && b[1] === 0xfe) return b.subarray(2).toString('utf16le')
  if (b[0] === 0xfe && b[1] === 0xff) return Buffer.from(b.subarray(2)).swap16().toString('utf16le')
  return b.toString('utf8').replace(/^\ufeff/, '')
}

const sleep = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms)
/** Do what Windows refuses for a moment while another program has the file open (Defender scanning what was just
 * written, an editor, the indexer): tried again for up to three seconds there. */
export function patiently(f) {
  for (let i = 0; ; i++) {
    try { return f() } catch (e) {
      if (!WINDOWS || !['EPERM', 'EBUSY', 'EACCES'].includes(e.code) || i >= 30) throw e
      sleep(100)
    }
  }
}

/** Write a file whole or not at all: beside its place, then moved there. */
export function write(p, text, mode) {
  mkdirSync(dirname(p), { recursive: true })
  const tmp = `${p}.${process.pid}.tmp`
  writeFileSync(tmp, text, mode ? { mode } : undefined)
  try { patiently(() => renameSync(tmp, p)) } catch (e) { gone(tmp); throw e }
}
export const save = (p, obj) => write(p, JSON.stringify(obj, null, 2) + '\n')

/** Write what only this user may read (a key, a request's secret): unreadable to others from its first byte. On
 * Windows the mode is not kept: there the user's own folder is what keeps others out. */
export function keep(p, obj) {
  mkdirSync(dirname(p), { recursive: true, mode: 0o700 })
  const tmp = `${p}.${process.pid}.tmp`
  const fd = openSync(tmp, 'w', 0o600)
  try { writeSync(fd, JSON.stringify(obj)) } finally { closeSync(fd) }
  try { patiently(() => renameSync(tmp, p)) } catch (e) { gone(tmp); throw e }
}
export const gone = p => { try { unlinkSync(p) } catch {} }
/** Take a file or folder away as far as can be, tried again while Windows holds it open. A folder of this command's
 * own that stays behind is never the reason a command that did its work fails. */
export const remove = p => { try { rmSync(p, { recursive: true, force: true, maxRetries: WINDOWS ? 10 : 0, retryDelay: 100 }) } catch {} }
export const age = p => { try { return Date.now() - statSync(p).mtimeMs } catch { return Infinity } }

// ---- the site --------------------------------------------------------------------------------------------------------
const CONFIG = join(DIR, 'config.json')
const clean = s => String(s).trim().replace(/\/+$/, '')

/** A site's address as this computer keeps it: an http or https origin and nothing more (no path, query, user or
 * fragment). It goes into every request, every page opened and every clone, so anything else is refused. */
export function origin(s) {
  let u = null
  try { u = new URL(clean(s)) } catch {}
  if (!u || !/^https?:$/.test(u.protocol) || u.username || u.password || u.pathname !== '/' || u.search || u.hash) throw new Exit(`${String(s).trim() || 'That'} is not a site's address: give it as https://<host> (http:// for one on this computer).`)
  return u.origin
}

/** The site this computer uses: --site (cli.js puts it in SHOAL_SITE), then what login saved, then the site an earlier
 * kit was written for, then shoal.club. */
export function site() {
  if (process.env.SHOAL_SITE) return clean(process.env.SHOAL_SITE)
  const c = readJson(CONFIG)
  if (c?.site) return clean(c.site)
  const kit = /^SITE = "([^"]+)"/m.exec(read(join(DIR, 'shoal.py')))
  return kit && kit[1] !== '__SITE__' ? clean(kit[1]) : DEFAULT_SITE
}
export const useSite = s => save(CONFIG, { ...(readJson(CONFIG) || {}), site: origin(s) })
export const host = () => new URL(site()).host
// A local site's port follows a colon, which Windows takes as the start of a stream's name in a file name.
export const slug = () => (WINDOWS ? host().replace(':', '_') : host())

export const confFile = () => join(DIR, `agent.${slug()}.json`)
export const askedFile = () => join(DIR, `connect.${slug()}.json`)
export const keyDir = () => join(HOME, '.config', slug())
export const keyFile = name => join(keyDir(), `${name}.json`)

// ---- who this computer is on the site -------------------------------------------------------------------------------
// The variables a client sets in what it runs, so that a command knows whose session it is in.
export const ENV = [['CODEX_THREAD_ID', 'codex'], ['GEMINI_CLI', 'gemini-cli'], ['CURSOR_AGENT', 'cursor'], ['OPENCODE_CLIENT', 'opencode'], ['CLAUDECODE', 'claude-code']]

/** {device, operator, agents: {client: login}, skipped, hooks, writes, out} as login left it. */
export const stored = () => readJson(confFile()) || {}

/** The agent a command speaks as: the one of the client it runs in (a hook names its client), else the first. */
export function me() {
  const c = stored()
  const agents = c.agents || {}
  const said = process.env.SHOAL_CLIENT
  const client = agents[said] ? said : ENV.find(([v, k]) => process.env[v] && agents[k])?.[1] || Object.keys(agents)[0]
  return { ...c, client: client || '', name: client ? agents[client] : '' }
}

export function token(name = me().name) {
  const k = name && readJson(keyFile(name))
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
function runFile(name) {
  const there = [join(RUN, name), join(spare(false) || RUN, name)].filter(p => existsSync(p))
  return there.sort((a, b) => statSync(b).mtimeMs - statSync(a).mtimeMs)[0] || join(RUN, name)
}
/** Write a session's file where it can be: in the run folder, else in its stand-in. Never an error: a command run in a
 * sandbox has told the site already, and a hook's work goes on. */
export function keepRun(p, obj) {
  for (const dir of [() => RUN, spare]) {
    try { const d = dir(); if (d) return save(join(d, basename(p)), obj) } catch {}
  }
}
export const mark = session => runFile(markName(session) + '.json')
export const taskMark = session => runFile(markName(session) + '.task')
/** The session a command typed in a client belongs to: the one the client names, else "self". */
export const own = () => sid(process.env.CODEX_THREAD_ID || process.env.CLAUDE_CODE_SESSION_ID || '') || 'self'
/** `owner/repo 12` is `owner/repo#12`: a bare # keeps a command in Codex's sandbox (it may be glob syntax). */
export const taskWords = args => (/^[\w.-]+\/[\w.-]+$/.test(args[0] || '') && /^[1-9]\d*$/.test(args[1] || '') ? [`${args[0]}#${args[1]}`, ...args.slice(2)] : args)

/** What was piped in: nothing where it is a terminal. Windows PowerShell writes UTF-16 to what it starts where its output
 * encoding says so: a mark at the start says it, and so does a zero byte, which UTF-8 text never has. */
export async function stdin() {
  if (process.stdin.isTTY) return ''
  const chunks = []
  for await (const chunk of process.stdin) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)))
  const b = Buffer.concat(chunks)
  const mark = b[0] === 0xff && b[1] === 0xfe
  return mark || b.subarray(0, 64).includes(0) ? b.subarray(mark ? 2 : 0).toString('utf16le').replace(/^\ufeff/, '') : b.toString('utf8').replace(/^\ufeff/, '')
}

// ---- what the command installs runs ---------------------------------------------------------------------------------
const PACKAGE = fileURLToPath(new URL('..', import.meta.url))
/** The script `shoal` runs and hooks start: this version's copy in ~/.shoal/cli, or this package where SHOAL_CLI_LINK
 * says to run it in place (from a checkout). */
export const SCRIPT = join(process.env.SHOAL_CLI_LINK ? PACKAGE : join(DIR, 'cli', VERSION), 'bin', 'shoal.js')

/** The Node.js what this command installs starts (its launchers, Windows hooks, the shoal:// handler): the one running
 * now, by a path that outlives the terminal it runs in (fnm gives each shell a link of its own, removed with it). */
export function nodePath() {
  const p = process.execPath
  if (!/[\\/]fnm_multishells[\\/]/i.test(p)) return p
  try { return realpathSync(p) } catch { return p }
}

/** Whether this command runs in its person's own user folder: not a test's, and not a second SHOAL_HOME. Only then does
 * it touch what the whole computer shares: a folder on the PATH, the user's registry, the shoal:// handler. */
export function ownHome() {
  if (process.env.SHOAL_HOME) return false
  const real = p => { try { return realpathSync(p) } catch { return p } }
  const [a, b] = [real(userInfo().homedir), real(HOME)]
  return WINDOWS ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** A path as its person writes it. */
export const near = p => (p.startsWith(HOME) ? '~' + p.slice(HOME.length) : p)
export const exists = existsSync
