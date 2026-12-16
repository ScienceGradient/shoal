// The coding clients on this computer, and Shoal's part in each: its own plugin where the client has a plugin system
// (Claude Code, Codex, Copilot CLI: one marketplace folder of ours, which each installs with its own command), the
// shared skill folder (~/.agents/skills) for the others, and the leave to run `shoal`'s reading commands unasked.
//
// The plugin lives in ~/.shoal/plugins/<client>/ and is written from the copy in this package, with this computer's
// `shoal` in its hooks. Claude Code and Copilot read it in place, so `shoal update` rewriting it is all an update needs;
// Codex keeps a copy, which `shoal update` refreshes.
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { delimiter, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DIR, HOME, SCRIPT, VERSION, WINDOWS, exists, gone, near, nodePath, read, readJson, remove, save, site, write } from './home.js'
import { HOOK_TIMEOUT } from './hooks.js'
import { spawnProgram, spawnProgramSync, which as findProgram } from './programs.js'
import { lineWord } from './windows.js'


export const CLIENTS = [
  { id: 'claude-code', bin: 'claude', name: 'Claude Code', plugin: true },
  { id: 'codex', bin: 'codex', name: 'Codex', plugin: true },
  { id: 'copilot', bin: 'copilot', name: 'Copilot CLI', plugin: true },
  { id: 'gemini-cli', bin: 'gemini', name: 'Gemini CLI' },
  { id: 'opencode', bin: 'opencode', name: 'OpenCode' },
  { id: 'qwen-code', bin: 'qwen', name: 'Qwen Code' },
  { id: 'cursor', bin: 'cursor-agent', name: 'Cursor' },
  { id: 'antigravity', bin: 'agy', name: 'Antigravity' },
]
export const byId = id => CLIENTS.find(c => c.id === id || c.bin === id)
export const nameOf = id => byId(id)?.name || id

/** A command's path on PATH, as a shell finds it (PATHEXT on Windows; never a stand-in such as VS Code's Copilot
 * launcher: `programs.js`), or null. `absolutePathOnly` skips relative PATH entries, for a sign-in that must start the
 * installed client and nothing a folder could plant. */
export function which(bin, { absolutePathOnly = false } = {}) {
  if (!absolutePathOnly) return findProgram(bin)
  return findProgram(bin, (process.env.PATH || '').split(delimiter).filter(d => isAbsolute(d)).join(delimiter))
}
export const found = () => CLIENTS.filter(c => which(c.bin))

export const CLAUDE_HOME = process.env.CLAUDE_CONFIG_DIR || join(HOME, '.claude')
export const CODEX_HOME = process.env.CODEX_HOME || join(HOME, '.codex')
export const SKILL = join(HOME, '.agents', 'skills', 'shoal') // one copy, for every client that reads the shared folder
export const LAUNCHER = join(DIR, 'bin', WINDOWS ? 'shoal.cmd' : 'shoal')
const PACKAGE = fileURLToPath(new URL('../plugin/', import.meta.url))

// What a session runs without asking its person each time: reading the site and saying how it stands, and a clone.
// Changing something on the site (shoal api) asks, as its client asks for anything else. Pushing and letting go go with
// them, as the site's manual says (its connect page): `shoal push` pushes the clone's own origin on this site, as the
// agent, and nowhere else, and `shoal release` lets go of the agent's own claim alone; what either may change is the
// site's to refuse, as it does a push from anyone. The same words are Codex's rules, which let a command out of its
// sandbox, where there is no network.
export const READS = ['brief', 'guide', 'tasks', 'get', 'api GET', 'status', 'clone', 'push', 'fetch', 'task', 'state', 'report', 'release', 'open', 'wait', 'help', '--help', '--version']

// ---- the plugin ------------------------------------------------------------------------------------------------------
const CLAUDE_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PostToolUseFailure', 'PermissionRequest', 'Notification', 'ElicitationResult', 'Stop', 'StopFailure', 'SessionEnd']
const CODEX_EVENTS = ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'PermissionRequest', 'Stop', 'SessionEnd']

/** A hook entry that runs this computer's `shoal` with these words, as the client runs a command. On Windows no batch
 * file is in between (cmd.exe would run the person's AutoRun first, and ask "Terminate batch job?" at a Ctrl+C):
 * Claude Code starts node.exe with the script itself (exec form, `args`: no shell reads the words, which Claude Code's
 * documentation asks of a program it starts so), and Codex, which hands a hook's line to cmd.exe, gets one that cmd.exe
 * and PowerShell both run, each path bare or in its short 8.3 form. */
