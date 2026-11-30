import { Suspense, type ComponentType } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  render,
  screen,
  waitFor,
  fireEvent,
  within,
} from "@testing-library/react";
import { describe, it, expect, beforeEach, vi } from "vitest";
import { http, HttpResponse } from "msw";
import { resetProviderState, setSettings } from "../msw/state";
import { emitTauriEvent } from "../msw/tauriMocks";
import { server } from "../msw/server";

const windowMocks = vi.hoisted(() => ({
  isLinux: vi.fn(() => false),
  isMaximized: vi.fn(),
  isFullscreen: vi.fn(),
  isResizable: vi.fn(),
  scaleFactor: vi.fn(),
  setDecorations: vi.fn(async () => {}),
  resizeListeners: new Set<() => void>(),
  onResized: vi.fn(),
  onScaleChanged: vi.fn(),
}));

vi.mock("@/lib/platform", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/platform")>()),
  isLinux: windowMocks.isLinux,
}));

vi.mock("@tauri-apps/api/window", () => ({
  getCurrentWindow: () => windowMocks,
}));

vi.mock("sonner", () => ({
  toast: { success: vi.fn(), error: vi.fn() },
}));

vi.mock("@/components/ConfirmDialog", () => ({
  ConfirmDialog: ({ isOpen, message, onConfirm, onCancel }: any) =>
    isOpen ? (
      <div data-testid="confirm-dialog">
        <div data-testid="confirm-message">{message}</div>
        <button onClick={() => onConfirm()}>confirm-delete</button>
        <button onClick={() => onCancel()}>cancel-delete</button>
      </div>
    ) : null,
}));

// Here only where the window goes: each page is its name, and Usage stands for a page with an editor open
const page = (name: string) => () => <div data-testid={`page-${name}`} />;
vi.mock("@/components/settings/SettingsPage", () => ({
  SettingsPage: ({ section }: { section: string }) => (
    <div data-testid="page-settings">{section}</div>
  ),
}));
vi.mock("@/components/sessions/SessionManagerPage", () => ({
  SessionManagerPage: ({ appId }: { appId: string }) => (
    <div data-testid="page-sessions">{appId}</div>
  ),
}));
vi.mock("@/components/apps/AppsPage", () => ({ AppsPage: page("apps") }));
vi.mock("@/components/usage/UsagePage", async () => {
  const { useUnsavedChangesTracker } = await vi.importActual<
    typeof import("@/lib/unsavedChanges")
  >("@/lib/unsavedChanges");
  const UsagePage = () => (
    <div data-testid="page-usage" {...useUnsavedChangesTracker()}>
      <input aria-label="edit-field" />
    </div>
  );
  return { UsagePage };
});
vi.mock("@/shoal/AgentsPage", () => ({ AgentsPage: page("agents") }));
vi.mock("@/shoal/AgentPage", () => ({ AgentPage: page("agent") }));
vi.mock("@/shoal/SparePage", () => ({ SparePage: page("idle") }));
vi.mock("@/shoal/NowPage", () => ({ NowPage: page("now") }));
vi.mock("@/shoal/NewSessionPage", () => ({ NewSessionPage: page("new") }));
vi.mock("@/shoal/SessionPage", () => ({ SessionPage: page("session") }));
vi.mock("@/shoal/PlansPage", () => ({ PlansPage: page("plans") }));
vi.mock("@/shoal/ShoalAccount", () => ({ ShoalAccount: page("account") }));
vi.mock("@/shoal/StartMarks", () => ({ StartMarks: () => null }));
vi.mock("@/shoal/Welcome", () => ({ Welcome: () => null }));
vi.mock("@/shoal/PairDialog", () => ({ PairDialog: () => null }));

/** A row of the sidebar */
const sidebarRow = (name: string | RegExp) =>
  within(document.querySelector("nav") as HTMLElement).findByRole("button", {
    name,
  });

const renderApp = (AppComponent: ComponentType) => {
  const client = new QueryClient();
  return render(
    <QueryClientProvider client={client}>
      <Suspense fallback={<div data-testid="loading">loading</div>}>
        <AppComponent />
      </Suspense>
    </QueryClientProvider>,
  );
};

