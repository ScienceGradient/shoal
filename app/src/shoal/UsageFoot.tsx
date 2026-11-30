import { useTranslation } from "react-i18next";
import type { AppId } from "@/lib/api";
import { APP_DISPLAY_NAME, AppGlyph } from "@/components/shell/AppGlyph";
import { HoverTip } from "@/components/ui/hover-tip";
import { useQuotaDisplay } from "@/components/quota/useQuotaDisplay";
import { cn } from "@/lib/utils";
import { forecast, type QuotaWindow } from "./agents";
import { tightest } from "./harness";
import { MeterBar, leftClass, paceAt } from "./Meter";

/**
 * What is left of each subscription, kept at the foot of the sidebar as a status bar keeps it (Orca's usage meters
 * in its status bar): per client its glyph, a short bar and the figure of its tightest window. It is there on every
 * page, so a panel of many sessions always shows what they draw on; a click opens Usage, which this row stands for.
 */
export function UsageFoot({
  windows,
  now,
  onOpen,
}: {
  windows: QuotaWindow[];
  now: number;
  onOpen: () => void;
}) {
  const { t } = useTranslation();
  const display = useQuotaDisplay();
  const shown = [...new Set(windows.map((w) => w.app))]
    .map((app) => tightest(windows.filter((w) => w.app === app)))
    .filter((w): w is QuotaWindow => w != null)
    .slice(0, 3);
  if (shown.length === 0) return null;
  const figure = (w: QuotaWindow) =>
    display === "used" ? 100 - w.line.left : w.line.left;
  const said = shown.map((w) => ({
    key: w.app,
    text: `${APP_DISPLAY_NAME[w.app as AppId] ?? w.app} · ${w.label} · ${
      display === "used"
        ? t("quota.used", { value: figure(w) })
        : t("shoal.plans.left", { left: w.line.left })
    }`,
  }));
  return (
    <HoverTip
      side="right"
      disableHoverableContent
      content={
        <span className="flex flex-col gap-0.5">
          {said.map((line) => (
            <span key={line.key}>{line.text}</span>
          ))}
        </span>
      }
    >
      <button
        type="button"
        onClick={onOpen}
        aria-label={[t("nav.usage"), ...said.map((l) => l.text)].join(" · ")}
        className="mx-2 flex h-7 w-[220px] shrink-0 items-center gap-3 rounded-control px-2 transition-colors hover:bg-subtle"
      >
        {shown.map((w) => {
          const ahead = forecast(w.line, now);
          return (
            <span
              key={w.app}
              className="flex min-w-0 flex-1 items-center gap-1.5"
            >
              <AppGlyph app={w.app as AppId} size={14} />
              <MeterBar
                left={w.line.left}
                unused={ahead?.kind === "unused" ? ahead.percent : 0}
                pace={paceAt(w, now)}
                display={display}
                className="min-w-5 flex-1"
              />
              <span
                className={cn(
                  "shrink-0 font-mono text-badge tabular-nums",
                  leftClass(w),
                )}
              >
                {figure(w)}%
              </span>
            </span>
          );
        })}
      </button>
    </HoverTip>
  );
}
