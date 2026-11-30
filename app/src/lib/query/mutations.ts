import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { toast } from "@/lib/toast";
import { sessionsApi, settingsApi } from "@/lib/api";
import type { DeleteSessionOptions } from "@/lib/api/sessions";
import type { SessionMeta, Settings } from "@/types";
import { extractErrorMessage } from "@/utils/errorUtils";
import { sessionKeys } from "@/lib/query/sessions";

export const useDeleteSessionMutation = () => {
  const queryClient = useQueryClient();
  const { t } = useTranslation();

  return useMutation({
    mutationFn: async (input: DeleteSessionOptions) => {
      await sessionsApi.delete(input);
      return input;
    },
    onSuccess: async (input) => {
      const deleted = queryClient
        .getQueryData<SessionMeta[]>(["sessions"])
        ?.find(
          (session) =>
            session.providerId === input.providerId &&
            session.sessionId === input.sessionId &&
            session.sourcePath === input.sourcePath,
        );
      const deletedTitle = deleted?.title?.trim() || deleted?.summary?.trim();
      queryClient.setQueryData<SessionMeta[]>(["sessions"], (current) =>
        (current ?? []).filter(
          (session) =>
            !(
              session.providerId === input.providerId &&
              session.sessionId === input.sessionId &&
              session.sourcePath === input.sourcePath
            ),
        ),
      );
      queryClient.removeQueries({
        queryKey: sessionKeys.messages(input.providerId, input.sourcePath),
      });
      queryClient.removeQueries({
        queryKey: sessionKeys.transcript(input.providerId, input.sourcePath),
      });

      await queryClient.invalidateQueries({ queryKey: ["sessions"] });

      toast.success(
        deletedTitle
          ? t("sessionManager.sessionDeletedNamed", { title: deletedTitle })
          : t("sessionManager.sessionDeleted", {
              defaultValue: "会话已删除",
            }),
      );
    },
    onError: (error: Error) => {
      const detail = extractErrorMessage(error) || t("common.unknown");
      toast.error(
        t("sessionManager.deleteFailed", {
          defaultValue: "删除会话失败: {{error}}",
          error: detail,
        }),
      );
    },
  });
};

export const useSaveSettingsMutation = () => {
  const queryClient = useQueryClient();

  return useMutation({
    mutationFn: async (settings: Settings) => {
      await settingsApi.save(settings);
    },
    onSuccess: async () => {
      await queryClient.invalidateQueries({ queryKey: ["settings"] });
    },
  });
};
