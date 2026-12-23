import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import i18n from "i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { ThemeProvider, useTheme } from "@/components/theme-provider";
import { en } from "@/i18n/locales";
import { useOpenRoomOnReturn } from "@/team/attention";
import { mapKnown, mapWhenKnown, requestTeamHand } from "@/team/hand";
import { recordName, shareText } from "@/team/ShareDialog";
import { forgetView } from "@/team/SiteView";
import { roomOf, sessionHash } from "@/lib/api/team";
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

/** What App does for the tab: a notification's room opens when the window comes back */
function OpenOnReturn() {
  useOpenRoomOnReturn();
  return null;
}

const page = () =>
  render(
    <ThemeProvider defaultTheme="system" storageKey="team-test-theme">
      <QueryClientProvider client={createTestQueryClient()}>
        <ThemeSwitch />
        <OpenOnReturn />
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

  it("keeps the code while the site does not answer, says so in words, and signs in once it does", async () => {
    const team = fakeTeam({ login: null });
    page();
    fireEvent.click(await screen.findByRole("button", { name: "Sign in with the browser" }));
    await screen.findByText("WXYZ-1234");
    team.unreachable = true;
    expect(await screen.findByText(/^Cannot reach shoal\.example.*the code is still good\.$/, undefined, { timeout: 6000 })).toBeTruthy();
    expect(screen.getByText("WXYZ-1234")).toBeTruthy();
    expect(screen.queryByText(/shoal\.errors/)).toBeNull();
    team.unreachable = false;
    team.signIn = "approved";
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1), { timeout: 6000 });
    expect(team.sent("shoal_person_sign_in").length).toBe(1);
  }, 15_000);

  it("opens by itself, or at a click, once a site that did not answer does", async () => {
    const team = fakeTeam();
    team.unreachable = true;
    page();
    const again = await screen.findByRole("button", { name: "Try again" }, { timeout: 5000 });
    expect(screen.getByRole("alert").textContent).toMatch(/^Cannot reach shoal\.example/);
    team.unreachable = false;
    fireEvent.click(again);
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1));
    expect(screen.queryByRole("alert")).toBeNull();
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

  it("shows the shore, not a white page, until the pages have loaded their first page", async () => {
    forgetView();
    const team = fakeTeam();
    page();
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1));
    const shore = () => screen.getByTestId("team-site-view").querySelector("svg image");
    expect(shore()).toBeTruthy();
    expect(screen.getByRole("status").textContent).toBe("Opening the team space…");
    heard({ kind: "page", url: "https://shoal.example/spaces/lab/chat", loading: true });
    expect(shore()).toBeTruthy();
    heard({ kind: "page", url: "https://shoal.example/spaces/lab/chat", loading: false });
    await waitFor(() => expect(shore()).toBeNull());
  });

  it("stops saying the space is opening when showing finds the pages loaded, though their word was missed", async () => {
    forgetView();
    const team = fakeTeam();
    team.viewReady = true;
    page();
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1));
    await waitFor(() => expect(screen.getByTestId("team-site-view").querySelector("svg image")).toBeNull());
  });

  it("hides the pages while its own dialog is over them: this computer's listeners and typing into terminals", async () => {
    const team = fakeTeam();
    page();
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1));
    heard({ kind: "page", url: "https://shoal.example/spaces/lab/chat", loading: false });
    // a hide the test before this one left in the queue may still arrive: only this dialog's is counted
    const before = team.sent("team_view_hide").length;
    fireEvent.click(screen.getByRole("button", { name: "This computer" }));
    expect(await screen.findByText("@ada-claude")).toBeTruthy();
    await waitFor(() => expect(team.sent("team_view_hide").length).toBe(before + 1));
    // under the dialog, the shore instead of a blank
    expect(screen.getByTestId("team-site-view").querySelector("svg image")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Listen" }));
    await waitFor(() => expect(team.sent("shoal_standby")).toContainEqual({ space: "lab", action: "on", client: "claude-code", trust: "read-only" }));
    fireEvent.click(screen.getByRole("switch", { name: /Type the team's prompts/ }));
    await waitFor(() => expect(team.prefs.delivery).toBe(true));
    // what the app does for the team on its own: on until the person turns it off
    const usage = screen.getByRole("switch", { name: /Report what this computer's sessions in rooms used/ });
    expect(usage.getAttribute("aria-checked")).toBe("true");
    fireEvent.click(usage);
    await waitFor(() => expect(team.sent("shoal_set_team_prefs").at(-1)).toEqual({ prefs: { usage: false, notify: true, delivery: true } }));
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
    team.ended = true;
    heard({ kind: "signed_out" });
    expect(await screen.findByRole("button", { name: "Sign in with the browser" })).toBeTruthy();
    expect(team.sent("team_view_close").length).toBe(1);
  });

  it("stays signed in when a link to the site's sign-in was only followed", async () => {
    const team = fakeTeam();
    page();
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1));
    heard({ kind: "signed_out" });
    await waitFor(() => expect(team.sent("shoal_person_me").length).toBeGreaterThan(1));
    expect(team.sent("team_view_close").length).toBe(0);
    expect(team.sent("shoal_person_sign_out").length).toBe(0);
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

describe("team files opened on this computer", () => {
  it("offers to save a file changed here back to the team, or to let it go", async () => {
    const team = fakeTeam();
    team.filesHere = [
      { id: "f1", space: "lab", name: "plans/week.md", path: "/tmp/week.md", changed: true },
      { id: "f2", space: "lab", name: "notes.md", path: "/tmp/notes.md", changed: false },
      { id: "f3", space: "lab", name: "deck.pptx", path: "/tmp/deck.pptx", changed: true },
    ];
    page();
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1));
    expect(await screen.findByText("week.md (lab) was changed on this computer")).toBeTruthy();
    expect(screen.queryByText(/notes\.md/)).toBeNull();
    fireEvent.click(screen.getAllByRole("button", { name: "Save to the team" })[0]);
    await waitFor(() => expect(team.sent("shoal_team_file_save")).toEqual([{ id: "f1" }]));
    await waitFor(() => expect(screen.getAllByRole("button", { name: "Save to the team" }).length).toBe(1));
    // said on the tab's own line: the app's toasts would be under the site's pages
    await waitFor(() => expect(screen.getAllByRole("status").some((s) => s.textContent?.includes("plans/week.md"))).toBe(true));
    // and an error in its words: the copy changed on the site since it was read
    team.saveError = 'shoal.errors.teamFileChangedThere {"name":"deck.pptx"}';
    fireEvent.click(await screen.findByRole("button", { name: "Save to the team" }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/deck\.pptx changed in the team/);
    fireEvent.click(screen.getAllByRole("button", { name: "Let it go" }).at(-1)!);
    await waitFor(() => expect(team.sent("shoal_team_file_forget")).toEqual([{ id: "f3" }]));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Team files changed on this computer" })).toBeNull());
  });
});

describe("messages in the team for the person", () => {
  const mention = { id: 31, space: "lab", group: 4, room: "Importer", by: "bo", text: "@ada the importer reads the file twice", why: "mention" };

  it("shows how many wait in the header, opens one's room, and reading the room clears it", async () => {
    const team = fakeTeam();
    team.attention = [mention, { ...mention, id: 32, group: 9, room: "Ops", why: "reply", text: "done" }];
    page();
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1));
    const forYou = await screen.findByRole("button", { name: "2 messages for you" });
    fireEvent.keyDown(forYou, { key: "Enter" });
    fireEvent.click(await screen.findByText("bo mentioned you in #Importer"));
    await waitFor(() => expect(team.sent("team_view_go")).toContainEqual({ to: "/spaces/lab/chat?group=4" }));
    // the room open: its message is read, the other stays
    heard({ kind: "page", url: "https://shoal.example/spaces/lab/chat?group=4", loading: false });
    await waitFor(() => expect(team.sent("shoal_team_attention_seen")).toContainEqual({ space: "lab", group: 4 }));
    act(() => emitTauriEvent("team-attention", team.attention));
    expect(await screen.findByRole("button", { name: "1 messages for you" })).toBeTruthy();
  });

  it("a notification heard while the window is away opens its room when the window comes back", async () => {
    const team = fakeTeam();
    page();
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1));
    const focus = vi.spyOn(document, "hasFocus").mockReturnValue(false);
    act(() => emitTauriEvent("team-attention", [mention]));
    focus.mockReturnValue(true);
    act(() => void window.dispatchEvent(new Event("focus")));
    focus.mockRestore();
    await waitFor(() => expect(team.sent("team_view_go")).toContainEqual({ to: "/spaces/lab/chat?group=4" }));
    heard({ kind: "page", url: "https://shoal.example/spaces/lab/chat?group=4", loading: false });
  });
});

