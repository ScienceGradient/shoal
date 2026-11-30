import { describe, expect, it } from "vitest";
import { cardSource, sameSource } from "@/shoal/cardSource";
import type { Provider } from "@/types";

describe("the source a card holds", () => {
  it("is read from a Codex card as the app reads it: its provider's table, either quotes", () => {
    const card = {
      id: "old",
      name: "relay",
      settingsConfig: {
        auth: { OPENAI_API_KEY: "sk-relay-abcdefgh1234" },
        config: [
          "model_provider = 'relay'",
          "model = 'gpt-5.2-codex'",
          "",
          "[model_providers.other]",
          'base_url = "https://other.example.com/v1"',
          "",
          "[model_providers.relay]",
          "base_url = 'https://relay.example.com/v1'",
          "",
        ].join("\n"),
      },
    } as Provider;
    expect(cardSource(card, "codex")).toEqual({
      address: "https://relay.example.com/v1",
      key: "sk-relay-abcdefgh1234",
      model: "gpt-5.2-codex",
    });
    expect(
      sameSource(cardSource(card, "codex"), {
        address: "https://relay.example.com/v1",
        key: "sk-relay-abcdefgh1234",
        model: "gpt-5.2-codex",
      }),
    ).toBe(true);
  });
});
