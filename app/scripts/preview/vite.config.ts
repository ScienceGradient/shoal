// The real page in a plain browser, for the design renders: `pnpm vite --config scripts/preview/vite.config.ts`
// serves `src/` as the app's own config does, with every `@tauri-apps/*` module answered by the stand-ins beside
// this file. Development only: the app's build never reads this folder.

import os from "node:os";
import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

const app = path.resolve(__dirname, "../..");

// The scene's look is said in the address and put where the page reads it, before the page's own first script
const SCENE = `
  const q = new URLSearchParams(location.search);
  const put = (key, value) =>
    value == null ? localStorage.removeItem(key) : localStorage.setItem(key, value);
  const scene = q.get("scene") ?? "running";
  put("shoal-workbench-theme", q.get("theme") ?? "light");
  put("language", q.get("lang") ?? "en");
  put("shoal-workbench-last-view", q.get("view") ?? "shift");
  // the hour it is: a scene of the night is looked at in the night, its summary the morning after, the rest in the
  // afternoon (&clock=H:MM for another), so that a picture does not depend on when it was taken
  const CLOCK = { armed: "22:40", shoal: "0:31", gaveway: "0:31", "shoal-ended": "8:20" };
  const [hour, minute] = (q.get("clock") ?? CLOCK[scene] ?? "14:20").split(":").map(Number);
  const Real = Date;
  const at = new Real();
  at.setHours(hour, minute, 0, 0);
  const ahead = at.getTime() - Real.now();
  window.Date = class extends Real {
    constructor(...args) {
      if (args.length) super(...args);
      else super(Real.now() + ahead);
    }
    static now() {
      return Real.now() + ahead;
    }
  };
  // the order as ada left it (&fill=0 leaves it empty): her own project, or work from Shoal for the night
  const own = {
    kind: "own",
    folder: "/Users/ada/code/tidytext",
    aim: "把 README 里列的已知问题修掉，Wanted 里的也尽量做，测试补上。",
    doneWhen: "Known issues 清空，测试全过",
    check: "python3 -m unittest discover -s tests -q",
  };
  const shoal = {
    kind: "shoal",
    scope: ["Millennium Prize Problems"],
    say: "只挑读资料就能做的，需要 Lean 构建的先不碰。",
    when: { now: false, idleMinutes: 10, nightly: { from: "0:00", to: "8:00" }, beforeReset: true },
  };
  put(
    "shoal-workbench:shift:order",
    q.get("fill") === "0" ? null : JSON.stringify(scene === "order-shoal" ? shoal : own),
  );
`;

export default defineConfig({
  root: path.join(app, "src"),
  cacheDir: path.join(os.tmpdir(), "shoal-preview-vite"),
  plugins: [
    react(),
    {
      name: "preview-scene",
      transformIndexHtml: () => [
        { tag: "script", injectTo: "head-prepend", children: SCENE },
        // the card alone, where the address asks for it
        {
          tag: "script",
          attrs: {
            type: "module",
            src: `/@fs${path.join(__dirname, "card.ts")}`,
          },
          injectTo: "body",
        },
      ],
    },
  ],
  resolve: {
    alias: [
      {
        find: /^@tauri-apps\/(api|plugin-[a-z]+)(\/.*)?$/,
        replacement: path.join(__dirname, "tauri.ts"),
      },
      { find: "@", replacement: path.join(app, "src") },
    ],
  },
  server: { port: 3127, strictPort: true },
  clearScreen: false,
});
