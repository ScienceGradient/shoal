import { describe, expect, it } from "vitest";
import {
  dirUnfolded,
  knownInstalled,
  shownConfigApps,
} from "@/shoal/configApps";
import { SETTINGS_SECTIONS } from "@/lib/navigation";

const ALL = [
  "claude",
  "codex",
  "gemini",
  "grokbuild",
  "opencode",
  "openclaw",
  "hermes",
  "pi",
  "omp",
] as const;

describe("Settings → Client config", () => {
  it("shows the clients on this computer, not every client there is", () => {
    const installed = new Set(["gemini", "grok"]);
    // Claude Code and Codex always: they may be inside WSL or only an editor's extension, where the check is blind
    expect(shownConfigApps(ALL, installed, () => false)).toEqual([
      "claude",
      "codex",
      "gemini",
      "grokbuild",
    ]);
  });

  it("also shows a client given a folder of its own, and the one a page asked for", () => {
    const installed = new Set<string>();
    expect(
      shownConfigApps(ALL, installed, (app) => app === "hermes", "pi"),
    ).toEqual(["claude", "codex", "hermes", "pi"]);
  });

  it("shows them all while what is installed is not known yet", () => {
    expect(shownConfigApps(ALL, null, () => false)).toHaveLength(ALL.length);
  });

  it("knows what is installed only once every client is checked, or the check is over", () => {
    const all = ["claude", "codex", "gemini"];
    // clients come back one by one: not yet
    expect(knownInstalled(new Set(["gemini"]), [], all, true)).toBeNull();
    expect(knownInstalled(new Set(all), ["claude"], all, true)).toEqual(
      new Set(["claude"]),
    );
    // the check is over though one could not be read
    expect(knownInstalled(new Set(["claude"]), ["claude"], all, false)).toEqual(
      new Set(["claude"]),
    );
  });

  it("keeps the config folder folded unless one is set or a page came for it", () => {
    expect(dirUnfolded("codex", false)).toBe(false);
    expect(dirUnfolded("codex", true)).toBe(true);
    expect(dirUnfolded("codex", false, "codex")).toBe(true);
    expect(dirUnfolded("codex", false, "claude")).toBe(false);
  });
});

describe("Settings' sections", () => {
  it("has no Network section; the proxy is under General", () => {
    expect(SETTINGS_SECTIONS).toEqual(["general", "appConfig", "about"]);
  });
});
