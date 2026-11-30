import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClientProvider } from "@tanstack/react-query";
import { http, HttpResponse } from "msw";
import { describe, expect, it, vi } from "vitest";
import { LocalMasPage } from "@/shoal/LocalMasPage";
import { server } from "../msw/server";
import { createTestQueryClient } from "../utils/testQueryClient";

vi.mock("@/lib/toast", () => ({
  toast: { success: vi.fn(), error: vi.fn(), info: vi.fn() },
}));

const TAURI = "http://tauri.local";

/** nodejs.org's build for a Mac on Apple silicon, as the Connect dialog offers it */
const BUILD = {
  version: "22.23.5",
  file: "node-v22.23.5-darwin-arm64.tar.gz",
  url: "https://nodejs.org/dist/v22.23.5/node-v22.23.5-darwin-arm64.tar.gz",
  sha256: "e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d",
  size: 50_004_868,
};

/** The page on a computer whose forge says `cannot` (null: it can start), with no projects yet */
function show(cannot: () => string | null) {
  const asked: string[] = [];
  server.use(
    http.post(`${TAURI}/local_mas_forge`, () => HttpResponse.json(cannot())),
    http.post(`${TAURI}/local_mas_projects`, () => HttpResponse.json([])),
    http.post(`${TAURI}/shoal_terminals`, () => HttpResponse.json([])),
    http.post(`${TAURI}/shoal_node_offer`, () => {
      asked.push("offer");
      return HttpResponse.json(BUILD);
    }),
    http.post(`${TAURI}/shoal_node_fetch`, () => {
      asked.push("fetch");
      return HttpResponse.json(BUILD.version);
    }),
  );
  render(
    <QueryClientProvider client={createTestQueryClient()}>
      <LocalMasPage />
    </QueryClientProvider>,
  );
  return asked;
}

const newProject = () =>
  screen.getByRole("button", { name: "shoal.local.new" });

describe("Local projects on a computer where the forge can or cannot start", () => {
  it("says nothing more where it can start, and a project can be made", async () => {
    show(() => null);
    await screen.findByText("shoal.local.empty");
    await waitFor(() => expect(newProject()).toBeEnabled());
    expect(screen.queryByText(/^shoal\.errors\./)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: /shoal\.local\.getNode/ }),
    ).not.toBeInTheDocument();
  });

  it("says Node.js is why, fetches the build the Connect dialog offers, and checks again", async () => {
    let node = false;
    const asked = show(() => (node ? null : "shoal.errors.forgeNoNode"));

    expect(await screen.findByText("shoal.errors.forgeNoNode")).toBeInTheDocument();
    expect(newProject()).toBeDisabled();
    // what would be fetched, before anything comes down
    const get = await screen.findByRole("button", {
      name: /shoal\.local\.getNode.*22\.23\.5 · 50 MB/,
    });
    expect(asked).toEqual(["offer"]);

    node = true;
    fireEvent.click(get);
    await waitFor(() =>
      expect(screen.queryByText("shoal.errors.forgeNoNode")).not.toBeInTheDocument(),
    );
    expect(asked).toEqual(["offer", "fetch"]);
    expect(newProject()).toBeEnabled();
  });

  it("says where it looked when the kernel is missing, and offers no Node.js", async () => {
    show(
      () =>
        'shoal.errors.forgeMissing {"path":"/Applications/Shoal Workbench.app/Contents/Resources/forge","set":"SHOAL_SWARMFORGE"}',
    );
    expect(await screen.findByText("shoal.errors.forgeMissing")).toBeInTheDocument();
    expect(newProject()).toBeDisabled();
    expect(
      screen.queryByRole("button", { name: /shoal\.local\.getNode/ }),
    ).not.toBeInTheDocument();
  });
});
