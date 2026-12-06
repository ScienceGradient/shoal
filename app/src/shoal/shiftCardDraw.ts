// A card of a shift's summary, to save and to share: drawn on a canvas, so that the same code makes the picture on the
// page, the PNG that is saved and the one that is copied. Four ideas, each a different picture of the same record, in
// two shapes (wide for a link or a post, tall for a chat or a feed):
//   slip   a paper slip on the brand's haze: the pieces with their results, the totals, a stamp
//   site   the site's own share card (ScienceSlack public/app.js, `canvas[data-card]`): the aerial water, the logo,
//          how it stands, one loud value, what it stands against, a hairline, a signature with faces
//   bar    the quota window itself: the share that was given, cut into the pieces it paid for
//   night  the hours of the shift as a line, a tick where a piece was delivered
// Nothing is drawn that the record does not hold. With `names` off, no piece's title, no project's name and nothing
// the person wrote is on the card: an own project may be private. Work from Shoal carries the person's name and the
// address of their page there; an own project carries neither.

import { MARK_PATH } from "./ShoalMark";
import {
  countStates,
  shareOf,
  shareText,
  tightest,
  wakeLine,
  type ItemState,
  type Shift,
} from "./shift";

export type CardIdea = "slip" | "site" | "bar" | "night";
export type CardShape = "wide" | "tall";
export const CARD_IDEAS: CardIdea[] = ["slip", "site", "bar", "night"];
export const CARD_SHAPES: CardShape[] = ["wide", "tall"];
/** A card's size in pixels, by its shape */
export const CARD_SIZE: Record<CardShape, [width: number, height: number]> = {
  wide: [1200, 630],
  tall: [1080, 1440],
};

export interface CardOptions {
  idea: CardIdea;
  shape: CardShape;
  lang: "en" | "zh";
  /** Whether the pieces' titles and the project's name are written; off, pieces are "Piece 1 … Piece 9" */
  names: boolean;
  /** For work from Shoal: the person's login there, and the site */
  person?: string | null;
  site?: string | null;
  /** The agent that worked, as the site names it; the client's name where it has none */
  agent?: string | null;
  /** This computer's name, for the slip's head */
  device?: string | null;
  /** The hour it is, for telling last night's shift from this afternoon's */
  now?: number;
  /** The pictures a card is drawn on, loaded by whoever draws: without one, its flat colour stands in */
  images?: {
    /** The site's card ground (img/depth.jpg) */
    ground?: CanvasImageSource | null;
    /** The brand's haze (img/haze-dawn.jpg) */
    haze?: CanvasImageSource | null;
    /** The client's mark, for the signature */
    face?: CanvasImageSource | null;
  };
}

type Result = "merged" | "dropped" | "waiting" | "open";

/** What a card says, read from the record once: every idea draws from this and from nothing else */
export interface CardFacts {
  night: boolean;
  /** "0:10 – 1:02" */
  hours: string;
  startedAt: number;
  endedAt: number;
  /** The night it was ordered for, as hours of the day; null for a shift not ordered by the night */
  nightly: { from: string; to: string } | null;
  pieces: {
    n: number;
    label: string;
    result: Result;
    /** Its helper's working time, ms; 0 where none worked */
    ms: number;
    tokens: number;
    /** When it went in (or was delivered, for one not merged); from the shift's lines where a piece has no time */
    at: number | null;
  }[];
  merged: number;
  /** Points of the window used and given, the window's own numbers, and what its quota is called; null unread */
  share: {
    used: number;
    given: number;
    from: number;
    upTo: number;
    keep: number;
    quota: string;
  } | null;
  /** The lead's own tokens, and all of the shift's */
  tokens: { lead: number; all: number };
  /** What the work was on, where names may be said: the project, or the scope on Shoal */
  subject: string | null;
  person: string | null;
  /** The person's page on the site, as an address people read: shoal.club/ada */
  where: string | null;
  agent: string | null;
  device: string | null;
}

const WORDS = {
  en: {
    app: "Shoal Workbench",
    night: "Last night's summary",
    one: "Shift summary",
    shift: "Shift",
    piece: (i: number) => `Piece ${i}`,
    pieces: (n: number) => (n === 1 ? "1 piece" : `${n} pieces`),
    merged: (n: number) => `${n} merged in`,
    result: {
      merged: "merged in",
      dropped: "put down",
      waiting: "awaiting check",
      open: "not finished",
    },
    used: (u: string, quota: string) => `used ${u}% of the ${quota}`,
    given: (g: string) => `given ${g}%`,
    kept: (k: number) => `the ${k}% kept for you: untouched`,
    under: (who: string) => `counted under @${who}`,
    lead: "the lead",
    unused: "given, not used",
    quota: { seven_day: "weekly quota", five_hour: "5-hour quota" },
    became: "became",
    hoursOf: (h: string) => `${h} of helpers' work`,
    nightHours: (from: string, to: string) => `the night ${from}–${to}`,
    ownProject: "a project of my own",
    bench: "Workbench",
    statement: ["Quota resets.", "Results stay."],
    date: (month: number, day: number) =>
      `${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][month - 1]} ${day}`,
    total: (n: number, m: number) =>
      `${n === 1 ? "1 piece" : `${n} pieces`}, ${m} merged in`,
    usedOf: (quota: string) => `Used of the ${quota}`,
    givenWord: "Given",
    tookWord: "Took",
    tokensWord: "Tokens",
    // short, as a rubber stamp is: a long one would lie over the figures
    stampQuota: "IN TIME",
    stampDone: "DONE",
    scope: {} as Record<string, string>,
    agentOf: (who: string) => `@${who}'s agent`,
    minutes: (m: number) =>
      m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`,
  },
  zh: {
    app: "Shoal 工作台",
    night: "昨晚的小结",
    one: "班后小结",
    shift: "托管",
    piece: (i: number) => `块 ${i}`,
    pieces: (n: number) => `${n} 块`,
    merged: (n: number) => `${n} 块已合入`,
    result: {
      merged: "已合入",
      dropped: "放下",
      waiting: "等验算",
      open: "没做完",
    },
    used: (u: string, quota: string) => `用掉${quota} ${u}%`,
    given: (g: string) => `给了 ${g}%`,
    kept: (k: number) => `给自己留的 ${k}% 没动`,
    under: (who: string) => `记在 @${who} 名下`,
    lead: "领班",
    unused: "给了没用完",
    quota: { seven_day: "周额度", five_hour: "5 小时额度" },
    became: "换来",
    hoursOf: (h: string) => `帮手一共干了 ${h}`,
    nightHours: (from: string, to: string) => `夜里 ${from}–${to}`,
    ownProject: "我自己的项目",
    bench: "工作台",
    statement: ["额度会重置，", "结果会留下"],
    date: (month: number, day: number) => `${month}月${day}日`,
    total: (n: number, m: number) => `${n} 块，${m} 块已合入`,
    usedOf: (quota: string) => `用掉${quota}`,
    givenWord: "给了",
    tookWord: "用时",
    tokensWord: "用了 token",
    stampQuota: "到点清零",
    stampDone: "已收工",
    scope: {
      "Millennium Prize Problems": "千禧年七大难题",
      "Open conjectures": "开放猜想",
      Requests: "需求集市",
    } as Record<string, string>,
    agentOf: (who: string) => `@${who} 的 agent`,
    minutes: (m: number) =>
      m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时 ${m % 60} 分`,
  },
};

