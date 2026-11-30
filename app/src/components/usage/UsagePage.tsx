import { useSettings } from "@/hooks/useSettings";
import type { SettingsFormState } from "@/hooks/useSettings";
import type { AppTypeFilter } from "@/types/usage";
import { UsageDashboard } from "./UsageDashboard";

interface UsagePageProps {
  /** 从应用页「查看此应用的用量」进入时带上的应用筛选 */
  initialAppType?: AppTypeFilter;
  /** Back to spare time, when opened from there */
  onBack?: () => void;
}

/** Tools · Usage (v7 S6): has data without routing (it reads session logs). Tokens are facts; dollars are an estimate at API prices. */
export function UsagePage({ initialAppType, onBack }: UsagePageProps = {}) {
  const { settings, autoSaveSettings } = useSettings();

  const save = async (updates: Partial<SettingsFormState>) => {
    try {
      return await autoSaveSettings(updates);
    } catch {
      // useSettings 已提示保存失败；将结果传回面板，回滚乐观更新的刷新间隔。
      return false;
    }
  };

  return (
    <UsageDashboard
      refreshIntervalMs={settings?.usageDashboardRefreshIntervalMs}
      onRefreshIntervalChange={(usageDashboardRefreshIntervalMs) =>
        save({ usageDashboardRefreshIntervalMs })
      }
      sessionAutoSyncEnabled={settings?.sessionAutoSyncEnabled ?? true}
      settingsReady={settings != null}
      onSessionAutoSyncEnabledChange={(sessionAutoSyncEnabled) =>
        save({ sessionAutoSyncEnabled })
      }
      initialAppType={initialAppType}
      usageDisplay={settings?.usageDisplay}
      onUsageDisplayChange={(usageDisplay) => save({ usageDisplay })}
      onBack={onBack}
    />
  );
}
