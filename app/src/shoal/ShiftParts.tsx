import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { ClipboardList } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import {
  SCOPES,
  countStates,
  ownWords,
  shareOf,
  shareText,
  tightest,
  waitsForYou,
  whyText,
  type Shift,
} from "./shift";
import { quotaName } from "./ShiftBudget";
import { StateDot } from "./StateDot";
import { useTerminals } from "./terminal";

/** The tab's own mark, in the sidebar and on the way back to it: an order sheet */
export const ShiftIcon = ClipboardList;

/**
 * The way back to the tab's list (the order, the summaries, the projects on this computer): the tab's name and a
 * slash before the page's own, as a session's page leads back to Now
 */
export function ShiftCrumb({ onBack }: { onBack: () => void }) {
  const { t } = useTranslation();
  return (
    <>
      <button
        type="button"
        onClick={onBack}
        className="inline-flex h-7 shrink-0 items-center gap-1.5 rounded-control px-1.5 text-body text-fg-2 transition-colors hover:bg-subtle hover:text-fg-1"
      >
        <ShiftIcon className="h-4 w-4 text-fg-3" strokeWidth={1.5} />
        {t("shoal.shift.title")}
      </button>
      <span aria-hidden="true" className="pe-1 ps-0.5 text-fg-3">
        /
      </span>
    </>
  );
}

/** A Shoal order's scope in the page's words: the activities chosen, or that the lead picks */
export function scopeWords(t: TFunction, scope: string[]): string {
  return scope.length
    ? scope
        .map((name) => {
          const id = SCOPES.find(([, said]) => said === name)?.[0];
          return id ? t(`shoal.shift.order.scope.${id}`) : name;
        })
        .join(" · ")
    : t("shoal.shift.order.scope.any");
}

/**
 * What a shift was asked for, on one line: the person's sentence as a voice; where they typed none (work from
 * Shoal by its scope alone), the scope, which is nobody's words
 */
export function AskedWords({
  shift,
  className,
}: {
  shift: Pick<Shift, "asked" | "source">;
  className?: string;
}) {
  const { t } = useTranslation();
  const own = ownWords(shift);
  return own != null ? (
    <span title={shift.asked} className={cn("story-voice", className)}>
      {own}
    </span>
  ) : (
    <span className={className}>
      {shift.source.kind === "shoal" && scopeWords(t, shift.source.scope)}
    </span>
  );
}

/**
 * A shift that has not ended, on one line, where the page is not its own (the tab's list, Spare time): how it is
 * going, what it has merged and used, what was asked, and the way to it. In sand when it waits for the person.
 */
export function ShiftLine({
  shift,
  onOpen,
  className,
}: {
  shift: Shift;
  onOpen: () => void;
  className?: string;
}) {
  const { t } = useTranslation();
  const { data: terminals } = useTerminals();
  const waits = waitsForYou(shift, terminals);
  const window = tightest(shift);
  const share = window ? shareOf(window) : null;
  return (
    <section
      aria-label={t("shoal.shift.title")}
      className={cn(
        "flex items-center gap-3 border-b border-border py-3",
        waits && "shoal-sand-band",
        className,
      )}
    >
      <StateDot
        state={
          waits
            ? "waiting"
            : shift.state === "running" || shift.state === "planning"
              ? "working"
              : "idle"
        }
      />
      <div className="min-w-0 flex-1 text-body">
        <span
          className={cn(
            "font-medium",
            waits ? "text-waiting-text" : "text-fg-1",
          )}
        >
          {t(
            waits
              ? shift.state === "confirm"
                ? "shoal.shift.plan.waits"
                : "shoal.shift.band.waits"
              : `shoal.shift.band.${shift.state}`,
          )}
        </span>
        <span className="ms-2.5 text-caption tabular-nums text-fg-2">
          {shift.state === "armed"
            ? whyText(t, shift)
            : [
                shift.board.length > 0 &&
                  t("shoal.shift.summary.row", {
                    merged: countStates(shift.board).merged,
                    count: shift.board.length,
                  }),
                window &&
                  share &&
                  `${t("shoal.shift.gauge.used")} ${shareText(share.used)}% / ${t(
                    "shoal.shift.plan.given",
                    {
                      share: shareText(share.given),
                      quota: quotaName(t, window.window),
                    },
                  )}`,
              ]
                .filter(Boolean)
                .join(" · ")}
        </span>
        <AskedWords
          shift={shift}
          className="block truncate text-caption text-fg-3"
        />
      </div>
      <Button
        variant="neutral"
        size="compact"
        className={cn("shrink-0", waits && "shoal-sand-button")}
        onClick={onOpen}
      >
        {t("shoal.shift.home.open")}
      </Button>
    </section>
  );
}
