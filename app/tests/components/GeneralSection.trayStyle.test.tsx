import { render, screen, fireEvent } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach } from "vitest";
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

const platform = vi.hoisted(() => ({ linux: false }));
vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  isLinux: () => platform.linux,
}));

const baseSettings = {
  showInTray: true,
  minimizeToTrayOnClose: true,
  language: "zh",
} as SettingsFormState;

function renderSection(settings: Partial<SettingsFormState> = {}) {
  const onAutoSave = vi.fn().mockResolvedValue(true);
  render(
    <GeneralSection
      settings={{ ...baseSettings, ...settings }}
      onAutoSave={onAutoSave}
      onOpenApps={vi.fn()}
    />,
  );
  return onAutoSave;
}

describe("GeneralSection tray style", () => {
  beforeEach(() => {
    platform.linux = false;
  });

  it("defaults to the panel and saves the native menu when Menu is picked", () => {
    const onAutoSave = renderSection();
    const group = screen.getByRole("group", {
      name: "settings.general.trayStyle",
    });
    expect(group).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "settings.general.trayStylePanel" }),
    ).toHaveAttribute("aria-pressed", "true");

    fireEvent.click(
      screen.getByRole("button", { name: "settings.general.trayStyleMenu" }),
    );
    expect(onAutoSave).toHaveBeenCalledWith({ nativeTrayMenu: true });
  });

  it("switches back to the panel", () => {
    const onAutoSave = renderSection({ nativeTrayMenu: true });
    fireEvent.click(
      screen.getByRole("button", { name: "settings.general.trayStylePanel" }),
    );
    expect(onAutoSave).toHaveBeenCalledWith({ nativeTrayMenu: false });
  });

  it("is hidden on Linux, which only has the native menu", () => {
    platform.linux = true;
    renderSection();
    expect(
      screen.queryByRole("group", { name: "settings.general.trayStyle" }),
    ).not.toBeInTheDocument();
  });
});

describe("GeneralSection, what was added when Settings was tidied", () => {
  beforeEach(() => {
    platform.linux = false;
  });

  it("notifies when a client waits unless turned off, and saves the choice", () => {
    const onAutoSave = renderSection();
    const notify = screen.getByRole("switch", {
      name: "settings.general.notifyWhenWaiting",
    });
    expect(notify).toHaveAttribute("aria-checked", "true");
    fireEvent.click(notify);
    expect(onAutoSave).toHaveBeenCalledWith({ notifyWhenWaiting: false });
  });

  it("trusts local projects' folders unless turned off, and saves the choice", () => {
    const onAutoSave = renderSection();
    const trust = screen.getByRole("switch", {
      name: "settings.general.trustLocalProjects",
    });
    expect(trust).toHaveAttribute("aria-checked", "true");
    fireEvent.click(trust);
    expect(onAutoSave).toHaveBeenCalledWith({ trustLocalProjects: false });
  });

  it("holds the outbound proxy, and no terminal setting: sessions open in the app", () => {
    renderSection();
    expect(screen.getByText("global-proxy-settings")).toBeInTheDocument();
    expect(screen.queryByText("settings.general.outsideTerminal")).toBeNull();
    expect(screen.queryByText("settings.terminal.title")).toBeNull();
  });
});
