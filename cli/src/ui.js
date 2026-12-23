// What a person reads in a terminal: the brand's lagoon and sand where it shows colour, plain words anywhere else (an
// agent's tool, a pipe, NO_COLOR), so an agent reading the same output never meets an escape code.
const out = process.stdout
export const COLOR = !!out.isTTY && !process.env.NO_COLOR && process.env.TERM !== 'dumb'
export const TTY = !!out.isTTY

// The Terminal of macOS before 26 takes a colour in 24 bits for other codes: it gets the nearest of its 256.
const few = process.env.TERM_PROGRAM === 'Apple_Terminal' && Number.parseInt(process.env.TERM_PROGRAM_VERSION) < 460 && !/truecolor|24bit/i.test(process.env.COLORTERM || '')
export const LAGOON = few ? '38;5;73' : '38;2;58;160;184', SAND = few ? '38;5;179' : '38;2;217;178;106'
const paint = code => text => (COLOR ? `\x1b[${code}m${text}\x1b[0m` : String(text))
export const lagoon = paint(LAGOON), sand = paint(SAND), bold = paint('1'), dim = paint('2'), red = paint('31'), green = paint('32')

/** A link the terminal can open (OSC 8) where it shows colour; the address itself anywhere else. */
export const link = (url, text = url) => (COLOR ? `\x1b]8;;${url}\x1b\\${bold(text)}\x1b]8;;\x1b\\` : url)

/** The fish: the mark's third one, which the brand manual uses alone where five would run together, traced into quarter
 * blocks and heading up and to the right as it does there. Every terminal font draws these solid, edge to edge, so it
 * is one shape (braille dots, tried first, read as a haze in many). Rows from `node scripts/cli-mark.ts`. */
export const FISH = ['      ▄▄██████▄▖', '▀█▄▄▟████████▛▀', '▗▛▘     ▝▀▀']
export const FISH_WIDE = 16
/** The fish with a line beside each of its rows: the head of the shell's first screen, and of what `mark` prints. */
export const fishBeside = (beside = [], ink = lagoon) => FISH.map((row, i) => `  ${ink(row.padEnd(FISH_WIDE))}   ${beside[i] ?? ''}`.trimEnd())

/** The mark: the fish, and the word beside it. */
export const mark = (after = '') => (COLOR ? fishBeside(['', `${bold(lagoon('shoal'))}${after ? '  ' + dim(after) : ''}`]).join('\n') + '\n' : '')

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
