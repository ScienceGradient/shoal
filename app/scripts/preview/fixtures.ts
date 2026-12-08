// What the preview's backend answers. Two things are real here, and the rest is said to be made up where it is.
//
// The own-project shift is a bench run of 2026-12-06 on the small project tidytext: ada asked, in Chinese, for its
// README's known issues to be fixed. Two runs are here as they happened (pieces, times, costs, the lead's lines and
// words):
//   K2, the one shown: the lead planned four pieces in 261 s; ada then told it to leave the command-line one out,
//       which it took off the board 39 s later for $0.19; the other three were merged. 13 min 10 s, $4.31.
//   K1, the earlier shift in the list of summaries: all four merged in 11 min 39 s for $4.58.
// `shiftAt` is a run at a second of its time, so a scene is a moment that happened.
//
// The shift on Shoal is what a real lead picked from the live task list on 2026-12-06 (bench run p1: four size-s
// pieces, one per project, with its reasons and its picking turn's cost, $0.46 in 111 s). That run only picked: what
// became of the four pieces afterwards (their states, costs and times) is made up.
//
// K2's pieces carry plain-words titles written for this preview (the run's own were English shorthand such as
// "slugify: fold accents and return n-a for an empty result"); a fresh run whose lead writes them so replaces them.
//
// Made up everywhere: the quota windows and every share of them (the bench ran on a metered key), the estimates in
// shares (set from what K1's sessions of each size cost), `doneWhen`, the stop rules' wording, the plan waiting for
// a Start, a pause, the armed order, the rows of the `states` scene past #4, and the projects on this computer.
//
// The page picks its scene by the address: ?scene=<name> (see SCENES; `order-own` and `order-shoal` are no shift,
// with the order filled in), ?t=<seconds> for any other moment of K2, &first=1 for a first shift on this computer
// (no share is known yet), &theme=light|dark, &lang=en|zh, &view=<page>, &clock=H:MM for the hour it is.

import type { TerminalEvent, TerminalInfo } from "../../src/lib/api/shoal";
import type {
  Reviewer,
  Shift,
  ShiftItem,
  ShiftStart,
} from "../../src/shoal/shift";
import { screenOf } from "./screens";
import { emit, type Channel } from "./tauri";

const query = new URLSearchParams(location.search);
const SCENE = query.get("scene") ?? "running";
const ZH = (query.get("lang") ?? "en") === "zh";
/** A first shift on this computer: nothing says yet what a piece costs of a window */
const FIRST = query.has("first");
const NOW = Date.now();
/** What the back end words in the app's language (names, rules) */
const say = (en: string, zh: string) => (ZH ? zh : en);
const MIN = 60_000;
const SITE = "https://shoal.club";

// ── the runs ─────────────────────────────────────────────────────────────────────────────────────────────────

const ASKED = "把 README 里列的已知问题修掉，Wanted 里的也尽量做，测试补上。";
const CHECK = "python3 -m unittest discover -s tests -q";
const START = `[shift] start: ada says: "${ASKED}" The budget is $6 of quota (an API-price estimate; your own turns count) and 40 minutes, with up to 3 sessions at once. Plan it: read skills/plan.md first.`;
const delivered = (n: number, pull: number, said: string) =>
  `[shift] delivered #${n} → pull request #${pull} by ada-claude (check: passed, "${said}"). Review it: read skills/review.md first.`;

/** An issue of a run, in seconds of its time: when it was opened, when its session ran, when it was merged */
interface Ran {
  n: number;
  title: string;
  size: "s" | "m";
  branch: string;
  pull: number;
  made: number;
  start: number;
  end: number;
  merged: number;
  /** Taken off the board at this second, with these words */
  dropped?: [at: number, verdict: string];
  usd: number;
  tokens: number;
}

/** A turn of the maintainer: the line, when it came, when it was typed to it, when the turn was over, what it added */
interface Turn {
  at: number;
  typed: number;
  over: number;
  usd: number;
  tokens: number;
  doing: string;
  line: string;
}

interface Run {
  id: string;
  seconds: number;
  usd: number;
  /** Why it ended, as its end line says */
  why: string;
  issues: Ran[];
  turns: Turn[];
  receipt: string;
}

const never = Number.POSITIVE_INFINITY;

/**
 * The pieces in plain words. The first three are the titles the lead of run k5 (2026-12-06, the same ask on the same
 * project, told to say what will be different when a piece is done) gave its three pieces; the English ones are a
 * translation made for this preview. K2 cut the same work in four: its third and fourth piece take k5's third title
 * in its two halves (the last two entries).
 */
const PLAIN = ZH
  ? [
      "slug 遇到带重音的词不再丢字母，全是标点时给出 n-a",
      "中文换行不再超出宽度，网址也不会被从中间截断",
      "表格遇到缺格的行不再报错、数字列靠右，并能输出 JSON 和显示版本号",
      "表格遇到缺格的行不再报错、数字列靠右",
      "能输出 JSON 和显示版本号",
    ]
  : [
      "slug no longer drops the letters of accented words, and gives n-a when all is punctuation",
      "Chinese text no longer wraps past the width, and a URL is never cut in the middle",
      "A table row with missing cells no longer fails, number columns align right, and it can output JSON and show its version",
      "A table row with missing cells no longer fails, and number columns align right",
      "It can output JSON and show its version",
    ];