describe("the room beside its page", () => {
  const ROOM = "https://shoal.example/spaces/lab/chat?group=4";
  const ask = { id: "q1", tool: "Bash", what: "npm test" };

  it("shows the person's sessions of the room that run here, answers what one asks, and opens its terminal", async () => {
    const team = fakeTeam();
    const hash = await sessionHash("sess-a");
    team.room.sessions = [
      { id: 7, agent: "ada-claude", label: "Importer speed", state: "working", online: true, owner: "ada", hash },
      { id: 8, agent: "bo-codex", label: "Docs", state: "idle", online: true, owner: "bo" },
    ];
    team.terminals = [{ id: "t1", app: "claude", title: "ada-claude", startedAt: 1, session: "sess-a", activity: "waiting", asking: ask }];
    team.used["sess-a"] = { input: 1200, output: 300, cacheRead: 48_500, cost: "0.42" };
    page();
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1));
    heard({ kind: "page", url: ROOM, loading: false });
    expect(await screen.findByText("Importer speed")).toBeTruthy();
    // the terminals are read apart from the room: they may come a moment later
    expect(await screen.findByText(/@ada-claude · in the app · waiting for you/)).toBeTruthy();
    // what it used, as this computer's own logs count it
    expect(await screen.findByText(/^50K tokens · \$0\.42 here$/)).toBeTruthy();
    expect(team.sent("get_session_usage_summary")).toContainEqual({ appType: "claude", sessionId: "sess-a" });
    // read after the sessions' records were scanned into the usage records
    expect(team.sent("sync_session_usage").length).toBeGreaterThan(0);
    // someone else's is only shown
    expect(screen.getByText("Docs")).toBeTruthy();
    expect(screen.getByText("@bo")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    await waitFor(() => expect(team.sent("shoal_terminal_answer")).toEqual([{ id: "t1", question: "q1", allow: true }]));
    const shown = vi.fn();
    window.addEventListener("shoal:show-terminal", shown);
    fireEvent.click(screen.getByRole("button", { name: "Open terminal" }));
    expect(shown).toHaveBeenCalledTimes(1);
    window.removeEventListener("shoal:show-terminal", shown);
    // the panel can be put away, and it stays away
    fireEvent.click(screen.getByRole("button", { name: "Hide this room's sessions" }));
    expect(screen.queryByText("Importer speed")).toBeNull();
    expect(localStorage.getItem("shoal.team.panel")).toBe("0");
  });

  it("puts a session of this computer in the room, and takes it out", async () => {
    const team = fakeTeam();
    team.room.available = [{ id: 9, agent: "ada-claude", label: "Profiling", hash: await sessionHash("sess-b") }];
    // one of the person's sessions on another computer: nothing to put in from here
    team.room.available.push({ id: 10, agent: "ada-claude", label: "Elsewhere", hash: "ff" });
    team.terminals = [{ id: "t2", app: "claude", title: "ada-claude", startedAt: 1, session: "sess-b" }];
    page();
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1));
    heard({ kind: "page", url: ROOM, loading: false });
    fireEvent.click(await screen.findByRole("button", { name: "Put in this room" }));
    expect(screen.queryByText("Elsewhere")).toBeNull();
    await waitFor(() => expect(team.sent("shoal_room_map")).toEqual([{ space: "lab", group: 4, session: 9, on: true }]));
    fireEvent.click(await screen.findByRole("button", { name: "Take out" }));
    await waitFor(() => expect(team.sent("shoal_room_map")).toContainEqual({ space: "lab", group: 4, session: 9, on: false }));
  });

  it("shares a session's last turns as the person, with its whole record as a file", async () => {
    const team = fakeTeam();
    team.sessions = [{ providerId: "claude", sessionId: "sess-c", title: "Speed up the importer", sourcePath: "/s/c.jsonl", lastActiveAt: 2 }];
    team.said["/s/c.jsonl"] = [
      { role: "user", content: "Why is the import slow?" },
      { role: "assistant", content: "The parser reads every row twice." },
    ];
    page();
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1));
    heard({ kind: "page", url: ROOM, loading: false });
    fireEvent.click(await screen.findByRole("button", { name: "Share a session" }));
    fireEvent.change(await screen.findByLabelText("Session"), { target: { value: "claude:sess-c" } });
    fireEvent.change(screen.getByLabelText("Your note"), { target: { value: "Found it" } });
    expect(await screen.findByText(/The parser reads every row twice/)).toBeTruthy();
    expect(screen.getByText("With Speed up the importer.md")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Share" }));
    await waitFor(() => expect(team.sent("shoal_room_share").length).toBe(1));
    const [sent] = team.sent("shoal_room_share");
    expect(sent).toMatchObject({ space: "lab", group: 4 });
    expect(sent.text).toMatch(/^Found it\n\n\*\*Speed up the importer\*\*/);
    expect(sent.record[0]).toBe("Speed up the importer.md");
    expect(sent.record[1]).toContain("Why is the import slow?");
  });
});

