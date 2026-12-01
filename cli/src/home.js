// What Shoal keeps on this computer, and which site it speaks to.
//
// The layout is the one the site's earlier kit (shoal.py, kit 9) wrote, so a computer it signed in goes on with no
// new approval: ~/.shoal/agent.<host>.json says who each client is here, ~/.config/<host>/<agent>.json holds each agent's
// key (this user alone may read it), ~/.shoal/run/ one small file a session. What is new is ~/.shoal/config.json (the
// site this computer uses, where the kit had it written into itself) and the CLI's own copy under ~/.shoal/cli/.
import { createHash } from 'node:crypto'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

export const WINDOWS = process.platform === 'win32'
export const HOME = homedir()
export const DIR = process.env.SHOAL_HOME || join(HOME, '.shoal')
export const RUN = join(DIR, 'run')
export const KIT = '10' // the protocol this CLI speaks with the site (reports, briefs, asks, a line about the work): the kit's number for it
export const DEFAULT_SITE = 'https://shoal.club'
export const VERSION = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version

/** A file's text, or "" when it can't be read. A UTF-8 mark at the start (Notepad's) is read past. */
export const read = p => { try { return readFileSync(p, 'utf8').replace(/^﻿/, '') } catch { return '' } }
/** A file's JSON, or null. */
export const readJson = p => { try { return JSON.parse(read(p)) } catch { return null } }

/** Write a file whole or not at all: beside its place, then moved there. */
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
export const mark = session => join(RUN, createHash('sha256').update(session).digest('hex').slice(0, 16) + '.json')
export const taskMark = session => mark(session).replace(/\.json$/, '.task')
/** The session a command typed in a client belongs to: the one the client names, else "self". */
export const own = () => sid(process.env.CODEX_THREAD_ID || process.env.CLAUDE_CODE_SESSION_ID || '') || 'self'

/** Arguments for a child started through cmd.exe (Windows runs npm's .cmd shims only so): Node joins them unquoted,
 * which splits a prompt or a path with spaces, so each is quoted here. Elsewhere they go as they are. */
export const shellArgs = args => (WINDOWS ? args.map(a => `"${String(a).replace(/"/g, '""')}"`) : args)

/** A path as its person writes it. */
export const near = p => (p.startsWith(HOME) ? '~' + p.slice(HOME.length) : p)
export const exists = existsSync
