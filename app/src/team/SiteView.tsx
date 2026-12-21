import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";

import { useTheme } from "@/components/theme-provider";
import { listen } from "@tauri-apps/api/event";

import { teamView, VIEW_EVENT, type ViewBounds, type ViewHeard, type ViewLook } from "@/lib/api/team";

import { Shore } from "./Shore";

/** Whether the pages were opened since the app started or last signed out: they keep their place while it is */
let opened = false;
/** The look the pages last took, so that coming back to the tab does not show them again for nothing */
let looked = "";
/** Whether the pages have loaded their first page: until then the app keeps them hidden, over the shore */
let loaded = false;

/**
 * Showing and hiding the pages, one after the other. The first showing makes them, which takes a moment: a hide
 * asked meanwhile waits for it instead of finding nothing to hide, and a second showing finds them made.
 */
let chain: Promise<unknown> = Promise.resolve();
function inTurn<T>(step: () => Promise<T>): Promise<T> {
  const run = chain.then(step, step);
  chain = run.catch(() => undefined);
  return run;
}

/** The pages went (the person signed out): the next time the tab shows, they open at its start again */
export function forgetView() {
  opened = false;
  looked = "";
  loaded = false;
}

/**
 * What of the app's own lies over the pages now: a dialog, a menu, a popover. The pages are a webview above the
 * app's page, so they would hide it; while one is open over their part of the window, they are hidden instead.
 */
const OVER = '[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-radix-popper-content-wrapper]';

function overlaps(a: DOMRect, b: DOMRect) {
  return a.left < b.right && b.left < a.right && a.top < b.bottom && b.top < a.bottom && b.width > 0 && b.height > 0;
}

function boundsOf(el: HTMLElement): ViewBounds {
  const r = el.getBoundingClientRect();
  return { x: r.left, y: r.top, width: r.width, height: r.height };
}

/**
 * The site's team space pages in the Team tab: a place in the page the app's webview of the site is laid over,
 * following it as the window and sidebar change, hidden while the tab is not showing or something of the app's is
 * over it. `start` is where the pages open the first time. They speak the app's language and take its theme, and
 * show again when either changes. While they are away (before they first appear, or under a dialog of the app's) the
 * place shows the shore of the site's community page instead of a blank.
 */
export function SiteView({ start, onError }: { start: string; onError: (message: string) => void }) {
  const { t, i18n } = useTranslation();
  const { theme } = useTheme();
  const look: ViewLook = { lang: i18n.language, theme };
  const lookRef = useRef(look);
  lookRef.current = look;
  const ref = useRef<HTMLDivElement>(null);
  const startRef = useRef(start);
  startRef.current = start;
  const errorRef = useRef(onError);
  errorRef.current = onError;
  const [away, setAway] = useState(true);
  const [ready, setReady] = useState(loaded);

  useEffect(() => {
    if (ready) return;
    const off = listen<ViewHeard>(VIEW_EVENT, ({ payload }) => {
      if (payload.kind === "page" && !payload.loading) {
        loaded = true;
        setReady(true);
      }
    });
    return () => {
      void off.then((f) => f());
    };
  }, [ready]);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    let alive = true;
    let shown = false;
    let frame = 0;
    const place = () => {
      frame = 0;
      if (!alive) return;
      const area = el.getBoundingClientRect();
      const covered = Array.from(document.querySelectorAll<HTMLElement>(OVER)).some(
        (o) => !el.contains(o) && overlaps(area, o.getBoundingClientRect()),
      );
      if (covered || area.width < 2 || area.height < 2) {
        if (shown) {
          shown = false;
          setAway(true);
          void inTurn(teamView.hide).catch(() => undefined);
        }
        return;
      }
      const bounds = boundsOf(el);
      if (!shown) {
        shown = true;
        const path = opened ? undefined : startRef.current;
        const look = lookRef.current;
        inTurn(() => teamView.show(bounds, look, path)).then(
          (first) => {
            opened = true;
            looked ||= JSON.stringify(look);
            if (first) {
              loaded = true;
              if (alive) setReady(true);
            }
            if (alive && shown) setAway(false);
          },
          (e) => {
            shown = false;
            errorRef.current(String((e as Error)?.message ?? e));
          },
        );
      } else {
        void teamView.bounds(bounds).catch(() => undefined);
      }
    };
    const soon = () => {
      if (!frame) frame = requestAnimationFrame(place);
    };
    place();
    const sized = new ResizeObserver(soon);
    sized.observe(el);
    sized.observe(document.body);
    const changed = new MutationObserver(soon);
    changed.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-state", "style", "class"] });
    window.addEventListener("resize", soon);
    return () => {
      alive = false;
      if (frame) cancelAnimationFrame(frame);
      sized.disconnect();
      changed.disconnect();
      window.removeEventListener("resize", soon);
      void inTurn(teamView.hide).catch(() => undefined);
    };
  }, []);

  useEffect(() => {
    const now = JSON.stringify(look);
    if (!opened || !looked || looked === now) return;
    looked = now;
    void teamView.look(look).catch(() => undefined);
  }, [look.lang, look.theme]);

  return (
    <div ref={ref} className="relative min-h-0 flex-1" data-testid="team-site-view">
      {(away || !ready) && <Shore label={ready ? undefined : t("team.opening")} />}
    </div>
  );
}
