import React, { Suspense } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen, waitFor, fireEvent } from "@testing-library/react";
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { http, HttpResponse } from "msw";
import type { Settings } from "@/types";
import { SettingsPage } from "@/components/settings/SettingsPage";
import { resetProviderState, getSettings, setSettings } from "../msw/state";
import { server } from "../msw/server";

const toastSuccessMock = vi.fn();
const toastErrorMock = vi.fn();

vi.mock("sonner", () => ({
  toast: {
    success: (...args: unknown[]) => toastSuccessMock(...args),
    error: (...args: unknown[]) => toastErrorMock(...args),
  },
}));

vi.mock("@/components/ui/dialog", () => ({
  Dialog: ({ open, children }: any) =>
    open ? <div data-testid="dialog-root">{children}</div> : null,
  DialogContent: ({ children }: any) => <div>{children}</div>,
  DialogHeader: ({ children }: any) => <div>{children}</div>,
  DialogFooter: ({ children }: any) => <div>{children}</div>,
  DialogTitle: ({ children }: any) => <h2>{children}</h2>,
  DialogDescription: ({ children }: any) => <div>{children}</div>,
}));

vi.mock("@/components/theme-provider", () => ({
  useTheme: () => ({ theme: "system", setTheme: vi.fn() }),
}));

vi.mock("@/components/settings/DirectorySettings", async () => {
  const actual = await vi.importActual<
    typeof import("@/components/settings/DirectorySettings")
  >("@/components/settings/DirectorySettings");
  return actual;
});

vi.mock("@/components/settings/AboutSection", () => ({
  AboutSection: () => <div>about</div>,
}));
// the outbound proxy has its own commands: here only the switches and the folders
vi.mock("@/components/settings/GlobalProxySettings", () => ({
  GlobalProxySettings: () => <div>global-proxy-settings</div>,
}));

const renderDialog = (
  props?: Partial<React.ComponentProps<typeof SettingsPage>>,
) => {
  const client = new QueryClient();
  const page = (
    section: React.ComponentProps<typeof SettingsPage>["section"],
  ) => (
    <QueryClientProvider client={client}>
      <Suspense fallback={<div data-testid="loading">loading</div>}>
        <SettingsPage section={section} onOpenApps={() => {}} {...props} />
      </Suspense>
    </QueryClientProvider>
  );
  const view = render(page(props?.section ?? "general"));
  return {
    ...view,
    /** Another section of the same Settings page: what was typed in the one left is still its draft */
    show: (section: React.ComponentProps<typeof SettingsPage>["section"]) =>
      view.rerender(
        <QueryClientProvider client={client}>
          <Suspense fallback={<div data-testid="loading">loading</div>}>
            <SettingsPage {...props} section={section} onOpenApps={() => {}} />
          </Suspense>
        </QueryClientProvider>,
      ),
  };
};

/** A switch of General saves at once: a save that has nothing to do with the folders */
const saveSomethingElse = async (view: ReturnType<typeof renderDialog>) => {
  view.show("general");
  const before = getSettings().minimizeToTrayOnClose;
  fireEvent.click(
    await screen.findByRole("switch", { name: "settings.minimizeToTray" }),
  );
  await waitFor(() =>
    expect(getSettings().minimizeToTrayOnClose).toBe(!before),
  );
  view.show("appConfig");
};