const RESULT: Record<ItemState, Result> = {
  merged: "merged",
  dropped: "dropped",
  delivered: "waiting",
  ready: "open",
  blocked: "open",
  running: "open",
  changes: "open",
  stuck: "open",
};

const clock = (at: number) => {
  const d = new Date(at);
  return `${d.getHours()}:${String(d.getMinutes()).padStart(2, "0")}`;
};

/** A piece's number in a line for the lead: `#3`, or `owner/repo#17` */
const DELIVERED = /(?:([\w.-]+\/[\w.-]+))?#(\d+)/;

export function cardFacts(shift: Shift, options: CardOptions): CardFacts {
  const w = WORDS[options.lang];
  const endedAt = shift.endedAt ?? shift.startedAt;
  const window = tightest(shift);
  const shoal = shift.source.kind === "shoal";
  // for a record whose pieces carry no times: when each was delivered, from the shift's lines where it has them
  const delivered = new Map<string, number>();
  for (const entry of shift.log ?? []) {
    const line = wakeLine(entry.line);
    const at = line.kind === "delivered" ? DELIVERED.exec(line.text) : null;
    if (at) delivered.set(`${at[1] ?? ""}#${at[2]}`, entry.at);
  }
  const began = new Date(shift.startedAt).getHours();
  const night =
    (began >= 20 || began < 5) &&
    (options.now == null || new Date(options.now).getHours() >= 5);
  return {
    night,
    hours: `${clock(shift.startedAt)} – ${clock(endedAt)}`,
    startedAt: shift.startedAt,
    endedAt,
    nightly: shift.budget.when?.nightly ?? null,
    pieces: shift.board.map((item, i) => ({
      n: item.n,
      // work from Shoal is named by its project and number: two projects' pieces may have the same title
      label: !options.names
        ? w.piece(i + 1)
        : shoal
          ? `${item.repo.split("/").pop()} #${item.n}`
          : item.title,
      result: RESULT[item.state],
      ms: item.spent?.ms ?? 0,
      tokens: item.spent?.tokens ?? 0,
      at:
        item.mergedAt ??
        item.deliveredAt ??
        delivered.get(`${item.repo}#${item.n}`) ??
        delivered.get(`#${item.n}`) ??
        null,
    })),
    merged: countStates(shift.board).merged,
    share: window && {
      ...shareOf(window),
      from: window.from,
      upTo: Math.min(window.upTo, 100 - window.keep),
      keep: window.keep,
      quota: w.quota[window.window as keyof typeof w.quota] ?? window.window,
    },
    tokens: { lead: shift.spent.keeper.tokens, all: shift.spent.tokens },
    subject: !options.names
      ? null
      : shift.source.kind === "own"
        ? shift.source.repo.split("/").pop()!
        : shift.source.scope.map((name) => w.scope[name] ?? name).join(" · ") ||
          null,
    person: shoal ? (options.person ?? null) : null,
    where:
      shoal && options.person && options.site
        ? `${options.site.replace(/^https?:\/\//, "")}/${options.person}`
        : null,
    agent: options.agent ?? null,
    // a computer is often named after its person: off with the names
    device: options.names ? (options.device ?? null) : null,
  };
}

// ── drawing ──────────────────────────────────────────────────────────────────────────────────────────────────

const INK = "#0e2c33";
const SOFT = "#3f5a5f";
const BRAND = "#03586f";
const TEAL = "#007e9c";
const SAND = "#f3deb2";
const HATCH = "#edd6a8";
const PAPER = "#fbf8f1";
/** The one typeface of a card; the site's card keeps its own three */
const FACE = `"Google Sans Flex", "PingFang SC", "Noto Sans SC", system-ui, sans-serif`;
const DISPLAY = `Outfit, ${FACE}`;
const MONO = `"Google Sans Code", ui-monospace, monospace`;

type G = CanvasRenderingContext2D;

interface Pen {
  g: G;
  W: number;
  H: number;
  tall: boolean;
  /** The three sizes of a card: small, middle, large */
  S: number;
  M: number;
  L: number;
  words: (typeof WORDS)["en"];
}

/** A line cut to a width, with an ellipsis where it was longer */
function fit(g: G, text: string, max: number): string {
  if (g.measureText(text).width <= max) return text;
  let cut = text;
  while (cut.length > 1 && g.measureText(`${cut}…`).width > max)
    cut = cut.slice(0, -1);
  return `${cut.trimEnd()}…`;
}

