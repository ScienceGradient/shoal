// What the preview's terminals hold: Claude Code's screen as it stood in the lead's session of the bench run
// shown (runs/k2 of 2026-12-06), redrawn for whatever size the page fits the terminal to, as a client redraws when
// its window changes. The lines, the tool calls and the lead's words are the session's own, in their order;
// the tools' folded output ("Read 24 lines", "… +9 lines") is written to look like the client's. The worker's
// screen is the wrap session of the first run (runs/k1), which did the same issue. Only the project's name is the
// app's (the bench called its copies ada/tidy-k1, ada/tidy-k2).

const E = "\x1b[";
const dim = (s: string) => `${E}2m${s}${E}22m`;
const bold = (s: string) => `${E}1m${s}${E}22m`;
const green = (s: string) => `${E}32m${s}${E}39m`;
const cyan = (s: string) => `${E}36m${s}${E}39m`;
const yellow = (s: string) => `${E}33m${s}${E}39m`;

type Block =
  | { say: string }
  | { you: string }
  | { tool: string; out: string[] }
  | { busy: string }
  | { table: string[][] };

/** A character's columns: two for East Asian wide ones */
const wide = (ch: string) =>
  /[ᄀ-ᅟ⺀-꓏가-힣豈-﫿︰-﹏＀-｠￠-￦]/.test(ch) ? 2 : 1;
const width = (s: string) => [...s].reduce((n, ch) => n + wide(ch), 0);

/** Breaks text at spaces (inside a word where it must) into lines of at most `cols` columns */
function wrap(text: string, cols: number): string[] {
  const lines: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(" ")) {
      let rest = word;
      while (width(line) + (line ? 1 : 0) + width(rest) > cols) {
        if (line && width(rest) <= cols) {
          lines.push(line);
          line = "";
          continue;
        }
        // a word longer than a line (a command, a run of CJK): cut where the line ends
        let head = line ? `${line} ` : "";
        const chars = [...rest];
        while (chars.length && width(head) + wide(chars[0]) <= cols)
          head += chars.shift();
        lines.push(head);
        line = "";
        rest = chars.join("");
      }
      line = line ? `${line} ${rest}` : rest;
    }
    lines.push(line);
  }
  return lines;
}

function draw(block: Block, cols: number): string[] {
  if ("you" in block)
    return wrap(block.you, cols - 2).map((l, i) =>
      i ? `  ${bold(l)}` : `${dim("❯")} ${bold(l)}`,
    );
  if ("say" in block)
    return wrap(block.say, cols - 2).map((l, i) => (i ? `  ${l}` : `⏺ ${l}`));
  if ("busy" in block)
    return wrap(block.busy, cols - 2).map((l, i) =>
      yellow(i ? `  ${l}` : `✻ ${l}`),
    );
  if ("table" in block) {
    const widths = block.table[0].map((_, c) =>
      Math.max(...block.table.map((row) => width(row[c]))),
    );
    // the room for the cells: the line less its indent, the bars, and a space each side of a cell. The widest
    // column gives way until the table fits, and its cells fold, as the client folds a table it has no room for
    const room = cols - 2 - (widths.length + 1) - 2 * widths.length;
    while (widths.reduce((a, b) => a + b, 0) > room && Math.max(...widths) > 6)
      widths[widths.indexOf(Math.max(...widths))] -= 1;
    const rule = (l: string, m: string, r: string) =>
      `  ${dim(l + widths.map((w) => "─".repeat(w + 2)).join(m) + r)}`;
    const row = (cells: string[], head: boolean) => {
      const folded = cells.map((cell, c) => wrap(cell, widths[c]));
      const tall = Math.max(...folded.map((lines) => lines.length));
      return Array.from(
        { length: tall },
        (_, l) =>
          `  ${dim("│")}${folded
            .map((lines, c) => {
              const text = lines[l] ?? "";
              const padded = ` ${text}${" ".repeat(Math.max(0, widths[c] - width(text)))} `;
              return head ? bold(padded) : padded;
            })
            .join(dim("│"))}${dim("│")}`,
      );
    };
    return [
      rule("┌", "┬", "┐"),
      ...row(block.table[0], true),
      ...block.table
        .slice(1)
        .flatMap((cells) => [rule("├", "┼", "┤"), ...row(cells, false)]),
      rule("└", "┴", "┘"),
    ];
  }
  const call = wrap(block.tool, cols - 4).map((l, i) =>
    i
      ? `    ${l}`
      : `${green("⏺")} ${l.replace(/^(\w+)/, (name) => bold(name))}`,
  );
  const out = block.out.flatMap((line, i) =>
    wrap(line, cols - 6).map((l, j) =>
      dim(i === 0 && j === 0 ? `  ⎿  ${l}` : `     ${l}`),
    ),
  );
  return [...call, ...out];
}

