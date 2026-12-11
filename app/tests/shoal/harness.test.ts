import { describe, expect, it } from "vitest";
import type { ToolVersion } from "@/components/apps/useToolManagement";
import type { QuotaWindow } from "@/shoal/agents";
import {
  billingKey,
  expiresInDays,
  harnessGroups,
  planLabel,
  progressLine,
  rowStep,
  tightest,
} from "@/shoal/harness";

const version = (over: Partial<ToolVersion> = {}): ToolVersion => ({
  name: "claude",
  version: "2.1.322",
  latest_version: "2.1.322",
  error: null,
  installed_but_broken: false,
  env_type: "macos",
  wsl_distro: null,
  update_blocked_by_node: null,
  ...over,
});

describe("the harnesses on the new-session page", () => {
  it("are those on this computer, runnable or not, then those that could be installed", () => {
    const versions = new Map([
      ["claude", version()],
      ["codex", version({ name: "codex", version: null })],
      [
        "opencode",
        version({
          name: "opencode",
          version: null,
          installed_but_broken: true,
        }),
      ],
    ]);
    const groups = harnessGroups(versions, {}, false);
    expect(groups.installed).toEqual(["claude", "opencode"]);
    expect(groups.missing).toContain("codex");
    expect(groups.missing).toContain("gemini");
  });

  it("call nothing missing while the versions are still being read", () => {
    const groups = harnessGroups(new Map([["claude", version()]]), null, true);
    expect(groups.installed).toEqual(["claude"]);
    expect(groups.missing).toEqual([]);
  });

  it("count an install the probe found even when its version could not be read", () => {
    const report = {
      tool: "codex",
      installs: [
        {
          path: "/opt/homebrew/bin/codex",
          version: null,
          runnable: false,
          error: null,
          source: "homebrew",
          is_path_default: true,
        },
      ],
      is_conflict: false,
      needs_confirmation: false,
      command: "",
      anchored: true,
      unmanaged: false,
    };
    expect(
      harnessGroups(new Map(), { codex: report }, false).installed,
    ).toEqual(["codex"]);
  });
});

describe("the one thing a row offers", () => {
  const base = {
    tool: "claude" as const,
    info: version(),
    loading: false,
    busy: undefined,
    signedIn: true as boolean | null | undefined,
    ownKey: false,
  };

  it("directs DeepSeek Harness to its desktop app even if its CLI is installed", () => {
    expect(
      rowStep({ ...base, tool: "dsh", info: version({ name: "dsh" }) }),
    ).toBe("desktopOnly");
  });

  it("is to open it when it is installed and signed in", () => {
    expect(rowStep(base)).toBe("open");
  });

  it("is to sign in, unless the chosen source brings its own key", () => {
    expect(rowStep({ ...base, signedIn: false })).toBe("signIn");
    expect(rowStep({ ...base, signedIn: false, ownKey: true })).toBe("open");
  });

  it("is still to open it when its sign-in could not be read, or it is never asked", () => {
    expect(rowStep({ ...base, signedIn: null })).toBe("open");
    expect(rowStep({ ...base, signedIn: undefined })).toBe("open");
  });

  it("is to install it, to wait for what runs, or to see what is wrong", () => {
    expect(rowStep({ ...base, info: version({ version: null }) })).toBe(
      "install",
    );
    expect(rowStep({ ...base, info: undefined })).toBe("install");
    expect(rowStep({ ...base, busy: "update" })).toBe("busy");
    expect(rowStep({ ...base, loading: true })).toBe("loading");
    expect(
      rowStep({
        ...base,
        info: version({ version: null, installed_but_broken: true }),
      }),
    ).toBe("broken");
  });
});

describe("what a row says", () => {
  const window = (label: string, left: number): QuotaWindow =>
    ({
      app: "claude",
      label,
      line: { left, tone: "normal", resetsAt: null },
      readAt: 1,
    }) as unknown as QuotaWindow;

  it("draws the window with the least left", () => {
    expect(
      tightest([window("5 h", 62), window("weekly", 5), window("fable", 40)])
        ?.label,
    ).toBe("weekly");
    expect(tightest([window("5 h", Number.NaN)])).toBeUndefined();
    expect(tightest([])).toBeUndefined();
  });

  it("warns when a key in the environment would be billed instead of the plan", () => {
    expect(billingKey("claude", ["ANTHROPIC_API_KEY"], false)).toBe(
      "ANTHROPIC_API_KEY",
    );
    expect(billingKey("codex", ["ANTHROPIC_API_KEY"], false)).toBeNull();
    // a source with its own key sets these itself
    expect(billingKey("claude", ["ANTHROPIC_API_KEY"], true)).toBeNull();
    expect(billingKey("gemini", ["OPENAI_API_KEY"], false)).toBeNull();
  });

  it("says a sign-in is about to expire only within a week", () => {
    const now = 1_800_000_000_000;
    const day = 86_400_000;
    expect(expiresInDays(now + 3 * day, now)).toBe(3);
    expect(expiresInDays(now + 3600_000, now)).toBe(1);
    expect(expiresInDays(now - 1, now)).toBe(0);
    expect(expiresInDays(now + 30 * day, now)).toBeNull();
    expect(expiresInDays(null, now)).toBeNull();
  });

  it("writes a plan as the client names it", () => {
    expect(planLabel("max")).toBe("Max");
    expect(planLabel("pro_plus")).toBe("Pro Plus");
    expect(planLabel("")).toBeNull();
    expect(planLabel(undefined)).toBeNull();
  });
});

describe("what a busy row says", () => {
  it("is that it waits, or the command's latest line, or nothing more", () => {
    expect(progressLine(undefined)).toBeNull();
    expect(progressLine({ stage: "queued" })).toEqual({ queued: true });
    expect(progressLine({ stage: "running", startedAt: 1 })).toBeNull();
    expect(
      progressLine({
        stage: "running",
        startedAt: 1,
        line: "added 3 packages",
      }),
    ).toEqual({ queued: false, line: "added 3 packages" });
  });
});
