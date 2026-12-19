import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { eq, sql } from "drizzle-orm";
import * as fc from "fast-check";

import { createExequaturReader, type ExequaturReader } from "../../src/reader/index.js";
import type { ExequaturSchema } from "../../src/schema/index.js";
import type {
  DependencyVersionId,
  ExequaturError,
  LinkId,
  OwnerId,
  PublicationId,
  ResourceId,
  TokenHash,
  VersionId,
} from "../../src/types.js";
import {
  createExequaturWriter,
  type ExequaturWriter,
  type PgDbOrTx,
} from "../../src/writer/index.js";
import { GateProjectionSchema, type GatePayload, type GateProjection } from "./security-gate.js";

export interface ContractSuiteOptions {
  schema: ExequaturSchema<GatePayload, GateProjection>;
  /** Returns a fresh migrated PGlite Drizzle instance per test. */
  createDb: () => Promise<{
    db: PgDbOrTx;
    close: () => Promise<void>;
  }>;
  /** Set true if the host product ships explicit older-version rollback (Case 7.12). */
  allowVersionRollback?: boolean;
  /** Optional host HTTP route adapter (e.g. Hono `app.request('/p/' + token)`). */
  fetchPublicResponse?: (db: PgDbOrTx, token: string) => Promise<Response>;
  /** Number of fast-check stateful sequences to execute (default: 40). */
  fuzzRuns?: number;
  /** Optional suite title. */
  suiteName?: string;
}

export async function hashToken(token: string): Promise<TokenHash> {
  const bytes = new TextEncoder().encode(token);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join(
    "",
  ) as TokenHash;
}

function defaultPublicHandler(
  reader: ExequaturReader<GateProjection>,
): (db: PgDbOrTx, token: string) => Promise<Response> {
  return async (db, token) => {
    const projection = await reader.getPublicProjection(db, await hashToken(token));
    if (!projection) {
      return new Response(JSON.stringify({ error: "not_found" }), {
        status: 404,
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
        },
      });
    }
    return new Response(JSON.stringify(projection), {
      status: 200,
      headers: {
        "content-type": "application/json",
        "cache-control": "no-store",
      },
    });
  };
}

function makePayload(title: string, secret = "internal-only"): GatePayload {
  return {
    title,
    provenance: {
      internalAuthorEmail: "author@example.com",
      secretNotes: secret,
    },
  };
}

function assertErrEquals(
  result: { isErr(): boolean; error?: ExequaturError },
  expected: ExequaturError,
) {
  expect(result.isErr()).toBe(true);
  if (result.isErr()) {
    expect(result.error).toEqual(expected);
  }
}

async function expectUniformNotFound(response: Response): Promise<void> {
  expect(response.status).toBe(404);
  expect(response.headers.get("cache-control")).toBe("no-store");
  const body: unknown = await response.json();
  expect(body).toEqual({ error: "not_found" });
  expect(Object.keys(body as Record<string, unknown>)).toEqual(["error"]);
}

/**
 * Registers the reusable PGlite contract suite (Cases 7.01–7.14) plus a
 * `fast-check` stateful property-based invariant test.
 */