describe("App integration with MSW", () => {
  beforeEach(() => {
    resetProviderState();
    windowMocks.isLinux.mockReturnValue(false);
    windowMocks.isMaximized.mockResolvedValue(false);
    windowMocks.isFullscreen.mockResolvedValue(false);
    windowMocks.isResizable.mockResolvedValue(true);
    windowMocks.scaleFactor.mockResolvedValue(1);
    windowMocks.resizeListeners.clear();
    const listen = async (handler: () => void) => {
      windowMocks.resizeListeners.add(handler);
      return () => windowMocks.resizeListeners.delete(handler);
    };
    windowMocks.onResized.mockImplementation(listen);
    windowMocks.onScaleChanged.mockImplementation(listen);
    // these cases start on Model sources; a fresh install starts on Your agents
    localStorage.setItem("shoal-workbench-last-view", "providers");
    localStorage.removeItem("shoal-workbench-last-app");
    // folded to icons, the sidebar has a row for Usage (open, Usage is the meters at its foot)
    localStorage.setItem("shoal-workbench-sidebar-collapsed", "true");
  });

  it("opens on the page left last, lists each client's sources there, and remembers where it goes", async () => {
    const { default: App } = await import("@/App");
    renderApp(App);
    const claude = await screen.findByTestId("sources-claude");
    expect(
      await within(claude).findByText("Claude Custom"),
    ).toBeInTheDocument();
    expect(screen.getByTestId("sources-codex")).toBeInTheDocument();

    fireEvent.click(
      screen.getByRole("button", { name: "shoal.plans.tabs.plans" }),
    );
    expect(await screen.findByTestId("page-plans")).toBeInTheDocument();
    expect(localStorage.getItem("shoal-workbench-last-view")).toBe("plans");

    fireEvent.click(await sidebarRow("nav.sessions"));
    expect(await screen.findByTestId("page-sessions")).toHaveTextContent(
      "claude",
    );
    expect(localStorage.getItem("shoal-workbench-last-view")).toBe("sessions");
  });

  it("opens a fresh install on Your agents, and a view that is gone on Model sources", async () => {
    localStorage.removeItem("shoal-workbench-last-view");
    const { default: App } = await import("@/App");
    const first = renderApp(App);
    expect(await screen.findByTestId("page-agents")).toBeInTheDocument();
    first.unmount();

    localStorage.setItem("shoal-workbench-last-view", "openclawConfig");
    renderApp(App);
    expect(await screen.findByTestId("sources-claude")).toBeInTheDocument();
  });

  it("opens Settings with its key and leaves it with Escape, back where it was", async () => {
    const { default: App } = await import("@/App");
    renderApp(App);
    await screen.findByTestId("sources-claude");

    fireEvent.keyDown(window, { key: ",", metaKey: true });
    expect(await screen.findByTestId("page-settings")).toHaveTextContent(
      "general",
    );
    // the sidebar is Settings' directory now: Accounts hangs under it
    fireEvent.click(await sidebarRow("nav.auth"));
    expect(await screen.findByTestId("page-account")).toBeInTheDocument();
    fireEvent.click(await sidebarRow("settings.sections.about"));
    expect(await screen.findByTestId("page-settings")).toHaveTextContent(
      "about",
    );

    fireEvent.keyDown(window, { key: "Escape" });
    expect(await screen.findByTestId("sources-claude")).toBeInTheDocument();
  });

  it("opens a new session with its key and goes back to Now with its key", async () => {
    const { default: App } = await import("@/App");
    renderApp(App);
    await screen.findByTestId("sources-claude");

    fireEvent.keyDown(window, { key: "n", ctrlKey: true });
    expect(await screen.findByTestId("page-new")).toBeInTheDocument();
    fireEvent.keyDown(window, {
      key: "ArrowUp",
      code: "ArrowUp",
      ctrlKey: true,
      shiftKey: true,
    });
    expect(await screen.findByTestId("page-now")).toBeInTheDocument();
  });

  it("goes where the tray says: a page, an agent, a section of Settings", async () => {
    let pending: unknown = null;
    server.use(
      http.post("http://tauri.local/take_tray_navigation", () => {
        const value = pending;
        pending = null;
        return HttpResponse.json(value as any);
      }),
    );
    const { default: App } = await import("@/App");
    renderApp(App);
    await screen.findByTestId("sources-claude");
    await new Promise((resolve) => setTimeout(resolve, 0));

    for (const [navigation, testId] of [
      [{ page: "idle" }, "page-idle"],
      [{ agent: "bo-claude" }, "page-agent"],
      [{ section: "about" }, "page-settings"],
    ] as const) {
      pending = navigation;
      emitTauriEvent("tray-navigate", null);
      expect(await screen.findByTestId(testId)).toBeInTheDocument();
    }
  });

  it("asks before leaving an editor page with unsaved changes", async () => {
    localStorage.setItem("shoal-workbench-last-view", "usage");
    const { default: App } = await import("@/App");
    renderApp(App);
    await screen.findByTestId("page-usage");

    // nothing changed: it leaves without asking
    fireEvent.click(await sidebarRow("nav.sessions"));
    expect(await screen.findByTestId("page-sessions")).toBeInTheDocument();
    expect(screen.queryByTestId("confirm-dialog")).not.toBeInTheDocument();

    // changed: it asks first; "keep editing" stays on the page
    fireEvent.click(await sidebarRow("nav.usage"));
    fireEvent.input(await screen.findByLabelText("edit-field"), {
      target: { value: "draft" },
    });
    fireEvent.click(await sidebarRow("nav.sessions"));
    expect(await screen.findByTestId("confirm-message")).toHaveTextContent(
      "common.unsavedLeaveMessage",
    );
    fireEvent.click(screen.getByText("cancel-delete"));
    expect(screen.getByTestId("page-usage")).toBeInTheDocument();

    // given up: it leaves
    fireEvent.click(await sidebarRow("nav.sessions"));
    fireEvent.click(await screen.findByText("confirm-delete"));
    expect(await screen.findByTestId("page-sessions")).toBeInTheDocument();
  }, 10_000);

  it("keeps the unsaved guard when re-clicking the current page", async () => {
    localStorage.setItem("shoal-workbench-last-view", "usage");
    const { default: App } = await import("@/App");
    renderApp(App);
    fireEvent.input(await screen.findByLabelText("edit-field"), {
      target: { value: "draft" },
    });

    // the current page again is not leaving it: no question, and what is not saved stays registered
    fireEvent.click(await sidebarRow("nav.usage"));
    expect(screen.queryByTestId("confirm-dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("page-usage")).toBeInTheDocument();

    // leaving for real asks: another page, then Settings by its key
    fireEvent.click(await sidebarRow("nav.sessions"));
    expect(await screen.findByTestId("confirm-message")).toHaveTextContent(
      "common.unsavedLeaveMessage",
    );
    fireEvent.click(screen.getByText("cancel-delete"));
    expect(screen.getByTestId("page-usage")).toBeInTheDocument();

    fireEvent.keyDown(window, { key: ",", metaKey: true });
    expect(await screen.findByTestId("confirm-message")).toHaveTextContent(
      "common.unsavedLeaveMessage",
    );
    fireEvent.click(screen.getByText("confirm-delete"));
    expect(await screen.findByTestId("page-settings")).toBeInTheDocument();
    expect(screen.queryByTestId("page-usage")).not.toBeInTheDocument();
  }, 10_000);

  it("shows all eight native resize cursors and restores existing inline styles", async () => {
    windowMocks.isLinux.mockReturnValue(true);
    setSettings({ useAppWindowControls: true });
    const { default: App } = await import("@/App");
    const { unmount } = renderApp(App);
    await screen.findByTestId("sources-claude");
    const header = document.querySelector("header")!;
    header.style.setProperty("cursor", "help", "important");
    const x = window.innerWidth;
    const y = window.innerHeight;

    await waitFor(() => {
      fireEvent.mouseMove(header, { clientX: x / 2, clientY: 1 });
      expect(header.style.cursor).toBe("ns-resize");
    });
    for (const [clientX, clientY, cursor] of [
      [x / 2, y - 1, "ns-resize"],
      [1, y / 2, "ew-resize"],
      [x - 1, y / 2, "ew-resize"],
      [1, 1, "nwse-resize"],
      [x - 1, y - 1, "nwse-resize"],
      [x - 1, 1, "nesw-resize"],
      [1, y - 1, "nesw-resize"],
    ] as const) {
      fireEvent.mouseMove(header, { clientX, clientY });
      expect(header.style.cursor).toBe(cursor);
      expect(header.style.getPropertyPriority("cursor")).toBe("important");
    }
    fireEvent.mouseMove(header, { clientX: x / 2, clientY: 30 });
    expect(header.style.cursor).toBe("help");
    expect(header.style.getPropertyPriority("cursor")).toBe("important");

    const icon = header.querySelector("svg")!;
    fireEvent.mouseMove(header, { clientX: x / 2, clientY: 1 });
    fireEvent.mouseMove(icon, { clientX: x / 2, clientY: 1 });
    expect(header.style.cursor).toBe("help");
    expect(icon.style.cursor).toBe("ns-resize");
    fireEvent.blur(window);
    expect(icon.style.cursor).toBe("");
    vi.stubGlobal("devicePixelRatio", 2);
    windowMocks.scaleFactor.mockResolvedValue(2);
    try {
      await act(async () => {
        windowMocks.resizeListeners.forEach((handler) => handler());
      });
      fireEvent.mouseMove(header, { clientX: x / 2, clientY: 9 });
      expect(header.style.cursor).toBe("ns-resize");
      fireEvent.mouseMove(header, { clientX: x / 2, clientY: 10 });
      expect(header.style.cursor).toBe("help");
      fireEvent.mouseMove(header, { clientX: x / 2, clientY: 1 });
      unmount();
    } finally {
      vi.unstubAllGlobals();
    }
    expect(header.style.cursor).toBe("help");
  });

  it("lets the top edge resize before Tauri dragging without blocking inner-header or button events", async () => {
    windowMocks.isLinux.mockReturnValue(true);
    setSettings({ useAppWindowControls: true });
    const { default: App } = await import("@/App");
    renderApp(App);
    await screen.findByTestId("sources-claude");
    const header = document.querySelector("header")!;
    await waitFor(() => {
      fireEvent.mouseMove(header, { clientX: 500, clientY: 1 });
      expect(header.style.cursor).toBe("ns-resize");
    });

    // Tauri's drag-region script listens during document bubbling.
    const startDragging = vi.fn();
    const documentMouseDown = vi.fn((event: MouseEvent) => {
      const drag = (event.target as Element).getAttribute(
        "data-tauri-drag-region",
      );
      if (
        drag !== null &&
        drag !== "false" &&
        event.button === 0 &&
        (event.detail === 1 || event.detail === 2)
      ) {
        startDragging();
      }
    });
    document.addEventListener("mousedown", documentMouseDown);
    try {
      for (const detail of [1, 2]) {
        const edgePress = new MouseEvent("mousedown", {
          bubbles: true,
          cancelable: true,
          button: 0,
          detail,
          clientX: 500,
          clientY: 1,
        });
        header.dispatchEvent(edgePress);
        expect(edgePress.defaultPrevented).toBe(false);
      }
      expect(documentMouseDown).not.toHaveBeenCalled();
      expect(startDragging).not.toHaveBeenCalled();
      fireEvent.mouseDown(header, {
        button: 0,
        detail: 1,
        clientX: 500,
        clientY: 30,
      });
      fireEvent.mouseDown(header, { button: 2, clientX: 500, clientY: 1 });
      fireEvent.mouseDown(header.querySelector("button")!, {
        button: 0,
        clientX: 500,
        clientY: 1,
      });
      expect(documentMouseDown).toHaveBeenCalledTimes(3);
      expect(startDragging).toHaveBeenCalledTimes(1);
    } finally {
      document.removeEventListener("mousedown", documentMouseDown);
    }
  });

  it("clears resize hints and leaves events alone when native resizing is unavailable", async () => {
    windowMocks.isLinux.mockReturnValue(true);
    setSettings({ useAppWindowControls: true });
    const { default: App } = await import("@/App");
    renderApp(App);
    await screen.findByTestId("sources-claude");
    const header = document.querySelector("header")!;
    const moveToEdge = () =>
      fireEvent.mouseMove(header, { clientX: 500, clientY: 1 });
    await waitFor(() => {
      moveToEdge();
      expect(header.style.cursor).toBe("ns-resize");
    });
    const documentMouseDown = vi.fn();
    document.addEventListener("mousedown", documentMouseDown);
    try {
      for (const [method, disabledValue] of [
        [windowMocks.isMaximized, true],
        [windowMocks.isFullscreen, true],
        [windowMocks.isResizable, false],
      ] as const) {
        method.mockResolvedValue(disabledValue);
        await act(async () => {
          windowMocks.resizeListeners.forEach((handler) => handler());
        });
        moveToEdge();
        expect(header.style.cursor).toBe("");
        fireEvent.mouseDown(header, { button: 0, clientX: 500, clientY: 1 });
        method.mockResolvedValue(!disabledValue);
        await act(async () => {
          windowMocks.resizeListeners.forEach((handler) => handler());
        });
        moveToEdge();
        expect(header.style.cursor).toBe("ns-resize");
      }
      expect(documentMouseDown).toHaveBeenCalledTimes(3);
    } finally {
      document.removeEventListener("mousedown", documentMouseDown);
    }
  });
});
