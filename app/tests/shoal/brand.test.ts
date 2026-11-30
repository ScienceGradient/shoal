import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  releaseUrl,
  SHOAL_CHANGELOG,
  SHOAL_RELEASED,
  SHOAL_REPOSITORY,
} from "@/shoal/brand";

describe("the repository's address", () => {
  it("is the same for the frontend and the backend", () => {
    // the backend builds its links from its package's `repository` (CARGO_PKG_REPOSITORY), which the shell takes
    // from the workspace's Cargo.toml
    expect(readFileSync("src-tauri/Cargo.toml", "utf8")).toMatch(
      /^repository\.workspace = true$/m,
    );
    const cargo = readFileSync("Cargo.toml", "utf8");
    expect(cargo.match(/^repository = "(.+)"$/m)?.[1]).toBe(SHOAL_REPOSITORY);
  });

  it("links to no release page before a release exists", () => {
    expect(SHOAL_RELEASED).toBe(false);
    expect(releaseUrl("0.1.0")).toBe(SHOAL_CHANGELOG);
  });
});
