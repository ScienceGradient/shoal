import { useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { OutsideSession } from "@/lib/api/shoal";
import { useSessionTranscript } from "@/lib/query/sessions";
import { SessionReader } from "@/components/sessions/reader/SessionReader";
import { Button } from "@/components/ui/button";
import { toast } from "@/lib/toast";
import { extractErrorMessage } from "@/utils/errorUtils";
import { CLIENT_NAMES } from "./start";
import { outsideState, readerMeta, useContinueOutside } from "./outside";

/** The record is read again at most this often while the session writes */
export const RELOAD_MS = 10_000;

/**
 * A session at work outside the workbench, read as it goes: the Sessions page's reader on its file, read again as the
 * session (or a subagent of it) writes, at most every `RELOAD_MS`. Read only: in place of resuming, what it is doing
 * and, once stopped, continuing it here as a copy; it cannot be deleted from here.
 */
export function OutsideReader({
  session,
  now,
  onBack,
}: {
  session: OutsideSession;
  now: number;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const transcript = useSessionTranscript(session.app, session.sourcePath);
  const [going, go] = useContinueOutside();

  // read again when it has written since, no more often than RELOAD_MS
  const read = useRef({ at: Date.now(), written: session.lastActiveAt });
  const { refetch } = transcript;
  useEffect(() => {
    if (session.lastActiveAt <= read.current.written) return;
    const wait = Math.max(0, read.current.at + RELOAD_MS - Date.now());
    const timer = window.setTimeout(() => {
      read.current = { at: Date.now(), written: session.lastActiveAt };
      void refetch();
    }, wait);
    return () => window.clearTimeout(timer);
  }, [session.lastActiveAt, refetch]);

  const copy = useCallback(async (text: string, message: string) => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success(message);
    } catch (error) {
      toast.error(extractErrorMessage(error));
    }
  }, []);

  const state = outsideState(session, now);
  const live = (
    <span className="flex shrink-0 items-center gap-3">
      <span className="text-caption tabular-nums text-fg-2">
        {state.kind === "active" ? (
          <span className="inline-flex items-center gap-1.5">
            <span
              aria-hidden="true"
              className="h-1.5 w-1.5 rounded-full bg-data-teal"
            />
            {t("shoal.now.active")}
          </span>
        ) : state.kind === "busy" ? (
          t("shoal.now.busyQuiet", { count: state.minutes })
        ) : (
          t("shoal.now.stoppedAgo", { count: state.minutes })
        )}
      </span>
      {state.kind === "stopped" && (
        <Button
          variant="neutral"
          size="regular"
          disabled={going !== null}
          onClick={() => go(session)}
        >
          {t("shoal.now.continueHere")}
        </Button>
      )}
    </span>
  );

  return (
    <SessionReader
      session={readerMeta(session)}
      appName={CLIENT_NAMES[session.app]}
      transcript={transcript}
      listQuery=""
      launchTerminal={null}
      hasPrev={false}
      hasNext={false}
      onPrev={() => undefined}
      onNext={() => undefined}
      onBack={onBack}
      onLaunch={() => undefined}
      onCopy={(text, message) => void copy(text, message)}
      onReload={() => {
        read.current = { at: Date.now(), written: session.lastActiveAt };
        void refetch();
      }}
      onDelete={() => undefined}
      live={live}
    />
  );
}
