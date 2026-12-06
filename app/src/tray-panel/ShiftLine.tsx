import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import { Square } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  SHIFT_CHANGED,
  shareText,
  shiftApi,
  type ShiftTray,
} from "@/shoal/shift";
import { StateDot } from "@/shoal/StateDot";

/**
 * A shift in the tray's panel, while there is one to say: how it is going and what it has used of what it was given
 * ("On shift · used 6.4% / 16%"), a thin bar of that, how many helpers are at work and when it stops, and the way to
 * stop it. The line leads to the shift's page. Read when the panel is shown and whenever the shift changes.
 */
export function ShiftLine({
  refreshKey,
  onOpen,
  focusRing,
}: {
  /** Changes every time the panel is shown */
  refreshKey: number;
  onOpen: () => void;
  focusRing?: string;
}) {
  const { t, i18n } = useTranslation();
  const [tray, setTray] = useState<ShiftTray | null>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(
    () =>
      shiftApi
        .tray()
        .then(setTray)
        .catch(() => setTray(null)),
    [],
  );
  useEffect(() => {
    void load();
  }, [load, refreshKey]);
  useEffect(() => {
    let off: (() => void) | undefined;
    let disposed = false;
    void listen(SHIFT_CHANGED, () => void load()).then((unlisten) => {
      if (disposed) unlisten();
      else off = unlisten;
    });
    return () => {
      disposed = true;
      off?.();
    };
  }, [load]);

  if (!tray || tray.state === "ended") return null;
  const shares = tray.usedShare != null && tray.givenShare != null;
  const part =
    shares && tray.givenShare
      ? Math.min(1, tray.usedShare! / tray.givenShare)
      : 0;
  const waits = tray.state === "confirm";
  const stop = async () => {
    setBusy(true);
    try {
      await shiftApi.end(tray.id);
      await load();
    } catch {
      // the page says what went wrong when it is opened: the panel only keeps its line
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      data-nav="shift"
      className={cn(
        "mb-0.5 rounded-[10px] px-2.5 py-2",
        waits && "shoal-sand-band",
      )}
    >
      <div className="flex items-center gap-2.5">
        <button
          type="button"
          onClick={onOpen}
          className={cn(
            "flex min-w-0 flex-1 items-center gap-2.5 rounded text-left",
            focusRing,
          )}
        >
          <StateDot
            state={
              waits
                ? "waiting"
                : tray.state === "running" || tray.state === "planning"
                  ? "working"
                  : "idle"
            }
          />
          <span
            className={cn(
              "min-w-0 flex-1 truncate text-[13px] font-medium tabular-nums",
              waits && "text-waiting-text",
            )}
          >
            {t(`shoal.shift.is.${tray.state}`)}
            {shares &&
              ` · ${t("shoal.shift.tray.used", {
                used: shareText(tray.usedShare!),
                given: shareText(tray.givenShare!),
              })}`}
          </span>
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => void stop()}
          className={cn(
            "inline-flex shrink-0 items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground hover:text-foreground disabled:opacity-40",
            focusRing,
          )}
        >
          <Square className="h-2.5 w-2.5" strokeWidth={2.5} />
          {t("shoal.shift.stop")}
        </button>
      </div>
      {shares && (
        <div
          role="img"
          aria-label={t("shoal.shift.tray.used", {
            used: shareText(tray.usedShare!),
            given: shareText(tray.givenShare!),
          })}
          className="ms-[18px] mt-1.5 h-1 overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--data-teal)_16%,transparent)]"
        >
          <span
            className="block h-full min-w-[3px] rounded-full bg-data-teal"
            style={{ width: `${part * 100}%` }}
          />
        </div>
      )}
      <div className="ms-[18px] mt-1 truncate text-xs tabular-nums text-muted-foreground">
        {[
          t("shoal.shift.tray.helpers", { count: tray.helpers }),
          tray.stopsAt != null &&
            t("shoal.shift.gauge.stops", {
              time: new Date(tray.stopsAt).toLocaleTimeString(i18n.language, {
                hour: "numeric",
                minute: "2-digit",
                hour12: false,
              }),
            }),
        ]
          .filter(Boolean)
          .join(" · ")}
      </div>
    </div>
  );
}
