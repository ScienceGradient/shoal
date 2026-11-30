import { describe, expect, it } from "vitest";
import type { TerminalInfo } from "@/lib/api/shoal";
import type { Provider } from "@/types";
import { resumable } from "@/shoal/terminal";
import {
  launchArgs,
  phoneReady,
  readPhone,
  sessionSources,
  skipPermissionsFlag,
  writePhone,
} from "@/shoal/start";

const term = (over: Partial<TerminalInfo>): TerminalInfo => ({
  id: "t",
  app: "claude",
  title: "GLM",
  startedAt: 1,
  endedAt: 2,
  session: "s1",
  source: { kind: "provider", providerId: "glm", skipPermissions: false },
  ...over,
});

describe("starting and resuming", () => {
  it("resumes an ended client that has a session and knows what it came from", () => {
    expect(resumable(term({}))).toBe(true);
    expect(resumable(term({ endedAt: null }))).toBe(false);
    expect(resumable(term({ session: null }))).toBe(false);
    // Codex's session is found in its files when resumed
    expect(resumable(term({ app: "codex", session: null }))).toBe(true);
    // a sign-in or a plain shell
    expect(resumable(term({ source: null }))).toBe(false);
    expect(resumable(term({ app: "agy" }))).toBe(false);
  });

  it("offers the sources a session can start on, the client's own sign-in first", () => {
    const card = (id: string, over: Partial<Provider> = {}) =>
      ({ id, name: id, settingsConfig: {}, sortIndex: 0, ...over }) as Provider;
    const claude = sessionSources({
      glm: card("glm", { sortIndex: 2, kind: "key" }),
      kimi: card("kimi", { sortIndex: 1, kind: "key" }),
      default: card("default", { sortIndex: 3, kind: "own" }),
      // it ran through the old app's router: listed on Model sources, never started
      copilot: card("copilot", { sortIndex: 0, kind: "unavailable" }),
    });
    expect(claude.map((p) => p.id)).toEqual(["default", "kimi", "glm"]);
    expect(sessionSources(undefined)).toEqual([]);
  });

  it("reaches a session from the phone only where Claude Code's Remote Control works: its own sign-in, no key", () => {
    expect(phoneReady("claude", { kind: "own" }, null)).toBe(true);
    // a key card, a key in the environment, another client, no source yet
    expect(phoneReady("claude", { kind: "key" }, null)).toBe(false);
    expect(phoneReady("claude", { kind: "own" }, "ANTHROPIC_API_KEY")).toBe(
      false,
    );
    expect(phoneReady("codex", { kind: "own" }, null)).toBe(false);
    expect(phoneReady("claude", null, null)).toBe(false);
  });

  it("puts the phone's flag last among a launch's words, once", () => {
    expect(launchArgs("", false)).toBe("");
    expect(launchArgs("  --debug ", false)).toBe("--debug");
    expect(launchArgs("", true)).toBe("--remote-control");
    // last: it takes an optional name, and a word after it would be read as one
    expect(launchArgs("--model opus 'fix the test'", true)).toBe(
      "--model opus 'fix the test' --remote-control",
    );
    // the person typed it themselves, perhaps with a name: left as they wrote it
    expect(launchArgs("--remote-control desk --debug", true)).toBe(
      "--remote-control desk --debug",
    );
  });

  it("remembers the phone as it was last chosen", () => {
    expect(readPhone()).toBe(false);
    writePhone(true);
    expect(readPhone()).toBe(true);
    writePhone(false);
    expect(readPhone()).toBe(false);
  });

  it("shows Codex's own skip flag", () => {
    expect(skipPermissionsFlag("codex")).toBe(
      "--dangerously-bypass-approvals-and-sandbox",
    );
    expect(skipPermissionsFlag("gemini")).toBe("--yolo");
    expect(skipPermissionsFlag("claude")).toBe(
      "--dangerously-skip-permissions",
    );
  });
});
