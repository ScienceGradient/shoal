import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { AppId } from "@/lib/api";
import { APP_DISPLAY_NAME, AppGlyph } from "@/components/shell/AppGlyph";
import {
  formatTokensCompact,
  getLocaleFromLanguage,
  getResolvedLang,
} from "@/components/usage/format";
import { useMoneyFormat } from "@/hooks/useMoneyFormat";
import { cn } from "@/lib/utils";
import { countdown, useTick, windowLabel } from "./agents";
import {
  shareOf,
  shareText,
  stopsAt,
  tightest,
  windowParts,
  type Shift,
} from "./shift";

/** What a window's quota is called where a share of it is counted: "weekly quota", "周额度" */
export function quotaName(t: TFunction, window: string): string {
  return t(`shoal.shift.quota.${window}`, {
    defaultValue: t("shoal.shift.quota.other", {
      window: windowLabel(t, window),
    }),
  });
}

/** The times an order may start at, each in the page's words */
export function whenWords(
  t: TFunction,
  when: Shift["budget"]["when"] | undefined,
): string[] {
  if (!when) return [];
  return [
    when.now && t("shoal.shift.order.now"),
    when.idleMinutes != null &&
      t("shoal.shift.order.idle", { minutes: when.idleMinutes }),
    when.nightly &&
      `${t("shoal.shift.order.nightly")} ${when.nightly.from}–${when.nightly.to}`,
    when.beforeReset && t("shoal.shift.order.beforeReset"),
  ].filter((said): said is string => Boolean(said));
}

/** An hour and minute of the day, as the app's clocks write it */
export function clockText(at: number, language: string): string {
  return new Date(at).toLocaleTimeString(language, {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });
}

/**
 * One quota window as the bar a shift is budgeted on, each part a share of the whole window: pale teal is what was
 * used before the shift, teal is the shift's own part, hatched sand is the room it still has, up to the upright mark
 * where it stops; the small tick further on is where the person's own share starts. On the order nothing is spent
 * yet and the mark can be dragged (`onMark`, in steps of five, never under what is used or into the keep).
 */
export function ShiftBar({
  before,
  shift = 0,
  mark,
  keepAt,
  markLabel,
  keepLabel,
  onMark,
  markName,
  className,
}: {
  before: number;
  shift?: number;
  mark: number;
  keepAt: number;
  /** Under the mark: where the shift stops */
  markLabel: string;
  /** Under the tick: what the person keeps */
  keepLabel: string;
  onMark?: (mark: number) => void;
  /** The dragged mark's name, for whoever does not see it */
  markName?: string;
  className?: string;
}) {
  const now = before + shift;
  const least = Math.min(keepAt, Math.ceil(before / 5) * 5);
  return (
    <div className={cn("relative pb-[18px]", className)}>
      <div className="relative h-2.5 overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--data-teal)_13%,transparent)]">
        <span
          className="absolute inset-y-0 start-0 bg-[color-mix(in_srgb,var(--data-teal)_42%,var(--bg-app))]"
          style={{ width: `${before}%` }}
        />
        {shift > 0 && (
          <span
            className="absolute inset-y-0 min-w-[3px] bg-data-teal shadow-[-1.5px_0_0_var(--bg-app)] transition-[width] duration-[var(--shoal-scene)] ease-[var(--shoal-ease)]"
            style={{ left: `${before}%`, width: `${shift}%` }}
          />
        )}
        {mark > now && (
          <span
            className="shoal-hatch absolute inset-y-0"
            style={{ left: `${now}%`, width: `${mark - now}%` }}
          />
        )}
      </div>
      {/* where the person's own share starts */}
      <span
        aria-hidden="true"
        className="absolute top-[-2px] h-3.5 w-px bg-border-strong"
        style={{ left: `${keepAt}%` }}
      />
      {onMark ? (
        <input
          type="range"
          min={least}
          max={keepAt}
          step={5}
          value={mark}
          disabled={least >= keepAt}
          onChange={(event) => onMark(Number(event.target.value))}
          aria-label={markName}
          aria-valuetext={markLabel}
          className="shoal-keep absolute -top-1.5 h-[22px]"
          style={{
            left: `calc(${least}% - 6px)`,
            right: `calc(${100 - keepAt}% - 6px)`,
          }}
        />
      ) : (
        <span
          aria-hidden="true"
          className="absolute -top-1.5 h-[22px] w-[2px] -translate-x-1/2 bg-fg-1"
          style={{ left: `${mark}%` }}
        />
      )}
      <span
        className="pointer-events-none absolute top-4 -translate-x-full whitespace-nowrap pe-1.5 font-mono text-badge text-fg-1"
        style={{ left: `${mark}%` }}
      >
        {markLabel}
      </span>
      {/* in a narrow bar its words would run past the end: there they end with the bar */}
      <span
        className="pointer-events-none absolute top-4 whitespace-nowrap ps-1.5 font-mono text-badge font-normal text-fg-3"
        style={keepAt > 70 ? { right: 0 } : { left: `${keepAt}%` }}
      >
        {keepLabel}
      </span>
    </div>
  );
}

