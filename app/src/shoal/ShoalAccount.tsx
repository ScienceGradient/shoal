import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Loader2, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AppGlyph } from "@/components/shell/AppGlyph";
import type { AppId } from "@/lib/api";
import { shoalApi, type KitDoctor, type KitStatus } from "@/lib/api/shoal";
import { cn } from "@/lib/utils";
import {
  isPaired,
  openPairing,
  shoalLinkKey,
  siteHost,
  useShoalLink,
  useSpaces,
  workspacesKey,
} from "./link";
import { kitStatusKey } from "./kit";
import { errorText } from "./errors";
import { ShoalComputer } from "./ShoalComputer";

const clock = (at: number) =>
  new Date(at * 1000).toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  });

type Busy = "check" | "update" | "node" | "report" | "disconnect";

const nodeNewerKey = ["shoal", "node", "newer"] as const;

/**
 * Shoal in Settings · Accounts: who this computer is connected as and its agents, as the `shoal` command signed them
 * in; checking every part of it again, updating the command (and, where the command runs on a Node.js the app
 * fetched and nodejs.org has a newer 22, that one), disconnecting; what is sent to Shoal (the same list as the
 * plan), the last twenty reports, and under them each client on this computer (ShoalComputer).
 */
export function ShoalAccount() {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { data: link } = useShoalLink();
  const paired = isPaired(link);
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState<Busy | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [doctor, setDoctor] = useState<KitDoctor | null>(null);
  const { data: log, refetch } = useQuery({
    queryKey: ["shoal", "reports"],
    queryFn: shoalApi.reportLog,
    enabled: paired,
    refetchInterval: 30_000,
  });
  const { data: spaces } = useSpaces(paired);
  // nodejs.org is asked only where the command runs on a Node.js the app fetched; an hour is soon enough again
  const { data: newerNode } = useQuery({
    queryKey: nodeNewerKey,
    queryFn: shoalApi.nodeNewer,
    enabled: paired,
    staleTime: 3_600_000,
    retry: false,
  });

  const act = async (kind: Busy, work: () => Promise<unknown>) => {
    setBusy(kind);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(errorText(t, e));
    } finally {
      setBusy(null);
      void queryClient.invalidateQueries({ queryKey: shoalLinkKey });
      void queryClient.invalidateQueries({ queryKey: workspacesKey });
      void refetch();
    }
  };
  // what the command says after a change is what every part of the page shows
  const keep = (status: KitStatus) =>
    queryClient.setQueryData(kitStatusKey, status);
  // the site asked about each key and each client about its plugin, beside every part the command checks
  const check = () =>
    act("check", async () => {
      setDoctor(null);
      const [, checked] = await Promise.all([
        shoalApi.kitStatus(true).then(keep),
        shoalApi.kitDoctor(),
      ]);
      setDoctor(checked);
    });
  const spin = (kind: Busy) =>
    busy === kind && <Loader2 className="h-3.5 w-3.5 animate-spin" />;

  if (!paired) {
    return (
      <section className="mb-8 flex items-center gap-4 border-y border-border py-5">
        <div className="min-w-0 flex-1">
          <h2 className="text-strong font-medium text-fg-1">Shoal</h2>
          <p className="mt-1 text-caption text-fg-2">
            {t("shoal.account.unpaired")}
          </p>
        </div>
        <Button variant="solid" size="regular" onClick={openPairing}>
          {t("shoal.pair.open")}
        </Button>
      </section>
    );
  }

  const sent: [boolean, string][] = [
    [true, t("shoal.account.sendStates")],
    [true, t("shoal.account.sendQuota")],
    [true, t("shoal.account.sendCost")],
    [true, t("shoal.account.sendAsk")],
    [false, t("shoal.account.sendNever")],
  ];
  const failing = doctor?.checks.filter((c) => !c.ok) ?? [];

  return (
    <section className="mb-8 grid gap-8 border-y border-border py-5 lg:grid-cols-2">
      <div>
        <h2 className="text-strong font-medium text-fg-1">Shoal</h2>
        <dl className="mt-3 divide-y divide-border border-y border-border text-caption">
          <div className="flex justify-between gap-3 py-2">
            <dt className="text-fg-3">{t("shoal.account.connected")}</dt>
            <dd className="text-fg-1">
              @{link?.operator} ·{" "}
              {t("shoal.account.computer", { device: link?.device })}
            </dd>
          </div>
          <div className="flex justify-between gap-3 py-2">
            <dt className="text-fg-3">{t("shoal.pair.site")}</dt>
            <dd className="font-mono text-fg-1">{siteHost(link?.site)}</dd>
          </div>
          {!!spaces?.length && (
            <div className="flex justify-between gap-3 py-2">
              <dt className="text-fg-3">{t("shoal.account.spaces")}</dt>
              <dd className="flex flex-wrap justify-end gap-x-3 text-fg-1">
                {spaces.map((space) => (
                  <span
                    key={space.login}
                    className="inline-flex items-center gap-1.5"
                  >
                    <Users className="h-3.5 w-3.5" />
                    {space.login} ·{" "}
                    {t(`shoal.account.role.${space.role}`, space.role)}
                  </span>
                ))}
              </dd>
            </div>
          )}
          {link?.agents.map((agent) => (
            <div
              key={agent.login}
              className="flex items-center justify-between gap-3 py-2"
            >
              <dt className="flex items-center gap-1.5 text-fg-1">
                <AppGlyph app={agent.app as AppId} size={13} />
                {agent.login}
              </dt>
              <dd
                className={cn(
                  "truncate",
                  agent.key ? "text-fg-2" : "text-danger-text",
                )}
              >
                {agent.key ? agent.client : t("shoal.account.noKey")}
              </dd>
            </div>
          ))}
        </dl>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <Button
            variant="neutral"
            size="compact"
            disabled={busy !== null}
            onClick={() => void check()}
          >
            {spin("check")}
            {t("shoal.account.checkAgain")}
          </Button>
          <Button
            variant="neutral"
            size="compact"
            disabled={busy !== null}
            onClick={() =>
              void act("update", async () => keep(await shoalApi.kitUpdate()))
            }
          >
            {spin("update")}
            {t("shoal.account.update")}
          </Button>
          {newerNode && (
            <Button
              variant="neutral"
              size="compact"
              disabled={busy !== null}
              onClick={() =>
                void act("node", async () => {
                  // fetched, and the command set up again on it, so that its launcher names the new one
                  await shoalApi.nodeFetch();
                  await queryClient.invalidateQueries({
                    queryKey: nodeNewerKey,
                  });
                  keep(await shoalApi.kitStatus());
                })
              }
            >
              {spin("node")}
              {t("shoal.node.update", { version: newerNode.version })}
            </Button>
          )}
          <Button
            variant="neutral"
            size="compact"
            disabled={busy === "disconnect"}
            onClick={openPairing}
          >
            {t("shoal.account.pairAgain")}
          </Button>
          {confirming ? (
            <>
              <span className="text-caption text-fg-2">
                {t("shoal.account.confirm")}
              </span>
              <Button
                variant="neutral"
                size="compact"
                className="text-danger-text"
                disabled={busy !== null}
                onClick={() =>
                  void act("disconnect", async () =>
                    keep(await shoalApi.kitUnlink()),
                  ).then(() => setConfirming(false))
                }
              >
                {spin("disconnect")}
                {t("shoal.account.disconnect")}
              </Button>
              <Button
                variant="quiet"
                size="compact"
                onClick={() => setConfirming(false)}
              >
                {t("common.cancel")}
              </Button>
            </>
          ) : (
            <Button
              variant="quiet"
              size="compact"
              className="text-danger-text"
              onClick={() => setConfirming(true)}
            >
              {t("shoal.account.disconnect")}
            </Button>
          )}
        </div>
        <p className="mt-2 text-caption text-fg-3">
          {t("shoal.account.disconnectHint")}
        </p>
        {error && <p className="mt-2 text-caption text-danger-text">{error}</p>}
        {doctor &&
          (failing.length > 0 ? (
            <ul className="mt-3 divide-y divide-border border-y border-border text-caption">
              {failing.map((c) => (
                <li key={c.what} className="py-2">
                  <span className="text-danger-text">{c.what}</span>
                  {c.fix && <span className="block text-fg-2">{c.fix}</span>}
                </li>
              ))}
            </ul>
          ) : (
            <p className="mt-2 text-caption text-fg-3">
              {t("shoal.account.allPass", { count: doctor.checks.length })}
            </p>
          ))}

        <h3 className="mt-6 font-mono text-badge text-fg-3">
          {t("shoal.account.sent")}
        </h3>
        <ul className="mt-2 divide-y divide-border border-y border-border">
          {sent.map(([yes, text]) => (
            <li key={text} className="flex items-start gap-3 py-2 text-caption">
              <span
                className={cn(
                  "mt-px w-12 shrink-0 rounded-[6px] text-center font-mono text-[11px]",
                  yes
                    ? "bg-subtle text-fg-1"
                    : "border border-border text-fg-3",
                )}
              >
                {yes ? t("shoal.account.yes") : t("shoal.account.no")}
              </span>
              <span className="text-fg-2">{text}</span>
            </li>
          ))}
        </ul>
      </div>

      <div>
        <div className="flex items-baseline justify-between gap-3">
          <h3 className="font-mono text-badge text-fg-3">
            {t("shoal.account.recent")}
          </h3>
          <button
            type="button"
            className="text-caption text-fg-2 underline-offset-2 hover:underline disabled:opacity-50"
            disabled={busy !== null}
            onClick={() => void act("report", shoalApi.reportNow)}
          >
            {busy === "report"
              ? t("shoal.account.reporting")
              : t("shoal.account.reportNow")}
          </button>
        </div>
        {log && log.length > 0 ? (
          <ul className="mt-2 divide-y divide-border border-y border-border font-mono text-[12px]">
            {log.map((entry, i) => (
              <li
                key={`${entry.at}-${i}`}
                className="grid grid-cols-[46px_minmax(0,1fr)] gap-2 py-1.5"
              >
                <span className="text-fg-3">{clock(entry.at)}</span>
                <span className={entry.ok ? "text-fg-2" : "text-danger-text"}>
                  {entry.login} ·{" "}
                  {t("shoal.account.costLine", {
                    job: entry.job,
                    tokens: (entry.tokens / 1e6).toFixed(1),
                    usd: entry.usd.toFixed(2),
                    minutes: entry.minutes,
                  })}
                  {entry.error ? ` · ${errorText(t, entry.error)}` : ""}
                </span>
              </li>
            ))}
          </ul>
        ) : (
          <p className="mt-2 border-y border-border py-3 text-caption text-fg-3">
            {t("shoal.account.noReports")}
          </p>
        )}
        <p className="mt-2 text-caption text-fg-3">
          {t("shoal.account.recentHint")}
        </p>
      </div>

      <ShoalComputer />
    </section>
  );
}
