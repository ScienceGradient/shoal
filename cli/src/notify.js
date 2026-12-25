// A notification of the computer's own, for what comes while the reader looks elsewhere. The words are passed as
// arguments, never as part of a script; where the computer has no way to show one, nothing happens (the bell still rings).
import { spawn } from 'node:child_process'

/** The command that shows one here, or null. */
export function notifyCommand(title, body, os = process.platform) {
  if (os === 'darwin') return ['osascript', '-e', 'on run a', '-e', 'display notification (item 2 of a) with title (item 1 of a)', '-e', 'end run', '--', title, body]
  if (os === 'linux') return ['notify-send', '--app-name=Shoal', '--', title, body]
  return null
}
export function notify(title, body) {
  const argv = notifyCommand(String(title).slice(0, 80), String(body).replace(/\s+/g, ' ').slice(0, 200))
  if (!argv) return
  try { const p = spawn(argv[0], argv.slice(1), { stdio: 'ignore', detached: true }); p.on('error', () => {}); p.unref() } catch {}
}