/**
 * A window as Spare time draws it, with the part a shift is given by default framed: teal is what is used, the
 * hatched sand is what this pace leaves unused at the reset, and the frame holds the part of that left of the
 * person's own share. Its line under the frame says how much that is.
 */
export function SpareBar({
  used,
  unused,
  keepAt,
  label,
  className,
}: {
  used: number;
  /** Points this pace leaves unused at the reset */
  unused: number;
  keepAt: number;
  /** Under the frame: what is given */
  label: string;
  className?: string;
}) {
  const from = Math.max(used, 100 - unused);
  const to = Math.max(from, keepAt);
  return (
    <div className={cn("relative pb-[22px]", className)}>
      <div className="relative h-2.5 overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--data-teal)_13%,transparent)]">
        <span
          className="absolute inset-y-0 start-0 bg-data-teal"
          style={{ width: `${used}%` }}
        />
        <span
          className="shoal-hatch absolute inset-y-0"
          style={{ left: `${from}%`, width: `${to - from}%` }}
        />
        <span
          className="shoal-hatch absolute inset-y-0 end-0 opacity-40"
          style={{ left: `${to}%` }}
        />
      </div>
      <span
        aria-hidden="true"
        className="absolute -top-[5px] h-5 rounded-[6px] shadow-[inset_0_0_0_1.5px_var(--text-1)]"
        style={{ left: `${from}%`, width: `${to - from}%` }}
      />
      <span
        className="pointer-events-none absolute top-[19px] -translate-x-full whitespace-nowrap text-caption font-medium text-fg-1"
        style={{ left: `${to}%` }}
      >
        {label}
      </span>
    </div>
  );
}

const LABEL =
  "font-mono text-badge font-medium uppercase tracking-[0.08em] text-fg-3";
/** How old a window's reading may be before the gauge says its age, ms */
const STALE = 10 * 60_000;

/**
 * The quota a shift was given, as one gauge: the share used of the share given, said once in figures, over the bar
 * of the window that stops it soonest. Under the bar, what the sessions come to at API prices, and the lead's own
 * part of that.
 */
