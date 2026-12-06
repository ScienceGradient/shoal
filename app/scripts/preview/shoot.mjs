// Shoots the preview with headless Chrome: `node scripts/preview/shoot.mjs <out folder> [name …]`, from `app/`.
// A name is `<scene>.A.<light|dark>.<en|zh>.<width>` (the PNG's name without its ending; the letter is the page's
// one composition, kept from when there were three; `<width>x<height>` for a window of another height;
// `<scene>-first` for the scene on a computer with no shift before it); `view=<page>` or `view=<page>@<scene>` in
// place of the scene shoots another page of the app (`view=idle@running.A.light.en.1280`). With no names, the set
// below.

import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

const CHROME =
  process.env.CHROME ??
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
/** The window's height at each width the owner looks at */
const HEIGHTS = { 1280: 800, 1100: 720 };
const SET = [
  ...[
    "order-own",
    "order-shoal",
    "confirm",
    "running",
    "ended",
    "shoal-ended",
  ].flatMap((scene) => [
    `${scene}.A.light.zh.1280`,
    `${scene}.A.light.en.1280`,
    `${scene}.A.light.zh.1100`,
  ]),
  ...["armed", "planning", "paused", "shoal"].flatMap((scene) => [
    `${scene}.A.light.zh.1280`,
    `${scene}.A.light.en.1280`,
  ]),
  "confirm-first.A.light.zh.1280",
  "gaveway.A.light.zh.1280",
  "states.A.light.en.1280",
  "confirm.A.dark.zh.1280",
  "running.A.dark.zh.1280",
  "ended.A.dark.zh.1280",
  "view=idle@none.A.light.zh.1280",
  "view=idle@running.A.light.zh.1280",
  // the summary whole, with its card under the figures where the window is narrow
  "shoal-ended.A.light.zh.1100x1500",
  "tray@shoal.A.light.zh.500x420",
  "tray@confirm.A.light.en.500x420",
  ...["slip", "site", "bar", "night"].flatMap((idea) =>
    ["wide", "tall"].flatMap((shape) => [
      `card.${idea}.${shape}.zh`,
      `card.${idea}.${shape}.en`,
    ]),
  ),
  // an own project's, the pieces' names kept off it
  ...["slip", "site", "bar", "night"].map((idea) => `card-own.${idea}.wide.zh`),
  "card-short.slip.wide.zh",
  "card-short.slip.tall.zh",
  "card-short.slip.wide.en",
];

const [out, ...names] = process.argv.slice(2);
if (!out)
  throw new Error(
    "usage: node scripts/preview/shoot.mjs <out folder> [name …]",
  );
fs.mkdirSync(out, { recursive: true });

const here = path.dirname(fileURLToPath(import.meta.url));
const server = await createServer({
  configFile: path.join(here, "vite.config.ts"),
  logLevel: "warn",
});
await server.listen();
const base = server.resolvedUrls.local[0];
const profile = fs.mkdtempSync(path.join(os.tmpdir(), "shoal-preview-chrome-"));

try {
  for (const name of names.length ? names : SET) {
    // the last part is the window's width, or its width and height (`1280x1100`)
    const [scene, layout, theme, lang, size] = name.split(".");
    // `card.<idea>.<shape>.<lang>`: the card alone, of last night's shift on Shoal, at the card's own pixels;
    // `card-own.…`: of the afternoon's on ada's project, the pieces' names kept off it
    // `card-short.…`: of the shortest shift there is (one piece, no window read)
    if (scene === "card" || scene === "card-own" || scene === "card-short") {
      const [, idea, shape, language] = name.split(".");
      const [w, h] = shape === "tall" ? [1080, 1440] : [1200, 630];
      const short = scene === "card-short";
      const own = scene === "card-own" || short;
      const address = `${base}?scene=${own ? "ended" : "shoal-ended"}&card=${idea}.${shape}&lang=${language}${own ? "&names=0" : ""}${short ? "&short=1" : ""}`;
      const picture = path.resolve(out, `${name}.png`);
      await new Promise((done) =>
        spawn(CHROME, [
          "--headless=new",
          "--use-mock-keychain",
          "--hide-scrollbars",
          "--force-device-scale-factor=2",
          `--user-data-dir=${profile}`,
          `--window-size=${w / 2},${h / 2}`,
          "--virtual-time-budget=6000",
          `--screenshot=${picture}`,
          address,
        ]).on("close", done),
      );
      console.log(picture);
      continue;
    }

    const [width, height = HEIGHTS[size] ?? 800] = size.split("x");
    // `view=idle@confirm`: Spare time while a plan waits; a view alone is shot with no shift
    const [view, at = "none"] = scene.startsWith("view=")
      ? scene.slice(5).split("@")
      : scene.startsWith("tray@")
        ? ["tray", scene.slice(5)]
        : [null, scene];
    // `confirm-first`: the scene on a computer with no shift before it (no share is known yet)
    const first = at.endsWith("-first");
    const page = `${view ? `view=${view}&` : ""}scene=${first ? at.slice(0, -6) : at}${first ? "&first=1" : ""}`;
    // `tray@<scene>`: the tray's panel, which is a page of its own
    const url = `${base}${view === "tray" ? "tray-panel.html" : ""}?${page}&layout=${layout}&theme=${theme}&lang=${lang}`;
    const file = path.resolve(
      out,
      `${name.replace("view=", "").replace("@", "-")}.png`,
    );
    // not spawnSync: the server that Chrome asks for the page runs in this process
    const stderr = await new Promise((done) => {
      const chrome = spawn(CHROME, [
        "--headless=new",
        "--use-mock-keychain",
        "--hide-scrollbars",
        "--force-device-scale-factor=2",
        `--user-data-dir=${profile}`,
        `--window-size=${width},${height}`,
        // long enough for the data, the typeface and the entry animations to settle
        "--virtual-time-budget=6000",
        "--enable-logging=stderr",
        `--screenshot=${file}`,
        url,
      ]);
      let said = "";
      chrome.stderr.on("data", (chunk) => (said += chunk));
      chrome.on("close", () => done(said));
    });
    const said = stderr
      .split("\n")
      .filter((line) => /CONSOLE.*(preview:|Error|error)/.test(line))
      .map((line) => line.replace(/^.*CONSOLE\(\d+\)\] /, "  "));
    console.log(file);
    if (said.length) console.log([...new Set(said)].join("\n"));
  }
} finally {
  await server.close();
  fs.rmSync(profile, { recursive: true, force: true });
}