/**
 * The session so far over the client's input box, written from its first line on, so that the terminal holds the
 * lines above its screen as a real one does, and shows more of them when it grows. The client's own cursor is a
 * block it draws in its input box; the terminal's is hidden.
 */
function screen(blocks: Block[], cols: number, folder: string): string {
  const head = [
    ` ${cyan("▐▛███▜▌")}   ${bold("Claude Code")} ${dim("v2.1.337")}`,
    `${cyan("▝▜█████▛▘")}  ${dim("Opus 5.5 · Claude Max")}`,
    `  ${cyan("▘▘ ▝▝")}    ${dim(folder)}`,
    "",
  ];
  const body = blocks.flatMap((block) => [...draw(block, cols), ""]);
  const foot = [
    dim("─".repeat(cols)),
    `${dim("❯")} ${E}7m ${E}27m`,
    dim("─".repeat(cols)),
    dim("  ⏵⏵ accept edits on (shift+tab to cycle)".slice(0, cols)),
  ];
  return `${E}2J${E}3J${E}H${E}?25l${[...head, ...body, ...foot].join("\r\n")}`;
}

const START =
  '[shift] start: ada says: "把 README 里列的已知问题修掉，Wanted 里的也尽量做，测试补上。" The budget is $6 of quota (an API-price estimate; your own turns count) and 40 minutes, with up to 3 sessions at once. Plan it: read skills/plan.md first.';

const PLANNING: Block[] = [
  { you: START },
  { tool: "Read(skills/plan.md)", out: ["Read 24 lines"] },
  { tool: "Read(shift.json)", out: ["Read 19 lines"] },
  {
    tool: "Bash(cat repo/README.md)",
    out: [
      "# tidytext",
      "",
      "Small text helpers for command-line tools: slugs, wrapping, tables and a tiny CLI. Standard library only, Python 3.9+.",
      "… +27 lines (ctrl+o to expand)",
    ],
  },
  { tool: "Read(repo/tidytext/slug.py)", out: ["Read 9 lines"] },
  { tool: "Read(repo/tidytext/wrap.py)", out: ["Read 17 lines"] },
  { tool: "Read(repo/tidytext/table.py)", out: ["Read 14 lines"] },
  { tool: "Read(repo/tidytext/__main__.py)", out: ["Read 31 lines"] },
  {
    say: "Baseline confirmed: all six bugs reproduce exactly as described. Four issues, one per file, no file overlaps — they can run in parallel.",
  },
  { tool: "Write(plan/1.md)", out: ["Wrote 12 lines to plan/1.md"] },
  { tool: "Write(plan/2.md)", out: ["Wrote 14 lines to plan/2.md"] },
  { tool: "Write(plan/3.md)", out: ["Wrote 13 lines to plan/3.md"] },
  { tool: "Write(plan/4.md)", out: ["Wrote 9 lines to plan/4.md"] },
  { say: "Now opening the four issues." },
  {
    tool: 'Bash(forge post repos/ada/tidytext/issues title="slugify: fold accents and return n-a for an empty result" body=@plan/1.md labels=shift,size-s)',
    out: [
      "{",
      ' "path": "issues/1-slugify-fold-accents-and-return-n-a-for",',
      "… +9 lines (ctrl+o to expand)",
    ],
  },
  {
    tool: 'Bash(forge post repos/ada/tidytext/issues title="wrap: count CJK as two columns and never split URLs" body=@plan/2.md labels=shift,size-s)',
    out: [
      "{",
      ' "path": "issues/2-wrap-count-cjk-as-two-columns-and-never",',
      "… +9 lines (ctrl+o to expand)",
    ],
  },
  { busy: "Opening issues… (4m 01s · ↓ 21.4k tokens · esc to interrupt)" },
];

