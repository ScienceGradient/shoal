import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { KeySource } from "@/shoal/KeySource";

const fetchModels = vi.fn();
const importLink = vi.fn();
const getAll = vi.fn();
vi.mock("@/lib/api/model-fetch", () => ({
  fetchModelsForConfig: (...args: unknown[]) => fetchModels(...args),
}));
vi.mock("@/lib/api/deeplink", () => ({
  deeplinkApi: { importFromDeeplink: (r: unknown) => importLink(r) },
}));
vi.mock("@/lib/api", () => ({
  providersApi: { getAll: (app: string) => getAll(app) },
}));

const RELAY = [
  "gemini-3-pro",
  "glm-4.6",
  "claude-opus-5-5",
  "claude-sonnet-5-5",
  "claude-haiku-5-5",
  "gpt-5.2-codex",
  "gpt-5.2",
  "text-embedding-3-small",
].map((id) => ({ id, ownedBy: null }));

/** Opens the form and fills the address and key */
const ALL = ["claude", "codex", "gemini", "opencode"] as const;

function fill(
  app: (typeof ALL)[number],
  onAdded = vi.fn(),
  endpoint = "https://relay.example.com/v1/",
  key = "sk-relay-abcdefgh1234",
) {
  render(<KeySource app={app} clients={[...ALL]} onAdded={onAdded} />);
  fireEvent.click(screen.getByRole("button", { name: /addKey\.row/ }));
  fireEvent.change(screen.getByLabelText("shoal.addKey.endpoint"), {
    target: { value: endpoint },
  });
  fireEvent.change(screen.getByLabelText("shoal.addKey.key"), {
    target: { value: key },
  });
  return onAdded;
}

const next = () =>
  fireEvent.click(screen.getByRole("button", { name: "shoal.addKey.next" }));
const add = () =>
  fireEvent.click(screen.getByRole("button", { name: "shoal.addKey.add" }));