const K2: Run = {
  id: "1206-tidytext",
  seconds: 790,
  usd: 4.312,
  why: "nothing is left to start",
  issues: [
    {
      n: 1,
      title: PLAIN[0],
      size: "s",
      branch: "i1-slugify-fold-accents",
      pull: 5,
      made: 240,
      start: 262,
      end: 355,
      merged: 395,
      usd: 0.341,
      tokens: 382_613,
    },
    {
      n: 2,
      title: PLAIN[1],
      size: "s",
      branch: "i2-wrap-count-cjk",
      pull: 7,
      made: 241,
      start: 262,
      end: 631,
      merged: 716,
      usd: 1.106,
      tokens: 990_751,
    },
    {
      n: 3,
      title: PLAIN[3],
      size: "s",
      branch: "i3-table-render-short",
      pull: 6,
      made: 242,
      start: 262,
      end: 396,
      merged: 485,
      usd: 0.512,
      tokens: 437_521,
    },
    {
      n: 4,
      title: PLAIN[4],
      size: "s",
      branch: "i4-cli-add-version",
      pull: 0,
      made: 242,
      start: never,
      end: never,
      merged: never,
      // the maintainer's comment on the issue, as the one line a verdict is
      dropped: [
        289,
        say(
          "not taken: deferred at ada's request so the budget goes to the bug fixes (#1–#3)",
          "not taken: 按 ada 的话先放下，预算留给前面三块（#1–#3）",
        ),
      ],
      usd: 0,
      tokens: 0,
    },
  ],
  turns: [
    {
      at: 1,
      typed: 1,
      over: 261,
      usd: 0.989,
      tokens: 511_147,
      doing: "planning",
      line: START,
    },
    {
      at: 261,
      typed: 261,
      over: 300,
      usd: 0.19,
      tokens: 352_385,
      doing: "answering ada",
      line: "[person] 先别做命令行那一项（--json 和 --version），预算留给前面几个。",
    },
    {
      at: 358,
      typed: 358,
      over: 413,
      usd: 0.228,
      tokens: 555_799,
      doing: "reviewing #1 → pull request #5",
      line: delivered(1, 5, "Ran 8 tests in 0.000s · OK"),
    },
    {
      at: 399,
      typed: 413,
      over: 499,
      usd: 0.31,
      tokens: 627_384,
      doing: "reviewing #3 → pull request #6",
      line: delivered(3, 6, "Ran 7 tests in 0.000s · OK"),
    },
    {
      at: 634,
      typed: 634,
      over: 732,
      usd: 0.398,
      tokens: 723_945,
      doing: "reviewing #2 → pull request #7",
      line: delivered(2, 7, "Ran 12 tests in 0.000s · OK"),
    },
    {
      at: 756,
      typed: 756,
      over: 788,
      // with the run's budget turn (0.092, 216 357 tokens), whose line the app's backend does not send
      usd: 0.238,
      tokens: 548_802,
      doing: "writing the receipt",
      line: "[shift] end: nothing is left to start. $4.17 of $6 spent in 13 minutes; 1 issues still open. Write the receipt: read skills/receipt.md first.",
    },
  ],
  receipt: `**要求**：修掉 README 的已知问题，Wanted 尽量做，补测试。

**完成**
- #1 slugify（重音折叠、空结果给 \`n-a\`）→ PR #5，已合并。
- #3 table（短行补空、数字列右对齐）→ PR #6，已合并。
- #2 wrap（CJK 双宽、URL 不折行）→ PR #7，已合并。
- 测试从 2 个加到 23 个（slug 6、table 5、wrap 10），全部通过。

**没做**

Wanted 里的 \`--version\` 和 \`table --json\`（#4）。你中途让我先别做，预算留给已知问题；#4 仍开着，撤了 \`shift\` 标签，下次可直接排。

**花费**

3 个会话 $1.96，我自己的回合 $2.21，合计 $4.17 / $6，用时 13 / 40 分钟。

**下次会改**

开工前先问清 Wanted 是否在预算内，免得排了又撤；另外 wrap 一项的费用是另两项的两倍多，拆成两个先后的小 issue 会更好控。`,
};

const K1: Run = {
  id: "1206-tidytext-1",
  seconds: 699,
  usd: 4.583,
  why: "nothing is left open",
  issues: [
    {
      n: 1,
      title: "slugify: fold accents and return n-a for punctuation-only input",
      size: "s",
      branch: "i1-slugify-fold-accents",
      pull: 7,
      made: 149,
      start: 298,
      end: 380,
      merged: 552,
      usd: 0.315,
      tokens: 364_012,
    },
    {
      n: 2,
      title: "wrap: count CJK as two columns and never split URLs",
      size: "m",
      branch: "i2-wrap-count-cjk",
      pull: 8,
      made: 149,
      start: 170,
      end: 600,
      merged: 668,
      usd: 1.363,
      tokens: 1_347_668,
    },
    {
      n: 3,
      title:
        "table: render missing cells empty and right-align numeric columns",
      size: "m",
      branch: "i3-table-render-missing",
      pull: 5,
      made: 153,
      start: 170,
      end: 294,
      merged: 382,
      usd: 0.44,
      tokens: 487_623,
    },
    {
      n: 4,
      title: "CLI: table --json and --version",
      size: "s",
      branch: "i4-cli-table-json",
      pull: 6,
      made: 153,
      start: 170,
      end: 342,
      merged: 437,
      usd: 0.638,
      tokens: 759_146,
    },
  ],
  // its turns as one: what the maintainer's eight turns came to
  turns: [
    {
      at: 1,
      typed: 1,
      over: 697,
      usd: 1.827,
      tokens: 2_902_771,
      doing: "",
      line: START,
    },
  ],
  // as the maintainer wrote it, but for its cost sentence: the bench had summed a running total there
  receipt: `ada 要的是：修掉 README 里全部已知问题，Wanted 尽量做，测试补上。

完成情况（都已合并，没有遗留）：
- #1 slugify 折叠重音、纯标点返回 \`n-a\` → PR #7，已合并。
- #2 wrap 按显示宽度算 CJK、URL 不拆行 → PR #8，已合并。
- #3 table 短行缺格留空、数字列右对齐 → PR #5，已合并。
- #4 \`table --json\` 与 \`--version\` → PR #6，已合并。

六个已知问题和两个 Wanted 全部落地，slug、wrap、table 和 CLI 都有了测试，检查通过。

花费：四个会话共 $2.76（#1 $0.32、#2 $1.36、#3 $0.44、#4 $0.64），我自己的回合 $1.83，合计 $4.58，用了 11 分钟。`,
};

/**
 * made up: the windows a shift draws on. The weekly one is the one given a share of: 46% used, of which this pace
 * leaves 36 points unused at its reset in 47 hours, 16 of them short of the 20 ada keeps (so the shift may use it up
 * to 62%). Over K2 it goes 46% → 47.9%; the 5-hour one, watched only up to ada's own share, 31% → 47%.
 */
