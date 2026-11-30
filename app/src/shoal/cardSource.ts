// What a client's card holds as its model source: the address, the key and the model. The address and the model are
// read as the rest of the app reads a card (sourceLine.ts); the key where each client's card keeps it. Used to tell
// whether a key being added is a card there already.

import type { Provider } from "@/types";
import { extractProviderBaseUrl } from "@/utils/providerConfigUtils";
import { sourceModel, text } from "./sourceLine";
import type { Client } from "./start";

export interface CardSource {
  address?: string;
  key?: string;
  model?: string;
}

/** Where each client's card keeps its key */
function keyOf(config: Record<string, any>, client: Client) {
  switch (client) {
    case "claude":
      return (
        text(config.env?.ANTHROPIC_AUTH_TOKEN) ??
        text(config.env?.ANTHROPIC_API_KEY)
      );
    case "codex":
      return text(config.auth?.OPENAI_API_KEY);
    case "gemini":
      return text(config.env?.GEMINI_API_KEY);
    case "opencode":
      return text(config.options?.apiKey);
  }
}

export function cardSource(provider: Provider, client: Client): CardSource {
  const config = provider.settingsConfig ?? {};
  return {
    address: text(extractProviderBaseUrl(config)),
    key: keyOf(config, client),
    model: sourceModel(client, config),
  };
}

/** The same source: the same address (trailing slash aside), key and model */
export function sameSource(a: CardSource, b: CardSource): boolean {
  const address = (v?: string) => v?.replace(/\/+$/, "");
  return (
    !!a.address &&
    !!a.key &&
    address(a.address) === address(b.address) &&
    a.key === b.key &&
    (a.model ?? "") === (b.model ?? "")
  );
}
