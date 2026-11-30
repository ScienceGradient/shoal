import { render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { PricingEditModal } from "@/components/usage/PricingEditModal";

vi.mock("@/lib/query/usage", () => ({
  useUpdateModelPricing: () => ({ mutateAsync: vi.fn(), isPending: false }),
}));

describe("Usage pages render without a transparent opening frame", () => {
  it.each([true, false])("opens pricing fully opaque (isNew=%s)", (isNew) => {
    render(
      <PricingEditModal
        open
        isNew={isNew}
        model={{
          modelId: "test",
          displayName: "Test",
          inputCostPerMillion: "1",
          outputCostPerMillion: "2",
          cacheReadCostPerMillion: "0",
          cacheCreationCostPerMillion: "0",
        }}
        onClose={vi.fn()}
      />,
    );
    expect(screen.getByRole("heading").closest(".bg-app")).toHaveStyle({
      opacity: "1",
    });
  });
});
