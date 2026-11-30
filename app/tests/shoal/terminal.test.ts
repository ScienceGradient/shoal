import { describe, expect, it } from "vitest";
import {
  askText,
  decodeOutput,
  folderName,
  launchSize,
  rememberSize,
  stopListening,
} from "@/shoal/terminal";

describe("terminals in the app", () => {
  it("decodes output to its bytes, half a character included", () => {
    // "你" is e4 bd a0; the backend may send its bytes in two pieces
    expect([...decodeOutput(btoa("\xe4\xbd"))]).toEqual([0xe4, 0xbd]);
    expect(new TextDecoder().decode(decodeOutput(btoa("ok\r\n")))).toBe(
      "ok\r\n",
    );
  });

  it("writes what a session asks on one line, showing where a command's lines break", () => {
    const asking = (what: string) => ({ id: "q", tool: "Bash", what });
    expect(askText(asking("npm test"))).toBe("npm test");
    expect(askText(asking("npm test &&\n  rm -rf dist\n"))).toBe(
      "npm test && ⏎ rm -rf dist",
    );
  });

  it("names a folder by its last part", () => {
    expect(folderName("/Users/me/work/paper/")).toBe("paper");
    expect(folderName("C:\\Users\\me\\paper")).toBe("paper");
    expect(folderName(null)).toBe("");
  });

  it("starts a new terminal at the size the last one was drawn at", () => {
    rememberSize({ cols: 0, rows: 0 });
    expect(launchSize()).toEqual({ cols: 120, rows: 32 });
    rememberSize({ cols: 98, rows: 30 });
    expect(launchSize()).toEqual({ cols: 98, rows: 30 });
  });

  it("stops a listener quietly when it is already gone", async () => {
    // left unhandled, this rejection would fail the run
    stopListening(() => Promise.reject(new Error("listener not found")));
    expect(() =>
      stopListening(() => {
        throw new Error("unregisterListener");
      }),
    ).not.toThrow();
    // nothing is left unhandled
    await new Promise((r) => setTimeout(r, 0));
  });
});
