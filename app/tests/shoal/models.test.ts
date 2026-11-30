import { describe, expect, it } from "vitest";
import {
  claudeTiers,
  familyOf,
  forCodex,
  isSmall,
  newestFirst,
  planModels,
} from "@/shoal/models";

const m = (id: string, ownedBy: string | null = null) => ({ id, ownedBy });
const ids = (...list: string[]) => list.map((id) => m(id));

describe("a source's models", () => {
  it("are told apart by vendor, and Codex is offered only OpenAI's own chat models", () => {
    expect(familyOf(m("anthropic/claude-sonnet-5-5"))).toBe("claude");
    expect(familyOf(m("my-alias", "anthropic"))).toBe("claude");
    expect(familyOf(m("gpt-5.2-codex"))).toBe("openai");
    expect(familyOf(m("glm-4.6"))).toBe("glm");
    expect(forCodex(m("gpt-5.2"))).toBe(true);
    expect(forCodex(m("gpt-oss-120b"))).toBe(false);
    expect(forCodex(m("text-embedding-3-large"))).toBe(false);
    expect(forCodex(m("claude-opus-5-5"))).toBe(false);
  });

  it("put the newest first: higher versions, later dates, plain before preview", () => {
    const sorted = ids(
      "claude-3-5-sonnet-20241022",
      "claude-sonnet-4-5",
      "gpt-5",
      "gpt-5.2",
      "gpt-5.2-preview",
    )
      .sort(newestFirst)
      .map((x) => x.id);
    expect(sorted.indexOf("gpt-5.2")).toBeLessThan(sorted.indexOf("gpt-5"));
    expect(sorted.indexOf("gpt-5.2")).toBeLessThan(
      sorted.indexOf("gpt-5.2-preview"),
    );
    expect(sorted.indexOf("claude-sonnet-4-5")).toBeLessThan(
      sorted.indexOf("claude-3-5-sonnet-20241022"),
    );
    // a size is no version
    const sized = ids("gpt-oss-120b", "gpt-5.2").sort(newestFirst);
    expect(sized[0].id).toBe("gpt-5.2");
  });
});

describe("a relay with Claude, GPT and Gemini models", () => {
  const relay = ids(
    "claude-opus-5-5",
    "claude-opus-4-1",
    "claude-sonnet-5-5",
    "claude-haiku-5-5",
    "gpt-5.2",
    "gpt-5.2-codex",
    "gpt-5-mini",
    "gpt-oss-120b",
    "gemini-3-pro",
    "gemini-3-flash",
    "gemma-3-27b",
    "text-embedding-3-small",
    "dall-e-3",
  );

  it("offers each client what it can run, its best picked", () => {
    const plan = planModels(relay);
    expect(plan.claude).toEqual({
      main: "claude-opus-5-5",
      fast: "claude-haiku-5-5",
    });
    expect(plan.single).toEqual({
      codex: "gpt-5.2-codex",
      gemini: "gemini-3-pro",
      opencode: "claude-opus-5-5",
    });
    // Codex: OpenAI's own, no open-weight; Gemini CLI: Gemini, not Gemma
    expect(plan.options.codex).toEqual([
      "gpt-5.2-codex",
      "gpt-5.2",
      "gpt-5-mini",
    ]);
    expect(plan.options.gemini).toEqual(["gemini-3-pro", "gemini-3-flash"]);
    // Claude Code and OpenCode: any chat model, never an embedding or an image model
    for (const list of [plan.options.claude, plan.options.opencode]) {
      expect(list).toContain("gpt-5.2");
      expect(list).not.toContain("text-embedding-3-small");
      expect(list).not.toContain("dall-e-3");
    }
    expect(plan.options.claude.slice(0, 2)).toEqual([
      "claude-opus-5-5",
      "claude-haiku-5-5",
    ]);
  });

  it("maps Claude Code's tiers to the newest of each", () => {
    expect(
      claudeTiers(relay, {
        main: "claude-sonnet-5-5",
        fast: "claude-haiku-5-5",
      }),
    ).toEqual({
      main: "claude-sonnet-5-5",
      opus: "claude-opus-5-5",
      sonnet: "claude-sonnet-5-5",
      haiku: "claude-haiku-5-5",
    });
  });
});

describe("a source of another vendor's models", () => {
  const glm = ids("glm-4.6", "glm-4.5", "glm-4.5-air", "glm-4.5v");

  it("starts Claude Code on the family's flagship and its light model, OpenCode on the flagship", () => {
    const plan = planModels(glm);
    expect(plan.claude).toEqual({ main: "glm-4.6", fast: "glm-4.5-air" });
    expect(plan.single.opencode).toBe("glm-4.6");
    expect(claudeTiers(glm, plan.claude)).toEqual({
      main: "glm-4.6",
      opus: "glm-4.6",
      sonnet: "glm-4.6",
      haiku: "glm-4.5-air",
    });
  });

  it("offers Codex and Gemini CLI nothing they could run", () => {
    const plan = planModels(glm);
    expect(plan.options.codex).toEqual([]);
    expect(plan.options.gemini).toEqual([]);
    expect(plan.single.codex).toBe("");
  });
});

describe("small models and dated ones", () => {
  it("counts a model small by a word of its id, not by part of a word", () => {
    for (const id of [
      "gpt-5-mini",
      "o4-mini",
      "gemini-3-flash",
      "glm-4.5-air",
      "glm-4-flashx",
      "claude-haiku-5-5",
    ])
      expect(isSmall(m(id)), id).toBe(true);
    for (const id of ["gemini-3-pro", "MiniMax-M2", "minimax-m1", "gpt-5.1"])
      expect(isSmall(m(id)), id).toBe(false);
  });

  it("starts Gemini CLI on the newest Pro, not on a Flash", () => {
    const plan = planModels(
      ids(
        "gemini-2.5-pro",
        "gemini-2.5-flash",
        "gemini-3-flash-preview",
        "gemini-3-pro",
      ),
    );
    expect(plan.single.gemini).toBe("gemini-3-pro");
    // and Claude Code on a Gemini source: the Pro for its main work, a Flash for the quick
    expect(plan.claude).toEqual({
      main: "gemini-3-pro",
      fast: "gemini-3-flash-preview",
    });
  });

  it("starts Claude Code on MiniMax's flagship, not the other way round", () => {
    const plan = planModels(ids("MiniMax-M2", "MiniMax-M1", "abab6.5s-chat"));
    expect(plan.claude.main).toBe("MiniMax-M2");
  });

  it("reads a date however it is written as a date, not a version", () => {
    const first = (...list: string[]) => ids(...list).sort(newestFirst)[0].id;
    expect(first("gpt-5-2025-08-07", "gpt-5.1")).toBe("gpt-5.1");
    expect(first("gpt-4o-2024-11-20", "gpt-4.1")).toBe("gpt-4.1");
    // a preview or a snapshot loses to its plain model
    expect(first("gemini-2.5-pro-preview-06-05", "gemini-2.5-pro")).toBe(
      "gemini-2.5-pro",
    );
    expect(first("kimi-k2-0905-preview", "kimi-k2")).toBe("kimi-k2");
    expect(first("gpt-5.1-2025-11-13", "gpt-5.1")).toBe("gpt-5.1");
    // among snapshots, the later
    expect(first("claude-opus-4-20250514", "claude-opus-4-20250805")).toBe(
      "claude-opus-4-20250805",
    );
    expect(
      planModels(ids("gpt-5-2025-08-07", "gpt-5.1", "gpt-5")).single.codex,
    ).toBe("gpt-5.1");
  });
});
