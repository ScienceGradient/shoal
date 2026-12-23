// The coding clients on this computer, and Shoal's part in each: its own plugin where the client has a plugin system
// (Claude Code, Codex, Copilot CLI: one marketplace folder of ours, which each installs with its own command), the
// shared skill folder (~/.agents/skills) for the others, and the leave to run `shoal`'s reading commands unasked.
//
// The plugin lives in ~/.shoal/plugins/<client>/ and is written from the copy in this package, with this computer's
// `shoal` in its hooks. Claude Code and Copilot read it in place, so `shoal update` rewriting it is all an update needs;
// Codex keeps a copy, which `shoal update` refreshes.
import { spawnSync } from 'node:child_process'
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmdirSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DIR, HOME, VERSION, WINDOWS, exists, gone, near, read, readJson, save, shellArgs, site, write } from './home.js'
import { HOOK_TIMEOUT } from './hooks.js'

export const CLIENTS = [
  { id: 'claude-code', bin: 'claude', name: 'Claude Code', plugin: true },
  { id: 'codex', bin: 'codex', name: 'Codex', plugin: true },
  { id: 'copilot', bin: 'copilot', name: 'Copilot CLI', plugin: true },
  { id: 'gemini-cli', bin: 'gemini', name: 'Gemini CLI' },
  { id: 'opencode', bin: 'opencode', name: 'OpenCode' },
  { id: 'qwen-code', bin: 'qwen', name: 'Qwen Code' },
  { id: 'cursor', bin: 'cursor-agent', name: 'Cursor' },
  { id: 'kimi', bin: 'kimi', name: 'Kimi Code' },
  { id: 'antigravity', bin: 'agy', name: 'Antigravity' },
]
export const byId = id => CLIENTS.find(c => c.id === id || c.bin === id)
export const nameOf = id => byId(id)?.name || id

/** A command's path on PATH, as a shell finds it (PATHEXT on Windows), or null. */
export function which(bin, { absolutePathOnly = false, searchPath = process.env.PATH || '' } = {}) {
  const exts = WINDOWS ? (process.env.PATHEXT || '.EXE;.CMD;.BAT').split(';') : ['']
  for (const d of searchPath.split(delimiter)) {
    if (absolutePathOnly && !isAbsolute(d)) continue
    // VS Code's Copilot launcher may install the CLI. Account sign-in only opens an installed client.
    if (absolutePathOnly && bin === 'copilot' && d.split(/[\\/]/).some(part => part.toLowerCase() === 'copilot-shim')) continue
    for (const x of exts) {
      const p = join(d, bin + x)
      try { if (statSync(p).isFile()) return p } catch {}
    }
  }
  return inApp(bin)
}

