import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { APP_DISPLAY_NAME, AppGlyph } from "@/components/shell/AppGlyph";
import type { AppId } from "@/lib/api";

// Cursor is drawn as a plain terminal; every other client has its own mark in src/icons
const marked = (Object.keys(APP_DISPLAY_NAME) as AppId[]).filter((app) => app !== "cursor");

describe("client marks", () => {
  it.each(marked)("%s is drawn with its own mark", (app) => {
    const { container } = render(<AppGlyph app={app} />);
    expect(container.querySelector("span[title] > svg, img")).not.toBeNull();
  });
});