describe("a message handed to an agent", () => {
  const link = { site: "https://shoal.example", space: "lab", group: 4, message: 17, client: null, say: "Only look", url: "shoal://v1/team" };

  it("shows the message as the site has it, and starts the agent in a terminal once confirmed", async () => {
    const team = fakeTeam();
    page();
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1));
    act(() => requestTeamHand(link));
    expect(await screen.findByText("Can someone profile the importer?")).toBeTruthy();
    expect(screen.getByText(/lab · #Ops · message 17 by bo/)).toBeTruthy();
    const words = screen.getByLabelText("Your words for it") as HTMLTextAreaElement;
    expect(words.value).toBe("Only look");
    // the sheet opens focused on itself, not on the text box: with an input method on, a text box focused on its
    // own takes the first click away from the sheet
    await waitFor(() => expect(document.activeElement?.getAttribute("role")).toBe("dialog"));
    // nothing started before the person said so
    expect(team.sent("shoal_team_hand")).toEqual([]);
    fireEvent.click(await screen.findByRole("radio", { name: /ada-claude/ }));
    fireEvent.click(screen.getByRole("button", { name: "Start" }));
    await waitFor(() =>
      expect(team.sent("shoal_team_hand")).toEqual([{ login: "ada-claude", space: "lab", group: 4, message: 17, say: "Only look", cols: expect.any(Number), rows: expect.any(Number) }]),
    );
    // its session goes in the room once the site knows it
    expect(JSON.parse(localStorage.getItem("shoal.team.maps") ?? "[]")).toMatchObject([{ terminal: "t-hand", space: "lab", group: 4 }]);
  });

  it("says why when the message cannot be read, and from another site starts nothing", async () => {
    const team = fakeTeam();
    page();
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1));
    act(() => requestTeamHand({ ...link, message: 99 }));
    expect(await screen.findByRole("alert")).toBeTruthy();
    expect((screen.getByRole("button", { name: "Start" }) as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    act(() => requestTeamHand({ ...link, site: "https://elsewhere.example" }));
    await waitFor(() => expect(team.sent("shoal_room_message").length).toBe(1));
    expect(team.sent("shoal_team_hand")).toEqual([]);
  });
});

