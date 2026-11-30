import { useTranslation } from "react-i18next";
import { ChevronRight, Monitor, Moon, Sun } from "lucide-react";
import type { SettingsFormState } from "@/hooks/useSettings";
import { useMotionPref } from "@/shoal/prefs";
import { useTheme } from "@/components/theme-provider";
import { SegmentedControl } from "@/components/ui/segmented-control";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Button } from "@/components/ui/button";
import { isLinux, isMac } from "@/lib/platform";
import { GlobalProxySettings } from "@/components/settings/GlobalProxySettings";
import {
  SettingsBlock,
  SettingsCard,
  SettingsRow,
  SettingsSwitchRow,
} from "@/components/settings/SettingsLayout";

type Language = SettingsFormState["language"];

// Only the languages the interface is complete in (src/i18n/languages.ts)
const LANGUAGES: { value: Language; labelKey: string }[] = [
  { value: "zh", labelKey: "settings.languageOptionChinese" },
  { value: "en", labelKey: "settings.languageOptionEnglish" },
];

interface GeneralSectionProps {
  settings: SettingsFormState;
  onAutoSave: (updates: Partial<SettingsFormState>) => Promise<boolean>;
  onOpenApps: () => void;
}

export function GeneralSection({
  settings,
  onAutoSave,
  onOpenApps,
}: GeneralSectionProps) {
  const { t } = useTranslation();
  const { theme, setTheme } = useTheme();
  const [motion, setMotion] = useMotionPref();

  return (
    <>
      <SettingsBlock title={t("settings.general.appearance")}>
        <SettingsCard>
          <SettingsRow
            label={t("settings.language")}
            control={
              <Select
                value={settings.language}
                onValueChange={(value) =>
                  void onAutoSave({ language: value as Language })
                }
              >
                <SelectTrigger
                  className="h-8 w-[160px]"
                  aria-label={t("settings.language")}
                >
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {LANGUAGES.map((language) => (
                    <SelectItem key={language.value} value={language.value}>
                      {t(language.labelKey)}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            }
          />
          <SettingsRow
            label={t("settings.theme")}
            description={t("settings.themeDescription")}
            control={
              <SegmentedControl
                size="sm"
                aria-label={t("settings.theme")}
                value={theme}
                onValueChange={setTheme}
                items={[
                  {
                    value: "system",
                    label: t("settings.themeSystem"),
                    icon: Monitor,
                  },
                  {
                    value: "light",
                    label: t("settings.themeLight"),
                    icon: Sun,
                  },
                  {
                    value: "dark",
                    label: t("settings.themeDark"),
                    icon: Moon,
                  },
                ]}
              />
            }
          />
          <SettingsRow
            label={t("settings.motion")}
            description={t("settings.motionDescription")}
            control={
              <SegmentedControl
                size="sm"
                aria-label={t("settings.motion")}
                value={motion}
                onValueChange={setMotion}
                items={[
                  { value: "system", label: t("settings.motionSystem") },
                  { value: "reduce", label: t("settings.motionReduce") },
                  { value: "off", label: t("settings.motionOff") },
                ]}
              />
            }
          />
          <SettingsRow
            label={t("settings.general.quotaDisplay")}
            help={{
              title: t("settings.general.quotaDisplay"),
              body: t("settings.general.quotaDisplayHelp"),
            }}
            control={
              <SegmentedControl
                size="sm"
                aria-label={t("settings.general.quotaDisplay")}
                value={settings.quotaDisplay ?? "left"}
                onValueChange={(value) =>
                  void onAutoSave({ quotaDisplay: value })
                }
                items={[
                  {
                    value: "left",
                    label: t("settings.general.quotaDisplayLeft"),
                  },
                  {
                    value: "used",
                    label: t("settings.general.quotaDisplayUsed"),
                  },
                ]}
              />
            }
          />
        </SettingsCard>
      </SettingsBlock>

      <SettingsBlock title={t("settings.general.sidebarAndHeader")}>
        <SettingsCard>
          <SettingsRow
            label={t("settings.general.visibleApps")}
            control={
              <Button variant="quiet" size="compact" onClick={onOpenApps}>
                {t("settings.general.goToApps")}
                <ChevronRight className="h-3.5 w-3.5" />
              </Button>
            }
          />
        </SettingsCard>
      </SettingsBlock>

      <SettingsBlock title={t("settings.general.updates")}>
        <SettingsCard>
          <SettingsSwitchRow
            label={t("settings.general.checkToolUpdates")}
            help={{
              title: t("settings.general.checkToolUpdates"),
              body: t("settings.general.checkToolUpdatesHelp"),
            }}
            checked={settings.checkToolUpdatesOnStartup ?? false}
            onCheckedChange={(value) =>
              void onAutoSave({ checkToolUpdatesOnStartup: value })
            }
          />
        </SettingsCard>
      </SettingsBlock>

      <SettingsBlock title={t("settings.general.windowAndTerminal")}>
        <SettingsCard>
          <SettingsSwitchRow
            label={t("settings.launchOnStartup")}
            checked={!!settings.launchOnStartup}
            onCheckedChange={(value) =>
              void onAutoSave({ launchOnStartup: value })
            }
          />
          {settings.launchOnStartup && (
            <SettingsSwitchRow
              label={t("settings.silentStartup")}
              help={{
                title: t("settings.silentStartup"),
                body: t("settings.silentStartupDescription"),
              }}
              checked={!!settings.silentStartup}
              onCheckedChange={(value) =>
                void onAutoSave({ silentStartup: value })
              }
            />
          )}
          <SettingsSwitchRow
            label={t("settings.minimizeToTray")}
            help={{
              title: t("settings.minimizeToTray"),
              body: t("settings.general.minimizeToTrayHelp"),
            }}
            checked={settings.minimizeToTrayOnClose}
            onCheckedChange={(value) =>
              void onAutoSave({ minimizeToTrayOnClose: value })
            }
          />
          {/* Linux（AppIndicator）只能出原生菜单，没得选 */}
          {!isLinux() && (
            <SettingsRow
              label={t("settings.general.trayStyle")}
              help={{
                title: t("settings.general.trayStyle"),
                body: t("settings.general.trayStyleHelp"),
              }}
              control={
                <SegmentedControl
                  size="sm"
                  aria-label={t("settings.general.trayStyle")}
                  value={settings.nativeTrayMenu ? "menu" : "panel"}
                  onValueChange={(value) =>
                    void onAutoSave({ nativeTrayMenu: value === "menu" })
                  }
                  items={[
                    {
                      value: "panel",
                      label: t("settings.general.trayStylePanel"),
                    },
                    {
                      value: "menu",
                      label: t("settings.general.trayStyleMenu"),
                    },
                  ]}
                />
              }
            />
          )}
          {isLinux() && (
            <SettingsSwitchRow
              label={t("settings.useAppWindowControls")}
              help={{
                title: t("settings.useAppWindowControls"),
                body: t("settings.useAppWindowControlsDescription"),
              }}
              checked={!!settings.useAppWindowControls}
              onCheckedChange={(value) =>
                void onAutoSave({ useAppWindowControls: value })
              }
            />
          )}
          <SettingsSwitchRow
            label={t("settings.general.notifyWhenWaiting")}
            help={{
              title: t("settings.general.notifyWhenWaiting"),
              body: t("settings.general.notifyWhenWaitingHelp"),
            }}
            checked={settings.notifyWhenWaiting ?? true}
            onCheckedChange={(value) =>
              void onAutoSave({ notifyWhenWaiting: value })
            }
          />
          <SettingsSwitchRow
            label={t("settings.general.answerOutsideTerminal")}
            help={{
              title: t("settings.general.answerOutsideTerminal"),
              body: t("settings.general.answerOutsideTerminalHelp"),
            }}
            checked={settings.answerOutsideTerminal ?? true}
            onCheckedChange={(value) =>
              void onAutoSave({ answerOutsideTerminal: value })
            }
          />
          <SettingsSwitchRow
            label={t("settings.general.notifyPickUp")}
            help={{
              title: t("settings.general.notifyPickUp"),
              body: t("settings.general.notifyPickUpHelp"),
            }}
            checked={settings.notifyPickUp ?? true}
            onCheckedChange={(value) =>
              void onAutoSave({ notifyPickUp: value })
            }
          />
          <SettingsSwitchRow
            label={t("settings.general.notifyQuotaLow")}
            help={{
              title: t("settings.general.notifyQuotaLow"),
              body: t("settings.general.notifyQuotaLowHelp"),
            }}
            checked={settings.quotaNotices?.low ?? true}
            onCheckedChange={(low) =>
              void onAutoSave({
                quotaNotices: { ...settings.quotaNotices, low },
              })
            }
          />
          <SettingsSwitchRow
            label={t("settings.general.notifySpare")}
            help={{
              title: t("settings.general.notifySpare"),
              body: t("settings.general.notifySpareHelp"),
            }}
            checked={settings.quotaNotices?.spare !== "off"}
            onCheckedChange={(on) =>
              void onAutoSave({
                quotaNotices: {
                  ...settings.quotaNotices,
                  spare: on ? "ask" : "off",
                },
              })
            }
          />
          {isMac() && (
            <SettingsSwitchRow
              label={t("settings.general.keepAwake")}
              help={{
                title: t("settings.general.keepAwake"),
                body: t("settings.general.keepAwakeHelp"),
              }}
              checked={settings.keepAwake ?? true}
              onCheckedChange={(value) => void onAutoSave({ keepAwake: value })}
            />
          )}
          <SettingsSwitchRow
            label={t("settings.general.trustLocalProjects")}
            help={{
              title: t("settings.general.trustLocalProjects"),
              body: t("settings.general.trustLocalProjectsHelp"),
            }}
            checked={settings.trustLocalProjects ?? true}
            onCheckedChange={(value) =>
              void onAutoSave({ trustLocalProjects: value })
            }
          />
        </SettingsCard>
      </SettingsBlock>

      {/* the outbound proxy, once Settings' Network section on its own */}
      <SettingsBlock
        title={t("settings.advanced.globalProxy.title")}
        help={{
          title: t("settings.advanced.globalProxy.title"),
          body: t("settings.advanced.globalProxy.description"),
        }}
      >
        <div className="border-y border-border py-5">
          <GlobalProxySettings />
        </div>
      </SettingsBlock>
    </>
  );
}
