import {
  Fragment,
  useEffect,
  useMemo,
  useState,
  type CSSProperties,
} from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { AlertTriangle, Check } from "lucide-react";
import type { AppId } from "@/lib/api";
import type { SubscriptionQuota } from "@/types/subscription";
import { settingsApi } from "@/lib/api";
import { useSettingsQuery } from "@/lib/query";
import { toast } from "@/lib/toast";
import { APP_DISPLAY_NAME } from "@/components/shell/AppGlyph";
import { Button } from "@/components/ui/button";
import {
  getLocaleFromLanguage,
  getResolvedLang,
} from "@/components/usage/format";
import { DRAG_REGION_ATTR, DRAG_REGION_STYLE } from "@/lib/platform";
import { cn } from "@/lib/utils";
import {
  QUOTA_APPS,
  quotaWindows,
  resetPhrase,
  spareWindow,
  useAgentActivityState,
  useAgentQuotasState,
  usedApps,
  useTick,
  type QuotaWindow,
} from "./agents";
import { FISH, FISH_BOX } from "./fish";
import { enter } from "./motion";
import {
  carriedAgents,
  continueWords,
  kitApp,
  kitClientName,
  useKitStatus,
} from "./kit";
import { openPairing, useShoalLink } from "./link";
import { useQuotaGaps, useQuotaInstalls } from "./QuotaGaps";
import { ShoalLockup } from "./ShoalLockup";
import { DEFAULT_KEEP } from "./prefs";
import hazeDawn from "./img/haze-dawn.jpg";
import hazeDusk from "./img/haze-dusk.jpg";

/**
 * The first-run page's parts: the column of words on the page's own ground, its title, its rows of facts, and the
 * sea beside it.
 *
 * The column takes a little over half of the smallest window, so the sea shows at every size.
 */
export const START_COLUMN =
  "flex min-w-0 flex-1 flex-col px-8 py-8 min-[960px]:px-12 md:max-w-[620px] md:flex-none md:basis-[58%]";
export const START_TITLE =
  "mt-7 font-display text-[32px] font-light leading-tight";
export const FACTS =
  "mt-5 max-w-[520px] divide-y divide-border border-y border-border";
export const FACT = "flex gap-3 py-3";

/** A title's clauses, each kept whole: where it does not fit on a line it breaks at its comma, never inside one. */
export function clauses(title: string) {
  return (title.match(/[^,，]+[,，]?\s*/g) ?? [title]).map((clause, i) => (
    <Fragment key={i}>
      <span className="inline-block">{clause.trimEnd()}</span>
      {/\s$/.test(clause) && " "}
    </Fragment>
  ));
}

const WELCOME_EVENT = "shoal:open-welcome";

/** Show the first-run page again (Settings → About), over whatever is open. */
export function openWelcome() {
  window.dispatchEvent(new Event(WELCOME_EVENT));
}

/**
 * First run, before any pairing: something useful in the first minute, the clients found on this computer and the
 * quota read from them, and the promise that nothing was changed in their configs. Its one main action is the next
 * step this computer can take: connecting to Shoal when a client is here (on a computer the earlier app connected
 * it reads as the Connect dialog does there: "Continue as @…", and in place of the pitch the agents that carry
 * over), installing one when none is. Shown once, on a fresh install (the backend decides, see
 * `firstRunNoticeConfirmed`). A modal: focus stays inside, and Escape or either button always closes it, even when
 * the setting cannot be saved (then it shows again next launch).
 */
