import { act, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StartMarks } from "@/shoal/StartMarks";

const invoke = vi.hoisted(() =>
  vi.fn(async (_command: string, _args?: unknown) => undefined),
);
vi.mock("@tauri-apps/api/core", () => ({ invoke }));

const marks = () =>
  invoke.mock.calls
    .filter(([command]) => command === "perf_mark")
    .map(([, args]) => (args as { name: string }).name);

describe("the start's timing marks", () => {
  beforeEach(() => {
    vi.useFakeTimers({
      toFake: [
        "setInterval",
        "clearInterval",
        "setTimeout",
        "clearTimeout",
        "requestAnimationFrame",
        "cancelAnimationFrame",
        "performance",
      ],
    });
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("marks the first frame, then ready once the first data has loaded, once a start", async () => {
    const client = new QueryClient();
    let loaded!: (value: null) => void;
    void client.fetchQuery({
      queryKey: ["first data"],
      queryFn: () => new Promise<null>((resolve) => (loaded = resolve)),
    });
    const view = render(
      <QueryClientProvider client={client}>
        <StartMarks />
      </QueryClientProvider>,
    );
    expect(marks()).toEqual([]);
    act(() => {
      vi.advanceTimersToNextFrame();
    });
    expect(marks()).toEqual(["first-paint"]);

    // still loading, and before the cap: not yet
    act(() => {
      vi.advanceTimersByTime(3_500);
    });
    expect(marks()).toEqual(["first-paint"]);
    await act(async () => {
      loaded(null);
      await Promise.resolve();
    });
    // the query cache tells its listeners on a timer of its own: let the page see it, then the next tick
    act(() => {
      vi.advanceTimersByTime(0);
    });
    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(marks()).toEqual(["first-paint", "ready"]);

    // mounted again, it does not mark again
    view.unmount();
    render(
      <QueryClientProvider client={client}>
        <StartMarks />
      </QueryClientProvider>,
    );
    act(() => {
      vi.advanceTimersByTime(6_000);
    });
    expect(marks()).toEqual(["first-paint", "ready"]);
  });
});
