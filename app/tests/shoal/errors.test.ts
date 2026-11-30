import { describe, expect, it } from "vitest";
import type { TFunction } from "i18next";
import { errorText } from "@/shoal/errors";

// a stand-in t: the key and its values, so what errorText asks for shows
const t = ((key: string, values?: Record<string, unknown>) =>
  `${key}${values ? ` ${JSON.stringify({ ...values, interpolation: undefined })}` : ""}`) as unknown as TFunction;

describe("errorText", () => {
  it("turns the backend's message into the person's language, values and all", () => {
    expect(errorText(t, "shoal.errors.noAgent")).toBe(
      "shoal.errors.noAgent {}",
    );
    expect(errorText(t, 'shoal.errors.noKey {"agent":"bo-claude"}')).toBe(
      'shoal.errors.noKey {"agent":"bo-claude"}',
    );
  });

  it("reads a message inside a value too", () => {
    expect(
      errorText(
        t,
        'shoal.errors.answerKept {"path":"/p","why":"shoal.errors.badLogin {\\"login\\":\\"..\\"}"}',
      ),
    ).toContain('"why":"shoal.errors.badLogin {\\"login\\":\\"..\\"}"');
  });

  it("shows anything else as it came", () => {
    expect(errorText(t, new Error("disk full"))).toBe("disk full");
    expect(errorText(t, "shoal.errors.noKey {not json")).toBe(
      "shoal.errors.noKey {not json",
    );
  });
});
