import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import "@testing-library/jest-dom";
import { GeneralSection } from "@/components/settings/sections/GeneralSection";
import type { SettingsFormState } from "@/hooks/useSettings";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock("@/components/theme-provider", () => ({
  useTheme: () => ({ theme: "system", setTheme: vi.fn() }),
}));

vi.mock("@/components/settings/GlobalProxySettings", () => ({
  GlobalProxySettings: () => <div>global-proxy-settings</div>,
}));

function renderSection(settings: Partial<SettingsFormState> = {}) {
  const onAutoSave = vi.fn().mockResolvedValue(true);
  render(
    <GeneralSection
      settings={
        {
          showInTray: true,
          minimizeToTrayOnClose: true,
          language: "zh",
          ...settings,
        } as SettingsFormState
      }
      onAutoSave={onAutoSave}
      onOpenApps={vi.fn()}
    />,
  );
  return onAutoSave;
}

const low = () =>
  screen.getByRole("switch", { name: "settings.general.notifyQuotaLow" });
const spare = () =>
  screen.getByRole("switch", { name: "settings.general.notifySpare" });

describe("GeneralSection, the two quota notices", () => {
  it("are both on until turned off, and each saves its own choice", () => {
    const onAutoSave = renderSection();
    expect(low()).toHaveAttribute("aria-checked", "true");
    expect(spare()).toHaveAttribute("aria-checked", "true");
    fireEvent.click(low());
    expect(onAutoSave).toHaveBeenLastCalledWith({
      quotaNotices: { low: false },
    });
    fireEvent.click(spare());
    expect(onAutoSave).toHaveBeenLastCalledWith({
      quotaNotices: { spare: "off" },
    });
  });

  it("follow the spare mode chosen when connecting, and keep the keep line as it is", () => {
    const onAutoSave = renderSection({
      quotaNotices: { low: false, spare: "off", keep: 35 },
    });
    expect(low()).toHaveAttribute("aria-checked", "false");
    expect(spare()).toHaveAttribute("aria-checked", "false");
    fireEvent.click(spare());
    expect(onAutoSave).toHaveBeenLastCalledWith({
      quotaNotices: { low: false, spare: "ask", keep: 35 },
    });
  });
});
