import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Channel } from "@tauri-apps/api/core";
import { Terminal, type ITheme } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { shoalApi, type TerminalEvent } from "@/lib/api/shoal";
import { copyText } from "@/lib/clipboard";
import { isMac, isWindows } from "@/lib/platform";
import { errorText } from "./errors";
import { decodeOutput, rememberSize, showFront, shownFront } from "./terminal";

// The monospace faces have no Chinese, and the generic monospace's is SimSun on Windows: a client's Chinese goes to
// the page's Chinese faces instead
const FONT =
  '"Google Sans Code", ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei UI", "Microsoft YaHei", monospace';

/**
 * What a key does in a terminal off macOS, as in Windows Terminal: false when the page takes it (a copy; or a paste,
 * which the browser then carries out and the terminal hands to the client), true when it goes on to the client.
 */
export function terminalKey(
  term: Pick<Terminal, "hasSelection" | "getSelection" | "clearSelection">,
  e: Pick<
    KeyboardEvent,
    | "type"
    | "key"
    | "ctrlKey"
    | "shiftKey"
    | "altKey"
    | "metaKey"
    | "preventDefault"
  >,
): boolean {
  if (!e.ctrlKey || e.altKey || e.metaKey) return true;
  const key = e.key.toLowerCase();
  if (key === "c" && (e.shiftKey || term.hasSelection())) {
    if (e.type === "keydown" && term.hasSelection()) {
      void copyText(term.getSelection());
      term.clearSelection();
    }
    e.preventDefault();
    return false;
  }
  return key !== "v";
}

// On a white page xterm's own colours (made for black) leave yellow and white unreadable; these are GitHub's light
// ones, with the brand's lagoon for blue and cyan and its sand for yellow
const LIGHT_ANSI: ITheme = {
  black: "#24292f",
  red: "#cf222e",
  green: "#116329",
  yellow: "#8a5a14",
  blue: "#03586f",
  magenta: "#8250df",
  cyan: "#007e9c",
  white: "#6e7781",
  brightBlack: "#57606a",
  brightRed: "#a40e26",
  brightGreen: "#1a7f37",
  brightYellow: "#6f470d",
  brightBlue: "#23708a",
  brightMagenta: "#a475f9",
  brightCyan: "#2f7f93",
  brightWhite: "#8c959f",
};

// On the dark page xterm's own colours hold; only the same three hues are the brand's
const DARK_ANSI: ITheme = {
  yellow: "#e0c48f",
  blue: "#6fb9c9",
  cyan: "#1a9fbb",
  brightYellow: "#edd6a8",
  brightBlue: "#b6dbe3",
  brightCyan: "#57a2b2",
};

/** The page's own colours, read when drawn and again when the theme changes */
function theme(): ITheme {
  const css = getComputedStyle(document.documentElement);
  const v = (name: string) => css.getPropertyValue(name).trim();
  const dark = document.documentElement.classList.contains("dark");
  return {
    ...(dark ? DARK_ANSI : LIGHT_ANSI),
    background: v("--bg-app") || (dark ? "#1c1c1e" : "#ffffff"),
    foreground: v("--text-1") || (dark ? "#f4f4f5" : "#18181b"),
    cursor: v("--text-1") || undefined,
    cursorAccent: v("--bg-app") || undefined,
    selectionBackground: v("--bg-selected") || undefined,
  };
}

/**
 * What the page has drawn is acknowledged in steps of this many bytes. The backend stops reading the client past
 * 100 000 unacknowledged bytes and goes on below 10 000 (src-tauri/src/shoal/terminal.rs): a step below that low mark
 * always lets a waiting client go on.
 */
export const ACK_EVERY = 5_000;

/**
 * One terminal, drawn with xterm.js: a snapshot of what the backend's screen holds comes first, then the output as it
 * comes; what is drawn is acknowledged, so the client is read no faster than the page draws. Typing goes to the
 * client; the terminal follows the size of its box. A hidden page detaches and attaches again (a fresh snapshot) when
 * it shows. Unmounting only stops the drawing, the client keeps running.
 *
 * `peek` only looks: the screen is drawn at the size the client has it, smaller, and nothing is typed, focused or
 * resized. The box shows the part of the screen where its last line is, so a client that waits shows what it asks.
 *
 * A terminal drawn to be typed in is the session the person looks at (`showFront`): what it asks leave for is then
 * asked here alone, not held for Now or the tray.
 */
