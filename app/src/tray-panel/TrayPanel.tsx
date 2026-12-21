import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { listen } from "@tauri-apps/api/event";
import { useQueryClient } from "@tanstack/react-query";
import i18n from "i18next";
import { AtSign, Clock, ExternalLink, Power, Settings } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  CHANGED_EVENT,
  SHOW_EVENT,
  trayPanelApi,
  type PanelPlacement,
  type TrayPanelState,
} from "./api";
import { usePanelTheme } from "./usePanelTheme";
import { UsageTab } from "./UsageTab";
import { ShiftLine } from "./ShiftLine";
import { useTranslation } from "react-i18next";
import {
  countdown,
  isWorking,
  sessionsQuery,
  STATE_RANK,
  useTick,
} from "@/shoal/agents";
import { agentsNowKey } from "@/shoal/link";
import {
  agentWord,
  sessionsOf,
  sessionTitle,
  useAgentStates,
} from "@/shoal/sessions";
import { StateDot, type AgentState } from "@/shoal/StateDot";
import { Ask } from "@/shoal/SessionTile";
import type { AgentNow, TerminalInfo } from "@/lib/api/shoal";

type Tab = "config" | "usage";
const TAB_KEY = "shoal-workbench-tray-tab";
/** The key the main window saves the language under */
const LANGUAGE_KEY = "language";
const MAIN_MAX_HEIGHT = 620;
/** With a fixed canvas, the window's greatest height during one showing */
const CANVAS_MAX_HEIGHT = 760;
/** The clear margin around a floating card, for its shadow (the system's window shadow is off) */
const SHADOW_MARGIN = 16;

const ROW_HOVER = "hover:bg-black/[0.06] dark:hover:bg-white/[0.08]";
const FOCUS_RING =
  "outline-none focus-visible:ring-2 focus-visible:ring-blue-500/60";

function readTab(): Tab {
  try {
    return window.localStorage.getItem(TAB_KEY) === "usage"
      ? "usage"
      : "config";
  } catch {
    return "config";
  }
}

function syncLanguage() {
  try {
    const language = window.localStorage.getItem(LANGUAGE_KEY);
    if (language && language !== i18n.language) {
      void i18n.changeLanguage(language);
    }
  } catch {
    // not readable: the language stays
  }
}

/** A floating window's vertical range, from the edge the icon is on. */
function floatingCanvas(p: PanelPlacement, maxHeight = CANVAS_MAX_HEIGHT) {
  return p.edge === "top"
    ? { top: 0, bottom: Math.min(p.boundsBottom, maxHeight) }
    : { top: Math.max(p.boundsTop, -maxHeight), bottom: 0 };
}

/**
 * One row of Now in the tray: an agent, or a session of your own running in the app. Waiting for you is amber, with
 * how long; under it, what its session asks leave for, with Allow and Deny, when that question can be answered here.
 */
function NowRow({
  label,
  state,
  reason,
  since,
  asks,
  now,
  onOpen,
}: {
  label: string;
  /** As every list has it (`agentStateOf`) */
  state: AgentState;
  /** For one that waits: what for, and since when, when its kit's mark says */
  reason?: AgentNow["reason"];
  since?: number | null;
  /** Its session in the app */
  asks?: TerminalInfo;
  now: number;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const waiting = state === "waiting";
  const text = waiting
    ? t(
        reason === "permission"
          ? "shoal.agents.waitingPermission"
          : reason === "input"
            ? "shoal.agents.waitingInput"
            : "shoal.agents.waiting",
      )
    : t(state === "working" ? "shoal.agents.working" : "shoal.agents.idle");
  return (
    <div
      className={cn(
        "flex flex-col rounded-[10px]",
        waiting ? "bg-waiting-wash" : ROW_HOVER,
      )}
    >
      <button
        type="button"
        data-nav="agent"
        onClick={onOpen}
        className={cn(
          "flex items-center gap-2.5 rounded-[10px] px-2.5 py-1.5 text-left",
          FOCUS_RING,
        )}
      >
        <span className="flex h-4 w-4 shrink-0 items-center justify-center">
          <StateDot state={state} />
        </span>
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
          {label}
        </span>
        <span
          className={cn(
            "shrink-0 text-xs tabular-nums",
            waiting ? "font-medium text-waiting-text" : "text-muted-foreground",
          )}
        >
          {waiting && since
            ? `${text} · ${countdown(Math.max(0, now - since))}`
            : text}
        </span>
      </button>
      {asks && <Ask session={asks} className="pb-1.5 pe-2 ps-9" />}
    </div>
  );
}

function FooterButton({
  icon,
  text,
  onClick,
  className,
}: {
  icon: React.ReactNode;
  text: string;
  onClick: () => void;
  className?: string;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        "flex min-w-0 items-center gap-2.5 rounded-lg px-2.5 py-1.5 text-left text-[13px]",
        FOCUS_RING,
        ROW_HOVER,
        className,
      )}
    >
      <span className="flex h-5 w-5 shrink-0 items-center justify-center text-muted-foreground">
        {icon}
      </span>
      <span className="truncate">{text}</span>
    </button>
  );
}

