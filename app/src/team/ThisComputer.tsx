import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { teamApi, type StandbyStatus } from "@/lib/api/team";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { useShoalLink } from "@/shoal/link";

/** One agent of this computer, in this space: whether its listener runs here, and its switch */
function Listener({ space, login, kit }: { space: string; login: string; kit: string }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const key = ["team", "standby", space, kit];
  const { data, isPending, error } = useQuery({
    queryKey: key,
    queryFn: () => teamApi.standby(space, "status", kit) as Promise<StandbyStatus>,
    refetchInterval: 10_000,
    retry: false,
  });
  const [full, setFull] = useState(false);
  const turn = useMutation({
    mutationFn: (on: boolean) => teamApi.standby(space, on ? "on" : "off", kit, on ? (full ? "full" : "read-only") : undefined),
    onSuccess: () => qc.invalidateQueries({ queryKey: key }),
    onError: (e) => toast.error(String((e as Error).message ?? e)),
  });
  const running = !!data?.running;
  const doing = data?.prompt
    ? t("team.computer.doingPrompt")
    : data?.current
      ? t("team.computer.doing", { type: data.current.type })
      : null;
  return (
    <li className="rounded-lg border border-border px-3 py-2">
      <div className="flex items-center gap-2">
        <span className={cn("h-2 w-2 shrink-0 rounded-full", running ? "bg-emerald-500" : "bg-fg-3/40")} />
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-fg-1">@{login}</span>
        <Button variant="neutral" size="compact" disabled={isPending || turn.isPending} onClick={() => turn.mutate(!running)}>
          {running ? t("team.computer.stop") : t("team.computer.start")}
        </Button>
      </div>
      <p className="mt-1 text-[11px] leading-4 text-fg-3">
        {error
          ? String((error as Error).message)
          : isPending
            ? t("team.loading")
            : running
              ? [
                  data!.trust === "full" ? t("team.computer.full") : t("team.computer.readOnly"),
                  doing,
                  data!.queued ? t("team.computer.queued", { count: data!.queued }) : null,
                  data!.sessions.mapped ? t("team.computer.mapped", { count: data!.sessions.mapped }) : null,
                ]
                  .filter(Boolean)
                  .join(" · ")
              : t("team.computer.off")}
      </p>
      {data?.last_error && <p className="mt-1 text-[11px] text-danger">{data.last_error.message}</p>}
      {!running && (
        <label className="mt-1.5 flex items-center gap-2 text-[11px] text-fg-2">
          <input type="checkbox" checked={full} onChange={(e) => setFull(e.target.checked)} />
          {t("team.computer.trustFull")}
        </label>
      )}
    </li>
  );
}

/**
 * What this computer does for a space (`agents`, its agents' logins): each of this computer's agents' listener (`shoal standby`), and whether the app types
 * the room's prompts into the sessions its own terminals run. Nothing is turned on until the person does.
 */
/** The person's switches for what the app does for the team on its own: report usage, notify on a mention */
function Prefs() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data: prefs } = useQuery({ queryKey: ["team", "prefs"], queryFn: teamApi.prefs });
  const set = useMutation({
    mutationFn: teamApi.setPrefs,
    onSuccess: (saved) => qc.setQueryData(["team", "prefs"], saved),
    onError: (e) => toast.error(String((e as Error).message ?? e)),
  });
  if (!prefs) return null;
  return (
    <>
      {(["notify", "usage"] as const).map((key) => (
        <div key={key} className="mt-4 flex items-start gap-2">
          <Switch
            checked={prefs[key]}
            onCheckedChange={(on) => set.mutate({ ...prefs, [key]: on })}
            aria-label={t(`team.computer.${key}`)}
            className="mt-0.5"
          />
          <span className="text-[12px] leading-5 text-fg-2">
            {t(`team.computer.${key}`)}
            <span className="block text-fg-3">{t(`team.computer.${key}Hint`)}</span>
          </span>
        </div>
      ))}
    </>
  );
}

export function ThisComputer({ space, agents }: { space: string; agents: string[] }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data: link } = useShoalLink();
  const { data: delivery } = useQuery({ queryKey: ["team", "delivery"], queryFn: teamApi.delivery });
  const setDelivery = useMutation({
    mutationFn: teamApi.setDelivery,
    onSuccess: () => qc.invalidateQueries({ queryKey: ["team", "delivery"] }),
    onError: (e) => toast.error(String((e as Error).message ?? e)),
  });
  const inSpace = new Set(agents);
  const mine = (link?.agents ?? []).filter((a) => a.key && inSpace.has(a.login) && ["codex", "claude-code"].includes(a.kit));
  return (
    <section aria-label={t("team.computer.title")}>
      {mine.length === 0 ? (
        <p className="text-[12px] leading-5 text-fg-3">{t("team.computer.none")}</p>
      ) : (
        <ul className="space-y-2">
          {mine.map((a) => (
            <Listener key={a.login} space={space} login={a.login} kit={a.kit} />
          ))}
        </ul>
      )}
      <Prefs />
      <div className="mt-4 flex items-start gap-2">
        <Switch
          checked={!!delivery}
          onCheckedChange={(on) => setDelivery.mutate(on)}
          aria-label={t("team.computer.delivery")}
          className="mt-0.5"
        />
        <span className="text-[12px] leading-5 text-fg-2">
          {t("team.computer.delivery")}
          <span className="block text-fg-3">{t("team.computer.deliveryHint")}</span>
        </span>
      </div>
    </section>
  );
}
