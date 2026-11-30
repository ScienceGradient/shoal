// A model source's address and key as the person types them: checked, shown and named. Nothing here reads them out
// of other text; the address and the key are each given in a field of their own.

import type { Client } from "./start";

/** Whether an address can be a source's: http or https, with a host */
export function isEndpoint(value: string): boolean {
  try {
    const url = new URL(value.trim());
    return (
      (url.protocol === "https:" || url.protocol === "http:") && !!url.host
    );
  } catch {
    return false;
  }
}

/** The address as it is saved: trimmed, without a trailing slash */
export function cleanEndpoint(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

/** A key as it is shown: its first letters and its last four */
export function maskKey(key: string): string {
  return key.length <= 10 ? "••••" : `${key.slice(0, 3)}…${key.slice(-4)}`;
}

/** A source's name: where it lives */
export function hostOf(endpoint: string): string {
  try {
    return new URL(endpoint).host;
  } catch {
    return endpoint;
  }
}

/**
 * The address as a client takes it. Claude Code and Gemini CLI add their own version to it (`/v1/messages`,
 * `/v1beta/models/…`), so a trailing `/v1` (Gemini CLI: or `/v1beta`) comes off; Codex and OpenCode add only the call
 * (`/responses`, `/chat/completions`), so a bare host gets `/v1`. An address with any other path is kept as given:
 * it is the source's own (`…/api/anthropic`, `…/api/coding/paas/v4`).
 */
export function endpointFor(client: Client, address: string): string {
  const clean = cleanEndpoint(address);
  if (client === "claude") return clean.replace(/\/v1$/i, "");
  if (client === "gemini") return clean.replace(/\/v1(beta)?$/i, "");
  try {
    const url = new URL(clean);
    const bare = url.pathname === "/" || url.pathname === "";
    return bare && !url.search ? `${clean}/v1` : clean;
  } catch {
    return clean;
  }
}

/** A placeholder for the address, in the shape the client takes */
export function endpointExample(client: Client): string {
  return client === "claude" || client === "gemini"
    ? "https://api.example.com"
    : "https://api.example.com/v1";
}
