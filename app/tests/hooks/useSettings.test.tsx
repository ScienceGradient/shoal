import { renderHook, act } from "@testing-library/react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { useSettings } from "@/hooks/useSettings";
import type { Settings } from "@/types";

const mutateAsyncMock = vi.fn();
const useSettingsQueryMock = vi.fn();
const setAutoLaunchMock = vi.fn();
const updateTrayMenuMock = vi.fn();
const toastErrorMock = vi.fn();
const toastSuccessMock = vi.fn();
const invalidatePiDirectoryCachesMock = vi.fn();

let settingsFormMock: any;
let directorySettingsMock: any;
let serverSettings: Settings;

vi.mock("sonner", () => ({
  toast: {
    error: (...args: unknown[]) => toastErrorMock(...args),
    success: (...args: unknown[]) => toastSuccessMock(...args),
  },
}));

vi.mock("@/hooks/useSettingsForm", () => ({
  useSettingsForm: () => settingsFormMock,
}));

vi.mock("@/hooks/useDirectorySettings", () => ({
  useDirectorySettings: () => directorySettingsMock,
}));

vi.mock("@/lib/query", () => ({
  invalidatePiDirectoryCaches: (...args: unknown[]) =>
    invalidatePiDirectoryCachesMock(...args),
  useSettingsQuery: (...args: unknown[]) => useSettingsQueryMock(...args),
  useSaveSettingsMutation: () => ({
    mutateAsync: mutateAsyncMock,
    isPending: false,
  }),
}));

vi.mock("@tanstack/react-query", async () => {
  const actual = await vi.importActual<typeof import("@tanstack/react-query")>(
    "@tanstack/react-query",
  );
  return { ...actual, useQueryClient: () => ({}) };
});

vi.mock("@/lib/api", () => ({
  settingsApi: {
    setAutoLaunch: (...args: unknown[]) => setAutoLaunchMock(...args),
  },
  providersApi: {
    updateTrayMenu: (...args: unknown[]) => updateTrayMenuMock(...args),
  },
}));

const createSettingsFormMock = (overrides: Record<string, unknown> = {}) => ({
  settings: {
    showInTray: true,
    minimizeToTrayOnClose: true,
    claudeConfigDir: "/claude",
    codexConfigDir: "/codex",
    geminiConfigDir: "/gemini",
    opencodeConfigDir: "/opencode",
    openclawConfigDir: "/openclaw",
    hermesConfigDir: "/hermes",
    piConfigDir: "/pi",
    language: "zh",
  },
  isLoading: false,
  initialLanguage: "zh",
  updateSettings: vi.fn(),
  resetSettings: vi.fn(),
  syncLanguage: vi.fn(),
  ...overrides,
});

const createDirectorySettingsMock = (
  overrides: Record<string, unknown> = {},
) => ({
  resolvedDirs: {
    claude: "/default/claude",
    codex: "/default/codex",
    gemini: "/default/gemini",
    opencode: "/default/opencode",
    openclaw: "/default/openclaw",
    hermes: "/default/hermes",
    pi: "/default/pi",
  },
  isLoading: false,
  updateDirectory: vi.fn(),
  browseDirectory: vi.fn(),
  resetDirectory: vi.fn(),
  resetAllDirectories: vi.fn(),
  ...overrides,
});

