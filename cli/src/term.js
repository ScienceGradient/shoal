// What the interactive `shoal` needs of a terminal, and nothing drawn here: how wide a string is on screen (a CJK
// character takes two columns, an escape code none), cutting a line to the window, and what the keys a person pressed
// were. No dependency, as everywhere in this package.
const ANSI = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)|\x1b[78]/g
export const strip = s => String(s).replace(ANSI, '')

/** What someone else wrote, safe to put on a terminal: no escape code or control character in it can move the cursor,
 * clear the screen or pose as another line, and no bidi override can reorder what follows. With `lines` its line breaks
 * stay; otherwise it is one line. */
export function plain(s, lines = false) {
  const t = String(s ?? '').replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '')
  return lines ? t : t.replace(/\n+/g, ' ')
}

const WIDE = [[0x1100, 0x115f], [0x231a, 0x231b], [0x23e9, 0x23ec], [0x23f0, 0x23f0], [0x23f3, 0x23f3], [0x25fd, 0x25fe], [0x2614, 0x2615], [0x2648, 0x2653], [0x267f, 0x267f], [0x2693, 0x2693],
  [0x26a1, 0x26a1], [0x26aa, 0x26ab], [0x26bd, 0x26be], [0x26c4, 0x26c5], [0x26ce, 0x26ce], [0x26d4, 0x26d4], [0x26ea, 0x26ea], [0x26f2, 0x26f3], [0x26f5, 0x26f5], [0x26fa, 0x26fa], [0x26fd, 0x26fd], [0x2705, 0x2705],
  [0x270a, 0x270b], [0x2728, 0x2728], [0x274c, 0x274c], [0x274e, 0x274e], [0x2753, 0x2755], [0x2757, 0x2757], [0x2795, 0x2797], [0x27b0, 0x27b0], [0x27bf, 0x27bf], [0x2b1b, 0x2b1c], [0x2b50, 0x2b50], [0x2b55, 0x2b55],
  [0x2e80, 0x303e], [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa000, 0xa4cf], [0xac00, 0xd7a3], [0xf900, 0xfaff],
  [0xfe30, 0xfe4f], [0xff00, 0xff60], [0xffe0, 0xffe6], [0x1f300, 0x1f64f], [0x1f680, 0x1f6ff], [0x1f7e0, 0x1f7eb], [0x1f900, 0x1f9ff], [0x1fa70, 0x1faff], [0x20000, 0x3fffd]]
const ZERO = [[0x300, 0x36f], [0x200b, 0x200f], [0xfe00, 0xfe0f], [0x1ab0, 0x1aff], [0x20d0, 0x20ff]]
const within = (ranges, cp) => ranges.some(([a, b]) => cp >= a && cp <= b)
export const charWidth = cp => (cp >= 32 && cp < 0x7f ? 1 : cp >= 0x4e00 && cp <= 0x9fff ? 2 : cp < 32 || (cp >= 0x7f && cp < 0xa0) || within(ZERO, cp) ? 0 : within(WIDE, cp) ? 2 : 1)
/** The columns a string takes on screen. */
export function width(s) {
  s = String(s)
  if (s.includes('\x1b')) s = strip(s)
  if (/^[\x20-\x7e]*$/.test(s)) return s.length
  let w = 0
  for (const [, cw] of clusters(s)) w += cw
  return w
}

// An emoji can be several characters drawn as one (a family, a flag, one with a skin tone): taken whole, two columns wide.
const JOINED = /[\u200d\ufe0f\u{1f1e6}-\u{1f1ff}\u{1f3fb}-\u{1f3ff}]/u
let segments
/** The characters of a string as a reader counts them, each with its columns: [text, width]. */
export function* clusters(s) {
  if (!JOINED.test(s)) { for (const ch of s) yield [ch, charWidth(ch.codePointAt(0))]; return }
  segments ??= new Intl.Segmenter(undefined, { granularity: 'grapheme' })
  for (const { segment } of segments.segment(s)) {
    if (segment.length > 1 && JOINED.test(segment)) yield [segment, 2]
    else for (const ch of segment) yield [ch, charWidth(ch.codePointAt(0))]
  }
}

