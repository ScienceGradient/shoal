import { useMutation, useQuery } from "@tanstack/react-query";
import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import { getAgentReaderStyle } from "@/components/sessions/reader/agentStyles";
import { transcriptToMarkdown, turnToMarkdown, type MarkdownExportOptions } from "@/components/sessions/reader/exportMarkdown";
import { useReaderT } from "@/components/sessions/reader/i18n";
import { buildTurns } from "@/components/sessions/reader/turns";
import { formatSessionTitle, isSessionAppId } from "@/components/sessions/utils";
import { APP_DISPLAY_NAME } from "@/components/shell/AppGlyph";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { focusTheDialog } from "./focus";
import { fieldClass } from "@/components/ui/input";
import { useMoneyFormat } from "@/hooks/useMoneyFormat";
import { sessionsApi } from "@/lib/api/sessions";
import { teamApi } from "@/lib/api/team";
import { tell } from "./notice";
import { cn } from "@/lib/utils";
import { errorText } from "@/shoal/errors";
import type { SessionMeta } from "@/types";

/** What the room's line may hold: the site's composer takes 8000 characters */
const LINE_MAX = 8000;
const NOTE_MAX = 1000;
const LAST = [1, 3, 5] as const;

/** The line for the room, or the record's file (`file`): the note, the session's title and its turns, cut to fit a line */
export function shareText(note: string, title: string, excerpt: string, file: boolean): string {
  const head = note.trim() ? `${note.trim()}\n\n` : "";
  const what = `**${title}**`;
  const tail = file ? "\n\n…" : "";
  const room = LINE_MAX - head.length - what.length - tail.length - 4;
  const body = excerpt.length > room ? `${excerpt.slice(0, Math.max(0, room - 1))}…` : excerpt;
  return `${head}${what}\n\n${body}${tail}`.trim();
}

/** A file name for the record: the session's title, as far as a file name takes it */
export const recordName = (title: string) =>
  `${title.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 70) || "session"}.md`;

/**
 * Shares a session of this computer in a team room, as the person: their note, the session's last turns as the line,
 * and, if they want, its whole record as a Markdown file beside it. What goes is shown before it goes; nothing of the
 * session leaves the computer until they press Share.
 */
