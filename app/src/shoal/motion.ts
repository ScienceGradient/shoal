import { flushSync } from "react-dom";
import { motionReduced } from "./prefs";

// Entry animations, only while the window is on screen. A hidden window (minimised, or on another desktop) does
// not advance CSS animations, so content that enters from transparent would stay transparent.

export function enter(className = "shoal-enter"): string {
  return typeof document !== "undefined" &&
    document.visibilityState === "visible"
    ? className
    : "";
}

/**
 * Moves between the control panel and a session as one screen growing out of its pane, and back into it: the
 * View Transitions API morphs what carries the same name (`paneName`) on both. Where the webview has no such API,
 * or motion is reduced, the move is plain.
 */
export function zoom(update: () => void) {
  const start = (
    document as Document & {
      startViewTransition?: (next: () => void) => unknown;
    }
  ).startViewTransition;
  if (!start || motionReduced()) return update();
  start.call(document, () => flushSync(update));
}

/** The name a session's screen carries on the panel and its terminal on its page */
export const paneName = (id: string) =>
  `pane-${id.replace(/[^a-zA-Z0-9_-]/g, "")}`;
