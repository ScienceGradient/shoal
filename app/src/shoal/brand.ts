// Shoal Workbench's identity in one place, so inherited components refer to it by name.

export const SHOAL_WEBSITE = "https://shoal.club";
/**
 * The repository's address, written once for the frontend. The backend reads the same address from Cargo.toml's
 * `repository` (CARGO_PKG_REPOSITORY); tests/shoal/brand.test.ts holds the two equal.
 */
export const SHOAL_REPOSITORY = "https://github.com/ScienceGradient/shoal";
/**
 * Whether a release has been published. None has: the app is built from source, so it does not look for updates and
 * links to no release page, and About says so. Publishing the first release means setting this.
 */
export const SHOAL_RELEASED: boolean = false;
export const SHOAL_CHANGELOG = `${SHOAL_REPOSITORY}/releases`;
export const UPSTREAM_REPOSITORY = "https://github.com/farion1231/cc-switch";

/** Where a version's notes are: its release page, or the list of releases; before any release, the changelog. */
export function releaseUrl(version?: string): string {
  if (!SHOAL_RELEASED) return SHOAL_CHANGELOG;
  const releases = `${SHOAL_REPOSITORY}/releases`;
  if (!version) return releases;
  return `${releases}/tag/${version.startsWith("v") ? version : `v${version}`}`;
}
