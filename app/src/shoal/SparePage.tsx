import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { ChartColumn, Clock, Minus, Plug, Plus } from "lucide-react";
import type { AppId } from "@/lib/api";
import type { SubscriptionQuota } from "@/types/subscription";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { APP_DISPLAY_NAME, AppGlyph } from "@/components/shell/AppGlyph";
import { Button } from "@/components/ui/button";
import { HelpTip } from "@/components/ui/help-tip";
import {
  getLocaleFromLanguage,
  getResolvedLang,
} from "@/components/usage/format";
import { cn } from "@/lib/utils";
import {
  aboutDuration,
  countdown,
  forecast,
  msUntil,
  quotaWindows,
  resetPhrase,
  spareSoon,
  spareWindow,
  useAgentQuotasState,
  useTick,
  windowLabel,
  type QuotaWindow,
} from "./agents";
import { isPaired, openPairing, usePendingSend, useShoalLink } from "./link";
import { FitsNow, WaitingSend } from "./SendJob";
import { enter } from "./motion";
import { MAX_KEEP, useKeepPercent } from "./prefs";
import { leftClass } from "./Meter";
import { useShift } from "./shift";
import { ShiftIcon, ShiftLine } from "./ShiftParts";
import { SourceTag } from "./SourceTag";
import { useTide, type TideEntry } from "./tide";

interface SparePageProps {
  apps: AppId[];
  onOpenUsage: () => void;
  /** Model sources' Plans tab, where a client can be read with its sign-in */
  onOpenPlans: () => void;
  /** The shift's page: the composer, with what was typed here, or the shift there is */
  onOpenShift: () => void;
}

/**
 * Spare time: which window resets soon with quota left, and how much of it would go unused at this pace. Quota
 * resets; results stay. Shoal never calls anyone's quota: the workbench reads it here, on this computer, and only
 * the part left of your keep line is ever offered to work.
 */