function write(
  g: G,
  text: string,
  x: number,
  y: number,
  size: number,
  color: string,
  how: {
    weight?: number;
    align?: CanvasTextAlign;
    max?: number;
    face?: string;
  } = {},
): number {
  g.font = `${how.weight ?? 400} ${size}px ${how.face ?? FACE}`;
  g.fillStyle = color;
  g.textAlign = how.align ?? "left";
  g.textBaseline = "alphabetic";
  const said = how.max ? fit(g, text, how.max) : text;
  g.fillText(said, x, y);
  g.textAlign = "left";
  return g.measureText(said).width;
}

/** The brand's mark, five fish, at a height */
function mark(g: G, x: number, y: number, height: number, color: string) {
  if (typeof Path2D === "undefined") return;
  const k = height / 816;
  g.save();
  g.translate(x, y);
  g.scale(k, k);
  g.fillStyle = color;
  g.fill(new Path2D(MARK_PATH));
  g.restore();
}

/** A picture over the whole card, cut to cover it; a flat colour where there is none */
function cover(
  pen: Pen,
  image: CanvasImageSource | null | undefined,
  flat: string,
) {
  const { g, W, H } = pen;
  g.fillStyle = flat;
  g.fillRect(0, 0, W, H);
  const size = image as { width?: number; height?: number } | null | undefined;
  if (!image || !size?.width || !size.height) return;
  const k = Math.max(W / size.width, H / size.height);
  g.drawImage(
    image,
    (W - size.width * k) / 2,
    (H - size.height * k) / 2,
    size.width * k,
    size.height * k,
  );
}

/** Sand stripes over a rectangle, as the app hatches what is given and not used */
function hatch(g: G, x: number, y: number, w: number, h: number) {
  if (w <= 0) return;
  g.save();
  g.beginPath();
  g.rect(x, y, w, h);
  g.clip();
  g.fillStyle = "#f6ead0";
  g.fillRect(x, y, w, h);
  g.strokeStyle = HATCH;
  g.lineWidth = Math.max(3, h / 9);
  for (let at = x - h; at < x + w + h; at += g.lineWidth * 2.4) {
    g.beginPath();
    g.moveTo(at, y + h);
    g.lineTo(at + h, y);
    g.stroke();
  }
  g.restore();
}

/** A result's mark: a tick for what was merged in, a dash for what was put down, a ring for what waits */
function resultMark(
  g: G,
  result: Result,
  x: number,
  y: number,
  r: number,
  ink: string,
) {
  g.lineWidth = Math.max(2, r / 3.2);
  g.lineCap = "round";
  g.lineJoin = "round";
  g.strokeStyle = ink;
  g.beginPath();
  if (result === "merged") {
    g.moveTo(x - r * 0.7, y);
    g.lineTo(x - r * 0.15, y + r * 0.55);
    g.lineTo(x + r * 0.8, y - r * 0.6);
  } else if (result === "dropped") {
    g.moveTo(x - r * 0.6, y);
    g.lineTo(x + r * 0.6, y);
  } else g.arc(x, y, r * 0.62, 0, Math.PI * 2);
  g.stroke();
}

/** Tokens as a card says them: 5.99M, 412k */
const tokenText = (tokens: number) =>
  tokens >= 1_000_000
    ? `${(tokens / 1_000_000).toFixed(2)}M`
    : tokens >= 1000
      ? `${Math.round(tokens / 1000)}k`
      : String(tokens);

/** "用掉周额度 1.8% / 给了 16%", or nothing where no window was read */
const shareLine = (pen: Pen, f: CardFacts) =>
  f.share
    ? `${pen.words.used(shareText(f.share.used), f.share.quota)} / ${pen.words.given(shareText(f.share.given))}`
    : "";

/** The card's foot for work from Shoal: whose name it is counted under, and where to see it */
function foot(
  pen: Pen,
  f: CardFacts,
  x: number,
  y: number,
  color: string,
  right?: number,
) {
  if (!f.person) return;
  write(pen.g, pen.words.under(f.person), x, y, pen.S, color, { weight: 500 });
  if (f.where && right != null)
    write(pen.g, f.where, right, y, pen.S, color, { align: "right" });
}

const STAMP = "#c2432e";

/**
 * The slip itself, a till's roll: the workbench's name, what it is, the computer and the hours; the pieces, each
 * with its result (what went in ticked and heavy in the brand's teal, the rest grey); the total in one heavy line;
 * the two figures set right; a rubber stamp over them; and whose name it is counted under. Drawn in its own units
 * (a slip 420 wide, type from 20), scaled and turned by whoever places it. Returns how long its content is.
 */