describe("the room the pages show", () => {
  it("follows the pages to another room they open in place", async () => {
    const team = fakeTeam();
    team.room.sessions = [{ id: 7, agent: "ada-claude", label: "Importer speed", state: "idle", online: true, owner: "ada", hash: "aa" }];
    page();
    await waitFor(() => expect(team.sent("team_view_show").length).toBe(1));
    expect(screen.queryByText("Importer speed")).toBeNull();
    // the site moved to a room with replaceState: no page load is heard, the address is read
    team.viewUrl = "https://shoal.example/spaces/lab/chat?group=4";
    expect(await screen.findByText("Importer speed", {}, { timeout: 4000 })).toBeTruthy();
    expect(team.sent("shoal_room_sessions")).toContainEqual({ space: "lab", group: 4 });
  });
});

describe("a session started on a message", () => {
  it("goes in its room once its client names it and the site knows it, and is let go when its terminal ends", async () => {
    const team = fakeTeam();
    mapWhenKnown("t-hand", "lab", 4);
    team.terminals = [{ id: "t-hand", app: "claude", title: "ada-claude", startedAt: 1, session: null }];
    expect(await mapKnown()).toEqual([]);
    team.terminals[0].session = "sess-h";
    expect(await mapKnown()).toEqual([]);
    team.room.available = [{ id: 11, agent: "ada-claude", label: "", hash: await sessionHash("sess-h") }];
    expect(await mapKnown()).toEqual(["t-hand"]);
    expect(team.sent("shoal_room_map")).toEqual([{ space: "lab", group: 4, session: 11, on: true }]);
    expect(JSON.parse(localStorage.getItem("shoal.team.maps") ?? "[]")).toEqual([]);
    mapWhenKnown("t-gone", "lab", 4);
    expect(await mapKnown()).toEqual(["t-gone"]);
  });
});

describe("what a room and a share are", () => {
  it("reads the room of a page", () => {
    expect(roomOf("https://shoal.example/spaces/lab/chat?group=4")).toEqual({ space: "lab", group: 4 });
    expect(roomOf("https://shoal.example/spaces/lab/chat")).toBeNull();
    expect(roomOf("https://shoal.example/spaces/lab/files?group=4")).toBeNull();
  });

  it("keeps a shared line within what the room takes", () => {
    const line = shareText("note", "T", "x".repeat(20_000), true);
    expect(line.length).toBeLessThanOrEqual(8000);
    expect(line.startsWith("note\n\n**T**\n\nxxx")).toBe(true);
    expect(line.endsWith("…")).toBe(true);
    expect(recordName('a/b: "c"?')).toBe("a b c.md");
  });
});
