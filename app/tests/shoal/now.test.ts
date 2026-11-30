import { describe, expect, it } from "vitest";
import { columnsFor, screensFit } from "@/shoal/NowPage";

describe("the control panel's columns", () => {
  it("lets one screen fill the panel and splits it for more", () => {
    // the default window's panel: about 716 by 470
    expect(columnsFor(1, 716, 470)).toBe(1);
    expect(columnsFor(4, 716, 470)).toBe(2);
    // a full screen's panel: about 1490 by 880
    expect(columnsFor(4, 1490, 880)).toBe(2);
    expect(columnsFor(6, 1490, 880)).toBe(3);
    expect(columnsFor(9, 1490, 880)).toBe(3);
  });

  it("never has more columns than screens, or than the width holds", () => {
    expect(columnsFor(2, 1490, 300)).toBe(2);
    expect(columnsFor(6, 600, 470)).toBeLessThanOrEqual(2);
    expect(columnsFor(3, 0, 0)).toBe(1);
  });
});

describe("how many screens the room holds", () => {
  it("is as many as fit at their smallest, never more than six live ones", () => {
    // the default window's panel
    expect(screensFit(716, 520)).toBe(4);
    // a full screen's
    expect(screensFit(1490, 880)).toBe(6);
    // before it is measured, all of them
    expect(screensFit(0, 0)).toBe(6);
  });
});
