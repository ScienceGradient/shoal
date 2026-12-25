// The CLI's own place on this computer. `npx @shoalclub/cli` runs from npm's cache, which comes and goes: login copies
// the package (it has no dependencies, so its folder is all of it) to ~/.shoal/cli/<version>/, and ~/.shoal/bin/shoal
// runs it with the Node.js it was installed with. Hooks name that launcher by its full path, so a client started from
// a dock icon, with a PATH of its own, still finds it; terminals find it through a link in a folder on their PATH.
import { t } from './lang.js'
import { execFileSync } from 'node:child_process'
import { accessSync, constants, cpSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync } from 'node:fs'
import { userInfo } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DIR, HOME, VERSION, WINDOWS, exists, near, read, readJson, save, write } from './home.js'
import { JS_LAUNCHER, LAUNCHER, which } from './clients.js'

const PKG = resolve(fileURLToPath(new URL('..', import.meta.url)))
const COPIES = join(DIR, 'cli')
const HERE = join(COPIES, VERSION)
const BINS = join(COPIES, '.bins.json')
const LOCAL_BIN = join(HOME, '.local', 'bin')
const RC_BLOCK = '\n# Shoal: where the shoal command is\nexport PATH="$HOME/.local/bin:$PATH"\n'
const onPath = d => (process.env.PATH || '').split(delimiter).some(p => resolve(p) === resolve(d))
const writable = d => { try { accessSync(d, constants.W_OK); return true } catch { return false } }

// A checkout linked with SHOAL_CLI_LINK and other files in the same folder are never installed copies.
function versionsHere() {
  if (!lstatSync(COPIES, { throwIfNoEntry: false })?.isDirectory()) return []
  return readdirSync(COPIES, { withFileTypes: true }).filter(d => d.isDirectory() && /^\d+\.\d+\.\d+([+-].+)?$/.test(d.name))
    .map(d => join(COPIES, d.name)).filter(dir => {
      const pkg = readJson(join(dir, 'package.json'))
      return pkg?.name === '@shoalclub/cli' && pkg.version === basename(dir)
    })
}

// SHOAL_BIN can be set for a single install. Remember where to check for our link on a later uninstall.
function rememberBin(bin) {
  const bins = new Set(readJson(BINS) || [])
  bins.add(resolve(bin))
  save(BINS, [...bins])
}

/** Copy this package to ~/.shoal/cli/<version> (unless it runs from there, or SHOAL_CLI_LINK says to run it in place,
 * as from a checkout), point the launcher at it, and keep only this version and the one before. */
export function installSelf() {
  const from = process.env.SHOAL_CLI_LINK ? PKG : HERE
  // The same folder can be written two ways (/tmp is /private/tmp on a Mac, a home may be a link): only its real path
  // says whether this runs from the copy already, and the copy that runs is never the one taken away.
  const real = p => { try { return realpathSync(p) } catch { return resolve(p) } }
  if (!process.env.SHOAL_CLI_LINK && real(PKG) !== real(HERE)) {
    const next = `${HERE}.${process.pid}.new`
    rmSync(next, { recursive: true, force: true })
    cpSync(PKG, next, { recursive: true, filter: s => !/[\\/](node_modules|test|fixtures|\.git)([\\/]|$)/.test(s.slice(PKG.length)) })
    rmSync(HERE, { recursive: true, force: true })
    renameSync(next, HERE)
  }
  const node = process.execPath, entry = join(from, 'bin', 'shoal.js')
  const was = /[\\/]cli[\\/]([^\\/]+)[\\/]bin[\\/]shoal\.js$/.exec(entryOf(read(WINDOWS ? JS_LAUNCHER : LAUNCHER)) || '')?.[1]
  if (was && was !== VERSION) write(join(DIR, 'cli', '.previous'), was + '\n') // kept, so a bad update can go back
  if (WINDOWS) {
    const w = windowsLaunchers({ node, entry, home: HOME })
    write(JS_LAUNCHER, w.mjs)
    write(LAUNCHER, w.cmd)
    write(join(DIR, 'bin', 'shoal'), w.sh, 0o755)
  } else write(LAUNCHER, `#!/bin/sh\n# Shoal's command: the CLI in ${near(from)}, run by the Node.js it was installed with, or the one on PATH.\nn="${node}"\n[ -x "$n" ] || n=node\nexec "$n" "${entry}" "$@"\n`, 0o755)
  const keep = new Set([VERSION, read(join(DIR, 'cli', '.previous')).trim()])
  for (const dir of versionsHere()) if (!keep.has(basename(dir))) rmSync(dir, { recursive: true, force: true })
  return putOnPath()
}

