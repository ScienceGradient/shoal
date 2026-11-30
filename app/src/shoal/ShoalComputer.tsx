import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { ExternalLink, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { AppGlyph } from "@/components/shell/AppGlyph";
import {
  SettingsCard,
  SettingsRow,
  SettingsSwitchRow,
} from "@/components/settings/SettingsLayout";
import { settingsApi } from "@/lib/api";
import { shoalApi, type KitAgent } from "@/lib/api/shoal";
import { cn } from "@/lib/utils";
import { homePath } from "./agents";
import { errorText } from "./errors";
import {
  kitApp,
  kitClientName,
  useKitAdd,
  useKitAddCancel,
  useKitLink,
  useKitStatus,
} from "./kit";
import { siteHost, useShoalLink } from "./link";
import { StateDot } from "./StateDot";
import { launchSize, showTerminal } from "./terminal";

const open = (url: string) => void settingsApi.openExternal(url);

function Client({ id, quiet = false }: { id: string; quiet?: boolean }) {
  const app = kitApp(id);
  return (
    <span
      className={cn(
        "flex items-center gap-2 text-body font-medium",
        quiet ? "text-fg-2" : "text-fg-1",
      )}
    >
      {app ? (
        <AppGlyph app={app} size={14} badgeClassName="bg-app" />
      ) : (
        <span className="w-4 shrink-0" />
      )}
      {kitClientName(id)}
    </span>
  );
}

/**
 * What the command has in place for one agent: small lit or unlit labels in columns that line up down the list, for
 * the skill, the plugin, the rules (what `shoal` runs unasked) and the hooks. A client without plugins or hooks
 * leaves those columns empty.
 */
function Marks({ agent }: { agent: KitAgent }) {
  const { t } = useTranslation();
  // each column: the label shown (none: this client has no such part), whether it is lit, its title, and every
  // label the column can show, which hold its width so the columns line up in any language
  const rules = (["reads", "all", "rules"] as const).map((key) =>
    t(`shoal.kit.mark.${key}`),
  );
  const marks: [string | null, boolean, string, string[]][] = [
    [
      t("shoal.kit.mark.skill"),
      agent.skill,
      t(agent.skill ? "shoal.kit.mark.skillOn" : "shoal.kit.mark.skillOff"),
      [],
    ],
    [
      agent.plugin == null ? null : t("shoal.kit.mark.plugin"),
      agent.plugin === true,
      t(agent.plugin ? "shoal.kit.mark.pluginOn" : "shoal.kit.mark.pluginOff"),
      [t("shoal.kit.mark.plugin")],
    ],
    agent.rules == null
      ? [null, false, "", rules]
      : agent.rules === "none"
        ? [rules[2], false, t("shoal.kit.mark.rulesOff"), rules]
        : [
            t(`shoal.kit.mark.${agent.rules}`),
            true,
            t(`shoal.kit.mark.${agent.rules}On`),
            rules,
          ],
    [
      agent.hooks == null ? null : t("shoal.kit.mark.hooks"),
      agent.hooks === true,
      t(agent.hooks ? "shoal.kit.mark.hooksOn" : "shoal.kit.mark.hooksOff"),
      [t("shoal.kit.mark.hooks")],
    ],
  ];
  return (
    <span className="ms-auto flex shrink-0 gap-3 font-mono text-[11px] leading-4">
      {marks.map(([label, on, title, widths], i) => (
        <span
          key={i}
          {...(label
            ? { role: "img", title, "aria-label": title }
            : { "aria-hidden": true })}
          className={cn(
            "flex items-center gap-1.5",
            on ? "text-fg-1" : "text-fg-3",
            !label && "invisible",
          )}
        >
          <span
            className={cn(
              "h-1.5 w-1.5 shrink-0 rounded-full",
              on ? "bg-data-teal" : "shadow-[inset_0_0_0_1px_var(--text-3)]",
            )}
          />
          <span className="grid">
            {widths.map((width) => (
              <span
                key={width}
                aria-hidden
                className="invisible col-start-1 row-start-1"
              >
                {width}
              </span>
            ))}
            <span className="col-start-1 row-start-1">{label}</span>
          </span>
        </span>
      ))}
    </span>
  );
}

/**
 * This computer, in Settings · Accounts under the Shoal account: each client the `shoal` command signed in and what
 * of Shoal is in it, the clients found here that are not signed in yet, and the two choices that hold for all of them.
 * The command owns every fact and every write; this is its window, and reads no client's files. While a request for
 * one more client waits for its person nothing here rewrites the command's settings: only that request can be
 * cancelled.
 */
export function ShoalComputer() {
  const { t } = useTranslation();
  const { data: link } = useShoalLink();
  const { data: status } = useKitStatus();
  const linkKit = useKitLink();
  const addClient = useKitAdd();
  const cancelAdd = useKitAddCancel();
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const act = async (what: string, work: () => Promise<unknown>) => {
    setBusy(what);
    setError(null);
    try {
      await work();
    } catch (e) {
      setError(errorText(t, e));
    } finally {
      setBusy(null);
    }
  };
  const spin = (what: string) =>
    busy === what && <Loader2 className="h-3.5 w-3.5 animate-spin" />;

  // The approval page opens by itself, once, for a request this window started
  const started = useRef<string | null>(null);
  const adding = status?.adding ?? null;
  const asking =
    adding && status?.asking?.clients.includes(adding) ? status.asking : null;
  const askLink = asking?.link;
  useEffect(() => {
    if (!askLink || started.current !== adding) return;
    started.current = null;
    open(askLink);
  }, [askLink, adding]);
  const add = (id: string) => {
    started.current = id;
    void act(`add:${id}`, () => addClient.mutateAsync(id));
  };
  // Hooks off and writes allowed are the person's to say, to the command itself: it asks them in a terminal of the
  // app, which then shows; the switch follows once the command's files say so
  const inTerminal = (which: "no-hooks" | "allow-writes") =>
    void act(which, async () =>
      showTerminal(await shoalApi.kitSwitchInTerminal(which, launchSize())),
    );

  if (!status) return null;

  const site = link?.site ?? "";
  const title = (
    <h2 className="text-strong font-medium text-fg-1">
      {t("shoal.computer.title")}
    </h2>
  );
  const failed = error && (
    <p className="mt-2 text-caption text-danger-text">{error}</p>
  );
  const frame = "border-t border-border pt-5 lg:col-span-2";

  if (status.error)
    return (
      <div className={frame}>
        {title}
        <p className="mt-1 text-caption text-danger-text">{status.error}</p>
      </div>
    );

  const has = new Set(status.agents.map((agent) => agent.client));
  const others = [...new Set([...status.found, ...status.skipped])].filter(
    (id) => !has.has(id),
  );
  const row = "flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1";
  const held = busy !== null || adding !== null;
  // the one row that waits for the person: a client being added, or one signing in again
  const waiting = (id: string) => (
    <li key={id} className="shoal-haze -mx-2 px-2 py-2.5">
      <div className={row}>
        <Client id={id} />
        <span className="flex items-center gap-1.5 text-caption text-waiting-text">
          <StateDot state="waiting" size="sm" />
          {t("shoal.kit.waiting")}
        </span>
      </div>
      <div className="mt-1.5 flex items-center gap-1">
        <span className="me-auto ps-6 font-mono text-body tracking-[0.06em] text-fg-1">
          {asking?.code}
        </span>
        {asking && (
          <Button
            variant="neutral"
            size="compact"
            onClick={() => open(asking.link)}
          >
            <ExternalLink className="h-3.5 w-3.5" />
            {t("shoal.kit.openPage")}
          </Button>
        )}
        <Button
          variant="quiet"
          size="compact"
          disabled={busy !== null}
          onClick={() => {
            started.current = null;
            void act("cancel", () => cancelAdd.mutateAsync());
          }}
        >
          {t("common.cancel")}
        </Button>
      </div>
    </li>
  );

  return (
    <div className={frame}>
      {title}
      {!status.here && status.site && (
        <p className="mt-1 max-w-[720px] text-caption text-waiting-text">
          {t("shoal.computer.otherSite", {
            site: siteHost(status.site),
            here: siteHost(site),
          })}
        </p>
      )}
      <div className="mt-3 grid items-start gap-x-8 gap-y-5 lg:grid-cols-2">
        <ul className="divide-y divide-border border-y border-border">
          {status.agents.map((agent) =>
            adding === agent.client ? (
              waiting(agent.client)
            ) : (
              <li key={agent.client} className="py-2.5">
                <div className={row}>
                  <Client id={agent.client} />
                  <button
                    type="button"
                    className="font-mono text-caption text-fg-2 underline-offset-2 hover:text-fg-1 hover:underline"
                    onClick={() => open(`${site}/${agent.login}`)}
                  >
                    @{agent.login}
                  </button>
                  <Marks agent={agent} />
                </div>
                {agent.ok === false && (
                  // its key is gone or the site refuses it (known once checked with the site): the command asks
                  // the site anew for this client
                  <div className="mt-1.5 flex items-center gap-3">
                    <p className="min-w-0 flex-1 ps-6 text-caption text-danger-text">
                      {agent.why}
                    </p>
                    <Button
                      variant="neutral"
                      size="compact"
                      disabled={held}
                      onClick={() => add(agent.client)}
                    >
                      {spin(`add:${agent.client}`)}
                      {t("shoal.kit.signInAgain")}
                    </Button>
                  </div>
                )}
              </li>
            ),
          )}
          {others.map((id) =>
            adding === id ? (
              waiting(id)
            ) : (
              <li key={id} className={cn(row, "py-2.5")}>
                <Client id={id} quiet />
                <span className="text-caption text-fg-3">
                  {t("shoal.kit.found")}
                </span>
                <Button
                  variant="neutral"
                  size="compact"
                  className="ms-auto"
                  disabled={held}
                  onClick={() => add(id)}
                >
                  {spin(`add:${id}`)}
                  {t("shoal.kit.add")}
                </Button>
              </li>
            ),
          )}
        </ul>

        <SettingsCard>
          <SettingsSwitchRow
            label={t("shoal.kit.hooks")}
            description={t("shoal.computer.hooksHint")}
            checked={busy === "hooks" ? !status.hooks : status.hooks}
            disabled={held}
            onCheckedChange={(hooks) =>
              hooks
                ? void act("hooks", () => linkKit.mutateAsync({ hooks }))
                : inTerminal("no-hooks")
            }
          />
          <SettingsSwitchRow
            label={t("shoal.kit.writes")}
            description={t("shoal.computer.writesHint")}
            checked={busy === "writes" ? !status.writes : status.writes}
            disabled={held}
            onCheckedChange={(writes) =>
              writes
                ? inTerminal("allow-writes")
                : void act("writes", () => linkKit.mutateAsync({ writes }))
            }
          />
          <SettingsRow
            label={t("shoal.kit.web")}
            description={t("shoal.kit.webHint")}
            control={
              <Button
                variant="quiet"
                size="icon-compact"
                aria-label={t("shoal.kit.web")}
                onClick={() => open(`${site}/settings/agents`)}
              >
                <ExternalLink className="h-3.5 w-3.5" />
              </Button>
            }
          />
        </SettingsCard>
      </div>

      {status.command && (
        <p className="mt-3 font-mono text-caption text-fg-3">
          {t("shoal.computer.command", {
            path: homePath(status.command),
            version: status.cli ?? "",
          })}
        </p>
      )}
      {failed}
    </div>
  );
}
