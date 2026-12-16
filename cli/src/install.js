// The CLI's own place on this computer. `npx @shoalclub/cli` runs from npm's cache, which comes and goes: login copies
// the package (it has no dependencies, so its folder is all of it) to ~/.shoal/cli/<version>/, and ~/.shoal/bin/shoal
// runs it with the Node.js it was installed with. Hooks name that launcher by its full path, so a client started from
// a dock icon, with a PATH of its own, still finds it; terminals find it through a link in a folder on their PATH.
//
// Windows has no such links for a standard user, and its shells look for different files: ~\.shoal\bin holds
// shoal.cmd for PowerShell and cmd, and shoal for Git Bash, and that folder goes on the user's PATH. Hooks there start
// node.exe with the script themselves (clients.js), so no batch file stands between a client and a hook.
import { execFileSync } from 'node:child_process'
import { readFileSync, accessSync, constants, cpSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, renameSync, symlinkSync, unlinkSync } from 'node:fs'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DIR, HOME, SCRIPT, VERSION, WINDOWS, exists, near, nodePath, ownHome, patiently, read, remove, save, write } from './home.js'
import { LAUNCHER, which } from './clients.js'
import * as win from './windows.js'

const PKG = resolve(fileURLToPath(new URL('..', import.meta.url)))
const HERE = join(DIR, 'cli', VERSION)
const same = (a, b) => (WINDOWS ? resolve(a).toLowerCase() === resolve(b).toLowerCase() : resolve(a) === resolve(b))
const onPath = d => (process.env.PATH || '').split(delimiter).some(p => p && same(p, d))
const writable = d => { try { accessSync(d, constants.W_OK); return true } catch { return false } }

/** Copy this package to ~/.shoal/cli/<version> (unless it runs from there, or SHOAL_CLI_LINK says to run it in place,
 * as from a checkout), point the launcher at it, and keep only this version and the one before. */
/** Whether a copy already holds exactly what this package would put there: the same files, the same bytes. A build of
 * the same version lands on the same folder (0.3.0 twice), so the version alone cannot say the copy is this build: an
 * app that carries a newer command under the same number would leave the old one running. */
export function sameTree(a, b) {
  const skip = /[\\/](node_modules|test|\.git)([\\/]|$)/ // what the copy leaves out, as below
  const list = (dir, base) =>
    readdirSync(dir, { withFileTypes: true }).flatMap(e => {
      const p = join(dir, e.name), rel = p.slice(base.length)
      if (skip.test(rel)) return []
      return e.isDirectory() ? list(p, base) : [[rel, p]]
    })
  let left, right
  try { left = list(a, a).sort((x, y) => (x[0] < y[0] ? -1 : 1)); right = list(b, b).sort((x, y) => (x[0] < y[0] ? -1 : 1)) } catch { return false }
  if (left.length !== right.length) return false
  return left.every(([rel, file], i) => {
    const other = right[i]
    if (rel !== other[0]) return false
    try { return readFileSync(file).equals(readFileSync(other[1])) } catch { return false }
  })
}

export function installSelf() {
  // The same folder can be written two ways (/tmp is /private/tmp on a Mac, a home may be a link): only its real path
  // says whether this runs from the copy already, and the copy that runs is never the one taken away.
  const real = p => { try { return realpathSync(p) } catch { return resolve(p) } }
  if (!process.env.SHOAL_CLI_LINK && !same(real(PKG), real(HERE)) && !sameTree(PKG, HERE)) {
    const next = `${HERE}.${process.pid}.new`
    remove(next)
    cpSync(PKG, next, { recursive: true, filter: s => !/[\\/](node_modules|test|\.git)([\\/]|$)/.test(s.slice(PKG.length)) })
    remove(HERE)
    patiently(() => renameSync(next, HERE))
  }
  const node = nodePath()
  const was = /[\\/]cli[\\/]([^\\/]+)[\\/]bin[\\/]shoal\.js/.exec(read(LAUNCHER))?.[1]
  if (was && was !== VERSION) write(join(DIR, 'cli', '.previous'), was + '\n') // kept, so a bad update can go back
  if (WINDOWS) writeLaunchers(dirname(LAUNCHER), node)
  else write(LAUNCHER, `#!/bin/sh\n# Shoal's command: the CLI in ${near(dirname(dirname(SCRIPT)))}, run by the Node.js it was installed with, or the one on PATH.\nn="${node}"\n[ -x "$n" ] || n=node\nexec "$n" "${SCRIPT}" "$@"\n`, 0o755)
  // for a program that starts the command (the desktop app): what the launchers start, by full paths, so that it starts
  // that itself and no shell or batch file reads the words it passes (on Windows shoal.cmd names them as cmd.exe reads them)
  save(join(dirname(LAUNCHER), 'shoal.json'), { node, entry: SCRIPT, version: VERSION })
  const versions = (() => { try { return readdirSync(join(DIR, 'cli')) } catch { return [] } })()
  const keep = new Set([VERSION, read(join(DIR, 'cli', '.previous')).trim()])
  for (const v of versions) if (!keep.has(v) && v !== '.previous') remove(join(DIR, 'cli', v))
  return putOnPath()
}