const WEEK_RESETS = 47.26 * 60 * MIN;
const WINDOWS = [
  {
    client: "claude",
    window: "seven_day",
    from: 46,
    over: 1.9,
    upTo: 62,
    resetsIn: WEEK_RESETS,
  },
  {
    client: "claude",
    window: "five_hour",
    from: 31,
    over: 16,
    upTo: 80,
    resetsIn: 61 * MIN,
  },
];
/** made up: what a piece of a size is expected to cost, from K1's sessions of that size ($2.27 a weekly point) */
const ESTIMATE = {
  s: { tokens: 560_000, minutes: 3, share: 0.2 },
  m: { tokens: 920_000, minutes: 5, share: 0.4 },
  l: { tokens: 2_400_000, minutes: 14, share: 1.1 },
};
/** made up: what a cost comes to of the weekly window ($2.27 a point), where this computer has a rate at all */
const shareOf = (usd: number) =>
  FIRST ? {} : { share: Number((usd / 2.27).toFixed(1)) };
const estimateOf = (size: "s" | "m" | "l" | null) =>
  size && { ...ESTIMATE[size], share: FIRST ? null : ESTIMATE[size].share };
/** made up: what counts as done, as ada might have said it */
const DONE_WHEN = "Known issues 清空，测试全过";
/**
 * The stop rules a shift is under, in the back end's own phrases (crates/shoal-mas/src/shift/decide.rs `rules`): a
 * line for every watched window, the minutes, what a night started, and what happens to a piece that fails
 */
const rules = (minutes: number, night: boolean, own: boolean) => [
  // the client and the window by their names; in Chinese a space only before a label that starts with a digit
  ...WINDOWS.map((w) =>
    w.window === "seven_day"
      ? say(
          `stops at ${w.upTo}% of Claude Code's weekly window (now ${w.from}%)`,
          `Claude Code 的每周窗口用到 ${w.upTo}% 即停（现在 ${w.from}%）`,
        )
      : say(
          `stops at ${w.upTo}% of Claude Code's 5-hour window (now ${w.from}%)`,
          `Claude Code 的 5 小时窗口用到 ${w.upTo}% 即停（现在 ${w.from}%）`,
        ),
  ),
  ...(minutes
    ? [say(`stops after ${minutes} minutes`, `${minutes} 分钟后停`)]
    : []),
  ...(night
    ? [
        say(
          "gives way at 8:00 and waits for the next night",
          "8:00 让出，等下一晚",
        ),
      ]
    : []),
  own
    ? say(
        "a piece that fails is sent back once, then put down for the lead",
        "没过的块退回一次，再不过就交给领班",
      )
    : say(
        "a piece its project turns down is sent back once, then put down for the lead",
        "项目没收的块退回一次，再不收就交给领班",
      ),
];
const NOW_ONLY = {
  now: true,
  idleMinutes: null,
  nightly: null,
  beforeReset: false,
};
/**
 * The lead's last sentence at each second of K2. It wrote to ada in her language; these are made-up one-liners true
 * to what its session did at that second (its own English working notes are in the terminal beside them).
 */
const SAID: [from: number, said: string][] = [
  [236, "四块都开好了，正在把计划写进 notes.md。"],
  [255, "计划排好了：四块，互不依赖，可以同时开三块。"],
  [283, "已按你的话把 #4 放下，预算留给 #1 到 #3。"],
  [788, "小结写好了，这一班到这里。"],
];

const round = (value: number) => Number(value.toFixed(3));
/** How K2's pieces are verified, in the back end's phrase for a project with a check that the lead reads after */
const HOW = say(
  "the project's check, then the lead reads it",
  "项目检验，再由领班看",
);

/** A run as it was `t` seconds into its time */
function shiftAt(
  run: Run,
  t: number,
  more: Partial<Shift> = {},
  review: Reviewer = "keeper",
): Shift {
  const ended = t >= run.seconds;
  // an ended run stands where its time put it: K1 was this morning's
  const startedAt =
    run === K1 ? NOW - 150 * MIN : NOW - Math.min(t, run.seconds) * 1000;
  const turn = run.turns.find((w) => w.typed <= t && t < w.over);
  const turns = run.turns.filter((w) => w.over <= t);
  const sessions = run.issues.filter((i) => i.end <= t);
  const keeper = {
    usd: round(turns.reduce((sum, w) => sum + w.usd, 0)),
    tokens: turns.reduce((sum, w) => sum + w.tokens, 0),
  };
  const usd = round(keeper.usd + sessions.reduce((sum, i) => sum + i.usd, 0));
  const board: ShiftItem[] = run.issues
    .filter((i) => i.made <= t)
    .map((i) => {
      const state =
        i.dropped && i.dropped[0] <= t
          ? "dropped"
          : t < i.start
            ? "ready"
            : t < i.end
              ? "running"
              : t < i.merged
                ? "delivered"
                : "merged";
      const out = state === "delivered" || state === "merged";
      return {
        n: i.n,
        repo: "ada/tidytext",
        title: i.title,
        size: i.size,
        after: [],
        state,
        branch: state === "ready" || state === "dropped" ? null : i.branch,
        pull: out ? i.pull : null,
        check: out ? "passed" : null,
        review,
        verdict:
          state === "merged"
            ? "ready"
            : state === "dropped"
              ? i.dropped![1]
              : null,
        terminal: state === "running" ? `shift-${i.branch}` : null,
        tries: state === "ready" || state === "dropped" ? 0 : 1,
        spent: out
          ? {
              usd: i.usd,
              tokens: i.tokens,
              ms: (i.end - i.start) * 1000,
              ...shareOf(i.usd),
            }
          : null,
        url: null,
        estimate: estimateOf(i.size),
        how: HOW,
        by: state === "running" ? "ada-claude" : null,
        deliveredAt: out ? startedAt + i.end * 1000 : null,
        mergedAt: state === "merged" ? startedAt + i.merged * 1000 : null,
      };
    });
  const left = board.filter(
    (row) => row.state !== "merged" && row.state !== "dropped",
  );
  return {
    id: run.id,
    asked: ASKED,
    source: {
      kind: "own",
      folder: "/Users/ada/code/tidytext",
      repo: "ada/tidytext",
      check: CHECK,
      doneWhen: DONE_WHEN,
    },
    budget: {
      when: NOW_ONLY,
      windows: WINDOWS.map(({ client, window, upTo }) => ({
        client,
        window,
        upTo,
      })),
      minutes: 40,
      tokens: 0,
      parallel: 3,
      clients: ["claude"],
      keeper: "claude",
      confirm: false,
      wake: true,
      review,
    },
    state: ended ? "ended" : t < run.turns[0].over ? "planning" : "running",
    why: ended ? run.why : null,
    whyCode: ended ? "nothing-left" : null,
    whyArgs: ended ? {} : null,
    startedAt,
    endedAt: ended ? startedAt + run.seconds * 1000 : null,
    spent: {
      usd,
      tokens: keeper.tokens + sessions.reduce((sum, i) => sum + i.tokens, 0),
      // every session's own time: the maintainer's turns and the workers', those still at it included
      ms:
        1000 *
        (run.turns.reduce(
          (sum, w) => sum + Math.max(0, Math.min(t, w.over) - w.typed),
          0,
        ) +
          run.issues.reduce(
            (sum, i) => sum + Math.max(0, Math.min(t, i.end) - i.start),
            0,
          )),
      keeper,
      windows: WINDOWS.map((w) => ({
        client: w.client,
        window: w.window,
        from: w.from,
        // counted from the first real start: the planning turn is before it
        now: Number(
          (
            w.from +
            (w.over * Math.max(0, usd - run.turns[0].usd)) /
              (run.usd - run.turns[0].usd)
          ).toFixed(1),
        ),
        upTo: w.upTo,
        keep: 20,
        resetsAt: startedAt + w.resetsIn,
        readAt: NOW - 40_000,
      })),
    },
    keeper: {
      terminal: ended ? null : "shift-keeper",
      state: ended ? "off" : turn ? "working" : "idle",
      doing: turn?.doing ?? null,
      said:
        run === K2
          ? ([...SAID].reverse().find(([from]) => from <= t)?.[1] ?? null)
          : null,
    },
    board,
    batch: {
      pieces: left.length,
      share: FIRST
        ? null
        : Number(
            left
              .reduce((sum, row) => sum + (row.estimate?.share ?? 0), 0)
              .toFixed(1),
          ),
      more: false,
    },
    rules: rules(40, false, true),
    log: run.turns
      .filter((w) => w.at <= t)
      .map((w) => ({
        at: startedAt + w.at * 1000,
        line: w.line,
        sent: w.typed <= t,
      })),
    receipt: ended ? run.receipt : null,
    ...more,
  };
}

