import { useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { listen } from "@tauri-apps/api/event";
import { deeplinkApi, type PendingDeepLink } from "@/lib/api/deeplink";
import { toast } from "@/lib/toast";
import { errorText } from "./errors";
import { shiftApi } from "./shift";
import { readDelegation } from "./delegation";
import type { OrderStart } from "./ShiftOrder";
import { shoalApi } from "@/lib/api/shoal";
import { requestSend, rereadLink } from "./link";

/**
 * Takes the `shoal://` links the backend holds for the page: a task sent from its page on the site goes to the spare
 * page, which opens its sheet; a link the workbench cannot read is said as that. A link is read without clearing it
 * and acknowledged by its number only once shown, so one read before the window closed is still there for the next.
 * Who is signed in here is read again before a task is handed on: a computer signed in at a terminal a moment ago
 * gets the task's sheet, not the offer to connect.
 */
export function DeepLinks({
  onOrder,
}: {
  onOrder?: (order: OrderStart) => void;
}) {
  const openOrder = useRef(onOrder);
  openOrder.current = onOrder;
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  // The effect runs once per mount and must not depend on t: the language is corrected at startup, which replaces t,
  // and a rebuilt effect would drop the link being handled.
  const tRef = useRef(t);
  useEffect(() => {
    tRef.current = t;
  }, [t]);
  // The number of the link shown last: a repeated notice of the same link is handled once
  const shownIdRef = useRef<number | null>(null);

  useEffect(() => {
    let disposed = false;
    // One read at a time: a notice that comes meanwhile is counted and read after. Read in parallel, a late answer
    // about an older link would replace a newer one already shown and cleared.
    let running = false;
    let rerun = false;
    // A send waits for the spare page to take it; a link that comes meanwhile does not wait behind it (the send stays
    // parked for the page, and the backend already holds the newer link)
    let newer: (() => void) | null = null;
    // how many notices of a link came so far
    let notices = 0;

    const showPending = async (pending: PendingDeepLink): Promise<boolean> => {
      if (disposed) return false;
      if (pending.kind === "order") {
        try {
          const [link, active] = await Promise.all([
            shoalApi.link(),
            shiftApi.now(),
          ]);
          const d = readDelegation(pending.draft, link.site);
          if (disposed) return false;
          if (!link.agents.some((a) => a.key)) throw new Error();
          if (active && active.state !== "ended") {
            toast.error(tRef.current("shoal.shift.order.activeOrder"));
            return true;
          }
          openOrder.current?.({
            source: {
              kind: "shoal",
              site: link.site,
              scope: [],
              first: d.first,
              singleTask: !d.repeat,
            },
            asked: d.say,
            tokens: d.tokens,
            points: d.points,
          });
        } catch {
          toast.error(tRef.current("shoal.shift.order.invalidFile"));
        }
        return true;
      }
      if (pending.kind === "send") {
        const before = notices;
        await rereadLink(queryClient);
        if (disposed) return false;
        // shown once the spare page took it (its sheet, or why not); a window closed before never gets here, and the
        // backend keeps the link for the next one
        await new Promise<void>((settle) => {
          newer = settle;
          void requestSend(pending).then(settle);
          // nor does a link that came while who is here was read
          if (notices !== before) settle();
        });
        newer = null;
        return true;
      }
      console.error("Deep link error:", pending);
      // it stays until closed: on a cold start it comes up while the window is still loading, and a timed one could be gone unread
      toast.error(tRef.current("shoal.send.badLink"), {
        description: errorText(tRef.current, pending.error),
        duration: Infinity,
        closeButton: true,
      });
      return true;
    };

    const processOnce = async () => {
      try {
        const entry = await deeplinkApi.peekPendingDeeplink();
        if (!entry || disposed) return;
        if (entry.id === shownIdRef.current) {
          // shown, but the last acknowledgement did not arrive
          await deeplinkApi.ackPendingDeeplink(entry.id);
          return;
        }
        if (!(await showPending(entry.link))) return;
        shownIdRef.current = entry.id;
        // a link that came meanwhile has another number: this does not clear it, and the next read shows it
        await deeplinkApi.ackPendingDeeplink(entry.id);
      } catch (error) {
        console.error("Failed to process pending deep link:", error);
      }
    };

    const processPending = async () => {
      if (disposed) return;
      if (running) {
        rerun = true;
        return;
      }
      running = true;
      try {
        do {
          rerun = false;
          await processOnce();
        } while (rerun && !disposed);
      } finally {
        running = false;
      }
    };

    const unlisten = listen("deeplink-pending", () => {
      notices += 1;
      newer?.();
      void processPending();
    });
    // On a cold start the link arrives before this mounts: read once after mounting
    void unlisten.then(() => processPending());

    return () => {
      disposed = true;
      void unlisten.then((fn) => fn());
    };
  }, [queryClient]);

  return null;
}
