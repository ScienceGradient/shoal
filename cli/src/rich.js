// What people and agents write, laid out for a terminal: the little of Markdown a message uses (bold, code, lists,
// links, a block of code or a diff), and lines broken between words with what follows standing under the first. The text
// given here is already plain (term.js): no escape code of the writer's is ever in it. Without colour it is left as written.
import { LAGOON, COLOR } from './ui.js'
import { charWidth, clusters, width } from './term.js'

const on = (open, close) => s => `\x1b[${open}m${s}\x1b[${close}m`
const strong = on('1', '22'), faint = on('2', '22'), code = on(LAGOON, '39'), plus = on('32', '39'), minus = on('31', '39')
const anchor = (url, text) => `\x1b]8;;${url}\x1b\\\x1b[4m${text}\x1b[24m\x1b]8;;\x1b\\`
const hostOf = url => { try { return new URL(url).host } catch { return url } }

const INLINE = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>"'`，。；、（）]*[^\s<>"'`，。；、（）.,;:!?)\]])/g
/** The marks inside one line. `also` is what else is lit in the words that are not code or an address. */
function inline(s, also = x => x) {
  let out = '', at = 0
  for (const m of s.matchAll(INLINE)) {
    out += also(s.slice(at, m.index))
    at = m.index + m[0].length
    // a link says where it leads: its words alone could name another place
    out += m[1] ? code(m[1]) : m[2] ? strong(also(m[2])) : m[3] ? anchor(m[4], m[3]) + (m[3] === m[4] ? '' : faint(` ${hostOf(m[4])}`)) : anchor(m[5], m[5])
  }
  return out + also(s.slice(at))
}

