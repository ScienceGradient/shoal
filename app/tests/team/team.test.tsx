import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import i18n from "i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ThemeProvider, useTheme } from "@/components/theme-provider";
import { en } from "@/i18n/locales";
import { forgetView } from "@/team/SiteView";
import { spaceOf, startOf, TeamPage } from "@/team/TeamPage";
import { fakeTeam } from "../msw/team";
import { emitTauriEvent } from "../msw/tauriMocks";
import { createTestQueryClient } from "../utils/testQueryClient";

vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

/** The app's own theme switch, as Settings has it */
let setTheme: (t: "light" | "dark" | "system") => void = () => undefined;
function ThemeSwitch() {
  setTheme = useTheme().setTheme;
  return null;
}

const page = () =>
  render(
    <ThemeProvider defaultTheme="system" storageKey="team-test-theme">
      <QueryClientProvider client={createTestQueryClient()}>
        <ThemeSwitch />
        <TeamPage />
      </QueryClientProvider>
    </ThemeProvider>,
  );

/** The tab's place for the pages, where a laid-out window would put it (jsdom lays nothing out) */
const AREA = { x: 220, y: 52, left: 220, top: 52, width: 780, height: 598, right: 1000, bottom: 650 };

beforeEach(async () => {
  localStorage.clear();
  // the app's theme follows the system's, which jsdom does not have: a light one
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: false,
    media: query,
    addEventListener: () => undefined,
    removeEventListener: () => undefined,
  }));
  forgetView();
  // the page's own words, as a person reads them (this file's i18n only)
  i18n.addResourceBundle("en", "translation", en, true, true);
  await i18n.changeLanguage("en");
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
    const r = this.dataset.testid === "team-site-view" || this.getAttribute("role") === "dialog" ? AREA : { x: 0, y: 0, left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
    return { ...r, toJSON: () => r } as DOMRect;
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const heard = (payload: unknown) => act(() => emitTauriEvent("team-view", payload));

describe("the Team tab", () => {
  it("asks the person to sign in as themself, then shows the site's own pages of their space over the tab", async () => {
    const team = fakeTeam({ login: null });
    page();
    fireEvent.click(await screen.findByRole("button", { name: "Sign in with the browser" }));
    expect(await screen.findByText("WXYZ-1234")).toBeTruthy();
    expect(team.sent("open_external")[0]).toEqual({ url: "https://shoal.example/desktop/WXYZ-1234" });
    team.signIn = "approved";
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1), { timeout: 6000 });
    expect(team.sent("team_view_show")[0]).toEqual({
      bounds: { x: 220, y: 52, width: 780, height: 598 },
      path: "/spaces/lab/chat",
      look: { lang: "en", theme: "system" },
    });
  }, 10_000);

  it("shows the pages in the app's language and theme, and again when either changes", async () => {
    const team = fakeTeam();
    page();
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1));
    expect(team.sent("team_view_look")).toEqual([]);
    act(() => setTheme("dark"));
    await waitFor(() => expect(team.sent("team_view_look")).toEqual([{ look: { lang: "en", theme: "dark" } }]));
    await act(() => i18n.changeLanguage("zh"));
    await waitFor(() => expect(team.sent("team_view_look").at(-1)).toEqual({ look: { lang: "zh", theme: "dark" } }));
    await act(() => i18n.changeLanguage("en"));
  });

  it("opens at the space last open, and keeps the place of the pages when the tab shows again", async () => {
    const team = fakeTeam({ spaces: ["lab", "kitchen"] });
    localStorage.setItem("shoal.team.space", "kitchen");
    const first = page();
    await waitFor(() => expect(team.sent("team_view_show")[0]?.path).toBe("/spaces/kitchen/chat"));
    first.unmount();
    await waitFor(() => expect(team.sent("team_view_hide").length).toBeGreaterThan(0));
    page();
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(2));
    expect(team.sent("team_view_show")[1].path).toBeNull();
  });

  it("follows the pages to another space, and remembers it", async () => {
    const team = fakeTeam({ spaces: ["lab", "kitchen"] });
    page();
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1));
    heard({ kind: "page", url: "https://shoal.example/spaces/kitchen/ops", loading: false });
    expect(localStorage.getItem("shoal.team.space")).toBe("kitchen");
    fireEvent.click(screen.getByRole("button", { name: "Team chat" }));
    await waitFor(() => expect(team.sent("team_view_go")).toContainEqual({ to: "/spaces/kitchen/chat" }));
  });

  it("gets about the pages from its header", async () => {
    const team = fakeTeam();
    page();
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    fireEvent.click(screen.getByRole("button", { name: "Forward" }));
    fireEvent.click(screen.getByRole("button", { name: "Reload" }));
    await waitFor(() => expect(team.sent("team_view_go")).toEqual([{ to: "back" }, { to: "forward" }, { to: "reload" }]));
    fireEvent.click(screen.getByRole("button", { name: "Open on the site" }));
    await waitFor(() => expect(team.sent("open_external")).toEqual([{ url: "https://shoal.example/spaces/lab/chat" }]));
  });

  it("hides the pages while its own dialog is over them: this computer's listeners and typing into terminals", async () => {
    const team = fakeTeam();
    page();
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1));
    heard({ kind: "page", url: "https://shoal.example/spaces/lab/chat", loading: false });
    fireEvent.click(screen.getByRole("button", { name: "This computer" }));
    expect(await screen.findByText("@ada-claude")).toBeTruthy();
    await waitFor(() => expect(team.sent("team_view_hide").length).toBe(1));
    fireEvent.click(screen.getByRole("button", { name: "Listen" }));
    await waitFor(() => expect(team.sent("shoal_standby")).toContainEqual({ space: "lab", action: "on", client: "claude-code", trust: "read-only" }));
    fireEvent.click(screen.getByRole("switch", { name: /Type the team's prompts/ }));
    await waitFor(() => expect(team.delivery).toBe(true));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(2));
  });

  it("says where a download went, and shows it in Finder", async () => {
    const team = fakeTeam();
    page();
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1));
    heard({ kind: "download", name: "清单.md", path: "/Users/ada/Downloads/清单.md", done: false, ok: true });
    expect(await screen.findByText("Downloading 清单.md…")).toBeTruthy();
    heard({ kind: "download", name: "清单.md", path: "/Users/ada/Downloads/清单.md", done: true, ok: true });
    fireEvent.click(await screen.findByText("清单.md is in Downloads"));
    await waitFor(() => expect(team.sent("team_view_reveal").length).toBe(1));
  });

  it("signs out: the pages and their cookie go first, then the session", async () => {
    const team = fakeTeam();
    page();
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1));
    fireEvent.click(screen.getByRole("button", { name: "Sign out of the team spaces" }));
    expect(await screen.findByRole("button", { name: "Sign in with the browser" })).toBeTruthy();
    const order = team.calls.map(([c]) => c).filter((c) => c === "team_view_close" || c === "shoal_person_sign_out");
    expect(order).toEqual(["team_view_close", "shoal_person_sign_out"]);
  });

  it("goes back to signing in when the site asks the pages to sign in: the session it kept ended", async () => {
    const team = fakeTeam();
    page();
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1));
    heard({ kind: "signed_out" });
    expect(await screen.findByRole("button", { name: "Sign in with the browser" })).toBeTruthy();
    expect(team.sent("team_view_close").length).toBe(1);
  });
});

describe("where the pages are", () => {
  it("reads the space of a page", () => {
    expect(spaceOf("https://shoal.club/spaces/lab/chat?room=3")).toBe("lab");
    expect(spaceOf("https://shoal.club/spaces/%E5%AE%9E%E9%AA%8C/files")).toBe("实验");
    expect(spaceOf("https://shoal.club/spaces/new")).toBeNull();
    expect(spaceOf("https://shoal.club/ada")).toBeNull();
    expect(spaceOf("not a url")).toBeNull();
  });

  it("opens at the space kept, else the first, else making one", () => {
    expect(startOf(["lab", "kitchen"], "kitchen")).toBe("/spaces/kitchen/chat");
    expect(startOf(["lab"], "gone")).toBe("/spaces/lab/chat");
    expect(startOf([], null)).toBe("/spaces/new");
  });
});
