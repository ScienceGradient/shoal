import { useTranslation } from "react-i18next";
import { AlertTriangle } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { settingsApi, type AppId } from "@/lib/api";
import { isWindows } from "@/lib/platform";
import { APP_DISPLAY_NAME, AppGlyph } from "@/components/shell/AppGlyph";
import type { ToolVersion } from "@/components/apps/useToolManagement";
import { Button } from "@/components/ui/button";
import { useSettingsQuery } from "@/lib/query/queries";
import {
  quotaGap,
  useAgentActivityState,
  type QuotaGap,
  type QuotaMiss,
} from "./agents";

/** A client whose plan shows no window, and why */
export interface ShownGap {
  app: AppId;
  gap: QuotaGap;
}

const NO_INSTALLS: ToolVersion[] = [];

export function useQuotaInstalls(apps: AppId[], enabled = true) {
  const windows = isWindows();
  const tools = apps.filter(
    (app) =>
      app === "gemini" || (windows && (app === "claude" || app === "agy")),
  );
  const { data, isPending } = useQuery({
    queryKey: ["shoal", "quota-installs", tools],
    queryFn: () => settingsApi.getToolVersions(tools, undefined, true),
    enabled: enabled && tools.length > 0,
  });
  return {
    installs: data ?? NO_INSTALLS,
    pending: enabled && tools.length > 0 && isPending,
  };
}

/** List missing readings for clients with local activity or another known installation. */
export function useQuotaGaps(
  misses: QuotaMiss[],
  installs: ToolVersion[],
): ShownGap[] {
  const { data: settings } = useSettingsQuery();
  const { activity } = useAgentActivityState({ poll: false });
  return misses.flatMap(({ app, quota, failed }) => {
    const install = installs.find(({ name }) => name === app);
    const cliInstalled = Boolean(
      install?.version || install?.installed_but_broken,
    );
    const way = settings?.quotaReadWays?.[app];
    const gap =
      !failed &&
      quota?.credentialStatus === "not_found" &&
      install?.desktop_app_detected &&
      !cliInstalled
        ? "desktopCliMissing"
        : quotaGap(
            app,
            quota,
            failed,
            way,
            install?.managed_by === "claude_desktop",
          );
    if (!gap) return [];
    const needsActivity =
      gap === "noCommand" ||
      gap === "readBySignIn" ||
      (gap === "signIn" &&
        way !== "credential" &&
        quota?.credentialStatus === "not_found");
    const knownClient = activity.has(app) || cliInstalled;
    if (needsActivity && !knownClient) return [];
    return [{ app, gap }];
  });
}

/** What the person can do about a gap: the page where it is done, if there is one */
const NEXT: Partial<Record<QuotaGap, "signIn" | "plans">> = {
  // New session installs a client and runs its own sign-in, in a terminal here
  noCommand: "signIn",
  desktopSignIn: "signIn",
  desktopCliMissing: "signIn",
  signIn: "signIn",
  expired: "signIn",
  unreadable: "signIn",
  readBySignIn: "plans",
};

/** One line per client whose plan shows no window: why, and the page that fixes it. */
export function QuotaGaps({
  gaps,
  onOpenSignIn,
  onOpenPlans,
}: {
  gaps: ShownGap[];
  /** New session, where a client is installed and signed in */
  onOpenSignIn?: () => void;
  onOpenPlans?: () => void;
}) {
  const { t } = useTranslation();
  if (gaps.length === 0) return null;
  return (
    <section aria-label={t("shoal.quotaGap.title")} className="mt-4">
      <h3 className="text-caption text-fg-2">{t("shoal.quotaGap.title")}</h3>
      <ul className="mt-1.5 divide-y divide-border rounded-panel border border-border">
        {gaps.map(({ app, gap }) => {
          const next = NEXT[gap];
          const open =
            next === "signIn"
              ? onOpenSignIn
              : next === "plans"
                ? onOpenPlans
                : undefined;
          return (
            <li
              key={app}
              data-gap={gap}
              className="flex flex-wrap items-center gap-3 px-4 py-2.5"
            >
              <AppGlyph app={app} size={16} />
              <div className="min-w-0 flex-1 basis-40">
                <div className="flex items-center gap-1.5 text-body text-fg-1">
                  {APP_DISPLAY_NAME[app]}
                  {gap !== "failed" && gap !== "refreshing" && (
                    <AlertTriangle
                      aria-hidden="true"
                      className="h-3.5 w-3.5 text-warning-text"
                    />
                  )}
                </div>
                <p className="text-caption text-fg-2">
                  {t(`shoal.quotaGap.${gap}`, { name: APP_DISPLAY_NAME[app] })}
                </p>
              </div>
              {open && (
                <Button variant="neutral" size="compact" onClick={open}>
                  {gap === "desktopSignIn" ||
                  gap === "desktopCliMissing" ||
                  gap === "noCommand"
                    ? t("shoal.quotaGap.action.openNewSession")
                    : t(`shoal.quotaGap.action.${next}`)}
                </Button>
              )}
            </li>
          );
        })}
      </ul>
    </section>
  );
}
