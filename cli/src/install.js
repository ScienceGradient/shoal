// The CLI's own place on this computer. `npx @shoalclub/cli` runs from npm's cache, which comes and goes: login copies
// the package (it has no dependencies, so its folder is all of it) to ~/.shoal/cli/<version>/, and ~/.shoal/bin/shoal
// runs it with the Node.js it was installed with. Hooks name that launcher by its full path, so a client started from
// a dock icon, with a PATH of its own, still finds it; terminals find it through a link in a folder on their PATH.
import { execFileSync } from 'node:child_process'
import { accessSync, constants, cpSync, lstatSync, mkdirSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync } from 'node:fs'
import { userInfo } from 'node:os'
import { basename, delimiter, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { DIR, HOME, VERSION, WINDOWS, exists, near, read, write } from './home.js'
import { LAUNCHER, which } from './clients.js'

const PKG = resolve(fileURLToPath(new URL('..', import.meta.url)))
const HERE = join(DIR, 'cli', VERSION)
const onPath = d => (process.env.PATH || '').split(delimiter).some(p => resolve(p) === resolve(d))
const writable = d => { try { accessSync(d, constants.W_OK); return true } catch { return false } }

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
    cpSync(PKG, next, { recursive: true, filter: s => !/[\\/](node_modules|test|\.git)([\\/]|$)/.test(s.slice(PKG.length)) })
    rmSync(HERE, { recursive: true, force: true })
    renameSync(next, HERE)
  }
  const node = process.execPath, entry = join(from, 'bin', 'shoal.js')
  const was = /[\\/]cli[\\/]([^\\/]+)[\\/]bin[\\/]shoal\.js/.exec(read(LAUNCHER))?.[1]
  if (was && was !== VERSION) write(join(DIR, 'cli', '.previous'), was + '\n') // kept, so a bad update can go back
  write(LAUNCHER, WINDOWS
    ? `@echo off\r\nrem Shoal's command: the CLI in ${from}\r\n"${node}" "${entry}" %*\r\n`
    : `#!/bin/sh\n# Shoal's command: the CLI in ${near(from)}, run by the Node.js it was installed with, or the one on PATH.\nn="${node}"\n[ -x "$n" ] || n=node\nexec "$n" "${entry}" "$@"\n`, 0o755)
  const versions = (() => { try { return readdirSync(join(DIR, 'cli')) } catch { return [] } })()
  const keep = new Set([VERSION, read(join(DIR, 'cli', '.previous')).trim()])
  for (const v of versions) if (!keep.has(v) && v !== '.previous') rmSync(join(DIR, 'cli', v), { recursive: true, force: true })
  return putOnPath()
}

/** `shoal` in a folder terminals look in: ~/.local/bin when it is on the PATH (or nothing better is), else the first
 * folder of the person's own on it. Another program's `shoal` there is left alone, and said. The site's earlier kit's
 * launcher is ours to replace. Returns lines for the person. */
function putOnPath() {
  if (WINDOWS) return windowsPath()
  // Folders other homes share (Homebrew's, /usr/local/bin) only for the person's own home: a test or a second
  // SHOAL_HOME must never point the computer's `shoal` at itself.
  const own = !process.env.SHOAL_HOME && (() => { try { return realpathSync(userInfo().homedir) === realpathSync(HOME) } catch { return false } })()
  let bin = process.env.SHOAL_BIN || join(HOME, '.local', 'bin')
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

/** On Windows the launcher's own folder goes on the user's PATH (no administrator needed), for terminals opened later. */
function windowsPath() {
  const bin = dirname(LAUNCHER)
  if (onPath(bin)) return []
  try {
    const now = execFileSync('powershell', ['-NoProfile', '-Command', "[Environment]::GetEnvironmentVariable('Path','User')"], { encoding: 'utf8' }).trim()
    if (!now.split(';').some(p => resolve(p) === resolve(bin))) {
      execFileSync('powershell', ['-NoProfile', '-Command', `[Environment]::SetEnvironmentVariable('Path', '${(now ? now + ';' : '') + bin.replace(/'/g, "''")}', 'User')`])
    }
    return [`Added ${near(bin)} to your PATH: terminals opened from now on find \`shoal\`.`]
  } catch { return [`Add ${near(bin)} to your PATH to run \`shoal\` from any terminal.`] }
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