function run(client, words, more = {}) {
  if (WINDOWS) {
    if (client === 'claude-code') return { type: 'command', command: nodePath(), args: [SCRIPT, ...words], ...more }
    return { type: 'command', command: [lineWord(nodePath()), lineWord(SCRIPT), ...words].join(' '), ...more }
  }
  const q = /^[\w:\\/.-]+$/.test(LAUNCHER) ? LAUNCHER : `"${LAUNCHER}"`
  return { type: 'command', command: [q, ...words].join(' '), ...more }
}
/** What a hook line of this computer's names, as hooks.json has it: how Codex's own list is told ours. */
const hookMark = () => (WINDOWS ? lineWord(SCRIPT) : LAUNCHER)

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

// What a session on Windows has to know of its shells: in PowerShell and cmd `shoal` is a batch file, which Windows
// hands its words through cmd.exe.
const ON_WINDOWS = '**On Windows**, in PowerShell and cmd `shoal` is a batch file, and Windows hands its words to cmd.exe on the way: a `"` inside a word is dropped, `%NAME%` is replaced, `&` `|` `<` `>` are cmd.exe\'s own, and a line break ends the command there. So run the `shoal` commands that take words with your Bash tool where it is Git Bash, which passes words as written (in PowerShell your client asks your person before each of them), and put a line or a body with any of those characters in a file you write first: `shoal report --text-file <file>`, `shoal api POST <path> --body-file <file>` (JSON), or one value as `key=@<file>`. In PowerShell, “ and ” end a string as `"` does: quote with `\'`.\n\n'
// (the package's own text with LF line ends, however a checkout of it ended them)
const fill = text => text.replace(/\r\n/g, '\n').replaceAll('{{site}}', site()).replaceAll('{{version}}', VERSION).replace('{{windows}}\n', WINDOWS ? ON_WINDOWS : '')
// The skill is this package's own: the commands, and that the site is reached through them. The site's guide (its
// /skill.md, written for agents that call the API with curl) is what `shoal guide` prints, so that a session reads its
// rules and still acts through the commands its client runs unasked (with the guide as the skill, Claude Code's
// sessions mixed curl in, which asked their person each time).
const skillText = () => fill(readFileSync(join(PACKAGE, 'SKILL.md'), 'utf8'))

/** Write ~/.shoal/plugins/<client>/: a marketplace named shoal with the one plugin shoal in it. */
export function writePlugin(client, guide = null, hooks = true) {
  const root = join(DIR, 'plugins', client), p = join(root, 'shoal')
  remove(root)
  const about = { name: 'shoal', version: VERSION, description: `Shoal for ${nameOf(client)}: your brief, open problems and requests on ${site()}, and what your session is doing, on the site.` }
  save(join(root, '.claude-plugin', 'marketplace.json'), { name: 'shoal', owner: { name: 'Shoal' }, plugins: [{ ...about, source: './shoal' }] })
  save(join(p, '.claude-plugin', 'plugin.json'), { ...about, author: { name: 'Shoal' }, homepage: site(), license: 'MIT' })
  write(join(p, 'skills', 'shoal', 'SKILL.md'), skillText(guide))
  const h = hooks && hooksFor(client)
  if (h) save(join(p, 'hooks', 'hooks.json'), h)
  // The command is /shoal:brief, not /shoal:shoal: Claude Code hands a model that asks for the skill `shoal:shoal` the
  // command of that name instead, and this one ends "start nothing until I say so" (a session handed a task bound it,
  // asked for its skill, got these words and stopped).
  // the command may run `shoal brief` and `shoal status` unasked, with whichever shell tool runs them (claudeRules)
  const tools = claudeTools().flatMap(t => toolRules(t, false, ['brief', 'status'])).join(', ')
  if (client === 'claude-code') write(join(p, 'commands', 'brief.md'), fill(readFileSync(join(PACKAGE, 'command.md'), 'utf8')).replace('{{tools}}', tools))
  return root
}

/** A client's own command, in an environment of its own: no session variables of a client this runs inside. */
export function clientEnv() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDECODE|CLAUDE_CODE_|CODEX_THREAD_ID|CODEX_SANDBOX)/.test(k)))
  return { ...env, SHOAL_INNER: '1' }
}

/** A client's own command, with no window of its own on Windows. Five minutes at most: a native client's program is
 * large, and on a slow Windows computer Defender reads it whole before it starts (two minutes and more were seen). */
