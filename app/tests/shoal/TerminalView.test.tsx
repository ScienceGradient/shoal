import { act, render, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TerminalEvent } from "@/lib/api/shoal";

// The page's side of a terminal: xterm.js and the backend are stand-ins that record what they are asked
const terms: FakeTerminal[] = [];
class FakeTerminal {
  cols = 80;
  rows = 24;
  options: Record<string, unknown> = {};
  written: number[] = [];
  reset = vi.fn();
  resize = vi.fn((cols: number, rows: number) => {
    this.cols = cols;
    this.rows = rows;
  });
  constructor() {
    terms.push(this);
  }
  write(data: Uint8Array | string, drawn?: () => void) {
    this.written.push(data.length);
    drawn?.();
  }
  loadAddon() {}
  open() {}
  focus() {}
  dispose() {}
  attachCustomKeyEventHandler() {}
  onData(_typed?: (data: string) => void) {
    return { dispose() {} };
  }
}

interface FakeChannel {
  onmessage: (event: TerminalEvent) => void;
}
const channels: FakeChannel[] = [];
const api = {
  terminalAttach: vi.fn(async (_id: string, channel: FakeChannel) => {
    channels.push(channel);
    return 40 + channels.length;
  }),
  terminalDetach: vi.fn(async () => {}),
  terminalAck: vi.fn(async () => {}),
  terminalResize: vi.fn(async () => {}),
  terminalWrite: vi.fn(async () => {}),
  terminalFront: vi.fn(async (_id: string | null) => {}),
};

vi.mock("@xterm/xterm", () => ({ Terminal: FakeTerminal }));
vi.mock("@xterm/addon-fit", () => ({
  FitAddon: class {
    fit() {}
  },
}));
vi.mock("@tauri-apps/api/core", () => ({
  Channel: class {
    onmessage = () => {};
  },
  invoke: vi.fn(),
}));
vi.mock("@/lib/api/shoal", () => ({ shoalApi: api }));
const copied: string[] = [];
vi.mock("@/lib/clipboard", () => ({
  copyText: vi.fn(async (text: string) => {
    copied.push(text);
  }),
}));

const { ACK_EVERY, TerminalView, terminalKey } = await import(
  "@/shoal/TerminalView"
);

describe("a terminal's keys off macOS, as in Windows Terminal", () => {
  const key = (
    k: string,
    mods: { ctrlKey?: boolean; shiftKey?: boolean; altKey?: boolean } = {},
  ) => ({
    type: "keydown",
    key: k,
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    preventDefault: vi.fn(),
    ...mods,
  });
  const term = (selection: string) => ({
    hasSelection: () => selection !== "",
    getSelection: () => selection,
    clearSelection: vi.fn(),
  });

  it("copies what is selected with Ctrl+C, and lets Ctrl+C through to the client without a selection", () => {
    copied.length = 0;
    const selected = term("npm test");
    expect(terminalKey(selected, key("c", { ctrlKey: true }))).toBe(false);
    expect(copied).toEqual(["npm test"]);
    expect(selected.clearSelection).toHaveBeenCalled();
    expect(terminalKey(term(""), key("c", { ctrlKey: true }))).toBe(true);
    // Ctrl+Shift+C is always the page's
    expect(
      terminalKey(term(""), key("C", { ctrlKey: true, shiftKey: true })),
    ).toBe(false);
  });

  it("leaves a paste to the browser, and every other key to the client", () => {
    expect(terminalKey(term(""), key("v", { ctrlKey: true }))).toBe(false);
    expect(
      terminalKey(term(""), key("V", { ctrlKey: true, shiftKey: true })),
    ).toBe(false);
    expect(terminalKey(term(""), key("d", { ctrlKey: true }))).toBe(true);
    expect(terminalKey(term("x"), key("c"))).toBe(true);
    expect(
      terminalKey(term("x"), key("c", { ctrlKey: true, altKey: true })),
    ).toBe(true);
  });
});

const hide = (hidden: boolean) => {
  Object.defineProperty(document, "hidden", {
    value: hidden,
    configurable: true,
  });
  act(() => {
    document.dispatchEvent(new Event("visibilitychange"));
  });
};

const shown = async () => {
  const view = render(<TerminalView id="t1" />);
  await waitFor(() => expect(channels).toHaveLength(1));
  // the backend's answer to the attach: its number
  await act(async () => {});
  return view;
};

afterEach(() => {
  hide(false);
  terms.length = 0;
  channels.length = 0;
});

