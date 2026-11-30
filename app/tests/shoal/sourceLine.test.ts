import { describe, expect, it } from "vitest";
import { sourceLine } from "@/shoal/sourceLine";

describe("what a model source's card says under its name", () => {
  it("is the model it starts with and the host it goes to", () => {
    expect(
      sourceLine("claude", {
        env: {
          ANTHROPIC_BASE_URL: "https://relay.example.com/v1",
          ANTHROPIC_MODEL: "glm-4.6",
        },
      }),
    ).toEqual({ model: "glm-4.6", host: "relay.example.com" });
    expect(
      sourceLine("codex", {
        auth: { OPENAI_API_KEY: "k" },
        config:
          'model_provider = "relay"\nmodel = "gpt-5.2-codex"\n[model_providers.relay]\nbase_url = "https://relay.example.com/v1"\n',
      }),
    ).toEqual({ model: "gpt-5.2-codex", host: "relay.example.com" });
    expect(
      sourceLine("gemini", {
        env: {
          GOOGLE_GEMINI_BASE_URL: "http://10.0.0.8:3000",
          GEMINI_MODEL: "gemini-3-pro",
        },
      }),
    ).toEqual({ model: "gemini-3-pro", host: "10.0.0.8:3000" });
    expect(
      sourceLine("opencode", {
        options: { baseURL: "https://relay.example.com/v1" },
        models: { "glm-4.6": {} },
      }),
    ).toEqual({ model: "glm-4.6", host: "relay.example.com" });
  });

  it("is neither for a client's own sign-in", () => {
    expect(sourceLine("claude", { env: {} })).toEqual({
      model: undefined,
      host: undefined,
    });
    expect(sourceLine("codex", { auth: {}, config: "" })).toEqual({
      model: undefined,
      host: undefined,
    });
  });
});
