import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import type { Provider } from "@/types";
import { SourcesPage, sourceText } from "@/shoal/SourcesPage";
import { getProviders, setProviders } from "../msw/state";

vi.mock("sonner", () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const key = (name: string, sortIndex: number): Provider => ({
  id: name.toLowerCase(),
  name,
  category: "custom",
  sortIndex,
  kind: "key",
  settingsConfig: {
    env: {
      ANTHROPIC_BASE_URL: "https://relay.example.com/anthropic",
      ANTHROPIC_AUTH_TOKEN: "sk-test-key",
      ANTHROPIC_MODEL: "glm-5",
    },
  },
});

const renderPage = () =>
  render(
    <QueryClientProvider client={new QueryClient()}>
      <SourcesPage apps={["claude", "codex", "hermes"]} />
    </QueryClientProvider>,
  );

describe("Model sources", () => {
  it("says a source's model and host, or that it is the client's own sign-in", () => {
    const own = (app: string) => `${app}'s own sign-in`;
    expect(sourceText("claude", key("Relay", 0), own, "none")).toBe(
      "glm-5 · relay.example.com",
    );
    expect(
      sourceText(
        "claude",
        { id: "d", name: "Default", settingsConfig: {}, kind: "own" },
        own,
        "none",
      ),
    ).toBe("claude's own sign-in");
    expect(
      sourceText(
        "claude",
        { id: "x", name: "Empty", category: "custom", settingsConfig: {} },
        own,
        "none",
      ),
    ).toBe("none");
  });

  it("lists each client's sources one row each, in their order, for the clients a session starts on a source", async () => {
    setProviders("claude", {
      relay: key("Relay", 2),
      first: key("First", 1),
    });
    renderPage();

    const claude = await screen.findByTestId("sources-claude");
    await within(claude).findByText("Relay");
    expect(
      within(claude)
        .getAllByRole("listitem")
        .map((row) => row.firstElementChild?.firstElementChild?.textContent),
    ).toEqual(["First", "Relay"]);
    expect(
      within(claude).getAllByText("glm-5 · relay.example.com"),
    ).toHaveLength(2);
    expect(screen.getByTestId("sources-codex")).toBeInTheDocument();
    // Hermes starts as it is configured: it has no sources here
    expect(screen.queryByTestId("sources-hermes")).not.toBeInTheDocument();
    // a source is added from a key
    expect(
      screen.getByRole("button", { name: "shoal.addKey.row" }),
    ).toBeInTheDocument();
  });

  it("says a source no session can start on so, and lists it all the same", async () => {
    setProviders("claude", {
      relay: key("Relay", 1),
      copilot: { ...key("Copilot", 2), kind: "unavailable" },
    });
    renderPage();
    const claude = await screen.findByTestId("sources-claude");
    const copilot = (await within(claude).findByText("Copilot")).closest("li")!;
    expect(
      within(copilot).getByText("shoal.sources.unavailable"),
    ).toBeInTheDocument();
    const relay = within(claude).getByText("Relay").closest("li")!;
    expect(within(relay).queryByText("shoal.sources.unavailable")).toBeNull();
  });

  it("renames a source with Enter and leaves it alone on Escape", async () => {
    renderPage();
    const claude = await screen.findByTestId("sources-claude");
    const row = (await within(claude).findByText("Claude Custom")).closest(
      "li",
    )!;

    fireEvent.click(
      within(row).getByRole("button", { name: "shoal.sources.rename" }),
    );
    fireEvent.change(within(row).getByRole("textbox"), {
      target: { value: "Renamed" },
    });
    fireEvent.keyDown(within(row).getByRole("textbox"), { key: "Escape" });
    expect(within(row).queryByRole("textbox")).toBeNull();
    expect(getProviders("claude")["claude-2"].name).toBe("Claude Custom");

    fireEvent.click(
      within(row).getByRole("button", { name: "shoal.sources.rename" }),
    );
    const input = within(row).getByRole("textbox");
    fireEvent.change(input, { target: { value: "  My relay  " } });
    fireEvent.submit(input.closest("form")!);
    await waitFor(() =>
      expect(getProviders("claude")["claude-2"].name).toBe("My relay"),
    );
    expect(await within(claude).findByText("My relay")).toBeInTheDocument();
  });

  it("deletes a source after asking, and never offers to delete the client's own sign-in", async () => {
    renderPage();
    const claude = await screen.findByTestId("sources-claude");
    const own = (await within(claude).findByText("Claude Default")).closest(
      "li",
    )!;
    expect(
      within(own).queryByRole("button", { name: "shoal.sources.delete" }),
    ).toBeNull();
    expect(
      within(own).getByText("shoal.sources.ownSignIn"),
    ).toBeInTheDocument();

    const row = within(claude).getByText("Claude Custom").closest("li")!;
    fireEvent.click(
      within(row).getByRole("button", { name: "shoal.sources.delete" }),
    );
    // asked first: nothing is gone yet
    expect(getProviders("claude")["claude-2"]).toBeDefined();
    fireEvent.click(
      await screen.findByRole("button", { name: "common.delete" }),
    );
    await waitFor(() =>
      expect(getProviders("claude")["claude-2"]).toBeUndefined(),
    );
    await waitFor(() =>
      expect(within(claude).queryByText("Claude Custom")).toBeNull(),
    );
  });
});
