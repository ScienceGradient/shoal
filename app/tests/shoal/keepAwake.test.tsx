import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GeneralSection } from "@/components/settings/sections/GeneralSection";
import type { SettingsFormState } from "@/hooks/useSettings";

vi.mock("react-i18next", () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock("@/components/theme-provider", () => ({
  useTheme: () => ({ theme: "system", setTheme: vi.fn() }),
}));
vi.mock("@/components/settings/GlobalProxySettings", () => ({
  GlobalProxySettings: () => null,
}));

const platform = vi.hoisted(() => ({ mac: true }));
vi.mock("@/lib/platform", async (original) => ({
  ...(await original<typeof import("@/lib/platform")>()),
  isMac: () => platform.mac,
  isLinux: () => !platform.mac,
}));

function show(settings: Partial<SettingsFormState> = {}) {
  const onAutoSave = vi.fn().mockResolvedValue(true);
  render(
    <GeneralSection
      settings={
        {
          showInTray: true,
          minimizeToTrayOnClose: true,
          language: "en",
          ...settings,
        } as SettingsFormState
      }
      onAutoSave={onAutoSave}
      onOpenApps={vi.fn()}
    />,
  );
  return onAutoSave;
}

const awake = () =>
  screen.queryByRole("switch", { name: "settings.general.keepAwake" });

describe("Settings › General: awake while a task from the site is at work", () => {
  beforeEach(() => {
    platform.mac = true;
  });

  it("is on until turned off, and saves the choice", () => {
    const onAutoSave = show();
    expect(awake()).toHaveAttribute("aria-checked", "true");
    fireEvent.click(awake()!);
    expect(onAutoSave).toHaveBeenCalledWith({ keepAwake: false });
  });

  it("shows what was saved", () => {
    const onAutoSave = show({ keepAwake: false });
    expect(awake()).toHaveAttribute("aria-checked", "false");
    fireEvent.click(awake()!);
    expect(onAutoSave).toHaveBeenCalledWith({ keepAwake: true });
  });

  it("is not offered where nothing holds the computer awake", () => {
    platform.mac = false;
    show();
    expect(awake()).toBeNull();
  });
});
