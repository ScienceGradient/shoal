import { act, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OutsideSession } from "@/lib/api/shoal";
import { OutsideReader, RELOAD_MS } from "@/shoal/OutsideReader";

const mocks = vi.hoisted(() => ({
  refetch: vi.fn(),
  reader: vi.fn(),
  continueOutside: vi.fn(),
}));

vi.mock("@/lib/query/sessions", () => ({
  useSessionTranscript: () => ({
    header: null,
    messages: [],
    isStreaming: false,
    progress: { loaded: 0, total: null },
    isLoading: false,
    isError: false,
    error: null,
    refetch: mocks.refetch,
  }),
}));
// the reader itself is the Sessions page's: here only what it is given
vi.mock("@/components/sessions/reader/SessionReader", () => ({
  SessionReader: (props: { live?: React.ReactNode; session: unknown }) => {
    mocks.reader(props);
    return <div>{props.live}</div>;
  },
}));
vi.mock("@/lib/api/shoal", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/lib/api/shoal")>()),
  shoalApi: { continueOutside: mocks.continueOutside },
}));

const session = (over: Partial<OutsideSession> = {}): OutsideSession => ({
  app: "claude",
  sessionId: "s-1",
  title: "Fix the build",
  cwd: "/w",
  lastActiveAt: 0,
  startedAt: 0,
  origin: "claude-desktop",
  inTurn: false,
  sourcePath: "/p/s-1.jsonl",
  ...over,
});

describe("a session outside Shoal, read as it goes", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mocks.refetch.mockReset();
    mocks.reader.mockReset();
    mocks.continueOutside.mockReset();
  });
  afterEach(() => vi.useRealTimers());

  it("reads its own file, says what it is doing in place of resuming, and offers to continue only once stopped", () => {
    const { rerender } = render(
      <OutsideReader session={session()} now={10 * 60_000} onBack={vi.fn()} />,
    );
    expect(mocks.reader.mock.calls[0][0].session).toMatchObject({
      providerId: "claude",
      sessionId: "s-1",
      sourcePath: "/p/s-1.jsonl",
    });
    expect(screen.getByText("shoal.now.stoppedAgo")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "shoal.now.continueHere" }),
    ).toBeInTheDocument();
    // mid-turn (a subagent out): nothing to continue
    rerender(
      <OutsideReader
        session={session({ inTurn: true })}
        now={10 * 60_000}
        onBack={vi.fn()}
      />,
    );
    expect(screen.getByText("shoal.now.busyQuiet")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "shoal.now.continueHere" }),
    ).toBeNull();
  });

  it("reads the record again when the session writes, no more often than every few seconds", () => {
    const { rerender } = render(
      <OutsideReader session={session()} now={0} onBack={vi.fn()} />,
    );
    expect(mocks.refetch).not.toHaveBeenCalled();
    rerender(
      <OutsideReader
        session={session({ lastActiveAt: 1_000 })}
        now={1_000}
        onBack={vi.fn()}
      />,
    );
    // opened a moment ago: it waits out the rest of RELOAD_MS
    expect(mocks.refetch).not.toHaveBeenCalled();
    act(() => vi.advanceTimersByTime(RELOAD_MS));
    expect(mocks.refetch).toHaveBeenCalledTimes(1);
    // written again later: read again
    rerender(
      <OutsideReader
        session={session({ lastActiveAt: 2_000 })}
        now={2_000}
        onBack={vi.fn()}
      />,
    );
    act(() => vi.advanceTimersByTime(RELOAD_MS));
    expect(mocks.refetch).toHaveBeenCalledTimes(2);
  });
});
