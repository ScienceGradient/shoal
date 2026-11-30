// What a model source's card says under its name: the model it starts with and where it sends requests, or, for a
// client's own sign-in, just that. Read from the source's settings; nothing is asked of the network.
import type { AppId } from "@/lib/api";
import {
  extractCodexModelName,
  extractProviderBaseUrl,
} from "@/utils/providerConfigUtils";
import { hostOf } from "./endpoint";

export interface SourceLine {
  /** The model it starts with, if the source names one */
  model?: string;
  /** The host requests go to, if the source sets an address */
  host?: string;
}

/** A setting as text: trimmed, none when empty or not a string */
export const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

/** The model a source names for its client */
export function sourceModel(app: AppId, settings: unknown): string | undefined {
  if (!settings || typeof settings !== "object") return undefined;
  const config = settings as Record<string, any>;
  switch (app) {
    case "codex":
      return extractCodexModelName(text(config.config));
    case "gemini":
      return text(config.env?.GEMINI_MODEL);
    case "opencode": {
      const models = config.models;
      return models && typeof models === "object" && !Array.isArray(models)
        ? text(Object.keys(models)[0])
        : undefined;
    }
    default:
      return text(config.env?.ANTHROPIC_MODEL) ?? text(config.model);
  }
}

/** A source's model and host; neither when it is the client's own sign-in */
export function sourceLine(app: AppId, settings: unknown): SourceLine {
  const address = text(extractProviderBaseUrl(settings));
  return {
    model: sourceModel(app, settings),
    host: address ? hostOf(address) || undefined : undefined,
  };
}