export function TerminalView({
  id,
  peek = false,
}: {
  id: string;
  peek?: boolean;
}) {
  const { t } = useTranslation();
  const host = useRef<HTMLDivElement>(null);
  const said = useRef(t);
  said.current = t;

  useEffect(() => {
    const box = host.current;
    if (!box) return;
    const term = new Terminal({
      fontFamily: FONT,
      fontSize: peek ? 11 : 13,
      lineHeight: 1.2,
      cursorBlink: !peek,
      disableStdin: peek,
      scrollback: peek ? 0 : 10_000,
      macOptionIsMeta: true,
      theme: theme(),
      // the terminal behind it is ConPTY on Windows, which redraws lines itself on a resize
      windowsPty: isWindows() ? { backend: "conpty" } : undefined,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.open(box);
    // Off macOS, the keys Windows Terminal has: Ctrl+C copies what is selected (and without a selection reaches the
    // client, which stops what it does), Ctrl+Shift+C always copies, Ctrl+V and Ctrl+Shift+V paste. On macOS ⌘C and
    // ⌘V do this, and Ctrl+C always reaches the client.
    if (!isMac() && !peek)
      term.attachCustomKeyEventHandler((e) => terminalKey(term, e));

    // A client asks its terminal what its background and foreground are before it picks a palette (OSC 11 and 10);
    // Claude Code draws its logo and its input line in blocks of that colour, so a terminal that says nothing gets
    // black blocks on a white page. Answer with the page's own colours, as the page draws them.
    const hex = (name: string) => {
      const value = getComputedStyle(document.documentElement)
        .getPropertyValue(name)
        .trim();
      const m = /^#?([0-9a-f]{6})$/i.exec(value);
      return m
        ? [0, 2, 4].map((i) => m[1].slice(i, i + 2).repeat(2)).join("/")
        : null;
    };
    const answerColour = (code: number, cssName: string) => {
      const reply = () => {
        const rgb = hex(cssName);
        if (rgb && !gone)
          void shoalApi
            .terminalWrite(id, `\x1b]${code};rgb:${rgb}\x1b\\`)
            .catch(() => {});
        return true;
      };
      // A terminal mocked in tests has no parser to register on: the answer is then simply not given
      return term.parser?.registerOscHandler(code, reply);
    };
    const answers = [
      answerColour(11, "--bg-app"),
      answerColour(10, "--text-1"),
    ].filter((a): a is { dispose: () => void } => !!a);

    let gone = false;
    // One attach at a time. `live` counts them, so what an earlier one still sends or draws is told apart
    let live = 0;
    let attached = false;
    let attach: number | null = null;
    let drawn = 0;

    const acknowledge = (bytes: number) => {
      drawn += bytes;
      if (attach === null || drawn < ACK_EVERY) return;
      void shoalApi.terminalAck(id, attach, drawn).catch(() => {});
      drawn = 0;
    };

    const detach = () => {
      live += 1;
      attached = false;
      if (attach !== null)
        void shoalApi.terminalDetach(id, attach).catch(() => {});
      attach = null;
    };

    const connect = () => {
      const mine = ++live;
      attached = true;
      attach = null;
      drawn = 0;
      const draw = (bytes: Uint8Array, then?: () => void) =>
        term.write(bytes, () => {
          if (gone || mine !== live) return;
          acknowledge(bytes.length);
          then?.();
        });
      const channel = new Channel<TerminalEvent>();
      channel.onmessage = (event) => {
        if (gone || mine !== live) return;
        if (event.type === "snapshot") {
          // drawn at the size it was taken at, then fitted to the box again
          term.reset();
          term.resize(event.cols, event.rows);
          draw(decodeOutput(event.data), resize);
        } else if (event.type === "output") {
          draw(decodeOutput(event.data), peek ? settleSoon : undefined);
        } else if (event.type === "detached") {
          // the backend gave up waiting for this page: attach again, now or when the page shows
          detach();
          if (!document.hidden) connect();
        } else {
          const code = event.code ?? null;
          const line =
            code === null || code === 0
              ? said.current("shoal.terminals.endedLine")
              : said.current("shoal.terminals.failedLine", { code });
          term.write(`\r\n\x1b[2m${line}\x1b[0m\r\n`);
        }
      };
      // a peek keeps no lines above its screen: it asks for none
      void shoalApi
        .terminalAttach(id, channel, peek)
        .then((number) => {
          if (gone || mine !== live) {
            void shoalApi.terminalDetach(id, number).catch(() => {});
          } else {
            attach = number;
            acknowledge(0);
          }
        })
        .catch((e) => {
          if (!gone && mine === live)
            term.write(`\x1b[2m${errorText(said.current, e)}\x1b[0m\r\n`);
        });
    };

    // a peek moves the screen up until its last line with anything on it is in the box
    const settle = () => {
      const screen = term.element?.querySelector<HTMLElement>(".xterm-screen");
      if (gone || !term.element || !screen) return;
      const buffer = term.buffer.active;
      let last = term.rows - 1;
      while (
        last > 0 &&
        !buffer.getLine(buffer.baseY + last)?.translateToString(true)
      )
        last--;
      const over =
        (last + 2) * (screen.clientHeight / term.rows) - box.clientHeight;
      term.element.style.transform = `translateY(${-Math.max(0, over)}px)`;
    };
    // output comes as many chunks a frame, and settling reads the layout: once a frame is as often as it shows
    let settling = 0;
    const settleSoon = () => {
      settling ||= requestAnimationFrame(() => {
        settling = 0;
        settle();
      });
    };
    const resize = () => {
      if (gone || box.clientWidth === 0 || box.clientHeight === 0) return;
      if (peek) return settle();
      fit.fit();
      const size = { cols: term.cols, rows: term.rows };
      rememberSize(size);
      void shoalApi.terminalResize(id, size).catch(() => {});
    };
    const typed = term.onData((data) => {
      if (!peek) void shoalApi.terminalWrite(id, data).catch(() => {});
    });
    const observer = new ResizeObserver(() => resize());
    observer.observe(box);
    // the typeface may arrive after the first draw; the cell size changes with it
    void document.fonts?.ready.then(() => resize());
    const recolor = new MutationObserver(() => {
      term.options.theme = theme();
    });
    recolor.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });
    resize();
    if (!peek) {
      term.focus();
      showFront(id);
    }

    // A hidden page draws slowly or not at all: it lets go of the terminal, and takes what the screen holds when shown
    const shown = () => {
      if (document.hidden) {
        if (attached) detach();
      } else if (!attached) {
        connect();
      }
    };
    document.addEventListener("visibilitychange", shown);
    shown();

    return () => {
      gone = true;
      cancelAnimationFrame(settling);
      document.removeEventListener("visibilitychange", shown);
      observer.disconnect();
      recolor.disconnect();
      typed.dispose();
      for (const answer of answers) answer.dispose();
      if (!peek && shownFront() === id) showFront(null);
      detach();
      term.dispose();
    };
  }, [id, peek]);

  return (
    <div
      ref={host}
      className="h-full w-full overflow-hidden"
      data-testid="terminal-view"
    />
  );
}
