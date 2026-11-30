import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { describe, expect, it } from "vitest";
import type { KitStatus } from "@/lib/api/shoal";
import { ShoalComputer } from "@/shoal/ShoalComputer";
import { SHOW_TERMINAL } from "@/shoal/terminal";
import {
  APPROVE,
  CODE,
  fakeShoal,
  kitAgent,
  SIGNED_IN,
  SITE,
} from "../msw/shoal";
import { createTestQueryClient } from "../utils/testQueryClient";

/** The block over a stand-in command that says `status` of this computer */
function show(status: KitStatus = SIGNED_IN) {
  const shoal = fakeShoal(status);
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <ShoalComputer />
    </QueryClientProvider>,
  );
  return shoal;
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
// by the client's name (some glyphs carry the name too, as their title)
const rowOf = (client: string) =>
  screen.getByText(client, { selector: "span" }).closest("li")!;
const marks = (client: string) =>
  within(rowOf(client))
    .getAllByRole("img")
    .map((mark) => mark.getAttribute("aria-label"));

describe("ShoalComputer", () => {
  it("a row per agent with its client, its page on the site, and what of Shoal is in it", async () => {
    const shoal = show({
      ...SIGNED_IN,
      found: ["claude-code", "codex", "gemini-cli", "copilot", "zed"],
      writes: true,
      agents: [
        kitAgent("claude-code", "bo-claude", { rules: "all" }),
        kitAgent("codex", "bo-codex", {
          plugin: false,
          rules: "none",
          hooks: false,
        }),
        // a client without plugins or hooks: the skill alone
        kitAgent("gemini-cli", "bo-gemini", {
          plugin: null,
          rules: null,
          hooks: null,
        }),
      ],
    });
    await screen.findByText("@bo-claude");
    expect(marks("Claude Code")).toEqual([
      "shoal.kit.mark.skillOn",
      "shoal.kit.mark.pluginOn",
      "shoal.kit.mark.allOn",
      "shoal.kit.mark.hooksOn",
    ]);
    expect(marks("Codex")).toEqual([
      "shoal.kit.mark.skillOn",
      "shoal.kit.mark.pluginOff",
      "shoal.kit.mark.rulesOff",
      "shoal.kit.mark.hooksOff",
    ]);
    expect(marks("Gemini CLI")).toEqual(["shoal.kit.mark.skillOn"]);
    // found here without an agent: by the name people know, or its id when nobody listed it
    expect(
      within(rowOf("Copilot CLI")).getByText("shoal.kit.found"),
    ).toBeInTheDocument();
    expect(
      within(rowOf("zed")).getByRole("button", { name: "shoal.kit.add" }),
    ).toBeInTheDocument();

    fireEvent.click(button("@bo-codex"));
    fireEvent.click(button("shoal.kit.web"));
    await waitFor(() =>
      expect(shoal.opened).toEqual([
        `${SITE}/bo-codex`,
        `${SITE}/settings/agents`,
      ]),
    );
    expect(screen.getByText("shoal.computer.command")).toBeInTheDocument();
    // what the page shows it read; it changed nothing
    expect(shoal.calls).toEqual([]);
  });

  it("adding a client waits for the approval, opens its page once, then shows the agent", async () => {
    const shoal = show({
      ...SIGNED_IN,
      found: ["claude-code", "codex", "opencode", "gemini-cli"],
      skipped: ["gemini-cli"],
    });
    await screen.findByText("@bo-claude");
    fireEvent.click(
      within(rowOf("OpenCode")).getByRole("button", { name: "shoal.kit.add" }),
    );
    expect(await screen.findByText("shoal.kit.waiting")).toBeInTheDocument();
    expect(screen.getByText(CODE)).toBeInTheDocument();
    expect(shoal.calls).toEqual([["shoal_kit_add", { client: "opencode" }]]);
    await waitFor(() => expect(shoal.opened).toEqual([APPROVE]));
    // one request at a time: a client left out before can be added, but not beside this one
    expect(
      within(rowOf("Gemini CLI")).getByRole("button", {
        name: "shoal.kit.add",
      }),
    ).toBeDisabled();

    // approved on the site: the command's sign-in ends, and the next reading has the agent
    shoal.approve();
    expect(
      await screen.findByText("@bo-opencode", {}, { timeout: 5000 }),
    ).toBeInTheDocument();
    expect(screen.queryByText("shoal.kit.waiting")).toBeNull();
    // opened by itself once, not at every reading
    expect(shoal.opened).toEqual([APPROVE]);
  }, 10_000);

  it("a request this window did not start is shown but not opened; it can be opened and cancelled", async () => {
    const shoal = show({
      ...SIGNED_IN,
      found: ["claude-code", "codex", "opencode"],
      adding: "opencode",
      asking: { clients: ["opencode"], link: APPROVE, code: CODE },
    });
    expect(await screen.findByText(CODE)).toBeInTheDocument();
    expect(shoal.opened).toEqual([]);
    fireEvent.click(button("shoal.kit.openPage"));
    await waitFor(() => expect(shoal.opened).toEqual([APPROVE]));

    fireEvent.click(button("common.cancel"));
    expect(
      await within(rowOf("OpenCode")).findByRole("button", {
        name: "shoal.kit.add",
      }),
    ).toBeEnabled();
    expect(shoal.calls).toEqual([["shoal_kit_add_cancel", {}]]);

    // the command still names the request, but nothing waits here any more: the status is not read again
    expect(shoal.status.asking).not.toBeNull();
    const reads = shoal.reads;
    await new Promise((resolve) => setTimeout(resolve, 3500));
    expect(shoal.reads).toBe(reads);
  }, 10_000);

  it("while a request waits, nothing here rewrites the command's settings", async () => {
    show({
      ...SIGNED_IN,
      found: ["claude-code", "codex", "opencode"],
      agents: [
        kitAgent("claude-code", "bo-claude"),
        kitAgent("codex", "bo-codex", { ok: false, why: "no key here" }),
      ],
      adding: "opencode",
      asking: { clients: ["opencode"], link: APPROVE, code: CODE },
    });
    await screen.findByText(CODE);
    for (const name of ["shoal.kit.hooks", "shoal.kit.writes"])
      expect(screen.getByRole("switch", { name })).toBeDisabled();
    expect(button("shoal.kit.signInAgain")).toBeDisabled();
    expect(button("common.cancel")).toBeEnabled();
  });

  it("an agent whose key the site refuses, once checked, says why and signs in again through the command", async () => {
    const shoal = show({
      ...SIGNED_IN,
      local: false,
      agents: [
        kitAgent("claude-code", "bo-claude", { ok: true }),
        kitAgent("codex", "bo-codex", {
          ok: false,
          why: "the key is another agent’s",
        }),
      ],
    });
    expect(
      await screen.findByText("the key is another agent’s"),
    ).toBeInTheDocument();
    expect(
      within(rowOf("Claude Code")).queryByRole("button", {
        name: "shoal.kit.signInAgain",
      }),
    ).toBeNull();
    fireEvent.click(
      within(rowOf("Codex")).getByRole("button", {
        name: "shoal.kit.signInAgain",
      }),
    );
    expect(await screen.findByText("shoal.kit.waiting")).toBeInTheDocument();
    expect(shoal.calls).toEqual([["shoal_kit_add", { client: "codex" }]]);
    await waitFor(() => expect(shoal.opened).toEqual([APPROVE]));
  });

  it("read from files alone, nothing is said of a key the site was not asked about", async () => {
    show();
    await screen.findByText("@bo-codex");
    expect(
      screen.queryByRole("button", { name: "shoal.kit.signInAgain" }),
    ).toBeNull();
  });

  it("turning hooks off and allowing writes open a terminal where the person answers the command", async () => {
    const shoal = show();
    const shown: string[] = [];
    const showing = (e: Event) => shown.push((e as CustomEvent<string>).detail);
    window.addEventListener(SHOW_TERMINAL, showing);
    const hooks = await screen.findByRole("switch", {
      name: "shoal.kit.hooks",
    });
    const writes = screen.getByRole("switch", { name: "shoal.kit.writes" });
    expect(hooks).toBeChecked();
    expect(writes).not.toBeChecked();

    // the command takes these two from its person only: its terminal shows, and the switches stay as its files say
    fireEvent.click(hooks);
    await waitFor(() => expect(shown).toEqual(["t-no-hooks"]));
    fireEvent.click(writes);
    await waitFor(() =>
      expect(shown).toEqual(["t-no-hooks", "t-allow-writes"]),
    );
    window.removeEventListener(SHOW_TERMINAL, showing);
    expect(hooks).toBeChecked();
    expect(writes).not.toBeChecked();
    expect(shoal.calls).toEqual([
      [
        "shoal_kit_switch_in_terminal",
        { which: "no-hooks", cols: 120, rows: 32 },
      ],
      [
        "shoal_kit_switch_in_terminal",
        { which: "allow-writes", cols: 120, rows: 32 },
      ],
    ]);
  });

  it("turning hooks on and making writes ask go to the command at once, each choice alone", async () => {
    const shoal = show({ ...SIGNED_IN, hooks: false, writes: true });
    const hooks = await screen.findByRole("switch", {
      name: "shoal.kit.hooks",
    });
    const writes = screen.getByRole("switch", { name: "shoal.kit.writes" });
    fireEvent.click(hooks);
    await waitFor(() => expect(hooks).toBeEnabled());
    expect(hooks).toBeChecked();
    fireEvent.click(writes);
    await waitFor(() => expect(writes).toBeEnabled());
    expect(writes).not.toBeChecked();
    expect(shoal.calls).toEqual([
      ["shoal_kit_link", { hooks: true, writes: null }],
      ["shoal_kit_link", { hooks: null, writes: false }],
    ]);
  });

  it("a status the command could not read shows its line", async () => {
    show({ ...SIGNED_IN, error: "status: too old" });
    expect(await screen.findByText("status: too old")).toBeInTheDocument();
  });

  it("says so when the command here works with another site than the app", async () => {
    show({ ...SIGNED_IN, here: false, site: "https://other.example" });
    expect(
      await screen.findByText("shoal.computer.otherSite"),
    ).toBeInTheDocument();
  });
});