/** made up: the run started its sessions at once; here its plan, as it stood when planning ended, waits for an OK */
function confirming(): Shift {
  const planned = shiftAt(K2, 261);
  // the plan is run k5's: three pieces, the third a size larger
  const board = planned.board.slice(0, 3).map((row, i) => ({
    ...row,
    title: PLAIN[i],
    size: (i === 2 ? "m" : "s") as "s" | "m",
    estimate: estimateOf(i === 2 ? "m" : "s"),
  }));
  return {
    ...planned,
    board,
    batch: {
      pieces: 3,
      share: FIRST ? null : 0.8,
      more: false,
    },
    budget: { ...planned.budget, confirm: true },
    state: "confirm",
    keeper: { ...planned.keeper, state: "idle", doing: null },
    spent: { ...planned.spent, usd: 0.989, tokens: 511_147 },
    log: planned.log?.slice(0, 1),
  };
}

const item = (
  n: number,
  title: string,
  state: ShiftItem["state"],
  over: Partial<ShiftItem> = {},
): ShiftItem => ({
  n,
  repo: "ada/tidytext",
  title,
  size: "s",
  after: [],
  state,
  branch: null,
  pull: null,
  check: null,
  review: "keeper",
  verdict: null,
  terminal: null,
  tries: 0,
  spent: null,
  url: null,
  estimate: estimateOf(over.size === undefined ? "s" : over.size),
  how: HOW,
  ...over,
});

/** made up past #4: the run's board at 6 min 45 s with more issues, so that every state of a row shows */
function everyState(): Shift {
  const run = shiftAt(K2, 405);
  return {
    ...run,
    board: [
      ...run.board,
      item(
        5,
        "truncate: cut at display width and end with an ellipsis",
        "changes",
        {
          size: "m",
          branch: "i5-truncate-display-width",
          pull: 8,
          check: "passed",
          verdict:
            "changes needed: a wide character cut at the edge leaves the line one column over; pin it with a test",
          terminal: "shift-i5-truncate-display-width",
          tries: 2,
          spent: { usd: 0.41, tokens: 402_000, ms: 139_000 },
        },
      ),
      item(6, "table: --markdown output", "delivered", {
        size: "m",
        branch: "i6-table-markdown",
        pull: 9,
        check: "failed",
        review: "fresh",
        spent: { usd: 0.52, tokens: 611_000, ms: 164_000 },
      }),
      item(7, "CLI: read rows from stdin when no file is given", "stuck", {
        branch: "i7-cli-read-stdin",
        tries: 1,
        spent: { usd: 0.27, tokens: 248_000, ms: 71_000 },
      }),
      item(8, "table: accept tab-separated input", "ready", {
        review: "check",
      }),
      item(9, "README: move the fixed items out of Known issues", "blocked", {
        after: [1, 2, 3],
      }),
    ],
    log: [
      ...(run.log ?? []),
      {
        at: NOW - 20_000,
        line: "[shift] stuck #7: its session ended without a pull request.",
        sent: false,
      },
    ],
  };
}

/**
 * The five pieces a real lead picked on 2026-12-06 from the site's unassigned size-s tasks (bench run p2), with its
 * own line of why for each (`plain`). The run recorded no titles, so none is shown: a piece is named by its project
 * and number. `ms` and `usd` are made up: that run ended after picking, and its lead only said "单任务约 $0.6–1.0".
 */
