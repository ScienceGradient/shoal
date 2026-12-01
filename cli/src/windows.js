// What only Windows asks of this command: paths in the forms cmd.exe and PowerShell both read, the user's PATH in the
// registry, and the handler of shoal:// links where the desktop app is not installed. Nothing here runs elsewhere.
//
// The registry is reached through Windows' own programs (reg.exe, and PowerShell where a value has to be read whole):
// Node.js has no way to it of its own. reg.exe prints in the console's code page, so what it reads is only ever looked
// at, never written back.
import { spawnSync } from 'node:child_process'
import { join } from 'node:path'
import { HOME } from './home.js'

const SYSTEM32 = join(process.env.SystemRoot || process.env.windir || 'C:\\Windows', 'System32')
/** One of Windows' own programs, by its full path: never another program of the same name earlier on PATH. */
export const systemProgram = name => join(SYSTEM32, name)
const quietly = { windowsHide: true, timeout: 60_000 }

/** Whether a path is in a folder, Windows' way: letters' case aside. */
export const within = (dir, p) => p.toLowerCase().startsWith(dir.toLowerCase().replace(/\\+$/, '') + '\\')
const ascii = s => /^[\x20-\x7e]*$/.test(s)

const shorts = new Map()
/** A path's short 8.3 form (ASCII, with no space in it), or null where its volume keeps no short names. */
export function shortPath(p) {
  if (!shorts.has(p)) {
    const r = spawnSync(process.env.ComSpec || systemProgram('cmd.exe'), ['/d', '/v:off', '/s', '/c', '"for %I in ("%SHOAL_LONG%") do @echo %~sI"'],
      { ...quietly, env: { ...process.env, SHOAL_LONG: p }, encoding: 'latin1', windowsVerbatimArguments: true })
    const s = (r.stdout || '').trim()
    shorts.set(p, /^[A-Za-z]:\\[\w\\.~$-]*$/.test(s) ? s : null)
  }
  return shorts.get(p)
}

/** A path as one word of a line that cmd.exe and PowerShell both run (Codex hands its hooks' lines to one of them):
 * bare where it holds nothing either reads apart, else its 8.3 form, which holds no space; quoted only where the volume
 * keeps no short names, which cmd.exe then reads and PowerShell does not. The site's earlier kit did the same, measured
 * on Windows 11. */
export function lineWord(p) {
  if (/^[\w:\\/.-]+$/.test(p)) return p
  return shortPath(p) || `"${p}"`
}

/** A path as a batch file holds it: cmd.exe reads a batch file in the console's code page, whichever that is, so only
 * ASCII is safe there. In the user's folder it is %USERPROFILE%\…; elsewhere the path itself, or its 8.3 form; null
 * where it has neither. A % in it is doubled, as a batch file reads it. */
export function batchPath(p) {
  const rest = within(HOME, p) ? p.slice(HOME.replace(/\\+$/, '').length) : null
  if (rest !== null && ascii(rest)) return '%USERPROFILE%' + rest.replace(/%/g, '%%')
  if (ascii(p)) return p.replace(/%/g, '%%')
  const s = shortPath(p)
  return s ? s.replace(/%/g, '%%') : null
}

/** A value of the user's registry as reg.exe prints it: {type, data}, or null where there is none. '' names the key's
 * default value. */
export function regValue(key, name) {
  const r = spawnSync(systemProgram('reg.exe'), ['query', key, ...(name ? ['/v', name] : ['/ve'])], { ...quietly, encoding: 'latin1' })
  const m = r.status === 0 && /^ {4}.*? {4}(REG_[A-Z_]+)(?: {4}(.*))?\r?$/m.exec(r.stdout || '')
  return m ? { type: m[1], data: (m[2] || '').replace(/\r$/, '') } : null
}

const POWERSHELL = () => systemProgram('WindowsPowerShell\\v1.0\\powershell.exe')
/** Run a script in Windows PowerShell, which every Windows has: given whole as -EncodedCommand, so that no word of it
 * is read apart on the way, with its data in the environment. What it printed. */