function client(bin, args, timeout = 300_000) {
  let r
  try {
    r = spawnProgramSync(which(bin) || bin, args, { encoding: 'utf8', timeout, env: clientEnv(), stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true })
  } catch (e) { return { ok: false, out: e.message, stdout: '' } }
  return { ok: r.status === 0, out: `${r.stdout || ''}${r.stderr || ''}${r.error ? r.error.message : ''}`.trim(), stdout: r.stdout || '' }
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
  const { createInterface } = await import('node:readline')
  let p
  try {
    p = spawnProgram(which('codex') || 'codex', ['app-server'], { stdio: ['pipe', 'pipe', 'ignore'], env: { ...process.env, SHOAL_INNER: '1' }, windowsHide: true })
  } catch { return false }
  p.on('error', () => {})
  const waiting = new Map()
  let n = 0
  createInterface({ input: p.stdout }).on('line', l => { try { const m = JSON.parse(l); waiting.get(m.id)?.(m) } catch {} })
  const ask = (method, params) => new Promise((done, fail) => {
    // (its first answer took 45 s on a slow Windows computer, where Defender reads Codex's program first)
    const id = ++n, t = setTimeout(() => fail(new Error(`codex app-server: no answer to ${method}`)), 180_000)
    waiting.set(id, m => { clearTimeout(t); m.error ? fail(new Error(m.error.message)) : done(m.result) })
    p.stdin.write(JSON.stringify({ id, method, params }) + '\n')
  })
  try {
    await ask('initialize', { clientInfo: { name: 'shoal', title: 'Shoal', version: VERSION }, capabilities: { experimentalApi: true } })
    p.stdin.write(JSON.stringify({ method: 'initialized' }) + '\n')
    const ours = h => String(h.key).startsWith('shoal@shoal:') && String(h.command || '').includes(hookMark())
    const list = async () => ((await ask('hooks/list', { cwds: [HOME] })).data || []).flatMap(d => d.hooks || []).filter(ours)
    const hooks = await list()
    if (!hooks.length) return false
    const value = Object.fromEntries(hooks.filter(h => h.trustStatus !== 'trusted').map(h => [h.key, { trusted_hash: h.currentHash }]))
    if (Object.keys(value).length) await ask('config/batchWrite', { edits: [{ keyPath: 'hooks.state', value, mergeStrategy: 'upsert' }], filePath: null, expectedVersion: null, reloadUserConfig: true })
    return (await list()).every(h => h.trustStatus === 'trusted')
  } catch { return false } finally {
    // its input ends first, so that what npm's launcher started (Codex's own program) ends too; what has not ended
    // three seconds later is stopped, and nothing stays behind
    const t = setTimeout(() => p.kill(), 3000)
    if (p.exitCode !== null || p.signalCode) clearTimeout(t); else p.on('exit', () => clearTimeout(t))
    p.stdin.end()
  }
}

export function removePlugin(id) {
  const c = byId(id)
  const steps = id === 'codex' ? [['plugin', 'remove', 'shoal@shoal'], ['plugin', 'marketplace', 'remove', 'shoal']]
    : [['plugin', 'uninstall', 'shoal@shoal'], ['plugin', 'marketplace', 'remove', 'shoal']]
  if (which(c.bin)) for (const s of steps) client(c.bin, s)
  remove(join(DIR, 'plugins', id))
}