export function SparePage({
  apps,
  onOpenUsage,
  onOpenPlans,
  onOpenShift,
}: SparePageProps) {
  const { t, i18n } = useTranslation();
  const locale = getLocaleFromLanguage(getResolvedLang(i18n));
  const { quotas, pending } = useAgentQuotasState(apps);
  const now = useTick(30_000);
  const [keep, setKeep] = useKeepPercent();
  const tide = useTide();
  const { data: link, isFetched: linkRead } = useShoalLink();
  const paired = isPaired(link);
  // A task sent from the site waits while this computer is not connected: once it is, every agent has its workspace
  // (~/Shoal) and the task's sheet opens
  const sent = usePendingSend();
  const waiting = linkRead && !paired ? sent : null;

  const windows = useMemo(() => quotaWindows(t, quotas), [t, quotas]);
  const spare = spareWindow(windows, keep, now);
  // Resetting soon with the most to spare first, then the soonest reset
  const ordered = [...windows].sort((a, b) => {
    const spareA = spareSoon(a.line, keep, now);
    const spareB = spareSoon(b.line, keep, now);
    if (spareA !== spareB) return spareB - spareA;
    return (
      (msUntil(a.line.resetsAt, now) ?? Infinity) -
      (msUntil(b.line.resetsAt, now) ?? Infinity)
    );
  });
  const next = spare ?? ordered.find((w) => msUntil(w.line.resetsAt, now));
  const nextMs = next ? msUntil(next.line.resetsAt, now) : null;
  const nextAhead = next ? forecast(next.line, now) : null;

  const figures = [
    {
      value: nextMs != null ? countdown(nextMs) : "—",
      label: next
        ? t("shoal.spare.nextReset", { app: APP_DISPLAY_NAME[next.app] })
        : t("shoal.spare.nextResetNone"),
    },
    {
      value: nextAhead?.kind === "unused" ? `${nextAhead.percent}%` : "—",
      label: t("shoal.spare.unusedThen"),
    },
  ];
  const past = Object.entries(tide).filter(
    ([key, entry]) =>
      entry.past.length > 0 && quotas.has(key.split(":")[0] as AppId),
  );

  return (
    <>
      <AppPageHeader
        icon={<Clock className="h-5 w-5" strokeWidth={1.5} />}
        title={t("nav.idle")}
        subtitle={t("shoal.spare.subtitle")}
        actions={
          <Button variant="neutral" size="regular" onClick={onOpenUsage}>
            <ChartColumn className="h-3.5 w-3.5" />
            {t("shoal.spare.usageDetails")}
          </Button>
        }
      />
      <div
        id="main-content"
        className="shoal-wide min-h-0 flex-1 overflow-y-auto scroll-stable"
      >
        {/* One column: what fits now first (the list a person comes here for), then the quota it draws on, then the
            past windows. In a wide window what fits now and the past windows are a column on the right. */}
        <div
          className={cn(
            enter("shoal-enter-stagger"),
            "shoal-spare px-6 pb-10 pt-4",
          )}
        >
          <div className="flex divide-x divide-border border-b border-border pb-6">
            {figures.map((figure) => (
              <div key={figure.label} className="min-w-[180px] px-6 first:ps-0">
                <div className="font-display text-[32px] font-light leading-10 tabular-nums text-fg-1">
                  {figure.value}
                </div>
                <div className="mt-0.5 text-caption text-fg-3">
                  {figure.label}
                </div>
              </div>
            ))}
          </div>

          <aside className="shoal-spare-side">
            <ShiftBand due={spare != null} onOpen={onOpenShift} />
            <section className="mt-8">
              <h2 className="font-display text-[18px] font-normal text-fg-1">
                {t("shoal.spare.fitsNow")}
              </h2>
              {waiting && <WaitingSend request={waiting} />}
              {paired ? (
                <FitsNow spare={spare} />
              ) : (
                <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">
                  <p className="m-0 text-body text-fg-2">
                    {t("shoal.spare.fitsNowUnpaired")}
                  </p>
                  <Button
                    variant="neutral"
                    size="compact"
                    onClick={openPairing}
                  >
                    {t("shoal.pair.open")}
                  </Button>
                </div>
              )}
            </section>

            {quotas.size > 0 && (
              <section className="shoal-spare-past mt-8">
                <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
                  <h2 className="font-display text-[18px] font-normal text-fg-1">
                    {t("shoal.spare.tide")}
                  </h2>
                  <span className="text-caption text-fg-3">
                    {t("shoal.spare.tideNote")}
                  </span>
                </div>
                {past.length === 0 ? (
                  <p className="mt-2 text-caption text-fg-3">
                    {t("shoal.spare.tideEmpty")}
                  </p>
                ) : (
                  <ul className="mt-3 grid gap-6 [grid-template-columns:repeat(auto-fill,minmax(320px,1fr))]">
                    {past.map(([key, entry]) => (
                      <TideRow key={key} id={key} entry={entry} />
                    ))}
                  </ul>
                )}
              </section>
            )}
          </aside>

          <section className="mt-7">
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1">
              <h2 className="font-display text-[18px] font-normal text-fg-1">
                {t("shoal.spare.quota")}
              </h2>
              <span className="text-caption text-fg-3">
                {t("shoal.spare.quotaNote")}
              </span>
              <span className="ms-auto flex items-center gap-1.5 text-caption text-fg-2">
                {t("shoal.spare.keepTitle")}
                <span className="inline-flex h-6 items-center rounded-full border border-border">
                  <button
                    type="button"
                    aria-label={t("shoal.spare.keepLess")}
                    disabled={keep <= 0}
                    onClick={() => setKeep(keep - 5)}
                    className="flex h-6 w-6 items-center justify-center rounded-full text-fg-2 hover:text-fg-1 disabled:opacity-35"
                  >
                    <Minus className="h-3 w-3" />
                  </button>
                  <span className="min-w-[4ch] text-center font-mono tabular-nums text-fg-1">
                    {keep}%
                  </span>
                  <button
                    type="button"
                    aria-label={t("shoal.spare.keepMore")}
                    disabled={keep >= MAX_KEEP}
                    onClick={() => setKeep(keep + 5)}
                    className="flex h-6 w-6 items-center justify-center rounded-full text-fg-2 hover:text-fg-1 disabled:opacity-35"
                  >
                    <Plus className="h-3 w-3" />
                  </button>
                </span>
                <HelpTip title={t("shoal.spare.keepTitle")}>
                  {t("shoal.spare.keepHelp")}
                </HelpTip>
              </span>
            </div>
            {quotas.size === 0 && pending ? (
              <p className="mt-4 text-caption text-fg-3" role="status">
                {t("shoal.spare.reading")}
              </p>
            ) : quotas.size === 0 ? (
              <div className="mt-4 flex items-center gap-4 rounded-panel border border-dashed border-border px-5 py-6">
                <p className="min-w-0 flex-1 text-body text-fg-2">
                  {t("shoal.spare.noPlans")}
                </p>
                <Button variant="neutral" size="regular" onClick={onOpenPlans}>
                  <Plug className="h-3.5 w-3.5" />
                  {t("shoal.plans.tabs.plans")}
                </Button>
              </div>
            ) : (
              <ul className="mt-2 divide-y divide-border">
                {ordered.map((window) => (
                  <QuotaMeter
                    key={`${window.app}:${window.line.key}`}
                    window={window}
                    source={quotas.get(window.app)?.source}
                    keep={keep}
                    onKeep={setKeep}
                    now={now}
                    locale={locale}
                  />
                ))}
              </ul>
            )}
          </section>
        </div>
      </div>
    </>
  );
}

