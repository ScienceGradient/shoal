import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { http, HttpResponse } from "msw";
import { describe, expect, it } from "vitest";
import type { KitStatus } from "@/lib/api/shoal";
import { ShoalAccount } from "@/shoal/ShoalAccount";
import { server } from "../msw/server";
import { fakeShoal, kitAgent, SIGNED_IN } from "../msw/shoal";
import { createTestQueryClient } from "../utils/testQueryClient";

const TAURI = "http://tauri.local";

/** A computer the command signed in; `unlink` answers Disconnect when given. */
function show(status: KitStatus = SIGNED_IN, unlink?: () => Promise<void>) {
  const shoal = fakeShoal(status);
  server.use(
    http.post(`${TAURI}/shoal_report_log`, () => HttpResponse.json([])),
    http.post(`${TAURI}/shoal_spaces`, () => HttpResponse.json([])),
  );
  if (unlink)
    server.use(
      http.post(`${TAURI}/shoal_kit_unlink`, async () => {
        shoal.calls.push(["shoal_kit_unlink", {}]);
        await unlink();
        shoal.status = { ...shoal.status, signedIn: false };
        return HttpResponse.json(shoal.status);
      }),
    );
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <ShoalAccount />
    </QueryClientProvider>,
  );
  return shoal;
}

const button = (name: string) => screen.getByRole("button", { name });

describe("ShoalAccount", () => {
  it("disconnecting says the keys stay, shows that it is at work, and leaves this computer not connected", async () => {
    let done = () => {};
    const shoal = show(
      SIGNED_IN,
      () => new Promise<void>((resolve) => (done = resolve)),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "shoal.account.disconnect" }),
    );
    // where the person decides: Shoal goes out of the clients, the agents and their keys stay
    expect(screen.getByText("shoal.account.confirm")).toBeInTheDocument();
    expect(
      screen.getByText("shoal.account.disconnectHint"),
    ).toBeInTheDocument();
    expect(button("shoal.account.pairAgain")).toBeEnabled();

    fireEvent.click(button("shoal.account.disconnect"));
    await waitFor(() =>
      expect(button("shoal.account.disconnect")).toBeDisabled(),
    );
    expect(
      button("shoal.account.disconnect").querySelector(".animate-spin"),
    ).not.toBeNull();
    expect(button("shoal.account.pairAgain")).toBeDisabled();

    done();
    expect(
      await screen.findByText("shoal.account.unpaired"),
    ).toBeInTheDocument();
    expect(button("shoal.pair.open")).toBeEnabled();
    expect(shoal.calls).toEqual([["shoal_kit_unlink", {}]]);
  });

  it("offers a newer Node.js where the command runs on one the app fetched, and fetches it", async () => {
    const shoal = show();
    shoal.newerNode = {
      version: "22.23.5",
      file: "node-v22.23.5-darwin-arm64.tar.gz",
      url: "https://nodejs.org/dist/v22.23.5/node-v22.23.5-darwin-arm64.tar.gz",
      sha256:
        "e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d",
      size: 50_004_868,
    };
    // beside "Update the command"
    const update = await screen.findByRole("button", {
      name: "shoal.node.update",
    });
    expect(update.previousElementSibling).toBe(button("shoal.account.update"));
    const reads = shoal.reads;
    fireEvent.click(update);
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "shoal.node.update" }),
      ).toBeNull(),
    );
    expect(shoal.calls).toEqual([["shoal_node_fetch", {}]]);
    // what the command says after it is what the page shows
    expect(shoal.reads).toBeGreaterThan(reads);
  });

  it("offers no Node.js where the command runs on your own, or on the newest", async () => {
    show();
    await screen.findByRole("button", { name: "shoal.account.update" });
    await new Promise((settle) => setTimeout(settle, 50));
    expect(
      screen.queryByRole("button", { name: "shoal.node.update" }),
    ).toBeNull();
  });

  it("checks again with the site and each client, and shows each failed check with its fix", async () => {
    const shoal = show();
    shoal.checked = {
      ...SIGNED_IN,
      local: false,
      agents: [
        kitAgent("claude-code", "bo-claude", { ok: true }),
        kitAgent("codex", "bo-codex", { ok: false, why: "no key here" }),
      ],
    };
    shoal.doctor = {
      ok: false,
      checks: [
        {
          ok: true,
          what: "Node.js 22.11.0",
          fix: "Install Node.js 20 or newer.",
        },
        {
          ok: false,
          what: "shoal.club answers",
          fix: "Check this computer's network.",
        },
      ],
    };
    fireEvent.click(
      await screen.findByRole("button", { name: "shoal.account.checkAgain" }),
    );
    expect(await screen.findByText("shoal.club answers")).toBeInTheDocument();
    expect(
      screen.getByText("Check this computer's network."),
    ).toBeInTheDocument();
    expect(screen.queryByText("Node.js 22.11.0")).toBeNull();
    // what the site said of each key shows on that client's row
    expect(await screen.findByText("no key here")).toBeInTheDocument();
    expect(shoal.calls).toEqual([["shoal_kit_doctor", {}]]);
  });

  it("a check-up with nothing wrong says so", async () => {
    const shoal = show();
    shoal.doctor = {
      ok: true,
      checks: [
        { ok: true, what: "Signed in as bo-claude", fix: "Run `shoal login`." },
      ],
    };
    fireEvent.click(
      await screen.findByRole("button", { name: "shoal.account.checkAgain" }),
    );
    expect(
      await screen.findByText("shoal.account.allPass"),
    ).toBeInTheDocument();
  });

  it("updates the command in one press", async () => {
    const shoal = show();
    fireEvent.click(
      await screen.findByRole("button", { name: "shoal.account.update" }),
    );
    await waitFor(() =>
      expect(shoal.calls).toEqual([["shoal_kit_update", {}]]),
    );
    await waitFor(() => expect(button("shoal.account.update")).toBeEnabled());
  });

  it("lists each agent with its client", async () => {
    show();
    expect(await screen.findByText("bo-codex")).toBeInTheDocument();
    expect(screen.getAllByText("Codex").length).toBeGreaterThan(0);
  });

  it("what goes to Shoal names the one question sent once answering from the web is on, before what never is", async () => {
    show();
    const never = await screen.findByText("shoal.account.sendNever");
    const rows = [...never.closest("ul")!.querySelectorAll("li")].map(
      (row) => row.textContent,
    );
    expect(rows.slice(-2)).toEqual([
      "shoal.account.yesshoal.account.sendAsk",
      "shoal.account.noshoal.account.sendNever",
    ]);
  });
});
