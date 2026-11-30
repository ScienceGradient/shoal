import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useQuotaDisplay } from "@/components/quota/useQuotaDisplay";
import { windowSpan } from "@/components/quota/rule";
import { cn } from "@/lib/utils";
import {
  aboutDuration,
  forecast,
  msUntil,
  resetPhrase,
  type QuotaWindow,
} from "./agents";
import { useTide } from "./tide";

/** How far through its time a window is, 0–100, when its length is known: where an even pace would have used it to */
export function paceAt(window: QuotaWindow, now: number): number | null {
  const span = windowSpan(window.line.key);
  const remaining = msUntil(window.line.resetsAt, now);
  if (!span || remaining == null || remaining > span) return null;
  return Math.round(((span - remaining) / span) * 100);
}

/**
 * The bar of one window, saying what its figure says: written as what is left (the default), the teal is what is
 * left, like a level that falls as it is used; written as used, the teal is what is used. In sand, what this pace
 * will leave unused at the reset, striped over the teal so the level still reads: where it will still stand then. The thin upright mark is where an
 * even pace would have it now: a level above the mark has some to spare, below it is running out early.
 */
export function MeterBar({
  left,
  unused = 0,
  pace = null,
  display = "left",
  tall = false,
  className,
}: {
  /** Points left, 0–100 */
  left: number;
  /** Points this pace leaves unused at the reset */
  unused?: number;
  /** How far through its time the window is, 0–100 (`paceAt`) */
  pace?: number | null;
  display?: "left" | "used";
  tall?: boolean;
  className?: string;
}) {
  const have = Math.min(100, Math.max(0, left));
  const spare = Math.min(have, Math.max(0, unused));
  const fill = display === "used" ? 100 - have : have;
  const mark = pace == null ? null : display === "used" ? pace : 100 - pace;
  return (
    <span
      aria-hidden="true"
      className={cn("relative flex items-center", className)}
    >
      <span
        className={cn(
          "relative flex w-full overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--data-teal)_14%,transparent)]",
          tall ? "h-1.5" : "h-[3px]",
        )}
      >
        {fill > 0 && (
          <span
            className="absolute inset-y-0 start-0 min-w-[3px] rounded-full bg-data-teal"
            style={{ width: `${fill}%` }}
          />
        )}
        {spare > 0 && (
          <span
            className={cn(
              "absolute inset-y-0",
              display === "used" ? "end-0" : "start-0",
              "shoal-hatch-over",
            )}
            style={{ width: `${spare}%` }}
          />
        )}
      </span>
      {mark != null && mark > 0 && mark < 100 && (
        <span
          className={cn(
            "absolute w-[1.5px] -translate-x-1/2 rounded-full bg-[color-mix(in_srgb,var(--text-1)_72%,transparent)]",
            tall ? "-inset-y-[3px]" : "-inset-y-[2.5px]",
          )}
          style={{ insetInlineStart: `${mark}%` }}
        />
      )}
    </span>
  );
}

/** How much is left, in the window's tone: plain while there is enough, sand when it runs low, red when gone */
export function leftClass(window: Pick<QuotaWindow, "line">): string {
  const { tone } = window.line;
  return tone === "warning"
    ? "text-sand-text"
    : tone === "danger"
      ? "text-danger-text"
      : tone === "muted"
        ? "text-fg-3"
        : "text-fg-1";
}

/**
 * A window's figure as Settings says to write it ("还剩 54%" or "已用 46%"): the number in the window's tone, the
 * words around it quiet, in the order the language puts them.
 */
function Figure({
  window,
  className,
}: {
  window: QuotaWindow;
  className?: string;
}) {
  const { t } = useTranslation();
  const display = useQuotaDisplay();
  const { left } = window.line;
  if (!Number.isFinite(left))
    return <span className={cn("text-fg-3", className)}>—</span>;
  const value = display === "used" ? 100 - left : left;
  const figure = `${value}%`;
  const words = (
    display === "used"
      ? t("quota.used", { value })
      : t("shoal.plans.left", { left })
  ).split(figure);
  const [before, after] = words.length === 2 ? words : ["", ""];
  return (
    <span
      className={cn("flex shrink-0 items-baseline gap-1 text-fg-3", className)}
    >
      {before.trim()}
      <span className={cn("font-medium tabular-nums", leftClass(window))}>
        {figure}
      </span>
      {after.trim()}
    </span>
  );
}