/**
 * The way to a shift, above what fits now. With none, one line of what handing this spare time over means, and the
 * way to the order (the sand button only while there is spare quota to hand over now). With one, its state on one
 * line and the way to it; in sand when it waits for the person.
 */
function ShiftBand({ due, onOpen }: { due: boolean; onOpen: () => void }) {
  const { t } = useTranslation();
  const { data: shift } = useShift();
  if (shift && shift.state !== "ended")
    return <ShiftLine shift={shift} onOpen={onOpen} />;
  return (
    <section
      aria-label={t("shoal.shift.title")}
      className={cn(
        "flex items-center gap-3 border-b border-border py-3",
        due && "shoal-sand-band",
      )}
    >
      <ShiftIcon className="h-4 w-4 shrink-0 text-fg-3" strokeWidth={1.5} />
      <div className="min-w-0 flex-1 text-body">
        <span className="font-medium text-fg-1">
          {t("shoal.shift.band.title")}
        </span>
        <span className="ms-2.5 text-caption text-fg-2">
          {t("shoal.shift.band.body")}
        </span>
      </div>
      <Button
        variant="neutral"
        size="compact"
        className={cn("shrink-0", due && "shoal-sand-button")}
        onClick={onOpen}
      >
        {t("shoal.shift.band.plan")}
      </Button>
    </section>
  );
}

/**
 * One quota window as a bar: teal is what has been used, the hatched sand is what will be left at the reset at this
 * pace, and the line is where your own share starts. Drag the line (or use the arrow keys) to keep more or less;
 * every window follows.
 */