/** The two launchers Windows' shells find, in a folder: shoal.cmd for PowerShell and cmd (a .ps1 would not run where
 * scripts are off, as they are by default), and shoal for Git Bash, where Claude Code's Bash tool runs, which looks for
 * no .cmd. Each runs the CLI with the Node.js it was installed with, or the one on PATH once that is gone (fnm,
 * nvm-windows). cmd.exe reads a batch file in the console's code page, so shoal.cmd holds ASCII alone: the user's folder
 * is %USERPROFILE%, any other path its 8.3 form. The Git Bash one turns off Git Bash's rewriting of words that look like
 * paths (`shoal get /`), and says whether its output is a terminal (Git Bash's own window shows Node.js a pipe). */
function writeLaunchers(at, node) {
  const n = win.batchPath(node), e = win.batchPath(SCRIPT) || SCRIPT
  const cmd = ['@echo off', 'rem Shoal\'s command, written by shoal login (and shoal update): the CLI, run by Node.js.', 'setlocal',
    ...(n ? [`set "SHOAL_NODE=${n}"`, 'if not exist "%SHOAL_NODE%" set "SHOAL_NODE=node"'] : ['set "SHOAL_NODE=node"']),
    `"%SHOAL_NODE%" "${e}" %*`, '']
  const quoted = s => `'${s.replace(/\\/g, '/').replace(/'/g, `'\\''`)}'`
  const sh = ['#!/bin/sh', '# Shoal\'s command for Git Bash, written by shoal login (shoal.cmd beside it is the one for PowerShell and cmd).',
    `n=${quoted(node)}`, '[ -x "$n" ] || n=node', '[ -t 1 ] && export SHOAL_SH_TTY=1',
    'if [ -z "${MSYS_NO_PATHCONV+x}${MSYS2_ARG_CONV_EXCL+x}" ]; then export MSYS_NO_PATHCONV=1 MSYS2_ARG_CONV_EXCL=\'*\' SHOAL_SH_PATHCONV=off; fi',
    `exec "$n" ${quoted(SCRIPT)} "$@"`, '']
  write(join(at, 'shoal.cmd'), cmd.join('\r\n'))
  write(join(at, 'shoal'), sh.join('\n'))
}

/** A launcher of Shoal's own: this command's (it names .shoal\cli) or the site's earlier kit's (.shoal\shoal.py). */
const ours = text => /\.shoal[\\/](cli[\\/]|shoal\.py)/i.test(text)
const kits = text => /\.shoal[\\/]shoal\.py/i.test(text)

/** `shoal` in a folder terminals look in: ~/.local/bin when it is on the PATH (or nothing better is), else the first
 * folder of the person's own on it. Another program's `shoal` there is left alone, and said. The site's earlier kit's
 * launcher is ours to replace. Returns lines for the person. */
function putOnPath() {
  if (WINDOWS) return windowsPath()
  // Folders other homes share (Homebrew's, /usr/local/bin) only for the person's own home: a test or a second
  // SHOAL_HOME must never point the computer's `shoal` at itself.
  const own = ownHome()
  let bin = process.env.SHOAL_BIN || join(HOME, '.local', 'bin')
  if (!process.env.SHOAL_BIN && !onPath(bin) && own) bin = [join(HOME, 'bin'), '/opt/homebrew/bin', '/usr/local/bin'].find(d => onPath(d) && exists(d) && writable(d)) || bin
  const link = join(bin, 'shoal'), said = []
  try {
    const st = lstatSync(link)
    const to = st.isSymbolicLink() ? readlinkSync(link) : ''
    // ours: a link to this launcher, the Slurm commands' link (slurm.sh), or the site's earlier kit's launcher
    const mine = st.isSymbolicLink() ? resolve(bin, to) === LAUNCHER || /(^|\/)slurm$/.test(to) : /\.shoal\/shoal\.py/.test(read(link))
    if (!mine) return [`${near(link)} is another program's \`shoal\`${to ? ` (it leads to ${near(to)})` : ''}: left alone. Run Shoal's as ${near(LAUNCHER)}, or name a folder for it: SHOAL_BIN=<folder> shoal login.`]
    unlinkSync(link)
  } catch {}
  mkdirSync(bin, { recursive: true })
  symlinkSync(LAUNCHER, link)
  if (!onPath(bin)) said.push(...addToRc(bin))
  const first = which('shoal')
  if (first && resolve(first) !== resolve(link) && onPath(bin) && !/[\\/]_npx[\\/]/.test(first)) said.push(`Another \`shoal\` comes first on your PATH (${first}); Shoal's is ${near(link)}.`)
  return said
}