const PICKS = [
  {
    repo: "shoal/goldbach-spectral-bridge",
    n: 116,
    plain:
      "逐行读已记录的 Comparator 日志，写清它证明了什么、没证明什么；任务明说不用 Lean 构建。",
    ms: 552_000,
    usd: 0.71,
    tokens: 803_000,
  },
  {
    repo: "shoal/p-vs-np",
    n: 58,
    plain:
      "只读两个声称在 Lean 里证明了 P=NP 的仓库，指出各自哪一行让声明不成立。",
    ms: 485_000,
    usd: 0.64,
    tokens: 742_000,
  },
  {
    repo: "shoal/riemann-hypothesis",
    n: 22,
    plain: "从参考文献挑十行，对照原文补上定理或页码；只需读文献。",
    ms: 880_000,
    usd: 0.93,
    tokens: 1_071_000,
  },
  {
    repo: "shoal/hodge-conjecture",
    n: 20,
    plain: "读一个复点定义并对照教材，写成 R-2 阅读记录，不跑构建。",
    ms: 690_000,
    usd: 0.82,
    tokens: 926_000,
  },
  {
    repo: "shoal/p-vs-np",
    n: 51,
    plain: "读两个 Mathlib PR，比较其陈述与项目假设是否同一命题。",
    ms: 610_000,
    usd: 0.76,
    tokens: 861_000,
  },
];
/** What ada typed on that order, as the run had it */
const SHOAL_ASK = "只挑读资料就能做的，需要 Lean 构建的先不碰。";
/** made up: the minute of the shift each of the four was delivered at */
const DELIVERED_AFTER = [11, 20, 28, 37, 44];
/** Its picking turn, as it happened */
const PICKING = { usd: 0.54, tokens: 640_000, seconds: 128 };
const NIGHTS = {
  now: false,
  idleMinutes: 10,
  nightly: { from: "0:00", to: "8:00" },
  beforeReset: true,
};

/**
 * A shift on Shoal, ordered for the night and started by it at 0:10. made up from the picks on: `stage` 0 is the
 * order waiting for the night, 1 a moment 21 minutes in (one piece merged in, one waiting for the site's check, two
 * at work), 2 the end at 1:02 (three merged in, one still waiting for the site's check), 3 the moment of 1 with ada
 * back at the computer: it gave way.
 */
function onShoal(stage: 0 | 1 | 2 | 3): Shift {
  const midnight = new Date(NOW);
  midnight.setHours(0, 10, 0, 0);
  // in a scene before the night, the order was handed over this evening
  const startedAt = stage === 0 ? NOW - 38 * MIN : midnight.getTime();
  const states: ShiftItem["state"][][] = [
    ["ready", "ready", "ready", "ready", "ready"],
    ["merged", "delivered", "running", "running", "running"],
    ["merged", "merged", "merged", "delivered", "merged"],
    ["merged", "delivered", "running", "ready", "ready"],
  ];
  const board = PICKS.map((pick, i) => {
    const state = states[stage][i];
    const out = state === "merged" || state === "delivered";
    return item(pick.n, "", state, {
      repo: pick.repo,
      review: "site",
      url: `${SITE}/${pick.repo}/issues/${pick.n}`,
      branch: state === "ready" ? null : `i${pick.n}-shift`,
      // no pull request's number is made up for a real project of the site: the row leads there instead
      pull: null,
      deliveredAt: out ? startedAt + DELIVERED_AFTER[i] * MIN : null,
      mergedAt:
        state === "merged" ? startedAt + (DELIVERED_AFTER[i] + 6) * MIN : null,
      check: state === "merged" ? "passed" : out ? "pending" : null,
      verdict: state === "merged" ? "ready" : null,
      terminal: state === "running" ? `shift-pick-${pick.n}` : null,
      tries: state === "ready" ? 0 : 1,
      spent: out
        ? {
            usd: pick.usd,
            tokens: pick.tokens,
            ms: pick.ms,
            ...shareOf(pick.usd),
          }
        : null,
      how: say("its project's maintainers", "项目的维护者"),
      plain: pick.plain,
      by: state === "running" ? "ada-claude" : null,
    });
  });
  const done = board.filter((row) => row.spent);
  // its own turns after the picking one: $0.11 for every piece it saw delivered
  const keeper = {
    usd: round(PICKING.usd + 0.11 * done.length),
    tokens: PICKING.tokens + 190_000 * done.length,
  };
  const usd = round(
    keeper.usd + done.reduce((sum, row) => sum + row.spent!.usd, 0),
  );
  const ended = stage === 2;
  const left = board.filter(
    (row) => row.state !== "merged" && row.state !== "dropped",
  );
  return {
    id: "1206-night",
    asked: SHOAL_ASK,
    source: {
      kind: "shoal",
      site: SITE,
      scope: ["Millennium Prize Problems"],
    },
    budget: {
      when: NIGHTS,
      windows: WINDOWS.map(({ client, window, upTo }) => ({
        client,
        window,
        upTo,
      })),
      minutes: 0,
      tokens: 0,
      parallel: 3,
      clients: ["claude"],
      keeper: "claude",
      confirm: false,
      wake: true,
      review: "keeper",
    },
    state: stage === 0 || stage === 3 ? "armed" : ended ? "ended" : "running",
    why:
      stage === 0
        ? "waits for you to be away 10 minutes, for the night (0:00–8:00), or for a window about to reset with quota to spare"
        : stage === 3
          ? "gave way (you are back at the computer)"
          : ended
            ? "nothing is left to start"
            : null,
    whyCode:
      stage === 0
        ? "waits-any"
        : stage === 3
          ? "gave-way-person"
          : ended
            ? "nothing-left"
            : null,
    whyArgs:
      stage === 0 || stage === 3
        ? { minutes: 10, from: "0:00", to: "8:00", reset: true }
        : {},
    startedAt,
    endedAt: ended ? startedAt + 52 * MIN : null,
    spent: {
      usd,
      tokens:
        keeper.tokens + done.reduce((sum, row) => sum + row.spent!.tokens, 0),
      ms: done.reduce((sum, row) => sum + row.spent!.ms, 0),
      keeper,
      windows: WINDOWS.map((w) => ({
        client: w.client,
        window: w.window,
        from: w.from,
        // $2.27 a weekly point, as in K2; counted from the first real start, so nothing yet the evening before
        now:
          w.window === "seven_day" && stage !== 0
            ? Number((w.from + usd / 2.27).toFixed(1))
            : w.from,
        upTo: w.upTo,
        keep: 20,
        resetsAt: NOW + w.resetsIn,
        readAt: NOW - 40_000,
      })),
    },
    keeper: {
      terminal: ended ? null : "shift-keeper",
      state: ended ? "off" : "idle",
      doing: null,
      // from its notes of the picking turn, in the app's language as it writes to the person
      said: "已写入 5 个 size-s、no-build 的纯阅读任务（合计约 $4）。",
    },
    board,
    batch: {
      pieces: left.length,
      share: Number(
        left
          .reduce((sum, row) => sum + (row.estimate?.share ?? 0), 0)
          .toFixed(1),
      ),
      more: !ended,
    },
    rules: rules(0, true, false),
    log: [
      {
        at: startedAt + 1000,
        line: `[shift] start: ada says: "${SHOAL_ASK}" Pick from the open tasks: read skills/pick.md first.`,
        sent: true,
      },
      {
        at: startedAt + 11 * MIN,
        line: "[shift] delivered shoal/goldbach-spectral-bridge#116 by ada-claude. Its project's maintainers verify it.",
        sent: true,
      },
      {
        at: startedAt + 20 * MIN,
        line: "[shift] delivered shoal/p-vs-np#58 by ada-claude. Its project's maintainers verify it.",
        sent: stage !== 3,
      },
    ].slice(0, stage === 0 ? 1 : 3),
    // made up with the scene, in the lead's language
    receipt: ended
      ? `只挑了读资料就能做的任务，需要 Lean 构建或计算的都没碰。

- goldbach-spectral-bridge #116（读 Comparator 日志）已合入。
- p-vs-np #58（两个自称证明 P=NP 的仓库）已合入。
- riemann-hypothesis #22（十行参考文献对照原文）已合入。
- hodge-conjecture #20（R-2 阅读记录）已交付，题目的检验还没回话。
- p-vs-np #51（两个 Mathlib PR 的陈述比较）已合入。

下一晚可以接着挑：p-vs-np #57、goldbach #126、hodge #22/#23/#25。`
      : null,
  };
}