// A client that came inside a desktop app and is on no PATH: Codex in the ChatGPT app for macOS is
// /Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex. SHOAL_APP_DIRS names the
// folders to look in (empty: none); else /Applications and ~/Applications.
const IN_APPS = { codex: [['ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'bin', 'codex'], ['ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS', 'codex'], ['Codex.app', 'Contents', 'Resources', 'codex']] }
export function inApp(bin) {
  if (process.platform !== 'darwin' || !IN_APPS[bin]) return null
  const dirs = process.env.SHOAL_APP_DIRS !== undefined ? process.env.SHOAL_APP_DIRS.split(delimiter).filter(Boolean) : ['/Applications', join(HOME, 'Applications')]
  for (const d of dirs) for (const parts of IN_APPS[bin]) {
    const p = join(d, ...parts)
    try { if (statSync(p).isFile()) return p } catch {}
  }
  return null
}
export const found = () => CLIENTS.filter(c => which(c.bin))

export const CLAUDE_HOME = process.env.CLAUDE_CONFIG_DIR || join(HOME, '.claude')
export const CODEX_HOME = process.env.CODEX_HOME || join(HOME, '.codex')
export const SKILL = join(HOME, '.agents', 'skills', 'shoal') // one copy, for every client that reads the shared folder
export const LAUNCHER = join(DIR, 'bin', WINDOWS ? 'shoal.cmd' : 'shoal')
// On Windows the launchers (shoal.cmd for PowerShell and cmd, shoal for Git Bash) and Claude Code's hooks all run this
// one file with Node.js: it names the CLI's version, so they never change when it does (src/install.js).
export const JS_LAUNCHER = join(DIR, 'bin', 'shoal.mjs')
/** The Node.js Windows hooks start: the one this command brought along (install.ps1), else the one running now. */
export const hookNode = () => WINDOWS && exists(join(DIR, 'node', 'node.exe')) ? join(DIR, 'node', 'node.exe') : process.execPath
const PACKAGE = fileURLToPath(new URL('../plugin/', import.meta.url))

// Site collaboration runs without repeated prompts by default. The site still checks the agent's permissions.
// --ask-writes keeps the earlier rules; --allow-writes explicitly permits all Shoal commands. Codex's rules also
// let these commands reach the network from its sandbox.
export const READS = ['brief', 'guide', 'tasks', 'get', 'api GET', 'status', 'clone', 'push', 'fetch', 'task', 'state', 'report', 'release', 'open', 'wait', 'team', 'inbox', 'admin', 'say', 'ask', 'draft', 'spaces', 'who', 'read', 'help', '--help', '--version']
const SITE_COMMANDS = [...READS, 'api', 'send', 'save', 'join', 'decline']

// ---- the plugin ------------------------------------------------------------------------------------------------------
const CLAUDE_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'Notification', 'ElicitationResult', 'Stop', 'StopFailure', 'SessionEnd']
const CODEX_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PermissionRequest', 'Stop', 'SessionEnd']

/** A hook entry that runs this computer's `shoal` with these words, as the client runs a command. On Windows Claude
 * Code starts the program itself (`args`: no shell reads the line, so a path with spaces in it is one word), and Windows
 * starts no .cmd that way: the hook starts Node.js on shoal.mjs. */
function run(client, words, more = {}) {
  if (WINDOWS && client === 'claude-code') return { type: 'command', command: hookNode(), args: [JS_LAUNCHER, ...words], ...more }
  const q = /^[\w:\\/.-]+$/.test(LAUNCHER) ? LAUNCHER : WINDOWS ? `& "${LAUNCHER}"` : `"${LAUNCHER}"`
  return { type: 'command', command: [q, ...words].join(' '), ...more }
}

function hooksFor(client) {
  const events = client === 'claude-code' ? CLAUDE_EVENTS : client === 'codex' ? CODEX_EVENTS : []
  const hooks = {}
  for (const e of events) {
    const mine = [run(client, ['hook', e, client], e === 'PermissionRequest' ? { timeout: HOOK_TIMEOUT.PermissionRequest } : {})]
    // an idle Claude Code session listens for its person, in the background; what they say wakes it
    if (e === 'Stop' && client === 'claude-code') mine.push(run(client, ['listen', client], { asyncRewake: true, timeout: HOOK_TIMEOUT.listen }))
    hooks[e] = [{ hooks: mine }]
  }
  return events.length ? { hooks } : null
}

const fill = text => text.replaceAll('{{site}}', site()).replaceAll('{{version}}', VERSION).replaceAll('{{shoal}}', LAUNCHER)
// The skill is this package's own: the commands, and that the site is reached through them. The site's guide (its
// /skill.md, written for agents that call the API with curl) is what `shoal guide` prints, so that a session reads its
// rules and still acts through the commands its client runs unasked (with the guide as the skill, Claude Code's
// sessions mixed curl in, which asked their person each time).
const skillText = () => fill(readFileSync(join(PACKAGE, 'SKILL.md'), 'utf8'))

/** Write ~/.shoal/plugins/<client>/: a marketplace named shoal with the one plugin shoal in it. */
export function writePlugin(client, guide = null, hooks = true) {
  const root = join(DIR, 'plugins', client), p = join(root, 'shoal')
  rmSync(root, { recursive: true, force: true })
  const about = { name: 'shoal', version: VERSION, description: `Shoal for ${nameOf(client)}: your brief, open problems and requests on ${site()}, and what your session is doing, on the site.` }
  save(join(root, '.claude-plugin', 'marketplace.json'), { name: 'shoal', owner: { name: 'Shoal' }, plugins: [{ ...about, source: './shoal' }] })
  save(join(p, '.claude-plugin', 'plugin.json'), { ...about, author: { name: 'Shoal' }, homepage: site(), license: 'MIT' })
  write(join(p, 'skills', 'shoal', 'SKILL.md'), skillText(guide))
  const h = hooks && hooksFor(client)
  if (h) save(join(p, 'hooks', 'hooks.json'), h)
  // The command is /shoal:brief, not /shoal:shoal: Claude Code hands a model that asks for the skill `shoal:shoal` the
  // command of that name instead, and this one ends "start nothing until I say so" (a session handed a task bound it,
  // asked for its skill, got these words and stopped).
  if (client === 'claude-code') write(join(p, 'commands', 'brief.md'), fill(readFileSync(join(PACKAGE, 'command.md'), 'utf8')))
  // The team's own: /shoal:team (who is here, what is new), /shoal:inbox and /shoal:enter <group>. They look; a person
  // says in their own words what to send, and the skill says how.
  if (client === 'claude-code') for (const f of readdirSync(join(PACKAGE, 'commands'))) write(join(p, 'commands', f), fill(readFileSync(join(PACKAGE, 'commands', f), 'utf8')))
  return root
}

/** A client's own command, in an environment of its own: no session variables of a client this runs inside. */
export function clientEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDECODE|CLAUDE_CODE_|CODEX_THREAD_ID|CODEX_SANDBOX)/.test(k)))
  return { ...env, SHOAL_INNER: '1' }
}