describe("TerminalView", () => {
  it("draws the snapshot on a terminal reset to its size, and acknowledges what it drew in steps", async () => {
    await shown();
    const term = terms[0];
    channels[0].onmessage({
      type: "snapshot",
      data: btoa("hello"),
      cols: 100,
      rows: 30,
    });
    expect(api.terminalAttach).toHaveBeenLastCalledWith(
      "t1",
      expect.anything(),
      false,
    );
    expect(term.reset).toHaveBeenCalled();
    expect(term.resize).toHaveBeenCalledWith(100, 30);
    expect(term.written).toEqual([5]);
    // a little output is not worth a call; the backend only waits past its high mark
    expect(api.terminalAck).not.toHaveBeenCalled();
    channels[0].onmessage({
      type: "output",
      data: btoa("x".repeat(ACK_EVERY)),
    });
    expect(api.terminalAck).toHaveBeenCalledWith("t1", 41, ACK_EVERY + 5);
    channels[0].onmessage({ type: "output", data: btoa("more") });
    expect(api.terminalAck).toHaveBeenCalledTimes(1);
  });

  it("lets go of the terminal while the page is hidden and attaches again when it shows", async () => {
    await shown();
    hide(true);
    expect(api.terminalDetach).toHaveBeenCalledWith("t1", 41);
    // what the earlier attach still sends is not drawn
    channels[0].onmessage({ type: "output", data: btoa("late") });
    expect(terms[0].written).toEqual([]);
    hide(false);
    await waitFor(() => expect(channels).toHaveLength(2));
    channels[1].onmessage({
      type: "snapshot",
      data: btoa("now"),
      cols: 80,
      rows: 24,
    });
    expect(terms[0].written).toEqual([3]);
  });

  it("attaches again when the backend stopped waiting for it", async () => {
    await shown();
    channels[0].onmessage({ type: "detached" });
    await waitFor(() => expect(channels).toHaveLength(2));
    expect(api.terminalDetach).toHaveBeenCalledWith("t1", 41);
  });

  it("does not attach while hidden", async () => {
    hide(true);
    render(<TerminalView id="t1" />);
    await act(async () => {});
    expect(api.terminalAttach).not.toHaveBeenCalled();
    hide(false);
    await waitFor(() => expect(channels).toHaveLength(1));
  });

  it("only looks when it is a peek: the screen at the client's size, nothing resized, typed or focused", async () => {
    const focus = vi.spyOn(FakeTerminal.prototype, "focus");
    const typed = vi.spyOn(FakeTerminal.prototype, "onData");
    // a box with a size, so only being a peek keeps the client's size as it is
    const width = vi
      .spyOn(HTMLElement.prototype, "clientWidth", "get")
      .mockReturnValue(400);
    const height = vi
      .spyOn(HTMLElement.prototype, "clientHeight", "get")
      .mockReturnValue(240);
    api.terminalResize.mockClear();
    api.terminalWrite.mockClear();
    render(<TerminalView id="t1" peek />);
    await waitFor(() => expect(channels).toHaveLength(1));
    await act(async () => {});
    // it keeps no lines above its screen, and asks for the screen alone
    expect(api.terminalAttach).toHaveBeenLastCalledWith(
      "t1",
      expect.anything(),
      true,
    );
    channels[0].onmessage({
      type: "snapshot",
      data: btoa("hello"),
      cols: 132,
      rows: 40,
    });
    expect(terms[0].resize).toHaveBeenCalledWith(132, 40);
    expect(api.terminalResize).not.toHaveBeenCalled();
    expect(focus).not.toHaveBeenCalled();
    // what xterm would report as typed goes nowhere
    const onData = typed.mock.calls[0]?.[0] as unknown as
      | ((data: string) => void)
      | undefined;
    onData?.("x");
    expect(api.terminalWrite).not.toHaveBeenCalled();
    for (const spy of [focus, typed, width, height]) spy.mockRestore();
  });

  it("says which session the person looks at: the one drawn to be typed in, while the window has the focus", async () => {
    const focused = vi.spyOn(document, "hasFocus").mockReturnValue(true);
    const said = () => api.terminalFront.mock.calls.map(([id]) => id);
    const settled = () => act(async () => {});
    api.terminalFront.mockClear();
    // a peek on Now is not looking at the session: its question stays answerable there
    const peek = render(<TerminalView id="t0" peek />);
    await settled();
    expect(said()).toEqual([]);
    peek.unmount();
    await settled();
    expect(said()).toEqual([]);

    const view = render(<TerminalView id="t1" />);
    await settled();
    expect(said()).toEqual(["t1"]);
    // another app in front, or the window hidden: nobody is at the terminal
    focused.mockReturnValue(false);
    act(() => {
      window.dispatchEvent(new Event("blur"));
    });
    await settled();
    expect(said().at(-1)).toBeNull();
    focused.mockReturnValue(true);
    act(() => {
      window.dispatchEvent(new Event("focus"));
    });
    await settled();
    expect(said().at(-1)).toBe("t1");
    hide(true);
    await settled();
    expect(said().at(-1)).toBeNull();
    hide(false);
    await settled();
    expect(said().at(-1)).toBe("t1");
    // another session opens in its place: said in order, the new one last
    view.rerender(<TerminalView key="t2" id="t2" />);
    await settled();
    expect(said().slice(-2)).toEqual([null, "t2"]);
    view.unmount();
    await settled();
    expect(said().at(-1)).toBeNull();
    focused.mockRestore();
  });
});
