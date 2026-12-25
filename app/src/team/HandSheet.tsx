import { useMutation, useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";

import { AppGlyph } from "@/components/shell/AppGlyph";
import { Button } from "@/components/ui/button";
import { fieldClass } from "@/components/ui/input";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { focusTheDialog } from "./focus";
import type { AppId } from "@/lib/api";
import { teamApi, type TeamLink } from "@/lib/api/team";
import { cn } from "@/lib/utils";
import { errorText } from "@/shoal/errors";
import { useShoalLink } from "@/shoal/link";
import { launchSize, showTerminal } from "@/shoal/terminal";
import { mapWhenKnown } from "./hand";

const SAY_MAX = 600;

/**
 * The sheet a message handed over from its room opens (`shoal://v1/team`): the message as the site has it (never as
 * the link says), which of the person's agents here takes it, and their own words for it. Nothing starts until they
 * press Start; then the agent's client starts in a terminal of the app, in the folder the command makes for the room,
 * and its session goes in the room once the site knows it.
 */
export function HandSheet({ link, agents, onClose }: { link: TeamLink; agents: string[]; onClose: () => void }) {
  const { t } = useTranslation();
  const { data: shoal } = useShoalLink();
  const here = (shoal?.agents ?? []).filter((a) => agents.includes(a.login));
  const [login, setLogin] = useState<string | null>(null);
  const [say, setSay] = useState(link.say ?? "");
  useEffect(() => {
    if (login || !here.length) return;
    setLogin((here.find((a) => a.kit === link.client) ?? here[0]).login);
  }, [here.length]);

  const message = useQuery({
    queryKey: ["team", "message", link.space, link.group, link.message],
    queryFn: () => teamApi.roomMessage(link.space, link.group, link.message),
    retry: false,
  });
  const start = useMutation({
    mutationFn: () => teamApi.hand(login!, link.space, link.group, link.message, say.trim() || null, launchSize()),
    onSuccess: (info) => {
      mapWhenKnown(info.id, link.space, link.group);
      onClose();
      showTerminal(info);
    },
  });

  return (
    <Dialog open onOpenChange={(open) => !open && !start.isPending && onClose()}>
      <DialogContent className="max-w-lg" onOpenAutoFocus={focusTheDialog}>
        <DialogHeader className="border-b-0 bg-transparent pb-0">
          <DialogTitle className="text-[15px] font-semibold">{t("team.hand.title")}</DialogTitle>
        </DialogHeader>
        <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-6 pb-4 pt-3">
          <section>
            <p className="text-[12px] text-fg-3">
              {message.data
                ? t("team.hand.where", { space: link.space, group: message.data.group, id: link.message, by: message.data.by })
                : t("team.hand.whereLoading", { space: link.space, id: link.message })}
            </p>
            {message.isPending && <p className="mt-2 text-[13px] text-fg-3">{t("team.loading")}</p>}
            {message.error && (
              <p className="mt-2 text-[13px] text-danger" role="alert">
                {errorText(t, message.error)}
              </p>
            )}
            {message.data && (
              <blockquote className="mt-2 max-h-40 overflow-auto whitespace-pre-wrap rounded-md border-l-2 border-border bg-subtle px-3 py-2 text-[13px] text-fg-1">
                {message.data.text}
              </blockquote>
            )}
          </section>
          <section>
            <p className="mb-1.5 text-[12px] font-medium text-fg-2">{t("team.hand.agent")}</p>
            {here.length ? (
              <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label={t("team.hand.agent")}>
                {here.map((a) => (
                  <button
                    key={a.login}
                    type="button"
                    role="radio"
                    aria-checked={login === a.login}
                    onClick={() => setLogin(a.login)}
                    className={cn(
                      "flex items-center gap-1.5 rounded-full border px-3 py-1 text-body",
                      login === a.login ? "border-fg-1 text-fg-1" : "border-border text-fg-3",
                    )}
                  >
                    <AppGlyph app={a.app as AppId} size={13} />
                    {a.login}
                  </button>
                ))}
              </div>
            ) : (
              <p className="text-[13px] text-fg-3">{t("team.hand.noAgent", { space: link.space })}</p>
            )}
          </section>
          <section>
            <label className="mb-1.5 block text-[12px] font-medium text-fg-2" htmlFor="team-hand-say">
              {t("team.hand.say")}
            </label>
            <textarea
              id="team-hand-say"
              value={say}
              onChange={(e) => setSay(e.target.value)}
              rows={3}
              placeholder={t("team.hand.sayHint")}
              maxLength={SAY_MAX}
              className={cn(fieldClass, "block resize-none py-1.5")}
            />
          </section>
          <p className="text-[12px] text-fg-3">{t("team.hand.what", { space: link.space, group: link.group })}</p>
          {start.error && (
            <p className="text-[13px] text-danger" role="alert">
              {errorText(t, start.error)}
            </p>
          )}
        </div>
        <div className="flex shrink-0 justify-end gap-2 px-6 pb-6 pt-2">
          <Button variant="neutral" onClick={onClose} disabled={start.isPending}>
            {t("common.cancel")}
          </Button>
          <Button onClick={() => start.mutate()} disabled={!login || !message.data || start.isPending}>
            {start.isPending ? t("team.hand.starting") : t("team.hand.start")}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
