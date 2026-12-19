import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

export type BumpLevel = "major" | "minor" | "patch";

export interface ReleasePlan {
  readonly shouldRelease: boolean;
  readonly nextVersion: string;
  readonly tag: string;
  readonly needsVersionCommit: boolean;
  readonly bump: BumpLevel | "initial" | "manual" | "none";
}

const SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)$/;
const RELEASE_COMMIT_RE = /^chore\(release\):/i;
const BREAKING_HEADER_RE = /^[a-z]+(?:\([^)]+\))?!:/;
const BREAKING_FOOTER_RE = /^BREAKING[- ]CHANGE:/m;
const FEAT_HEADER_RE = /^feat(?:\([^)]+\))?:/;

export function parseSemver(version: string): readonly [number, number, number] {
  const match = SEMVER_RE.exec(version.trim());
  if (!match) {
    throw new Error(`Invalid semver version: "${version}"`);
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

export function compareSemver(a: string, b: string): number {
  const [aMaj, aMin, aPat] = parseSemver(a);
  const [bMaj, bMin, bPat] = parseSemver(b);
  if (aMaj !== bMaj) return aMaj - bMaj;
  if (aMin !== bMin) return aMin - bMin;
  return aPat - bPat;
}

export function bumpSemver(version: string, bump: BumpLevel): string {
  const [major, minor, patch] = parseSemver(version);
  switch (bump) {
    case "major":
      return `${major + 1}.0.0`;
    case "minor":
      return `${major}.${minor + 1}.0`;
    case "patch":
      return `${major}.${minor}.${patch + 1}`;
  }
}

export function determineBump(commitMessages: readonly string[]): BumpLevel | null {
  const relevant = commitMessages
    .map((msg) => msg.trim())
    .filter((msg) => msg.length > 0 && !RELEASE_COMMIT_RE.test(msg));

  if (relevant.length === 0) {
    return null;
  }

  let hasFeat = false;
  for (const msg of relevant) {
    const header = msg.split(/\r?\n/, 1)[0] ?? "";
    if (BREAKING_HEADER_RE.test(header) || BREAKING_FOOTER_RE.test(msg)) {
      return "major";
    }
    if (FEAT_HEADER_RE.test(header)) {
      hasFeat = true;
    }
  }

  return hasFeat ? "minor" : "patch";
}

export function planRelease(input: {
  readonly currentVersion: string;
  readonly latestTag: string | null;
  readonly commitsSinceTag: readonly string[];
}): ReleasePlan {
  parseSemver(input.currentVersion);

  if (input.latestTag === null) {
    return {
      shouldRelease: true,
      nextVersion: input.currentVersion,
      tag: `v${input.currentVersion}`,
      needsVersionCommit: false,
      bump: "initial",
    };
  }

  const tagVersion = input.latestTag.replace(/^v/, "");
  parseSemver(tagVersion);

  const bump = determineBump(input.commitsSinceTag);
  if (bump === null) {
    return {
      shouldRelease: false,
      nextVersion: input.currentVersion,
      tag: `v${input.currentVersion}`,
      needsVersionCommit: false,
      bump: "none",
    };
  }

  // If package.json was already manually bumped above latestTag, release that exact version
  if (compareSemver(input.currentVersion, tagVersion) > 0) {
    return {
      shouldRelease: true,
      nextVersion: input.currentVersion,
      tag: `v${input.currentVersion}`,
      needsVersionCommit: false,
      bump: "manual",
    };
  }

  const nextVersion = bumpSemver(tagVersion, bump);
  return {
    shouldRelease: true,
    nextVersion,
    tag: `v${nextVersion}`,
    needsVersionCommit: true,
    bump,
  };
}

function runGit(args: string[]): string {
  const proc = Bun.spawnSync(["git", ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    const stderr = new TextDecoder().decode(proc.stderr).trim();
    throw new Error(`git ${args.join(" ")} failed (exit ${proc.exitCode}): ${stderr}`);
  }
  return new TextDecoder().decode(proc.stdout);
}

function main(): void {
  const dryRun = process.argv.includes("--dry-run");
  const pkgPath = resolve(process.cwd(), "package.json");
  const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as { version: string };

  const tagsRaw = runGit(["tag", "--list", "v*", "--sort=-v:refname"]);
  const latestTag =
    tagsRaw
      .split(/\r?\n/)
      .map((t) => t.trim())
      .find((t) => /^v\d+\.\d+\.\d+$/.test(t)) ?? null;

  const commitsRaw = latestTag
    ? runGit(["log", `${latestTag}..HEAD`, "--format=%B%x1e"])
    : runGit(["log", "HEAD", "--format=%B%x1e"]);

  const commitsSinceTag = commitsRaw
    .split("\u001e")
    .map((c) => c.trim())
    .filter((c) => c.length > 0);

  const plan = planRelease({
    currentVersion: pkg.version,
    latestTag,
    commitsSinceTag,
  });

  if (plan.shouldRelease && plan.needsVersionCommit && !dryRun) {
    pkg.version = plan.nextVersion;
    writeFileSync(pkgPath, `${JSON.stringify(pkg, null, 2)}\n`, "utf8");
  }

  const outputPath = process.env.GITHUB_OUTPUT;
  if (outputPath) {
    const lines = [
      `should_release=${plan.shouldRelease}`,
      `version=${plan.nextVersion}`,
      `tag=${plan.tag}`,
      `needs_version_commit=${plan.needsVersionCommit}`,
      `bump=${plan.bump}`,
    ];
    appendFileSync(outputPath, `${lines.join("\n")}\n`, "utf8");
  }

  console.log(JSON.stringify({ latestTag, ...plan }, null, 2));
}

if (import.meta.main) {
  main();
}