/** The tray's panel: who waits for you and who works, spare time worth using, usage, and the way to the window or out. */
export function TrayPanel() {
  const [nativePlacement, setPlacement] = useState<PanelPlacement | null>(null);
  const [pixelRatio, setPixelRatio] = useState(window.devicePixelRatio || 1);
  // Windows' text size and WebView zoom can make CSS pixels differ from the screen's logical pixels.
  const coordinateScale =
    nativePlacement?.platform === "windows"
      ? pixelRatio / nativePlacement.scaleFactor
      : 1;
  const placement = useMemo(
    () =>
      nativePlacement && {
        ...nativePlacement,
        boundsTop: nativePlacement.boundsTop / coordinateScale,
        boundsBottom: nativePlacement.boundsBottom / coordinateScale,
        mainWidth: nativePlacement.mainWidth / coordinateScale,
        radius: nativePlacement.radius / coordinateScale,
      },
    [nativePlacement, coordinateScale],
  );
  const [state, setState] = useState<TrayPanelState | null>(null);
  const [tab, setTab] = useState<Tab>(readTab);
  const [shownCount, setShownCount] = useState(0);
  const theme = usePanelTheme(shownCount);
  const { t } = useTranslation();
  // Paired agents from the kit's marks in their workspaces, read again each time the panel shows; each one's state is
  // read with its workspace's sessions, as the sidebar and Your agents read it, waiting for you first. The sessions
  // in the app are the same ones the sidebar's Now lists: an agent's row reads its session there and opens it; a
  // session of your own is a row while it waits for you or works. The hidden panel's window stays alive: it does not
  // poll in the background, and reads again when shown (not within a minute of the last read)
  const {
    activity,
    marks = [],
    list,
    agentState,
  } = useAgentStates({ poll: false, marks: true });
  const now = useTick(30_000);
  const queryClient = useQueryClient();
  const nowRows = useMemo(() => {
    return [
      ...marks.map((mark) => {
        const inApp = sessionsOf(list, { login: mark.login })[0];
        return {
          key: mark.login,
          label: mark.login,
          state: agentState(mark.login, now),
          reason: mark.reason,
          since: mark.since,
          asks: inApp,
          nav: inApp ? `nav:session:${inApp.id}` : `nav:agent:${mark.login}`,
        };
      }),
      ...list
        .filter((x) => x.endedAt == null && x.source?.kind !== "agent")
        .map((x) => ({
          key: x.id,
          label: sessionTitle(x),
          state: agentWord(x)!,
          reason: undefined,
          since: undefined,
          asks: x,
          nav: `nav:session:${x.id}`,
        }))
        .filter((row) => row.state !== "idle"),
    ].sort((a, b) => STATE_RANK[a.state] - STATE_RANK[b.state]);
  }, [marks, list, agentState, now]);
  const waitingCount = nowRows.filter((a) => a.state === "waiting").length;
  useEffect(() => {
    if (shownCount === 0) return;
    void queryClient.prefetchQuery(sessionsQuery);
    void queryClient.invalidateQueries({ queryKey: agentsNowKey });
  }, [shownCount, queryClient]);

  const mainRef = useRef<HTMLDivElement>(null);
  const lastState = useRef("");
  const layoutFrame = useRef<number | undefined>(undefined);
  const lastLayout = useRef("");
  const placementRef = useRef(placement);
  placementRef.current = placement;

  useEffect(() => {
    const update = () => setPixelRatio(window.devicePixelRatio || 1);
    // Across screens the DPR may change after the show event, and a fixed canvas may not fire resize. Subscribing
    // again after each change keeps the next move or zoom noticed.
    const media = window.matchMedia?.(`(resolution: ${pixelRatio}dppx)`);
    media?.addEventListener("change", update);
    window.addEventListener("resize", update);
    update();
    return () => {
      media?.removeEventListener("change", update);
      window.removeEventListener("resize", update);
    };
  }, [pixelRatio]);

  const load = useCallback(async () => {
    try {
      const next = await trayPanelApi.state();
      // a quota refresh notifies several times in a row: the same content is not drawn again
      const key = JSON.stringify(next);
      if (key === lastState.current) return;
      lastState.current = key;
      setState(next);
    } catch (error) {
      console.error("[TrayPanel] Failed to read the tray panel's state", error);
    }
  }, []);

  // Each showing: the data first, then the layout, so what appears is new. Settings (currency, chart style) are read
  // again too: the panel's window is hidden, not destroyed, and does not hear the main window change them.
  const begin = useCallback(
    async (next: PanelPlacement) => {
      syncLanguage();
      await Promise.all([
        load(),
        queryClient.invalidateQueries({ queryKey: ["settings"] }),
      ]);
      lastLayout.current = "";
      setShownCount((count) => count + 1);
      setPixelRatio(window.devicePixelRatio || 1);
      setPlacement(next);
    },
    [load, queryClient],
  );

  useEffect(() => {
    let disposed = false;
    const offs: Array<() => void> = [];
    void (async () => {
      const offShow = await listen<PanelPlacement>(SHOW_EVENT, (event) => {
        void begin(event.payload);
      });
      const offChanged = await listen(CHANGED_EVENT, () => void load());
      if (disposed) {
        offShow();
        offChanged();
        return;
      }
      offs.push(offShow, offChanged);
      // the first time, the window is new and the event may have come before this listened
      const pending = await trayPanelApi.placement();
      if (pending && !disposed) void begin(pending);
    })();
    return () => {
      disposed = true;
      offs.forEach((off) => off());
    };
  }, [begin, load]);

  useEffect(() => {
    if (!placement) return;
    document.documentElement.dataset.glass = placement.glass;
    document.documentElement.dataset.layout = placement.layout;
  }, [placement]);

  const apps = state?.apps ?? [];
  // spare time is the backend's to find, by the rule the page and the notices share; here only how long is left
  const spare = state?.spare ?? null;
  const spareMs = spare ? new Date(spare.resetsAt).getTime() - now : 0;

  /**
   * Measures the card, works out where it sits in the window, and tells the backend, which places the window and the
   * glass. The DOM's style is set directly (not through state), so measuring and placing happen in one frame.
   */
  const relayout = useCallback(() => {
    const p = placementRef.current;
    const main = mainRef.current;
    if (!p || !main) return;
    const floating = p.layout === "floating";
    const windowsJoined = p.platform === "windows" && !floating;
    const fixedCanvas = floating || windowsJoined;

    const mainHeight = main.getBoundingClientRect().height;
    const mainTop = p.edge === "top" ? 0 : -mainHeight;
    let top = mainTop;
    let bottom = mainTop + mainHeight;
    let mainX = 0;
    let width = p.mainWidth;
    if (fixedCanvas) {
      // macOS and Windows keep the window's range fixed during one showing, so the WebView is not resized. On Windows
      // the native window region shows only the card; the rest lets clicks through.
      const canvas = floatingCanvas(p, CANVAS_MAX_HEIGHT / coordinateScale);
      top = canvas.top;
      bottom = canvas.bottom;
    }
    if (floating) {
      top -= SHADOW_MARGIN;
      bottom += SHADOW_MARGIN;
      mainX += SHADOW_MARGIN;
      width += SHADOW_MARGIN * 2;
    }

    main.style.left = `${mainX}px`;
    main.style.top = `${mainTop - top}px`;

    const layout = {
      seq: p.seq,
      width: width * coordinateScale,
      height: Math.ceil((bottom - top) * coordinateScale),
      offsetX: mainX * coordinateScale,
      offsetY: top * coordinateScale,
      cards: [
        {
          x: mainX * coordinateScale,
          y: (mainTop - top) * coordinateScale,
          width: p.mainWidth * coordinateScale,
          height: mainHeight * coordinateScale,
        },
      ],
      dark: theme.explicit,
    };
    const key = JSON.stringify(layout);
    if (key === lastLayout.current) return;
    const firstLayout = lastLayout.current === "";
    lastLayout.current = key;
    if (layoutFrame.current !== undefined) {
      window.cancelAnimationFrame(layoutFrame.current);
    }
    layoutFrame.current = undefined;
    if (windowsJoined && !firstLayout) {
      // the new rows are painted on the fixed canvas first, then the native region grows: no unpainted ground shows
      layoutFrame.current = window.requestAnimationFrame(() => {
        layoutFrame.current = window.requestAnimationFrame(() => {
          layoutFrame.current = undefined;
          void trayPanelApi.layout(layout);
        });
      });
    } else {
      void trayPanelApi.layout(layout);
    }
  }, [theme.explicit, coordinateScale]);

  useEffect(
    () => () => {
      if (layoutFrame.current !== undefined) {
        window.cancelAnimationFrame(layoutFrame.current);
      }
    },
    [],
  );

  useLayoutEffect(() => {
    relayout();
  });

  useEffect(() => {
    const observer = new ResizeObserver(() => relayout());
    if (mainRef.current) observer.observe(mainRef.current);
    return () => observer.disconnect();
  }, [relayout, placement]);

  const action = useCallback((id: string) => {
    void trayPanelApi.action(id);
  }, []);

  const changeTab = (next: Tab) => {
    setTab(next);
    try {
      window.localStorage.setItem(TAB_KEY, next);
    } catch {
      // not remembered: the panel works all the same
    }
  };

  // Keys: Esc hides the panel; ↑ ↓ move between the rows
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (event.key === "Escape") {
        event.preventDefault();
        void trayPanelApi.hide();
        return;
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      const items = Array.from(
        mainRef.current?.querySelectorAll<HTMLElement>(
          "[data-nav]:not([disabled])",
        ) ?? [],
      );
      if (items.length === 0) return;
      event.preventDefault();
      const index = items.indexOf(target as HTMLElement);
      const step = event.key === "ArrowDown" ? 1 : -1;
      const next =
        index < 0
          ? step > 0
            ? 0
            : items.length - 1
          : (index + step + items.length) % items.length;
      items[next]?.focus();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const mainMaxHeight = useMemo(() => {
    if (!placement) return MAIN_MAX_HEIGHT / coordinateScale;
    const room =
      placement.edge === "top" ? placement.boundsBottom : -placement.boundsTop;
    return Math.max(0, Math.min(MAIN_MAX_HEIGHT / coordinateScale, room));
  }, [placement, coordinateScale]);

  if (!state || !placement) return null;
  const { texts } = state;

  return (
    <div
      className="relative h-full w-full"
      data-platform={placement.platform}
      onMouseDown={(event) => {
        // a click on the clear area outside the card hides the panel
        if (event.target === event.currentTarget) void trayPanelApi.hide();
      }}
    >
      <div
        ref={mainRef}
        className="tp-card"
        style={{
          width: placement.mainWidth,
          maxHeight: mainMaxHeight,
          borderRadius: placement.radius,
        }}
      >
        <div className="flex shrink-0 items-center px-4 pb-2 pt-3">
          <span className="text-[15px] font-semibold">Shoal</span>
          <span className="ms-2 truncate text-xs text-muted-foreground">
            {waitingCount > 0 ? (
              // Paired: the agents, and how many wait for you, as the sidebar says it
              <span className="font-medium text-waiting-text">
                {t("shoal.nav.waiting", { count: waitingCount })}
              </span>
            ) : nowRows.length > 0 ? (
              t("shoal.agents.subtitle", {
                count: nowRows.length,
                working: nowRows.filter((a) => a.state === "working").length,
              })
            ) : (
              t("shoal.agents.subtitle", {
                // Same count as the main window: clients with sessions on this computer (Claude Desktop has none of
                // its own, it shares Claude Code's)
                count: apps.filter((app) => activity.has(app.app)).length,
                working: apps.filter((app) =>
                  isWorking(activity.get(app.app), now),
                ).length,
              })
            )}
          </span>
          <button
            type="button"
            title={texts.settings}
            aria-label={texts.settings}
            onClick={() => action("nav:settings:general")}
            className={cn(
              "ms-auto flex h-7 w-7 items-center justify-center rounded-md text-muted-foreground",
              FOCUS_RING,
              ROW_HOVER,
            )}
          >
            <Settings className="h-4 w-4" />
          </button>
        </div>

        <div className="shrink-0 px-3 pb-2">
          <div
            role="tablist"
            className="flex rounded-lg bg-black/[0.06] p-0.5 dark:bg-white/[0.08]"
          >
            {(["config", "usage"] as const).map((value) => (
              <button
                key={value}
                type="button"
                role="tab"
                aria-selected={tab === value}
                onClick={() => changeTab(value)}
                className={cn(
                  "flex-1 rounded-md py-1 text-xs font-medium transition-colors",
                  FOCUS_RING,
                  tab === value
                    ? "bg-white text-foreground shadow-sm dark:bg-white/[0.16]"
                    : "text-muted-foreground hover:text-foreground",
                )}
              >
                {value === "config" ? texts.configTab : texts.usageTab}
              </button>
            ))}
          </div>
        </div>

        <div className="tp-scroll min-h-0 flex-1" onScroll={() => relayout()}>
          {tab === "config" ? (
            <div className="flex flex-col gap-0.5 px-1.5 pb-1.5">
              {nowRows.map((row) => (
                <NowRow
                  key={row.key}
                  label={row.label}
                  state={row.state}
                  reason={row.reason}
                  since={row.since}
                  asks={row.asks}
                  now={now}
                  onOpen={() => action(row.nav)}
                />
              ))}
              <ShiftLine
                refreshKey={shownCount}
                focusRing={FOCUS_RING}
                onOpen={() => action("nav:page:shift")}
              />
              {(state?.teamUnread ?? 0) > 0 && (
                <button
                  type="button"
                  data-nav="team"
                  onClick={() => action("nav:page:team")}
                  className={cn(
                    "mb-0.5 flex items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-left hover:bg-subtle",
                    FOCUS_RING,
                  )}
                >
                  <AtSign className="h-4 w-4 shrink-0 text-waiting-text" />
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
                    {t("shoal.tray.team", { count: state?.teamUnread ?? 0 })}
                  </span>
                </button>
              )}
              {spare && spareMs > 0 && (
                <button
                  type="button"
                  data-nav="idle"
                  onClick={() => action("nav:page:idle")}
                  className={cn(
                    "shoal-sand-band mb-0.5 flex items-center gap-2.5 rounded-[10px] px-2.5 py-2 text-left",
                    FOCUS_RING,
                  )}
                >
                  <Clock className="h-4 w-4 shrink-0 text-sand-text" />
                  <span className="min-w-0 flex-1 truncate text-[13px] font-medium">
                    {t("shoal.tray.idle", {
                      app:
                        apps.find((app) => app.app === spare.app)?.name ??
                        spare.app,
                      left: spare.left,
                    })}
                  </span>
                  <span className="shrink-0 text-xs tabular-nums text-muted-foreground">
                    {countdown(spareMs)}
                  </span>
                </button>
              )}
            </div>
          ) : (
            <UsageTab refreshKey={shownCount} visible={tab === "usage"} />
          )}
        </div>

        <div className="flex shrink-0 border-t border-black/[0.08] px-1.5 py-1.5 dark:border-white/[0.08]">
          <FooterButton
            className="flex-1"
            icon={<ExternalLink className="h-4 w-4" />}
            text={texts.openMain}
            onClick={() => action("show_main")}
          />
          <FooterButton
            icon={<Power className="h-4 w-4" />}
            text={texts.quit}
            onClick={() => action("quit")}
          />
        </div>
      </div>
    </div>
  );
}