/**
 * One quota window, small enough for a row: its name and its figure on one line and the bar under them. When it
 * resets is written only once little is left (hovering says it any time); `note` takes that line's place (a
 * forecast, who shares it). The caller gives it its width.
 */
export function Meter({
  window,
  now,
  locale,
  note,
  className,
}: {
  window: QuotaWindow;
  now: number;
  locale: string;
  note?: ReactNode;
  className?: string;
}) {
  const { t } = useTranslation();
  const display = useQuotaDisplay();
  const { left } = window.line;
  const ahead = forecast(window.line, now);
  const resets = resetPhrase(t, window.line.resetsAt, locale, now);
  const said =
    note !== undefined ? note : window.line.tone !== "normal" ? resets : null;
  return (
    <div
      title={resets ?? undefined}
      className={cn("flex min-w-0 flex-col gap-1", className)}
    >
      <span className="flex min-w-0 items-baseline justify-between gap-2 text-caption">
        <span className="truncate text-fg-2">{window.label}</span>
        <Figure window={window} />
      </span>
      <MeterBar
        left={Number.isFinite(left) ? left : 0}
        unused={ahead?.kind === "unused" ? ahead.percent : 0}
        pace={paceAt(window, now)}
        display={display}
      />
      {said && (
        <span className="truncate text-badge font-normal text-fg-3">
          {said}
        </span>
      )}
    </div>
  );
}

/** Past windows kept per row of the table: the newest twelve */
const PAST = 12;

/**
 * The past windows of one plan window, oldest first: a column each, grey what was used by the reset, sand on top
 * what went unused. Only windows the workbench read close to their reset are known.
 */
function TideMarks({ past }: { past: { used: number }[] }) {
  return (
    <span aria-hidden="true" className="flex h-4 items-end gap-[2px]">
      {past.slice(-PAST).map((window, at) => (
        <span
          key={at}
          className="flex h-full w-[3px] flex-col-reverse overflow-hidden rounded-[1px] bg-[var(--data-hatch)]"
        >
          <span
            className="w-full bg-[color-mix(in_srgb,var(--text-1)_26%,transparent)]"
            style={{ height: `${Math.min(100, Math.max(0, window.used))}%` }}
          />
        </span>
      ))}
    </span>
  );
}

/**
 * Every window of a subscription, one dense row each, as a table whose columns line up: the window's name, its
 * past windows, this window's bar with where it is in its time, its figure, and when it resets with what this pace
 * comes to (runs out, or leaves some unused). `children` are more rows in the same columns (today's use).
 */
export function WindowTable({
  windows,
  now,
  locale,
  className,
  children,
}: {
  windows: QuotaWindow[];
  now: number;
  locale: string;
  className?: string;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const display = useQuotaDisplay();
  const tide = useTide();
  return (
    <div className={cn("shoal-windows", className)}>
      {windows.map((window) => {
        const { left } = window.line;
        const ahead = forecast(window.line, now);
        const past = tide[`${window.app}:${window.line.key}`]?.past ?? [];
        return (
          <div
            key={window.line.key}
            className="col-span-full grid min-h-7 grid-cols-subgrid items-center text-caption"
          >
            <span className="truncate text-fg-2">{window.label}</span>
            <span className="flex justify-end">
              <TideMarks past={past} />
            </span>
            <MeterBar
              left={Number.isFinite(left) ? left : 0}
              unused={ahead?.kind === "unused" ? ahead.percent : 0}
              pace={paceAt(window, now)}
              display={display}
              tall
            />
            <Figure window={window} className="justify-end" />
            <span className="flex min-w-0 items-baseline gap-1.5 text-fg-3">
              <span className="shrink-0 tabular-nums">
                {resetPhrase(t, window.line.resetsAt, locale, now)}
              </span>
              {ahead?.kind === "runsOut" ? (
                <span className="truncate text-sand-text">
                  {t("shoal.agents.runsOut", {
                    time: aboutDuration(t, ahead.at - now),
                  })}
                </span>
              ) : ahead?.kind === "unused" && ahead.percent > 0 ? (
                <span className="truncate">
                  {t("shoal.agents.unused", { percent: ahead.percent })}
                </span>
              ) : null}
            </span>
          </div>
        );
      })}
      {children}
    </div>
  );
}
