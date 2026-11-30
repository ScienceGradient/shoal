import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Switch } from "@/components/ui/switch";

describe("Switch", () => {
  it("keeps the default size and the neutral on color", () => {
    render(<Switch aria-label="default" defaultChecked />);
    const element = screen.getByRole("switch", { name: "default" });
    expect(element).toHaveAttribute("data-size", "default");
    expect(element.className).toContain("w-[30px]");
    expect(element.className).toContain("data-[state=checked]:bg-control-on");
  });

  it("uses the neutral on color for the small variant too, never the brand color", () => {
    render(<Switch aria-label="small" size="sm" />);
    const element = screen.getByRole("switch", { name: "small" });
    expect(element).toHaveAttribute("data-size", "sm");
    expect(element.className).toContain("w-[26px]");
    expect(element.className).toContain("data-[state=checked]:bg-control-on");
    expect(element.className).not.toContain("bg-action");
  });
});