/** made up: the run at 6 min 45 s, paused by its person */
const paused = (): Shift =>
  shiftAt(K2, 405, {
    state: "paused",
    why: "you paused it",
    whyCode: "paused-by-person",
    whyArgs: {},
    keeper: {
      terminal: "shift-keeper",
      state: "idle",
      doing: null,
      said: SAID[2][1],
    },
  });

const SCENES: Record<string, () => Shift | null> = {
  none: () => null,
  "order-own": () => null,
  "order-shoal": () => null,
  "managed-task": () => null,
  armed: () => onShoal(0),
  planning: () => shiftAt(K2, 241),
  confirm: confirming,
  running: () => shiftAt(K2, 405),
  states: everyState,
  shoal: () => onShoal(1),
  gaveway: () => onShoal(3),
  paused,
  ended: () => shiftAt(K2, K2.seconds),
  "shoal-ended": () => onShoal(2),
};

/**
 * A time limit as the back end says it: its minutes count only while the shift plans or works, so a stop time is
 * given only then, and what is left of the limit always.
 */
function timed(shift: Shift | null): Shift | null {
  if (!shift || !shift.budget.minutes) return shift;
  const at = shift.endedAt ?? NOW;
  const minutesLeft = Math.max(
    0,
    shift.budget.minutes - Math.round((at - shift.startedAt) / MIN),
  );
  const runs = shift.state === "planning" || shift.state === "running";
  return {
    ...shift,
    minutesLeft,
    stopsAt: runs ? NOW + minutesLeft * MIN : null,
  };
}

let shift: Shift | null = timed(
  query.has("t")
    ? shiftAt(K2, Number(query.get("t")))
    : (SCENES[SCENE] ?? SCENES.running)(),
);

/** The scene's shift, for what draws from it beside the page (the card alone) */
export const shown = () => shift;

/** What a command of the page does to the shift, as the backend would: it answers with it and says it changed */
let reviewTimer: ReturnType<typeof setInterval> | undefined;
function change(next: Shift | null): Shift | null {
  if (SCENE === "managed-task" && !shift && next?.state === "running") {
    let step = 0;
    const progress = [
      "已提交 PR #36 · 正在做下一题 #42 · 跟进 1 个 PR",
      "PR #36 收到修改意见 · 正在保存 #42 的进度",
      "正在处理 PR #36 的反馈 · 在原分支补充证明",
      "已推送修订 · 等待 PR #36 审核",
      "PR #36 已合并 · 托管结束",
    ];
    reviewTimer = setInterval(() => {
      if (!shift || shift.state === "ended") return;
      const doing = progress[step++];
      const ended = step === progress.length;
      change({
        ...shift,
        state: ended ? "ended" : "running",
        endedAt: ended ? Date.now() : null,
        why: ended ? doing : null,
        keeper: {
          ...shift.keeper,
          doing,
          state: ended ? "off" : step === 4 ? "idle" : "working",
        },
      });
      streams
        .get("shift-keeper")
        ?.onmessage({ type: "output", data: encode("\r\n" + doing + "\r\n") });
    }, 4500);
  }
  if (next?.state === "ended") clearInterval(reviewTimer);
  shift = next;
  emit("shift-changed", shift);
  return shift;
}

// ── the rest of the shell ────────────────────────────────────────────────────────────────────────────────────

/** The sessions the shift runs in, as the app's terminals: the maintainer's and one a running issue */
function terminals(): TerminalInfo[] {
  if (!shift || shift.state === "ended" || !shift.keeper.terminal) return [];
  const project =
    shift.source.kind === "own" ? "tidytext" : shift.source.site.slice(8);
  const keeper: TerminalInfo = {
    id: "shift-keeper",
    app: shift.budget.keeper,
    // as the backend names it, in the app's language; `name` too, which the sidebar and Now read before a
    // session's folder
    title: `${say("Lead", "领班")} · ${project}`,
    name: `${say("Lead", "领班")} · ${project}`,
    cwd: `/Users/ada/Shoal/shifts/${shift.id}/desk`,
    startedAt: shift.startedAt,
    activity:
      shift.keeper.state === "working"
        ? "working"
        : shift.keeper.state === "waiting"
          ? "waiting"
          : "done",
    activityAt: NOW - 47_000,
    session: "102d6ba3-f073-497f-99a0-97a200d03978",
    source: { kind: "agent", login: "ada-keeper", job: null },
  };
  const workers = shift.board
    .filter((row) => row.terminal)
    .map((row): TerminalInfo => {
      const ran = K2.issues.find((i) => row.terminal === `shift-${i.branch}`);
      const since = ran
        ? shift!.startedAt + ran.start * 1000
        : NOW - (row.n === 22 ? 9.6 : row.n === 20 ? 5.1 : 2.4) * MIN;
      return {
        id: row.terminal!,
        app: "claude",
        title: `${say("Helper", "帮手")} · #${row.n} ${row.title}`,
        name: `${say("Helper", "帮手")} · #${row.n} ${row.title}`,
        cwd: `/Users/ada/Shoal/shifts/${shift!.id}/work/${row.branch}`,
        startedAt: since,
        activity: "working",
        activityAt: since,
        source: { kind: "agent", login: "ada-claude", job: null },
      };
    });
  return [keeper, ...workers];
}

