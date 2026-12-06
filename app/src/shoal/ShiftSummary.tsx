import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { GitBranch } from "lucide-react";
import { SessionMarkdown } from "@/components/sessions/reader/SessionMarkdown";
import {
  formatTokensCompact,
  getLocaleFromLanguage,
  getResolvedLang,
} from "@/components/usage/format";
import { useMoneyFormat } from "@/hooks/useMoneyFormat";
import { cn } from "@/lib/utils";
import { countdown, shortPath } from "./agents";
import { useShoalLink } from "./link";
import { enter } from "./motion";
import { countStates, shareOf, shareText, tightest, type Shift } from "./shift";
import { ShiftBoard } from "./ShiftBoard";
import { quotaName } from "./ShiftBudget";

/** A sentence with its figures set large in the display face, as a stat's digits are */
function Big({ text }: { text: string }) {
  return (
    <span className="whitespace-nowrap">
      {text.split(/(\d[\d.,]*%?)/).map((part, i) =>
        i % 2 ? (
          <span
            key={i}
            className="font-display text-[30px] font-light leading-9 tabular-nums text-fg-1"
          >
            {part}
          </span>
        ) : (
          part
        ),
      )}
    </span>
  );
}

/**
 * What a shift came to, once it ended. First the figures: the pieces and how many were merged in, the quota used
 * against what was given, and for work from Shoal whose name it is counted under (quietly beside them, what the
 * sessions come to at API prices and the time). Then every piece with its result, the lead's own words, and beside
 * them what there is to keep of it (`aside`: the card). For a project of the person's own, the branch the merged
 * work was fetched into, once they took it back.
 */
export function ShiftSummary({
  shift,
  branch,
  aside,
  onOpenSession,
}: {
  shift: Shift;
  /** Where the work was fetched into, once "Take the work back" was pressed */
  branch: string | null;
  aside?: ReactNode;
  onOpenSession: (terminal: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const locale = getLocaleFromLanguage(getResolvedLang(i18n));
  const { moneyShort } = useMoneyFormat();
  const { data: link } = useShoalLink();
  const merged = countStates(shift.board).merged;
  const took = (shift.endedAt ?? shift.startedAt) - shift.startedAt;
  const window = tightest(shift);
  const share = window ? shareOf(window) : null;
  const person = shift.source.kind === "shoal" ? link?.operator : null;

  return (
    <div
      id="main-content"
      className="shoal-wide min-h-0 flex-1 overflow-y-auto scroll-stable"
    >
      <div
        className={cn(
          enter("shoal-enter-stagger"),
          "max-w-[1480px] px-7 pb-10 pt-5",
        )}
      >
        <div
          className={cn(
            "grid grid-cols-1 items-start gap-x-10 gap-y-6",
            // the card stands beside the figures where the window has the room, under them otherwise
            aside && "min-[1240px]:grid-cols-[minmax(0,1fr)_560px]",
          )}
        >
          <section
            aria-label={t("shoal.shift.summary.one")}
            className="min-w-0"
          >
            {/* the figures a person looks for first, large; what the sessions came to, quiet under them */}
            <div className="border-b border-border pb-4">
              <p
                title={t("shoal.story.receipt.measured")}
                className="m-0 flex min-w-0 flex-wrap items-baseline gap-x-7 gap-y-1 text-body text-fg-2"
              >
                <Big
                  text={`${t("shoal.shift.summary.pieces", { count: shift.board.length })} · ${t("shoal.shift.summary.merged", { count: merged })}`}
                />
                {window && share && (
                  <span className="whitespace-nowrap">
                    <Big
                      text={t("shoal.shift.summary.used", {
                        share: shareText(share.used),
                        quota: quotaName(t, window.window),
                      })}
                    />
                    {/* what it was given, beside it and quieter */}
                    {` · ${t("shoal.shift.summary.given", { share: shareText(share.given) })}`}
                  </span>
                )}
                {person && (
                  <span className="whitespace-nowrap">
                    {t("shoal.shift.summary.under")}{" "}
                    <span className="font-display text-[26px] font-light leading-9 text-fg-1">
                      @{person}
                    </span>{" "}
                    {t("shoal.shift.summary.underEnd")}
                  </span>
                )}
              </p>
              <p className="m-0 mt-2 flex flex-wrap gap-x-4 text-caption tabular-nums text-fg-3">
                <span>{countdown(Math.max(took, 60_000))}</span>
                <span title={t("shoal.story.receipt.costHint")}>
                  ≈{moneyShort(shift.spent.usd)}
                </span>
                <span>
                  {t("shoal.story.receipt.tokens", {
                    n: formatTokensCompact(shift.spent.tokens, locale),
                  })}
                </span>
                <span title={t("shoal.shift.gauge.costHint")}>
                  {t("shoal.shift.summary.cost", {
                    cost: `≈${moneyShort(shift.spent.keeper.usd)}`,
                  })}
                </span>
              </p>
            </div>

            {branch && shift.source.kind === "own" && (
              <p
                role="status"
                className="m-0 flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-b border-border py-3 text-body text-fg-1"
              >
                <GitBranch className="h-3.5 w-3.5 shrink-0 text-fg-3" />
                <span className="font-mono text-caption">{branch}</span>
                <span className="text-fg-2">
                  {t("shoal.shift.summary.taken", {
                    folder: shortPath(shift.source.folder),
                  })}
                </span>
              </p>
            )}

            <div className="pt-5">
              <h2 className="m-0 mb-2 flex items-center gap-2 font-mono text-badge font-medium uppercase tracking-[0.08em] text-fg-3">
                {t("shoal.shift.summary.said")}
              </h2>
              {shift.receipt ? (
                <SessionMarkdown
                  content={shift.receipt}
                  className="max-w-[68ch] select-text text-body text-fg-1"
                />
              ) : (
                <p className="m-0 text-body text-fg-3">
                  {t("shoal.shift.summary.none")}
                </p>
              )}
            </div>
          </section>
          {aside}
        </div>
        <ShiftBoard
          shift={shift}
          mode="done"
          onOpenSession={onOpenSession}
          className="min-w-0 pt-8"
        />
      </div>
    </div>
  );
}