const RULE = /^\s*\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)*\|?\s*$/
/** The cells of a table's line; a bar inside `code` or after a backslash is the writer's own. */
const cells = l => l.trim().replace(/^\||\|$/g, '').split(/\|(?=(?:[^`]*`[^`]*`)*[^`]*$)(?<!\\\|)/).map(c => c.trim().replace(/\\\|/g, '|'))
/** A table in columns where it fits in `cols`; otherwise each of its rows under its first cell, a line for each other. */
function table(head, right, rows, cols, also) {
  const all = [head, ...rows].map(r => head.map((_, i) => inline(r[i] || '', also)))
  const wide = head.map((_, i) => Math.max(...all.map(r => width(r[i]))))
  if (wide.reduce((a, b) => a + b, 0) + 3 * (head.length - 1) > cols)
    return rows.flatMap((_, n) => [{ text: strong(all[n + 1][0] || '·'), hang: 0 },
      ...head.slice(1).map((_, i) => ({ text: '  ' + faint((all[0][i + 1] || '·') + '  ') + all[n + 1][i + 1], hang: 4 })).filter((_, i) => rows[n][i + 1])])
  const row = (r, ink = x => x) => ({ text: r.map((c, i) => { const gap = ' '.repeat(wide[i] - width(c)); return right[i] ? gap + ink(c) : ink(c) + (i < r.length - 1 ? gap : '') }).join(faint(' │ ')), hang: 0 })
  return [row(all[0], strong), { text: faint(wide.map(w => '─'.repeat(w)).join('─┼─')), hang: 0 }, ...all.slice(1).map(r => row(r))]
}

/** A message's lines as they are shown: [{text, hang}], hang being how far in the rows after its first one stand. A
 * `block` begins on a row of its own. `cols` is what there is room for. */
export function rich(text, { also, color = COLOR, cols = 100 } = {}) {
  const lines = String(text ?? '').split('\n')
  if (!color) return lines.map(l => ({ text: also ? also(l) : l, hang: 0 }))
  const out = []
  let fence = null
  for (let n = 0; n < lines.length; n++) {
    const l = lines[n]
    const f = /^\s*(```|~~~)\s*([\w+#.-]*)\s*$/.exec(l)
    if (f && (!fence || f[1] === fence.mark)) {
      if (fence) fence = null
      else { fence = { mark: f[1], diff: /^(diff|patch)$/i.test(f[2]) }; if (f[2]) out.push({ text: faint('╭ ' + f[2]), hang: 0, block: true }) }
      continue
    }
    if (fence) {
      const ink = fence.diff && /^\+(?!\+\+)/.test(l) ? plus : fence.diff && /^-(?!--)/.test(l) ? minus : fence.diff && /^@@/.test(l) ? code : x => x
      out.push({ text: faint('│ ') + ink(l), hang: 2, block: true })
      continue
    }
    if (l.includes('|') && lines[n + 1]?.includes('-') && RULE.test(lines[n + 1]) && cells(l).length === cells(lines[n + 1]).length && cells(l).length > 1) {
      const right = cells(lines[n + 1]).map(c => /[^:]:$/.test(c) || c === '-:'), rows = []
      const head = cells(l)
      for (n += 2; n < lines.length && lines[n].includes('|') && lines[n].trim(); n++) rows.push(cells(lines[n]))
      n--
      out.push(...table(head, right, rows, cols, also).map(r => ({ ...r, block: true })))
      continue
    }
    const h = /^#{1,6}\s+(.+)$/.exec(l), li = /^(\s*)([-*+]|\d{1,3}[.)])\s+(.+)$/.exec(l), q = /^>\s?(.*)$/.exec(l)
    if (h) out.push({ text: strong(inline(h[1], also)), hang: 0 })
    else if (li) {
      const mark = /\d/.test(li[2]) ? li[2] : '•', box = /^\[([ xX])\]\s+(.*)$/.exec(li[3])
      out.push({ text: li[1] + faint(mark) + ' ' + (box ? (box[1] === ' ' ? '☐ ' : plus('☑') + ' ') : '') + inline(box ? box[2] : li[3], also), hang: width(li[1] + mark) + 1 + (box ? 2 : 0) })
    } else if (q) out.push({ text: faint('│ ') + faint(inline(q[1], also)), hang: 2 })
    else out.push({ text: inline(l, also), hang: 0 })
  }
  return out
}

const CODE = /\x1b\[[0-9;?]*[ -\/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/y
const CLOSES = /^[，。、；：！？）》」』】〕…,.;:!?)\]}%’”]/u
/** A line as rows of `cols` columns, broken between words (between any two characters of Chinese or Japanese, but never
 * so that a comma begins a row), the rows after the first `hang` columns in. Each row is whole on its own: what colour or
 * address was on is closed at its end and begun again on the next. */
export function flow(s, cols, hang = 0) {
  s = String(s)
  cols = Math.max(8, cols); hang = Math.min(hang, cols >> 1)
  if (width(s) <= cols) return [s]
  const out = [], pad = ' '.repeat(hang)
  let row = '', w = 0, sgr = '', link = '', cut = null, last = '', fresh = false
  const shut = (sgr, link) => (link ? '\x1b]8;;\x1b\\' : '') + (sgr ? '\x1b[0m' : '')
  const wide = ch => !!ch && charWidth(ch.codePointAt(0)) === 2
  for (let i = 0; i < s.length;) {
    CODE.lastIndex = i
    const m = CODE.exec(s)
    if (m) {
      if (m[0].startsWith('\x1b]8;')) link = /^\x1b\]8;;(?:\x07|\x1b)/.test(m[0]) ? '' : m[0]
      else if (m[0].endsWith('m')) sgr = /^\x1b\[0?m$/.test(m[0]) ? '' : sgr + m[0]
      row += m[0]; i += m[0].length
      continue
    }
    const end = s.indexOf('\x1b', i + 1), run = s.slice(i, end < 0 ? s.length : end)
    for (const [ch, cw] of clusters(run)) {
      // a row can end before this one: after a space, or beside a character that needs none
      if (!fresh && ch !== ' ' && (last === ' ' || ((cw === 2 || wide(last)) && !CLOSES.test(ch)))) cut = { row, w, sgr, link }
      if (w + cw > cols) {
        if (ch === ' ') { out.push(row + shut(sgr, link)); row = pad + sgr + link; w = hang; cut = null; last = ''; fresh = true; continue }
        if (cut && cut.w > hang) {
          const rest = row.slice(cut.row.length)
          out.push(cut.row.trimEnd() + shut(cut.sgr, cut.link))
          row = pad + cut.sgr + cut.link + rest; w = hang + w - cut.w
        } else { out.push(row + shut(sgr, link)); row = pad + sgr + link; w = hang }
        cut = null
      }
      if (fresh && ch === ' ') continue
      row += ch; w += cw; last = ch; fresh = false
    }
    i += run.length
  }
  return [...out, row]
}
