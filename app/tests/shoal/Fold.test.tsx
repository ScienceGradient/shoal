import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { Fold } from "@/shoal/Fold";

describe("a fold", () => {
  it("is unfolded by its reason and stays so when the reason goes, as while a folder is typed and cleared", () => {
    const { container, rerender } = render(
      <Fold summary="Advanced" open>
        <input aria-label="folder" />
      </Fold>,
    );
    const details = container.querySelector("details")!;
    expect(details.open).toBe(true);
    rerender(
      <Fold summary="Advanced" open={false}>
        <input aria-label="folder" />
      </Fold>,
    );
    expect(details.open).toBe(true);
  });

  it("starts folded, and unfolds when a reason comes", () => {
    const { container, rerender } = render(
      <Fold summary="Tuning">
        <p>tuning</p>
      </Fold>,
    );
    const details = container.querySelector("details")!;
    expect(details.open).toBe(false);
    rerender(
      <Fold summary="Tuning" open>
        <p>tuning</p>
      </Fold>,
    );
    expect(details.open).toBe(true);
  });
});
