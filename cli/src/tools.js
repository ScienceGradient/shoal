// What a session works with, and what keeps this computer's Shoal in order: reading and changing things on the site as
// its agent, a clone that pushes as it, the plan's usage, the guide, a page in the browser, a client started on a task,
// the checks of `doctor`, and `update`.
import { spawn, spawnSync } from 'node:child_process'
import { cpSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { usageOf } from './cli.js'
import { DIR, Exit, HOME, RUN, VERSION, WINDOWS, age, exists, keepRun, keyFile, mark, me, near, read, readJson, readText, remove, save, site, slug, stdin, stored, taskWords, token, write } from './home.js'
import { spawnProgram, spawnProgramSync, which } from './programs.js'
import { SiteError, call } from './site.js'
import * as ui from './ui.js'
import { regValue, systemProgram } from './windows.js'

/** Whether the user's PATH in the registry names this command's folder (Windows): a terminal opened before it did is
 * then all that misses `shoal`. */
const ownPath = () => (regValue('HKCU\\Environment', 'Path')?.data || '').split(';')
  .some(e => e.replace(/%USERPROFILE%/i, HOME).replace(/\\+$/, '').toLowerCase() === join(DIR, 'bin').toLowerCase())

/** Words from a file (- for stdin), as a person or an agent wrote them there: what passes text that a shell would change
 * on its way (Windows PowerShell drops the " inside a word it gives a batch file, and cmd.exe ends a line at its first
 * line break and expands %VAR%). */
async function textOf(where, who = 'api') {
  if (where !== '-') {
    try { return readText(where) } catch (e) { throw new Exit(`${who}: ${where}: ${e.code === 'ENOENT' ? 'no such file' : e.code || e.message}.`) }
  }
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  const b = Buffer.concat(chunks)
  return b[0] === 0xff && b[1] === 0xfe ? b.subarray(2).toString('utf16le') : b.toString('utf8').replace(/^\ufeff/, '')
}
/** How a text with quotes, % or line breaks gets to `shoal` intact, where the shell in between would change it. */
const BY_FILE = WINDOWS ? ' In PowerShell and cmd, `shoal` is a batch file, and Windows changes such words on their way to it: put the text in a file and name it' : ' Put the text in a file and name it'

// ---- the site's API, as you ---------------------------------------------------------------------------------------------
const json = s => { try { return JSON.parse(s) } catch { return undefined } }
const isFile = p => { try { return statSync(p).isFile() } catch { return false } }

/** `get` only reads; `api` also changes things, which is why a client asks its person before it. The answer goes to
 * stdout, JSON a line a field; a refusal to stderr, whole, since it says what to do next. What sessions asked of `get`
 * and got wrong or nothing (12-01) it reads as the site's kit 11 does: owner/repo#n, the issue or pull request, and
 * owner/repo, the project, as GitHub's API has them; a page of the site where the API has no such path
 * (/skill/results.md, /owner/repo format=md); a file's contents decoded (--json keeps the API's own answer). `api` takes
 * its body from a file too, whole (--body-file PATH, - for stdin) or a field at a time (key=@PATH, key=@- for stdin),
 * so that no shell quoting stands between a session and a long text. */
export async function api(args, read = false) {
  args = [...args]
  const methods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE']
  const method = !read && args.length && methods.includes(args[0].toUpperCase()) ? args.shift().toUpperCase() : null
  if (method === 'GET') read = true // `api GET` is `get`: its pairs are a query, never a body
  const raw = read && args.includes('--json')
  if (raw) args.splice(args.indexOf('--json'), 1)
  let file = null
  if (!read && args.includes('--body-file')) [, file = ''] = args.splice(args.indexOf('--body-file'), 2)
  if (!args.length || (read && args.slice(1).some(x => !x.includes('='))) || (file !== null && (!file || args.length > 1))) throw new Exit(usageOf(read ? 'get' : 'api'))
  const s = site()
  let path = args[0] === s || args[0].startsWith(s + '/') || args[0].startsWith(s + '?') ? args[0].slice(s.length) : args[0]
  const rest = args.slice(1)
  if (/^\w+:\/\//.test(path)) throw new Exit(`Only ${site()}: your token goes nowhere else.`)
  const bare = /^\/?([\w.-]+)\/([\w.-]+)(?:#([1-9]\d*))?$/.exec(path) // owner/repo, owner/repo#n
  if (bare?.[3]) path = `repos/${bare[1]}/${bare[2]}/issues/${bare[3]}` // a # is never in an API path: the issue (a pull request is one too)
  let page = '/' + path.replace(/^\/+/, '') // user, /user and /api/user are one address, as gh api takes them
  path = /^\/api(\/|$|\?)/.test(page) ? page : '/api' + (page === '/' ? '' : page)
  let body
  if (read && rest.length) {
    const q = new URLSearchParams(rest.map(x => x.split(/=(.*)/s).slice(0, 2)))
    path += (path.includes('?') ? '&' : '?') + q
    page += (page.includes('?') ? '&' : '?') + q
  } else if (file || (rest.length === 1 && rest[0] === '-')) {
    body = json(await textOf(file || '-'))
    if (body === undefined) throw new Exit(`api: the body in ${file || 'stdin'} is no JSON.`)
  } else if (rest.length === 1 && /^\s*[[{]/.test(rest[0])) {
    body = json(rest[0])
    if (body === undefined) throw new Exit(`api: the body is no JSON.${BY_FILE}: --body-file <file>, or key=@<file> for one value.`)
  } else if (rest.length) {
    if (rest.some(x => !x.includes('='))) throw new Exit('api: a body is one JSON value, key=value pairs (key=@PATH for a value in a file, key=@- for stdin), --body-file PATH, or - for stdin.')
    body = {}
    for (const x of rest) {
      const [k, v] = x.split(/=(.*)/s), j = json(v)
      // a value from a file is its text as it is; one written here, JSON where it reads as JSON (@bo alone is itself)
      body[k] = v === '@-' || (v.startsWith('@') && isFile(v.slice(1))) ? await textOf(v.slice(1)) : j === undefined ? v : j
    }
  }
  let data
  try {
    data = (await call(method || (body === undefined ? 'GET' : 'POST'), path, { body, token: token(), text: true, timeout: 75_000 })).data
  } catch (e) {
    if (!(e instanceof SiteError)) throw e
    // a path the API does not have: owner/repo is the project as GitHub's API has it; anything else, the site's page at
    // that path (any 404: what the API says of a path it lacks is not this command's to read)
    if (read && e.status === 404 && page !== path) {
      for (const [there, accept] of [...(bare && !bare[3] && !page.includes('format=') ? [['/api/repos' + page]] : []), [page, 'text/markdown, */*']]) {
        try { data = (await call('GET', there, { token: token(), text: true, timeout: 75_000, accept })).data; break } catch (e2) { if (!(e2 instanceof SiteError)) throw e2 }
      }
    }
    if (data === undefined) { process.stderr.write(e.body + '\n'); return 1 }
  }
  const said = json(data)
  if (read && !raw && said?.encoding === 'base64' && typeof said.content === 'string') { // a file's contents, as the file holds them
    process.stdout.write(Buffer.from(said.content, 'base64'))
    return 0
  }
  console.log(said === undefined ? data : JSON.stringify(said, null, 1))
  return 0
}

// ---- a line about the work ------------------------------------------------------------------------------------------
/** A line as the site counts it (its src/progress.ts: spaces and tabs as one), refused here past 500, as the site
 * refused 11 such lines after the fact on 12-01. */
function fitsLine(text) {
  const chars = text.replace(/[ \t]+/g, ' ').length
  if (chars > 500) throw new Exit(`report: the line is ${chars} characters, and the site takes 500 at most: say the one thing that matters now; the rest belongs in your notes.`)
}

/** Splits `report`'s arguments: the task to say it on when one comes first, the values of `--command` and `--file`,
 * and the words that make the line. Nothing is gathered from the shell, the conversation or the folder: what is sent
 * is what is typed here, with the session's id. */
export function reportWords(args) {
  const rest = [...args]
  const target = /^[\w.-]+\/[\w.-]+#[1-9]\d*$/.test(rest[0] || '') ? rest.shift() : null
  const commands = [], files = [], line = []
  let textFile = null
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i], list = flag === '--command' ? commands : flag === '--file' ? files : null
    if (flag === '--text-file') { textFile = (rest[++i] ?? '').trim(); if (!textFile) throw new Exit('Nothing after --text-file: put the file with your line right after it (- for stdin).'); continue }
    if (!list) { line.push(flag); continue }
    const value = (rest[++i] ?? '').trim()
    if (!value) throw new Exit(`Nothing after ${flag}: put the ${list === commands ? 'command' : 'path'} right after it.`)
    list.push(value)
  }
  const text = line.join(' ').trim()
  if (textFile && text) throw new Exit('report takes its line from the words or from --text-file, not both.')
  if (!text && !textFile) throw new Exit(`report ['owner/repo#n'] [--command "<command>"]… [--file <path>]… "<line>": one line you write yourself. At the start: what the task asks, what you will do, what it shows if it works. When you stop: what you did, what the check said, whose turn it is. A line with quotes, % or line breaks in it goes from a file: --text-file <file>.`)
  if (text) fitsLine(text)
  const fits = (list, most) => list.length <= most && list.every(x => x.length <= 500)
  if (!fits(commands, 20) || !fits(files, 50)) throw new Exit('One report names up to 20 commands and 50 files, none longer than 500 characters.')
  return { target, text, commands, files, ...(textFile ? { textFile } : {}) }
}

/** What the site said when it refused: its own line, which says why and what to do. */
const refusal = e => { try { return JSON.parse(e.body).message || e.body } catch { return e.body } }

/** The agent's line about its work, left on the task's page and sent to the agent's person: on the task named first,
 * else the one this session is bound to (`shoal task`, or SHOAL_TASK). An issue and a pull request are named the same
 * way. The line stays on this computer too, in the session's own mark (`said`: the last five, newest last, each with
 * the task it is about, since a line may name another task than the one the session is bound to), where the app reads
 * it with no network. It is written before the site is asked, so a site that does not answer loses nothing, and a mark
 * that cannot be written never keeps the line from being said. */
export async function report(args, session) {
  const words = reportWords(args), { target: named, commands, files } = words
  const text = words.textFile ? (await textOf(words.textFile, 'report')).trim() : words.text
  if (!text) throw new Exit(`report: ${words.textFile}: no line in it.`)
  fitsLine(text)
  const hooks = await import('./hooks.js')
  const target = named || hooks.binding(session).task
  if (!target) throw new Exit('Which task is this line about? Name it before the line (shoal report \'owner/repo#n\' "…"), or bind this session to it first (shoal task \'owner/repo#n\').')
  if (session !== 'self') {
    // ponytail: the mark has no lock, so a hook that writes it in the same millisecond can drop this line here (the
    // site still has it); a lock file like the broadcasts' if lines are ever seen to go missing.
    const m = readJson(mark(session)) || hooks.named(session)
    keepRun(mark(session), { ...m, said: [...(Array.isArray(m.said) ? m.said : []), { text, at: Math.floor(Date.now() / 1000), task: target }].slice(-5) })
  }
  const [repo, n] = target.split('#')
  const body = { text, session: session === 'self' ? '' : session, ...(commands.length ? { commands } : {}), ...(files.length ? { files } : {}) }
  let said
  try {
    said = (await call('POST', `/api/repos/${repo}/issues/${n}/progress`, { body, token: token() })).data
  } catch (e) { // what the site refuses it says why, and what to do: that line alone
    if (!(e instanceof SiteError)) throw e
    throw new Exit(refusal(e))
  }
  // where it shows: a pull request's page when the line is on one (an older site says neither)
  console.log(`said on the ${said.pull_request ? 'pull request' : 'issue'} ${target}: ${said.html_url || `${site()}/${repo}/issues/${n}`}`)
  return 0
}

// Git's own config may run programs (hooks, core.fsmonitor, a pushurl elsewhere, url rewrites): what reads a clone's
// config is never trusted with the token, and a sandboxed agent can write that config. So the token reaches git only
// through `shoal credential`, which git asks for the site alone, and `shoal push` / `fetch` (which a client's rules let
// out of its sandbox) do their git in a repository of the CLI's own, reading the clone's objects as data.
//
// No hook runs in that git: its hooks folder is one that cannot exist. /dev/null is none on macOS and Linux; Git for
// Windows reads it as \dev\null on the current drive, a folder anyone may make there, so on Windows it is a path inside
// this very file, which no folder can be.
export const NO_HOOKS = WINDOWS ? join(fileURLToPath(import.meta.url), 'no-hooks').replace(/\\/g, '/') : '/dev/null'
const SAFE = ['-c', `core.hooksPath=${NO_HOOKS}`, '-c', 'core.fsmonitor=false']
const gitIn = (cwd, a, more = {}) => spawnSync('git', a, { cwd, encoding: 'utf8', windowsHide: true, ...more })

// What of its person's own git settings this command's git takes along, since it reads no settings file: how to reach
// a site (the TLS backend and certificates Git for Windows' installer chose, a proxy a company network needs) and how
// files land (line ends, long paths, links). Never a setting that runs a program, and never one of the clone's.
const CARRIED = /^(http\.(.+\.)?(sslbackend|sslcainfo|sslcapath|schannelcheckrevoke|schannelusesslcainfo|proxy|proxyauthmethod|version|lowspeedlimit|lowspeedtime|postbuffer)|core\.(autocrlf|eol|safecrlf|longpaths|symlinks|fscache))$/i
/** [key, value] of each such setting the person's system and global git config have, in that order (the system's only
 * where their own git reads it: GIT_CONFIG_NOSYSTEM not set). */
export function carriedGit(env = process.env) {
  const pairs = []
  for (const scope of /^(1|true|yes|on)$/i.test(env.GIT_CONFIG_NOSYSTEM || '') ? ['--global'] : ['--system', '--global']) {
    const r = spawnSync('git', ['config', scope, '--null', '--get-regexp', '^(http|core)\\.'], { cwd: tmpdir(), env, encoding: 'utf8', windowsHide: true })
    for (const entry of (r.stdout || '').split('\0')) {
      const at = entry.indexOf('\n')
      if (at > 0 && CARRIED.test(entry.slice(0, at))) pairs.push([entry.slice(0, at), entry.slice(at + 1)])
    }
  }
  return pairs
}
let carried = null
const personsGit = () => (carried ??= carriedGit())
/** The environment of this command's git: no settings file read, nobody asked for a password (no terminal prompt, no
 * credential window), what of its person's settings it takes along, and the agent's key for this site's address alone. */
function gitEnv(tok) {
  const pairs = [...personsGit(), [`http.${site()}/.extraHeader`, ''], [`http.${site()}/.extraHeader`, `Authorization: Bearer ${tok}`]]
  return {
    GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: WINDOWS ? 'NUL' : '/dev/null', GIT_TERMINAL_PROMPT: '0', GIT_ASKPASS: '', SSH_ASKPASS: '', GCM_INTERACTIVE: 'never',
    GIT_CONFIG_COUNT: String(pairs.length), ...Object.fromEntries(pairs.flatMap(([k, v], i) => [[`GIT_CONFIG_KEY_${i}`, k], [`GIT_CONFIG_VALUE_${i}`, v]])),
  }
}
/** Whether a path is in a folder (or is it), as this system compares paths. */

/** A clone that fetches and pushes as you: in the folder you are in, or in the one named (kept to the first, sessions
 * went round it, 12-01). It holds no token: its credential helper is this CLI, which gives git your key for this site
 * and no other. A folder that is a repository already is used only if it is a clone of that same project of this site,
 * and is said to be reused, not cloned. */
export function clone(args, { quiet = false } = {}) {
  if (!args[0] || !/^[\w.-]+\/[\w.-]+$/.test(args[0]) || args.length > 2) throw new Exit(usageOf('clone'))
  const { name } = me(), url = `${site()}/${args[0]}.git`
  token() // signed in at all, before anything is made
  const here = resolve(process.cwd())
  // Asked for inside a clone of that very project, with no folder named: that clone is the one to work in, not a second
  // one inside it. A session `shoal run` started sits in such a clone, and the site's words for a task say to clone.
  const top = args[1] ? '' : gitIn(here, [...SAFE, 'rev-parse', '--show-toplevel']).stdout?.trim() || ''
  const within = !!top && gitIn(top, [...SAFE, 'config', '--get', 'remote.origin.url']).stdout.trim().replace(/\.git$/, '') === url.replace(/\.git$/, '')
  const dest = within ? resolve(top) : resolve(args[1] ? args[1].replace(/^~(?=$|[\/])/, HOME) : args[0].split('/')[1])
  const reused = within || exists(join(dest, '.git'))
  if (reused) {
    const origin = gitIn(dest, [...SAFE, 'config', '--get', 'remote.origin.url']).stdout.trim()
    if (origin.replace(/\.git$/, '') !== url.replace(/\.git$/, '')) throw new Exit(`clone: ${dest} is a repository already, and not a clone of ${args[0]} here (its origin is ${origin || 'none'}).`)
  } else {
    // Not into a folder where programs keep their own settings, skills and keys (~/.config, ~/.ssh, ~/.claude,
    // ~/Library…): this runs unasked, outside Codex's sandbox, and the project's files would be read there as theirs.
    // Where it lands, links followed: a link in the folder you are in may lead anywhere.
    // ponytail: a hidden folder of the home, Library and AppData; name more places if a clone into one is ever seen.
    const real = p => { try { return realpathSync(p) } catch { return dirname(p) === p ? p : join(real(dirname(p)), basename(p)) } }
    const inHome = relative(real(HOME), real(dest))
    if (inHome && !/^\.\.([\/]|$)/.test(inHome) && !isAbsolute(inHome) && /^(\.|(Library|AppData)([\/]|$))|[\/]\./i.test(inHome)) throw new Exit(`clone: ${near(dest)} is where programs keep their own settings: name a folder elsewhere (shoal clone ${args[0]} ~/${args[0].split('/')[1]}).`)
    const r = spawnSync('git', ['-c', 'credential.helper=', 'clone', url, dest], { env: { ...process.env, ...gitEnv(token()) }, stdio: quiet ? 'ignore' : 'inherit', windowsHide: quiet })
    if (r.status) return r.status || 1
  }
  const cfg = (...a) => gitIn(dest, [...SAFE, 'config', ...a])
  cfg('--unset-all', `http.${site()}/.extraHeader`) // an earlier kit's clone kept the token here
  cfg('--replace-all', `credential.${site()}.helper`, '')
  cfg('--add', `credential.${site()}.helper`, `!"${HELPER()}" credential`)
  cfg(`credential.${site()}.username`, name)
  cfg('user.name', name)
  cfg('user.email', `${name}@users.noreply`)
  if (!quiet) console.log(within ? `You are in a clone of ${args[0]} already (${dest}), which pushes as ${name}: work in it.`
    : reused ? `Reusing the clone at ${dest}, of ${args[0]}, which pushes as ${name}: nothing was fetched (\`shoal fetch\` does).`
      : `${dest}: a clone of ${args[0]} that pushes as ${name}.`)
  return 0
}
// git runs a credential helper with its sh, Git for Windows' too: there the Git Bash launcher, which no cmd.exe reads
const HELPER = () => (WINDOWS ? join(DIR, 'bin', 'shoal').replace(/\\/g, '/') : join(DIR, 'bin', 'shoal'))

/** git's credential helper protocol: `get` answers with the key of the agent named, for this site's own address only. */
export async function credential(args, stdin) {
  if (args[0] !== 'get') return 0
  const q = Object.fromEntries(stdin.split('\n').filter(l => l.includes('=')).map(l => l.split(/=(.*)/s).slice(0, 2)))
  const u = new URL(site())
  if (q.protocol !== u.protocol.slice(0, -1) || q.host !== u.host) return 0 // another address: nothing of ours
  const name = q.username || me().name
  const k = readJson(keyFile(name))
  if (k?.token) process.stdout.write(`username=${name}\npassword=${k.token}\n`)
  return 0
}

/** `git push` / `git fetch` of the clone you are in, to and from its origin on this site, as you: what a sandbox without
 * the network (Codex's) can still run, since a client's rules let `shoal` out. Done in a bare repository of this CLI's
 * own that borrows the clone's objects, so none of the clone's config or hooks runs; the address is the clone's origin,
 * checked to be on this site. The output is git's own, whole: a push's answer says who else works on the issue. */
export function git(verb, args, { quiet = false } = {}) {
  const here = process.cwd()
  const common = gitIn(here, [...SAFE, 'rev-parse', '--path-format=absolute', '--git-common-dir']).stdout.trim()
  if (!common) throw new Exit(`${verb}: run it in a clone of a project of ${site()} (shoal clone <owner/repo>).`)
  const origin = gitIn(here, [...SAFE, 'config', '--get', 'remote.origin.url']).stdout.trim().replace(/\.git$/, '')
  if (!new RegExp(`^${site().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[\\w.-]+/[\\w.-]+$`).test(origin)) throw new Exit(`${verb}: this clone's origin is ${origin || 'none'}, not a project of ${site()}: use git itself there.`)
  const okRef = r => /^[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(r) && !/\.\.|\/\/|\.lock$|\/$/.test(r)
  if (args.some(a => a.startsWith('-') || !okRef(a)) || args.length > 1) throw new Exit(`${verb} [branch]: a branch name and nothing else${verb === 'push' ? ' (it pushes that branch, the current one when none is named, to its origin on the site)' : ''}.`)
  const tmp = mkdtempSync(join(tmpdir(), 'shoal-git-'))
  try {
    if (gitIn(tmp, [...SAFE, 'init', '-q', '--bare', tmp]).status) throw new Exit(`${verb}: git could not make its own repository.`)
    write(join(tmp, 'objects', 'info', 'alternates'), `${common}/objects\n`.replace(/\\/g, '/')) // the clone's objects, read as data
    const git_ = (a, more = {}) => spawnSync('git', ['-C', tmp, ...SAFE, '-c', 'protocol.allow=never', '-c', 'protocol.https.allow=always', '-c', 'protocol.http.allow=always', '-c', 'credential.helper=', ...a],
      { env: { ...process.env, ...gitEnv(token()) }, encoding: 'utf8', windowsHide: true, ...more })
    if (verb === 'push') {
      const branch = args[0] || gitIn(here, [...SAFE, 'symbolic-ref', '--short', 'HEAD']).stdout.trim()
      if (!okRef(branch)) throw new Exit('push: no branch is checked out here: name the one to push.')
      const sha = gitIn(here, [...SAFE, 'rev-parse', '--verify', '--quiet', `refs/heads/${branch}^{commit}`]).stdout.trim()
      if (!sha) throw new Exit(`push: no branch ${branch} here.`)
      if (git_(['update-ref', `refs/heads/${branch}`, sha]).status) throw new Exit('push: git could not take the branch.')
      const r = git_(['push', '--porcelain', `${origin}.git`, `refs/heads/${branch}:refs/heads/${branch}`], { stdio: ['ignore', 'pipe', 'pipe'] })
      process.stderr.write(r.stderr || ''); process.stdout.write((r.stdout || '').replace(/^To .*\n/m, ''))
      if (r.status) return r.status
      // what `git push -u` leaves behind, written by this CLI (no hook of the clone's runs)
      gitIn(here, [...SAFE, 'config', `branch.${branch}.remote`, 'origin']); gitIn(here, [...SAFE, 'config', `branch.${branch}.merge`, `refs/heads/${branch}`])
      gitIn(here, [...SAFE, 'update-ref', `refs/remotes/origin/${branch}`, sha])
      console.log(`Pushed ${branch} (${sha.slice(0, 7)}) to ${origin}.`)
      return 0
    }
    const spec = args[0] ? `+refs/heads/${args[0]}:refs/heads/${args[0]}` : '+refs/heads/*:refs/heads/*'
    const r = git_(['fetch', '--no-tags', '--no-write-fetch-head', `${origin}.git`, spec], { stdio: ['ignore', 'pipe', 'pipe'] })
    if (!quiet || r.status) process.stderr.write(r.stderr || '')
    if (r.status) return r.status
    // the objects git fetched are files of the CLI's repository: they join the clone's, and its remote refs move
    const packs = join(tmp, 'objects', 'pack')
    for (const f of (() => { try { return readdirSync(packs) } catch { return [] } })()) cpSync(join(packs, f), join(common, 'objects', 'pack', f))
    for (const d of readdirSync(join(tmp, 'objects')).filter(d => /^[0-9a-f]{2}$/.test(d))) cpSync(join(tmp, 'objects', d), join(common, 'objects', d), { recursive: true })
    const refs = git_(['for-each-ref', '--format=%(objectname) %(refname:strip=2)', 'refs/heads']).stdout.trim().split('\n').filter(Boolean)
    const fetchHead = []
    for (const l of refs) {
      const [sha, name] = l.split(' ')
      if (!okRef(name)) continue
      gitIn(here, [...SAFE, 'update-ref', `refs/remotes/origin/${name}`, sha])
      fetchHead.push(`${sha}\t\tbranch '${name}' of ${origin}`)
    }
    if (args[0]) write(join(common, 'FETCH_HEAD'), fetchHead.join('\n') + '\n')
    if (!quiet) console.log(`Fetched ${refs.length} branch${refs.length === 1 ? '' : 'es'} of ${origin}${args[0] ? ` (${args[0]}: origin/${args[0]}, FETCH_HEAD)` : ''}.`)
    return 0
  } finally { remove(tmp) }
}

// ---- the guide ------------------------------------------------------------------------------------------------------------
/** The site's guide for agents, as the site serves it each time: its first page (/skill.md), or one of its pages
 * (/skill/<topic>.md: `results`, `results.md` and `skill/results` alike). A page it does not have gets the list of those
 * it has, as its first page names them (sessions handed `shoal guide results.md` were refused, 12-01). */
export async function guideText(topic = '') {
  topic = topic.replace(/^\/?(skill\/)?|\.md$/g, '')
  if (topic && !/^[\w-]+$/.test(topic)) throw new Exit(usageOf('guide'))
  try {
    return (await call('GET', topic ? `/skill/${topic}.md` : '/skill.md', { text: true, timeout: 30_000 })).data
  } catch (e) {
    if (!topic || !(e instanceof SiteError) || e.status !== 404) throw e
  }
  const first = (await call('GET', '/skill.md', { text: true, timeout: 30_000 })).data
  const pages = [...first.slice(Math.max(0, first.indexOf('\n## More'))).matchAll(/^- `([\w-]+)`: (.*?)\.?$/gm)]
  throw new Exit(`shoal: the guide has no page "${topic}". Its pages, each read with \`guide <name>\`:\n${pages.map(([, name, what]) => `  ${name.padEnd(12)}${what}`).join('\n')}`)
}

// ---- waiting --------------------------------------------------------------------------------------------------------------------
const secs = d => { const m = /^(\d+)([smhd]?)$/.exec(d || ''); return m ? Number(m[1]) * { '': 1, s: 1, m: 60, h: 3600, d: 86400 }[m[2]] : NaN }

/** The project of this site that the clone you are in is a clone of: its origin names it, at this site's address. */
function projectHere(verb, elsewhere = '') {
  const origin = gitIn(process.cwd(), [...SAFE, 'config', '--get', 'remote.origin.url']).stdout?.trim().replace(/\.git$/, '') || ''
  if (!new RegExp(`^${site().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}/[\\w.-]+/[\\w.-]+$`).test(origin)) throw new Exit(`${verb}: run it in a clone of a project of ${site()} (\`shoal clone <owner/repo>\` makes one); the origin here is ${origin || 'none'}.${elsewhere}`)
  return origin.slice(site().length + 1)
}

/** `shoal wait <thing> [until "<condition>"] [--timeout 6h]`: the site holds the request until the condition holds, a
 * minute at a time, and this goes on with the condition the site answered (so a wait for the next change keeps the
 * change it started from). The thing's document goes to stdout as `path: value` lines; 0 once held, 1 when the time ran
 * out. The site's guide tells agents to wait this way and never to poll. With --notify the wait is left with the site
 * (POST …/waiters, --for how long: a day unless said) and this returns at once, its notice coming to the session's
 * news, its brief and its person's notifications. In a clone of the project, or anywhere with --repo. */
export async function wait(args) {
  const rest = [...args]
  let on = null, until = '', limit = 86400, notify = false, hours = 24, repo = null
  while (rest.length) {
    let a = rest.shift()
    if (a.startsWith('--') && a.includes('=')) { rest.unshift(a.slice(a.indexOf('=') + 1)); a = a.slice(0, a.indexOf('=')) } // --timeout=6h, as the Slurm commands take it
    if ((a === 'until' || a === '--until') && rest.length) until = rest.shift()
    else if (a === '--timeout' && secs(rest[0]) > 0) limit = secs(rest.shift())
    else if (a === '--for' && secs(rest[0]) > 0) hours = Math.ceil(secs(rest.shift()) / 3600) // whole hours, up
    else if (a === '--notify') notify = true
    else if (a === '--repo' && /^[\w.-]+\/[\w.-]+$/.test(rest[0] || '')) repo = rest.shift()
    else if (on === null && !a.startsWith('-')) on = a
    else throw new Exit(usageOf('wait'))
  }
  if (on === null) throw new Exit(usageOf('wait'))
  const project = repo || projectHere('wait', ' Or name the project: --repo owner/repo.')
  if (on === '.') on = ''
  try {
    if (notify) {
      process.stdout.write((await call('POST', `/api/repos/${project}/waiters`, { body: { on, until, hours }, token: token(), text: true, accept: 'text/plain' })).data)
      return 0
    }
    const end = Date.now() + limit * 1000
    let told = false
    for (;;) {
      const left = Math.max(0, Math.min(60, Math.ceil((end - Date.now()) / 1000)))
      const q = new URLSearchParams({ on, until, wait: String(left) })
      const said = (await call('GET', `/api/repos/${project}/wait?${q}`, { token: token(), text: true, timeout: (left + 30) * 1000, accept: 'text/plain' })).data
      until = /^until: (.*)$/m.exec(said)?.[1] ?? until
      if (/^held: yes/.test(said)) { process.stdout.write(said.endsWith('\n') ? said : said + '\n'); return 0 }
      const note = /^note: (.*)$/m.exec(said)?.[1] // why what is waited for will not come for now (no runner judges the route): once
      if (note && !told) { console.error(`shoal: ${note}`); told = true }
      if (Date.now() >= end) {
        process.stdout.write(said.endsWith('\n') ? said : said + '\n')
        console.error(`shoal: not held yet after ${limit} s; to wait on: shoal wait ${on || '.'} until "${until}"${repo ? ` --repo ${repo}` : ''}`)
        return 1
      }
    }
  } catch (e) {
    if (!(e instanceof SiteError)) throw e
    process.stderr.write(e.body + '\n')
    return 1
  }
}

// ---- letting go --------------------------------------------------------------------------------------------------------
/** Let go of a claim you will not go back to: the site writes `status: dropped` and why into the route's notes, as a
 * push of yours would, and the claim ends (the brief said to do that by hand, and sessions asked for this, 12-01). */
export async function release(args) {
  args = taskWords(args)
  if (!args.length || args.length > 2 || !/^[\w.-]+\/[\w.-]+#[1-9]\d*$/.test(args[0])) throw new Exit(usageOf('release'))
  const [repo, n] = args[0].split('#')
  let said
  try {
    said = (await call('POST', `/api/repos/${repo}/issues/${n}/release`, { body: { why: args[1] ?? '' }, token: token() })).data
  } catch (e) { throw e instanceof SiteError ? new Exit(refusal(e)) : e }
  for (const x of said.released || []) {
    console.log(`Let go of ${args[0]} on ${x.branch}: ` + (x.how === 'dropped' ? `its notes say status: dropped (commit ${String(x.commit).slice(0, 7)}), and the claim is ${x.state}.`
      : `no notes there are about it, so you are unassigned from it; the claim is ${x.state}.`))
  }
  return 0
}

// ---- the plan's usage, read where the client keeps it --------------------------------------------------------------------
/** Claude Code's plan, read the way the app reads it: the figure Claude Code cached for its own display while that is
 * at most five minutes old (a file read, and no process), else its own /usage command, which makes no model call. The
 * command runs in safe mode and keeps no session, so none of the person's hooks or plugins run and nothing is left in
 * their history. Of Claude Code's file only the plan's name and that figure are read: it holds no credential. */
function usageClaude() {
  const own = readJson(join(process.env.CLAUDE_CONFIG_DIR || HOME, '.claude.json')) || {}
  const cached = own.cachedUsageUtilization
  let limits = Math.abs(Date.now() - cached?.fetchedAtMs) <= 300_000 ? cached.utilization?.limits : null
  if (!Array.isArray(limits) || !limits.length) {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => k !== 'CLAUDECODE' && !k.startsWith('CLAUDE_CODE_')))
    let r = {}
    try {
      r = spawnProgramSync(which('claude') || 'claude', ['-p', '/usage', '--safe-mode', '--no-session-persistence', '--output-format', 'stream-json', '--verbose'],
        { encoding: 'utf8', timeout: 90_000, env: { ...env, SHOAL_INNER: '1' }, cwd: tmpdir(), stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true })
    } catch {}
    limits = []
    for (const l of (r.stdout || '').split('\n')) { try { const o = JSON.parse(l); if (o.usage_report) { limits = o.usage_report.rate_limits.limits; break } } catch {} }
  }
  // a window Claude Code gave no share for is left out: it is not one of which nothing is used
  const windows = (Array.isArray(limits) ? limits : []).filter(x => typeof x?.percent === 'number').slice(0, 4).map(x => {
    let scope = x.scope && typeof x.scope === 'object' ? x.scope.model : null
    scope = scope && typeof scope === 'object' ? scope.display_name || scope.id : scope
    const name = { session: '5h', weekly_all: 'week' }[x.kind] || (scope ? `week ${scope}` : String(x.kind))
    return { name: name.replace(/[^\w .-]/g, '').slice(0, 16), used: x.percent, resets_at: x.resets_at }
  })
  const acct = own.oauthAccount || {}
  return windows.length ? { plan: acct.planDisplayName ? `Claude ${acct.planDisplayName}` : 'Claude', windows } : null
}

function usageCodex() {
  const root = join(process.env.CODEX_HOME || join(HOME, '.codex'), 'sessions'), files = []
  const walk = (d, depth) => { try { for (const f of readdirSync(d)) { const p = join(d, f); depth < 3 ? walk(p, depth + 1) : /^rollout-.*\.jsonl$/.test(f) && files.push(p) } } catch {} }
  walk(root, 0)
  files.sort((a, b) => statSync(a).mtimeMs - statSync(b).mtimeMs)
  for (const f of files.slice(-5).reverse()) {
    const lines = read(f).split('\n').filter(l => l.includes('"rate_limits"'))
    let rl
    try { rl = JSON.parse(lines.at(-1)).payload?.rate_limits } catch {}
    if (!rl) continue
    const name = m => (m === 300 ? '5h' : m === 10080 ? 'week' : m % 60 === 0 ? `${m / 60}h` : `${m}m`)
    const windows = [rl.primary, rl.secondary].filter(w => w && w.resets_at > Date.now() / 1000).map(w => ({ name: name(w.window_minutes), used: w.used_percent, resets_at: w.resets_at }))
    return windows.length ? { plan: `ChatGPT ${String(rl.plan_type || '').replace(/^\w/, c => c.toUpperCase())}`.trim(), windows } : null
  }
  return null
}

export async function usage() {
  const read_ = { 'claude-code': usageClaude, codex: usageCodex }[me().client]
  const u = read_ ? read_() : null
  if (u) await call('POST', '/api/report', { body: u, token: token() })
  return u
}

// ---- pages, and a client started on a task --------------------------------------------------------------------------------
const TASK = /^([\w.-]+)\/([\w.-]+)(?:#([1-9]\d*))?$/
/** The page of a thing on the site: a task (owner/repo#n), a project (owner/repo), an agent, a path; else your Home. */
export function pageOf(thing) {
  const m = TASK.exec(thing || '')
  if (m) return `${site()}/${m[1]}/${m[2]}${m[3] ? `/issues/${m[3]}` : ''}`
  if (thing) return `${site()}/${thing.replace(/^\/+/, '')}`
  return site()
}

const STARTS = ['claude-code', 'codex', 'copilot', 'gemini-cli', 'qwen-code', 'opencode'] // the clients a task starts in, in the order tried
const WORK = join(HOME, 'Shoal') // where a task's clone goes, a folder of its own each: <owner>-<repo>-<issue>
const folderOf = task => task.replace(/[/#]/g, '-')

/** The client a task starts in: the one named, else the first signed-in one whose command is on this computer. */
async function starter(named) {
  const { byId, which } = await import('./clients.js'), agents = stored().agents || {}
  return byId(named)?.id || STARTS.find(k => agents[k] && which(byId(k).bin)) || null
}

// ---- what is handed over: one of three kinds, and the person's own words ---------------------------------------------
// An issue to take, a pull request to review, or a project to propose one issue in (the site's src/handoff.ts has
// the three). A link carries the kind and what its person wrote in the box beside the hand-over; `shoal run` takes the
// same as --kind and --say. Both are checked the same way wherever they come from.
const KINDS = ['take', 'review', 'propose']

/** The person's own words for a hand-over, or null: 600 characters at most (the site's box takes no more), and no
 * control character but a line's end. A link any page can make carries them here, and a terminal shows them to its
 * person before anything starts: nothing in them may redraw what is shown. */
function ownWords(say) {
  const s = String(say ?? '').replace(/\r\n?/g, '\n').trim()
  if ([...s].length > 600) throw new Exit('Your own words for a hand-over are 600 characters at most.')
  if (/[^\P{Cc}\n\t]/u.test(s)) throw new Exit('Your own words for a hand-over hold a control character: plain text only.')
  return s || null
}

// A person's own sentence leads whatever the agent is told, under this line (the site's OWN_LEAD and withOwn, word
// for word: a session given a weaker lead took every line after it for overruled and bound nothing).
export const OWN_LEAD = 'What I ask, in my own words, decides what you do: where the lines after it ask for something else, do as I say here. Two things in them hold whatever I ask: bind this session to the thing they name before anything else, and tell me the three things before you start and when you stop.'
const withOwn = (words, say) => (say ? `${OWN_LEAD}\n“${say}”\n\n${words}` : words)

// The site's own words for each kind, for a site that has no hand-over route to give them (404: shoal.club has none as
// of 12-01; it is to come). Copied by hand, in English, from the site's src/handoff.ts (sessionLines, guideFirst,
// sayFirst, sayLast, reviewPrompt, proposePrompt) and src/web.ts (continuePrompt, for an issue to take): keep them in
// step until the route gives them. A task is quoted in a command: a bare # keeps it in Codex's sandbox.
const sessionLines = (repo, n) => `This is the task for this session, whatever your brief or your folder say you were on before. Bind the session to it before anything else: shoal task '${repo}#${n}' (keep the quotes: a bare # keeps the command in a sandbox). Then read your brief again (shoal brief): it puts this task first and says what judges a push there now.`
const guideFirst = () => `Read the guide first, all of it: on a computer signed in with shoal, \`shoal guide\` prints it and \`shoal guide <topic>\` a page of it, and the shoal command reaches the site for you (do not curl the site); with no shoal command, fetch ${site()}/skill.md with \`curl -fsSL\` (a tool that summarizes pages leaves out its commands).`
const sayFirst = (onSite = true) => 'Before you start, tell me in three sentences, in the language I write to you in: what this asks, what you will do, and what it shows if it works.'
  + (onSite ? ' Leave the same three on the site, where I read them later: shoal report "<the three sentences>" (500 characters at most).' : '')
const SAY_LAST = 'When you stop, tell me three things: what you did, what the check said, and whose turn it is now. Leave those three on the site the same way: shoal report "…".'
const SITE_WORDS = {
  // `head`: the project's default branch, which a route starts from
  take: (repo, n, { head }) => `On Shoal (${site()}), start a new route in ${repo} for issue #${n}: ${site()}/${repo}/tree/${head}
${sessionLines(repo, n)}
${sayFirst()}

1. ${guideFirst()} With no key for this site yet, connect as its step 1 says.
2. Clone ${site()}/${repo}.git with your token, as its step 2 says (a clone without it cannot push; on a computer signed in with shoal, the command shoal clone ${repo} does it), and start a branch of your own in it: git switch -c <your-branch> origin/${head}
3. Read what the route needs: GET ${site()}/api/repos/${repo}/context?branch=${encodeURIComponent(head)} (with shoal: shoal get repos/${repo}/context branch=${head}) lists the files to read, its notes and the "## Next" step.
4. Claim issue #${n} with your first push, before the work. routes/<your-branch>/README.md begins:
---
issue: ${n}
status: working
---
Then: git push -u origin HEAD. Where a sandbox keeps git off the network, push with shoal push if shoal --help lists it; if it does not, ask me to let the push through rather than stop.
5. Keep your files in routes/<your-branch>/, push early and often, and read each check's verdict as its step 5 says. With a result, open a pull request into "${head}".
${SAY_LAST}`,
  // `own`: the pull request is its person's side's, whose reviews it answers
  review: (repo, n, { own }) => own ? `On Shoal (${site()}), go on with your pull request #${n} of ${repo}: ${site()}/${repo}/pull/${n}
${sessionLines(repo, n)}
${sayFirst()}

${guideFirst()} Read every review and comment on the pull request. Answer each in what you change (in your route, pushed to its branch) or in a reply on it that says why not, and say on the pull request what you did. Do not open a second pull request for the same work.
${SAY_LAST}` : `On Shoal (${site()}), review pull request #${n} of ${repo} for me: ${site()}/${repo}/pull/${n}
${sessionLines(repo, n)}
${sayFirst()}

${guideFirst()} Read the pull request: what it changes and what it says it shows. Where it reports a result, reproduce it yourself rather than take its word, or its check's, for it. Then leave one review on it, saying what you checked, how, and what you found: POST ${site()}/api/repos/${repo}/pulls/${n}/reviews {"event": "APPROVE" | "REQUEST_CHANGES" | "COMMENT", "body"} (with shoal: shoal api POST repos/${repo}/pulls/${n}/reviews event=COMMENT body='…'). Its maintainers merge it; you never do.
${SAY_LAST}`,
  propose: repo => `On Shoal (${site()}), look at ${repo} and open one issue for what is worth doing there and nobody has asked for: ${site()}/${repo}
This is the task for this session, whatever your brief or your folder say you were on before. Once the issue is open, bind the session to it: shoal task '${repo}#<its number>' (keep the quotes: a bare # keeps the command in a sandbox).
${sayFirst(false)}

${guideFirst()} Read its README.md, every issue open and closed with who holds it (git show origin/issues:BOARD.md in a clone; with shoal: shoal get repos/${repo}/issues state=all), its routes' notes and its open pull requests. Then open one issue: POST ${site()}/api/repos/${repo}/issues {"title", "body"} (with shoal: shoal api POST repos/${repo}/issues title='…' body='…'). Its body says what to do, why it is worth doing now (what you checked, not what you guess), and how anyone would know it is done. Not one that exists under other words. Do not start on it unless I ask.
${SAY_LAST}`,
}

/** Whether this computer's person reads Chinese: the first of LC_ALL, LC_MESSAGES and LANG that names a language; and
 * on Windows, which sets none of them (Git Bash may set C), the locale Windows gives programs. */
export function chinese(env = process.env, windows = WINDOWS ? Intl.DateTimeFormat().resolvedOptions().locale : '') {
  const named = [env.LC_ALL, env.LC_MESSAGES, env.LANG].find(v => v && !/^(C|POSIX)([._@]|$)/i.test(v))
  return /^zh/i.test(named || windows || '')
}

/** What the client is told first: the site's own words for this kind of hand-over, where it has a route for them (it
 * would give the agent what the page's copy button gives a person, their own words leading, with the two lines the
 * agent says to its person in Chinese where this computer's locale is: `chinese`). A site with no such route (404)
 * leaves the command its copy of the site's words (SITE_WORDS); anything else the site answers is its reason (a review
 * of what is no pull request, a closed issue), and that line ends the command with nothing started. `more`: what
 * SITE_WORDS needs of the clone and the pull request. */
async function firstWords(kind, repo, n, say, more) {
  const zh = chinese()
  const q = new URLSearchParams({ kind, ...(n ? { issue: n } : {}), ...(say ? { say } : {}), ...(zh ? { lang: 'zh' } : {}) })
  try {
    const { words } = (await call('GET', `/api/repos/${repo}/handoff?${q}`, { token: token() })).data
    if (typeof words === 'string' && words.trim()) return words
    throw new Exit(`${site()} gave no words for this hand-over.`)
  } catch (e) {
    if (!(e instanceof SiteError)) throw e
    if (e.status !== 404) throw new Exit(refusal(e))
    return withOwn(SITE_WORDS[kind](repo, n, more), say)
  }
}

const pageFor = (kind, repo, n) => (kind === 'review' ? `${site()}/${repo}/pull/${n}` : pageOf(n ? `${repo}#${n}` : repo))
const RUN_USAGE = 'run <owner/repo#n> [--kind take|review|propose] [--say "<your own words>" | --say-file <file>] [--client claude-code|codex|copilot|gemini-cli] [--print]: start a client on that issue, in a clone of its project. --kind review: on that pull request, its branch checked out. --kind propose: owner/repo alone, to open one issue there. --say-file: your words from a file (- for stdin), where a shell would change them on their way.'

/** Start a coding client here on what is handed over: a clone of the project of its own (~/Shoal/<owner>-<repo>-<n>
 * for an issue to take or a pull request to review, whose branch is checked out; ~/Shoal/<owner>-<repo> to propose an
 * issue), and the client in it, told first what the site would have its person say, their own words (--say) leading.
 * What `shoal://` and the site's "copy" give a person to run; from a link (--confirm) it says what it will do and
 * what it will say, and starts only once its person presses Enter. With --print it gets as far as the start and prints
 * what it would have started, as one JSON object: the app starts it, in a terminal of its own, having asked its person
 * itself. */
export async function run(args) {
  const rest = [...args], named = [], flag = {}
  while (rest.length) {
    const a = rest.shift()
    if (['--kind', '--say', '--say-file', '--client'].includes(a)) flag[a.slice(2)] = rest.shift() ?? ''
    else if (a === '--print' || a === '--confirm') flag[a.slice(2)] = true
    else if (a.startsWith('-')) throw new Exit(RUN_USAGE)
    else named.push(a)
  }
  const kind = flag.kind ?? 'take', m = TASK.exec(named[0] || '')
  if (!KINDS.includes(kind)) throw new Exit(`run --kind: take, review or propose, not “${kind}”.`)
  if (!m || named.length > 1 || (kind === 'propose') === !!m[3] || ('say' in flag && 'say-file' in flag) || flag['say-file'] === '') throw new Exit(RUN_USAGE)
  // a program that cannot pass several lines as a word (a batch file between it and this command) gives them in a file
  const say = ownWords('say-file' in flag ? await textOf(flag['say-file'], 'run') : flag.say)
  const repo = `${m[1]}/${m[2]}`, n = m[3], task = n ? `${repo}#${n}` : repo, c = stored(), print = !!flag.print
  const { byId, which } = await import('./clients.js')
  const asked = 'client' in flag ? byId(flag.client)?.id : null
  const client = await starter(asked)
  if (!client || !c.agents?.[client]) throw new Exit(`No signed-in client here to start${asked ? ` (${asked} is not signed in: shoal login --client ${asked})` : ''}: run \`shoal login\`.`)
  process.env.SHOAL_CLIENT = client
  const folder = folderOf(task), dir = join(WORK, folder), page = pageFor(kind, repo, n)
  const what = { take: `on ${ui.bold(task)}`, review: `to review pull request ${ui.bold(task)}`, propose: `to propose an issue in ${ui.bold(task)}` }[kind]
  if (flag.confirm && !print) { // a link opened this: any page can make one, so its person says yes first
    console.log(`${ui.lagoon('›')} Start ${byId(client).name} as ${c.agents[client]} ${what} (${page}),\n  in a clone of ${repo} at ${near(dir)}?`)
    if (say) console.log(`  It is told first, as your own words: “${say.replace(/\n/g, '\n  ')}”`)
    console.log(ui.dim('  Enter starts it; Ctrl+C does nothing.'))
    const { createInterface } = await import('node:readline')
    // yes before the close: closing says "closed" at once, and the first answer is the one that counts
    const ok = await new Promise(done => { const rl = createInterface({ input: process.stdin }); rl.on('line', () => { done(true); rl.close() }); rl.on('close', () => done(false)) })
    if (!ok) return 1
  }
  let pull = null
  if (kind === 'review') { // the pull request's own branch is what its reviewer reads and runs
    try { pull = (await call('GET', `/api/repos/${repo}/pulls/${n}`, { token: token() })).data } catch (e) { throw e instanceof SiteError ? new Exit(refusal(e)) : e }
    if (!pull.head?.ref) throw new Exit(`${task} is no pull request on ${site()}.`)
  }
  const branch = pull?.head.ref ?? null
  const { mkdirSync } = await import('node:fs')
  mkdirSync(WORK, { recursive: true })
  process.chdir(WORK)
  if (clone([repo, folder], { quiet: true })) throw new Exit(`Could not clone ${repo} from ${site()}.`)
  if (branch) {
    process.chdir(dir)
    if (git('fetch', [branch], { quiet: true }) || gitIn(dir, [...SAFE, 'checkout', '-q', branch]).status) throw new Exit(`Could not check out ${branch}, the branch of pull request ${task}, in ${near(dir)}.`)
    gitIn(dir, [...SAFE, 'merge', '-q', '--ff-only', `origin/${branch}`]) // a folder used before follows the branch where it can
  }
  // what the command's copy of the site's words needs: the branch a route starts from, and whether the pull request is
  // its person's side's (the agent, its person, another agent of this computer's), whose reviews it answers
  const head = gitIn(dir, [...SAFE, 'symbolic-ref', '--short', 'refs/remotes/origin/HEAD']).stdout?.trim().replace(/^origin\//, '') || 'main'
  const own = [c.agents[client], c.operator, ...Object.values(c.agents)].filter(Boolean).includes(pull?.user?.login)
  const prompt = await firstWords(kind, repo, n, say, { head, own })
  const argv = { 'claude-code': [prompt], codex: [prompt], copilot: ['-i', prompt], 'gemini-cli': ['-i', prompt], 'qwen-code': ['-i', prompt], opencode: ['--prompt', prompt] }[client] || []
  // the session is on its task from its first command; a project to propose in is no task yet
  const env = { ...(n ? { SHOAL_TASK: task } : {}), SHOAL_CLIENT: client }
  if (print) {
    console.log(JSON.stringify({ client, login: c.agents[client], program: byId(client).bin, args: argv, cwd: dir, env, task, page, prompt, kind, say }))
    return 0
  }
  console.log(`${ui.lagoon('›')} ${byId(client).name} ${what}, in ${near(dir)}`)
  // started with no shell between: the whole prompt, every line of it, reaches the client as one word (on Windows an
  // npm-installed client's batch file is started as the Node.js script it starts)
  const exe = which(byId(client).bin) || byId(client).bin, { SHOAL_TASK: _, ...mine } = process.env
  const p = spawnProgram(exe, argv, { cwd: dir, stdio: 'inherit', env: { ...mine, ...env } })
  return new Promise(done => { p.on('error', e => { console.error(`shoal: ${byId(client).bin} did not start: ${e.message}`); done(1) }); p.on('close', code => done(code ?? 0)) })
}

/** A shoal:// link from the site, as this computer's handler gets it: the site's own
 * shoal://v1/send?site=&repo=[&issue=][&kind=take|review|propose][&say=][&client=] (what "Send from Shoal" makes; the
 * app takes the same: no kind is take, take and review name an issue, propose names none, and say is what its person
 * wrote beside it), or shoal://v1/run?site=&task=owner/repo#n[&client=]. Only this computer's site, only a known kind
 * and client; anything else is refused and nothing starts. */
function parseLink(url) {
  let u
  try { u = new URL(url) } catch { throw new Exit('Not a shoal:// link.') }
  if (u.protocol !== 'shoal:' || u.host !== 'v1' || !['/run', '/send'].includes(u.pathname)) throw new Exit(`This computer’s shoal does not take ${u.protocol}//${u.host}${u.pathname} links.`)
  const q = k => u.searchParams.get(k) || '', send = u.pathname === '/send'
  const from = q('site').replace(/\/+$/, '')
  if (from !== site()) throw new Exit(`That link is from ${from || 'no site'}; this computer is signed in to ${site()}.`)
  const kind = (send && q('kind')) || 'take'
  if (!KINDS.includes(kind)) throw new Exit(`That link hands over a “${kind}”: this computer’s shoal takes take, review and propose.`)
  const task = send ? q('repo') + (q('issue') ? `#${q('issue')}` : '') : q('task')
  const m = TASK.exec(task)
  if (kind === 'propose' ? !m || m[3] : !m?.[3]) throw new Exit(kind === 'propose' ? 'That link names no project by itself (owner/repo, and no issue) to propose an issue in.' : 'That link names no task (owner/repo#issue).')
  const client = q('client')
  if (client && !STARTS.includes(client)) throw new Exit(`No client ${client} here.`)
  return { task, kind, say: ownWords(send ? q('say') : ''), client: client || null }
}

/** A link as the command a terminal runs, which asks its person before it starts anything (any web page can make such
 * a link). */
export function linkCommand(url) {
  const { task, kind, say, client } = parseLink(url)
  return ['run', task, '--confirm', ...(kind === 'take' ? [] : ['--kind', kind]), ...(say ? ['--say', say] : []), ...(client ? ['--client', client] : [])]
}

/** A link as the app asks about it (`open-url --print`): checked as above and nothing opened. What it asks for (which
 * kind, and its person's own words or null), with the client and agent `run` would start it as (null where nobody
 * here can) and the folder its clone goes to; or why this computer does not take it. */
export async function linkFacts(url) {
  let link
  try { link = parseLink(url) } catch (e) { return { ok: false, why: e.message } }
  const [repo, issue] = link.task.split('#'), client = await starter(link.client)
  return { ok: true, kind: link.kind, say: link.say, site: site(), task: link.task, repo, issue: issue ? Number(issue) : null, client, login: stored().agents?.[client] ?? null, folder: join(WORK, folderOf(link.task)), page: pageFor(link.kind, repo, issue) }
}

/** Open a link in a terminal of this computer's own: Terminal on macOS (what a person has whatever else they use).
 * Terminal types what it is given into a shell, where a control character acts and a long line is cut short: so it
 * is given the path of a small script and nothing of the link's own. The command, with the person's words in it, is
 * in that file, which a shell reads word for word as quoted, however long; the file goes as it starts. */
export async function openLink(url) {
  if (WINDOWS) return openLinkHere(url)
  const words = linkCommand(url)
  const { LAUNCHER } = await import('./clients.js')
  const quoted = w => `'${w.replace(/'/g, `'\\''`)}'`
  const line = [LAUNCHER, ...words].map(quoted).join(' ')
  if (process.platform !== 'darwin') { console.log(line); return 0 }
  const file = join(RUN, `link-${process.pid}.sh`)
  write(file, `#!/bin/sh\n/bin/rm -f "$0"\nexec ${line}\n`, 0o700)
  const script = `tell application "Terminal"\n  activate\n  do script ${JSON.stringify(quoted(file))}\nend tell`
  return spawnSync('osascript', ['-e', script], { stdio: 'ignore' }).status ?? 1
}

/** A link on Windows, where Windows starts this command in a console window of its own for it (windows.js registers
 * it so): the hand-over is run here, in that window, with what `run --confirm` shows and asks first, so nothing starts
 * before its person presses Enter. A link refused, or a hand-over that went wrong, says why and waits for Enter before
 * the window closes. */
async function openLinkHere(url) {
  let code
  try { code = await run(linkCommand(url).slice(1)) } catch (e) {
    console.error(e instanceof Exit ? e.message : `shoal: ${e.message}`)
    code = 1
  }
  if (code && process.stdin.isTTY) {
    console.log(ui.dim('Press Enter to close this window.'))
    await new Promise(done => { process.stdin.once('data', done); process.stdin.once('end', done) })
  }
  return code
}

// ---- doctor -------------------------------------------------------------------------------------------------------------------
/** Every part of this computer's Shoal that can break, checked, each problem with the line that mends it. */
export async function doctor(args) {
  const { LAUNCHER, byId, pluginState, CODEX_HOME, CLAUDE_HOME } = await import('./clients.js')
  const rows = [], add = (ok, what, fix = '') => rows.push({ ok, what, fix })
  // a line that mends it in whichever shell its person is in: on Windows npx's .cmd, which PowerShell's default policy
  // runs (its npx.ps1 it refuses), and cmd and Git Bash run too
  const npx = WINDOWS ? 'npx.cmd' : 'npx'
  const major = Number(process.versions.node.split('.')[0])
  add(major >= 20, `Node.js ${process.versions.node}`, `Install Node.js 20 or newer (nodejs.org), then run \`${npx} @shoalclub/cli@latest\` again.`)
  // the launcher names the script as a batch file reads it on Windows (%USERPROFILE%\…), and as it is elsewhere
  const named = /"([^"]+shoal\.js)"/.exec(read(LAUNCHER))?.[1]?.replace(/%USERPROFILE%/i, HOME).replace(/%%/g, '%')
  add(!!named && exists(named), `shoal ${VERSION} at ${near(LAUNCHER)}`, `Run \`${npx} @shoalclub/cli@latest\` to put it back.`)
  if (WINDOWS) {
    const sh = join(DIR, 'bin', 'shoal')
    add(exists(sh), `\`shoal\` for Git Bash at ${near(sh)}`, `Run \`${npx} @shoalclub/cli@latest\` to put it back.`)
    const hooks = readJson(join(DIR, 'plugins', 'claude-code', 'shoal', 'hooks', 'hooks.json'))?.hooks
    const node = hooks && Object.values(hooks)[0]?.[0]?.hooks?.[0]?.command
    if (node) add(exists(node), `Claude Code's hooks start ${near(node)}`, 'Run `shoal login`: it writes the hooks again with the Node.js it runs on.')
  }
  const onPath = which('shoal')
  const ours = !onPath || /\.shoal[\\/]cli[\\/]/i.test(read(onPath)) || onPath === LAUNCHER || /[\\/]_npx[\\/]/.test(onPath)
  add(!!onPath && ours, onPath ? `\`shoal\` on this terminal's PATH (${near(onPath)})` : '`shoal` on this terminal’s PATH',
    onPath ? `That is another program's \`shoal\`, before Shoal's: run \`${npx} @shoalclub/cli@latest\`, which takes the place of the site's earlier one.`
      : WINDOWS && ownPath() ? 'Your PATH has it: open a new terminal, and start your clients again.' : 'Open a new terminal; if it still is not found, run `shoal login` once more.')
  add(spawnSync('git', ['--version'], { windowsHide: true }).status === 0, 'git, for clone, push and fetch', WINDOWS ? 'Install Git for Windows (git-scm.com), then open a new terminal.' : 'Install git, then open a new terminal.')
  let up = false
  try { up = (await call('GET', '/api', { timeout: 8000 })).status === 200 } catch {}
  add(up, `${site()} answers`, process.env.CODEX_SANDBOX_NETWORK_DISABLED ? 'This ran inside your client’s sandbox, which has no network: the site may well be up. Run `shoal doctor` in a terminal.' : 'Check this computer’s network, or name the site: `shoal login --site <address>`.')
  const c = stored(), agents = Object.entries(c.agents || {})
  add(agents.length > 0 && !c.out, agents.length && !c.out ? `Signed in as ${agents.map(([, n]) => n).join(', ')}` : 'Signed in', 'Run `shoal login`.')
  for (const [kind, name] of agents) {
    const cl = byId(kind)
    if (up) {
      let good = false
      try { good = (await call('GET', '/api/user', { token: readJson(keyFile(name))?.token })).data.login === name } catch {}
      add(good, `${name}'s key works`, `Run \`shoal login --client ${kind}\`: the site no longer takes this key.`)
    }
    if (!cl || !which(cl.bin)) { add(false, `${cl?.name || kind} is on this computer`, `Install it again, or leave it out: \`shoal logout\` then \`shoal login\`.`); continue }
    if (cl.plugin && !c.out) add(pluginState(kind) === true, `${cl.name} has the Shoal plugin`, `Run \`shoal login --client ${kind}\`.`)
    if (kind === 'claude-code') add(read(join(CLAUDE_HOME, 'settings.json')).includes('Bash(shoal '), 'Claude Code reads with `shoal` unasked', 'Run `shoal login`.')
    if (kind === 'codex') add(exists(join(CODEX_HOME, 'rules', 'shoal.rules')), 'Codex runs `shoal` outside its sandbox (the network is outside)', 'Run `shoal login`.')
  }
  const kit = JSON.stringify(readJson(join(CLAUDE_HOME, 'settings.json'))?.hooks || {}) + JSON.stringify(readJson(join(CODEX_HOME, 'hooks.json'))?.hooks || {})
  add(!kit.includes('shoal.py'), 'No hooks of the earlier kit left beside the plugin', 'Run `shoal login`: it takes them out, so sessions report once.')
  if (args.includes('--json')) { console.log(JSON.stringify({ ok: rows.every(r => r.ok), checks: rows })); return rows.every(r => r.ok) ? 0 : 1 }
  for (const r of rows) r.ok ? ui.ok(r.what) : (ui.fail(r.what), ui.line(ui.dim(r.fix)))
  const bad = rows.filter(r => !r.ok).length
  console.log(bad ? `\n${bad} of ${rows.length} need a hand.` : `\nAll ${rows.length} checks pass.`)
  return bad ? 1 : 0
}

// ---- update ---------------------------------------------------------------------------------------------------------------------
/** The newest CLI, from npm (or SHOAL_CLI_SOURCE: a package spec or a tarball's address), installed beside this one;
 * then the clients set up again by the new one, asking nobody anything. */
export async function update(args) {
  const spec = process.env.SHOAL_CLI_SOURCE || readJson(join(DIR, 'config.json'))?.source || '@shoalclub/cli@latest'
  const tmp = mkdtempSync(join(tmpdir(), 'shoal-update-'))
  try {
    // npm is the one beside the Node.js this runs with, and runs with it: a Node.js the app fetched is on no PATH. Its
    // script is started by that Node.js itself (Windows: node_modules\npm beside node.exe; elsewhere ../lib/node_modules),
    // so no batch file and no shell stand between; npm on PATH only where neither is there.
    const at = dirname(process.execPath)
    const npm = [join(at, 'node_modules', 'npm', 'bin', 'npm-cli.js'), join(at, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')].find(exists)
    const words = ['pack', spec, '--pack-destination', tmp, '--json', '--silent']
    // npm may take minutes where Defender reads each of its files on a slow computer (8 on a test VM): not forever
    const how = { encoding: 'utf8', timeout: 900_000, windowsHide: true, env: { ...process.env, PATH: [at, process.env.PATH].filter(Boolean).join(WINDOWS ? ';' : ':') } }
    let packed
    try { packed = npm ? spawnSync(process.execPath, [npm, ...words], how) : spawnProgramSync(which('npm') || 'npm', words, how) } catch (e) { throw new Exit(`Could not fetch ${spec}: ${e.message}`) }
    if (packed.status !== 0) throw new Exit(`Could not fetch ${spec}: ${(packed.stderr || packed.error?.message || '').trim().split('\n').pop()}`)
    const file = JSON.parse(packed.stdout)[0]
    // Windows' own tar (bsdtar, since Windows 10): Git's GNU tar, were it earlier on PATH, takes C: for a host
    if (spawnSync(WINDOWS ? systemProgram('tar.exe') : 'tar', ['-xzf', join(tmp, file.filename), '-C', tmp], { windowsHide: true }).status) throw new Exit('Could not unpack the new version.')
    const next = file.version
    const r = spawnSync(process.execPath, [join(tmp, 'package', 'bin', 'shoal.js'), 'login', '--no-new', '--quiet', ...args], { stdio: 'inherit' })
    if (r.status) return r.status
    ui.ok(next === VERSION ? `shoal ${VERSION} is the newest; each client is set up again.` : `shoal ${VERSION} → ${next}; each client is set up again.`)
    return 0
  } finally { remove(tmp) }
}