describe("useSettings hook", () => {
  beforeEach(() => {
    mutateAsyncMock.mockReset();
    useSettingsQueryMock.mockReset();
    setAutoLaunchMock.mockReset();
    updateTrayMenuMock.mockReset();
    toastErrorMock.mockReset();
    toastSuccessMock.mockReset();
    window.localStorage.clear();

    serverSettings = {
      showInTray: true,
      minimizeToTrayOnClose: true,
      claudeConfigDir: "/server/claude",
      codexConfigDir: "/server/codex",
      geminiConfigDir: "/server/gemini",
      opencodeConfigDir: "/server/opencode",
      openclawConfigDir: "/server/openclaw",
      hermesConfigDir: "/server/hermes",
      piConfigDir: "/server/pi",
      language: "zh",
    };

    useSettingsQueryMock.mockReturnValue({
      data: serverSettings,
      isLoading: false,
    });

    settingsFormMock = createSettingsFormMock({
      settings: {
        ...serverSettings,
        language: "zh",
      },
    });
    directorySettingsMock = createDirectorySettingsMock();

    mutateAsyncMock.mockResolvedValue(true);
    setAutoLaunchMock.mockResolvedValue(true);
    updateTrayMenuMock.mockResolvedValue(true);
  });

  it("saves settings with each client's directory trimmed, and words the tray again", async () => {
    serverSettings = {
      ...serverSettings,
      codexConfigDir: undefined,
      language: "en",
    };
    useSettingsQueryMock.mockReturnValue({
      data: serverSettings,
      isLoading: false,
    });

    settingsFormMock = createSettingsFormMock({
      settings: {
        ...serverSettings,
        claudeConfigDir: "  /custom/claude  ",
        codexConfigDir: "   ",
        openclawConfigDir: "  /custom/openclaw  ",
        language: "en",
      },
      initialLanguage: "en",
    });

    const { result } = renderHook(() => useSettings());

    let saved = false;
    await act(async () => {
      saved = await result.current.saveSettings();
    });

    expect(saved).toBe(true);
    expect(mutateAsyncMock).toHaveBeenCalledTimes(1);
    const payload = mutateAsyncMock.mock.calls[0][0] as Settings;
    expect(payload.claudeConfigDir).toBe("/custom/claude");
    expect(payload.codexConfigDir).toBeUndefined();
    expect(payload.openclawConfigDir).toBe("/custom/openclaw");
    expect(payload.language).toBe("en");
    expect(window.localStorage.getItem("language")).toBe("en");
    expect(updateTrayMenuMock).toHaveBeenCalledTimes(1);
    expect(toastSuccessMock).toHaveBeenCalledTimes(1);
    expect(toastErrorMock).not.toHaveBeenCalled();
  });

  it("sets launch at login only when it changed", async () => {
    serverSettings = { ...serverSettings, launchOnStartup: false };
    useSettingsQueryMock.mockReturnValue({
      data: serverSettings,
      isLoading: false,
    });
    settingsFormMock = createSettingsFormMock({
      settings: { ...serverSettings, language: "zh" },
    });

    const { result } = renderHook(() => useSettings());

    await act(async () => {
      await result.current.autoSaveSettings({ notifyWhenWaiting: false });
    });
    expect(setAutoLaunchMock).not.toHaveBeenCalled();

    await act(async () => {
      await result.current.autoSaveSettings({ launchOnStartup: true });
    });
    expect(setAutoLaunchMock).toHaveBeenCalledWith(true);
  });

  it("sanitizes the Pi directory and looks for its sessions again", async () => {
    settingsFormMock = createSettingsFormMock({
      settings: {
        ...serverSettings,
        piConfigDir: "  /custom/pi  ",
      },
    });

    const { result } = renderHook(() => useSettings());

    await act(async () => {
      await result.current.saveSettings(undefined, { silent: true });
    });

    const payload = mutateAsyncMock.mock.calls[0][0] as Settings;
    expect(payload.piConfigDir).toBe("/custom/pi");
    expect(toastSuccessMock).not.toHaveBeenCalled();
    expect(invalidatePiDirectoryCachesMock).toHaveBeenCalledTimes(1);
  });

  it("auto-saves the persisted directory, not an unsaved draft", async () => {
    // Directory rows only commit on the explicit Save button. An unrelated
    // auto-save (a General tab toggle) must not smuggle the half-typed path in.
    serverSettings = {
      ...serverSettings,
      ompConfigDir: "/server/omp",
      hermesConfigDir: "/server/hermes",
    };
    useSettingsQueryMock.mockReturnValue({
      data: serverSettings,
      isLoading: false,
    });
    settingsFormMock = createSettingsFormMock({
      settings: {
        ...serverSettings,
        ompConfigDir: "/draft/omp",
        hermesConfigDir: "/draft/hermes",
      },
    });

    const { result } = renderHook(() => useSettings());

    await act(async () => {
      await result.current.autoSaveSettings({ launchOnStartup: true });
    });

    const payload = mutateAsyncMock.mock.calls[0][0] as Settings;
    expect(payload.ompConfigDir).toBe("/server/omp");
    expect(payload.hermesConfigDir).toBe("/server/hermes");
  });

  it("resets form, language and directories using server data", () => {
    serverSettings = {
      ...serverSettings,
      claudeConfigDir: "  /server/claude  ",
      codexConfigDir: "   ",
      language: "zh",
    };
    useSettingsQueryMock.mockReturnValue({
      data: serverSettings,
      isLoading: false,
    });

    settingsFormMock = createSettingsFormMock({
      settings: {
        ...serverSettings,
        language: "zh",
      },
      initialLanguage: "zh",
    });
    directorySettingsMock = createDirectorySettingsMock();

    const { result } = renderHook(() => useSettings());

    act(() => {
      result.current.resetSettings();
    });

    expect(settingsFormMock.resetSettings).toHaveBeenCalledWith(serverSettings);
    expect(settingsFormMock.syncLanguage).toHaveBeenCalledWith(
      settingsFormMock.initialLanguage,
    );
    expect(directorySettingsMock.resetAllDirectories).toHaveBeenCalledWith({
      claude: "/server/claude",
      codex: undefined,
      gemini: "/server/gemini",
      grokbuild: undefined,
      opencode: "/server/opencode",
      openclaw: "/server/openclaw",
      hermes: "/server/hermes",
      pi: "/server/pi",
    });
  });

  it("returns false immediately when settings state is missing", async () => {
    settingsFormMock = createSettingsFormMock({
      settings: null,
    });

    const { result } = renderHook(() => useSettings());

    let saved = true;
    await act(async () => {
      saved = await result.current.saveSettings();
    });

    expect(saved).toBe(false);
    expect(mutateAsyncMock).not.toHaveBeenCalled();
  });

  it("throws when save mutation rejects and says so", async () => {
    settingsFormMock = createSettingsFormMock();
    const rejection = new Error("save failed");
    mutateAsyncMock.mockRejectedValueOnce(rejection);

    const { result } = renderHook(() => useSettings());

    await expect(
      act(async () => {
        await result.current.saveSettings();
      }),
    ).rejects.toThrow("save failed");

    expect(toastErrorMock).toHaveBeenCalledTimes(1);
    expect(updateTrayMenuMock).not.toHaveBeenCalled();
  });
});