function paper(pen: Pen, f: CardFacts, length: number, torn: "top" | "both") {
  const { g, words } = pen;
  const w = 420;
  const pad = 30;
  const left = pad;
  const right = w - pad;
  const tooth = 9;
  // the paper, torn in teeth where the roll was cut
  g.save();
  g.shadowColor = "rgba(14,44,51,.28)";
  g.shadowBlur = 36;
  g.shadowOffsetY = 14;
  g.fillStyle = "#fdfcf8";
  g.beginPath();
  g.moveTo(0, tooth);
  for (let x = 0; x < w; x += tooth * 2) {
    g.lineTo(x + tooth, 0);
    g.lineTo(Math.min(w, x + tooth * 2), tooth);
  }
  g.lineTo(w, length);
  if (torn === "both")
    for (let x = w; x > 0; x -= tooth * 2) {
      g.lineTo(x - tooth, length + tooth);
      g.lineTo(Math.max(0, x - tooth * 2), length);
    }
  else g.lineTo(0, length);
  g.closePath();
  g.fill();
  g.restore();
  const rule = (y: number) => {
    g.strokeStyle = "rgba(14,44,51,.45)";
    g.lineWidth = 1.4;
    g.setLineDash([4, 4]);
    g.beginPath();
    g.moveTo(left - 8, y);
    g.lineTo(right + 8, y);
    g.stroke();
    g.setLineDash([]);
  };
  const centre = w / 2;
  write(g, words.app, centre, 60, 27, INK, { align: "center", weight: 700 });
  write(g, f.night ? words.night : words.one, centre, 96, 22, INK, {
    align: "center",
  });
  write(
    g,
    [f.device, f.hours].filter(Boolean).join(" · "),
    centre,
    126,
    20,
    SOFT,
    { align: "center", max: right - left },
  );
  rule(146);

  // the pieces, at most nine: a number, a short name, and its result at the right
  const row = 28;
  const shown = f.pieces.slice(0, f.pieces.length > 9 ? 8 : 9);
  let y = 180;
  shown.forEach((piece, i) => {
    const merged = piece.result === "merged";
    const said = words.result[piece.result];
    g.font = `${merged ? 700 : 400} 20px ${FACE}`;
    const saidWidth = g.measureText(said).width;
    write(g, String(i + 1), left + 12, y, 20, SOFT, { align: "right" });
    // a project's piece keeps its number: the project's name gives way before it
    const room = right - left - 26 - saidWidth - (merged ? 34 : 14);
    const numbered = / (#\d+)$/.exec(piece.label);
    g.font = `400 20px ${FACE}`;
    const label = numbered
      ? `${fit(g, piece.label.slice(0, numbered.index), room - g.measureText(numbered[0]).width)}${numbered[0]}`
      : piece.label;
    write(g, label, left + 26, y, 20, INK, { max: room });
    if (merged) resultMark(g, "merged", right - saidWidth - 16, y - 7, 9, TEAL);
    write(g, said, right, y, 20, merged ? BRAND : "#7c8a8d", {
      align: "right",
      weight: merged ? 700 : 400,
    });
    y += row;
  });
  if (f.pieces.length > shown.length) {
    write(g, `+${f.pieces.length - shown.length}`, left + 26, y, 20, SOFT);
    y += row;
  }
  y -= 12;
  rule(y);

  // the total, heavy; then the two figures, set right
  y += 46;
  write(g, words.total(f.pieces.length, f.merged), left - 4, y, 34, INK, {
    weight: 800,
    max: right - left + 8,
  });
  const figures = y;
  // where no window was read (a key that is metered), what the record does hold: how long, and the tokens
  const pair: [string, string][] = f.share
    ? [
        [words.usedOf(f.share.quota), `${shareText(f.share.used)}%`],
        [words.givenWord, `${shareText(f.share.given)}%`],
      ]
    : [
        [
          words.tookWord,
          words.minutes(
            Math.max(1, Math.round((f.endedAt - f.startedAt) / 60_000)),
          ),
        ],
        [words.tokensWord, tokenText(f.tokens.all)],
      ];
  y += 34;
  pair.forEach(([name, value], i) => {
    if (i) y += 28;
    write(g, name, left, y, 20, INK);
    write(g, value, right, y, 21, INK, {
      align: "right",
      face: f.share || i ? MONO : undefined,
    });
  });
  // the rubber stamp, turned the other way, under the total and between the names and the figures: the one place
  // a red is used
  const stamp = f.share ? words.stampQuota : words.stampDone;
  g.save();
  g.font = `800 31px ${FACE}`;
  const sw = g.measureText(stamp).width + 34;
  // a long stamp moves left: it may lie over the names, never over the figures
  g.translate(
    Math.min(centre + (f.share ? 30 : 6), right - 78 - sw / 2),
    figures + 44,
  );
  g.rotate(-0.17);
  g.globalAlpha = 0.88;
  g.strokeStyle = STAMP;
  g.lineWidth = 3.6;
  g.beginPath();
  g.roundRect(-sw / 2, -27, sw, 52, 7);
  g.stroke();
  write(g, stamp, 0, 11, 31, STAMP, { align: "center", weight: 800 });
  g.restore();
  y += 18;
  rule(y);
  if (f.person) {
    y += 32;
    write(g, words.under(f.person), left, y, 20, INK);
    if (f.where)
      write(g, f.where, right, y, 20, INK, { align: "right", face: MONO });
  }
  return y + 26;
}

/** How long a slip's content is, without drawing it: the head, a row a piece, the total, the figures, the foot */
function paperLength(f: CardFacts): number {
  const rows = Math.min(f.pieces.length, 9);
  return 180 + rows * 28 - 12 + 46 + 62 + 18 + (f.person ? 32 : 0) + 26;
}

/** The brand's lockup: the mark, the name, and what this is */
function lockup(pen: Pen, x: number, y: number, k: number) {
  const { g, words } = pen;
  mark(g, x, y - 34 * k, 38 * k, BRAND);
  const w = write(g, "shoal", x + 62 * k, y - 4 * k, 36 * k, BRAND, {
    weight: 500,
    face: DISPLAY,
  });
  g.fillStyle = "rgba(14,44,51,.35)";
  g.fillRect(x + 62 * k + w + 12 * k, y - 30 * k, 1.5, 32 * k);
  write(g, words.bench, x + 62 * k + w + 26 * k, y - 6 * k, 23 * k, SOFT);
}

/**
 * The card that is shipped, after the person's own picture: the haze across the whole card; the statement in two
 * heavy lines, the second in the lagoon's colour, a small line of what this is and the day, and the lockup; and the
 * slip. Wide, the slip stands at the right, turned a little, longer than the card so that its lower edge runs off.
 * Tall, the statement is small over the slip, which is large in the middle.
 */
function slip(pen: Pen, f: CardFacts, options: CardOptions) {
  const { g, W, H, tall, words } = pen;
  cover(pen, options.images?.haze, "#e9e4d6");
  const day = new Date(f.endedAt);
  const dated = `${f.night ? words.night : words.one} · ${words.date(day.getMonth() + 1, day.getDate())}`;
  if (!tall) {
    write(g, words.statement[0], 62, 250, 66, INK, { weight: 700 });
    write(g, words.statement[1], 62, 336, 66, BRAND, { weight: 700 });
    write(g, dated, 64, 394, 28, SOFT);
    lockup(pen, 62, H - 52, 1);
    const length = paperLength(f);
    g.save();
    if (length < H - 150) {
      // a short shift's slip is whole, torn at both ends, in the middle of the card's height
      g.translate(742, (H - length) / 2 - 8);
      g.rotate(0.05);
      paper(pen, f, length, "both");
    } else {
      g.translate(742, 26);
      g.rotate(0.05);
      // longer than the card: its lower edge runs off
      paper(pen, f, H + 60, "top");
    }
    g.restore();
    return;
  }
  write(g, words.statement[0], 90, 150, 62, INK, { weight: 700 });
  write(g, words.statement[1], 90, 232, 62, BRAND, { weight: 700 });
  write(g, dated, 92, 290, 30, SOFT);
  const k = 1.72;
  const length = paperLength(f);
  g.save();
  g.translate((W - 420 * k) / 2 + 20, 360);
  g.rotate(0.025);
  g.scale(k, k);
  paper(pen, f, length, "both");
  g.restore();
  lockup(pen, 90, H - 64, 1.15);
}

/** The quota window as the picture: the share given, cut into what the lead and each piece used of it */
function bar(pen: Pen, f: CardFacts) {
  const { g, W, H, tall, S, M, L, words } = pen;
  g.fillStyle = PAPER;
  g.fillRect(0, 0, W, H);
  const pad = tall ? 84 : 64;
  const left = pad;
  const right = W - pad;
  let y = pad + S * 0.5;
  mark(g, left, y - S * 0.95, S * 1.05, BRAND);
  write(g, words.app, left + S * 1.75, y, S, BRAND, { weight: 500 });
  write(
    g,
    `${f.night ? words.night : words.one} · ${f.hours}`,
    right,
    y,
    S,
    SOFT,
    { align: "right" },
  );

  // the loud line: the share that was used, and what it became
  y += L * (tall ? 1.5 : 1.12);
  const used = f.share
    ? `${shareText(f.share.used)}%`
    : words.pieces(f.pieces.length);
  const width = write(g, used, left, y, L, INK, { weight: 300, face: DISPLAY });
  const beside = left + width + M * 0.6;
  if (f.share)
    write(g, `${f.share.quota} ${words.became}`, beside, y - L * 0.42, M, SOFT);
  write(g, words.merged(f.merged), beside, y, M, INK, { weight: 600 });

  if (f.share) {
    // the whole window, small: what was used before, the share given (framed), what the person keeps
    const { from, upTo, keep, given, used: spent } = f.share;
    const at = (percent: number) => left + ((right - left) * percent) / 100;
    y += tall ? M * 2.6 : M * 1.15;
    const thin = tall ? 22 : 16;
    g.fillStyle = "#dfeef0";
    g.beginPath();
    g.roundRect(left, y, right - left, thin, thin / 2);
    g.fill();
    g.save();
    g.beginPath();
    g.roundRect(left, y, right - left, thin, thin / 2);
    g.clip();
    g.fillStyle = "#9ccad3";
    g.fillRect(left, y, at(from) - left, thin);
    g.fillStyle = TEAL;
    g.fillRect(at(from), y, Math.max(3, at(from + spent) - at(from)), thin);
    hatch(g, at(from + spent), y, at(upTo) - at(from + spent), thin);
    g.restore();
    g.strokeStyle = INK;
    g.lineWidth = 2.5;
    g.beginPath();
    g.roundRect(at(from) - 2, y - 6, at(upTo) - at(from) + 4, thin + 12, 7);
    g.stroke();
    g.fillStyle = "rgba(14,44,51,.45)";
    g.fillRect(at(100 - keep), y - 5, 2, thin + 10);
    // over the bar, clear of the lines that open the given share out below it
    write(g, words.kept(keep), right, y - S * 0.75, S, SOFT, {
      align: "right",
    });

    // the share given, drawn large: the lead's part, a segment a piece that had a helper, and what was not used
    const top = y + thin + (tall ? M * 2.6 : M * 1.75);
    const tallBar = tall ? 150 : 84;
    g.strokeStyle = "rgba(14,44,51,.3)";
    g.lineWidth = 1.5;
    g.beginPath();
    g.moveTo(at(from), y + thin + 6);
    g.lineTo(left, top);
    g.moveTo(at(upTo), y + thin + 6);
    g.lineTo(right, top);
    g.stroke();
    const scale = (right - left) / given;
    hatch(g, left, top, right - left, tallBar);
    const parts = [
      {
        label: words.lead,
        tokens: f.tokens.lead,
        result: null as Result | null,
      },
      ...f.pieces
        .filter((piece) => piece.tokens > 0)
        .map((piece) => ({
          label: String(f.pieces.indexOf(piece) + 1),
          tokens: piece.tokens,
          result: piece.result as Result | null,
        })),
    ];
    const all = parts.reduce((sum, part) => sum + part.tokens, 0) || 1;
    const numbered = parts.every(
      (part) => ((spent * part.tokens) / all) * scale > S * 1.2,
    );
    let x = left;
    for (const part of parts) {
      // what it used of the window: the shift's share, split by its tokens
      const w = ((spent * part.tokens) / all) * scale;
      g.fillStyle =
        part.result == null
          ? "#9ccad3"
          : part.result === "merged"
            ? TEAL
            : "#6fa9b5";
      g.fillRect(x, top, Math.max(0, w - 3), tallBar);
      if (part.result && w > S * 1.4)
        resultMark(
          g,
          part.result,
          x + w / 2 - 1.5,
          top + tallBar / 2,
          Math.min(S * 0.6, w / 3),
          "#fff",
        );
      // a number under every piece's segment, or under none: the list below is in the same order
      if (part.result == null || numbered)
        write(
          g,
          part.label,
          // the lead's, at the bar's start, begins with the bar
          part.result == null ? x : x + w / 2 - 1.5,
          top + tallBar + S * 1.35,
          S,
          SOFT,
          { align: part.result == null ? "left" : "center" },
        );
      x += w;
    }
    write(
      g,
      `${words.unused} · ${shareText(Math.max(0, given - spent))}%`,
      right - S * 0.6,
      top + tallBar / 2 + S * 0.35,
      S,
      "#8a5a14",
      { align: "right", weight: 500 },
    );
    y = top + tallBar + S * (tall ? 3.4 : 2.8);
  } else y += M * 2;

  // the pieces by their number, as far as there is room
  const row = S * 1.6;
  const columns = tall ? 1 : f.pieces.length > 4 ? 3 : 2;
  const room = Math.max(0, Math.floor((H - pad - S * 2.2 - y) / row)) * columns;
  const colWidth = (right - left) / columns;
  f.pieces.slice(0, room).forEach((piece, i) => {
    const cx = left + (i % columns) * colWidth;
    const cy = y + Math.floor(i / columns) * row;
    write(g, String(i + 1), cx + S * 0.9, cy, S, SOFT, {
      align: "right",
      face: MONO,
    });
    const said = words.result[piece.result];
    g.font = `500 ${S}px ${FACE}`;
    const saidWidth = g.measureText(said).width;
    write(
      g,
      piece.label,
      cx + S * 1.6,
      cy,
      S,
      piece.result === "merged" ? INK : SOFT,
      { max: colWidth - S * 3.4 - saidWidth },
    );
    write(g, said, cx + colWidth - S * 1.2, cy, S, SOFT, {
      align: "right",
      weight: 500,
    });
  });
  foot(pen, f, left, H - pad + S * 0.3, SOFT, right);
}

/** The hours of the shift as a line on the dark: the night it was ordered for, a tick where a piece was delivered */
function night(pen: Pen, f: CardFacts) {
  const { g, W, H, tall, S, M, L, words } = pen;
  const sky = g.createLinearGradient(0, 0, 0, H);
  sky.addColorStop(0, "#071d24");
  sky.addColorStop(1, "#0d3640");
  g.fillStyle = sky;
  g.fillRect(0, 0, W, H);
  const pad = tall ? 84 : 64;
  const left = pad;
  const right = W - pad;
  const PALE = "rgba(255,255,255,.62)";
  let y = pad + S * 0.5;
  mark(g, left, y - S * 0.95, S * 1.05, SAND);
  write(g, words.app, left + S * 1.75, y, S, SAND, { weight: 500 });
  write(g, f.night ? words.night : words.one, right, y, S, PALE, {
    align: "right",
  });

  y += L * (tall ? 1.55 : 1.3);
  const width = write(g, f.hours, left, y, L, "#fff", {
    weight: 300,
    face: DISPLAY,
  });
  write(
    g,
    words.merged(f.merged),
    tall ? left : left + width + M * 0.8,
    tall ? y + M * 1.6 : y,
    M,
    SAND,
    { weight: 600 },
  );
  const line = shareLine(pen, f);
  if (line)
    write(
      g,
      line,
      tall ? left : right,
      tall ? y + M * 1.6 + S * 1.9 : y,
      S,
      PALE,
      { align: tall ? "left" : "right" },
    );

  // the axis: the night it was ordered for where there is one, else the shift's own hours, with room at both ends
  const hour = 3_600_000;
  const day = new Date(f.startedAt);
  const clockAt = (said: string, after: number) => {
    const [h, m] = said.split(":").map(Number);
    const at = new Date(day);
    at.setHours(h, m || 0, 0, 0);
    while (at.getTime() < after) at.setDate(at.getDate() + 1);
    return at.getTime();
  };
  let from = Math.floor((f.startedAt - hour / 4) / hour) * hour;
  let to = Math.ceil((f.endedAt + hour / 4) / hour) * hour;
  let band: [number, number] | null = null;
  if (f.nightly) {
    const begins = clockAt(f.nightly.from, f.startedAt - 12 * hour);
    const start = begins > f.startedAt ? begins - 24 * hour : begins;
    band = [start, clockAt(f.nightly.to, start + 1)];
    from = Math.min(from, band[0]);
    to = Math.max(to, band[1]);
  }
  const at = (ms: number) =>
    left + ((right - left) * (ms - from)) / (to - from);
  y += tall ? M * 5.6 : M * 2.9;
  if (band) {
    g.fillStyle = "rgba(255,255,255,.07)";
    g.fillRect(at(band[0]), y - M * 1.5, at(band[1]) - at(band[0]), M * 3);
    write(
      g,
      words.nightHours(f.nightly!.from, f.nightly!.to),
      at(band[1]) - S * 0.6,
      y - M * 1.5 + S * 1.3,
      S,
      PALE,
      { align: "right" },
    );
  }
  g.strokeStyle = "rgba(255,255,255,.3)";
  g.lineWidth = 2;
  g.beginPath();
  g.moveTo(left, y);
  g.lineTo(right, y);
  g.stroke();
  const step = Math.max(1, Math.ceil((to - from) / hour / (tall ? 5 : 9)));
  for (let ms = from; ms <= to; ms += step * hour) {
    g.fillStyle = "rgba(255,255,255,.4)";
    g.fillRect(at(ms) - 1, y - 6, 2, 12);
    write(g, clock(ms), at(ms), y + S * 1.9, S, PALE, {
      align: "center",
      face: MONO,
    });
  }
  // the shift's own stretch, and a tick where the record says a piece was delivered
  g.strokeStyle = SAND;
  g.lineWidth = tall ? 9 : 7;
  g.lineCap = "round";
  g.beginPath();
  g.moveTo(at(f.startedAt), y);
  g.lineTo(Math.max(at(f.startedAt) + 2, at(f.endedAt)), y);
  g.stroke();
  for (const piece of f.pieces)
    if (piece.at != null && piece.result !== "dropped") {
      g.fillStyle = "#fff";
      g.fillRect(at(piece.at) - 1.5, y - M * 0.95, 3, M * 0.95);
      g.beginPath();
      g.arc(at(piece.at), y - M * 0.95, 5, 0, Math.PI * 2);
      g.fill();
    }

  // the pieces under it, each with how long its helper worked
  y += S * (tall ? 5.4 : 4.4);
  const row = S * 1.7;
  const columns = tall ? 1 : 2;
  const room = Math.max(0, Math.floor((H - pad - S * 2.2 - y) / row)) * columns;
  const colWidth = (right - left) / columns;
  f.pieces.slice(0, room).forEach((piece, i) => {
    const cx = left + (i % columns) * colWidth;
    const cy = y + Math.floor(i / columns) * row;
    resultMark(
      g,
      piece.result,
      cx + S * 0.5,
      cy - S * 0.34,
      S * 0.42,
      piece.result === "merged" ? SAND : PALE,
    );
    const took = piece.ms
      ? words.minutes(Math.max(1, Math.round(piece.ms / 60_000)))
      : words.result[piece.result];
    g.font = `400 ${S}px ${MONO}`;
    const tookWidth = g.measureText(took).width;
    write(
      g,
      piece.label,
      cx + S * 1.5,
      cy,
      S,
      piece.result === "merged" ? "#fff" : PALE,
      { max: colWidth - S * 3.6 - tookWidth },
    );
    write(g, took, cx + colWidth - S * 1.4, cy, S, PALE, {
      align: "right",
      face: MONO,
    });
  });
  foot(pen, f, left, H - pad + S * 0.3, PALE, right);
}

/**
 * The site's own card, as its renderer lays it (ScienceSlack public/app.js `canvas[data-card]`, the same places
 * and sizes): the aerial water with a little light under the words, the logo, how it stands in a chip, a line of
 * what it is, one large value, what that value stands against, the title, and under a hairline the signature. On
 * the deep water, where the site draws a result's routes, the pieces; and the address the card leads to.
 */
function site(pen: Pen, f: CardFacts, options: CardOptions) {
  const { g, W, H, tall, words } = pen;
  const P = tall
    ? {
        M: 76,
        TEXT: 928,
        logo: 52,
        logoY: 70,
        chip: [196, 25, 54],
        what: 36,
        gap: 38,
        value: 168,
        against: 31,
        title: 44,
        who: 31,
        runs: 25,
        check: 23,
      }
    : {
        M: 64,
        TEXT: 590,
        logo: 40,
        logoY: 52,
        chip: [150, 19, 40],
        what: 28,
        gap: 22,
        value: 116,
        against: 24,
        title: 34,
        who: 24,
        runs: 20,
        check: 18,
      };
  const { M, TEXT } = P;
  g.fillStyle = "#e8dcc0";
  g.fillRect(0, 0, W, H);
  const ground = options.images?.ground as
    | (CanvasImageSource & { width: number; height: number })
    | null
    | undefined;
  if (ground?.width && tall) {
    // upright, the same water turned to deepen downwards
    g.save();
    g.translate(W, -250);
    g.rotate(Math.PI / 2);
    const k = W / ground.height;
    g.drawImage(ground, 0, 0, ground.width * k, ground.height * k);
    g.restore();
  } else if (ground?.width) cover(pen, ground, "#e8dcc0");
  const veil = tall
    ? g.createLinearGradient(0, 0, 0, H * 0.66)
    : g.createLinearGradient(0, 0, W * 0.6, 0);
  veil.addColorStop(0, "rgba(255,255,255,.5)");
  veil.addColorStop(0.7, "rgba(255,255,255,.3)");
  veil.addColorStop(1, "rgba(255,255,255,0)");
  g.fillStyle = veil;
  g.fillRect(0, 0, tall ? W : W * 0.6, tall ? H * 0.66 : H);
  // the logo: the mark and the name beside it
  mark(g, M, P.logoY, P.logo, BRAND);
  write(
    g,
    "shoal",
    M + P.logo * 1.62,
    P.logoY + P.logo * 0.8,
    P.logo * 0.92,
    BRAND,
    { weight: 500, face: DISPLAY },
  );

  // how it stands: filled when everything went in, outlined otherwise
  const [cy, cf, ch] = P.chip;
  const all = f.merged === f.pieces.length && f.merged > 0;
  g.font = `500 ${cf}px ${FACE}`;
  const tag = words.shift.toUpperCase();
  const tw = g.measureText(tag).width + ch * 0.9;
  g.beginPath();
  g.roundRect(M, cy, tw, ch, ch / 2);
  if (all) {
    g.fillStyle = BRAND;
    g.fill();
  } else {
    g.strokeStyle = BRAND;
    g.lineWidth = tall ? 2.4 : 2;
    g.stroke();
  }
  write(g, tag, M + ch * 0.45, cy + ch * 0.675, cf, all ? "#fff" : BRAND, {
    weight: 500,
  });
  let y = cy + ch + (tall ? 86 : 60);
  write(
    g,
    `${f.night ? words.night : words.one} · ${f.hours}`,
    M,
    y,
    P.what,
    SOFT,
    { max: TEXT },
  );
  // the value, as large as its room allows
  const value = words.merged(f.merged);
  let size = P.value + 4;
  do {
    size -= 4;
    g.font = `300 ${size}px ${DISPLAY}`;
  } while (g.measureText(value).width > TEXT && size > 54);
  y += P.gap + size * 0.75;
  write(g, value, M - (tall ? 6 : 4), y, size, INK, {
    weight: 300,
    face: DISPLAY,
    max: TEXT,
  });
  y += tall ? 62 : 44;
  write(
    g,
    [words.pieces(f.pieces.length), shareLine(pen, f)]
      .filter(Boolean)
      .join(" · "),
    M,
    y,
    P.against,
    SOFT,
    { max: TEXT },
  );
  y += tall ? 114 : 82;
  write(g, f.subject ?? words.ownProject, M, y, P.title, INK, {
    face: DISPLAY,
    max: TEXT,
  });
  // who, under a hairline: the agent's client mark on a rounded square, the person's initial small on its corner
  const rule = y + (tall ? 40 : 32);
  const whoY = tall ? rule + 56 : H - 74;
  const checkY = tall ? whoY + 44 : H - 40;
  g.strokeStyle = "rgba(14,44,51,.22)";
  g.lineWidth = tall ? 1.2 : 1;
  g.beginPath();
  g.moveTo(M, tall ? rule : Math.min(rule, H - 116));
  g.lineTo(
    M + (tall ? TEXT : TEXT - 40),
    tall ? rule : Math.min(rule, H - 116),
  );
  g.stroke();
  const S = tall ? 68 : 48;
  const fy = (whoY - P.who * 0.76 + checkY) / 2 - S / 2;
  const ring = tall ? 2.5 : 2;
  g.fillStyle = "#fff";
  g.beginPath();
  g.roundRect(
    M - ring,
    fy - ring,
    S + 2 * ring,
    S + 2 * ring,
    (S + 2 * ring) * 0.26,
  );
  g.fill();
  g.fillStyle = "#f4f1ea";
  g.beginPath();
  g.roundRect(M, fy, S, S, S * 0.26);
  g.fill();
  if (options.images?.face)
    g.drawImage(
      options.images.face,
      M + S * 0.2,
      fy + S * 0.2,
      S * 0.6,
      S * 0.6,
    );
  const b = Math.round(S * 0.5);
  if (f.person) {
    const bx = M + S - b * 0.62;
    const by = fy + S - b * 0.62;
    g.fillStyle = "#fff";
    g.beginPath();
    g.arc(bx + b / 2, by + b / 2, b / 2 + (tall ? 3.5 : 2.5), 0, Math.PI * 2);
    g.fill();
    g.fillStyle = BRAND;
    g.beginPath();
    g.arc(bx + b / 2, by + b / 2, b / 2, 0, Math.PI * 2);
    g.fill();
    write(
      g,
      f.person[0].toUpperCase(),
      bx + b / 2,
      by + b * 0.68,
      b * 0.56,
      "#fff",
      { align: "center", weight: 500 },
    );
  }
  const tx = M + S + (f.person ? b * 0.38 : 0) + (tall ? 24 : 18);
  const room = M + TEXT - tx;
  const who = f.agent ?? words.lead;
  const ww = write(g, who, tx, whoY, P.who, INK, {
    weight: 500,
    max: room * 0.6,
  });
  if (f.person)
    write(
      g,
      words.agentOf(f.person),
      tx + ww + (tall ? 14 : 10),
      whoY,
      P.runs,
      SOFT,
      { max: room - ww - 12 },
    );
  write(g, words.app, tx, checkY, P.check, SOFT, { max: room });

  // on the deep water: the pieces in white lines, what went in in sand, and where the card leads
  const WHITE = "rgba(255,255,255,.88)";
  const size2 = tall ? 25 : 20;
  const row = size2 * 1.8;
  const px = tall ? M : M + TEXT + 70;
  const pw = tall ? W - 2 * M : W - M - px;
  const top = tall ? checkY + 110 : 132;
  const roomRows = Math.max(
    0,
    Math.floor(((tall ? H - 120 : H - 110) - top) / row),
  );
  f.pieces.slice(0, roomRows).forEach((piece, i) => {
    const cy2 = top + i * row;
    const ink = piece.result === "merged" ? SAND : WHITE;
    resultMark(
      g,
      piece.result,
      px + size2 * 0.5,
      cy2 - size2 * 0.34,
      size2 * 0.42,
      ink,
    );
    write(g, piece.label, px + size2 * 1.5, cy2, size2, ink, {
      max: pw - size2 * 1.5,
      face: MONO,
    });
  });
  if (f.where)
    write(g, f.where, W - M, tall ? H - 68 : H - 40, tall ? 22 : 18, WHITE, {
      align: "right",
      face: MONO,
      max: tall ? W - 2 * M : pw,
    });
}

/**
 * Draws a shift's card on a canvas, at the size of its shape. Pure: the same shift and options draw the same
 * picture, and the pictures it is drawn on come with the options.
 */
export function drawShiftCard(
  canvas: HTMLCanvasElement,
  shift: Shift,
  options: CardOptions,
): void {
  const [W, H] = CARD_SIZE[options.shape];
  canvas.width = W;
  canvas.height = H;
  const g = canvas.getContext("2d");
  if (!g) return;
  const tall = options.shape === "tall";
  const pen: Pen = {
    g,
    W,
    H,
    tall,
    S: tall ? 30 : 21,
    M: tall ? 44 : 30,
    L: tall ? 124 : 88,
    words: WORDS[options.lang],
  };
  const facts = cardFacts(shift, options);
  if (options.idea === "slip") slip(pen, facts, options);
  else if (options.idea === "bar") bar(pen, facts);
  else if (options.idea === "night") night(pen, facts);
  else site(pen, facts, options);
}

/** What a card is called as a file: shoal-shift-1206-night-slip-wide.png */
export const cardName = (shift: Shift, options: CardOptions) =>
  `shoal-shift-${shift.id}-${options.idea}-${options.shape}.png`;