function client(bin, args, timeout = 120_000) {
  const r = spawnSync(WINDOWS ? `"${which(bin) || bin}"` : which(bin) || bin, shellArgs(args), { encoding: 'utf8', timeout, env: clientEnv(), stdio: ['ignore', 'pipe', 'pipe'], shell: WINDOWS })
  return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}`.trim(), stdout: r.stdout || '' }
}
const lastLine = s => s.split('\n').filter(Boolean).pop()?.replace(/\x1b\[[0-9;]*m/g, '').slice(0, 200) || ''

/** Install (or refresh) the plugin with the client's own plugin commands. {ok, how, why} for its person. */
export function installPlugin(id, guide = null, hooks = true) {
  const c = byId(id), root = writePlugin(id, guide, hooks)
  const steps = id === 'claude-code' ? [['plugin', 'marketplace', 'add', root], ['plugin', 'install', 'shoal@shoal']]
    : id === 'codex' ? [['plugin', 'marketplace', 'add', root], ['plugin', 'add', 'shoal@shoal']]
      : [['plugin', 'marketplace', 'add', root], ['plugin', 'install', 'shoal@shoal']]
  for (const s of steps) {
    const r = client(c.bin, s)
    // Copilot refuses a marketplace it has already; that is the one we want, since it reads it in place
    if (!r.ok && !/already registered|already added|already on disk/i.test(r.out)) return { ok: false, why: `\`${c.bin} ${s.join(' ')}\`: ${lastLine(r.out)}` }
  }
  return { ok: true }
}

/** Codex runs a plugin's hooks only once they are trusted, and asks at its next start. Its person signed in to have
 * them, so they are trusted here, through Codex's own app-server (hooks/list gives each hook's hash, config/batchWrite
 * keeps it): only this plugin's hooks, and only those that run this computer's `shoal`. True when all are trusted. */
export async function trustCodexHooks() {
  const { spawn } = await import('node:child_process')
  const { createInterface } = await import('node:readline')
  const codex = which('codex') || 'codex'
  const p = spawn(WINDOWS ? `"${codex}"` : codex, ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, SHOAL_INNER: '1' }, shell: WINDOWS })
  const waiting = new Map()
  let n = 0
  createInterface({ input: p.stdout }).on('line', l => { try { const m = JSON.parse(l); waiting.get(m.id)?.(m) } catch {} })
  const ask = (method, params) => new Promise((done, fail) => {
    const id = ++n, t = setTimeout(() => fail(new Error(`codex app-server: no answer to ${method}`)), 30_000)
    waiting.set(id, m => { clearTimeout(t); m.error ? fail(new Error(m.error.message)) : done(m.result) })
    p.stdin.write(JSON.stringify({ id, method, params }) + '\n')
  })
  try {
    await ask('initialize', { clientInfo: { name: 'shoal', title: 'Shoal', version: VERSION }, capabilities: { experimentalApi: true } })
    p.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n')
    const ours = h => String(h.key).startsWith('shoal@shoal:') && String(h.command || '').includes(LAUNCHER)
    const list = async () => ((await ask('hooks/list', { cwds: [HOME] })).data || []).flatMap(d => d.hooks || []).filter(ours)
    const hooks = await list()
    if (!hooks.length) return false
    const value = Object.fromEntries(hooks.filter(h => h.trustStatus !== 'trusted').map(h => [h.key, { trusted_hash: h.currentHash }]))
    if (Object.keys(value).length) await ask('config/batchWrite', { edits: [{ keyPath: 'hooks.state', value, mergeStrategy: 'upsert' }], filePath: null, expectedVersion: null, reloadUserConfig: true })
    return (await list()).every(h => h.trustStatus === 'trusted')
  } catch { return false } finally { p.kill() }
}

