import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { FileText } from "lucide-react";
import { useTranslation } from "react-i18next";

import { Button } from "@/components/ui/button";
import { teamApi, type TeamFileHere } from "@/lib/api/team";
import { errorText } from "@/shoal/errors";

import { tell } from "./notice";

export const filesHereKey = ["team", "files-here"] as const;

/**
 * Team files opened on this computer and changed there: each can go back to the team, on the version it was read at,
 * or be let go. The copies are read again every few seconds (a program saves them on its own time).
 */
export function FilesHere() {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { data = [] } = useQuery({ queryKey: filesHereKey, queryFn: teamApi.filesHere, refetchInterval: 3000 });
  const done = () => void qc.invalidateQueries({ queryKey: filesHereKey });
  const save = useMutation({
    mutationFn: (f: TeamFileHere) => teamApi.saveFile(f.id),
    onSuccess: (_, f) => tell(t("team.files.saved", { name: f.name })),
    onError: (e) => tell(errorText(t, e), true),
    onSettled: done,
  });
  const forget = useMutation({ mutationFn: (f: TeamFileHere) => teamApi.forgetFile(f.id), onSettled: done });
  const changed = data.filter((f) => f.changed);
  if (!changed.length) return null;
  return (
    <div className="flex flex-col border-b border-border bg-subtle/60" role="region" aria-label={t("team.files.region")}>
      {changed.map((f) => (
        <div key={f.id} className="flex items-center gap-2 px-5 py-1.5 text-[12px]">
          <FileText className="h-3.5 w-3.5 shrink-0 text-fg-3" />
          <button type="button" className="min-w-0 truncate text-left hover:underline" title={f.path} onClick={() => void teamApi.showFile(f.id).catch(() => undefined)}>
            {t("team.files.changed", { name: f.name.split("/").pop(), space: f.space })}
          </button>
          <span className="flex-1" />
          <Button size="sm" variant="quiet" disabled={forget.isPending || save.isPending} onClick={() => forget.mutate(f)}>
            {t("team.files.forget")}
          </Button>
          <Button size="sm" disabled={save.isPending} onClick={() => save.mutate(f)}>
            {t("team.files.save")}
          </Button>
        </div>
      ))}
    </div>
  );
}
