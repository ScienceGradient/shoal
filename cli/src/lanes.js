// The moving part of the shell's first screen: each computer is a lane of water, each session at work there a fish in
// it. A fish swims as fast as its session's last minutes were busy; one that waits for its person is sand and stands
// still, and one that ended swims out of its lane. Where a fish is says how long its turn has gone on (`far`, 0 to 1),
// and its session's name goes beside it. Nothing here moves that does not stand for something that does.
import { charWidth } from './term.js'
import { LAGOON, SAND } from './ui.js'
const paint = code => text => `\x1b[${code}m${text}\x1b[0m`
const lagoon = paint(LAGOON), sand = paint(SAND), deep = paint('2;' + LAGOON), green = paint('32'), red = paint('31'), dim = paint('2')
const FISH = [`><(('>`, `>‹(('>`], LONG = 6, NAME = 14
const BARS = '▁▂▃▄▅▆▇█'

/** What the last minutes held, a bar for each. */
export const pulseBars = pulse => (pulse ? [...pulse].map(c => (c === '0' ? deep('▁') : lagoon(BARS[Number(c)]))).join('') : '')
const busy = pulse => (pulse ? Math.max(...pulse.slice(-3)) / 7 : 0.4)

export const newSea = () => ({ tick: 0, at: new Map() })
/** One step on: whether anything moved. `lanes` are the fish of each lane as fishOf() gives them. */
export function swim(sea, lanes, wide) {
  sea.tick++
  const here = new Set()
  let moved = false
  for (const lane of lanes) for (const f of lane) {
    here.add(f.id)
    if (f.leaving) {
      // done: out of the lane to the right, and not back
      const x = sea.at.get(f.id) ?? start(f, wide)
      if (x < wide + LONG + 2) { sea.at.set(f.id, x + 2.5); moved = true }
      continue
    }
    if (f.still) continue
    if (typeof f.far === 'number') {
      // where its turn's length puts it, come to from the left and from wherever it was
      // (one that is there as the sea is first looked at is at its place; one that comes later swims in)
      const goal = placeOf(f, wide), x = sea.at.get(f.id) ?? (sea.tick < 3 ? goal : LONG)
      sea.at.set(f.id, Math.abs(goal - x) < 0.05 ? goal : x + (goal - x) * 0.12)
    } else sea.at.set(f.id, ((sea.at.get(f.id) ?? start(f, wide)) + 0.15 + busy(f.pulse) * 0.6) % (wide + LONG))
    moved = true
  }
  for (const id of sea.at.keys()) if (!here.has(id)) sea.at.delete(id)
  return moved
}
const hash = f => [...f.id].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7)
const start = (f, wide) => (hash(f) % Math.max(1, wide - LONG)) + LONG
/** Where a fish's nose is drawn: a placed one sways about its place, the quicker the busier it is. */
const placeOf = (f, wide) => LONG + Math.min(1, Math.max(0, f.far)) * Math.max(0, wide - LONG - 1)
const noseOf = (sea, f, wide) => {
  const x = sea.at.get(f.id) ?? (typeof f.far === 'number' && !f.still ? placeOf(f, wide) : start(f, wide))
  if (f.still || f.leaving || typeof f.far !== 'number') return Math.floor(x)
  return Math.max(LONG, Math.min(wide, Math.round(x + Math.sin(sea.tick * (0.1 + busy(f.pulse) * 0.45) + hash(f) % 7) * 1.2)))
}
/** A lane as it stands: ripples drifting back, the fish over them, each with its name where there is room for one
 * (after it, else before it). `x` of a fish is where its nose is. */
export function water(sea, fish, wide, lane = 0) {
  const cells = Array.from({ length: wide }, (_, i) => (Math.sin((i + sea.tick * 0.2) * 0.9 + lane * 2) + Math.sin((i + sea.tick * 0.11) * 0.23 + lane * 4) > 1.3 ? '~' : ' ')), ink = Array(wide).fill(deep)
  const taken = Array(wide).fill(false), noses = fish.map(f => noseOf(sea, f, wide))
  // no fish over another: from the far end each keeps its length and a gap before the next, then the same from the near end
  const order = fish.map((_, n) => n).filter(n => !fish[n].leaving).sort((a, b) => noses[a] - noses[b])
  let most = wide, least = LONG
  for (const n of [...order].reverse()) { noses[n] = Math.min(noses[n], most); most = noses[n] - LONG - 1 }
  for (const n of order) { noses[n] = Math.max(noses[n], least); least = noses[n] + LONG + 1 }
  for (const [n, f] of fish.entries()) {
    const nose = noses[n], body = FISH[f.still ? 0 : (sea.tick >> 2) % 2]
    for (let i = 0; i < LONG; i++) {
      const x = nose - LONG + i
      if (x >= 0 && x < wide) { cells[x] = body[i]; ink[x] = f.leaving ? green : f.still ? sand : lagoon; taken[x] = true }
    }
  }
  for (const [n, f] of fish.entries()) {
    if (!f.name || f.leaving) continue
    const chars = [], nose = noses[n]
    let long = 0
    for (const ch of f.name) { const cw = charWidth(ch.codePointAt(0)); if (!cw || long + cw > NAME) break; chars.push([ch, cw]); long += cw }
    const free = from => from >= 0 && from + long <= wide && !taken.slice(Math.max(0, from - 1), from + long + 1).some(Boolean)
    const at = [nose + 1, nose - LONG - long - 1].find(free)
    if (at === undefined || !long) continue
    let x = at
    for (const gap of [at - 1, at + long]) if (gap >= 0 && gap < wide && !taken[gap]) cells[gap] = ' '
    for (const [ch, cw] of chars) { cells[x] = ch; ink[x] = dim; taken[x] = true; if (cw === 2) { cells[x + 1] = ''; ink[x + 1] = dim; taken[x + 1] = true } x += cw }
  }
  let out = '', run = '', with_ = deep
  const flush = () => { if (run) out += run.trim() ? with_(run) : run; run = '' }
  cells.forEach((c, i) => { if (ink[i] !== with_) { flush(); with_ = ink[i] } run += c })
  flush()
  return out.trimEnd()
}

/** What is left of a plan, as a short bar and its number. */
export function quotaBar(left, wide = 8) {
  const n = Math.round(Math.min(100, Math.max(0, left)) / 100 * wide), ink = left < 15 ? red : left < 50 ? sand : green
  return ink('█'.repeat(n)) + dim('░'.repeat(wide - n)) + ` ${Math.round(left)}%`
}
