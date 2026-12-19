import { describe, expect, test } from "bun:test";

import { bumpSemver, compareSemver, determineBump, planRelease } from "../scripts/release.js";

describe("release conventional-commit version bumper", () => {
  test("determineBump selects major, minor, patch, or null", () => {
    expect(determineBump([])).toBeNull();
    expect(determineBump(["chore(release): v0.2.0 [skip ci]"])).toBeNull();

    expect(determineBump(["fix(reader): guard empty rows"])).toBe("patch");
    expect(determineBump(["refactor: tidy lock helper"])).toBe("patch");
    expect(determineBump(["fix: a", "feat(audit): add check"])).toBe("minor");
    expect(determineBump(["feat: a", "fix(writer)!: drop old option"])).toBe("major");
    expect(determineBump(["feat(schema): update ddl\n\nBREAKING CHANGE: requires PG16"])).toBe(
      "major",
    );
    expect(determineBump(["refactor: rename export\n\nBREAKING-CHANGE: dropped ./testing"])).toBe(
      "major",
    );
  });

  test("bumpSemver increments major, minor, and patch cleanly", () => {
    expect(bumpSemver("0.2.0", "patch")).toBe("0.2.1");
    expect(bumpSemver("0.2.3", "minor")).toBe("0.3.0");
    expect(bumpSemver("0.2.3", "major")).toBe("1.0.0");
  });

  test("compareSemver orders versions numerically", () => {
    expect(compareSemver("0.10.0", "0.2.0")).toBeGreaterThan(0);
    expect(compareSemver("0.2.0", "0.2.0")).toBe(0);
    expect(compareSemver("0.2.0", "1.0.0")).toBeLessThan(0);
  });

  test("planRelease handles initial release, auto-bumps, manual bumps, and no-op commits", () => {
    // Initial release with no existing tag uses package.json version without extra commit
    expect(
      planRelease({
        currentVersion: "0.2.0",
        latestTag: null,
        commitsSinceTag: ["feat: initial release"],
      }),
    ).toEqual({
      shouldRelease: true,
      nextVersion: "0.2.0",
      tag: "v0.2.0",
      needsVersionCommit: false,
      bump: "initial",
    });

    // Standard auto-bump after a tag
    expect(
      planRelease({
        currentVersion: "0.2.0",
        latestTag: "v0.2.0",
        commitsSinceTag: ["feat(reader): validate envelope"],
      }),
    ).toEqual({
      shouldRelease: true,
      nextVersion: "0.3.0",
      tag: "v0.3.0",
      needsVersionCommit: true,
      bump: "minor",
    });

    // Manual bump already in package.json is respected without double-bumping
    expect(
      planRelease({
        currentVersion: "1.0.0",
        latestTag: "v0.2.0",
        commitsSinceTag: ["feat: stabilize 1.0"],
      }),
    ).toEqual({
      shouldRelease: true,
      nextVersion: "1.0.0",
      tag: "v1.0.0",
      needsVersionCommit: false,
      bump: "manual",
    });

    // Only release commits since tag -> no-op
    expect(
      planRelease({
        currentVersion: "0.2.1",
        latestTag: "v0.2.1",
        commitsSinceTag: ["chore(release): v0.2.1 [skip ci]"],
      }),
    ).toEqual({
      shouldRelease: false,
      nextVersion: "0.2.1",
      tag: "v0.2.1",
      needsVersionCommit: false,
      bump: "none",
    });
  });
});
