// A list to tick at the terminal, everything in view: ↑↓ move, Space ticks, Enter goes on.
import { ReadStream } from 'node:tty'
import { openSync } from 'node:fs'
import { t } from './lang.js'
import { keyReader } from './term.js'
import * as ui from './ui.js'

/** What a person types: at this command's own input, or, where the install line is piped into a shell, at the terminal. */
export function typing() {
  if (process.stdin.isTTY) return process.stdin
  try { return new ReadStream(openSync('/dev/tty', 'r')) } catch { return null }
}

/** The rows of the list; `on` holds the ids ticked. */
export const rowsOf = (items, on, at) => items.map((x, i) => `  ${i === at ? ui.lagoon('›') : ' '} ${on.has(x.id) ? ui.lagoon('[x]') : '[ ]'} ${i === at ? ui.bold(x.name) : x.name}`)

/** Which of `items` ({id, name}) the person wants: a Set of ids; null where nobody can be asked. */
export async function pick(title, items, off = [], { input = typing(), output = process.stdout } = {}) {
  if (!input || !output.isTTY || !items.length) return null
  const on = new Set(items.map(x => x.id).filter(id => !off.includes(id))), read = keyReader()
  let at = 0
  const draw = again => output.write((again ? `\x1b[${items.length}A` : '') + rowsOf(items, on, at).map(r => `\r\x1b[2K${r}\n`).join(''))
  output.write(`\n  ${title}\n  ${ui.dim(t('↑↓ move · Space ticks or unticks · Enter goes on'))}\n`)
  draw(false)
  return await new Promise(done => {
    const end = () => { input.off('data', onData); input.setRawMode(false); input.pause(); if (input !== process.stdin) input.destroy() }
    const onData = chunk => {
      for (const k of read(String(chunk))) {
        if (k.name === 'interrupt' || k.name === 'eof') { end(); output.write('\n'); process.exit(130) }
        if (k.name === 'enter') { end(); return done(on) }
        if (k.name === 'up' || k.name === 'down') at = (at + (k.name === 'up' ? items.length - 1 : 1)) % items.length
        else if (k.name === 'text' && k.text.trim() === '') { const id = items[at].id; if (!on.delete(id)) on.add(id) }
        draw(true)
      }
    }
    input.setRawMode(true)
    input.on('data', onData)
    input.resume()
  })
}