function Gauge({ shift }: { shift: Shift }) {
  const { t, i18n } = useTranslation();
  const locale = getLocaleFromLanguage(getResolvedLang(i18n));
  const { moneyShort } = useMoneyFormat();
  const now = useTick(60_000);
  const main = tightest(shift);
  if (!main) return null;
  const parts = windowParts(main);
  const share = shareOf(main);
  // a reading says nothing of its age until it is old: then how old, beside the window's name
  const age =
    main.readAt != null && shift.endedAt == null ? now - main.readAt : 0;
  return (
    <div className="min-w-0">
      <div className={cn(LABEL, "flex min-w-0 items-center gap-1.5")}>
        {t("shoal.shift.gauge.quota")}
        <span className="flex min-w-0 items-center gap-1 truncate font-sans text-caption font-normal normal-case tracking-normal">
          <AppGlyph app={main.client as AppId} size={12} />
          {APP_DISPLAY_NAME[main.client as AppId] ?? main.client}{" "}
          {windowLabel(t, main.window)}
          {age > STALE && (
            <span className="text-sand-text">
              {" · "}
              {t("shoal.shift.gauge.readAgo", { time: countdown(age) })}
            </span>
          )}
        </span>
      </div>
      <p className="m-0 mt-1 flex items-baseline gap-1.5 whitespace-nowrap text-caption text-fg-2">
        {t("shoal.shift.gauge.used")}
        <span className="font-display text-[26px] font-light leading-8 tabular-nums text-fg-1">
          {shareText(share.used)}%
        </span>
        <span>
          / {t("shoal.shift.gauge.given", { share: shareText(share.given) })}
        </span>
      </p>
      <ShiftBar
        className="mt-2"
        before={parts.before}
        shift={parts.shift}
        mark={parts.mark}
        keepAt={parts.keepAt}
        markLabel={t("shoal.shift.gauge.stopsAt", {
          percent: Math.round(parts.mark),
        })}
        keepLabel={t("shoal.spare.keepShort", { keep: main.keep })}
      />
      {/* nothing is counted before a first turn is over */}
      {shift.spent.tokens > 0 && (
        <p
          title={t("shoal.story.receipt.costHint")}
          className="m-0 mt-1.5 flex flex-wrap gap-x-2 font-mono text-badge font-normal tabular-nums text-fg-3"
        >
          <span className="text-fg-2">≈{moneyShort(shift.spent.usd)}</span>
          <span>
            {t("shoal.story.receipt.tokens", {
              n: formatTokensCompact(shift.spent.tokens, locale),
            })}
          </span>
          <span title={t("shoal.shift.gauge.costHint")}>
            {t("shoal.shift.gauge.cost", {
              cost: `≈${moneyShort(shift.spent.keeper.usd)}`,
            })}
          </span>
        </p>
      )}
    </div>
  );
}

/**
 * The shift's time: with a stop time (the end of its night, or its time limit), the hour it is now, when it stops
 * and how long that leaves, over a line from its start to its stop with where it is now. With no stop time, how
 * long it has run, and no line.
 */