/** Where no folder on the PATH could take the command, the shell's own profile learns of ~/.local/bin, once. */
function addToRc(bin) {
  if (bin !== join(HOME, '.local', 'bin') || process.env.SHOAL_HOME) return []
  const shell = basename(process.env.SHELL || '')
  const rc = shell === 'zsh' ? join(HOME, '.zshrc') : shell === 'bash' ? (exists(join(HOME, '.bashrc')) ? join(HOME, '.bashrc') : join(HOME, '.profile')) : shell === 'fish' ? null : join(HOME, '.profile')
  if (!rc || /\.local\/bin/.test(read(rc))) return [`Open a new terminal to find \`shoal\` (it is in ${near(bin)}).`]
  write(rc, read(rc) + '\n# Shoal: where the shoal command is\nexport PATH="$HOME/.local/bin:$PATH"\n')
  return [`Added ~/.local/bin to your PATH in ${near(rc)}: terminals opened from now on find \`shoal\`.`]
}

/** On Windows the launchers' folder goes on the user's PATH (SHOAL_BIN names another for them), and the site's earlier
 * kit's `shoal` becomes this one where it is (~\.local\bin): that folder comes first on the PATH of computers the kit
 * signed in, and of the clients already running there, so from now on every terminal and session finds this one.
 * Another program's `shoal` is left alone, and said. The user's PATH is touched only from the person's own folder: a
 * test's never points the computer's `shoal` at itself. */
function windowsPath() {
  const said = [], home = dirname(LAUNCHER), node = nodePath()
  const bin = process.env.SHOAL_BIN ? resolve(process.env.SHOAL_BIN) : home
  for (const d of [bin, join(HOME, '.local', 'bin')]) {
    if (same(d, home)) continue
    const there = ['shoal.cmd', 'shoal'].map(f => join(d, f)).filter(exists)
    const theirs = there.find(f => !ours(read(f)))
    if (theirs) { said.push(`${near(theirs)} is another program's \`shoal\`: left alone.${same(d, bin) ? '' : ` Shoal's is ${near(LAUNCHER)}.`}`); continue }
    if (!same(d, bin) && !there.length) continue // no kit was there: nothing to take over
    const kit = there.some(f => kits(read(f)))
    writeLaunchers(d, node)
    if (kit) said.push(`The earlier kit's \`shoal\` in ${near(d)} is this command now.`)
  }
  if (!ownHome()) return onPath(bin) ? said : [...said, `Add ${bin} to your PATH to run \`shoal\` from any terminal.`]
  const done = win.addToUserPath(bin)
  if (done === 'added') said.push(`Added ${near(bin)} to your PATH: terminals you open from now on find \`shoal\`. Start again the clients open now (and the app that started them), so that their sessions do too.`)
  else if (!done) said.push(`Add ${bin} to your PATH to run \`shoal\` from any terminal.`)
  else if (!onPath(bin) && !which('shoal')) said.push('Open a new terminal to find `shoal`.')
  const first = which('shoal') // npx's own copy (its folder is on PATH while it runs) is this command
  if (first && !ours(read(first)) && !/[\\/]_npx[\\/]/.test(first)) said.push(`Another \`shoal\` comes first on your PATH (${first}); Shoal's is ${near(join(bin, 'shoal.cmd'))}.`)
  return said
}

// ---- shoal:// without the app ----------------------------------------------------------------------------------------
// A link on the site ("start it on my computer") is shoal://v1/run?…. The desktop app takes such links where it is
// installed. Without it, on a Mac a small handler of this CLI's does, and opens Terminal on the task; on Windows the
// user's registry names Node.js with this CLI, which shows in a console window of its own what it would start and asks
// before it starts anything (`shoal open-url`).
export const LINK_APP = join(HOME, 'Applications', 'Shoal Link.app')
const LSREGISTER = '/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister'
export const theApp = () => ['/Applications', join(HOME, 'Applications')].flatMap(d => [join(d, 'Shoal Workbench.app'), join(d, 'Shoal.app')]).find(exists)

/** Make and register the handler (macOS, Windows). Null where the app takes the links, or on another system. The app
 * takes them itself, so a handler made here before it came goes: only one program answers shoal://. On Windows that is
 * the one the user's registry names: this command registers its own only where none, or its own, is there. */
export function linkHandler({ register = !process.env.SHOAL_NO_LINK_HANDLER, at = LINK_APP } = {}) {
  if (WINDOWS) {
    if (!register || !ownHome()) return null
    if (win.linkCommandLine() && !win.ownLink()) return null // the app's, or another program's: left to it
    return win.registerLink(nodePath(), SCRIPT) ? 'shoal://' : null
  }
  if (process.platform !== 'darwin') return null
  if (theApp()) { removeLinkHandler(); return null }
  const run = (cmd, a) => execFileSync(cmd, a, { stdio: 'ignore' })
  remove(at)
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
  if (WINDOWS) {
    if (!process.env.SHOAL_NO_LINK_HANDLER && ownHome() && win.ownLink()) win.unregisterLink()
    return
  }
  if (process.platform !== 'darwin' || !exists(LINK_APP)) return
  if (!process.env.SHOAL_NO_LINK_HANDLER) try { execFileSync(LSREGISTER, ['-u', LINK_APP], { stdio: 'ignore' }) } catch {} // never registered where that is set
  remove(LINK_APP)
}

export const installed = () => exists(LAUNCHER)
export const PACKAGE_DIR = PKG
