import { useEffect, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "lucide-react";
import type {
  ResolvedDirectories,
  SettingsFormState,
} from "@/hooks/useSettings";
import type { Settings } from "@/types";
import { Button } from "@/components/ui/button";
import {
  DirectoryInput,
  type DirectoryAppId,
} from "@/components/settings/DirectorySettings";
import { APP_DISPLAY_NAME, AppGlyph } from "@/components/shell/AppGlyph";
import {
  TOOL_NAMES,
  useToolManagement,
} from "@/components/apps/useToolManagement";
import { isWindows } from "@/lib/platform";
import { harnessGroups } from "@/shoal/harness";
import { Fold } from "@/shoal/Fold";
import {
  dirUnfolded,
  knownInstalled,
  shownConfigApps,
} from "@/shoal/configApps";
import {
  SettingsBlock,
  SettingsCard,
  SettingsRow,
} from "@/components/settings/SettingsLayout";

const DIRECTORY_FIELD: Record<DirectoryAppId, keyof Settings> = {
  claude: "claudeConfigDir",
  codex: "codexConfigDir",
  gemini: "geminiConfigDir",
  grokbuild: "grokConfigDir",
  opencode: "opencodeConfigDir",
  openclaw: "openclawConfigDir",
  hermes: "hermesConfigDir",
  pi: "piConfigDir",
  omp: "ompConfigDir",
};

const DIRECTORY_PLACEHOLDER: Record<DirectoryAppId, string> = {
  claude: "settings.browsePlaceholderClaude",
  codex: "settings.browsePlaceholderCodex",
  gemini: "settings.browsePlaceholderGemini",
  grokbuild: "settings.browsePlaceholderGrok",
  opencode: "settings.browsePlaceholderOpencode",
  openclaw: "settings.browsePlaceholderOpenclaw",
  hermes: "settings.browsePlaceholderHermes",
  pi: "settings.browsePlaceholderPi",
  omp: "settings.browsePlaceholderOmp",
};

const DIRECTORY_APPS: DirectoryAppId[] = [
  "claude",
  "codex",
  "gemini",
  "grokbuild",
  "opencode",
  "openclaw",
  "hermes",
  "pi",
  "omp",
];

const normalizeDir = (value: unknown) =>
  typeof value === "string" && value.trim() ? value.trim() : undefined;

interface AppConfigSectionProps {
  settings: SettingsFormState;
  savedSettings?: Settings;
  resolvedDirs: ResolvedDirectories;
  isSaving: boolean;
  onDirectoryChange: (app: DirectoryAppId, value?: string) => void;
  onBrowseDirectory: (app: DirectoryAppId) => Promise<void>;
  onResetDirectory: (app: DirectoryAppId) => Promise<void>;
  onSaveDirectories: () => Promise<void>;
}

/**
 * Settings → Client config: a block for each client on this computer, holding its config folder (for WSL and the
 * like, folded under "Advanced"). A folder is written when its block's "Save" is clicked, together with every other
 * folder changed.
 */
export function AppConfigSection({
  settings,
  savedSettings,
  resolvedDirs,
  isSaving,
  onDirectoryChange,
  onBrowseDirectory,
  onResetDirectory,
  onSaveDirectories,
}: AppConfigSectionProps) {
  const { t } = useTranslation();
  const tools = useToolManagement();
  // On Windows a client inside WSL is seen only once its folder points there: every client is shown
  const installed = useMemo(
    () =>
      isWindows()
        ? null
        : knownInstalled(
            new Set(tools.toolVersionByName.keys()),
            harnessGroups(
              tools.toolVersionByName,
              tools.installReports,
              tools.isLoadingTools,
            ).installed,
            TOOL_NAMES,
            tools.isLoadingTools,
          ),
    [tools.isLoadingTools, tools.toolVersionByName, tools.installReports],
  );
  const hasOwnDir = (app: DirectoryAppId) =>
    !!normalizeDir(savedSettings?.[DIRECTORY_FIELD[app]]);
  const apps = shownConfigApps(DIRECTORY_APPS, installed, hasOwnDir);
  const shownKey = apps.join(",");

  // A folder typed for a client no longer shown is put back: it would otherwise be saved with another client's Save
  useEffect(() => {
    for (const app of DIRECTORY_APPS) {
      if (!apps.includes(app) && isDirty(app)) {
        onDirectoryChange(
          app,
          normalizeDir(savedSettings?.[DIRECTORY_FIELD[app]]),
        );
      }
    }
    // isDirty and apps follow from these
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [shownKey, savedSettings]);

  const isDirty = (app: DirectoryAppId) => {
    const field = DIRECTORY_FIELD[app];
    return (
      normalizeDir(settings[field as keyof SettingsFormState]) !==
      normalizeDir(savedSettings?.[field])
    );
  };

  const directoryRow = (app: DirectoryAppId) => (
    <Fold
      className="py-1"
      summary={t("settings.appConfig.advanced")}
      open={dirUnfolded(app, hasOwnDir(app))}
    >
      {directoryField(app)}
    </Fold>
  );

  const directoryField = (app: DirectoryAppId) => (
    <SettingsRow
      label={t("settings.appConfig.configDir")}
      help={{
        title: t("settings.appConfig.configDir"),
        body: t("settings.configDirectoryDescription"),
      }}
    >
      <DirectoryInput
        label=""
        value={
          settings[DIRECTORY_FIELD[app] as keyof SettingsFormState] as
            | string
            | undefined
        }
        resolvedValue={resolvedDirs[app]}
        placeholder={t(DIRECTORY_PLACEHOLDER[app])}
        onChange={(value) => onDirectoryChange(app, value)}
        onBrowse={() => onBrowseDirectory(app)}
        onReset={() => onResetDirectory(app)}
      />
    </SettingsRow>
  );

  const saveButton = (app: DirectoryAppId) =>
    isDirty(app) ? (
      <Button
        variant="solid"
        size="compact"
        disabled={isSaving}
        onClick={() => void onSaveDirectories()}
      >
        {isSaving && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
        {t("common.save")}
      </Button>
    ) : null;

  const blockTitle = (app: DirectoryAppId) => (
    <span className="flex items-center gap-2">
      <AppGlyph app={app} size={16} badgeClassName="bg-app" />
      {APP_DISPLAY_NAME[app]}
    </span>
  );

  return (
    <>
      {apps.length === 0 && (
        <p className="text-body text-fg-2">{t("settings.appConfig.none")}</p>
      )}
      {apps.map((app) => (
        <SettingsBlock
          key={app}
          id={`app-config-${app}`}
          className="rounded-panel"
          title={blockTitle(app)}
          actions={saveButton(app)}
        >
          <SettingsCard>{directoryRow(app)}</SettingsCard>
        </SettingsBlock>
      ))}
    </>
  );
}