const PLANNED: Block[] = [
  ...PLANNING.slice(-5, -1),
  { say: "All four issues are open. Writing the plan to notes.md." },
  { tool: "Write(notes.md)", out: ["Wrote 31 lines to notes.md"] },
  {
    say: "Plan is set. Four issues open on ada/tidytext, all labeled shift,size-s, all independent — no After lines, so the scheduler can start three at once and the fourth as soon as a slot frees.",
  },
  {
    table: [
      ["#", "Issue", "README item", "Files"],
      [
        "1",
        "slugify: fold accents, n-a for empty",
        "Known 1+2",
        "slug.py, test_slug.py",
      ],
      [
        "2",
        "wrap: CJK double width, URLs unbroken",
        "Known 3+4",
        "wrap.py, test_wrap.py",
      ],
      [
        "3",
        "table: short rows, right-align numbers",
        "Known 5+6",
        "table.py, test_table.py",
      ],
      [
        "4",
        "CLI: --version, table --json",
        "Wanted 1+2",
        "__main__.py, test_cli.py",
      ],
    ],
  },
  {
    say: "I grouped by file rather than one issue per bug: each pair lives in one function, would have needed a serial After line anyway, and would have cost two sessions for a few lines. Every issue carries its own tests, which covers the third Wanted item (tests for wrap and table) as the fixes land.",
  },
  {
    say: 'Budget estimate is ~$4.4 at the midpoint of $3.6–5.2, about 73% of the $6 — leaving room for one author re-send. I left out a separate broad test-suite issue to stay inside that, and noted that plus the unspecced table([]) case under "Left out" in notes.md.',
  },
  { say: "I'll review each delivery as it arrives." },
];

const REVIEWING: Block[] = [
  {
    you: "[person] 先别做命令行那一项（--json 和 --version），预算留给前面几个。",
  },
  {
    tool: "Bash(cat shift.json)",
    out: [
      "{",
      ' "asked": "把 README 里列的已知问题修掉，Wanted 里的也尽量做，测试补上。",',
      "… +21 lines (ctrl+o to expand)",
    ],
  },
  {
    say: "#4 is still unclaimed, and #1–#3 are already running. I'll take #4 off the schedule without discarding it.",
  },
  {
    tool: 'Bash(forge post repos/ada/tidytext/issues/4/comments body="ada 说这一项本轮先不做，预算留给 #1–#3 的修复。这里先移出本轮排期，工作内容原样保留，之后的 shift 再排。")',
    out: ["{", ' "id": 82,', "… +9 lines (ctrl+o to expand)"],
  },
  {
    tool: "Bash(forge patch repos/ada/tidytext/issues/4 labels=size-s)",
    out: [
      "{",
      ' "path": "issues/4-cli-add-version-and-table-json",',
      "… +14 lines (ctrl+o to expand)",
    ],
  },
  { tool: "Update(notes.md)", out: ["Updated notes.md with 5 additions"] },
  {
    say: "好，命令行那项撤下来了。\n\n- #4（--version / table --json）已经移出本轮排期：去掉了 shift 标签，调度器不会再启动它；issue 本身保持打开，内容原样保留，还加了条说明，下次需要时可原样再做。\n- #1–#3（slug、wrap、table）正在跑，分别对应 README 已知问题 1–2、3–4、5–6，每个都带测试。\n- 省下的预算不动，留给这三个的审阅和万一需要退回重做的那一次；不会拿它加新任务。",
  },
  {
    you: '[shift] delivered #1 → pull request #5 by ada-claude (check: passed, "Ran 8 tests in 0.000s · OK"). Review it: read skills/review.md first.',
  },
  { say: "Reading the pull request and its diff." },
  {
    tool: "Bash(forge get repos/ada/tidytext/pulls/5)",
    out: [
      "{",
      ' "number": 5,',
      ' "title": "slugify: fold accents and return n-a for an empty result",',
      "… +23 lines (ctrl+o to expand)",
    ],
  },
  {
    tool: "Bash(git -C repo fetch -q origin && git -C repo log --oneline origin/main..origin/i1-slugify-fold-accents && git -C repo diff origin/main...origin/i1-slugify-fold-accents)",
    out: [
      "eafcccb slugify: fold accents, return n-a for empty result",
      "9c4c501 notes: start on #1",
      "… +88 lines (ctrl+o to expand)",
    ],
  },
  {
    say: 'The diff is clean: slug.py, test_slug.py, plus its own routes/ note. The fold table, NFKD, Mn drop and or "n-a" fallback match the issue exactly, and the six new tests cover every case I asked for. Merging.',
  },
  {
    tool: "Write(plan/review-5.md)",
    out: ["Wrote 2 lines to plan/review-5.md"],
  },
  {
    tool: "Bash(forge post repos/ada/tidytext/pulls/5/reviews event=COMMENT body=@plan/review-5.md)",
    out: ["{", ' "ok": true', "}"],
  },
  {
    tool: "Bash(forge put repos/ada/tidytext/pulls/5/merge)",
    out: [
      "{",
      ' "merged": true,',
      ' "sha": "380c459be1d1e990b46dcbaf4aab9f7e0426d22a",',
      ' "message": "Pull request successfully merged"',
      "}",
    ],
  },
  { busy: "Noting it in notes.md… (47s · ↓ 2.1k tokens · esc to interrupt)" },
];

