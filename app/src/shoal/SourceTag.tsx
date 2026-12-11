import { useTranslation } from "react-i18next";
import type { AppId } from "@/lib/api";
import { APP_DISPLAY_NAME } from "@/components/shell/AppGlyph";
import { formatRelativeTime } from "@/components/usage/format";

/**
 * Where a number comes from and when it was read: "from Claude Code · 1 min ago" for what a client itself reports,
 * "with its sign-in" for what its vendor answered when asked with the client's sign-in, "official" for a reading that
 * does not say how it was taken, "estimate" for what the workbench works out from local sessions. Unreadable numbers
 * say so instead of guessing.
 */
export function SourceTag({
  kind,
  app,
  wrap = false,
  readAt,
  now,
}: {
  kind: "official" | "estimate" | "client" | "credential";
  /** The client, which `client` names */
  app?: AppId;
  wrap?: boolean;
  readAt?: number | null;
  now: number;
}) {
  const { t } = useTranslation();
  return (
    <span
      className={`${wrap ? "break-words" : "whitespace-nowrap"} font-mono text-badge font-light text-fg-3`}
    >
      {t(`shoal.source.${kind}`, { app: app ? APP_DISPLAY_NAME[app] : "" })}
      {readAt ? ` · ${formatRelativeTime(readAt, t, now)}` : ""}
    </span>
  );
}
