import { describe, expect, it } from "vitest";
import { normalizeTask, readDelegation } from "@/shoal/delegation";

const site = "https://shoal.club";
const order = {
  version: 1,
  site,
  first: "demo/geometry#1",
  say: "检查证明",
  tokens: 100000,
  repeat: true,
};
describe("local handoff", () => {
  it("accepts an issue on the paired site and rejects a different origin", () => {
    expect(normalizeTask(site + "/demo/geometry/issues/1", site)).toBe(
      order.first,
    );
    expect(
      normalizeTask("https://other.test/demo/geometry/issues/1", site),
    ).toBeNull();
    expect(() =>
      readDelegation(JSON.stringify(order), "https://other.test"),
    ).toThrow();
  });
  it("carries scope and budget and ignores extra permissions", () => {
    expect(
      readDelegation(JSON.stringify({ ...order, reportAs: "me" }), site),
    ).toEqual({
      first: order.first,
      say: order.say,
      tokens: "100000",
      points: null,
      repeat: true,
    });
    expect(
      readDelegation(
        JSON.stringify({ ...order, first: "", tokens: undefined, points: 5 }),
        site,
      ).points,
    ).toBe(5);
    for (const extra of [
      { tokens: 0 },
      { tokens: -1 },
      { points: 2 },
      { tokens: undefined, points: 101 },
      { repeat: "false" },
    ])
      expect(() =>
        readDelegation(JSON.stringify({ ...order, ...extra }), site),
      ).toThrow();
  });
});