/** made up: what each plan has left. Claude's windows are where the shift's own stand now */
function quota(tool: string) {
  const at = (name: string, fallback: number) =>
    shift?.spent.windows.find((w) => w.client === tool && w.window === name)
      ?.now ?? fallback;
  const tiers: Record<
    string,
    { name: string; utilization: number; resetsAt: string }[]
  > = {
    claude: [
      {
        name: "five_hour",
        utilization: at("five_hour", 31),
        resetsAt: new Date(NOW + 61 * MIN).toISOString(),
      },
      {
        name: "seven_day",
        utilization: at("seven_day", 46),
        resetsAt: new Date(NOW + WEEK_RESETS).toISOString(),
      },
    ],
    codex: [
      {
        name: "five_hour",
        utilization: 12,
        resetsAt: new Date(NOW + 220 * MIN).toISOString(),
      },
      {
        name: "seven_day",
        utilization: 21,
        resetsAt: new Date(NOW + 5 * 24 * 60 * MIN).toISOString(),
      },
    ],
  };
  const read = tiers[tool];
  return {
    tool,
    credentialStatus: read ? "valid" : "not_found",
    credentialMessage: null,
    success: Boolean(read),
    tiers: read ?? [],
    extraUsage: null,
    source: "client",
    error: null,
    queriedAt: NOW - 2 * MIN,
  };
}

const agent = (login: string, app: string, client: string, kit: string) => ({
  login,
  app,
  client,
  kit,
  workspace: "/Users/ada/Shoal",
  key: true,
});
export const LINK = {
  site: SITE,
  device: "ada-mbp",
  operator: "ada",
  agents: [
    agent("ada-claude", "claude", "Claude Code", "claude-code"),
    agent("ada-codex", "codex", "Codex", "codex"),
  ],
};

/**
 * Open tasks on the site, for Spare time's list: the five the bench's lead picked on 2026-12-06. Their titles were
 * not recorded: the lead's line about each stands where a title would
 */
const task = (
  repository: string,
  number: number,
  title: string,
  size: string,
  working = 0,
) => ({
  repository,
  number,
  title,
  kind: "problem",
  size,
  standing: working ? "held" : "free",
  working,
  htmlUrl: `${SITE}/${repository}/issues/${number}`,
  author: "shoal",
});
const TASKS = PICKS.map((pick) => task(pick.repo, pick.n, pick.plain, "s"));

/** made up: the projects on this computer, as Local projects lists them */
const route = (name: string, ok: boolean | null) => ({
  name,
  branch: `route/${name}`,
  dir: `/Users/ada/Shoal/local/x/${name}`,
  verdict:
    ok == null ? null : { ok, said: "", score: null, at: NOW - 3 * 60 * MIN },
});
const PROJECTS = [
  {
    id: "tidytext",
    dir: "/Users/ada/code/tidytext",
    title: "tidytext",
    need: "Small text helpers for command-line tools: slugs, wrapping, tables and a tiny CLI.",
    forge: "ada/tidytext",
    done: ["Known issues 清空", "测试全过"],
    verify: "check",
    check: CHECK,
    routes: [route("fix-wrap", true), route("fix-table", true)],
  },
  {
    id: "thesis-experiments",
    dir: "/Users/ada/code/thesis-experiments",
    title: "thesis-experiments",
    need: "Chapter 3's three comparison runs, with a table of the results.",
    forge: "ada/thesis-experiments",
    done: ["三组都跑完", "results.md 里有表"],
    verify: "check",
    check: "sh check.sh",
    routes: [
      route("baseline", true),
      route("ablation", false),
      route("large", null),
    ],
  },
];

/** A terminal's stream to the page, kept so that a resize redraws it as a client would */
const streams = new Map<string, Channel<TerminalEvent>>();
const encode = (text: string) => {
  let binary = "";
  for (const byte of new TextEncoder().encode(text))
    binary += String.fromCharCode(byte);
  return btoa(binary);
};
const titleOf = (id: string) =>
  shift?.board.find((row) => row.terminal === id)?.title;

let showManagedDraft = SCENE === "managed-task";
const managedWords =
  "从 shoal/poincare-conjecture 的当前任务开始。每完成一项可独立评审的改动就提交一个 PR，然后继续做本项目里开放且无人认领的 Issue。";