const ENDED: Block[] = [
  {
    you: "[shift] end: nothing is left to start. $4.17 of $6 spent in 13 minutes; 1 issues still open. Write the receipt: read skills/receipt.md first.",
  },
  { tool: "Read(shift.json)", out: ["Read 38 lines"] },
  { tool: "Write(receipt.md)", out: ["Wrote 17 lines to receipt.md"] },
  {
    say: "回执写好了：receipt.md。\n\n- 完成：README 的 6 个已知问题全部修好——#1 slugify（PR #5）、#3 table（PR #6）、#2 wrap（PR #7），都已合并；测试从 2 个加到 23 个。\n- 没做：--version 和 table --json，按你的要求留到下次，#4 仍开着、已撤下排期。\n- 花费：$4.17 / $6，13 / 40 分钟，其中 3 个执行会话 $1.96，我的回合 $2.21。\n\n这轮就到这里。",
  },
];

const WORKER_2: Block[] = [
  {
    you: "You are ada-claude, working on issue #2 of ada/tidytext, a project on a local Shoal kernel. This folder is your clone of it, on your own branch i2-wrap-count-cjk, which already holds the issue: other sessions work on other issues at the same time, on other branches.",
  },
  { say: "I'll start by reading the README and the code the issue touches." },
  { tool: "Read(README.md)", out: ["Read 34 lines"] },
  { tool: "Read(tidytext/wrap.py)", out: ["Read 17 lines"] },
  {
    tool: 'Bash(python3 -m unittest discover -s tests -q; echo "exit=$?"; python3 --version)',
    out: [
      "----------------------------------------------------------------------",
      "Ran 2 tests in 0.000s",
      "",
      "OK",
      "exit=0",
      "Python 3.13.5",
    ],
  },
  {
    say: 'Baseline check passes (2 tests, slug only). Let me capture current ASCII behaviour so the new tests genuinely pin "same lines as today".',
  },
  {
    tool: "Bash(python3 - <<'PY' …)",
    out: [
      "'the quick brown fox jumps over the lazy dog' 10 -> ['the quick', 'brown fox', 'jumps over', 'the lazy', 'dog']",
      "'abcdefghij' 4 -> ['abcd', 'efgh', 'ij']",
      "'a bb ccc dddd' 5 -> ['a bb', 'ccc', 'dddd']",
      "… +3 lines (ctrl+o to expand)",
    ],
  },
  {
    tool: "Update(tidytext/wrap.py)",
    out: ["Updated tidytext/wrap.py with 31 additions and 9 removals"],
  },
  {
    busy: "Writing tests/test_wrap.py… (2m 23s · ↓ 9.6k tokens · esc to interrupt)",
  },
];

