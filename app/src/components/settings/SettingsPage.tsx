import {
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  type ComponentType,
} from "react";
import { Folder, Info, Loader2, SlidersHorizontal } from "lucide-react";
import { toast } from "@/lib/toast";
import { useTranslation } from "react-i18next";
import { useSettingsQuery } from "@/lib/query";
import type { SettingsSection } from "@/lib/navigation";
import { AppPageHeader } from "@/components/shell/AppPageHeader";
import { AboutSection } from "@/components/settings/AboutSection";
import { GeneralSection } from "@/components/settings/sections/GeneralSection";
import { AppConfigSection } from "@/components/settings/sections/AppConfigSection";
import { SettingsBody } from "@/components/settings/SettingsLayout";
import { useSettings } from "@/hooks/useSettings";
import type { SettingsFormState } from "@/hooks/useSettings";

const SECTION_ICON: Record<
  SettingsSection,
  ComponentType<{ className?: string; strokeWidth?: number | string }>
> = {
  general: SlidersHorizontal,
  appConfig: Folder,
  about: Info,
};

interface SettingsPageProps {
  section: SettingsSection;
  /** "Which clients the sidebar shows" leads to Machines & environment */
  onOpenApps: () => void;
}

/**
 * Settings: the sidebar becomes its directory and this draws the section picked. Only preferences live here; switches
 * save at once, a folder when its block's "Save" is clicked.
 */
export function SettingsPage({ section, onOpenApps }: SettingsPageProps) {
  const { t } = useTranslation();
  const {
    settings,
    isLoading,
    isSaving,
    resolvedDirs,
    updateSettings,
    updateDirectory,
    browseDirectory,
    resetDirectory,
    saveSettings,
    autoSaveSettings,
  } = useSettings();
  const { data: savedSettings } = useSettingsQuery();

  const scrollRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = 0;
    }
  }, [section]);

  // A client's folder is written when "Save" is clicked
  const handleSave = useCallback(async () => {
    try {
      await saveSettings(undefined, { silent: false });
    } catch (error) {
      console.error("[SettingsPage] Failed to save settings", error);
    }
  }, [saveSettings]);

  // A switch saves at once, and says whether it was saved
  const handleAutoSave = useCallback(
    async (updates: Partial<SettingsFormState>): Promise<boolean> => {
      if (!settings) return false;
      // The old values are kept before the form shows the new ones: an autosave sends the whole form, so a change
      // that failed to save would otherwise stay in it and be sent again with the next save
      const previousValues = Object.fromEntries(
        Object.keys(updates).map((key) => [
          key,
          settings[key as keyof SettingsFormState],
        ]),
      ) as Partial<SettingsFormState>;
      updateSettings(updates);
      try {
        await autoSaveSettings(updates);
        return true;
      } catch (error) {
        console.error("[SettingsPage] Failed to autosave settings", error);
        updateSettings(previousValues);
        toast.error(
          t("settings.saveFailedGeneric", {
            defaultValue: "保存失败，请重试",
          }),
        );
        return false;
      }
    },
    [autoSaveSettings, settings, t, updateSettings],
  );

  const isBusy = useMemo(() => isLoading && !settings, [isLoading, settings]);
  const SectionIcon = SECTION_ICON[section];

  const renderSection = () => {
    if (!settings) return null;
    switch (section) {
      case "general":
        return (
          <GeneralSection
            settings={settings}
            onAutoSave={handleAutoSave}
            onOpenApps={onOpenApps}
          />
        );
      case "appConfig":
        return (
          <AppConfigSection
            settings={settings}
            savedSettings={savedSettings}
            resolvedDirs={resolvedDirs}
            isSaving={isSaving}
            onDirectoryChange={updateDirectory}
            onBrowseDirectory={browseDirectory}
            onResetDirectory={resetDirectory}
            onSaveDirectories={handleSave}
          />
        );
      case "about":
        return <AboutSection />;
    }
  };

  return (
    <>
      <AppPageHeader
        icon={<SectionIcon className="h-5 w-5" strokeWidth={1.5} />}
        title={t(`settings.sections.${section}`)}
      />
      <div
        ref={scrollRef}
        id="main-content"
        className="shoal-wide min-h-0 flex-1 overflow-y-auto scroll-stable"
      >
        {isBusy ? (
          <div className="flex h-full items-center justify-center">
            <Loader2 className="h-8 w-8 animate-spin text-fg-3" />
          </div>
        ) : (
          <SettingsBody>{renderSection()}</SettingsBody>
        )}
      </div>
    </>
  );
}
