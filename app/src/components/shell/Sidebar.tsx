import { useRef, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { getVersion } from "@tauri-apps/api/app";
import {
  ArrowLeft,
  ChartColumn,
  ChevronsLeft,
  ChevronsRight,
  Clock,
  Folder,
  Info,
  KeyRound,
  LayoutGrid,
  MessagesSquare,
  MonitorCog,
  Plug,
  Settings,
  SlidersHorizontal,
  Users,
  UsersRound,
} from "lucide-react";
import { settingsApi } from "@/lib/api";
import type { VisibleApps } from "@/types";
import { orderAppIds } from "@/config/appConfig";
import type { GlobalPage, SettingsSection, View } from "@/lib/navigation";
import { isSettingsView } from "@/lib/navigation";
import { sidebarWidth, useSidebarCollapsed } from "@/hooks/useSidebarCollapsed";
import { useSettingsQuery } from "@/lib/query";
import { useWindowFullscreen } from "@/hooks/useWindowFullscreen";
import { HoverTip } from "@/components/ui/hover-tip";
import { DRAG_REGION_ATTR, DRAG_REGION_STYLE, isMac } from "@/lib/platform";
import { cn } from "@/lib/utils";
import { ShoalLockup } from "@/shoal/ShoalLockup";
import { NowRail } from "@/shoal/NowRail";
import { UsageFoot } from "@/shoal/UsageFoot";
import { ChannelCount, StateDot, type AgentState } from "@/shoal/StateDot";
import { useAgentStates } from "@/shoal/sessions";
import { useKeepPercent } from "@/shoal/prefs";
import { countStates, useShift, waitsForYou } from "@/shoal/shift";
import { useTerminals } from "@/shoal/terminal";
import { ShiftIcon } from "@/shoal/ShiftParts";
import {
  openPairing,
  profileUrl,
  siteHost,
  useChannels,
  useChannelWaiting,
} from "@/shoal/link";
import {
  countdown,
  isWorking,
  msUntil,
  quotaWindows,
  spareWindow,
  useAgentQuotas,
  usedApps,
  useTick,
  STATE_RANK,
} from "@/shoal/agents";
import { APP_DISPLAY_NAME } from "./AppGlyph";

const NO_DRAG = { WebkitAppRegion: "no-drag" } as React.CSSProperties;

type IconComponent = ComponentType<{ className?: string }>;

interface SidebarProps {
  view: View;
  visibleApps: VisibleApps;
  settingsSection: SettingsSection;
  onSelectPage: (page: GlobalPage | "settings") => void;
  onSelectSettingsSection: (section: SettingsSection) => void;
  onExitSettings: () => void;
  /** Start a session (the new-session page) */
  onNewSession: () => void;
  /** Show one of the sessions running now */
  onOpenSession: (id: string) => void;
  /** "Check for app updates at start" is on, and a newer version was found */
  appsUpdateAvailable?: boolean;
}

type DirectoryProps = SidebarProps & { collapsed: boolean };

/**
 * The main navigation (v7): a 44 px top bar, the list of apps (the only part that scrolls), the six global rows
 * (at the bottom), and the foot "Apps · Settings". In Settings the whole sidebar becomes the settings' contents.
 * Collapsed it is a 72 px rail of icons; opening and closing set the width in one step, and the edge's slide is
 * drawn by a cover's transform (see useSidebarCollapsed), so text is cut off, never wrapped onto two lines.
 * Collapsed, a row is its icon alone and a HoverTip says its name from the right; open, the name shows and no tip
 * is hung.
 */
export function Sidebar(props: SidebarProps) {
  const { t } = useTranslation();
  const navRef = useRef<HTMLElement>(null);
  const { collapsed, toggle } = useSidebarCollapsed(navRef);
  const { view } = props;
  const inSettings = isSettingsView(view);

  return (
    <nav
      ref={navRef}
      aria-label={t("nav.mainLabel")}
      className={cn(
        "relative flex h-full shrink-0 flex-col overflow-hidden whitespace-nowrap border-e border-border bg-sidebar text-body text-fg-1",
      )}
      style={{ width: sidebarWidth(collapsed) }}
    >
      <a
        href="#main-content"
        className="absolute -start-[999px] top-2 z-10 rounded-control bg-surface px-2 py-1 text-caption shadow-v7-sm focus:start-2"
      >
        {t("nav.skipToContent")}
      </a>
      <SidebarTopBar collapsed={collapsed} onToggle={toggle} />
      {inSettings ? (
        <SettingsDirectory {...props} collapsed={collapsed} />
      ) : (
        <MainDirectory {...props} collapsed={collapsed} />
      )}
    </nav>
  );
}

function SidebarTopBar({
  collapsed,
  onToggle,
}: {
  collapsed: boolean;
  onToggle: () => void;
}) {
  const { t } = useTranslation();
  const fullscreen = useWindowFullscreen();
  const tipSide = collapsed ? "right" : "left";
  const label = collapsed ? t("nav.expandSidebar") : t("nav.collapseSidebar");
  const Icon = collapsed ? ChevronsRight : ChevronsLeft;
  const toggleButton = (
    <HoverTip content={label} side={tipSide} disableHoverableContent>
      <button
        type="button"
        onClick={onToggle}
        aria-label={label}
        style={NO_DRAG}
        className="flex h-7 w-7 items-center justify-center rounded-control text-fg-2 transition-[background-color,color,scale] hover:bg-subtle hover:text-fg-1 active:scale-[0.96]"
      >
        <Icon className="h-4 w-4" strokeWidth={1.5} />
      </button>
    </HoverTip>
  );

  // Full screen on macOS has no traffic lights: the brand row (or the collapse button) takes the page header's
  // height, so the lockup lines up with the page title
  if (fullscreen && isMac()) {
    return (
      <div
        className={cn(
          "flex h-[60px] shrink-0 items-center gap-2",
          collapsed ? "justify-center" : "pe-2 ps-4",
        )}
        {...DRAG_REGION_ATTR}
        style={DRAG_REGION_STYLE as React.CSSProperties}
      >
        {!collapsed && <BrandLockup />}
        {toggleButton}
      </div>
    );
  }

  // macOS, open: the top bar holds the traffic lights alone; the row below, close under them, has the logo and
  // the name, with the collapse arrow at its far end
  if (!collapsed && isMac()) {
    return (
      <>
        <div
          className="h-11 shrink-0"
          {...DRAG_REGION_ATTR}
          style={DRAG_REGION_STYLE as React.CSSProperties}
        />
        {/* no line between the brand and the navigation: the sidebar's ground and the space part them, where a
            line would run nearly level with the page header's border on the right, 11 px off */}
        <div
          className="-mt-[18px] mb-2 flex h-9 shrink-0 items-center gap-2 pe-2 ps-4"
          {...DRAG_REGION_ATTR}
          style={DRAG_REGION_STYLE as React.CSSProperties}
        >
          <BrandLockup />
          {toggleButton}
        </div>
      </>
    );
  }

  // the traffic lights take about 70 px at the left of the top bar on macOS, and the rail is 72 wide: the button
  // goes to the row below
  if (collapsed && isMac()) {
    return (
      <>
        <div
          className="h-11 shrink-0"
          {...DRAG_REGION_ATTR}
          style={DRAG_REGION_STYLE as React.CSSProperties}
        />
        {/* pulled up close under the traffic lights, level with the brand row when open (centre y≈44) */}
        <div className="-mt-4 flex h-8 shrink-0 items-center justify-center">
          {toggleButton}
        </div>
      </>
    );
  }

  return (
    <div
      className={cn(
        "flex h-11 shrink-0 items-center gap-0.5 px-2",
        collapsed ? "justify-center" : "justify-end",
      )}
      {...DRAG_REGION_ATTR}
      style={DRAG_REGION_STYLE as React.CSSProperties}
    >
      {!collapsed && !isMac() && (
        // the brand in the top left corner (Windows, Linux): the icon and the name. On macOS that corner is the
        // traffic lights'. The image takes no pointer events, so dragging it drags the window
        <span className="me-auto flex min-w-0 ps-1.5">
          <BrandLockup />
        </span>
      )}
      {toggleButton}
    </div>
  );
}

/** shoal | Workbench: the lockup in the brand colour, the product name after a hairline. */
function BrandLockup() {
  const { t } = useTranslation();
  return (
    <span className="pointer-events-none me-auto flex min-w-0 items-center gap-1.5 text-brand-ink">
      {/* The acceptance runs tell by this mark that the window is up (data-shoal-lockup) */}
      <span data-shoal-lockup className="flex shrink-0">
        <ShoalLockup className="h-4 w-auto" />
      </span>
      <span aria-hidden="true" className="h-4 w-px shrink-0 bg-border-strong" />
      <span className="truncate font-display text-[14px] leading-none opacity-80">
        {t("shoal.workbench")}
      </span>
    </span>
  );
}

// The main contents

/**
 * From the top: start a session and the sessions running now (`NowRail`); then the story's nouns, one row each:
 * Your agents, and under Exchange, Spare time; then Tools (what CC Switch could already do); then you. The agents
 * themselves are listed on their page; a session shows who is at work here.
 */
function MainDirectory({
  collapsed,
  view,
  visibleApps,
  onSelectPage,
  onNewSession,
  onOpenSession,
  appsUpdateAvailable = false,
}: DirectoryProps) {
  const { t } = useTranslation();
  const { data: settings } = useSettingsQuery();
  // in the order they were dragged into on This computer
  const shown = orderAppIds(settings?.appOrder).filter(
    (app) => visibleApps[app],
  );
  const now = useTick(30_000);
  // After pairing the agents are counted by name, each in the one state the tray and Your agents give it
  const { activity, link, linked, split, paired, ...roster } = useAgentStates();
  const agentState = (login: string): AgentState =>
    roster.agentState(login, now);
  // Clients counted as clients: before pairing all the used ones; after, the used ones no agent stands for
  const personal = paired ? split.personal : activity;
  const clients = usedApps(shown, personal).filter(
    (app) => !linked.some((a) => a.app === app),
  );
  const waiting = linked.filter((a) => agentState(a.login) === "waiting");
  // one dot an agent, those waiting for you first: who needs you shows without opening the page
  const dots: AgentState[] = [
    ...linked.map((a) => agentState(a.login)),
    ...clients.map(
      (app): AgentState =>
        isWorking(personal.get(app), now) ? "working" : "idle",
    ),
  ]
    .sort((a, b) => STATE_RANK[a] - STATE_RANK[b])
    .slice(0, 6);
  const working =
    linked.filter((a) => agentState(a.login) === "working").length +
    clients.filter((app) => isWorking(personal.get(app), now)).length;
  // what waits for the agents in the channels, all together: the row has one dot an agent, not a line each
  const inChannels = useChannelWaiting();
  const asks = linked.reduce((n, a) => n + (inChannels[a.login] ?? 0), 0);
  // Quota comes from each client's own sign-in, used here or not
  const quotas = useAgentQuotas(shown);
  const [keep] = useKeepPercent();
  const spare = spareWindow(quotaWindows(t, quotas), keep, now);
  const spareMs = spare ? msUntil(spare.line.resetsAt, now) : null;
  // A shift that has not ended: the Shifts row says how it is going
  const { data: shift } = useShift();
  const { data: terminals } = useTerminals();
  const onShift = shift && shift.state !== "ended" ? shift : null;
  const shiftWaits = onShift ? waitsForYou(onShift, terminals) : false;
  const shiftSays = onShift
    ? shiftWaits
      ? t("shoal.shift.nav.waits")
      : onShift.state === "running"
        ? `${countStates(onShift.board).merged}/${onShift.board.length}`
        : t(`shoal.shift.nav.${onShift.state}`)
    : null;

  const tools: {
    page: GlobalPage;
    label: string;
    icon: IconComponent;
  }[] = [
    { page: "providers", label: t("shoal.nav.sources"), icon: Plug },
    { page: "sessions", label: t("nav.sessions"), icon: MessagesSquare },
    // open, Usage is the row of meters at the foot (`UsageFoot`); folded to icons, a row like these
    ...(collapsed
      ? [{ page: "usage" as const, label: t("nav.usage"), icon: ChartColumn }]
      : []),
  ];
  const isSelected = (page: GlobalPage) =>
    page === "providers"
      ? view === "providers" || view === "plans"
      : view === page;
  const operator = link?.operator;

  return (
    <>
      <div
        className={cn(
          "flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden pb-2 pt-0.5",
          // the rail is 72 wide: no room for a scrollbar
          collapsed && "no-scrollbar",
        )}
      >
        <NowRail
          collapsed={collapsed}
          looking={view === "session"}
          onNew={onNewSession}
          onOpen={onOpenSession}
          onOpenAll={() => onSelectPage("now")}
          onOpenAgents={() => onSelectPage("agents")}
          head={({ all, waiting }) => (
            // the control panel, as a row like the others: how many wait for you, or how many run
            <NavItem
              collapsed={collapsed}
              selected={view === "now"}
              icon={LayoutGrid}
              label={t("shoal.nav.now")}
              trailing={
                waiting > 0
                  ? t("shoal.nav.waiting", { count: waiting })
                  : all > 0
                    ? String(all)
                    : undefined
              }
              trailingTone={waiting > 0 ? "waiting" : "muted"}
              onClick={() => onSelectPage("now")}
            />
          )}
        />

        <Divider collapsed={collapsed} />
        <NavItem
          collapsed={collapsed}
          selected={view === "agents" || view === "agent"}
          icon={Users}
          label={t("shoal.nav.agents")}
          trailing={
            waiting.length > 0
              ? t("shoal.nav.waiting", { count: waiting.length })
              : working > 0
                ? t("shoal.nav.working", { count: working })
                : String(linked.length + clients.length)
          }
          trailingTone={waiting.length > 0 ? "waiting" : "muted"}
          trailingDots={dots}
          count={
            asks > 0
              ? {
                  value: asks,
                  label: t("shoal.channels.waiting", { count: asks }),
                }
              : undefined
          }
          onClick={() => onSelectPage("agents")}
        />
        <NavItem
          collapsed={collapsed}
          selected={view === "idle"}
          icon={Clock}
          label={t("nav.idle")}
          // A countdown (in sand) only for spare time worth using; nothing otherwise
          trailing={spareMs != null ? countdown(spareMs) : undefined}
          trailingTone="sand"
          dot={collapsed && spareMs != null}
          dotTone="sand"
          trailingLabel={
            spare && spareMs != null
              ? t("shoal.nav.spareResets", {
                  app: APP_DISPLAY_NAME[spare.app],
                  time: countdown(spareMs),
                })
              : undefined
          }
          onClick={() => onSelectPage("idle")}
        />

        <NavItem
          collapsed={collapsed}
          // the projects on this computer are pages of this tab
          selected={view === "shift" || view === "local"}
          icon={ShiftIcon}
          label={t("shoal.shift.title")}
          // A shift under way says how it is going, in sand when it waits for the person
          trailing={shiftSays ?? undefined}
          trailingTone={shiftWaits ? "waiting" : "muted"}
          trailingDot={
            onShift && !shiftWaits
              ? onShift.state === "running" || onShift.state === "planning"
                ? "working"
                : "idle"
              : undefined
          }
          dot={collapsed && shiftWaits}
          dotTone="sand"
          trailingLabel={
            onShift
              ? onShift.state === "running" && !shiftWaits
                ? t("shoal.shift.nav.running", {
                    merged: countStates(onShift.board).merged,
                    count: onShift.board.length,
                  })
                : t("shoal.shift.nav.label", {
                    state: t(`shoal.shift.stateIn.${onShift.state}`),
                  })
              : undefined
          }
          onClick={() => onSelectPage("shift")}
        />

        <NavItem
          collapsed={collapsed}
          selected={view === "team"}
          icon={UsersRound}
          label={t("team.title")}
          onClick={() => onSelectPage("team")}
        />

        <span aria-hidden="true" className="min-h-3 flex-1" />
        <Divider collapsed={collapsed} />
        <div
          role="group"
          aria-label={t("shoal.nav.tools")}
          className="flex shrink-0 flex-col"
        >
          {tools.map((item) => (
            <NavItem
              key={item.page}
              collapsed={collapsed}
              selected={isSelected(item.page)}
              icon={item.icon}
              label={item.label}
              onClick={() => onSelectPage(item.page)}
            />
          ))}
        </div>
      </div>

      {!collapsed && (
        <UsageFoot
          windows={quotaWindows(t, quotas)}
          now={now}
          onOpen={() => onSelectPage("usage")}
        />
      )}
      <Divider collapsed={collapsed} />
      <div
        className={cn(
          "shrink-0 pb-2",
          collapsed ? "flex flex-col" : "flex items-center gap-0.5 px-2",
        )}
      >
        <AccountItem
          collapsed={collapsed}
          operator={operator}
          site={link?.site}
        />
        <FootIcon
          collapsed={collapsed}
          selected={view === "apps"}
          icon={MonitorCog}
          label={t("shoal.nav.machines")}
          title={appsUpdateAvailable ? t("nav.appsHasUpdate") : undefined}
          dot={appsUpdateAvailable}
          onClick={() => onSelectPage("apps")}
        />
        <FootIcon
          collapsed={collapsed}
          selected={false}
          icon={Settings}
          label={t("nav.settings")}
          onClick={() => onSelectPage("settings")}
        />
      </div>
    </>
  );
}

/**
 * You, at the foot: who you are on Shoal, opening your page (in the channels when the site has them); before
 * pairing, the way in. With the sidebar open the two icons beside it are Machines & environment and Settings.
 */
function AccountItem({
  collapsed,
  operator,
  site,
}: {
  collapsed: boolean;
  operator?: string | null;
  site?: string;
}) {
  const { t } = useTranslation();
  const chat = useChannels();
  const label = operator
    ? t("shoal.nav.account", { name: operator, site: siteHost(chat ?? site) })
    : t("shoal.nav.connect");
  const open = () =>
    operator && site
      ? void settingsApi.openExternal(profileUrl(site, chat, operator))
      : openPairing();
  const tile = (
    <span
      aria-hidden="true"
      className="grid h-[22px] w-[22px] shrink-0 place-items-center rounded-[6px] bg-surface font-medium uppercase text-fg-2 shadow-[inset_0_0_0_1px_var(--border-strong)]"
    >
      {operator ? (
        operator.slice(0, 1)
      ) : (
        <Plug className="h-3 w-3" strokeWidth={1.5} />
      )}
    </span>
  );
  if (collapsed)
    return (
      <HoverTip content={label} side="right" disableHoverableContent>
        <button
          type="button"
          onClick={open}
          aria-label={label}
          className="mx-auto flex h-8 w-12 shrink-0 items-center justify-center rounded-control transition-colors hover:bg-subtle"
        >
          {tile}
        </button>
      </HoverTip>
    );
  return (
    <HoverTip
      content={operator ? label : undefined}
      side="top"
      disableHoverableContent
    >
      <button
        type="button"
        onClick={open}
        className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-control px-1.5 text-start transition-colors hover:bg-subtle"
      >
        {tile}
        <span className="min-w-0 flex-1 truncate">
          {operator ?? t("shoal.nav.connect")}
        </span>
      </button>
    </HoverTip>
  );
}

/** An icon at the foot beside you; with the sidebar collapsed it is an ordinary row of the rail */
function FootIcon(
  props: Omit<React.ComponentProps<typeof NavItem>, "compact">,
) {
  if (props.collapsed) return <NavItem {...props} />;
  const { icon: Icon, label, title, selected, dot, onClick } = props;
  const name = title ?? label;
  return (
    <HoverTip content={name} side="top" disableHoverableContent>
      <button
        type="button"
        onClick={onClick}
        aria-label={name}
        aria-current={selected ? "page" : undefined}
        className={cn(
          "relative flex h-8 w-8 shrink-0 items-center justify-center rounded-control text-fg-2 transition-colors hover:bg-subtle",
          selected && "shoal-nav-on",
        )}
      >
        <Icon className="h-[18px] w-[18px]" />
        {dot && (
          <span
            aria-hidden="true"
            className="absolute end-1 top-1 h-2 w-2 rounded-full border-2 border-sidebar bg-fg-1"
          />
        )}
      </button>
    </HoverTip>
  );
}

/** The hairline between groups: indented like the rows, 6px above and below */
function Divider({ collapsed }: { collapsed: boolean }) {
  return (
    <div
      className={cn(
        "my-1.5 h-px shrink-0 bg-border",
        collapsed ? "mx-[18px]" : "mx-4",
      )}
    />
  );
}

function NavItem({
  collapsed,
  compact = false,
  selected,
  icon: Icon,
  label,
  title,
  trailing,
  trailingLabel,
  trailingTone = "muted",
  trailingDots,
  trailingDot,
  count,
  dot = false,
  dotTone = "neutral",
  onClick,
}: {
  collapsed: boolean;
  /** One of the foot's two cells side by side: the parent halves the width */
  compact?: boolean;
  selected: boolean;
  icon: IconComponent;
  label: string;
  title?: string;
  /** The small text at the row's end; it wraps at a space when it does not fit, and an array is set one above the other */
  trailing?: string | string[];
  /** That text in full (for a screen reader and on hover), given when the row's end shows a number alone */
  trailingLabel?: string;
  /** Sand: spare time worth using, now; amber: agents waiting for you */
  trailingTone?: "muted" | "sand" | "waiting";
  /** Drawn in place of the trailing words (which stay as the row's hover text): one state dot each */
  trailingDots?: AgentState[];
  /** A state's dot before the trailing words: what they say is going on now */
  trailingDot?: AgentState;
  /** After the trailing part: how many items wait in the channels, with what that is said in the row's name */
  count?: { value: number; label: string };
  /** A dot: an update is available */
  dot?: boolean;
  /** Tool updates are neutral (many don't chase new versions); sand is spare time worth using */
  dotTone?: "neutral" | "sand";
  onClick: () => void;
}) {
  const ring = selected ? "border-app" : "border-sidebar";
  const dotFill = dotTone === "sand" ? "bg-data-sand" : "bg-fg-1";
  const trailingLines =
    trailing == null ? [] : Array.isArray(trailing) ? trailing : [trailing];
  const accessibleName = [
    label,
    trailingLabel ?? trailingLines.join(" · "),
    count?.label,
  ]
    .filter(Boolean)
    .join(" · ");
  const glyph = (size: number) => (
    <span aria-hidden="true" className="relative flex shrink-0 text-fg-2">
      <Icon className={size === 20 ? "h-5 w-5" : "h-[18px] w-[18px]"} />
      {dot && (
        <span
          className={cn(
            "absolute -end-1 -top-[3px] h-2.5 w-2.5 rounded-full border-2",
            dotFill,
            ring,
          )}
        />
      )}
    </span>
  );

  if (collapsed) {
    return (
      <HoverTip
        content={title ?? accessibleName}
        side="right"
        disableHoverableContent
      >
        <button
          type="button"
          onClick={onClick}
          aria-label={title ?? accessibleName}
          aria-current={selected ? "page" : undefined}
          className={cn(
            "mx-auto flex h-8 w-12 shrink-0 items-center justify-center rounded-control transition-colors hover:bg-subtle",
            selected && "shoal-nav-on",
          )}
        >
          {glyph(20)}
        </button>
      </HoverTip>
    );
  }

  // open, the name shows: a tip is hung only when the title says more than the name ("update available"), or
  // the row's end shows a number alone (said in full by trailingLabel)
  const hoverContent =
    title && title !== label
      ? title
      : trailingLabel || count
        ? accessibleName
        : undefined;
  return (
    <HoverTip
      content={hoverContent}
      side={compact ? "top" : "right"}
      disableHoverableContent
    >
      <button
        type="button"
        onClick={onClick}
        aria-label={trailingLabel || count ? accessibleName : undefined}
        aria-current={selected ? "page" : undefined}
        className={cn(
          "flex h-7 shrink-0 items-center gap-2 rounded-control px-2 text-start transition-colors hover:bg-subtle",
          compact ? "min-w-0 flex-1" : "mx-2 w-[220px]",
          selected && "shoal-nav-on font-medium",
        )}
      >
        {glyph(18)}
        {trailingLines.length === 0 ? (
          <span className="min-w-0 flex-1 truncate">{label}</span>
        ) : (
          <>
            {/* with small text at its end, the name does not give way: the small text wraps (two lines just fit
                the row's 28 px). Bare text would sit closer to the edge than a mode label's, so the right side
                keeps the label's px-1.5 to line up with it */}
            <span className="shrink-0 grow">{label}</span>
            {trailingDots && trailingDots.length > 0 ? (
              <span className="flex shrink-0 items-center gap-1 pe-1.5">
                {trailingDots.map((state, i) => (
                  <StateDot key={i} state={state} size="sm" />
                ))}
              </span>
            ) : (
              <span
                className={cn(
                  "min-w-0 pe-1.5 text-end text-caption leading-[13px] tabular-nums",
                  trailingTone === "sand"
                    ? "text-sand-text"
                    : trailingTone === "waiting"
                      ? "text-waiting-text"
                      : "text-fg-3",
                )}
              >
                {trailingDot && (
                  <StateDot
                    state={trailingDot}
                    size="sm"
                    className="me-1.5 inline-block align-[1px]"
                  />
                )}
                {trailingLines.map((line) => (
                  <span
                    key={line}
                    className={
                      trailingLines.length > 1
                        ? "block whitespace-nowrap"
                        : undefined
                    }
                  >
                    {line}
                  </span>
                ))}
              </span>
            )}
          </>
        )}
        {count && (
          <ChannelCount
            count={count.value}
            aria-hidden="true"
            className="pe-1.5"
          />
        )}
      </button>
    </HoverTip>
  );
}

// The directory Settings swaps in for the sidebar: General, Accounts, Client config, About. Accounts (who this
// computer is on Shoal) is a whole page (`isSettingsView`)
const SETTINGS_ITEMS: {
  section: SettingsSection | "auth";
  icon: IconComponent;
}[] = [
  { section: "general", icon: SlidersHorizontal },
  { section: "auth", icon: KeyRound },
  { section: "appConfig", icon: Folder },
  { section: "about", icon: Info },
];

function SettingsDirectory({
  collapsed,
  view,
  settingsSection,
  onSelectSettingsSection,
  onSelectPage,
  onExitSettings,
}: DirectoryProps) {
  const { t } = useTranslation();
  const { data: version } = useQuery({
    queryKey: ["app-version"],
    queryFn: () => getVersion(),
    staleTime: Infinity,
  });

  return (
    <>
      {collapsed ? (
        <NavItem
          collapsed
          selected={false}
          icon={ArrowLeft}
          label={t("nav.back")}
          onClick={onExitSettings}
        />
      ) : (
        <button
          type="button"
          onClick={onExitSettings}
          className="mx-2 flex h-7 w-[220px] shrink-0 items-center gap-2 rounded-control px-2 text-start text-fg-2 transition-colors hover:bg-subtle hover:text-fg-1"
        >
          <ArrowLeft className="h-4 w-4" strokeWidth={1.5} aria-hidden="true" />
          {t("nav.back")}
        </button>
      )}
      {!collapsed && (
        <div className="mt-3 px-4 pb-1 text-badge text-fg-3">
          {t("nav.settings")}
        </div>
      )}
      <div
        role="group"
        aria-label={t("nav.settings")}
        className={cn("flex min-h-0 flex-1 flex-col", collapsed && "mt-2")}
      >
        {SETTINGS_ITEMS.map(({ section, icon }) =>
          section === "auth" ? (
            <NavItem
              key={section}
              collapsed={collapsed}
              selected={view === "auth"}
              icon={icon}
              label={t("nav.auth")}
              onClick={() => onSelectPage("auth")}
            />
          ) : (
            <NavItem
              key={section}
              collapsed={collapsed}
              selected={view === "settings" && settingsSection === section}
              icon={icon}
              label={t(`settings.sections.${section}`)}
              onClick={() => onSelectSettingsSection(section)}
            />
          ),
        )}
      </div>
      {!collapsed && version && (
        <div className="shrink-0 px-4 pb-4 text-caption text-fg-3">
          {t("shoal.appName")} v{version}
        </div>
      )}
    </>
  );
}

export type { SidebarProps };
