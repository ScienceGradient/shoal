import { describe, expect, it } from "vitest";
import { fireEvent, render } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { QuotaMeter } from "@/shoal/SparePage";
import type { QuotaWindow } from "@/shoal/agents";

const HOUR = 3_600_000;
const NOW = Date.UTC(2026, 11, 11, 12);

// A five-hour window three hours in, 60 left: at this pace about 33 stay unused at the reset
const WINDOW = {
  app: "codex",
  label: "5h",
  line: {
    key: "five_hour",
    left: 60,
    tone: "normal",
    resetsAt: new Date(NOW + 2 * HOUR).toISOString(),
  },
  readAt: null,
} as unknown as QuotaWindow;

function draw(quotaDisplay?: "left" | "used", onKeep = (_: number) => {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, staleTime: Infinity } },
  });
  if (quotaDisplay) client.setQueryData(["settings"], { quotaDisplay });
  const view = render(
    <QueryClientProvider client={client}>
      <ul>
        <QuotaMeter
          window={WINDOW}
          keep={20}
          onKeep={onKeep}
          now={NOW}
          locale="en"
        />
      </ul>
    </QueryClientProvider>,
  );
  const part = (name: string) =>
    view.container.querySelector<HTMLElement>(`[data-meter="${name}"]`);
  return { ...view, part };
}

describe("a window on Spare time", () => {
  it("written as what is left (the default), the teal is what is left and the keep is its bottom", () => {
    const { part, container, getByRole } = draw();
    expect(container.textContent).toContain("60%");
    expect(container.textContent).toContain("shoal.spare.left");
    expect(part("fill")?.style.width).toBe("60%");
    // the level alone: what this pace leaves unused is said in words, not drawn over it
    expect(part("unused")).toBeNull();
    expect(container.textContent).toContain("shoal.agents.unused");
    expect((getByRole("slider") as HTMLInputElement).value).toBe("20");
  });

  it("written as used, the teal is what is used and the keep is the end of the bar", () => {
    const { part, container, getByRole } = draw("used");
    expect(container.textContent).toContain("40%");
    expect(container.textContent).toContain("shoal.spare.used");
    expect(part("fill")?.style.width).toBe("40%");
    expect((getByRole("slider") as HTMLInputElement).value).toBe("80");
  });

  it("keeps the same share whichever way the line is dragged", () => {
    const kept: number[] = [];
    const left = draw("left", (k) => kept.push(k));
    fireEvent.change(left.getByRole("slider"), { target: { value: "30" } });
    left.unmount();
    const used = draw("used", (k) => kept.push(k));
    fireEvent.change(used.getByRole("slider"), { target: { value: "70" } });
    expect(kept).toEqual([30, 30]);
  });
});
