// What a person reads in a terminal: the brand's lagoon and sand where it shows colour, plain words anywhere else (an
// agent's tool, a pipe, NO_COLOR), so an agent reading the same output never meets an escape code. Git Bash's own
// window (MinTTY) shows Node.js a pipe: its launcher says when that pipe is the terminal (home.js).
import { SHELL_TTY } from './home.js'

const out = process.stdout
export const TTY = !!out.isTTY || SHELL_TTY
export const COLOR = TTY && !process.env.NO_COLOR && process.env.TERM !== 'dumb'

const LAGOON = '38;2;58;160;184', SAND = '38;2;217;178;106'
const paint = code => text => (COLOR ? `\x1b[${code}m${text}\x1b[0m` : String(text))
export const lagoon = paint(LAGOON), sand = paint(SAND), bold = paint('1'), dim = paint('2'), red = paint('31')

/** A link the terminal can open (OSC 8) where it shows colour; the address itself anywhere else. */
export const link = (url, text = url) => (COLOR ? `\x1b]8;;${url}\x1b\\${bold(text)}\x1b]8;;\x1b\\` : url)

/** The mark: five fish, no two abreast, heading up and to the right, and the word. */
export const mark = (after = '') => (COLOR ? `     ${lagoon('› ›')}\n   ${lagoon('› › ›')}  ${bold(lagoon('shoal'))}${after ? '  ' + dim(after) : ''}\n` : '')

export const ok = text => console.log(`${COLOR ? lagoon('✓') : '-'} ${text}`)
export const warn = text => console.log(`${COLOR ? sand('!') : '!'} ${text}`)
export const fail = text => console.log(`${COLOR ? red('✗') : 'x'} ${text}`)
export const line = text => console.log(`  ${text}`)

/** A fish crossing the shallows while something takes its time; nothing moves where nobody watches. */
export function spinner(text) {
  if (!COLOR) { console.log(text); return { stop: () => {}, say: t => console.log(t) } }
  const frames = ['›··', '·›·', '··›', '···']
  let i = 0, words = text
  const draw = () => out.write(`\r\x1b[2K${lagoon(frames[i++ % frames.length])} ${dim(words)}`)
  draw()
  const t = setInterval(draw, 160)
  return {
    say: t2 => { words = t2; draw() },
    stop: last => { clearInterval(t); out.write('\r\x1b[2K'); if (last) console.log(last) },
  }
}
