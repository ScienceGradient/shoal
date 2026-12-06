// Stand-ins for `@tauri-apps/api/*` and the plugins the page imports, for the design renders only: the preview's
// Vite config points every one of those modules here, so the real page runs in a plain browser against the
// fixtures. Nothing of this is in the shipped bundle.

import { answer } from "./fixtures";

export const isTauri = () => false;

export async function invoke<T>(
  command: string,
  args: Record<string, unknown> = {},
): Promise<T> {
  return (await answer(command, args)) as T;
}

/** A command's stream to the page (a terminal's output): whoever answers the command calls `onmessage` */
export class Channel<T> {
  onmessage: (message: T) => void = () => {};
}

type Handler = (event: { payload: unknown }) => void;
const listeners = new Map<string, Set<Handler>>();

export async function listen(event: string, handler: Handler) {
  const set = listeners.get(event) ?? new Set<Handler>();
  listeners.set(event, set);
  set.add(handler);
  return () => void set.delete(handler);
}

/** What the backend would send: the fixtures emit `shift-changed` after a command changed the shift */
export function emit(event: string, payload: unknown) {
  listeners.get(event)?.forEach((handler) => handler({ payload }));
}

const off = () => {};
const appWindow = new Proxy(
  {},
  {
    get: (_, name) =>
      name === "isFullscreen" || name === "isMaximized"
        ? async () => false
        : async () => off,
  },
);
export const getCurrentWindow = () => appWindow;

export const getVersion = async () => "0.3.0";
export const homeDir = async () => "/Users/ada";
export const join = async (...parts: string[]) => parts.join("/");

// plugin-dialog, plugin-process, plugin-log
export const message = async () => {};
export const exit = async () => {};
export const error = async () => {};
export const info = async () => {};
