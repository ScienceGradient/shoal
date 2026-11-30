import { useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { ExternalLink, Plug } from "lucide-react";
import type { AppId } from "@/lib/api";
import { providersApi, settingsApi } from "@/lib/api";
import { subscriptionApi } from "@/lib/api/subscription";
import { subscriptionKeys } from "@/lib/query/subscription";
import type { Provider } from "@/types";
import { useSettings } from "@/hooks/useSettings";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { APP_DISPLAY_NAME, AppGlyph } from "@/components/shell/AppGlyph";
import { HelpTip } from "@/components/ui/help-tip";
import { Switch } from "@/components/ui/switch";
import UsageFooter from "@/components/UsageFooter";
import { TONE_TEXT } from "@/components/quota/QuotaLines";
import {
  getLocaleFromLanguage,
  getResolvedLang,
} from "@/components/usage/format";
import { cn } from "@/lib/utils";
import {
  QUOTA_APPS,
  quotaWindows,
  resetPhrase,
  useAgentQuotasState,
  useTick,
  type QuotaWindow,
} from "./agents";
import { useShoalLink } from "./link";
import { SourceTag } from "./SourceTag";

/** The clients whose model sources can carry a usage query, in the sidebar's order */
export const PLAN_APPS: AppId[] = [
  "claude",
  "codex",
  "gemini",
  "opencode",
  "kimi",
  "mcode",
];

/** The clients whose plan can also be read by asking the vendor with the client's own sign-in */
export const READS_WITH_SIGN_IN: AppId[] = [
  "claude",
  "codex",
  "gemini",
  "grokbuild",
];

/**
 * The rows of the subscriptions: each client with a reading, and each client shown in the sidebar that can be read
 * with its sign-in, so how it is read can be chosen before anything was read (Gemini CLI reports nothing itself).
 */
export function planRows(read: AppId[], shown: AppId[]): AppId[] {
  return QUOTA_APPS.filter(
    (app) =>
      read.includes(app) ||
      (READS_WITH_SIGN_IN.includes(app) && shown.includes(app)),
  );
}

/** Each subscription's windows, the client's order kept, shortest window first */
export function windowsByApp(windows: QuotaWindow[]): [AppId, QuotaWindow[]][] {
  const by = new Map<AppId, QuotaWindow[]>();
  for (const w of windows) by.set(w.app, [...(by.get(w.app) ?? []), w]);
  return [...by];
}

/** The model sources with a usage query switched on (a coding plan's quota, a balance), per client */
export function cardsWithUsage(
  apps: AppId[],
  providers: (Record<string, Provider> | undefined)[],
): { app: AppId; provider: Provider }[] {
  return apps.flatMap((app, i) =>
    Object.values(providers[i] ?? {})
      .filter((p) => p.meta?.usage_script?.enabled)
      .sort((a, b) => (a.sortIndex ?? 0) - (b.sortIndex ?? 0))
      .map((provider) => ({ app, provider })),
  );
}

/**
 * Plans at a glance: what each subscription has left (what the client reports, or read with its sign-in, as chosen
 * here) and what each model source with a usage query has left (a coding plan's quota, a balance), each with where the
 * number comes from.
 */
export function PlansPage({
  apps,
  tabs,
}: {
  /** The clients shown in the sidebar */
  apps: AppId[];
  tabs?: React.ReactNode;
}) {
  const { t, i18n } = useTranslation();
  const { data: link } = useShoalLink();
  const site = link?.site || "https://shoal.club";
  const locale = getLocaleFromLanguage(getResolvedLang(i18n));
  const now = useTick(60_000);
  const { quotas, pending } = useAgentQuotasState(QUOTA_APPS);
  const subscriptions = useMemo(
    () => new Map(windowsByApp(quotaWindows(t, quotas))),
    [t, quotas],
  );
  const rows = planRows([...subscriptions.keys()], apps);

  // How a client's plan is read: what it reports itself (none set), or with its sign-in
  const { settings, autoSaveSettings } = useSettings();
  const queryClient = useQueryClient();
  const readWithSignIn = async (app: AppId, on: boolean) => {
    const ways = { ...settings?.quotaReadWays };
    if (on) ways[app] = "credential";
    else delete ways[app];
    try {
      if (!(await autoSaveSettings({ quotaReadWays: ways }))) return;
    } catch {
      return; // useSettings said why
    }
    // the person changed it: read it that way now, not when the cadence comes round
    await queryClient
      .fetchQuery({
        queryKey: subscriptionKeys.quota(app),
        queryFn: () => subscriptionApi.getQuota(app, true),
        staleTime: 0,
      })
      .catch(() => undefined);
  };
  const providers = useQueries({
    queries: PLAN_APPS.map((app) => ({
      queryKey: ["shoal", "plans", "providers", app],
      queryFn: () => providersApi.getAll(app),
      staleTime: 60_000,
    })),
  });
  const cards = cardsWithUsage(
    PLAN_APPS,
    providers.map((q) => q.data),
  );

  return (
    <>
      <AppPageHeader
        icon={<Plug className="h-5 w-5" strokeWidth={1.5} />}
        title={t("appPage.providers")}
        titleExtra={tabs && <span className="ms-2 flex shrink-0">{tabs}</span>}
      />
      <div
        id="main-content"
        className="min-h-0 flex-1 overflow-y-auto scroll-stable"
      >
        <div className="max-w-3xl space-y-10 px-6 pb-10 pt-4">
          <section className="space-y-2">
            <h2 className="font-mono text-badge text-fg-3">
              {t("shoal.plans.subscriptions")}
            </h2>
            {rows.length === 0 ? (
              <p className="text-body text-fg-2">
                {pending ? "…" : t("shoal.plans.noSubscriptions")}
              </p>
            ) : (
              <ul className="divide-y divide-border border-y border-border">
                {rows.map((app) => {
                  const windows = subscriptions.get(app) ?? [];
                  const source = quotas.get(app)?.source;
                  return (
                    <li
                      key={app}
                      className="flex items-start gap-4 py-4"
                      data-testid={`plan-${app}`}
                    >
                      <AppGlyph app={app} size={20} className="mt-0.5" />
                      <div className="w-28 shrink-0 text-body font-medium text-fg-1">
                        {t(`apps.${app}`)}
                      </div>
                      <div className="min-w-0 flex-1">
                        {windows.length === 0 && (
                          <p className="text-body text-fg-3">
                            {pending ? "…" : t("shoal.plans.notRead")}
                          </p>
                        )}
                        <ul className="space-y-1.5">
                          {windows.map((w) => (
                            <li
                              key={w.label}
                              className="grid grid-cols-[6rem_minmax(60px,1fr)_13.5rem] items-center gap-3 text-body"
                            >
                              <span className="truncate text-fg-2">
                                {w.label}
                              </span>
                              <span
                                aria-hidden="true"
                                className="flex h-1.5 overflow-hidden rounded-full bg-[color-mix(in_srgb,var(--data-teal)_13%,transparent)]"
                              >
                                {Number.isFinite(w.line.left) && (
                                  <span
                                    className="bg-data-teal"
                                    style={{ width: `${100 - w.line.left}%` }}
                                  />
                                )}
                              </span>
                              <span className="flex items-baseline gap-2 whitespace-nowrap">
                                <span
                                  className={cn(
                                    "tabular-nums",
                                    w.line.tone === "normal"
                                      ? "text-fg-1"
                                      : TONE_TEXT[w.line.tone],
                                  )}
                                >
                                  {Number.isFinite(w.line.left)
                                    ? t("shoal.plans.left", {
                                        left: w.line.left,
                                      })
                                    : "—"}
                                </span>
                                <span className="text-caption text-fg-3">
                                  {resetPhrase(t, w.line.resetsAt, locale, now)}
                                </span>
                              </span>
                            </li>
                          ))}
                        </ul>
                        {READS_WITH_SIGN_IN.includes(app) && (
                          <div className="mt-2 flex items-center gap-1">
                            <label className="flex w-fit cursor-pointer items-center gap-2 text-caption text-fg-2">
                              <Switch
                                size="sm"
                                aria-label={t("shoal.plans.readWithSignIn")}
                                checked={
                                  settings?.quotaReadWays?.[app] ===
                                  "credential"
                                }
                                disabled={!settings}
                                onCheckedChange={(on) =>
                                  void readWithSignIn(app, on)
                                }
                              />
                              {t("shoal.plans.readWithSignIn")}
                            </label>
                            <HelpTip title={t("shoal.plans.readWithSignIn")}>
                              {t("shoal.plans.readWithSignInHelp", {
                                app: APP_DISPLAY_NAME[app],
                              })}
                            </HelpTip>
                          </div>
                        )}
                      </div>
                      {windows.length > 0 && (
                        <SourceTag
                          kind={source ?? "official"}
                          app={app}
                          readAt={windows[0]?.readAt ?? null}
                          now={now}
                        />
                      )}
                    </li>
                  );
                })}
              </ul>
            )}
          </section>

          {cards.length > 0 && (
            <section className="space-y-2">
              <h2 className="font-mono text-badge text-fg-3">
                {t("shoal.plans.cards")}
              </h2>
              <ul className="divide-y divide-border border-y border-border">
                {cards.map(({ app, provider }) => (
                  <li
                    key={`${app}-${provider.id}`}
                    className="flex items-start gap-4 py-4"
                  >
                    <AppGlyph app={app} size={20} className="mt-0.5" />
                    <div className="w-28 shrink-0">
                      <div className="truncate text-body font-medium text-fg-1">
                        {provider.name}
                      </div>
                      <div className="truncate text-caption text-fg-3">
                        {t(`apps.${app}`)}
                      </div>
                    </div>
                    <div className="min-w-0 flex-1">
                      <UsageFooter
                        provider={provider}
                        providerId={provider.id}
                        appId={app}
                        usageEnabled
                      />
                    </div>
                  </li>
                ))}
              </ul>
            </section>
          )}
          <button
            type="button"
            onClick={() => void settingsApi.openExternal(`${site}/plans`)}
            className="inline-flex items-center gap-1.5 text-caption text-fg-3 hover:text-fg-1"
          >
            <ExternalLink className="h-3.5 w-3.5" />
            {t("shoal.plans.catalog")}
          </button>
        </div>
      </div>
    </>
  );
}