/** The rows a terminal breaks a line into at `cols` columns, as it does itself: a character that does not fit begins the
 * next row. Each row is whole on its own (the colour that was on is closed at its end and begun again on the next), so
 * a row of what was printed can be written again alone. */
const CODE = new RegExp(ANSI.source, 'y')
export function rowsOf(s, cols) {
  s = String(s); cols = Math.max(1, cols)
  const out = []
  let row = '', w = 0, on = ''
  for (let i = 0; i < s.length;) {
    CODE.lastIndex = i
    const m = CODE.exec(s)
    if (m) {
      if (/^\x1b\[[0-9;]*m$/.test(m[0])) on = /^\x1b\[0?m$/.test(m[0]) ? '' : on + m[0]
      row += m[0]; i += m[0].length
      continue
    }
    const end = s.indexOf('\x1b', i + 1), run = s.slice(i, end < 0 ? s.length : end)
    for (const [ch, cw] of clusters(run)) {
      if (w + cw > cols) { out.push(row + (on ? '\x1b[0m' : '')); row = on; w = 0 }
      row += ch; w += cw
    }
    i += run.length
  }
  return [...out, row]
}

/** A line cut to `cols` columns, its escape codes kept and closed; `…` where it was cut. */
export function fit(s, cols) {
  s = String(s)
  if (cols <= 0) return ''
  if (width(s) <= cols) return s
  let out = '', w = 0, i = 0, coloured = false, linked = false
  cutting: while (i < s.length) {
    CODE.lastIndex = i
    const m = CODE.exec(s)
    if (m) { out += m[0]; if (m[0].startsWith('\x1b]8;')) linked = !/^\x1b\]8;;(?:\x07|\x1b)/.test(m[0]); else coloured = true; i += m[0].length; continue }
    const end = s.indexOf('\x1b', i + 1), run = s.slice(i, end < 0 ? s.length : end)
    for (const [ch, cw] of clusters(run)) {
      if (w + cw > cols - 1) break cutting
      out += ch; w += cw
    }
    i += run.length
  }
  return out + '…' + (linked ? '\x1b]8;;\x1b\\' : '') + (coloured ? '\x1b[0m' : '')
}

/** One row with `left` at its start and `right` at its end; `right` goes first when both do not fit. */
export function between(left, right, cols) {
  const gap = cols - width(left) - width(right)
  return gap >= 2 ? left + ' '.repeat(gap) + right : fit(left, cols)
}

const SEQ = { '[A': 'up', '[B': 'down', '[C': 'right', '[D': 'left', '[H': 'home', '[F': 'end', '[1~': 'home', '[4~': 'end', '[7~': 'home', '[8~': 'end', '[3~': 'delete', '[5~': 'pageUp', '[6~': 'pageDown',
  '[13;2u': 'newline', '[13;3u': 'newline', '[13;5u': 'newline', '[27;2;13~': 'newline', '[27;3;13~': 'newline', '[27;5;13~': 'newline', // Shift, Option or Ctrl with Enter, where a terminal tells them apart
  '[I': 'focus', '[O': 'blur', // the window came to the front, or left it, where a terminal says so (the shell asks)
  '[1;3D': 'wordLeft', '[1;5D': 'wordLeft', '[1;9D': 'wordLeft', '[1;3C': 'wordRight', '[1;5C': 'wordRight', '[1;9C': 'wordRight', // Option or Ctrl with an arrow
  '[3;3~': 'wordDelete', '[3;5~': 'wordDelete',
  '[Z': 'back', OA: 'up', OB: 'down', OC: 'right', OD: 'left', OH: 'home', OF: 'end' }
const CTRL = { '\r': 'enter', '\n': 'newline', '\t': 'tab', '\x7f': 'backspace', '\b': 'backspace', '\x01': 'home', '\x05': 'end', '\x15': 'kill', '\x17': 'word',
  '\x0b': 'jump', '\x03': 'interrupt', '\x04': 'eof', '\x0c': 'redraw', '\x10': 'up', '\x0e': 'down', '\x02': 'left', '\x06': 'right',
  '\x12': 'past', '\x19': 'yank', '\x1a': 'suspend' }
// Option with a letter, as a terminal that sends Esc for it does
const META = { b: 'wordLeft', f: 'wordRight', d: 'wordDelete', '\x7f': 'word', '\b': 'word' }

/** Reads what a terminal in raw mode sends: a function from each chunk to the keys in it, [{name, text?}]. What is
 * pasted (bracketed paste, which the shell turns on) comes as one text, marked `pasted`, once it has all arrived, its
 * line breaks kept (they never send): so that a file dropped on the terminal, which a terminal pastes as its path, is
 * seen whole. Option+Enter arrives as Esc and Enter together: a line break too, as Ctrl+J is. */
export function keyReader() {
  let pasting = false, pasted = '', mouse = '' // `mouse`: what began a sequence that the next chunk ends (a slow line breaks them anywhere)
  return chunk => {
    if (mouse) { chunk = mouse + chunk; mouse = '' }
    const out = []
    let text = '', i = 0
    const flush = () => { if (text) { out.push({ name: 'text', text }); text = '' } }
    const plain = s => s.replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '')
    while (i < chunk.length) {
      if (pasting) {
        const end = chunk.indexOf('\x1b[201~', i)
        if (end < 0) { // its end may have been cut in two
          const part = /\x1b(?:\[(?:2(?:0(?:1)?)?)?)?$/.exec(chunk.slice(i))
          if (part) mouse = part[0]
          pasted += plain(chunk.slice(i, chunk.length - (part ? part[0].length : 0)))
          break
        }
        pasted += plain(chunk.slice(i, end))
        pasted = pasted.replace(/^\n+|\n+$/g, '')
        if (pasted) out.push({ name: 'text', text: pasted, pasted: true })
        pasting = false; pasted = ''; i = end + 6; continue
      }
      if (chunk.startsWith('\x1b[200~', i)) { flush(); pasting = true; i += 6; continue }
      const ch = chunk[i]
      if (ch === '\x1b') {
        flush()
        if (chunk[i + 1] === '\r' || chunk[i + 1] === '\n') { out.push({ name: 'newline' }); i += 2; continue }
        if (chunk.startsWith('\x1b[M', i)) {
          if (chunk.length - i < 6) { mouse = chunk.slice(i); break }
          const button = (chunk.charCodeAt(i + 3) - 32) & ~28
          if (button === 64 || button === 65) out.push({ name: button === 64 ? 'wheelUp' : 'wheelDown' })
          i += 6
          continue
        }
        if (chunk.startsWith('\x1b[<', i)) {
          const rest = chunk.slice(i, i + 32)
          if (rest.length < 32 && /^\x1b\[<[0-9;]*$/.test(rest)) { mouse = rest; break }
          const match = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])/.exec(rest)
          if (match) {
            const button = Number(match[1]) & ~28
            if (match[1] === '0' && match[4] === 'm') out.push({ name: 'click', column: Number(match[2]), row: Number(match[3]) })
            if (match[4] === 'M' && (button === 64 || button === 65)) out.push({ name: button === 64 ? 'wheelUp' : 'wheelDown' })
            i += match[0].length
            continue
          }
        }
        const m = /^\x1b(\[[0-9;]*[A-Za-z~]|O[A-Za-z])/.exec(chunk.slice(i, i + 12))
        if (!m && /^\x1b(\[[0-9;]{0,10}|O)$/.test(chunk.slice(i))) { mouse = chunk.slice(i); break }
        if (!m && META[chunk[i + 1]]) { out.push({ name: META[chunk[i + 1]] }); i += 2; continue }
        if (m) { if (SEQ[m[1]]) out.push({ name: SEQ[m[1]] }); i += m[0].length } else { out.push({ name: 'escape' }); i++ }
        continue
      }
      if (CTRL[ch]) { flush(); out.push({ name: CTRL[ch] }); i++; continue }
      if (ch < ' ') { i++; continue }
      const c = String.fromCodePoint(chunk.codePointAt(i))
      text += c; i += c.length
    }
    flush()
    return out
  }
}

// ---- one line of input ------------------------------------------------------------------------------------------------
const before = (s, i) => {
  const head = s.slice(Math.max(0, i - 32), i)
  if (JOINED.test(head)) return i - ([...clusters(head)].at(-1)?.[0].length ?? 0)
  return i > 1 && s.codePointAt(i - 2) > 0xffff ? i - 2 : Math.max(0, i - 1)
}
const lineStart = (s, i) => s.lastIndexOf('\n', i - 1) + 1, lineEnd = (s, i) => { const e = s.indexOf('\n', i); return e < 0 ? s.length : e }
const after = (s, i) => {
  const tail = s.slice(i, i + 32)
  if (JOINED.test(tail)) return i + (clusters(tail).next().value?.[0].length ?? 0)
  return Math.min(s.length, i + (s.codePointAt(i) > 0xffff ? 2 : 1))
}
const wordBefore = (s, i) => s.slice(0, i).replace(/[\p{L}\p{N}_]+[^\p{L}\p{N}_]*$|[^\p{L}\p{N}_]+$/u, '').length
const wordAfter = (s, i) => i + /^[^\p{L}\p{N}_]*[\p{L}\p{N}_]*/u.exec(s.slice(i))[0].length
/** What a key does to a line being written: {text, at} in, {text, at} out. Keys that are not the line's are left. */
export function edit({ text, at }, key) {
  switch (key.name) {
    case 'text': return { text: text.slice(0, at) + key.text + text.slice(at), at: at + key.text.length }
    case 'newline': return { text: text.slice(0, at) + '\n' + text.slice(at), at: at + 1 }
    case 'backspace': { const b = before(text, at); return { text: text.slice(0, b) + text.slice(at), at: b } }
    case 'delete': return { text: text.slice(0, at) + text.slice(after(text, at)), at }
    case 'left': return { text, at: before(text, at) }
    case 'right': return { text, at: after(text, at) }
    case 'wordLeft': return { text, at: wordBefore(text, at) }
    case 'wordRight': return { text, at: wordAfter(text, at) }
    case 'wordDelete': return { text: text.slice(0, at) + text.slice(wordAfter(text, at)), at }
    case 'home': return { text, at: at && lineStart(text, at) }
    case 'end': return { text, at: lineEnd(text, at) }
    case 'kill': { const b = at && lineStart(text, at); return { text: text.slice(0, b) + text.slice(at), at: b } }
    case 'word': { const b = text.slice(0, at).replace(/\S+\s*$/, '').length; return { text: text.slice(0, b) + text.slice(at), at: b } }
    default: return { text, at }
  }
}

/** The cursor one row up or down in what is being written, at the same column; null where there is no such row. */
export function rowBy({ text, at }, up) {
  const b = at && lineStart(text, at), e = lineEnd(text, at)
  if (up ? !b : e === text.length) return null
  const from = up ? (b - 1 && lineStart(text, b - 1)) : e + 1, to = lineEnd(text, from), want = width(text.slice(b, at))
  let i = from, w = 0
  for (const [ch, cw] of clusters(text.slice(from, to))) { w += cw; if (w > want) break; i += ch.length }
  return { text, at: i }
}
/** What is being written, as at most `most` rows of `cols` columns around the cursor: {rows, row, column}. */
export function field(text, at, cols, most = 6) {
  const all = text.split('\n'), b = at && lineStart(text, at), on = text.slice(0, b).split('\n').length - 1
  const top = Math.max(0, Math.min(on - most + 1, all.length - most)), { shown, column } = view(all[on], at - b, cols)
  return { rows: all.slice(top, top + most).map((l, i) => (top + i === on ? shown : fit(l, cols))), row: on - top, column }
}

/** The part of a line that fits in `cols` columns with the cursor in view: {shown, column} (column counted from 0). */
export function view(text, at, cols) {
  // only what is near the cursor is measured, however long the line: a page pasted into it costs a key no more than a word
  const near = cols * 16
  let start = Math.max(0, at - near)
  while (start && /[\u200d\ufe0f\udc00-\udfff]/.test(text[start])) start--
  let over = width(text.slice(start, at)) - (cols - 1)
  if (over > 0) for (const [ch, cw] of clusters(text.slice(start, at))) { start += ch.length; over -= cw; if (over <= 0) break }
  let end = start, w = 0
  for (const [ch, cw] of clusters(text.slice(start, start + near))) {
    if (w + cw > cols) break
    w += cw; end += ch.length
  }
  return { shown: text.slice(start, end), column: width(text.slice(start, at)) }
}