function ShiftClock({ shift }: { shift: Shift }) {
  const { t, i18n } = useTranslation();
  const now = useTick(30_000);
  const at = shift.endedAt ?? now;
  const stop = stopsAt(shift);
  const { minutes, when } = shift.budget;
  const said =
    shift.state === "armed"
      ? null
      : when?.nightly && !when.now
        ? t("shoal.shift.gauge.nightly", when.nightly)
        : minutes > 0
          ? t("shoal.shift.gauge.limit", { time: countdown(minutes * 60_000) })
          : null;
  // where it is on its line: by the minutes of its limit that are used where the back end counts them (a wait for
  // the OK or a pause is not counted), else by the clock between its start and its stop
  const part =
    stop == null
      ? null
      : shift.minutesLeft != null && minutes > 0
        ? Math.min(1, Math.max(0, 1 - shift.minutesLeft / minutes))
        : Math.min(
            1,
            Math.max(0, (at - shift.startedAt) / (stop - shift.startedAt)),
          );
  return (
    <div className="min-w-0">
      <div className={cn(LABEL, "flex min-w-0 items-center gap-1.5")}>
        {t("shoal.shift.gauge.clock")}
        {said && (
          <span className="truncate font-sans text-caption font-normal normal-case tracking-normal">
            {said}
          </span>
        )}
      </div>
      {shift.state === "armed" ? (
        // nothing runs: no time of its own to count, only the hour it is and what it waits for
        <>
          <p className="m-0 mt-1 flex items-baseline gap-1.5 whitespace-nowrap text-caption text-fg-2">
            <span className="font-display text-[26px] font-light leading-8 tabular-nums text-fg-1">
              {clockText(at, i18n.language)}
            </span>
          </p>
          <p className="m-0 mt-1 text-caption text-fg-3">
            {whenWords(t, when).join(" · ")}
          </p>
        </>
      ) : (stop == null || part == null) &&
        shift.minutesLeft != null &&
        shift.state !== "ended" ? (
        // the clock stands still (the plan waits, or it is paused): what is left of its limit, and that it holds
        <p className="m-0 mt-1 flex items-baseline gap-1.5 whitespace-nowrap text-caption text-fg-2">
          <span className="font-display text-[26px] font-light leading-8 tabular-nums text-fg-1">
            {countdown(Math.max(0, shift.minutesLeft) * 60_000)}
          </span>
          {t("shoal.shift.gauge.leftHeld")}
        </p>
      ) : stop == null || part == null ? (
        <p className="m-0 mt-1 flex items-baseline gap-1.5 whitespace-nowrap text-caption text-fg-2">
          <span className="font-display text-[26px] font-light leading-8 tabular-nums text-fg-1">
            {countdown(Math.max(60_000, at - shift.startedAt))}
          </span>
          {t("shoal.shift.gauge.elapsed")}
        </p>
      ) : (
        <>
          <p className="m-0 mt-1 flex items-baseline gap-1.5 whitespace-nowrap text-caption text-fg-2">
            <span className="font-display text-[26px] font-light leading-8 tabular-nums text-fg-1">
              {clockText(at, i18n.language)}
            </span>
            <span className="truncate">
              {t("shoal.shift.gauge.stops", {
                time: clockText(stop, i18n.language),
              })}
              {" · "}
              {at < stop
                ? t("shoal.shift.gauge.left", { time: countdown(stop - at) })
                : t("shoal.shift.gauge.over")}
            </span>
          </p>
          <div className="relative mt-2 pb-[18px]">
            <div className="relative h-2.5">
              <span className="absolute inset-x-0 top-1 h-[2px] rounded-full bg-border-strong" />
              <span
                className="absolute start-0 top-1 h-[2px] rounded-full bg-data-teal"
                style={{ width: `${part * 100}%` }}
              />
              <span
                aria-hidden="true"
                className="absolute top-0 h-2.5 w-2.5 -translate-x-1/2 rounded-full bg-data-teal shadow-[0_0_0_2px_var(--bg-app)]"
                style={{ left: `${part * 100}%` }}
              />
            </div>
            <span className="absolute start-0 top-4 font-mono text-badge font-normal tabular-nums text-fg-3">
              {clockText(shift.startedAt, i18n.language)}
            </span>
            <span className="absolute end-0 top-4 font-mono text-badge font-normal tabular-nums text-fg-3">
              {clockText(stop, i18n.language)}
            </span>
          </div>
        </>
      )}
    </div>
  );
}

/**
 * The two instruments of a shift, side by side over its board where there is room: the quota it was given and has
 * used, and its time.
 */
export function ShiftBudget({
  shift,
  only,
  className,
}: {
  shift: Shift;
  /** Where nothing has started yet there is no time to show: the quota alone */
  only?: "quota";
  className?: string;
}) {
  const { t } = useTranslation();
  const gauge = (
    <div>
      <Gauge shift={shift} />
      {shift.budget.tokens > 0 && (
        <p className="text-caption text-fg-2">
          {t("shoal.shift.order.tokenLimit")} ·{" "}
          {shift.spent.tokens.toLocaleString()} /{" "}
          {shift.budget.tokens.toLocaleString()}
        </p>
      )}
    </div>
  );
  if (only) return gauge;
  return (
    <section
      aria-label={t("shoal.shift.gauge.quota")}
      className={cn("grid grid-cols-2 gap-x-6", className)}
    >
      {gauge}
      <ShiftClock shift={shift} />
    </section>
  );
}
