import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { formatTokensCompact } from "@/components/usage/format";
import { useMoneyFormat } from "@/hooks/useMoneyFormat";
import { shoalApi, type OutsideSession, type TerminalInfo } from "@/lib/api/shoal";
import { usageApi } from "@/lib/api/usage";
import { sessionsApi } from "@/lib/api/sessions";
import { sessionHash, teamApi, type FreeSession, type RoomSession } from "@/lib/api/team";
import { tell } from "./notice";
import { cn } from "@/lib/utils";
import { errorText } from "@/shoal/errors";
import { askText, launchSize, showTerminal, useAnswer, useTerminals } from "@/shoal/terminal";
import type { SessionMeta } from "@/types";
import { ShareDialog } from "./ShareDialog";

/** Where a session of the room is on this computer: in one of the app's terminals, at work outside the app, or neither */
type Here = { terminal: TerminalInfo } | { outside: OutsideSession } | null;

/** The hash of each own session id this computer knows: the app's terminals and the sessions at work outside it */
function useLocalHashes(terminals: TerminalInfo[] | undefined, outside: OutsideSession[] | undefined) {
  const ids = useMemo(
    () => [
      ...(terminals ?? []).filter((t) => t.session && !t.endedAt).map((t) => t.session!),
      ...(outside ?? []).map((o) => o.sessionId),
    ],
    [terminals, outside],
  );
  const { data } = useQuery({
    queryKey: ["team", "hashes", ids],
    queryFn: async () => new Map(await Promise.all(ids.map(async (id) => [await sessionHash(id), id] as const))),
    staleTime: Infinity,
  });
  return data ?? new Map<string, string>();
}

const dot: Record<string, string> = {
  working: "bg-amber-500",
  waiting: "bg-sky-500",
  error: "bg-danger",
  failed: "bg-danger",
  idle: "bg-emerald-500",
  done: "bg-emerald-500",
};

/**
 * The room's sessions beside its page, as this computer sees them: the person's own ones that run here are theirs to
 * open, answer and share from the room; their sessions here in no room yet can be put in this one. What runs on
 * other computers, or is someone else's, is only shown.
 */