describe("a key added as a model source", () => {
  beforeEach(() => {
    fetchModels.mockReset();
    importLink.mockReset().mockResolvedValue({ type: "provider", id: "new" });
    getAll.mockReset().mockResolvedValue({});
  });

  it("asks for an address and a key, each in its own field, and reads nothing out of other text", () => {
    render(<KeySource app="claude" clients={[...ALL]} onAdded={vi.fn()} />);
    fireEvent.click(screen.getByRole("button", { name: /addKey\.row/ }));
    expect(
      screen.getByRole("button", { name: "shoal.addKey.next" }),
    ).toBeDisabled();
    // the key is not shown as it is typed
    expect(screen.getByLabelText("shoal.addKey.key")).toHaveAttribute(
      "type",
      "password",
    );
    // a paste on the page is no source
    fireEvent.paste(window, {
      clipboardData: {
        getData: () => "https://relay.example.com sk-relay-abcdefgh1234",
      },
    });
    expect(fetchModels).not.toHaveBeenCalled();
  });

  it("checks the address and the key before asking the source", () => {
    fill("claude", vi.fn(), "relay.example.com");
    next();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "shoal.addKey.badEndpoint",
    );
    fireEvent.change(screen.getByLabelText("shoal.addKey.endpoint"), {
      target: { value: "https://relay.example.com" },
    });
    fireEvent.change(screen.getByLabelText("shoal.addKey.key"), {
      target: { value: "sk-1" },
    });
    next();
    expect(screen.getByRole("alert")).toHaveTextContent(
      "shoal.addKey.shortKey",
    );
    expect(fetchModels).not.toHaveBeenCalled();
  });

  it("for Claude Code, offers its models with the main and fast ones picked, and saves its tiers", async () => {
    fetchModels.mockResolvedValue(RELAY);
    const onAdded = fill("claude");
    next();
    const main = await screen.findByLabelText("shoal.addKey.main");
    expect(fetchModels).toHaveBeenCalledWith(
      "https://relay.example.com/v1",
      "sk-relay-abcdefgh1234",
    );
    expect(main).toHaveValue("claude-opus-5-5");
    expect(screen.getByLabelText("shoal.addKey.fast")).toHaveValue(
      "claude-haiku-5-5",
    );
    expect(
      [...(main as HTMLSelectElement).options].map((o) => o.value),
    ).not.toContain("text-embedding-3-small");
    fireEvent.change(main, { target: { value: "claude-sonnet-5-5" } });
    add();
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith("new", "claude"));
    expect(importLink.mock.calls[0][0]).toMatchObject({
      resource: "provider",
      app: "claude",
      name: "relay.example.com",
      // Claude Code adds /v1/messages itself: the /v1 typed comes off
      endpoint: "https://relay.example.com",
      apiKey: "sk-relay-abcdefgh1234",
      // and the card stays out of the client's own configuration
      enabled: false,
      model: "claude-sonnet-5-5",
      opusModel: "claude-opus-5-5",
      sonnetModel: "claude-sonnet-5-5",
      haikuModel: "claude-haiku-5-5",
    });
  });

  it("is listed under the name given, else under its host", async () => {
    fetchModels.mockResolvedValue(RELAY);
    const onAdded = fill("claude");
    fireEvent.change(screen.getByLabelText("shoal.addKey.name"), {
      target: { value: "Claude API" },
    });
    next();
    await screen.findByLabelText("shoal.addKey.main");
    add();
    await waitFor(() => expect(onAdded).toHaveBeenCalled());
    expect(importLink.mock.calls[0][0].name).toBe("Claude API");
  });

  it("for Codex, when chosen, offers only what Codex can run", async () => {
    fetchModels.mockResolvedValue(RELAY);
    const onAdded = fill("claude");
    fireEvent.click(screen.getByRole("radio", { name: "Codex" }));
    next();
    const model = await screen.findByLabelText("shoal.addKey.model");
    expect(model).toHaveValue("gpt-5.2-codex");
    expect(
      [...(model as HTMLSelectElement).options].map((o) => o.value),
    ).toEqual(["gpt-5.2-codex", "gpt-5.2"]);
    add();
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith("new", "codex"));
    expect(importLink.mock.calls[0][0]).toMatchObject({
      app: "codex",
      model: "gpt-5.2-codex",
    });
  });

  it("is the source already there only when address, key and model are all the same", async () => {
    fetchModels.mockResolvedValue(RELAY);
    const card = (model: string) => ({
      id: "old",
      settingsConfig: {
        env: {
          ANTHROPIC_BASE_URL: "https://relay.example.com",
          ANTHROPIC_AUTH_TOKEN: "sk-relay-abcdefgh1234",
          ANTHROPIC_MODEL: model,
        },
      },
    });
    getAll.mockResolvedValue({ old: card("claude-opus-5-5") });
    const onAdded = fill("claude");
    next();
    await screen.findByLabelText("shoal.addKey.main");
    add();
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith("old", "claude"));
    expect(importLink).not.toHaveBeenCalled();
  });

  it("adds the same key with another model as a source of its own", async () => {
    fetchModels.mockResolvedValue(RELAY);
    getAll.mockResolvedValue({
      old: {
        id: "old",
        settingsConfig: {
          env: {
            ANTHROPIC_BASE_URL: "https://relay.example.com",
            ANTHROPIC_AUTH_TOKEN: "sk-relay-abcdefgh1234",
            ANTHROPIC_MODEL: "claude-opus-5-5",
          },
        },
      },
    });
    const onAdded = fill("claude");
    next();
    const main = await screen.findByLabelText("shoal.addKey.main");
    fireEvent.change(main, { target: { value: "claude-sonnet-5-5" } });
    add();
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith("new", "claude"));
    expect(importLink.mock.calls[0][0].model).toBe("claude-sonnet-5-5");
  });

  it("without a list, keeps Claude Code's own models", async () => {
    fetchModels.mockRejectedValue("401 Unauthorized");
    const onAdded = fill("claude");
    next();
    expect(await screen.findByRole("alert")).toHaveTextContent(
      "401 Unauthorized",
    );
    expect(screen.queryByText(/abcdefgh/)).toBeNull();
    add();
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith("new", "claude"));
    expect(importLink.mock.calls[0][0].model).toBeUndefined();
  });

  it("without a list, asks Codex's model by name", async () => {
    fetchModels.mockResolvedValue([]);
    const onAdded = fill("codex");
    next();
    const model = await screen.findByLabelText("shoal.addKey.model");
    expect(
      screen.getByRole("button", { name: "shoal.addKey.add" }),
    ).toBeDisabled();
    fireEvent.change(model, { target: { value: "gpt-5-codex" } });
    add();
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith("new", "codex"));
    expect(importLink.mock.calls[0][0]).toMatchObject({
      app: "codex",
      model: "gpt-5-codex",
    });
  });

  it("offers only the clients on this computer", () => {
    render(
      <KeySource
        app="gemini"
        clients={["claude", "gemini"]}
        onAdded={vi.fn()}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: /addKey\.row/ }));
    expect(screen.getAllByRole("radio").map((r) => r.textContent)).toEqual([
      "Claude Code",
      "Gemini CLI",
    ]);
    expect(screen.getByRole("radio", { name: "Gemini CLI" })).toHaveAttribute(
      "aria-checked",
      "true",
    );
  });

  it("for Gemini CLI, offers Gemini models only", async () => {
    fetchModels.mockResolvedValue(RELAY);
    const onAdded = fill("gemini");
    next();
    const model = await screen.findByLabelText("shoal.addKey.model");
    expect(
      [...(model as HTMLSelectElement).options].map((o) => o.value),
    ).toEqual(["gemini-3-pro"]);
    add();
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith("new", "gemini"));
    expect(importLink.mock.calls[0][0]).toMatchObject({
      app: "gemini",
      model: "gemini-3-pro",
    });
  });

  it("for OpenCode, offers any chat model, and without a list asks one by name", async () => {
    fetchModels.mockResolvedValue(RELAY);
    const onAdded = fill("opencode");
    next();
    const model = await screen.findByLabelText("shoal.addKey.model");
    expect(model).toHaveValue("claude-opus-5-5");
    expect(
      [...(model as HTMLSelectElement).options].map((o) => o.value),
    ).toContain("glm-4.6");
    add();
    await waitFor(() =>
      expect(onAdded).toHaveBeenCalledWith("new", "opencode"),
    );
  });

  it("without a list, Gemini CLI may go without a model", async () => {
    fetchModels.mockResolvedValue([]);
    const onAdded = fill("gemini");
    next();
    await screen.findByLabelText("shoal.addKey.model");
    expect(
      screen.getByRole("button", { name: "shoal.addKey.add" }),
    ).toBeEnabled();
    add();
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith("new", "gemini"));
    expect(importLink.mock.calls[0][0].model).toBeUndefined();
  });

  it("gives Codex the address with /v1, and says so under the address", async () => {
    fetchModels.mockResolvedValue(RELAY);
    const onAdded = fill("codex", vi.fn(), "https://relay.example.com");
    expect(
      screen.getByText("shoal.addKey.usedAs", { exact: false }),
    ).toBeInTheDocument();
    next();
    await screen.findByLabelText("shoal.addKey.model");
    add();
    await waitFor(() => expect(onAdded).toHaveBeenCalledWith("new", "codex"));
    expect(importLink.mock.calls[0][0].endpoint).toBe(
      "https://relay.example.com/v1",
    );
  });

  it("drops a list that comes back after the form was closed", async () => {
    let answer: (models: unknown) => void = () => {};
    fetchModels.mockReturnValue(new Promise((resolve) => (answer = resolve)));
    const onAdded = fill("claude");
    next();
    fireEvent.click(screen.getByRole("button", { name: "common.cancel" }));
    answer(RELAY);
    await new Promise((r) => setTimeout(r, 0));
    // still closed: nothing to add, and no card taken for a source never given
    expect(
      screen.getByRole("button", { name: /addKey\.row/ }),
    ).toBeInTheDocument();
    expect(screen.queryByLabelText("shoal.addKey.main")).toBeNull();
    expect(onAdded).not.toHaveBeenCalled();
  });

  it("for Gemini CLI, asks Google's way first and the OpenAI way after", async () => {
    fetchModels.mockRejectedValueOnce("404").mockResolvedValueOnce(RELAY);
    fill("gemini");
    next();
    await screen.findByLabelText("shoal.addKey.model");
    expect(fetchModels.mock.calls[0][5]).toEqual({
      apiFormat: "google-generative-ai",
    });
    expect(fetchModels.mock.calls[1]).toEqual([
      "https://relay.example.com/v1",
      "sk-relay-abcdefgh1234",
    ]);
  });

  it("does not carry a model typed for one client to the next", async () => {
    fetchModels.mockRejectedValue("401 Unauthorized");
    fill("gemini");
    next();
    const model = await screen.findByLabelText("shoal.addKey.model");
    fireEvent.change(model, { target: { value: "foo" } });
    fireEvent.click(screen.getByRole("button", { name: "shoal.addKey.back" }));
    fireEvent.click(screen.getByRole("radio", { name: "Codex" }));
    next();
    expect(await screen.findByLabelText("shoal.addKey.model")).toHaveValue("");
  });
});
