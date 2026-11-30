import { useCallback, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { toast } from "@/lib/toast";
import { providersApi, settingsApi } from "@/lib/api";
import {
  invalidatePiDirectoryCaches,
  useSettingsQuery,
  useSaveSettingsMutation,
} from "@/lib/query";
import type { Settings } from "@/types";
import { useSettingsForm, type SettingsFormState } from "./useSettingsForm";
import {
  useDirectorySettings,
  type DirectoryAppId,
  type ResolvedDirectories,
} from "./useDirectorySettings";

export interface UseSettingsResult {
  settings: SettingsFormState | null;
  isLoading: boolean;
  isSaving: boolean;
  resolvedDirs: ResolvedDirectories;
  updateSettings: (updates: Partial<SettingsFormState>) => void;
  updateDirectory: (app: DirectoryAppId, value?: string) => void;
  browseDirectory: (app: DirectoryAppId) => Promise<void>;
  resetDirectory: (app: DirectoryAppId) => Promise<void>;
  saveSettings: (
    overrides?: Partial<SettingsFormState>,
    options?: { silent?: boolean },
  ) => Promise<boolean>;
  autoSaveSettings: (updates: Partial<SettingsFormState>) => Promise<boolean>;
  resetSettings: () => void;
}

export type { SettingsFormState, ResolvedDirectories };

const DIRECTORY_KEYS = [
  "claudeConfigDir",
  "codexConfigDir",
  "geminiConfigDir",
  "grokConfigDir",
  "opencodeConfigDir",
  "openclawConfigDir",
  "hermesConfigDir",
  "piConfigDir",
  "ompConfigDir",
] as const;

const sanitizeDir = (value?: string | null): string | undefined => {
  if (!value) return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
};

/** The form as it is saved: each client's folder trimmed, an empty one left out */
function payloadOf(form: SettingsFormState): Settings {
  const payload: Settings = { ...form, language: form.language };
  for (const key of DIRECTORY_KEYS) payload[key] = sanitizeDir(form[key]);
  return payload;
}

/**
 * The Settings page's state: the form (`useSettingsForm`), each client's config folder (`useDirectorySettings`), and
 * saving. Switches save at once (`autoSaveSettings`); the folders save when asked (`saveSettings`).
 */
export function useSettings(): UseSettingsResult {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { data } = useSettingsQuery();
  const saveMutation = useSaveSettingsMutation();

  const {
    settings,
    isLoading: isFormLoading,
    initialLanguage,
    updateSettings,
    resetSettings: resetForm,
    syncLanguage,
  } = useSettingsForm();

  const {
    resolvedDirs,
    isLoading: isDirectoryLoading,
    updateDirectory,
    browseDirectory,
    resetDirectory,
    resetAllDirectories,
  } = useDirectorySettings({
    settings,
    onUpdateSettings: updateSettings,
  });

  const resetSettings = useCallback(() => {
    resetForm(data ?? null);
    syncLanguage(initialLanguage);
    resetAllDirectories({
      claude: sanitizeDir(data?.claudeConfigDir),
      codex: sanitizeDir(data?.codexConfigDir),
      gemini: sanitizeDir(data?.geminiConfigDir),
      grokbuild: sanitizeDir(data?.grokConfigDir),
      opencode: sanitizeDir(data?.opencodeConfigDir),
      openclaw: sanitizeDir(data?.openclawConfigDir),
      hermes: sanitizeDir(data?.hermesConfigDir),
      pi: sanitizeDir(data?.piConfigDir),
      omp: sanitizeDir(data?.ompConfigDir),
    });
  }, [data, initialLanguage, resetForm, syncLanguage, resetAllDirectories]);

  // What follows a save: launch at login is the system's to set, the language is cached for the next first paint, the
  // tray is worded again, and Pi's and Oh My Pi's sessions are looked for again in a folder that moved
  const afterSave = useCallback(
    async (payload: Settings) => {
      if (
        payload.launchOnStartup !== undefined &&
        payload.launchOnStartup !== data?.launchOnStartup
      ) {
        try {
          await settingsApi.setAutoLaunch(payload.launchOnStartup);
        } catch (error) {
          console.error("Failed to update auto-launch:", error);
          toast.error(
            t("settings.autoLaunchFailed", {
              defaultValue: "设置开机自启失败",
            }),
          );
        }
      }
      try {
        if (payload.language)
          window.localStorage.setItem("language", payload.language);
      } catch (error) {
        console.warn(
          "[useSettings] Failed to persist language preference",
          error,
        );
      }
      try {
        await providersApi.updateTrayMenu();
      } catch (error) {
        console.warn("[useSettings] Failed to refresh tray menu", error);
      }
      if (payload.piConfigDir !== sanitizeDir(data?.piConfigDir))
        await invalidatePiDirectoryCaches(queryClient);
      if (payload.ompConfigDir !== sanitizeDir(data?.ompConfigDir))
        await invalidatePiDirectoryCaches(queryClient, "omp");
    },
    [
      data?.launchOnStartup,
      data?.piConfigDir,
      data?.ompConfigDir,
      queryClient,
      t,
    ],
  );

  const save = useCallback(
    async (form: SettingsFormState): Promise<boolean> => {
      try {
        const payload = payloadOf(form);
        await saveMutation.mutateAsync(payload);
        await afterSave(payload);
        return true;
      } catch (error) {
        console.error("[useSettings] Failed to save settings", error);
        toast.error(
          t("notifications.settingsSaveFailed", {
            defaultValue: "保存设置失败: {{error}}",
            error: (error as Error)?.message ?? String(error),
          }),
        );
        throw error;
      }
    },
    [afterSave, saveMutation, t],
  );

  const autoSaveSettings = useCallback(
    async (updates: Partial<SettingsFormState>): Promise<boolean> => {
      if (!settings) return false;
      const merged = { ...settings, ...updates };
      // a folder being edited is written only by "Save": an autosave keeps the saved one
      for (const key of DIRECTORY_KEYS) {
        if (!(key in updates)) merged[key] = data?.[key];
      }
      return save(merged);
    },
    [data, save, settings],
  );

  const saveSettings = useCallback(
    async (
      overrides?: Partial<SettingsFormState>,
      options?: { silent?: boolean },
    ): Promise<boolean> => {
      if (!settings) return false;
      await save({ ...settings, ...overrides });
      if (!options?.silent) {
        toast.success(
          t("notifications.settingsSaved", {
            defaultValue: "设置已保存",
          }),
          { closeButton: true },
        );
      }
      return true;
    },
    [save, settings, t],
  );

  const isLoading = useMemo(
    () => isFormLoading || isDirectoryLoading,
    [isFormLoading, isDirectoryLoading],
  );

  return {
    settings,
    isLoading,
    isSaving: saveMutation.isPending,
    resolvedDirs,
    updateSettings,
    updateDirectory,
    browseDirectory,
    resetDirectory,
    saveSettings,
    autoSaveSettings,
    resetSettings,
  };
}
