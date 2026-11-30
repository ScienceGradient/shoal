import { describe, expect, it } from "vitest";
import { nextWaiting, sessionKey } from "@/shoal/keys";
import type { Session } from "@/shoal/sessions";

const press = (over: Partial<KeyboardEvent>) =>
  ({
    key: "",
    code: "",
    metaKey: false,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    ...over,
  }) as KeyboardEvent;

const session = (id: string, activity?: Session["activity"]): Session =>
  ({ id, app: "claude", title: id, startedAt: 0, activity }) as Session;

describe("the keys between the panel and its sessions", () => {
  it("go with ⌘ on a Mac and Ctrl+Shift elsewhere, never with Ctrl alone", () => {
    expect(sessionKey(press({ metaKey: true, key: "ArrowUp" }), true)).toEqual({
      go: "now",
    });
    expect(sessionKey(press({ metaKey: true, key: "[" }), true)).toEqual({
      go: "now",
    });
    expect(
      sessionKey(press({ metaKey: true, code: "Digit3", key: "3" }), true),
    ).toEqual({ go: "nth", n: 3 });
    expect(
      sessionKey(
        press({ ctrlKey: true, shiftKey: true, code: "KeyJ", key: "J" }),
        false,
      ),
    ).toEqual({ go: "next" });
    // a new session: ⌘N, or Ctrl+N, on either
    expect(sessionKey(press({ metaKey: true, key: "n" }), true)).toEqual({
      go: "new",
    });
    expect(sessionKey(press({ ctrlKey: true, key: "N" }), false)).toEqual({
      go: "new",
    });
    expect(
      sessionKey(press({ ctrlKey: true, shiftKey: true, key: "N" }), false),
    ).toBe(null);
    // Ctrl+J is a newline in the terminal, Ctrl+[ is Esc
    expect(sessionKey(press({ ctrlKey: true, code: "KeyJ" }), false)).toBe(
      null,
    );
    expect(sessionKey(press({ ctrlKey: true, key: "[" }), false)).toBe(null);
    expect(sessionKey(press({ metaKey: true, code: "Digit0" }), true)).toBe(
      null,
    );
  });

  it("go round the sessions waiting for you, from the one open", () => {
    const order = [
      session("a", "waiting"),
      session("b", "working"),
      session("c", "waiting"),
    ];
    expect(nextWaiting(order, null)?.id).toBe("a");
    expect(nextWaiting(order, "a")?.id).toBe("c");
    expect(nextWaiting(order, "c")?.id).toBe("a");
    expect(nextWaiting(order, "b")?.id).toBe("a");
    expect(nextWaiting([session("b", "working")], null)).toBeUndefined();
  });
});