export function Welcome({
  apps,
  onInstall,
}: {
  apps: AppId[];
  /** Opens the page where a client is installed and signed in, or a session started in one found here */
  onInstall: () => void;
}) {
  const { t, i18n } = useTranslation();
  const locale = getLocaleFromLanguage(getResolvedLang(i18n));
  const queryClient = useQueryClient();
  const { data: settings } = useSettingsQuery();
  const [dismissed, setDismissed] = useState(false);
  // asked for again from Settings → About, after it was seen
  const [again, setAgain] = useState(false);
  useEffect(() => {
    const show = () => setAgain(true);
    window.addEventListener(WELCOME_EVENT, show);
    return () => window.removeEventListener(WELCOME_EVENT, show);
  }, []);
  const open =
    settings != null &&
    (again || (settings.firstRunNoticeConfirmed !== true && !dismissed));
  const { activity, loaded } = useAgentActivityState({ poll: false });
  const { installs, pending: probingInstalls } = useQuotaInstalls(apps, open);
  const active = usedApps(apps, activity);
  const detectedDesktops = apps.filter((app) =>
    installs.some(
      ({ name, desktop_app_detected, managed_by }) =>
        name === app &&
        (desktop_app_detected || managed_by === "claude_desktop"),
    ),
  );
  const agents = [...new Set([...active, ...detectedDesktops])];
  // No session yet does not mean no client: the command says which are here, as a sign-in would find them, before
  // none is said; and whom the earlier app connected, whose agents the main action then carries over
  const unused = open && loaded && active.length === 0;
  const { data: kit } = useKitStatus(open);
  const { data: link } = useShoalLink();
  const installed = kit?.found ?? [];
  const carried = carriedAgents(kit);
  const carries = carried.length > 0;
  // a command that could not be read found nothing: that is no reason to install a client
  const noClient =
    unused &&
    !probingInstalls &&
    agents.length === 0 &&
    kit != null &&
    !kit.error &&
    installed.length === 0;
  const { quotas, misses } = useAgentQuotasState(open ? agents : []);
  const gaps = useQuotaGaps(misses, installs);
  const now = useTick(30_000);
  const windows = useMemo(() => quotaWindows(t, quotas), [t, quotas]);
  const featured = spareWindow(windows, DEFAULT_KEEP, now) ?? windows[0];

  if (!open) return null;

  const start = async () => {
    setDismissed(true);
    setAgain(false);
    if (!settings || settings.firstRunNoticeConfirmed === true) return;
    try {
      await settingsApi.save({ ...settings, firstRunNoticeConfirmed: true });
      await queryClient.invalidateQueries({ queryKey: ["settings"] });
    } catch (error) {
      console.error("Failed to save firstRunNoticeConfirmed:", error);
      toast.error(t("shoal.welcome.saveFailed"));
    }
  };

  const gapOf = (app: AppId) => gaps.find((g) => g.app === app)?.gap;

  const items = [
    ...agents.slice(0, 4).map((app) => {
      const first = windows.find((w) => w.app === app);
      return {
        key: app,
        ok: true,
        title: t("shoal.welcome.found", { name: APP_DISPLAY_NAME[app] }),
        detail: first
          ? t("shoal.welcome.quota", {
              tier: first.label,
              left: first.line.left,
            })
          : gapOf(app)
            ? t(`shoal.quotaGap.${gapOf(app)}`, {
                name: APP_DISPLAY_NAME[app],
              })
            : QUOTA_APPS.includes(app)
              ? t("shoal.welcome.quotaUnread")
              : t("shoal.welcome.quotaNone"),
      };
    }),
    ...(unused
      ? installed
          .filter((client) => !agents.some((app) => kitApp(client) === app))
          .map((client) => ({
            key: client,
            ok: true,
            title: t("shoal.welcome.found", { name: kitClientName(client) }),
            detail: t("shoal.welcome.noSessions"),
          }))
      : []),
    ...(noClient
      ? [
          {
            key: "none",
            ok: false,
            title: t("shoal.welcome.noClients"),
            detail: t("shoal.welcome.noClientsHint"),
          },
        ]
      : []),
    {
      key: "untouched",
      ok: true,
      title: t("shoal.welcome.untouched"),
      detail: t("shoal.welcome.untouchedHint"),
    },
  ];

  return (
    <DialogPrimitive.Root open>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Content
          onEscapeKeyDown={() => void start()}
          className="fixed inset-0 z-[60] flex bg-app text-fg-1 focus:outline-none"
        >
          <div
            className="absolute inset-x-0 top-0 h-11"
            {...DRAG_REGION_ATTR}
            style={DRAG_REGION_STYLE as CSSProperties}
          />
          {/* Its content centres when there is room and scrolls from the top when there is not */}
          <div className={cn(START_COLUMN, "overflow-y-auto")}>
            <div className="my-auto">
              <span data-shoal-lockup className="flex self-start">
                <ShoalLockup className="h-6 w-auto text-brand-ink" />
              </span>
              <DialogPrimitive.Title className={START_TITLE}>
                {clauses(t("shoal.welcome.title"))}
              </DialogPrimitive.Title>
              <DialogPrimitive.Description
                className={cn(
                  "mt-3 max-w-[520px] text-body leading-6 text-fg-2",
                  carries ? "text-balance" : "text-pretty",
                )}
              >
                {/* A person the earlier app connected needs no pitch for connecting: what "Continue as @…"
                    continues, in the Connect dialog's own words */}
                {carries
                  ? t("shoal.pair.carry", {
                      count: carried.length,
                      agents: carried.map((agent) => agent.login).join(" · "),
                    })
                  : t("shoal.welcome.intro")}
              </DialogPrimitive.Description>
              <ul className={FACTS}>
                {items.map((item) => (
                  <li key={item.key} className={FACT}>
                    {item.ok ? (
                      <Check
                        className="mt-0.5 h-4 w-4 shrink-0 text-success-text"
                        strokeWidth={2.25}
                      />
                    ) : (
                      <AlertTriangle
                        className="mt-0.5 h-4 w-4 shrink-0 text-warning-text"
                        strokeWidth={2}
                      />
                    )}
                    <div className="min-w-0">
                      <div className="text-body text-fg-1">{item.title}</div>
                      <div className="mt-0.5 text-balance text-caption text-fg-3">
                        {item.detail}
                      </div>
                    </div>
                  </li>
                ))}
              </ul>
              <div className="mt-6 flex flex-wrap gap-2">
                {noClient ? (
                  <Button
                    variant="solid"
                    size="regular"
                    onClick={() => {
                      void start();
                      onInstall();
                    }}
                  >
                    {t("shoal.welcome.install")}
                  </Button>
                ) : (
                  <Button
                    variant="solid"
                    size="regular"
                    onClick={() => {
                      void start();
                      openPairing();
                    }}
                  >
                    {carries
                      ? continueWords(
                          t,
                          link?.operator ?? kit?.earlier?.operator,
                        )
                      : t("shoal.pair.open")}
                  </Button>
                )}
                <Button
                  variant="neutral"
                  size="regular"
                  onClick={() => {
                    void start();
                    // somewhere to begin: the page where a session is started in a client found here
                    if (!noClient) onInstall();
                  }}
                >
                  {t("shoal.welcome.start")}
                </Button>
              </div>
              <p className="mt-3 max-w-[520px] text-balance text-caption text-fg-3">
                {t("shoal.welcome.local")}
              </p>
            </div>
          </div>
          <div className="relative hidden min-w-0 flex-1 overflow-hidden md:block">
            <Sea />
            {featured && (
              <QuotaCard
                window={featured}
                source={quotas.get(featured.app)?.source}
                now={now}
                locale={locale}
              />
            )}
          </div>
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}

/**
 * A loose school heading up and to the right, as in the brand book's haze: x and y in percent of the panel, depth
 * from far (0) to near (1), heading in degrees (negative is up). Far fish are smaller, paler and softer.
 */
const SCHOOL: [number, number, number, number][] = [
  [83.8, 31.5, 0.0, -9],
  [59.0, 41.1, 0.04, -21],
  [31.3, 24.4, 0.09, -13],
  [50.1, 39.4, 0.09, -16],
  [68.6, 45.5, 0.12, -16],
  [38.7, 25.8, 0.16, -5],
  [56.0, 25.3, 0.27, -20],
  [36.6, 30.8, 0.28, -18],
  [66.3, 24.1, 0.32, -11],
  [38.3, 40.6, 0.39, -15],
  [65.9, 49.9, 0.4, -8],
  [45.7, 29.0, 0.45, -15],
  [56.0, 36.1, 0.46, -11],
  [56.3, 31.1, 0.51, -14],
  [21.6, 42.3, 0.52, -16],
  [31.2, 39.4, 0.92, -19],
];

/**
 * The sea the first-run page stands beside: the brand's haze at dawn, at dusk in the dark theme, and a school in it.
 */
export function Sea() {
  return (
    <>
      <img
        src={hazeDawn}
        alt=""
        className="absolute inset-0 h-full w-full object-cover dark:hidden"
      />
      <img
        src={hazeDusk}
        alt=""
        className="absolute inset-0 hidden h-full w-full object-cover dark:block"
      />
      <School />
    </>
  );
}

/**
 * The school swims in once from the lower left (the entry motion), then each fish sways in place as the site's do,
 * a few degrees and a pixel, out of step with its neighbours; no motion when reduced.
 */
/** Its fish arrive this far apart, in ms */
const STAGGER = 30;

function School() {
  return (
    <div aria-hidden="true" className="absolute inset-0">
      {SCHOOL.map(([x, y, depth, heading], i) => {
        const length = 14 + 26 * depth;
        const width = (length * FISH_BOX.w) / FISH.length;
        return (
          <span
            key={i}
            className={`${enter()} absolute`}
            style={{
              left: `${x}%`,
              top: `${y}%`,
              animationDelay: `${i * STAGGER}ms`,
            }}
          >
            <svg
              viewBox={`${FISH_BOX.x} ${FISH_BOX.y} ${FISH_BOX.w} ${FISH_BOX.h}`}
              width={width}
              height={(width * FISH_BOX.h) / FISH_BOX.w}
              className="shoal-swim"
              style={{
                animationDelay: `${(i % 5) * -0.9}s`,
                opacity: 0.22 + 0.55 * depth,
                color: depth > 0.5 ? "var(--fish-near)" : "var(--fish-far)",
                filter:
                  depth < 0.4
                    ? "blur(1.6px)"
                    : depth < 0.72
                      ? "blur(0.6px)"
                      : undefined,
              }}
            >
              <path
                d={FISH.d}
                fill="currentColor"
                transform={`rotate(${heading + FISH.heading} ${FISH.cx} ${FISH.cy})`}
              />
            </svg>
          </span>
        );
      })}
    </div>
  );
}

/** The most telling window on this computer right now, and how it was read. */
function QuotaCard({
  window: { app, label, line },
  source,
  now,
  locale,
}: {
  window: QuotaWindow;
  /** How the reading was taken: what the client reports itself (also when the reading does not say), or with its sign-in */
  source?: SubscriptionQuota["source"];
  now: number;
  locale: string;
}) {
  const { t } = useTranslation();
  const used = Number.isFinite(line.left) ? 100 - line.left : 0;
  return (
    <div className="absolute inset-x-6 bottom-6 rounded-[16px] bg-[color-mix(in_srgb,var(--bg-app)_84%,transparent)] p-5 shadow-v7-md backdrop-blur-md lg:inset-x-10 lg:bottom-10">
      <div className="font-mono text-badge text-fg-3">
        {`${APP_DISPLAY_NAME[app]} · ${label}`}
      </div>
      <div className="mt-1 flex items-baseline gap-2">
        <span className="font-display text-[36px] font-light leading-none tabular-nums">
          {Number.isFinite(line.left) ? `${line.left}%` : "—"}
        </span>
        <span className="text-caption text-fg-2">{t("shoal.spare.left")}</span>
        <span className="ms-auto text-caption text-fg-2">
          {resetPhrase(t, line.resetsAt, locale, now)}
        </span>
      </div>
      <div className="mt-3 h-2 overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--data-teal)_13%,transparent)]">
        <span
          className="block h-full bg-data-teal"
          style={{ width: `${used}%` }}
        />
      </div>
      <p className="mt-2 text-caption text-fg-3">
        {t(
          source === "credential"
            ? "shoal.welcome.cardSourceCredential"
            : "shoal.welcome.cardSourceClient",
          { name: APP_DISPLAY_NAME[app] },
        )}
      </p>
    </div>
  );
}