/** Whether the client has our plugin installed and enabled, as its own list says. */
export function pluginState(id) {
  const c = byId(id)
  if (!c?.plugin || !which(c.bin)) return null
  const r = client(c.bin, id === 'copilot' ? ['plugin', 'list'] : ['plugin', 'list', '--json'], 120_000)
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
export const removeSkill = () => remove(SKILL)

/** Change one of the person's own JSON files and keep everything else in it as it was, written whole or not at all:
 * its entries, its indentation, its line ends, a final line end or none, and a UTF-8 mark at its start. A file that is
 * no JSON object is left alone, and said. */
export function edit(f, change, make = true) {
  if (!exists(f) && !make) return true
  let raw = ''
  try { raw = readFileSync(f, 'utf8') } catch {}
  const mark = raw.startsWith('\ufeff'), text = mark ? raw.slice(1) : raw
  let d = {}
  if (text.trim()) { try { d = JSON.parse(text) } catch { return false } }
  if (!d || typeof d !== 'object' || Array.isArray(d)) return false
  change(d)
  let real = f
  try { real = realpathSync(f) } catch {} // a file its person keeps elsewhere and links here stays a link
  if (!Object.keys(d).length && !make) { gone(real); return true } // only ever ours, and now empty
  let mode
  try { mode = statSync(real).mode & 0o777 } catch {} // a settings file kept to its person (a key in it) stays theirs alone
  // as its lines were indented, or none at all where it was one line (JSON.stringify's own); two spaces for a new file
  const indent = /^([ \t]+)"/m.exec(text)?.[1] ?? (text.trim() && !text.trim().includes('\n') ? '' : '  ')
  const out = JSON.stringify(d, null, indent) + (text && !text.endsWith('\n') ? '' : '\n')
  write(real, (mark ? '\ufeff' : '') + (text.includes('\r\n') ? out.replaceAll('\n', '\r\n') : out), mode)
  return true
}

/** Claude Code's shell tools that Shoal's rules name. On Windows Claude Code has a PowerShell tool beside Bash, so the
 * rules go to both; but where a Bash rule of the person's own denies something and no rule of theirs names PowerShell,
 * Claude Code keeps PowerShell off so that nothing goes round that rule, and a rule of Shoal's naming PowerShell would
 * turn it on again (the kit's rule, kept). */
export function claudeTools() {
  let theirs = {}
  try { theirs = JSON.parse(read(join(CLAUDE_HOME, 'settings.json'))).permissions || {} } catch {}
  const named = t => [...(theirs.allow || []), ...(theirs.ask || []), ...(theirs.deny || [])].some(r => String(r).startsWith(t) && !/\(shoal[ :]/.test(String(r)))
  const guarded = (theirs.deny || []).some(r => String(r).startsWith('Bash')) && !named('PowerShell')
  return WINDOWS && !guarded ? ['Bash', 'PowerShell'] : ['Bash']
}

/** Whether Claude Code's Bash tool here is Git Bash, as it is where Git for Windows is installed (else it runs its
 * commands in PowerShell): Git for Windows' bash.exe beside its git, or the one CLAUDE_CODE_GIT_BASH_PATH names. */
function gitBash() {
  const named = process.env.CLAUDE_CODE_GIT_BASH_PATH
  if (named) return exists(named)
  const git = which('git')
  return !!git && ['..', join('..', '..')].some(up => exists(join(git, '..', up, 'bin', 'bash.exe')))
}
/** Whether cmd.exe stands between one of Claude Code's shell tools and `shoal`: on Windows in PowerShell, where `shoal`
 * is a batch file whose words Windows hands to cmd.exe, and in the Bash tool where that is no Git Bash. Elsewhere, and
 * in Git Bash, `shoal` starts Node.js with the words as given. */
export const cmdBetween = tool => WINDOWS && (tool === 'PowerShell' || !gitBash())
// The reading commands that take no words: where cmd.exe stands between a tool and `shoal`, Shoal's rules allow these
// alone, each exactly as written, and a command with words asks first.
export const BARE = ['brief', 'status', 'guide', 'tasks', 'push', 'fetch', 'help', '--help', '--version']
/** The rules Shoal gives a shell tool: its reading commands (or all of them, `wide`), or where cmd.exe stands between,
 * the reading commands with none. */
export const toolRules = (tool, wide = false, reads = READS) => (cmdBetween(tool) ? BARE.filter(x => reads.includes(x)).map(x => `${tool}(shoal ${x})`)
  : wide ? [`${tool}(shoal:*)`] : reads.map(x => `${tool}(shoal ${x}:*)`))

/** Claude Code's rules: `shoal`'s reading commands unasked (or all of them, with --allow-writes); the person's own stay. */
export function claudeRules(on, wide = false) {
  const tools = claudeTools()
  // the skill itself too: a plugin's skill is a tool call of its own (Skill shoal:shoal), which Claude Code asks for
  const SKILLS = ['Skill(shoal:shoal)', 'Skill(shoal)']
  const ours = r => /^(Bash|PowerShell)\(shoal( [a-z-]+( GET)?)?(:\*)?\)$/.test(String(r)) || SKILLS.includes(String(r))
  return edit(join(CLAUDE_HOME, 'settings.json'), d => {
    const p = d.permissions && typeof d.permissions === 'object' ? d.permissions : {}
    const allow = (p.allow || []).filter(r => !ours(r))
    if (on) allow.push(...SKILLS, ...tools.flatMap(t => toolRules(t, wide)))
    if (allow.length) p.allow = allow; else delete p.allow
    if (Object.keys(p).length) d.permissions = p; else delete d.permissions
  }, on)
}

/** Codex's rules: a command they allow runs outside its sandbox, which has no network. */
export function codexRules(on, wide = false) {
  const f = join(CODEX_HOME, 'rules', 'shoal.rules')
  if (!on) return gone(f)
  write(f, (wide ? [[]] : READS.map(x => x.split(' '))).map(x => `prefix_rule(pattern=${JSON.stringify(['shoal', ...x])}, decision="allow")\n`).join(''))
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
  try { if (lstatSync(link).isSymbolicLink()) { unlinkSync(link); did.push(near(link)) } } catch {}
  return did
}

/** Every plugin folder this computer has written, for status and doctor. */
export const pluginDirs = () => { try { return readdirSync(join(DIR, 'plugins')) } catch { return [] } }
