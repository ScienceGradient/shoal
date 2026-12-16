// Another program, found as its person's shell finds it and started with no shell reading its words on the way. On
// macOS and Linux that is the program itself. On Windows a command on PATH is an .exe or a batch file (.cmd): npm's
// launchers, and this command's own. Windows runs a batch file through cmd.exe, which ends a line at its first line
// break, expands %VAR%, and takes & | < > as its own; so a batch file npm wrote is started as what it starts (Node.js
// and its script), and any other one only with words cmd.exe leaves as they are.
import { spawn, spawnSync } from 'node:child_process'
import { existsSync, readFileSync, statSync } from 'node:fs'
import { delimiter, dirname, join } from 'node:path'
import { Exit, WINDOWS, WSL } from './home.js'

/** The folders of a PATH where a program of this computer's own is looked for. In WSL the Windows side's folders
 * (/mnt/c/…) are left out: what is there belongs to the other computer, and its npm launchers start Windows programs. */
export const pathDirs = (path = process.env.PATH || '', wsl = WSL) => path.split(wsl ? ':' : delimiter).filter(d => d && !(wsl && /^\/mnt\/[a-z]\//i.test(d)))

// Launchers that are not the program they are named after. VS Code's `copilot` fetches and installs Copilot CLI when it
// finds none, which a sign-in must never set off.
const STAND_INS = /[\\/]copilot-shim[\\/]/i

/** A command's path on PATH, as a shell finds it (on Windows by PATHEXT's program extensions: .com .exe .bat .cmd),
 * or null. */
export function which(bin, path) {
  const exts = WINDOWS ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').toLowerCase().split(';').filter(x => ['.com', '.exe', '.bat', '.cmd'].includes(x)) : ['']
  for (const d of pathDirs(path)) {
    for (const x of exts) {
      const p = join(d, bin + x)
      try { if (statSync(p).isFile() && !STAND_INS.test(p)) return p } catch {}
    }
  }
  return null
}

/** What a batch file npm wrote (its cmd-shim) starts: the program it names, or Node.js (the one beside it, else the one
 * on PATH, else this one) and the script it names. Null for any other batch file. */
export function npmShim(file) {
  let text
  try { text = readFileSync(file, 'utf8') } catch { return null }
  const m = /"%~?dp0%?\\([^"%]+)"\s+%\*/.exec(text)
  if (!m) return null
  // npm writes the path with Windows' separators whatever system reads the file, so each part is taken as a part: a
  // backslash is a letter in a name to `join` elsewhere, and the launcher's own folder is where the parts start. A part
  // that walks back (`..`) is no part of what npm writes, and it would put the program this starts anywhere on the drive:
  // a launcher like that is somebody else's, and is started as any other batch file is, through cmd.exe.
  const parts = m[1].split(/[\\/]+/).filter(Boolean)
  if (parts.some(p => p === '..' || p === '.')) return null
  const target = join(dirname(file), ...parts)
  if (/\.exe$/i.test(target)) return { file: target, args: [] }
  if (!/\bnode(\.exe)?\b/i.test(text) || !/\.[cm]?js$/i.test(target)) return null
  const beside = join(dirname(file), 'node.exe')
  return { file: existsSync(beside) ? beside : which('node') || process.execPath, args: [target] }
}

/** How to start a program with these words and no shell: {file, args, options} for spawn. On Windows a batch file of
 * npm's is its Node.js script; any other goes through cmd.exe, each word quoted, and is refused (Exit) for a word that
 * cmd.exe would change: one with a " or a % in it, or a line break. */
export function startable(file, args = []) {
  if (!WINDOWS || !/\.(cmd|bat)$/i.test(file)) return { file, args, options: {} }
  const shim = npmShim(file)
  if (shim) return { file: shim.file, args: [...shim.args, ...args], options: {} }
  if (args.some(a => /["%\r\n]/.test(String(a)))) {
    throw new Exit(`${file} is a batch file, which Windows runs through cmd.exe, and cmd.exe changes words with " or % or a line break in them. Install the program's own .exe, or start it from Git Bash.`)
  }
  const quoted = s => `"${String(s).replace(/(\\+)$/, '$1$1')}"` // a backslash before the closing quote would escape it
  return { file: process.env.ComSpec || 'cmd.exe', args: ['/d', '/v:off', '/s', '/c', `"${[file, ...args].map(quoted).join(' ')}"`], options: { windowsVerbatimArguments: true } }
}

export function spawnProgram(file, args, options = {}) {
  const s = startable(file, args)
  return spawn(s.file, s.args, { ...options, ...s.options })
}

export function spawnProgramSync(file, args, options = {}) {
  const s = startable(file, args)
  return spawnSync(s.file, s.args, { ...options, ...s.options })
}