function QuotaMeter({
  window: { app, label, line, readAt },
  source,
  keep,
  onKeep,
  now,
  locale,
}: {
  window: QuotaWindow;
  /** How the reading was taken */
  source?: SubscriptionQuota["source"];
  keep: number;
  onKeep: (keep: number) => void;
  now: number;
  locale: string;
}) {
  const { t } = useTranslation();
  const ahead = forecast(line, now);
  const spare = spareSoon(line, keep, now);
  const used = Number.isFinite(line.left) ? 100 - line.left : 0;
  const unused = ahead?.kind === "unused" ? ahead.percent : 0;
  const keepAt = 100 - keep;
  const reset = resetPhrase(t, line.resetsAt, locale, now);
  const outlook =
    ahead?.kind === "runsOut"
      ? t("shoal.agents.runsOut", { time: aboutDuration(t, ahead.at - now) })
      : ahead?.kind === "unused"
        ? t("shoal.agents.unused", { percent: ahead.percent })
        : null;

  return (
    <li className="py-4">
      <div className="grid grid-cols-[minmax(0,1fr)_auto_minmax(0,200px)] items-start gap-x-5">
        <div className="flex min-w-0 items-center gap-2.5 pt-0.5">
          <AppGlyph app={app} size={18} />
          <div className="min-w-0">
            <div className="truncate text-body text-fg-1">
              {APP_DISPLAY_NAME[app]}
            </div>
            <div className="truncate text-caption text-fg-3">{label}</div>
          </div>
        </div>
        <div className="text-end">
          <span
            className={cn(
              "font-display text-[22px] font-light leading-7 tabular-nums",
              leftClass({ line }),
            )}
          >
            {Number.isFinite(line.left) ? `${line.left}%` : "—"}
          </span>
          <span className="ms-1 text-caption text-fg-3">
            {t("shoal.spare.left")}
          </span>
        </div>
        <div className="min-w-0 text-caption">
          <div
            className={cn(
              "truncate",
              spare > 0 ? "font-medium text-sand-text" : "text-fg-1",
            )}
          >
            {reset}
          </div>
          {outlook && (
            <div
              className={cn(
                "truncate",
                spare > 0 ? "text-sand-text" : "text-fg-2",
              )}
            >
              {outlook}
            </div>
          )}
          <SourceTag
            kind={source ?? "official"}
            app={app}
            readAt={readAt}
            now={now}
          />
        </div>
      </div>
      <div className="relative mt-3">
        <div className="relative h-2.5 overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--data-teal)_13%,transparent)]">
          <span
            className="absolute inset-y-0 start-0 bg-data-teal transition-[width] duration-[var(--shoal-scene)] ease-[var(--shoal-ease)]"
            style={{ width: `${used}%` }}
          />
          {unused > 0 && (
            <>
              {100 - unused < keepAt && (
                <span
                  className="shoal-hatch absolute inset-y-0"
                  style={{
                    left: `${100 - unused}%`,
                    width: `${keepAt - (100 - unused)}%`,
                  }}
                />
              )}
              <span
                className="shoal-hatch absolute inset-y-0 end-0 opacity-40"
                style={{ left: `${Math.max(100 - unused, keepAt)}%` }}
              />
            </>
          )}
        </div>
        <input
          type="range"
          min={100 - MAX_KEEP}
          max={100}
          step={5}
          value={keepAt}
          onChange={(event) => onKeep(100 - Number(event.target.value))}
          aria-label={t("shoal.spare.keepTitle")}
          aria-valuetext={t("shoal.spare.keep", { keep })}
          className="shoal-keep absolute -inset-y-1.5 end-[-6px] start-[calc(50%-6px)]"
        />
        <div
          className="pointer-events-none absolute top-4 -translate-x-1/2 whitespace-nowrap font-mono text-badge text-fg-3"
          style={{ left: `${keepAt}%` }}
        >
          {t("shoal.spare.keepShort", { keep })}
        </div>
      </div>
      <div className="h-4" />
    </li>
  );
}

/** Past windows of one plan window: one column each, teal used, sand unused at the reset; the dashed one is now. */
function TideRow({ id, entry }: { id: string; entry: TideEntry }) {
  const { t } = useTranslation();
  const [app, tier] = id.split(":") as [AppId, string];
  const average = Math.round(
    entry.past.reduce((sum, window) => sum + (100 - window.used), 0) /
      entry.past.length,
  );
  return (
    <li className="min-w-0">
      <div className="flex items-baseline justify-between gap-3">
        <span className="flex min-w-0 items-center gap-2 truncate text-body text-fg-1">
          <AppGlyph app={app} size={16} />
          {`${APP_DISPLAY_NAME[app]} · ${windowLabel(t, tier)}`}
        </span>
        <span className="shrink-0 text-caption text-fg-2">
          {t("shoal.spare.tideAverage", {
            count: entry.past.length,
            percent: average,
          })}
        </span>
      </div>
      <div className="mt-2 flex h-20 items-end gap-1.5">
        {entry.past.map((window) => (
          <span
            key={window.resetsAt}
            title={t("shoal.spare.tideColumn", {
              used: window.used,
              unused: 100 - window.used,
            })}
            className="flex h-full w-5 flex-col gap-[2px]"
          >
            {window.used < 100 && (
              <span
                className="rounded-[3px] bg-data-sand"
                style={{ height: `${100 - window.used}%` }}
              />
            )}
            {window.used > 0 && (
              <span
                className="rounded-[3px] bg-data-teal"
                style={{ height: `${window.used}%` }}
              />
            )}
          </span>
        ))}
        {entry.current && (
          <span
            title={t("shoal.spare.tideNow")}
            className="h-full w-5 rounded-[3px] border-[1.5px] border-dashed border-border-strong"
          />
        )}
      </div>
    </li>
  );
}