function powershell(script, env) {
  const r = spawnSync(POWERSHELL(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
    { ...quietly, timeout: 300_000, encoding: 'utf8', env: { ...process.env, ...env } })
  return r.stdout || ''
}

/** Put a folder on the user's PATH: the registry's value keeps its kind (REG_EXPAND_SZ, or REG_SZ) and every entry it
 * has, %VAR% and all, and Windows is told, so that terminals opened from now on find what is in it. In the user's own
 * folder the entry is %USERPROFILE%\… where the value expands such names. 'there' when it was there already, 'added',
 * or null where it could not be done. A quick look comes first: a PowerShell takes seconds to start. (`value` names
 * another value of the key than Path: for checking this on a copy of it.) */
export function addToUserPath(dir, value = 'Path') {
  dir = dir.replace(/\\+$/, '')
  const entry = within(HOME, dir) ? '%USERPROFILE%' + dir.slice(HOME.replace(/\\+$/, '').length) : dir
  const now = regValue('HKCU\\Environment', value)
  const expand = e => e.replace(/%([^%]+)%/g, (all, v) => process.env[v] ?? all).replace(/\\+$/, '').toLowerCase()
  if (now && now.data.split(';').some(e => expand(e) === dir.toLowerCase())) return 'there'
  const said = powershell(`
$ErrorActionPreference = 'Stop'
$dir = $env:SHOAL_PATH_DIR; $entry = $env:SHOAL_PATH_ENTRY; $name = $env:SHOAL_PATH_VALUE
$k = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment')
try {
  $kind = if ($k.GetValueNames() -contains $name) { $k.GetValueKind($name) } else { [Microsoft.Win32.RegistryValueKind]::ExpandString }
  $raw = [string]$k.GetValue($name, '', [Microsoft.Win32.RegistryValueOptions]::DoNotExpandEnvironmentNames)
  if ($raw -split ';' | Where-Object { $_ -and ([Environment]::ExpandEnvironmentVariables($_).TrimEnd('\\') -ieq $dir) }) { 'there'; return }
  if ($kind -ne [Microsoft.Win32.RegistryValueKind]::ExpandString) { $entry = $dir }
  $k.SetValue($name, ((@($raw.TrimEnd(';'), $entry) | Where-Object { $_ }) -join ';'), $kind)
} finally { $k.Close() }
[Environment]::SetEnvironmentVariable('SHOAL_PATH_CHANGED', '1', 'User')
[Environment]::SetEnvironmentVariable('SHOAL_PATH_CHANGED', $null, 'User')
'added'`, { SHOAL_PATH_DIR: dir, SHOAL_PATH_ENTRY: entry, SHOAL_PATH_VALUE: value })
  return /^(added|there)\s*$/m.exec(said)?.[1] || null
}

// ---- shoal:// ------------------------------------------------------------------------------------------------------
const LINKS = 'HKCU\\Software\\Classes\\shoal'
/** The command Windows runs for a shoal:// link, as the user's registry has it: '' where none is registered. */
export const linkCommandLine = () => regValue(`${LINKS}\\shell\\open\\command`, '')?.data || ''
/** Whether this command's own handler is the one registered (the desktop app's is another program): Node.js with this
 * command's script and `open-url`, as registerLink writes it. */
export const ownLink = () => /[\\/]bin[\\/]shoal\.js" open-url "%1"$/i.test(linkCommandLine())

/** Register this command's handler: Node.js itself, with the script and the link as its words. Windows puts the link
 * in place of %1, and no shell reads that line. */
export function registerLink(node, script) {
  const add = (...a) => spawnSync(systemProgram('reg.exe'), ['add', ...a, '/f'], quietly).status === 0
  return add(LINKS, '/ve', '/d', 'URL:Shoal link') && add(LINKS, '/v', 'URL Protocol', '/d', '')
    && add(`${LINKS}\\shell\\open\\command`, '/ve', '/d', `"${node}" "${script}" open-url "%1"`)
}
export const unregisterLink = () => spawnSync(systemProgram('reg.exe'), ['delete', LINKS, '/f'], quietly).status === 0