/** A worker's screen that says only what its issue is, for the sessions the run's record was not copied from */
const worker = (n: number, title: string, branch: string): Block[] => [
  {
    you: `You are ada-claude, working on issue #${n} of ada/tidytext, a project on a local Shoal kernel. This folder is your clone of it, on your own branch ${branch}, which already holds the issue. Issue #${n}: ${title}`,
  },
  { say: "I'll start by reading the README and the code the issue touches." },
  { tool: "Read(README.md)", out: ["Read 34 lines"] },
  {
    tool: 'Bash(python3 -m unittest discover -s tests -q; echo "exit=$?")',
    out: ["Ran 2 tests in 0.000s", "", "OK", "exit=0"],
  },
  { busy: "Reading… (41s · ↓ 2.3k tokens · esc to interrupt)" },
];

const DESK = "~/Shoal/shifts/1206-tidytext/desk";

/** The screen of the preview's terminal `id` in the scene, for a terminal this many columns wide */
/**
 * The lead of the shift on Shoal after its picking turn: its words are its notes of bench run p2 (2026-12-06), which
 * still name that run's budget ($5 / 60 minutes); the tool calls around them are written to look like the client's.
 * The two lines after them, for a piece delivered since, are made up with the scene.
 */
const PICKED: Block[] = [
  {
    you: '[shift] start: ada says: "只挑读资料就能做的，需要 Lean 构建的先不碰。" Pick from the open tasks: read skills/pick.md first.',
  },
  { tool: "Read(skills/pick.md)", out: ["Read 21 lines"] },
  { tool: "Read(shift.json)", out: ["Read 24 lines"] },
  { tool: "Write(notes.md)", out: ["Wrote 16 lines to notes.md"] },
  {
    say: "预算 $5 / 60 分钟 / 并行 3，单任务约 $0.6–1.0。已写入 5 个 size-s、no-build 的纯阅读任务（合计约 $4）：",
  },
  {
    table: [
      ["任务", "做什么"],
      [
        "goldbach-spectral-bridge#116",
        "逐行读 Comparator 日志，写 V10 阅读记录",
      ],
      [
        "p-vs-np#58",
        "读两个自称 Lean 证明 P=NP 的仓库，指出 axiom/sorry/False 陈述",
      ],
      ["riemann-hypothesis#22", "REFERENCES.md 挑十行对照原文补出处"],
      [
        "hodge-conjecture#20",
        "R-2：读 ComplexPoint 定义，写 docs/readings/R-2.md",
      ],
      ["p-vs-np#51", "读 Mathlib #44441/#44440/#46794，比较陈述"],
    ],
  },
  {
    say: "避开的：BSD#4（要跑 PARI/GP 计算）、BSD#7（要改 formal-conjectures 工具链）、各 L-1 状态大表（每行一 PR，单会话收不了尾）。",
  },
  {
    you: "[shift] delivered shoal/goldbach-spectral-bridge#116 by ada-claude. Its project's maintainers verify it.",
  },
  {
    say: "#116 已交给题目的维护者验收，我这边不用再看。其余四个还在做或在排。",
  },
];

export function screenOf(
  id: string,
  scene: string,
  cols: number,
  title = "",
): string {
  if (id === "shift-keeper") {
    const blocks =
      scene === "planning"
        ? PLANNING
        : scene === "confirm"
          ? // the plan shown is another run's (k5): this screen is K2's reading, before it cut its own pieces
            PLANNING.slice(0, 8)
          : scene === "ended"
            ? ENDED
            : scene === "shoal" || scene === "gaveway"
              ? PICKED
              : scene === "armed"
                ? // the evening before: picked, and nothing delivered yet
                  PICKED.slice(0, -2)
                : REVIEWING;
    return screen(blocks, cols, DESK);
  }
  const n = Number(/(\d+)/.exec(id)?.[1] ?? 0);
  const branch = id.replace(/^shift-/, "");
  return screen(
    n === 2 ? WORKER_2 : worker(n, title, branch),
    cols,
    `~/Shoal/shifts/1206-tidytext/work/${branch}`,
  );
}