export function RoomPanel({ space, group }: { space: string; group: number }) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const key = ["team", "room", space, group];
  const room = useQuery({
    queryKey: key,
    queryFn: () => teamApi.roomSessions(space, group),
    refetchInterval: 10_000,
    retry: false,
  });
  const { data: terminals } = useTerminals();
  const { data: outside } = useQuery({ queryKey: ["team", "outside"], queryFn: shoalApi.outsideSessions, refetchInterval: 15_000 });
  const hashes = useLocalHashes(terminals, outside);
  const [answering, answer] = useAnswer();
  const [sharing, setSharing] = useState<SessionMeta | null | undefined>(undefined);

  const here = (hash?: string): Here => {
    const id = hash && hashes.get(hash);
    if (!id) return null;
    const terminal = terminals?.find((x) => x.session === id && !x.endedAt);
    if (terminal) return { terminal };
    const out = outside?.find((o) => o.sessionId === id);
    return out ? { outside: out } : null;
  };

  const map = useMutation({
    mutationFn: ({ id, on }: { id: number; on: boolean }) => teamApi.roomMap(space, group, id, on),
    onSettled: () => qc.invalidateQueries({ queryKey: key }),
    onError: (e) => tell(errorText(t, e), true),
  });
  const resume = useMutation({
    mutationFn: (o: OutsideSession) => shoalApi.continueOutside(o.app, o.sessionId, o.cwd, launchSize()),
    onSuccess: (info) => showTerminal(info),
    onError: (e) => tell(errorText(t, e), true),
  });
  const share = async (id: string) => {
    const all = await sessionsApi.list().catch(() => []);
    setSharing(all.find((s) => s.sessionId === id) ?? null);
  };

  useEffect(() => setSharing(undefined), [space, group]);

  const mine = (room.data?.sessions ?? []).filter((s) => s.hash);
  const others = (room.data?.sessions ?? []).filter((s) => !s.hash);
  const free = (room.data?.available ?? []).filter((s) => here(s.hash));

  return (
    <aside className="flex w-[300px] shrink-0 flex-col border-l border-border bg-surface" aria-label={t("team.room.title")}>
      <div className="flex items-center justify-between gap-2 border-b border-border px-4 py-2.5">
        <h2 className="text-[13px] font-semibold text-fg-1">{t("team.room.title")}</h2>
        <Button variant="neutral" size="compact" onClick={() => setSharing(null)}>
          {t("team.share.open")}
        </Button>
      </div>
      <div className="min-h-0 flex-1 space-y-5 overflow-y-auto px-4 py-3">
        {room.isPending ? (
          <p className="text-[12px] text-fg-3">{t("team.loading")}</p>
        ) : room.error ? (
          <p className="text-[12px] text-danger" role="alert">
            {errorText(t, room.error)}
          </p>
        ) : (
          <>
            <section>
              <h3 className="mb-1.5 text-[12px] font-medium text-fg-2">{t("team.room.mine")}</h3>
              {mine.length ? (
                <ul className="space-y-2">
                  {mine.map((s) => (
                    <Mine
                      key={s.id}
                      session={s}
                      here={here(s.hash)}
                      answering={answering}
                      onAnswer={answer}
                      onShare={share}
                      onResume={(o) => resume.mutate(o)}
                      onUnmap={() => map.mutate({ id: s.id, on: false })}
                      busy={map.isPending || resume.isPending}
                    />
                  ))}
                </ul>
              ) : (
                <p className="text-[12px] text-fg-3">{t("team.room.noneMine")}</p>
              )}
            </section>
            {free.length > 0 && (
              <section>
                <h3 className="mb-1.5 text-[12px] font-medium text-fg-2">{t("team.room.free")}</h3>
                <ul className="space-y-1.5">
                  {free.map((s) => (
                    <Free key={s.id} session={s} onMap={() => map.mutate({ id: s.id, on: true })} busy={map.isPending} />
                  ))}
                </ul>
              </section>
            )}
            {others.length > 0 && (
              <section>
                <h3 className="mb-1.5 text-[12px] font-medium text-fg-2">{t("team.room.others")}</h3>
                <ul className="space-y-1">
                  {others.map((s) => (
                    <li key={s.id} className="flex items-center gap-2 text-[12px] text-fg-2">
                      <span className={cn("h-1.5 w-1.5 shrink-0 rounded-full", s.online ? dot[s.state] : "bg-fg-3/40")} />
                      <span className="min-w-0 flex-1 truncate">{s.label || s.agent}</span>
                      <span className="shrink-0 text-fg-3">{s.owner ? `@${s.owner}` : `@${s.agent}`}</span>
                    </li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </div>
      {sharing !== undefined && <ShareDialog space={space} group={group} session={sharing} onClose={() => setSharing(undefined)} />}
    </aside>
  );
}

/** What a session of this computer used, as its own logs count it: the numbers the app reports to the team */
// The sessions' records are read into the usage records by a scan (the Usage page runs it too): one at a time, shared
// by every session line that asks while it runs.
let scanning: Promise<unknown> | null = null;
const scanned = () =>
  (scanning ??= usageApi
    .syncSessionUsage()
    .catch(() => undefined)
    .finally(() => {
      scanning = null;
    }));

function Used({ app, id }: { app: string; id: string }) {
  const { t, i18n } = useTranslation();
  const { moneyCompact } = useMoneyFormat();
  const { data } = useQuery({
    queryKey: ["team", "used", app, id],
    queryFn: async () => {
      await scanned();
      return usageApi.getSessionUsageSummary(app, id);
    },
    refetchInterval: 60_000,
    retry: false,
  });
  if (!data?.totalRequests) return null;
  const tokens = data.totalInputTokens + data.totalOutputTokens + data.totalCacheReadTokens + data.totalCacheCreationTokens;
  return (
    <p className="mt-0.5 text-[12px] text-fg-3" title={t("team.room.usedHint")}>
      {t("team.room.used", { tokens: formatTokensCompact(tokens, i18n.language), cost: moneyCompact(Number(data.totalCost) || 0) })}
    </p>
  );
}

function Mine({
  session: s,
  here,
  answering,
  onAnswer,
  onShare,
  onResume,
  onUnmap,
  busy,
}: {
  session: RoomSession;
  here: Here;
  answering: string | null;
  onAnswer: (session: TerminalInfo, allow: boolean) => void;
  onShare: (id: string) => void;
  onResume: (o: OutsideSession) => void;
  onUnmap: () => void;
  busy: boolean;
}) {
  const { t } = useTranslation();
  const terminal = here && "terminal" in here ? here.terminal : null;
  const out = here && "outside" in here ? here.outside : null;
  const state = terminal?.asking ? "waiting" : (terminal?.activity ?? (s.online ? s.state : null));
  const where = terminal ? t("team.room.inApp") : out ? t("team.room.outside") : t("team.room.elsewhere");
  return (
    <li className="rounded-lg border border-border px-3 py-2">
      <div className="flex items-center gap-2">
        <span className={cn("h-2 w-2 shrink-0 rounded-full", state ? dot[state] : "bg-fg-3/40")} />
        <span className="min-w-0 flex-1 truncate text-[13px] font-medium text-fg-1" title={s.label}>
          {s.label || s.agent}
        </span>
      </div>
      <p className="mt-0.5 truncate text-[12px] text-fg-3">
        @{s.agent} · {where}
        {state && ` · ${t(`team.room.state.${state}`)}`}
      </p>
      {(terminal?.session || out) && <Used app={terminal?.app ?? out!.app} id={terminal?.session ?? out!.sessionId} />}
      {terminal?.asking && (
        <div className="mt-2 rounded-md bg-subtle px-2 py-1.5">
          <p className="line-clamp-3 break-all font-mono text-[11px] text-fg-1" title={terminal.asking.what}>
            {terminal.asking.tool}: {askText(terminal.asking)}
          </p>
          <div className="mt-1.5 flex gap-1.5">
            <Button size="compact" disabled={answering === terminal.asking.id} onClick={() => onAnswer(terminal, true)}>
              {t("team.room.allow")}
            </Button>
            <Button variant="neutral" size="compact" disabled={answering === terminal.asking.id} onClick={() => onAnswer(terminal, false)}>
              {t("team.room.deny")}
            </Button>
          </div>
        </div>
      )}
      {(terminal || out) && (
        <div className="mt-2 flex flex-wrap gap-1.5">
          {terminal && (
            <Button variant="neutral" size="compact" onClick={() => showTerminal(terminal)}>
              {t("team.room.open")}
            </Button>
          )}
          {out && (
            <Button variant="neutral" size="compact" disabled={busy} onClick={() => onResume(out)}>
              {t("team.room.resume")}
            </Button>
          )}
          <Button variant="neutral" size="compact" onClick={() => onShare(terminal?.session ?? out!.sessionId)}>
            {t("team.room.share")}
          </Button>
          <Button variant="quiet" size="compact" disabled={busy} onClick={onUnmap}>
            {t("team.room.unmap")}
          </Button>
        </div>
      )}
    </li>
  );
}

function Free({ session: s, onMap, busy }: { session: FreeSession; onMap: () => void; busy: boolean }) {
  const { t } = useTranslation();
  return (
    <li className="flex items-center gap-2">
      <span className="min-w-0 flex-1 truncate text-[12px] text-fg-1" title={s.label}>
        {s.label || s.agent}
        <span className="text-fg-3"> · @{s.agent}</span>
      </span>
      <Button variant="neutral" size="compact" disabled={busy} onClick={onMap}>
        {t("team.room.map")}
      </Button>
    </li>
  );
}