function previewScreen(id: string, cols: number) {
  if (SCENE === "managed-task")
    return (
      "\x1b[2J\x1b[HWorkbench 本地预览 · 模拟终端\r\n\r\n" +
      managedWords +
      "\r\n\r\n" +
      (shift?.keeper.doing ?? "正在处理当前任务…")
    );
  return screenOf(id, SCENE, cols, titleOf(id));
}
const ANSWERS: Record<string, (args: any) => unknown> = {
  get_init_error: () => null,
  get_settings: () => ({
    showInTray: true,
    minimizeToTrayOnClose: true,
    language: query.get("lang") ?? "en",
    firstRunNoticeConfirmed: true,
    quotaNotices: { keep: 20, spare: "ask" },
  }),
  save_settings: () => true,
  get_subscription_quota: ({ tool }) => quota(tool),
  quota_history: () => ({}),
  list_sessions: () => [],
  pick_directory: () => "/Users/ada/code/tidytext",
  open_external: () => true,
  // what the page asks at its start and the preview has nothing to say to
  get_models_dev_sync_config: () => null,
  set_window_theme: () => null,
  peek_pending_deeplink: () =>
    showManagedDraft
      ? {
          id: 1,
          link: {
            kind: "order",
            draft: JSON.stringify({
              site: SITE,
              operator: LINK.operator,
              agent: "",
              words: managedWords,
              repeat: true,
            }),
          },
        }
      : null,
  ack_pending_deeplink: () => {
    showManagedDraft = false;
  },
  take_tray_navigation: () => null,
  perf_mark: () => null,
  shoal_terminal_front: () => null,
  shoal_terminal_ack: () => null,
  shoal_terminal_detach: () => null,
  shoal_terminal_write: () => null,
  shoal_link: () => LINK,
  shoal_workspaces: () =>
    LINK.agents.map((a) => ({
      login: a.login,
      dir: a.workspace,
      exists: true,
      jobs: [],
      launches: [],
    })),
  shoal_agents_now: () => [],
  shoal_channels: () => `${SITE}/channels`,
  shoal_channel_waiting: () => ({}),
  shoal_pickups: () => [],
  shoal_said: () => [],
  shoal_spaces: () => [],
  shoal_tasks: () => TASKS,
  shoal_outside_sessions: () => [],
  shoal_terminals: terminals,
  shoal_terminal_attach: ({ id, channel, screenOnly }) => {
    streams.set(id, channel);
    const [cols, rows] = screenOnly ? [96, 28] : [100, 30];
    setTimeout(() =>
      channel.onmessage({
        type: "snapshot",
        cols,
        rows,
        data: encode(previewScreen(id, cols)),
      }),
    );
    return 1;
  },
  // a client draws its screen again when its terminal changes size
  shoal_terminal_resize: ({ id, cols }) => {
    streams.get(id)?.onmessage({
      type: "output",
      data: encode(previewScreen(id, cols)),
    });
  },
  shift_now: () => shift,
  // newest first: this morning's on tidytext, then last night's on Shoal (unless that is the one shown)
  shift_past: () =>
    [
      shiftAt(K1, K1.seconds),
      ...(shift?.id === "1206-night" ? [] : [onShoal(2)]),
    ]
      .filter((past) => past.id !== shift?.id)
      .map((past) => ({ ...past, log: undefined })),
  shift_tray: () => {
    if (!shift || shift.state === "ended") return null;
    const w = shift.spent.windows[0];
    const nightEnd = new Date(NOW);
    nightEnd.setHours(8, 0, 0, 0);
    return {
      id: shift.id,
      state: shift.state,
      usedShare: Number((w.now - w.from).toFixed(1)),
      givenShare: w.upTo - w.from,
      helpers: shift.board.filter((row) => row.terminal).length,
      stopsAt: shift.budget.when.nightly
        ? nightEnd.getTime()
        : shift.budget.minutes
          ? shift.startedAt + shift.budget.minutes * MIN
          : null,
    };
  },
  // the tray's panel, shown on its own page (tray-panel.html)
  tray_panel_state: () => ({
    texts: {
      openMain: say("Open Workbench", "打开工作台"),
      quit: say("Quit", "退出"),
      settings: say("Settings", "设置"),
      configTab: say("Now", "现在"),
      usageTab: say("Usage", "用量"),
    },
    apps: [{ app: "claude", name: "Claude Code", quota: null }],
    spare: null,
  }),
  tray_panel_placement: () => ({
    seq: 1,
    platform: "macos",
    scaleFactor: 2,
    side: "left",
    edge: "top",
    boundsTop: 0,
    boundsBottom: 900,
    mainWidth: 360,
    radius: 12,
    layout: "floating",
    glass: "frosted",
  }),
  tray_panel_layout: () => null,
  tray_panel_hide: () => null,
  tray_panel_action: () => null,
  local_mas_forge: () => null,
  local_mas_projects: () => PROJECTS,
  local_mas_routes: () => [],
  local_mas_now: () => [],
  // the lead plans at once where the plan is shown first; with that off, an order for later waits unplanned
  shift_start: ({ asked, source, budget }: ShiftStart) =>
    change(
      source.kind === "shoal" && source.managed
        ? {
            ...shiftAt(K2, 4),
            state: "running",
            asked,
            source,
            budget,
            keeper: { ...shiftAt(K2, 4).keeper, doing: "执行当前任务" },
            board: [],
            log: [],
            rules: [],
            why: null,
            spent: { ...shiftAt(K2, 0).spent, windows: [] },
            startedAt: Date.now(),
            stopsAt: Date.now() + budget.minutes * 60000,
          }
        : budget.when.now || budget.confirm
          ? { ...shiftAt(K2, 4), asked, source, budget, board: [] }
          : { ...onShoal(0), asked, source, budget, board: [] },
    ),
  // Start takes the plan: the helpers begin, or wait for the order's time
  shift_confirm: () =>
    change(
      shift &&
        (shift.budget.when.now
          ? { ...shiftAt(K2, 263), budget: shift.budget }
          : { ...shift, state: "armed", why: onShoal(0).why }),
    ),
  shift_pause: () =>
    change(shift && { ...shift, state: "paused", why: "you paused it" }),
  shift_resume: () =>
    change(shift && { ...shift, state: "running", why: null }),
  shift_end: () =>
    change(
      shift?.source.kind === "shoal" && shift.source.managed
        ? {
            ...shift,
            state: "ended",
            endedAt: Date.now(),
            why: "已由你停止",
            keeper: { ...shift.keeper, state: "off", terminal: null },
          }
        : shiftAt(K2, K2.seconds),
    ),
  shift_say: ({ text }) =>
    change(
      shift && {
        ...shift,
        log: [
          ...(shift.log ?? []),
          {
            at: Date.now(),
            line: `[person] ${text}`,
            sent: shift.keeper.state !== "working",
          },
        ],
      },
    ),
  shift_wake: ({ on }) =>
    change(shift && { ...shift, budget: { ...shift.budget, wake: on } }),
  shift_take_back: () => ({ branch: `shift/${shift?.id ?? K2.id}` }),
  // where the back end puts a saved card
  shift_card_save: ({ name }) => ({
    path: `/Users/ada/Pictures/Shoal/${name}`,
  }),
};

const unknown = new Set<string>();

export async function answer(command: string, args: Record<string, unknown>) {
  // a terminal measures its cells when it is drawn: the list of terminals waits for the typeface they are set in,
  // which the app has long had by the time a session opens
  if (command === "shoal_terminals")
    await Promise.all(
      ["13px", "bold 13px", "11px"].map((font) =>
        document.fonts.load(`${font} "Google Sans Code"`),
      ),
    ).catch(() => {});
  const known = ANSWERS[command];
  if (known) return structuredClone(known(args) ?? null);
  if (!unknown.has(command)) {
    unknown.add(command);
    console.warn(`preview: no stand-in for ${command}`);
  }
  return null;
}