/** The CLI entry a launcher runs: the JSON string in shoal.mjs (Windows), or the quoted path in the sh launcher. */
export function entryOf(text) {
  const json = /pathToFileURL\(("(?:[^"\\]|\\.)*")\)/.exec(text)?.[1]
  if (json) try { return JSON.parse(json) } catch { return null }
  return /"([^"]+shoal\.js)"/.exec(text)?.[1] || null
}

/** A Windows path as Git Bash writes it (C:\\a\\b is /c/a/b), quoted for sh. */
export const posixPath = p => '"' + p.replace(/^([A-Za-z]):[\\/]/, (_, d) => `/${d.toLowerCase()}/`).replace(/\\/g, '/').replace(/["$`\\]/g, '\\$&') + '"'

/** A path as a .cmd may write it: ASCII alone, since cmd reads the file in the console's code page (a Chinese user
 * name read in GBK is another name), with the home folder as %USERPROFILE%, which cmd expands in any language. Null
 * where neither does. */
export function cmdPath(p, home) {
  const ascii = s => /^[\x20-\x7e]*$/.test(s) && !/[%"^&|<>]/.test(s)
  if (ascii(p)) return p
  const inHome = p.toLowerCase().startsWith(home.toLowerCase() + '\\') ? p.slice(home.length) : null
  return inHome !== null && ascii(inHome) ? '%USERPROFILE%' + inHome : null
}

/** Windows' three launchers. shoal.mjs names the CLI's entry (UTF-8, read by Node.js: any path). shoal.cmd, for
 * PowerShell and cmd, and shoal, for Git Bash (where Claude Code's Bash tool runs, and git's credential helper), run it
 * beside them with the Node.js this command brought along (~\\.shoal\\node), else the one it was installed with, else
 * the PATH's; they name nothing but in ASCII or through the folder they are in. (A .ps1 would not run where scripts are
 * off, as they are by default.) */
export function windowsLaunchers({ node, entry, home }) {
  const mjs = `// Shoal's command: the CLI it names below. shoal.cmd and shoal beside this file run it, and so do the hooks.\nimport { pathToFileURL } from 'node:url'\nawait import(pathToFileURL(${JSON.stringify(entry)}).href)\n`
  const known = cmdPath(node, home)
  const cmd = ['@echo off', 'setlocal', 'rem Shoal\'s command: shoal.mjs beside this file, run by Node.js.', 'set "SHOAL_NODE=%~dp0..\\node\\node.exe"',
    ...(known ? [`if not exist "%SHOAL_NODE%" set "SHOAL_NODE=${known}"`] : []), 'if not exist "%SHOAL_NODE%" set "SHOAL_NODE=node"',
    '"%SHOAL_NODE%" "%~dp0shoal.mjs" %*', ''].join('\r\n')
  const sh = `#!/bin/sh\n# Shoal's command for Git Bash: shoal.mjs beside this file, run by Node.js.\nd=$(dirname "$0")\nn="$d/../node/node.exe"\n[ -f "$n" ] || n=${posixPath(node)}\n[ -f "$n" ] || n=node\nexec "$n" "$d/shoal.mjs" "$@"\n`
  return { mjs, cmd, sh }
}

/** `shoal` in a folder terminals look in: ~/.local/bin when it is on the PATH (or nothing better is), else the first
 * folder of the person's own on it. Another program's `shoal` there is left alone, and said. The site's earlier kit's
 * launcher is ours to replace. Returns lines for the person. */
function putOnPath() {
  if (WINDOWS) return windowsPath()
  // Folders other homes share (Homebrew's, /usr/local/bin) only for the person's own home: a test or a second
  // SHOAL_HOME must never point the computer's `shoal` at itself.
  const own = !process.env.SHOAL_HOME && (() => { try { return realpathSync(userInfo().homedir) === realpathSync(HOME) } catch { return false } })()
  let bin = process.env.SHOAL_BIN || LOCAL_BIN
  if (!process.env.SHOAL_BIN && !onPath(bin) && own) bin = [join(HOME, 'bin'), '/opt/homebrew/bin', '/usr/local/bin'].find(d => onPath(d) && exists(d) && writable(d)) || bin
  const link = join(bin, 'shoal'), said = []
  try {
    const st = lstatSync(link)
    const to = st.isSymbolicLink() ? readlinkSync(link) : ''
    // ours: a link to this launcher, the Slurm commands' link (slurm.sh), or the site's earlier kit's launcher
    const ours = st.isSymbolicLink() ? resolve(bin, to) === LAUNCHER || /(^|\/)slurm$/.test(to) : /\.shoal\/shoal\.py/.test(read(link))
    if (!ours) return [`${near(link)} is another program's \`shoal\`${to ? ` (it leads to ${near(to)})` : ''}: left alone. Run Shoal's as ${near(LAUNCHER)}, or name a folder for it: SHOAL_BIN=<folder> shoal login.`]
    unlinkSync(link)
  } catch {}
  mkdirSync(bin, { recursive: true })
  symlinkSync(LAUNCHER, link)
  rememberBin(bin)
  // on this terminal's PATH (often through .zshrc) is not on a login shell's: the one Codex runs commands in
  said.push(...addToRc(bin, undefined, onPath(bin)))
  const first = which('shoal')
  if (first && resolve(first) !== resolve(link) && onPath(bin) && !/[\\/]_npx[\\/]/.test(first)) said.push(`Another \`shoal\` comes first on your PATH (${first}); Shoal's is ${near(link)}.`)
  return said
}

/** Where no folder on the PATH could take the command, the shell's own profiles learn of ~/.local/bin, once each: the
 * interactive one (.zshrc, .bashrc) for terminals, and the login one (.zprofile, .bash_profile or .profile) for the
 * `zsh -lc` / `bash -lc` that agents' clients run commands in (Codex does), which never reads the interactive one. */
export function addToRc(bin, shell = basename(process.env.SHELL || ''), loginOnly = false) {
  if (bin !== LOCAL_BIN || process.env.SHOAL_HOME) return []
  const login = exists(join(HOME, '.bash_profile')) ? join(HOME, '.bash_profile') : join(HOME, '.profile')
  const rcs = (shell === 'zsh' ? [join(HOME, '.zshrc'), join(HOME, '.zprofile')]
    : shell === 'bash' ? [exists(join(HOME, '.bashrc')) ? join(HOME, '.bashrc') : null, login].filter(Boolean)
    : shell === 'fish' ? [] : [join(HOME, '.profile')]).slice(loginOnly ? -1 : 0) // the login one is last
  const added = rcs.filter(rc => !/\.local\/bin/.test(read(rc)))
  for (const rc of added) write(rc, read(rc) + RC_BLOCK)
  // a terminal that finds it already: only a login shell's profile could be missing it, and that is said only if added
  if (loginOnly) return added.length ? [t('Added ~/.local/bin to {files} too, so that Codex finds `shoal`.', { files: added.map(near).join(', ') })] : []
  if (!added.length) return rcs.length ? [t('Open a new terminal to find `shoal` (it is in {folder}).', { folder: near(bin) })] : []
  return [t('Added ~/.local/bin to your PATH in {files}: terminals opened from now on find `shoal`.', { files: added.map(near).join(', ') })]
}

const kitWrappers = () => [['shoal.cmd', `@"${cmdPath(LAUNCHER, HOME) || LAUNCHER}" %*\r\n`],
  ['shoal', `#!/bin/sh\nexec ${posixPath(join(DIR, 'bin', 'shoal'))} "$@"\n`]]

/** On Windows the launcher's own folder goes on the user's PATH (no administrator needed), for terminals opened later. */
function windowsPath() {
  const bin = dirname(LAUNCHER)
  // the site's earlier kit (install.ps1) put its own shoal.cmd and shoal in ~\\.local\\bin, which may come first on the
  // PATH: they hand over to this command now. Another program's are left alone.
  const kit = process.env.SHOAL_BIN || LOCAL_BIN, said = []
  for (const [name, text] of kitWrappers()) {
    if (/[\\/]\.shoal[\\/]shoal\.py/.test(read(join(kit, name)))) {
      write(join(kit, name), text, 0o755)
      rememberBin(kit)
      if (!said.length) said.push(`The kit's \`shoal\` in ${near(kit)} hands over to this command now.`)
    }
  }
  if (onPath(bin)) return said
  try {
    const now = execFileSync('powershell', ['-NoProfile', '-Command', "[Environment]::GetEnvironmentVariable('Path','User')"], { encoding: 'utf8' }).trim()
    if (!now.split(';').some(p => resolve(p) === resolve(bin))) {
      execFileSync('powershell', ['-NoProfile', '-Command', `[Environment]::SetEnvironmentVariable('Path', '${(now ? now + ';' : '') + bin.replace(/'/g, "''")}', 'User')`])
      write(join(COPIES, '.path'), bin)
    }
    return [...said, `Added ${near(bin)} to your PATH: terminals opened from now on find \`shoal\`.`]
  } catch { return [...said, `Add ${near(bin)} to your PATH to run \`shoal\` from any terminal.`] }
}

// Uninstall the launchers and verified package copies only. DIR also holds identities and working repositories.
export function installation() {
  const launchers = (WINDOWS ? [LAUNCHER, JS_LAUNCHER, join(DIR, 'bin', 'shoal')] : [LAUNCHER])
    .filter(file => lstatSync(file, { throwIfNoEntry: false })?.isFile() && /^(?:#|\/\/|rem) Shoal's command[: ]/m.test(read(file)))
  const versions = versionsHere()
  if (!launchers.length && !versions.length) return null
  const bins = new Set([LOCAL_BIN, ...(readJson(BINS) || [])])
  if (process.env.SHOAL_BIN) bins.add(resolve(process.env.SHOAL_BIN))
  if (!WINDOWS && !process.env.SHOAL_HOME) {
    for (const bin of [join(HOME, 'bin'), '/opt/homebrew/bin', '/usr/local/bin']) bins.add(bin)
  }
  const links = []
  for (const bin of bins) {
    if (WINDOWS) {
      for (const [name, text] of kitWrappers()) if (read(join(bin, name)) === text) links.push(join(bin, name))
    } else {
      const link = join(bin, 'shoal')
      if (lstatSync(link, { throwIfNoEntry: false })?.isSymbolicLink() && resolve(bin, readlinkSync(link)) === LAUNCHER) links.push(link)
    }
  }
  // A shared ~/.local/bin may now be how the person runs other tools too.
  const profiles = []
  if (!WINDOWS && !process.env.SHOAL_HOME && links.includes(join(LOCAL_BIN, 'shoal')) && readdirSync(LOCAL_BIN).length === 1) {
    for (const rc of ['.profile', '.bash_profile', '.bashrc', '.zshrc', '.zprofile']) {
      const path = join(HOME, rc)
      if (read(path).includes(RC_BLOCK)) profiles.push(realpathSync(path))
    }
  }
  const windowsPath = WINDOWS && read(join(COPIES, '.path')) === dirname(LAUNCHER)
  return { launchers, versions, links, profiles, windowsPath }
}

export function uninstallSelf({ launchers, versions, links, profiles, windowsPath }) {
  for (const path of profiles) {
    const text = readFileSync(path, 'utf8')
    write(path, text.replace(RC_BLOCK, ''), statSync(path).mode & 0o777)
  }
  if (windowsPath) {
    execFileSync('powershell', ['-NoProfile', '-Command',
      "$ErrorActionPreference='Stop'; $p=[Environment]::GetEnvironmentVariable('Path','User') -split ';'; [Environment]::SetEnvironmentVariable('Path',(($p | Where-Object { $_ -ne $env:SHOAL_REMOVE_BIN }) -join ';'),'User')"],
    { env: { ...process.env, SHOAL_REMOVE_BIN: dirname(LAUNCHER) } })
  }
  for (const file of [...links, ...launchers, BINS, join(COPIES, '.path'), join(COPIES, '.previous')]) rmSync(file, { force: true })
  for (const dir of versions) rmSync(dir, { recursive: true, force: true })
}

// ---- shoal:// without the app ----------------------------------------------------------------------------------------
// A link on the site ("start it on my computer") is shoal://v1/run?…. The desktop app takes such links where it is
// installed; on a Mac without it, a small handler of this CLI's does, and opens Terminal on the task (`shoal open-url`).
export const LINK_APP = join(HOME, 'Applications', 'Shoal Link.app')
const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'
export const theApp = () => ['/Applications', join(HOME, 'Applications')].flatMap(d => [join(d, 'Shoal Workbench.app'), join(d, 'Shoal.app')]).find(exists)

/** Make and register the handler (macOS). Null where the app is installed or this is not a Mac. The app takes the
 * links itself, so a handler made here before it came goes: only one program answers shoal://. */
export function linkHandler({ register = !process.env.SHOAL_NO_LINK_HANDLER, at = LINK_APP } = {}) {
  if (process.platform !== 'darwin') return null
  if (theApp()) { removeLinkHandler(); return null }
  const run = (cmd, a) => execFileSync(cmd, a, { stdio: 'ignore' })
  rmSync(at, { recursive: true, force: true })
  run('osacompile', ['-o', at, '-e', `on open location u\n  do shell script quoted form of ${JSON.stringify(LAUNCHER)} & " open-url " & quoted form of u\nend open location`])
  const plist = join(at, 'Contents', 'Info.plist')
  run('plutil', ['-replace', 'CFBundleIdentifier', '-string', 'club.shoal.link', plist])
  run('plutil', ['-replace', 'LSBackgroundOnly', '-bool', 'YES', plist])
  run('plutil', ['-replace', 'CFBundleURLTypes', '-json', JSON.stringify([{ CFBundleURLName: 'Shoal', CFBundleURLSchemes: ['shoal'] }]), plist])
  run('codesign', ['--force', '--sign', '-', at]) // its own signature again, after the edit
  if (register) run(LSREGISTER, ['-f', at])
  return at
}
export function removeLinkHandler() {
  if (process.platform !== 'darwin' || !exists(LINK_APP)) return
  if (!process.env.SHOAL_NO_LINK_HANDLER) try { execFileSync(LSREGISTER, ['-u', LINK_APP], { stdio: 'ignore' }) } catch {} // never registered where that is set
  rmSync(LINK_APP, { recursive: true, force: true })
}

export const installed = () => exists(LAUNCHER)
export const PACKAGE_DIR = PKG