beforeEach(() => {
  resetProviderState();
  toastSuccessMock.mockReset();
  toastErrorMock.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("SettingsPage integration", () => {
  it("loads default settings from MSW", async () => {
    renderDialog();

    expect(
      await screen.findByRole("switch", { name: "settings.minimizeToTray" }),
    ).toBeChecked();
  });

  it("allows browsing and resetting an app's config directory", async () => {
    renderDialog({ section: "appConfig" });

    const claudeInput = (await screen.findByPlaceholderText(
      "settings.browsePlaceholderClaude",
    )) as HTMLInputElement;
    fireEvent.change(claudeInput, { target: { value: "/custom/claude" } });
    await waitFor(() => expect(claudeInput.value).toBe("/custom/claude"));

    const browseButtons = screen.getAllByRole("button", {
      name: "settings.browseDirectory",
    });
    const resetButtons = screen.getAllByRole("button", {
      name: "settings.resetDefault",
    });
    fireEvent.click(browseButtons[0]);
    await waitFor(() =>
      expect(claudeInput.value).toBe("/custom/claude/picked"),
    );

    fireEvent.click(resetButtons[0]);
    await waitFor(() => expect(claudeInput.value).toBe("/home/mock/.claude"));
  });

  it.each([undefined, "/saved/claude"])(
    "discards directory drafts after unrelated autosave with saved directory %s",
    async (savedDirectory) => {
      setSettings({ claudeConfigDir: savedDirectory });
      const resolvedDirectory = savedDirectory ?? "/home/mock/.claude";
      const saves: Settings[] = [];
      server.use(
        http.post("http://tauri.local/get_config_dir", async ({ request }) => {
          const { app } = (await request.json()) as { app: string };
          return HttpResponse.json(
            app === "claude" ? resolvedDirectory : `/default/${app}`,
          );
        }),
        http.post("http://tauri.local/save_settings", async ({ request }) => {
          const { settings } = (await request.json()) as { settings: Settings };
          saves.push(settings);
          setSettings(settings);
          return HttpResponse.json(true);
        }),
      );
      const view = renderDialog({ section: "appConfig" });

      const directory = await screen.findByPlaceholderText(
        "settings.browsePlaceholderClaude",
      );
      expect(directory).toHaveValue(resolvedDirectory);
      fireEvent.change(directory, { target: { value: "/unsaved/claude" } });
      expect(directory).toHaveValue("/unsaved/claude");
      expect(screen.getByRole("button", { name: "common.save" })).toBeEnabled();
      expect(saves).toHaveLength(0);

      await saveSomethingElse(view);
      expect(saves[0].claudeConfigDir).toBe(savedDirectory);
      await waitFor(() =>
        expect(
          screen.queryByRole("button", { name: "common.save" }),
        ).toBeNull(),
      );
      await waitFor(() =>
        expect(
          screen.getByPlaceholderText("settings.browsePlaceholderClaude"),
        ).toHaveValue(resolvedDirectory),
      );

      await saveSomethingElse(view);
      expect(saves).toHaveLength(2);
      expect(saves[1].claudeConfigDir).toBe(savedDirectory);
      expect(
        screen.getByPlaceholderText("settings.browsePlaceholderClaude"),
      ).toHaveValue(resolvedDirectory);
    },
  );

  it.each([undefined, "/saved/claude"])(
    "saves directory edits and resets after picker cancellation from %s",
    async (savedDirectory) => {
      setSettings({ claudeConfigDir: savedDirectory });
      const selectDirectory = vi.fn();
      server.use(
        http.post("http://tauri.local/get_config_dir", async ({ request }) => {
          const { app } = (await request.json()) as { app: string };
          return HttpResponse.json(
            app === "claude"
              ? (getSettings().claudeConfigDir ?? "/home/mock/.claude")
              : `/default/${app}`,
          );
        }),
        http.post("http://tauri.local/save_settings", async ({ request }) => {
          const { settings } = (await request.json()) as { settings: Settings };
          // The backend replaces settings, so an omitted override is cleared.
          setSettings({
            ...settings,
            claudeConfigDir: settings.claudeConfigDir,
          });
          return HttpResponse.json(true);
        }),
        http.post("http://tauri.local/pick_directory", () => {
          selectDirectory();
          return HttpResponse.json(null);
        }),
      );
      renderDialog({ section: "appConfig" });
      const directory = await screen.findByPlaceholderText(
        "settings.browsePlaceholderClaude",
      );
      fireEvent.change(directory, { target: { value: "/edited/claude" } });
      fireEvent.click(
        screen.getAllByRole("button", { name: "settings.browseDirectory" })[0],
      );
      await waitFor(() => expect(selectDirectory).toHaveBeenCalledOnce());
      expect(directory).toHaveValue("/edited/claude");
      expect(getSettings().claudeConfigDir).toBe(savedDirectory);

      fireEvent.click(screen.getByRole("button", { name: "common.save" }));
      await waitFor(() =>
        expect(getSettings().claudeConfigDir).toBe("/edited/claude"),
      );
      await waitFor(() => expect(toastSuccessMock).toHaveBeenCalledOnce());
      expect(directory).toHaveValue("/edited/claude");
      expect(screen.queryByRole("button", { name: "common.save" })).toBeNull();

      fireEvent.click(
        screen.getAllByRole("button", { name: "settings.resetDefault" })[0],
      );
      expect(directory).toHaveValue("/home/mock/.claude");
      expect(getSettings().claudeConfigDir).toBe("/edited/claude");
      fireEvent.click(screen.getByRole("button", { name: "common.save" }));
      await waitFor(() =>
        expect(getSettings().claudeConfigDir).toBeUndefined(),
      );
      await waitFor(() => expect(toastSuccessMock).toHaveBeenCalledTimes(2));
      expect(directory).toHaveValue("/home/mock/.claude");
      expect(screen.queryByRole("button", { name: "common.save" })).toBeNull();
    },
  );

  it.each([
    [
      "hermes",
      "hermesConfigDir",
      "settings.browsePlaceholderHermes",
      "/env/hermes-home",
    ],
    ["pi", "piConfigDir", "settings.browsePlaceholderPi", "/env/pi-agent"],
  ] as const)(
    "restores backend-resolved %s default after draft discard",
    async (targetApp, field, placeholder, backendDefault) => {
      setSettings({ [field]: undefined });
      const saves: Settings[] = [];
      server.use(
        http.post("http://tauri.local/get_config_dir", async ({ request }) => {
          const { app } = (await request.json()) as { app: string };
          return HttpResponse.json(
            app === targetApp ? backendDefault : `/default/${app}`,
          );
        }),
        http.post("http://tauri.local/save_settings", async ({ request }) => {
          const { settings } = (await request.json()) as { settings: Settings };
          saves.push(settings);
          setSettings({ ...settings, [field]: settings[field] });
          return HttpResponse.json(true);
        }),
      );
      const view = renderDialog({ section: "appConfig" });
      const directory = await screen.findByPlaceholderText(placeholder);
      await waitFor(() => expect(directory).toHaveValue(backendDefault));
      fireEvent.change(directory, { target: { value: `/draft/${targetApp}` } });
      expect(directory).toHaveValue(`/draft/${targetApp}`);
      await saveSomethingElse(view);
      await waitFor(() =>
        expect(
          screen.queryByRole("button", { name: "common.save" }),
        ).toBeNull(),
      );
      expect(saves[0][field]).toBeUndefined();
      await waitFor(() =>
        expect(screen.getByPlaceholderText(placeholder)).toHaveValue(
          backendDefault,
        ),
      );
    },
  );
});