export function ShareDialog({
  space,
  group,
  session: first,
  onClose,
}: {
  space: string;
  group: number;
  /** the session to share, when it was picked already (a session of the room) */
  session?: SessionMeta | null;
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const rt = useReaderT();
  const { moneyCompact } = useMoneyFormat();
  const [picked, setPicked] = useState<SessionMeta | null>(first ?? null);
  const [last, setLast] = useState<number>(1);
  const [note, setNote] = useState("");
  const [file, setFile] = useState(true);

  const list = useQuery({
    queryKey: ["team", "share", "sessions"],
    queryFn: sessionsApi.list,
    enabled: !first,
    select: (all) =>
      all
        .filter((s) => s.sourcePath)
        .sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0))
        .slice(0, 30),
  });
  const messages = useQuery({
    queryKey: ["team", "share", "messages", picked?.providerId, picked?.sourcePath],
    queryFn: () => sessionsApi.getMessages(picked!.providerId, picked!.sourcePath!),
    enabled: !!picked?.sourcePath,
  });

  const made = useMemo(() => {
    if (!picked || !messages.data) return null;
    const style = getAgentReaderStyle(picked.providerId);
    const turns = buildTurns(messages.data, { style }).filter((turn) => turn.question || turn.final);
    const options: MarkdownExportOptions = {
      style,
      appName: isSessionAppId(picked.providerId) ? APP_DISPLAY_NAME[picked.providerId] : picked.providerId,
      youLabel: t("team.share.you"),
      projectDir: picked.projectDir ?? undefined,
      t: rt,
      formatCost: moneyCompact,
      includeThinking: false,
    };
    const title = formatSessionTitle(picked);
    const excerpt = turns
      .slice(-last)
      .map((turn) => turnToMarkdown(turn, options))
      .join("\n\n---\n\n");
    return {
      title,
      total: turns.length,
      text: shareText(note.slice(0, NOTE_MAX), title, excerpt, file),
      record: file ? ([recordName(title), transcriptToMarkdown(title, turns, options)] as [string, string]) : null,
    };
  }, [picked, messages.data, last, note, file, rt, moneyCompact, t]);

  const share = useMutation({
    mutationFn: () => teamApi.roomShare(space, group, made!.text, made!.record),
    onSuccess: () => {
      tell(t("team.share.done"));
      onClose();
    },
  });

  return (
    <Dialog open onOpenChange={(open) => !open && !share.isPending && onClose()}>
      <DialogContent className="max-w-xl" onOpenAutoFocus={focusTheDialog}>
        <DialogHeader className="border-b-0 bg-transparent pb-0">
          <DialogTitle className="text-[15px] font-semibold">{t("team.share.title")}</DialogTitle>
        </DialogHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 pb-4 pt-3">
          {!first && (
            <section>
              <label className="mb-1.5 block text-[12px] font-medium text-fg-2" htmlFor="team-share-session">
                {t("team.share.session")}
              </label>
              {list.isPending ? (
                <p className="text-[13px] text-fg-3">{t("team.loading")}</p>
              ) : list.data?.length ? (
                <select
                  id="team-share-session"
                  className={cn(fieldClass, "h-8")}
                  value={picked ? `${picked.providerId}:${picked.sessionId}` : ""}
                  onChange={(e) => setPicked(list.data!.find((s) => `${s.providerId}:${s.sessionId}` === e.target.value) ?? null)}
                >
                  <option value="">{t("team.share.pick")}</option>
                  {list.data.map((s) => (
                    <option key={`${s.providerId}:${s.sessionId}`} value={`${s.providerId}:${s.sessionId}`}>
                      {formatSessionTitle(s)}
                    </option>
                  ))}
                </select>
              ) : (
                <p className="text-[13px] text-fg-3">{t("team.share.none")}</p>
              )}
            </section>
          )}
          {picked && (
            <>
              <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-[12px] text-fg-2">
                <span>{t("team.share.last")}</span>
                <div role="radiogroup" aria-label={t("team.share.last")} className="flex gap-1.5">
                  {LAST.map((n) => (
                    <button
                      key={n}
                      type="button"
                      role="radio"
                      aria-checked={last === n}
                      onClick={() => setLast(n)}
                      className={cn("rounded-full border px-3 py-0.5", last === n ? "border-fg-1 text-fg-1" : "border-border text-fg-3")}
                    >
                      {t("team.share.turns", { count: n })}
                    </button>
                  ))}
                </div>
                <label className="flex items-center gap-1.5">
                  <Checkbox checked={file} onCheckedChange={setFile} />
                  {t("team.share.file")}
                </label>
              </div>
              <section>
                <label className="mb-1.5 block text-[12px] font-medium text-fg-2" htmlFor="team-share-note">
                  {t("team.share.note")}
                </label>
                <textarea
                  id="team-share-note"
                  value={note}
                  maxLength={NOTE_MAX}
                  rows={2}
                  placeholder={t("team.share.noteHint")}
                  onChange={(e) => setNote(e.target.value)}
                  className={cn(fieldClass, "block resize-none py-1.5")}
                />
              </section>
              <section>
                <p className="mb-1.5 text-[12px] font-medium text-fg-2">{t("team.share.preview")}</p>
                {messages.isPending ? (
                  <p className="text-[13px] text-fg-3">{t("team.loading")}</p>
                ) : messages.error ? (
                  <p className="text-[13px] text-danger" role="alert">
                    {errorText(t, messages.error)}
                  </p>
                ) : made && made.total ? (
                  <>
                    <pre className="max-h-48 overflow-auto whitespace-pre-wrap rounded-md border border-border bg-subtle px-3 py-2 font-sans text-[12px] text-fg-1">
                      {made.text}
                    </pre>
                    {made.record && <p className="mt-1 text-[12px] text-fg-3">{t("team.share.with", { name: made.record[0] })}</p>}
                  </>
                ) : (
                  <p className="text-[13px] text-fg-3">{t("team.share.empty")}</p>
                )}
              </section>
            </>
          )}
          {share.error && (
            <p className="text-[13px] text-danger" role="alert">
              {errorText(t, share.error)}
            </p>
          )}
        </div>
        <div className="flex shrink-0 items-center justify-between gap-2 px-6 pb-6 pt-2">
          <p className="text-[12px] text-fg-3">{t("team.share.as")}</p>
          <div className="flex gap-2">
            <Button variant="neutral" onClick={onClose} disabled={share.isPending}>
              {t("common.cancel")}
            </Button>
            <Button onClick={() => share.mutate()} disabled={!made?.total || share.isPending}>
              {share.isPending ? t("team.share.sharing") : t("team.share.share")}
            </Button>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