export function registerContractSuite(opts: ContractSuiteOptions): void {
  const { schema, createDb, allowVersionRollback = true, fuzzRuns = 40 } = opts;
  const { entitlementSchema: ent, publicationSchema: pub } = schema.config;

  const writer = createExequaturWriter<GatePayload, GateProjection>({
    schema,
    projectionSchema: GateProjectionSchema,
    allowVersionRollback,
  });
  const reader = createExequaturReader<GateProjection>({
    schema,
    projectionSchema: GateProjectionSchema,
  });
  const fetchPublic = opts.fetchPublicResponse ?? defaultPublicHandler(reader);

  const {
    dependencyVersions,
    publications,
    publicLinks,
    resources,
    resourceVersions,
    versionDependencyRefs,
  } = schema.tables;

  describe(opts.suiteName ?? "@gavmor/exequatur contract suite (Cases 7.01–7.14)", () => {
    let db: PgDbOrTx;
    let closeDb: () => Promise<void>;

    beforeEach(async () => {
      const handle = await createDb();
      db = handle.db;
      closeDb = handle.close;
    });

    afterEach(async () => {
      await closeDb();
    });

    async function seedDep(input: {
      id: string;
      dependencyId?: string;
      ownerId: string;
      redistributionEnabled?: boolean;
    }) {
      await db.insert(dependencyVersions).values({
        id: input.id,
        dependencyId: input.dependencyId ?? "dep-default",
        ownerId: input.ownerId,
        ...(input.redistributionEnabled !== undefined
          ? { redistributionEnabled: input.redistributionEnabled }
          : {}),
      });
    }

    async function seedResource(input: {
      id: string;
      ownerId: string;
      versionId: string;
      title?: string;
      depIds?: string[];
    }) {
      const payload = makePayload(input.title ?? input.versionId);
      await db.insert(resources).values({
        id: input.id,
        ownerId: input.ownerId,
        name: `Resource ${input.id}`,
        headVersionId: input.versionId,
      });
      await db.insert(resourceVersions).values({
        id: input.versionId,
        resourceId: input.id,
        payload,
        publicProjection: { title: payload.title },
      });
      const uniqueDeps = [...new Set(input.depIds ?? [])];
      if (uniqueDeps.length > 0) {
        await db.insert(versionDependencyRefs).values(
          uniqueDeps.map((dependencyVersionId) => ({
            versionId: input.versionId,
            dependencyVersionId,
          })),
        );
      }
    }

    async function publicationIdsForLink(linkId: string): Promise<Set<string>> {
      const rows = await db
        .select({ id: publications.id })
        .from(publications)
        .where(eq(publications.linkId, linkId));
      return new Set(rows.map((r) => r.id));
    }

    // 7.01: Exact-version scoping (V1 enabled does not enable newly saved V2)
    test("7.01: scopes redistribution to V1 and keeps newly saved V2 disabled by default", async () => {
      await seedDep({
        id: "dep-v1",
        dependencyId: "dep-a",
        ownerId: "owner-b",
        redistributionEnabled: false,
      });
      const enabledV1 = await writer.setDependencyRedistribution(db, {
        ownerId: "owner-b" as OwnerId,
        dependencyVersionId: "dep-v1" as DependencyVersionId,
        enabled: true,
      });
      expect(enabledV1.isOk()).toBe(true);

      // Save V2 under the same dependency with DB default (FALSE)
      await seedDep({ id: "dep-v2", dependencyId: "dep-a", ownerId: "owner-b" });

      const [v1Row] = await db
        .select()
        .from(dependencyVersions)
        .where(eq(dependencyVersions.id, "dep-v1"));
      const [v2Row] = await db
        .select()
        .from(dependencyVersions)
        .where(eq(dependencyVersions.id, "dep-v2"));
      expect(v1Row?.redistributionEnabled).toBe(true);
      expect(v2Row?.redistributionEnabled).toBe(false);

      await seedResource({
        id: "res-v1",
        ownerId: "owner-a",
        versionId: "res-v1-a",
        title: "Uses V1",
        depIds: ["dep-v1"],
      });
      await seedResource({
        id: "res-v2",
        ownerId: "owner-a",
        versionId: "res-v2-a",
        title: "Uses V2",
        depIds: ["dep-v2"],
      });

      const pubV1 = await writer.createPublicLink(db, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-v1" as ResourceId,
        linkId: "link-v1" as LinkId,
        publicationId: "pub-v1" as PublicationId,
        tokenHash: await hashToken("tok-v1"),
        expectedHeadVersionId: "res-v1-a" as VersionId,
      });
      expect(pubV1.isOk()).toBe(true);
      expect(await reader.getPublicProjection(db, await hashToken("tok-v1"))).toEqual({
        title: "Uses V1",
      });

      const pubV2 = await writer.createPublicLink(db, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-v2" as ResourceId,
        linkId: "link-v2" as LinkId,
        publicationId: "pub-v2" as PublicationId,
        tokenHash: await hashToken("tok-v2"),
        expectedHeadVersionId: "res-v2-a" as VersionId,
      });
      expect(pubV2.isErr()).toBe(true);
      if (pubV2.isErr()) {
        expect(pubV2.error).toEqual({
          type: "entitlement_denied",
          dependencyVersionIds: ["dep-v2" as DependencyVersionId],
        });
      }
      expect(await reader.getPublicProjection(db, await hashToken("tok-v2"))).toBeNull();
    });

    // 7.02: Universal quantification across multiple third-party dependencies
    test("7.02: requires ALL pinned third-party dependencies on publish and read", async () => {
      await seedDep({
        id: "dep-a",
        ownerId: "owner-b",
        redistributionEnabled: true,
      });
      await seedDep({
        id: "dep-b",
        ownerId: "owner-c",
        redistributionEnabled: false,
      });
      await seedResource({
        id: "res-1",
        ownerId: "owner-a",
        versionId: "v1",
        title: "Two Deps",
        depIds: ["dep-a", "dep-b"],
      });

      const tokenHash = await hashToken("tok-two");

      // Refused while one dependency is disabled
      const blocked = await writer.createPublicLink(db, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-1" as ResourceId,
        linkId: "link-1" as LinkId,
        publicationId: "pub-1" as PublicationId,
        tokenHash,
        expectedHeadVersionId: "v1" as VersionId,
      });
      expect(blocked.isErr()).toBe(true);
      if (blocked.isErr()) {
        expect(blocked.error).toEqual({
          type: "entitlement_denied",
          dependencyVersionIds: ["dep-b" as DependencyVersionId],
        });
      }

      // Enable second dep -> publish & read succeed
      await writer.setDependencyRedistribution(db, {
        ownerId: "owner-c" as OwnerId,
        dependencyVersionId: "dep-b" as DependencyVersionId,
        enabled: true,
      });
      expect(
        (
          await writer.createPublicLink(db, {
            ownerId: "owner-a" as OwnerId,
            resourceId: "res-1" as ResourceId,
            linkId: "link-1" as LinkId,
            publicationId: "pub-1" as PublicationId,
            tokenHash,
            expectedHeadVersionId: "v1" as VersionId,
          })
        ).isOk(),
      ).toBe(true);
      expect(await reader.getPublicProjection(db, tokenHash)).toEqual({
        title: "Two Deps",
      });

      // Disabling dep-a blocks reads
      await writer.setDependencyRedistribution(db, {
        ownerId: "owner-b" as OwnerId,
        dependencyVersionId: "dep-a" as DependencyVersionId,
        enabled: false,
      });
      expect(await reader.getPublicProjection(db, tokenHash)).toBeNull();

      // Re-enabling dep-a and disabling dep-b also blocks reads
      await writer.setDependencyRedistribution(db, {
        ownerId: "owner-b" as OwnerId,
        dependencyVersionId: "dep-a" as DependencyVersionId,
        enabled: true,
      });
      expect(await reader.getPublicProjection(db, tokenHash)).toEqual({
        title: "Two Deps",
      });
      await writer.setDependencyRedistribution(db, {
        ownerId: "owner-c" as OwnerId,
        dependencyVersionId: "dep-b" as DependencyVersionId,
        enabled: false,
      });
      expect(await reader.getPublicProjection(db, tokenHash)).toBeNull();
    });

    // 7.03: Mixed own (disabled) + third-party (enabled)
    test("7.03: applies owner exemption only to author's own dependency", async () => {
      await seedDep({
        id: "own-dep",
        ownerId: "owner-a",
        redistributionEnabled: false,
      });
      await seedDep({
        id: "third-party-dep",
        ownerId: "owner-b",
        redistributionEnabled: true,
      });
      await seedResource({
        id: "res-1",
        ownerId: "owner-a",
        versionId: "v1",
        title: "Mixed",
        depIds: ["own-dep", "third-party-dep"],
      });

      const tokenHash = await hashToken("tok-mixed");
      const created = await writer.createPublicLink(db, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-1" as ResourceId,
        linkId: "link-1" as LinkId,
        publicationId: "pub-1" as PublicationId,
        tokenHash,
        expectedHeadVersionId: "v1" as VersionId,
      });
      expect(created.isOk()).toBe(true);
      expect(await reader.getPublicProjection(db, tokenHash)).toEqual({
        title: "Mixed",
      });

      await writer.setDependencyRedistribution(db, {
        ownerId: "owner-b" as OwnerId,
        dependencyVersionId: "third-party-dep" as DependencyVersionId,
        enabled: false,
      });
      expect(await reader.getPublicProjection(db, tokenHash)).toBeNull();
    });

    // 7.04: Owner exemption on publish, update, and read while third-party link is blocked
    test("7.04: lets dependency owner publish, update, and read while third-party link is denied", async () => {
      await seedDep({
        id: "shared-dep",
        ownerId: "owner-b",
        redistributionEnabled: true,
      });
      await seedResource({
        id: "res-a",
        ownerId: "owner-a",
        versionId: "a-v1",
        title: "Third-Party Resource",
        depIds: ["shared-dep"],
      });
      const thirdPartyHash = await hashToken("tok-third-party");
      expect(
        (
          await writer.createPublicLink(db, {
            ownerId: "owner-a" as OwnerId,
            resourceId: "res-a" as ResourceId,
            linkId: "link-a" as LinkId,
            publicationId: "pub-a-1" as PublicationId,
            tokenHash: thirdPartyHash,
            expectedHeadVersionId: "a-v1" as VersionId,
          })
        ).isOk(),
      ).toBe(true);

      // Owner B disables third-party redistribution
      await writer.setDependencyRedistribution(db, {
        ownerId: "owner-b" as OwnerId,
        dependencyVersionId: "shared-dep" as DependencyVersionId,
        enabled: false,
      });

      // Owner B publishes, saves V2, updates, and reads their own resource using shared-dep
      await seedResource({
        id: "res-b",
        ownerId: "owner-b",
        versionId: "b-v1",
        title: "Owner V1",
        depIds: ["shared-dep"],
      });
      const ownerHash = await hashToken("tok-owner");
      expect(
        (
          await writer.createPublicLink(db, {
            ownerId: "owner-b" as OwnerId,
            resourceId: "res-b" as ResourceId,
            linkId: "link-b" as LinkId,
            publicationId: "pub-b-1" as PublicationId,
            tokenHash: ownerHash,
            expectedHeadVersionId: "b-v1" as VersionId,
          })
        ).isOk(),
      ).toBe(true);

      expect(
        (
          await writer.saveVersion(db, {
            ownerId: "owner-b" as OwnerId,
            resourceId: "res-b" as ResourceId,
            expectedHeadVersionId: "b-v1" as VersionId,
            newVersionId: "b-v2" as VersionId,
            payload: makePayload("Owner V2"),
            dependencyVersionIds: ["shared-dep" as DependencyVersionId],
          })
        ).isOk(),
      ).toBe(true);

      expect(
        (
          await writer.updatePublicLinkToNewest(db, {
            ownerId: "owner-b" as OwnerId,
            resourceId: "res-b" as ResourceId,
            linkId: "link-b" as LinkId,
            expectedPublicationId: "pub-b-1" as PublicationId,
            expectedHeadVersionId: "b-v2" as VersionId,
            newPublicationId: "pub-b-2" as PublicationId,
          })
        ).isOk(),
      ).toBe(true);

      expect(await reader.getPublicProjection(db, ownerHash)).toEqual({
        title: "Owner V2",
      });
      expect(await reader.getPublicProjection(db, thirdPartyHash)).toBeNull();
    });

    // 7.05: Zero dependencies unaffected by unrelated toggle
    test("7.05: allows zero-dependency resources regardless of unrelated entitlements", async () => {
      await seedDep({
        id: "unrelated",
        ownerId: "owner-b",
        redistributionEnabled: true,
      });
      await seedResource({
        id: "res-1",
        ownerId: "owner-a",
        versionId: "v1",
        title: "Standalone",
      });
      const tokenHash = await hashToken("tok-none");
      expect(
        (
          await writer.createPublicLink(db, {
            ownerId: "owner-a" as OwnerId,
            resourceId: "res-1" as ResourceId,
            linkId: "link-1" as LinkId,
            publicationId: "pub-1" as PublicationId,
            tokenHash,
            expectedHeadVersionId: "v1" as VersionId,
          })
        ).isOk(),
      ).toBe(true);

      await writer.setDependencyRedistribution(db, {
        ownerId: "owner-b" as OwnerId,
        dependencyVersionId: "unrelated" as DependencyVersionId,
        enabled: false,
      });
      expect(await reader.getPublicProjection(db, tokenHash)).toEqual({
        title: "Standalone",
      });
    });

    // 7.06: Deduplicates repeated dependency references on save
    test("7.06: deduplicates repeated references to the same dependency version on save", async () => {
      await seedDep({
        id: "dep-v1",
        ownerId: "owner-b",
        redistributionEnabled: true,
      });
      await seedResource({ id: "res-1", ownerId: "owner-a", versionId: "v1" });

      const saved = await writer.saveVersion(db, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-1" as ResourceId,
        expectedHeadVersionId: "v1" as VersionId,
        newVersionId: "v2" as VersionId,
        payload: makePayload("V2"),
        dependencyVersionIds: [
          "dep-v1" as DependencyVersionId,
          "dep-v1" as DependencyVersionId,
          "dep-v1" as DependencyVersionId,
        ],
      });
      expect(saved.isOk()).toBe(true);

      const refs = await db
        .select()
        .from(versionDependencyRefs)
        .where(eq(versionDependencyRefs.versionId, "v2"));
      expect(refs).toEqual([{ versionId: "v2", dependencyVersionId: "dep-v1" }]);
    });

    // 7.07: Cross-tenant entitlement mutation refused
    test("7.07: refuses entitlement changes from a non-owner", async () => {
      await seedDep({
        id: "dep-v1",
        ownerId: "owner-b",
        redistributionEnabled: true,
      });

      const res = await writer.setDependencyRedistribution(db, {
        ownerId: "owner-a" as OwnerId,
        dependencyVersionId: "dep-v1" as DependencyVersionId,
        enabled: false,
      });
      expect(res.isErr()).toBe(true);
      if (res.isErr()) {
        expect(res.error).toEqual({ type: "not_found" });
      }

      const [row] = await db
        .select()
        .from(dependencyVersions)
        .where(eq(dependencyVersions.id, "dep-v1"));
      expect(row?.redistributionEnabled).toBe(true);
    });

    // 7.08: Active link serves -> 404 on disable -> serves again on re-enable
    test("7.08: toggles active link availability without republishing", async () => {
      await seedDep({
        id: "dep-v1",
        ownerId: "owner-b",
        redistributionEnabled: true,
      });
      await seedResource({
        id: "res-1",
        ownerId: "owner-a",
        versionId: "v1",
        title: "Live",
        depIds: ["dep-v1"],
      });
      await writer.createPublicLink(db, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-1" as ResourceId,
        linkId: "link-1" as LinkId,
        publicationId: "pub-1" as PublicationId,
        tokenHash: await hashToken("tok-toggle"),
        expectedHeadVersionId: "v1" as VersionId,
      });

      const before = await fetchPublic(db, "tok-toggle");
      expect(before.status).toBe(200);
      expect(await before.json()).toEqual({ title: "Live" });

      await writer.setDependencyRedistribution(db, {
        ownerId: "owner-b" as OwnerId,
        dependencyVersionId: "dep-v1" as DependencyVersionId,
        enabled: false,
      });
      await expectUniformNotFound(await fetchPublic(db, "tok-toggle"));

      await writer.setDependencyRedistribution(db, {
        ownerId: "owner-b" as OwnerId,
        dependencyVersionId: "dep-v1" as DependencyVersionId,
        enabled: true,
      });
      const after = await fetchPublic(db, "tok-toggle");
      expect(after.status).toBe(200);
      expect(await after.json()).toEqual({ title: "Live" });
    });

    // 7.09: Unpublish vs. toggle in both orders; revoked links never revive
    test("7.09: allows revoking a blocked link and never revives revoked links", async () => {
      await seedDep({
        id: "dep-v1",
        ownerId: "owner-b",
        redistributionEnabled: true,
      });
      await seedResource({
        id: "res-1",
        ownerId: "owner-a",
        versionId: "v1",
        title: "Revocable",
        depIds: ["dep-v1"],
      });

      // Order A: revoke -> disable -> re-enable
      await writer.createPublicLink(db, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-1" as ResourceId,
        linkId: "link-a" as LinkId,
        publicationId: "pub-a" as PublicationId,
        tokenHash: await hashToken("tok-a"),
        expectedHeadVersionId: "v1" as VersionId,
      });
      expect(
        (
          await writer.revokePublicLink(db, {
            ownerId: "owner-a" as OwnerId,
            resourceId: "res-1" as ResourceId,
            linkId: "link-a" as LinkId,
          })
        ).isOk(),
      ).toBe(true);

      // Order B: disable -> revoke while blocked -> re-enable
      await writer.createPublicLink(db, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-1" as ResourceId,
        linkId: "link-b" as LinkId,
        publicationId: "pub-b" as PublicationId,
        tokenHash: await hashToken("tok-b"),
        expectedHeadVersionId: "v1" as VersionId,
      });

      await writer.setDependencyRedistribution(db, {
        ownerId: "owner-b" as OwnerId,
        dependencyVersionId: "dep-v1" as DependencyVersionId,
        enabled: false,
      });
      await expectUniformNotFound(await fetchPublic(db, "tok-b"));

      const revokeBlocked = await writer.revokePublicLink(db, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-1" as ResourceId,
        linkId: "link-b" as LinkId,
      });
      expect(revokeBlocked.isOk()).toBe(true);
      if (revokeBlocked.isOk()) {
        expect(revokeBlocked.value.alreadyRevoked).toBe(false);
      }

      await writer.setDependencyRedistribution(db, {
        ownerId: "owner-b" as OwnerId,
        dependencyVersionId: "dep-v1" as DependencyVersionId,
        enabled: true,
      });

      await expectUniformNotFound(await fetchPublic(db, "tok-a"));
      await expectUniformNotFound(await fetchPublic(db, "tok-b"));
    });

    // 7.10: Soft-deleted resource stays 404 across entitlement toggles
    test("7.10: keeps a soft-deleted resource at 404 after dependency toggles", async () => {
      await seedDep({
        id: "dep-v1",
        ownerId: "owner-b",
        redistributionEnabled: true,
      });
      await seedResource({
        id: "res-1",
        ownerId: "owner-a",
        versionId: "v1",
        depIds: ["dep-v1"],
      });
      await writer.createPublicLink(db, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-1" as ResourceId,
        linkId: "link-1" as LinkId,
        publicationId: "pub-1" as PublicationId,
        tokenHash: await hashToken("tok-del"),
        expectedHeadVersionId: "v1" as VersionId,
      });

      await db.update(resources).set({ deletedAt: new Date() }).where(eq(resources.id, "res-1"));

      await writer.setDependencyRedistribution(db, {
        ownerId: "owner-b" as OwnerId,
        dependencyVersionId: "dep-v1" as DependencyVersionId,
        enabled: false,
      });
      await writer.setDependencyRedistribution(db, {
        ownerId: "owner-b" as OwnerId,
        dependencyVersionId: "dep-v1" as DependencyVersionId,
        enabled: true,
      });

      await expectUniformNotFound(await fetchPublic(db, "tok-del"));
    });

    // 7.11: Update to newest fails when newest pins disabled dependency
    test("7.11: refuses update to newest version with disabled dep and leaves current pub intact", async () => {
      await seedDep({
        id: "dep-disabled",
        ownerId: "owner-b",
        redistributionEnabled: false,
      });
      await seedResource({
        id: "res-1",
        ownerId: "owner-a",
        versionId: "v1",
        title: "Clean V1",
      });
      const tokenHash = await hashToken("tok-upd");
      await writer.createPublicLink(db, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-1" as ResourceId,
        linkId: "link-1" as LinkId,
        publicationId: "pub-1" as PublicationId,
        tokenHash,
        expectedHeadVersionId: "v1" as VersionId,
      });

      await writer.saveVersion(db, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-1" as ResourceId,
        expectedHeadVersionId: "v1" as VersionId,
        newVersionId: "v2" as VersionId,
        payload: makePayload("Blocked V2"),
        dependencyVersionIds: ["dep-disabled" as DependencyVersionId],
      });

      const upd = await writer.updatePublicLinkToNewest(db, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-1" as ResourceId,
        linkId: "link-1" as LinkId,
        expectedPublicationId: "pub-1" as PublicationId,
        expectedHeadVersionId: "v2" as VersionId,
        newPublicationId: "pub-2" as PublicationId,
      });
      expect(upd.isErr()).toBe(true);
      if (upd.isErr()) {
        expect(upd.error).toEqual({
          type: "entitlement_denied",
          dependencyVersionIds: ["dep-disabled" as DependencyVersionId],
        });
      }

      expect(await reader.getPublicProjection(db, tokenHash)).toEqual({
        title: "Clean V1",
      });
      expect(await publicationIdsForLink("link-1")).toEqual(new Set(["pub-1"]));
    });

    // 7.12: Explicit rollback to an older version whose dependency is now disabled
    test.if(allowVersionRollback)(
      "7.12: refuses rollback to an older version with a disabled dep and requires disclosure",
      async () => {
        await seedDep({
          id: "dep-v1",
          ownerId: "owner-b",
          redistributionEnabled: true,
        });
        await seedResource({
          id: "res-1",
          ownerId: "owner-a",
          versionId: "v1",
          title: "Old V1",
          depIds: ["dep-v1"],
        });
        const tokenHash = await hashToken("tok-rb");
        await writer.createPublicLink(db, {
          ownerId: "owner-a" as OwnerId,
          resourceId: "res-1" as ResourceId,
          linkId: "link-1" as LinkId,
          publicationId: "pub-1" as PublicationId,
          tokenHash,
          expectedHeadVersionId: "v1" as VersionId,
        });

        await writer.saveVersion(db, {
          ownerId: "owner-a" as OwnerId,
          resourceId: "res-1" as ResourceId,
          expectedHeadVersionId: "v1" as VersionId,
          newVersionId: "v2" as VersionId,
          payload: makePayload("Clean V2"),
          dependencyVersionIds: [],
        });
        await writer.updatePublicLinkToNewest(db, {
          ownerId: "owner-a" as OwnerId,
          resourceId: "res-1" as ResourceId,
          linkId: "link-1" as LinkId,
          expectedPublicationId: "pub-1" as PublicationId,
          expectedHeadVersionId: "v2" as VersionId,
          newPublicationId: "pub-2" as PublicationId,
        });

        // Missing disclosure is refused before DB mutation
        const noDisclosure = await writer.updatePublicLinkToVersion(db, {
          ownerId: "owner-a" as OwnerId,
          resourceId: "res-1" as ResourceId,
          linkId: "link-1" as LinkId,
          expectedPublicationId: "pub-2" as PublicationId,
          targetVersionId: "v1" as VersionId,
          newPublicationId: "pub-no-disc" as PublicationId,
          disclosureConfirmed: false,
        });
        expect(noDisclosure.isErr()).toBe(true);
        if (noDisclosure.isErr()) {
          expect(noDisclosure.error).toEqual({ type: "disclosure_required" });
        }

        // Disable dep-v1 -> confirmed rollback to v1 must be refused
        await writer.setDependencyRedistribution(db, {
          ownerId: "owner-b" as OwnerId,
          dependencyVersionId: "dep-v1" as DependencyVersionId,
          enabled: false,
        });
        const rollback = await writer.updatePublicLinkToVersion(db, {
          ownerId: "owner-a" as OwnerId,
          resourceId: "res-1" as ResourceId,
          linkId: "link-1" as LinkId,
          expectedPublicationId: "pub-2" as PublicationId,
          targetVersionId: "v1" as VersionId,
          newPublicationId: "pub-3" as PublicationId,
          disclosureConfirmed: true,
        });
        expect(rollback.isErr()).toBe(true);
        if (rollback.isErr()) {
          expect(rollback.error).toEqual({
            type: "entitlement_denied",
            dependencyVersionIds: ["dep-v1" as DependencyVersionId],
          });
        }

        expect(await reader.getPublicProjection(db, tokenHash)).toEqual({
          title: "Clean V2",
        });
        expect(await publicationIdsForLink("link-1")).toEqual(new Set(["pub-1", "pub-2"]));
      },
    );

    // 7.13: Uniform no-oracle 404 across all denial reasons
    test("7.13: returns identical no-store 404 for unknown, revoked, deleted, and blocked links", async () => {
      await seedDep({
        id: "dep-v1",
        ownerId: "owner-b",
        redistributionEnabled: true,
      });

      // Revoked link
      await seedResource({ id: "res-rev", ownerId: "owner-a", versionId: "v-rev" });
      await writer.createPublicLink(db, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-rev" as ResourceId,
        linkId: "link-rev" as LinkId,
        publicationId: "pub-rev" as PublicationId,
        tokenHash: await hashToken("tok-revoked"),
        expectedHeadVersionId: "v-rev" as VersionId,
      });
      await writer.revokePublicLink(db, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-rev" as ResourceId,
        linkId: "link-rev" as LinkId,
      });

      // Soft-deleted resource
      await seedResource({ id: "res-del", ownerId: "owner-a", versionId: "v-del" });
      await writer.createPublicLink(db, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-del" as ResourceId,
        linkId: "link-del" as LinkId,
        publicationId: "pub-del" as PublicationId,
        tokenHash: await hashToken("tok-deleted"),
        expectedHeadVersionId: "v-del" as VersionId,
      });
      await db.update(resources).set({ deletedAt: new Date() }).where(eq(resources.id, "res-del"));

      // Entitlement-blocked link
      await seedResource({
        id: "res-blk",
        ownerId: "owner-a",
        versionId: "v-blk",
        depIds: ["dep-v1"],
      });
      await writer.createPublicLink(db, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-blk" as ResourceId,
        linkId: "link-blk" as LinkId,
        publicationId: "pub-blk" as PublicationId,
        tokenHash: await hashToken("tok-blocked"),
        expectedHeadVersionId: "v-blk" as VersionId,
      });
      await writer.setDependencyRedistribution(db, {
        ownerId: "owner-b" as OwnerId,
        dependencyVersionId: "dep-v1" as DependencyVersionId,
        enabled: false,
      });

      for (const tok of ["tok-unknown", "tok-revoked", "tok-deleted", "tok-blocked"]) {
        await expectUniformNotFound(await fetchPublic(db, tok));
      }
    });

    // 7.14: Exact pins, sanitized projection, and mid-transaction rollback atomicity
    test("7.14: persists exact pins & sanitized projection, and rolls back completely on mid-txn failure", async () => {
      await seedDep({
        id: "dep-1",
        ownerId: "owner-b",
        redistributionEnabled: true,
      });
      await seedDep({
        id: "dep-2",
        ownerId: "owner-b",
        redistributionEnabled: true,
      });
      await seedResource({ id: "res-1", ownerId: "owner-a", versionId: "v1" });

      // Success path: pins and sanitized projection match
      const saved = await writer.saveVersion(db, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-1" as ResourceId,
        expectedHeadVersionId: "v1" as VersionId,
        newVersionId: "v2" as VersionId,
        payload: makePayload("Sanitized Title", "top-secret-provenance"),
        dependencyVersionIds: ["dep-1" as DependencyVersionId, "dep-2" as DependencyVersionId],
      });
      expect(saved.isOk()).toBe(true);

      const refs = await db
        .select()
        .from(versionDependencyRefs)
        .where(eq(versionDependencyRefs.versionId, "v2"));
      expect(new Set(refs.map((r) => r.dependencyVersionId))).toEqual(new Set(["dep-1", "dep-2"]));

      const tokHash = await hashToken("tok-ok");
      expect(
        (
          await writer.createPublicLink(db, {
            ownerId: "owner-a" as OwnerId,
            resourceId: "res-1" as ResourceId,
            linkId: "link-1" as LinkId,
            publicationId: "pub-1" as PublicationId,
            tokenHash: tokHash,
            expectedHeadVersionId: "v2" as VersionId,
          })
        ).isOk(),
      ).toBe(true);

      const proj = await reader.getPublicProjection(db, tokHash);
      expect(proj).toEqual({ title: "Sanitized Title" });
      expect(JSON.stringify(proj)).not.toContain("top-secret-provenance");
      expect(JSON.stringify(proj)).not.toContain("author@example.com");

      // Failure path A: saveVersion writes resource_versions, then fails FK on version_dependency_refs
      await expect(
        Promise.resolve(
          writer.saveVersion(db, {
            ownerId: "owner-a" as OwnerId,
            resourceId: "res-1" as ResourceId,
            expectedHeadVersionId: "v2" as VersionId,
            newVersionId: "v3-fail" as VersionId,
            payload: makePayload("Should Roll Back"),
            dependencyVersionIds: [
              "dep-1" as DependencyVersionId,
              "missing-dep" as DependencyVersionId,
            ],
          }),
        ),
      ).rejects.toThrow();

      const [resAfterSaveFail] = await db.select().from(resources).where(eq(resources.id, "res-1"));
      expect(resAfterSaveFail?.headVersionId).toBe("v2");
      expect(
        await db.select().from(resourceVersions).where(eq(resourceVersions.id, "v3-fail")),
      ).toHaveLength(0);
      expect(
        await db
          .select()
          .from(versionDependencyRefs)
          .where(eq(versionDependencyRefs.versionId, "v3-fail")),
      ).toHaveLength(0);

      // Failure path B: createPublicLink inserts public_links, then fails PK on colliding publicationId
      await expect(
        Promise.resolve(
          writer.createPublicLink(db, {
            ownerId: "owner-a" as OwnerId,
            resourceId: "res-1" as ResourceId,
            linkId: "link-fail" as LinkId,
            publicationId: "pub-1" as PublicationId, // collides after public_links insert
            tokenHash: await hashToken("tok-fail"),
            expectedHeadVersionId: "v2" as VersionId,
          }),
        ),
      ).rejects.toThrow();

      expect(
        await db.select().from(publicLinks).where(eq(publicLinks.id, "link-fail")),
      ).toHaveLength(0);
      expect(await publicationIdsForLink("link-1")).toEqual(new Set(["pub-1"]));
    });
  });

  // =========================================================================
  // fast-check stateful property-based test against PGlite
  // =========================================================================
  describe("@gavmor/exequatur fast-check stateful invariants (PGlite)", () => {
    interface RefDep {
      ownerId: string;
      enabled: boolean;
    }
    interface RefResource {
      ownerId: string;
      headVersionId: string;
      deleted: boolean;
      versionIds: string[];
    }
    interface RefVersion {
      resourceId: string;
      title: string;
      depIds: string[];
    }
    interface RefLink {
      resourceId: string;
      tokenHash: TokenHash;
      currentPubId: string;
      revoked: boolean;
    }
    interface RefPub {
      linkId: string;
      resourceId: string;
      versionId: string;
    }
    interface RefState {
      seq: number;
      deps: Map<string, RefDep>;
      resources: Map<string, RefResource>;
      versions: Map<string, RefVersion>;
      links: Map<string, RefLink>;
      publications: Map<string, RefPub>;
    }
    interface RealEnv {
      db: PgDbOrTx;
      writer: ExequaturWriter<GatePayload, GateProjection>;
      reader: ExequaturReader<GateProjection>;
    }

    const OWNERS = ["owner-b", "owner-a"] as const;
    const DEP_IDS = ["dep-b1", "dep-b2", "dep-a1"] as const;
    const RES_IDS = ["res-b", "res-a"] as const;

    function deniedDeps(
      m: Readonly<RefState>,
      versionId: string,
      resourceOwnerId: string,
    ): DependencyVersionId[] {
      const ver = m.versions.get(versionId);
      if (!ver) return [];
      const blocked: DependencyVersionId[] = [];
      for (const depId of [...ver.depIds].toSorted()) {
        const dep = m.deps.get(depId);
        if (!dep || (dep.ownerId !== resourceOwnerId && !dep.enabled)) {
          blocked.push(depId as DependencyVersionId);
        }
      }
      return blocked;
    }

    function expectedProjection(m: Readonly<RefState>, link: RefLink): GateProjection | null {
      if (link.revoked) return null;
      const res = m.resources.get(link.resourceId);
      if (!res || res.deleted) return null;
      const pubRow = m.publications.get(link.currentPubId);
      if (!pubRow) return null;
      const ver = m.versions.get(pubRow.versionId);
      if (!ver) return null;
      if (deniedDeps(m, pubRow.versionId, res.ownerId).length > 0) return null;
      return { title: ver.title };
    }

    async function assertInvariants(m: Readonly<RefState>, r: RealEnv) {
      for (const link of m.links.values()) {
        const actual = await r.reader.getPublicProjection(r.db, link.tokenHash);
        expect(actual).toEqual(expectedProjection(m, link));
      }
      const dbPubs = await r.db.select({ id: publications.id }).from(publications);
      expect(new Set(dbPubs.map((p) => p.id))).toEqual(new Set(m.publications.keys()));
    }

    const saveCmdArb = fc
      .record({
        resourceId: fc.constantFrom(...RES_IDS),
        actorId: fc.constantFrom(...OWNERS),
        depIds: fc.subarray([...DEP_IDS]),
        staleHead: fc.boolean(),
      })
      .map((args): fc.AsyncCommand<RefState, RealEnv> => ({
        check: () => true,
        async run(m, r) {
          const res = m.resources.get(args.resourceId);
          if (!res) throw new Error(`Missing resource ${args.resourceId}`);
          const newVersionId = `v-${++m.seq}` as VersionId;
          const expectedHead = (args.staleHead ? "stale-head" : res.headVersionId) as VersionId;
          const title = `Title ${newVersionId}`;

          const out = await r.writer.saveVersion(r.db, {
            ownerId: args.actorId as OwnerId,
            resourceId: args.resourceId as ResourceId,
            expectedHeadVersionId: expectedHead,
            newVersionId,
            payload: {
              title,
              provenance: {
                internalAuthorEmail: "hidden@example.com",
                secretNotes: "secret",
              },
            },
            dependencyVersionIds: args.depIds as DependencyVersionId[],
          });

          if (res.deleted || res.ownerId !== args.actorId) {
            assertErrEquals(out, { type: "not_found" });
          } else if (args.staleHead) {
            assertErrEquals(out, { type: "conflict", reason: "stale_head" });
          } else {
            expect(out.isOk()).toBe(true);
            res.headVersionId = newVersionId;
            res.versionIds.push(newVersionId);
            m.versions.set(newVersionId, {
              resourceId: args.resourceId,
              title,
              depIds: [...new Set(args.depIds)],
            });
          }
          await assertInvariants(m, r);
        },
        toString: () => `SaveVersion(${JSON.stringify(args)})`,
      }));

    const createLinkCmdArb = fc
      .record({
        resourceId: fc.constantFrom(...RES_IDS),
        actorId: fc.constantFrom(...OWNERS),
        staleHead: fc.boolean(),
      })
      .map((args): fc.AsyncCommand<RefState, RealEnv> => ({
        check: (m) => m.links.size < 6,
        async run(m, r) {
          const res = m.resources.get(args.resourceId);
          if (!res) throw new Error(`Missing resource ${args.resourceId}`);
          const n = ++m.seq;
          const linkId = `link-${n}` as LinkId;
          const publicationId = `pub-${n}` as PublicationId;
          const tokenHash = `hash-${n}` as TokenHash;
          const expectedHead = (args.staleHead ? "stale-head" : res.headVersionId) as VersionId;

          const out = await r.writer.createPublicLink(r.db, {
            ownerId: args.actorId as OwnerId,
            resourceId: args.resourceId as ResourceId,
            linkId,
            publicationId,
            tokenHash,
            expectedHeadVersionId: expectedHead,
          });

          if (res.deleted || res.ownerId !== args.actorId) {
            assertErrEquals(out, { type: "not_found" });
          } else if (args.staleHead) {
            assertErrEquals(out, { type: "conflict", reason: "stale_head" });
          } else {
            const blocked = deniedDeps(m, res.headVersionId, res.ownerId);
            if (blocked.length > 0) {
              assertErrEquals(out, {
                type: "entitlement_denied",
                dependencyVersionIds: blocked,
              });
            } else {
              expect(out.isOk()).toBe(true);
              m.links.set(linkId, {
                resourceId: args.resourceId,
                tokenHash,
                currentPubId: publicationId,
                revoked: false,
              });
              m.publications.set(publicationId, {
                linkId,
                resourceId: args.resourceId,
                versionId: res.headVersionId,
              });
            }
          }
          await assertInvariants(m, r);
        },
        toString: () => `CreateLink(${JSON.stringify(args)})`,
      }));

    const updateNewestCmdArb = fc
      .record({
        linkIndex: fc.nat(5),
        actorId: fc.constantFrom(...OWNERS),
        staleHead: fc.boolean(),
        stalePub: fc.boolean(),
      })
      .map((args): fc.AsyncCommand<RefState, RealEnv> => ({
        check: (m) => m.links.size > 0,
        async run(m, r) {
          const entries = [...m.links.entries()];
          const entry = entries[args.linkIndex % entries.length];
          if (!entry) return;
          const [linkId, link] = entry;
          const res = m.resources.get(link.resourceId);
          if (!res) throw new Error(`Missing resource ${link.resourceId}`);
          const newPubId = `pub-${++m.seq}` as PublicationId;

          const out = await r.writer.updatePublicLinkToNewest(r.db, {
            ownerId: args.actorId as OwnerId,
            resourceId: link.resourceId as ResourceId,
            linkId: linkId as LinkId,
            expectedPublicationId: (args.stalePub
              ? "stale-pub"
              : link.currentPubId) as PublicationId,
            expectedHeadVersionId: (args.staleHead ? "stale-head" : res.headVersionId) as VersionId,
            newPublicationId: newPubId,
          });

          if (res.deleted || res.ownerId !== args.actorId) {
            assertErrEquals(out, { type: "not_found" });
          } else if (args.staleHead) {
            assertErrEquals(out, { type: "conflict", reason: "stale_head" });
          } else if (link.revoked) {
            assertErrEquals(out, { type: "conflict", reason: "link_revoked" });
          } else if (args.stalePub) {
            assertErrEquals(out, {
              type: "conflict",
              reason: "stale_publication",
            });
          } else {
            const blocked = deniedDeps(m, res.headVersionId, res.ownerId);
            if (blocked.length > 0) {
              assertErrEquals(out, {
                type: "entitlement_denied",
                dependencyVersionIds: blocked,
              });
            } else {
              expect(out.isOk()).toBe(true);
              link.currentPubId = newPubId;
              m.publications.set(newPubId, {
                linkId,
                resourceId: link.resourceId,
                versionId: res.headVersionId,
              });
            }
          }
          await assertInvariants(m, r);
        },
        toString: () => `UpdateNewest(${JSON.stringify(args)})`,
      }));

    const rollbackCmdArb = fc
      .record({
        linkIndex: fc.nat(5),
        versionIndex: fc.nat(5),
        actorId: fc.constantFrom(...OWNERS),
        disclosureConfirmed: fc.boolean(),
      })
      .map((args): fc.AsyncCommand<RefState, RealEnv> => ({
        check: (m) => m.links.size > 0,
        async run(m, r) {
          const entries = [...m.links.entries()];
          const entry = entries[args.linkIndex % entries.length];
          if (!entry) return;
          const [linkId, link] = entry;
          const res = m.resources.get(link.resourceId);
          if (!res) throw new Error(`Missing resource ${link.resourceId}`);
          const targetVersionId = res.versionIds[args.versionIndex % res.versionIds.length];
          if (!targetVersionId) return;
          const newPubId = `pub-${++m.seq}` as PublicationId;

          const out = await r.writer.updatePublicLinkToVersion(r.db, {
            ownerId: args.actorId as OwnerId,
            resourceId: link.resourceId as ResourceId,
            linkId: linkId as LinkId,
            expectedPublicationId: link.currentPubId as PublicationId,
            targetVersionId: targetVersionId as VersionId,
            newPublicationId: newPubId,
            disclosureConfirmed: args.disclosureConfirmed,
          });

          if (!allowVersionRollback || !args.disclosureConfirmed) {
            assertErrEquals(out, { type: "disclosure_required" });
          } else if (res.deleted || res.ownerId !== args.actorId) {
            assertErrEquals(out, { type: "not_found" });
          } else if (link.revoked) {
            assertErrEquals(out, { type: "conflict", reason: "link_revoked" });
          } else {
            const blocked = deniedDeps(m, targetVersionId, res.ownerId);
            if (blocked.length > 0) {
              assertErrEquals(out, {
                type: "entitlement_denied",
                dependencyVersionIds: blocked,
              });
            } else {
              expect(out.isOk()).toBe(true);
              link.currentPubId = newPubId;
              m.publications.set(newPubId, {
                linkId,
                resourceId: link.resourceId,
                versionId: targetVersionId,
              });
            }
          }
          await assertInvariants(m, r);
        },
        toString: () => `Rollback(${JSON.stringify(args)})`,
      }));

    const revokeCmdArb = fc
      .record({
        linkIndex: fc.nat(5),
        actorId: fc.constantFrom(...OWNERS),
      })
      .map((args): fc.AsyncCommand<RefState, RealEnv> => ({
        check: (m) => m.links.size > 0,
        async run(m, r) {
          const entries = [...m.links.entries()];
          const entry = entries[args.linkIndex % entries.length];
          if (!entry) return;
          const [linkId, link] = entry;
          const res = m.resources.get(link.resourceId);
          if (!res) throw new Error(`Missing resource ${link.resourceId}`);

          const out = await r.writer.revokePublicLink(r.db, {
            ownerId: args.actorId as OwnerId,
            resourceId: link.resourceId as ResourceId,
            linkId: linkId as LinkId,
          });

          if (res.ownerId !== args.actorId) {
            assertErrEquals(out, { type: "not_found" });
          } else {
            expect(out.isOk()).toBe(true);
            if (out.isOk()) {
              expect(out.value.alreadyRevoked).toBe(link.revoked);
            }
            link.revoked = true;
          }
          await assertInvariants(m, r);
        },
        toString: () => `Revoke(${JSON.stringify(args)})`,
      }));

    const toggleDepCmdArb = fc
      .record({
        depId: fc.constantFrom(...DEP_IDS),
        actorId: fc.constantFrom(...OWNERS),
        enabled: fc.boolean(),
      })
      .map((args): fc.AsyncCommand<RefState, RealEnv> => ({
        check: () => true,
        async run(m, r) {
          const dep = m.deps.get(args.depId);
          if (!dep) throw new Error(`Missing dependency ${args.depId}`);
          const out = await r.writer.setDependencyRedistribution(r.db, {
            ownerId: args.actorId as OwnerId,
            dependencyVersionId: args.depId as DependencyVersionId,
            enabled: args.enabled,
          });

          if (dep.ownerId !== args.actorId) {
            assertErrEquals(out, { type: "not_found" });
          } else {
            expect(out.isOk()).toBe(true);
            dep.enabled = args.enabled;
          }
          await assertInvariants(m, r);
        },
        toString: () => `ToggleDep(${JSON.stringify(args)})`,
      }));

    const softDeleteCmdArb = fc
      .constantFrom(...RES_IDS)
      .map((resourceId): fc.AsyncCommand<RefState, RealEnv> => ({
        check: (m) => {
          const res = m.resources.get(resourceId);
          return res !== undefined && !res.deleted;
        },
        async run(m, r) {
          const res = m.resources.get(resourceId);
          if (!res) throw new Error(`Missing resource ${resourceId}`);
          await r.db
            .update(resources)
            .set({ deletedAt: new Date() })
            .where(eq(resources.id, resourceId));
          res.deleted = true;
          await assertInvariants(m, r);
        },
        toString: () => `SoftDelete(${resourceId})`,
      }));

    test("preserves entitlement, CAS, revocation permanence, and zero-orphan invariants across arbitrary sequences", async () => {
      const commandsArb = fc.commands(
        [
          saveCmdArb,
          createLinkCmdArb,
          updateNewestCmdArb,
          rollbackCmdArb,
          revokeCmdArb,
          toggleDepCmdArb,
          softDeleteCmdArb,
        ],
        { maxCommands: 25 },
      );

      const truncateSql = sql.raw(`
          TRUNCATE TABLE
            ${pub}.publications,
            ${pub}.public_links,
            ${pub}.version_dependency_refs,
            ${pub}.resource_versions,
            ${pub}.resources,
            ${ent}.dependency_versions
          CASCADE
        `);

      const handle = await createDb();
      try {
        const db = handle.db;
        await fc.assert(
          fc.asyncProperty(commandsArb, async (cmds) => {
            await db.execute(truncateSql);

            await db.insert(dependencyVersions).values([
              {
                id: "dep-b1",
                dependencyId: "dep-b",
                ownerId: "owner-b",
                redistributionEnabled: true,
              },
              {
                id: "dep-b2",
                dependencyId: "dep-b",
                ownerId: "owner-b",
                redistributionEnabled: false,
              },
              {
                id: "dep-a1",
                dependencyId: "dep-a",
                ownerId: "owner-a",
                redistributionEnabled: false,
              },
            ]);

            await db.insert(resources).values([
              {
                id: "res-b",
                ownerId: "owner-b",
                name: "Resource B",
                headVersionId: "res-b-v0",
              },
              {
                id: "res-a",
                ownerId: "owner-a",
                name: "Resource A",
                headVersionId: "res-a-v0",
              },
            ]);

            await db.insert(resourceVersions).values([
              {
                id: "res-b-v0",
                resourceId: "res-b",
                payload: {
                  title: "Resource B V0",
                  provenance: {
                    internalAuthorEmail: "b@example.com",
                    secretNotes: "s",
                  },
                },
                publicProjection: { title: "Resource B V0" },
              },
              {
                id: "res-a-v0",
                resourceId: "res-a",
                payload: {
                  title: "Resource A V0",
                  provenance: {
                    internalAuthorEmail: "a@example.com",
                    secretNotes: "s",
                  },
                },
                publicProjection: { title: "Resource A V0" },
              },
            ]);

            const refState: RefState = {
              seq: 0,
              deps: new Map([
                ["dep-b1", { ownerId: "owner-b", enabled: true }],
                ["dep-b2", { ownerId: "owner-b", enabled: false }],
                ["dep-a1", { ownerId: "owner-a", enabled: false }],
              ]),
              resources: new Map([
                [
                  "res-b",
                  {
                    ownerId: "owner-b",
                    headVersionId: "res-b-v0",
                    deleted: false,
                    versionIds: ["res-b-v0"],
                  },
                ],
                [
                  "res-a",
                  {
                    ownerId: "owner-a",
                    headVersionId: "res-a-v0",
                    deleted: false,
                    versionIds: ["res-a-v0"],
                  },
                ],
              ]),
              versions: new Map([
                ["res-b-v0", { resourceId: "res-b", title: "Resource B V0", depIds: [] }],
                ["res-a-v0", { resourceId: "res-a", title: "Resource A V0", depIds: [] }],
              ]),
              links: new Map(),
              publications: new Map(),
            };

            await fc.asyncModelRun(() => ({ model: refState, real: { db, writer, reader } }), cmds);
          }),
          { numRuns: fuzzRuns },
        );
      } finally {
        await handle.close();
      }
    }, 30_000);
  });
}
