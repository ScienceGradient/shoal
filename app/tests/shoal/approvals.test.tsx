import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import type { ReactNode } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { shoalApi, type TerminalInfo } from "@/lib/api/shoal";
import { NowRail } from "@/shoal/NowRail";
import { Ask } from "@/shoal/SessionTile";
import { createTestQueryClient } from "../utils/testQueryClient";

const session = (over: Partial<TerminalInfo> = {}): TerminalInfo =>
  ({
    id: "t1",
    app: "claude",
    title: "Claude Code",
    name: "Fix the tests",
    cwd: "/Users/me/work/site",
    startedAt: Date.now() - 5 * 60_000,
    endedAt: null,
    activity: "waiting",
    asking: { id: "q1", tool: "Bash", what: "npm test -- --run" },
    ...over,
  }) as TerminalInfo;

const wrapped = (ui: ReactNode) => {
  const client = createTestQueryClient();
  return render(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
};

afterEach(() => vi.restoreAllMocks());

describe("what a waiting session asks, with Allow and Deny", () => {
  it("is one line of what is asked and two answers, each for that one question", async () => {
    const answer = vi
      .spyOn(shoalApi, "terminalAnswer")
      .mockResolvedValue(undefined);
    const opened = vi.fn();
    wrapped(
      // the rows it stands in open the session on a click: an answer is not that
      <div onClick={opened}>
        <Ask session={session()} />
      </div>,
    );
    expect(screen.getByText(/npm test -- --run/)).toHaveTextContent(
      "Bash npm test -- --run",
    );
    fireEvent.click(
      screen.getByRole("button", { name: "shoal.approvals.deny" }),
    );
    expect(answer).toHaveBeenCalledWith("t1", "q1", false);
    expect(opened).not.toHaveBeenCalled();
    // one answer at a time, and no third choice that would answer the next one too
    expect(
      screen.getByRole("button", { name: "shoal.approvals.allow" }),
    ).toBeDisabled();
    expect(screen.getAllByRole("button")).toHaveLength(2);
    await waitFor(() =>
      expect(
        screen.getByRole("button", { name: "shoal.approvals.allow" }),
      ).toBeEnabled(),
    );
  });

  it("is not there when the session's terminal asks the question", () => {
    const { container } = wrapped(<Ask session={session({ asking: null })} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("the side bar's row of a waiting session", () => {
  const rail = (onOpen = vi.fn()) =>
    wrapped(
      <NowRail
        collapsed={false}
        looking={false}
        onNew={() => {}}
        onOpen={onOpen}
        onOpenAll={() => {}}
        onOpenAgents={() => {}}
        head={() => null}
      />,
    );

  it("says what is asked in place of the word, answers it there, and still opens the session", async () => {
    vi.spyOn(shoalApi, "terminals").mockResolvedValue([session()]);
    const answer = vi
      .spyOn(shoalApi, "terminalAnswer")
      .mockResolvedValue(undefined);
    const onOpen = vi.fn();
    rail(onOpen);

    const row = await screen.findByRole("button", { name: /Fix the tests/ });
    expect(row).toHaveTextContent("Bash npm test -- --run");
    expect(row).not.toHaveTextContent("shoal.session.state.waiting");
    fireEvent.click(
      screen.getByRole("button", { name: "shoal.approvals.allow" }),
    );
    expect(answer).toHaveBeenCalledWith("t1", "q1", true);
    expect(onOpen).not.toHaveBeenCalled();
    fireEvent.click(row);
    expect(onOpen).toHaveBeenCalledWith("t1");
  });

  it("only says it waits when no question is held: the terminal asks, and Codex has no such hook", async () => {
    vi.spyOn(shoalApi, "terminals").mockResolvedValue([
      session({ asking: null }),
      session({ id: "t2", app: "codex", name: "A Codex one", asking: null }),
    ]);
    rail();
    const row = await screen.findByRole("button", { name: /Fix the tests/ });
    expect(row).toHaveTextContent("shoal.session.state.waiting");
    await screen.findByRole("button", { name: /A Codex one/ });
    expect(
      screen.queryByRole("button", { name: "shoal.approvals.allow" }),
    ).toBeNull();
  });
});
