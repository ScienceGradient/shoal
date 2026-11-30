import { describe, expect, it } from "vitest";
import {
  cleanEndpoint,
  endpointFor,
  hostOf,
  isEndpoint,
  maskKey,
} from "@/shoal/endpoint";

describe("a source's address and key", () => {
  it("is an address only with http or https and a host", () => {
    expect(isEndpoint("https://relay.example.com/v1")).toBe(true);
    expect(isEndpoint(" http://10.0.0.8:3000 ")).toBe(true);
    expect(isEndpoint("relay.example.com")).toBe(false);
    expect(isEndpoint("ftp://relay.example.com")).toBe(false);
    expect(isEndpoint("")).toBe(false);
  });

  it("is saved without a trailing slash, named by its host, and shown by the key's ends", () => {
    expect(cleanEndpoint(" https://relay.example.com/v1/ ")).toBe(
      "https://relay.example.com/v1",
    );
    expect(hostOf("https://relay.example.com/v1")).toBe("relay.example.com");
    expect(maskKey("sk-relay-abcdefgh1234")).toBe("sk-…1234");
    expect(maskKey("short")).toBe("••••");
  });

  it("is given to each client in the shape it takes: Claude Code and Gemini CLI add their version, Codex and OpenCode only the call", () => {
    const relay = "https://relay.example.com";
    expect(endpointFor("claude", `${relay}/v1/`)).toBe(relay);
    expect(endpointFor("gemini", `${relay}/v1`)).toBe(relay);
    expect(endpointFor("gemini", `${relay}/v1beta`)).toBe(relay);
    expect(endpointFor("codex", relay)).toBe(`${relay}/v1`);
    expect(endpointFor("opencode", `${relay}/`)).toBe(`${relay}/v1`);
    expect(endpointFor("codex", `${relay}/v1`)).toBe(`${relay}/v1`);
    // a path of the source's own is kept
    expect(
      endpointFor("claude", "https://open.bigmodel.cn/api/anthropic"),
    ).toBe("https://open.bigmodel.cn/api/anthropic");
    expect(
      endpointFor("codex", "https://open.bigmodel.cn/api/coding/paas/v4"),
    ).toBe("https://open.bigmodel.cn/api/coding/paas/v4");
  });
});