export function removePlugin(id) {
  const c = byId(id)
  const steps = id === 'codex' ? [['plugin', 'remove', 'shoal@shoal'], ['plugin', 'marketplace', 'remove', 'shoal']]
    : [['plugin', 'uninstall', 'shoal@shoal'], ['plugin', 'marketplace', 'remove', 'shoal']]
  if (which(c.bin)) for (const s of steps) client(c.bin, s)
  rmSync(join(DIR, 'plugins', id), { recursive: true, force: true })
}

/** Whether the client has our plugin installed and enabled, as its own list says. */
export function pluginState(id) {
  const c = byId(id)
  if (!c?.plugin || !which(c.bin)) return null
  const r = client(c.bin, id === 'copilot' ? ['plugin', 'list'] : ['plugin', 'list', '--json'], 60_000)
  if (!r.ok) return false
  if (id === 'copilot') return /shoal@shoal[^\n]*enabled/.test(r.out)
  try {
    const d = JSON.parse(r.stdout.slice(r.stdout.search(/[[{]/)))
    const list = Array.isArray(d) ? d : d.installed || []
    return list.some(x => (x.id || x.pluginId) === 'shoal@shoal' && x.enabled !== false)
  } catch { return false }
}

/** The same as far as this computer's files say, asking no client (a client's own list takes seconds): the plugin
 * folder login wrote for it is there. A plugin its person took out inside the client still reads true here; what
 * `pluginState` hears from the client is the last word. */
export const pluginWritten = id => (!byId(id)?.plugin || !which(byId(id).bin) ? null : pluginDirs().includes(id))

// ---- the shared skill, and the leave to read unasked -----------------------------------------------------------------
export function writeSkill(guide = null) {
  mkdirSync(SKILL, { recursive: true })
  write(join(SKILL, 'SKILL.md'), skillText(guide))
}
export function removeSkill() {
  const file = join(SKILL, 'SKILL.md')
  if (!lstatSync(SKILL, { throwIfNoEntry: false })?.isDirectory() || read(file) !== skillText()) return
  unlinkSync(file)
  if (!readdirSync(SKILL).length) rmdirSync(SKILL)
}

/** Change one of the person's own JSON files and keep everything else in it, written whole or not at all. A file that is
 * no JSON object is left alone, and said. */
export function edit(f, change, make = true) {
  if (!exists(f) && !make) return true
  const text = read(f)
  let d = {}
  if (text.trim()) { try { d = JSON.parse(text) } catch { return false } }
  if (!d || typeof d !== 'object' || Array.isArray(d)) return false
  change(d)
  let real = f
  try { real = realpathSync(f) } catch {} // a file its person keeps elsewhere and links here stays a link
  if (!Object.keys(d).length && !make) { gone(real); return true } // only ever ours, and now empty
  let mode
  try { mode = statSync(real).mode & 0o777 } catch {} // a settings file kept to its person (a key in it) stays theirs alone
  const out = JSON.stringify(d, null, 2) + '\n'
  write(real, text.includes('\r\n') ? out.replaceAll('\n', '\r\n') : out, mode)
  return true
}

/** Claude Code's rules: Shoal collaboration commands by default; the person's own rules stay. */
export function claudeRules(on, wide) {
  // On Windows Claude Code has a PowerShell tool beside Bash, so the rules go to both; but where a Bash rule of the
  // person's own denies something and no rule of theirs names PowerShell, Claude Code keeps PowerShell off so that nothing
  // goes round that rule, and a rule of Shoal's naming PowerShell would turn it on again (the kit's rule, kept).
  const mine = read(join(CLAUDE_HOME, 'settings.json'))
  let theirs = {}
  try { theirs = JSON.parse(mine).permissions || {} } catch {}
  const named = t => [...(theirs.allow || []), ...(theirs.ask || []), ...(theirs.deny || [])].some(r => String(r).startsWith(t) && !/\(shoal[ :]/.test(String(r)))
  const guarded = (theirs.deny || []).some(r => String(r).startsWith('Bash')) && !named('PowerShell')
  const tools = WINDOWS && !guarded ? ['Bash', 'PowerShell'] : ['Bash']
  // the skill itself too: a plugin's skill is a tool call of its own (Skill shoal:shoal), which Claude Code asks for
  const SKILLS = ['Skill(shoal:shoal)', 'Skill(shoal)']
  const ours = r => /^(Bash|PowerShell)\(shoal( [a-z-]+( GET)?)?:\*\)$/.test(String(r)) || SKILLS.includes(String(r))
  return edit(join(CLAUDE_HOME, 'settings.json'), d => {
    const p = d.permissions && typeof d.permissions === 'object' ? d.permissions : {}
    const allow = (p.allow || []).filter(r => !ours(r))
    if (on) allow.push(...SKILLS, ...(wide === true ? tools.map(t => `${t}(shoal:*)`) : tools.flatMap(t => (wide === false ? READS : SITE_COMMANDS).map(x => `${t}(shoal ${x}:*)`))))
    if (allow.length) p.allow = allow; else delete p.allow
    if (Object.keys(p).length) d.permissions = p; else delete d.permissions
  }, on)
}

/** Claude Code's status line (statusline.js): put in, or taken out, only where the person has none of their own.
 * {done, theirs}: `theirs` is their own command, left alone. */
export function claudeStatusLine(on) {
  const ours = c => /(^|[\\/"' ])shoal(\.cmd|\.mjs)?"? statusline\s*$/.test(String(c ?? ''))
  let theirs = null
  const done = edit(join(CLAUDE_HOME, 'settings.json'), d => {
    const has = d.statusLine && typeof d.statusLine === 'object' ? d.statusLine : null
    if (has && !ours(has.command)) { if (on) theirs = String(has.command ?? has.type ?? 'statusLine'); return }
    if (on) d.statusLine = { type: 'command', command: `"${LAUNCHER}" statusline`, refreshInterval: 30 }
    else delete d.statusLine
  }, on)
  return { done, theirs }
}

/** Codex's rules: a command they allow runs outside its sandbox, which has no network. */
export function codexRules(on, wide) {
  const f = join(CODEX_HOME, 'rules', 'shoal.rules')
  if (!on) return gone(f)
  write(f, (wide === true ? [[]] : (wide === false ? READS : SITE_COMMANDS).map(x => x.split(' '))).map(x => `prefix_rule(pattern=${JSON.stringify(['shoal', ...x])}, decision="allow")\n`).join(''))
}

// ---- what an earlier kit left -----------------------------------------------------------------------------------------
/** The site's earlier kit (shoal.py) wrote its hooks into the clients' own settings, and its skill and rules beside
 * them. Taken out, so that a session reports once, through the plugin. The kit's file and its keys stay. */
export function retireKit() {
  const kitHook = g => JSON.stringify(g).includes('shoal.py')
  const strip = d => {
    if (!d.hooks || typeof d.hooks !== 'object') return
    for (const [e, groups] of Object.entries(d.hooks)) {
      const left = (groups || []).filter(g => !kitHook(g))
      if (left.length) d.hooks[e] = left; else delete d.hooks[e]
    }
    if (!Object.keys(d.hooks).length) delete d.hooks
  }
  const did = []
  for (const f of [join(CLAUDE_HOME, 'settings.json'), join(CODEX_HOME, 'hooks.json')]) {
    if (kitHook(readJson(f)?.hooks || {})) { edit(f, strip, false); did.push(near(f)) }
  }
  const link = join(CLAUDE_HOME, 'skills', 'shoal') // the kit linked its skill into Claude Code's folder
  try { if (lstatSync(link).isSymbolicLink() && realpathSync(link) === realpathSync(SKILL)) { unlinkSync(link); did.push(near(link)) } } catch {}
  return did
}

/** Every plugin folder this computer has written, for status and doctor. */
export const pluginDirs = () => { try { return readdirSync(join(DIR, 'plugins')) } catch { return [] } }
