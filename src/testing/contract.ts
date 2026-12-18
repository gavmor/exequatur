import { describe, expect, test } from "bun:test";
import { asc, eq, sql } from "drizzle-orm";
import type { ExequaturReader, PgViewerExecutor } from "../reader/index.js";
import type { ExequaturSchema } from "../schema/index.js";
import type {
  DependencyId,
  DependencyVersionId,
  LinkId,
  OwnerId,
  PublicationId,
  ResourceId,
  TokenHash,
  VersionId,
} from "../types.js";
import type { ExequaturWriter, PgDbOrTx } from "../writer/index.js";

export interface ContractSuitePayloadContext {
  readonly label: string;
  readonly privateSecret: string;
}

export interface ContractSuiteOptions<TPayload = unknown, TProjection = unknown> {
  /** Factory returning a fresh, migrated PostgreSQL/PGlite Drizzle instance per test. */
  createDb: () => Promise<PgDbOrTx & PgViewerExecutor>;
  /** Optional cleanup hook called after each test. */
  closeDb?: (db: PgDbOrTx & PgViewerExecutor) => Promise<void>;
  /** Configured writer under test. */
  writer: ExequaturWriter<TPayload, TProjection>;
  /** Configured reader under test. */
  reader: ExequaturReader<TProjection>;
  /** Optional schema override (defaults to `writer.schema`). */
  schema?: ExequaturSchema<TPayload, TProjection>;
  /** Set `true` when `writer` was created with `allowVersionRollback: true` (enables Case 7.12). */
  allowVersionRollback?: boolean;
  /** Optional fixture payload builder for host-specific `project()` verification. */
  makePayload?: (ctx: ContractSuitePayloadContext) => TPayload;
  /** Optional assertion verifying that private metadata was stripped from the projection. */
  assertProjectionSanitized?: (projection: TProjection, ctx: ContractSuitePayloadContext) => void;
  /** Optional host HTTP adapter to verify `404` / `Cache-Control: no-store` / uniform JSON body. */
  fetchPublicLink?: (db: PgDbOrTx & PgViewerExecutor, tokenHash: TokenHash) => Promise<Response>;
  /** Optional suite title. */
  suiteName?: string;
}

const owner = (s: string) => s as OwnerId;
const res = (s: string) => s as ResourceId;
const ver = (s: string) => s as VersionId;
const dep = (s: string) => s as DependencyId;
const depVer = (s: string) => s as DependencyVersionId;
const link = (s: string) => s as LinkId;
const pub = (s: string) => s as PublicationId;
const tok = (s: string) => s as TokenHash;

const OWNER_A = owner("owner-a");
const OWNER_B = owner("owner-b");
const OWNER_C = owner("owner-c");

function defaultMakePayload(ctx: ContractSuitePayloadContext): unknown {
  return {
    label: ctx.label,
    privateProvenance: ctx.privateSecret,
  };
}

function defaultAssertProjectionSanitized(
  projection: unknown,
  ctx: ContractSuitePayloadContext,
): void {
  const serialized = JSON.stringify(projection);
  expect(serialized).toContain(ctx.label);
  expect(serialized).not.toContain(ctx.privateSecret);
}

/**
 * Registers the reusable PGlite/domain contract suite (Cases 7.01–7.14).
 */
export function registerContractSuite<TPayload = unknown, TProjection = unknown>(
  opts: ContractSuiteOptions<TPayload, TProjection>,
): void {
  const schema = opts.schema ?? opts.writer.schema;
  const {
    dependencyVersions,
    publications,
    publicLinks,
    resources,
    resourceVersions,
    versionDependencyRefs,
  } = schema.tables;
  const makePayload = (opts.makePayload ?? defaultMakePayload) as (
    ctx: ContractSuitePayloadContext,
  ) => TPayload;
  const assertProjectionSanitized = (opts.assertProjectionSanitized ??
    defaultAssertProjectionSanitized) as (
    projection: TProjection,
    ctx: ContractSuitePayloadContext,
  ) => void;

  async function withDb(fn: (db: PgDbOrTx & PgViewerExecutor) => Promise<void>): Promise<void> {
    const db = await opts.createDb();
    try {
      await fn(db);
    } finally {
      if (opts.closeDb) {
        await opts.closeDb(db);
      }
    }
  }

  async function seedDependencyVersion(
    db: PgDbOrTx,
    input: {
      id: DependencyVersionId;
      dependencyId: DependencyId;
      ownerId: OwnerId;
      redistributionEnabled?: boolean;
    },
  ): Promise<void> {
    await db.insert(dependencyVersions).values({
      id: input.id,
      dependencyId: input.dependencyId,
      ownerId: input.ownerId,
      ...(input.redistributionEnabled !== undefined
        ? { redistributionEnabled: input.redistributionEnabled }
        : {}),
    });
  }

  async function seedResource(
    db: PgDbOrTx,
    input: { id: ResourceId; ownerId: OwnerId; name?: string },
  ): Promise<VersionId> {
    const initVersionId = ver(`${input.id}:init`);
    await db.insert(resources).values({
      id: input.id,
      ownerId: input.ownerId,
      name: input.name ?? input.id,
      headVersionId: initVersionId,
    });
    await db.insert(resourceVersions).values({
      id: initVersionId,
      resourceId: input.id,
      payload: makePayload({ label: "init", privateSecret: "init-secret" }),
      publicProjection: {} as TProjection,
    });
    return initVersionId;
  }

  async function softDeleteResource(db: PgDbOrTx, resourceId: ResourceId): Promise<void> {
    await db
      .update(resources)
      .set({ deletedAt: sql`now()` })
      .where(eq(resources.id, resourceId));
  }

  async function assertHttpNotFound(
    db: PgDbOrTx & PgViewerExecutor,
    tokenHash: TokenHash,
  ): Promise<void> {
    if (!opts.fetchPublicLink) {
      return;
    }
    const response = await opts.fetchPublicLink(db, tokenHash);
    expect(response.status).toBe(404);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const body = await response.json();
    expect(body).toEqual({ error: "not_found" });
  }

  describe(opts.suiteName ?? "@gavmor/exequatur contract suite (Cases 7.01–7.14)", () => {
    test("7.01: enabling dependency V1 leaves new V2 disabled by default", async () => {
      await withDb(async (db) => {
        await seedDependencyVersion(db, {
          id: depVer("dep-v1"),
          dependencyId: dep("dep-1"),
          ownerId: OWNER_B,
        });

        const enableV1 = await opts.writer.setDependencyRedistribution(db, {
          ownerId: OWNER_B,
          dependencyVersionId: depVer("dep-v1"),
          enabled: true,
        });
        expect(enableV1.isOk()).toBe(true);

        // Save V2 under the same dependencyId (defaults to redistributionEnabled = false)
        await seedDependencyVersion(db, {
          id: depVer("dep-v2"),
          dependencyId: dep("dep-1"),
          ownerId: OWNER_B,
        });

        const init1 = await seedResource(db, { id: res("res-1"), ownerId: OWNER_A });
        const saveRes1 = await opts.writer.saveVersion(db, {
          ownerId: OWNER_A,
          resourceId: res("res-1"),
          expectedHeadVersionId: init1,
          newVersionId: ver("res-1-v1"),
          payload: makePayload({ label: "uses-v1", privateSecret: "sec-1" }),
          dependencyVersionIds: [depVer("dep-v1")],
        });
        expect(saveRes1.isOk()).toBe(true);

        const init2 = await seedResource(db, { id: res("res-2"), ownerId: OWNER_A });
        const saveRes2 = await opts.writer.saveVersion(db, {
          ownerId: OWNER_A,
          resourceId: res("res-2"),
          expectedHeadVersionId: init2,
          newVersionId: ver("res-2-v1"),
          payload: makePayload({ label: "uses-v2", privateSecret: "sec-2" }),
          dependencyVersionIds: [depVer("dep-v2")],
        });
        expect(saveRes2.isOk()).toBe(true);

        const pubRes1 = await opts.writer.createPublicLink(db, {
          ownerId: OWNER_A,
          resourceId: res("res-1"),
          linkId: link("link-1"),
          publicationId: pub("pub-1"),
          tokenHash: tok("tok-1"),
          expectedHeadVersionId: ver("res-1-v1"),
        });
        expect(pubRes1.isOk()).toBe(true);

        const read1 = await opts.reader.getPublicProjection(db, tok("tok-1"));
        expect(read1).not.toBeNull();

        const pubRes2 = await opts.writer.createPublicLink(db, {
          ownerId: OWNER_A,
          resourceId: res("res-2"),
          linkId: link("link-2"),
          publicationId: pub("pub-2"),
          tokenHash: tok("tok-2"),
          expectedHeadVersionId: ver("res-2-v1"),
        });
        expect(pubRes2.isErr()).toBe(true);
        if (pubRes2.isErr()) {
          expect(pubRes2.error).toEqual({
            type: "entitlement_denied",
            dependencyVersionIds: [depVer("dep-v2")],
          });
        }
      });
    });

    test("7.02: publishing requires all third-party dependencies enabled; disabling either blocks reads", async () => {
      await withDb(async (db) => {
        await seedDependencyVersion(db, {
          id: depVer("dep-b1"),
          dependencyId: dep("dep-b"),
          ownerId: OWNER_B,
          redistributionEnabled: true,
        });
        await seedDependencyVersion(db, {
          id: depVer("dep-c1"),
          dependencyId: dep("dep-c"),
          ownerId: OWNER_C,
          redistributionEnabled: false,
        });

        const init = await seedResource(db, { id: res("res-1"), ownerId: OWNER_A });
        await opts.writer.saveVersion(db, {
          ownerId: OWNER_A,
          resourceId: res("res-1"),
          expectedHeadVersionId: init,
          newVersionId: ver("v1"),
          payload: makePayload({ label: "two-deps", privateSecret: "sec" }),
          dependencyVersionIds: [depVer("dep-b1"), depVer("dep-c1")],
        });

        const denied = await opts.writer.createPublicLink(db, {
          ownerId: OWNER_A,
          resourceId: res("res-1"),
          linkId: link("link-1"),
          publicationId: pub("pub-1"),
          tokenHash: tok("tok-1"),
          expectedHeadVersionId: ver("v1"),
        });
        expect(denied.isErr()).toBe(true);
        if (denied.isErr()) {
          expect(denied.error).toEqual({
            type: "entitlement_denied",
            dependencyVersionIds: [depVer("dep-c1")],
          });
        }

        // Enable second dependency -> publish succeeds
        await opts.writer.setDependencyRedistribution(db, {
          ownerId: OWNER_C,
          dependencyVersionId: depVer("dep-c1"),
          enabled: true,
        });

        const allowed = await opts.writer.createPublicLink(db, {
          ownerId: OWNER_A,
          resourceId: res("res-1"),
          linkId: link("link-1"),
          publicationId: pub("pub-1"),
          tokenHash: tok("tok-1"),
          expectedHeadVersionId: ver("v1"),
        });
        expect(allowed.isOk()).toBe(true);
        expect(await opts.reader.getPublicProjection(db, tok("tok-1"))).not.toBeNull();

        // Disable first dependency -> read blocked
        await opts.writer.setDependencyRedistribution(db, {
          ownerId: OWNER_B,
          dependencyVersionId: depVer("dep-b1"),
          enabled: false,
        });
        expect(await opts.reader.getPublicProjection(db, tok("tok-1"))).toBeNull();

        // Re-enable first, disable second -> read still blocked
        await opts.writer.setDependencyRedistribution(db, {
          ownerId: OWNER_B,
          dependencyVersionId: depVer("dep-b1"),
          enabled: true,
        });
        expect(await opts.reader.getPublicProjection(db, tok("tok-1"))).not.toBeNull();

        await opts.writer.setDependencyRedistribution(db, {
          ownerId: OWNER_C,
          dependencyVersionId: depVer("dep-c1"),
          enabled: false,
        });
        expect(await opts.reader.getPublicProjection(db, tok("tok-1"))).toBeNull();
      });
    });

    test("7.03: owner exemption applies only to author's own dependency, not third-party ones", async () => {
      await withDb(async (db) => {
        await seedDependencyVersion(db, {
          id: depVer("own-disabled"),
          dependencyId: dep("dep-own"),
          ownerId: OWNER_A,
          redistributionEnabled: false,
        });
        await seedDependencyVersion(db, {
          id: depVer("third-party-enabled"),
          dependencyId: dep("dep-third"),
          ownerId: OWNER_B,
          redistributionEnabled: true,
        });

        const init = await seedResource(db, { id: res("res-1"), ownerId: OWNER_A });
        await opts.writer.saveVersion(db, {
          ownerId: OWNER_A,
          resourceId: res("res-1"),
          expectedHeadVersionId: init,
          newVersionId: ver("v1"),
          payload: makePayload({ label: "mixed-owners", privateSecret: "sec" }),
          dependencyVersionIds: [depVer("own-disabled"), depVer("third-party-enabled")],
        });

        const published = await opts.writer.createPublicLink(db, {
          ownerId: OWNER_A,
          resourceId: res("res-1"),
          linkId: link("link-1"),
          publicationId: pub("pub-1"),
          tokenHash: tok("tok-1"),
          expectedHeadVersionId: ver("v1"),
        });
        expect(published.isOk()).toBe(true);
        expect(await opts.reader.getPublicProjection(db, tok("tok-1"))).not.toBeNull();

        await opts.writer.setDependencyRedistribution(db, {
          ownerId: OWNER_B,
          dependencyVersionId: depVer("third-party-enabled"),
          enabled: false,
        });
        expect(await opts.reader.getPublicProjection(db, tok("tok-1"))).toBeNull();
      });
    });

    test("7.04: dependency owner publishes/updates/reads with disabled dep while third-party link is blocked", async () => {
      await withDb(async (db) => {
        await seedDependencyVersion(db, {
          id: depVer("shared-dep"),
          dependencyId: dep("dep-shared"),
          ownerId: OWNER_A,
          redistributionEnabled: true,
        });

        // Third party (OWNER_B) publishes while enabled
        const initB = await seedResource(db, { id: res("res-b"), ownerId: OWNER_B });
        await opts.writer.saveVersion(db, {
          ownerId: OWNER_B,
          resourceId: res("res-b"),
          expectedHeadVersionId: initB,
          newVersionId: ver("b-v1"),
          payload: makePayload({ label: "third-party", privateSecret: "sec-b" }),
          dependencyVersionIds: [depVer("shared-dep")],
        });
        const pubB = await opts.writer.createPublicLink(db, {
          ownerId: OWNER_B,
          resourceId: res("res-b"),
          linkId: link("link-b"),
          publicationId: pub("pub-b1"),
          tokenHash: tok("tok-b"),
          expectedHeadVersionId: ver("b-v1"),
        });
        expect(pubB.isOk()).toBe(true);

        // OWNER_A disables redistribution on their own dependency
        await opts.writer.setDependencyRedistribution(db, {
          ownerId: OWNER_A,
          dependencyVersionId: depVer("shared-dep"),
          enabled: false,
        });

        // OWNER_A publishes, updates, and reads their own resource using their disabled dependency
        const initA = await seedResource(db, { id: res("res-a"), ownerId: OWNER_A });
        await opts.writer.saveVersion(db, {
          ownerId: OWNER_A,
          resourceId: res("res-a"),
          expectedHeadVersionId: initA,
          newVersionId: ver("a-v1"),
          payload: makePayload({ label: "owner-v1", privateSecret: "sec-a1" }),
          dependencyVersionIds: [depVer("shared-dep")],
        });
        const pubA1 = await opts.writer.createPublicLink(db, {
          ownerId: OWNER_A,
          resourceId: res("res-a"),
          linkId: link("link-a"),
          publicationId: pub("pub-a1"),
          tokenHash: tok("tok-a"),
          expectedHeadVersionId: ver("a-v1"),
        });
        expect(pubA1.isOk()).toBe(true);

        await opts.writer.saveVersion(db, {
          ownerId: OWNER_A,
          resourceId: res("res-a"),
          expectedHeadVersionId: ver("a-v1"),
          newVersionId: ver("a-v2"),
          payload: makePayload({ label: "owner-v2", privateSecret: "sec-a2" }),
          dependencyVersionIds: [depVer("shared-dep")],
        });
        const pubA2 = await opts.writer.updatePublicLinkToNewest(db, {
          ownerId: OWNER_A,
          resourceId: res("res-a"),
          linkId: link("link-a"),
          expectedPublicationId: pub("pub-a1"),
          expectedHeadVersionId: ver("a-v2"),
          newPublicationId: pub("pub-a2"),
        });
        expect(pubA2.isOk()).toBe(true);

        const ownerRead = await opts.reader.getPublicProjection(db, tok("tok-a"));
        expect(ownerRead).not.toBeNull();
        assertProjectionSanitized(ownerRead as TProjection, {
          label: "owner-v2",
          privateSecret: "sec-a2",
        });

        // Third-party link cannot be read while disabled
        expect(await opts.reader.getPublicProjection(db, tok("tok-b"))).toBeNull();
      });
    });

    test("7.05: resource with no dependencies is unaffected by unrelated entitlement toggles", async () => {
      await withDb(async (db) => {
        await seedDependencyVersion(db, {
          id: depVer("unrelated-dep"),
          dependencyId: dep("dep-u"),
          ownerId: OWNER_B,
          redistributionEnabled: true,
        });

        const init = await seedResource(db, { id: res("res-1"), ownerId: OWNER_A });
        await opts.writer.saveVersion(db, {
          ownerId: OWNER_A,
          resourceId: res("res-1"),
          expectedHeadVersionId: init,
          newVersionId: ver("v1"),
          payload: makePayload({ label: "no-deps", privateSecret: "sec" }),
          dependencyVersionIds: [],
        });

        const published = await opts.writer.createPublicLink(db, {
          ownerId: OWNER_A,
          resourceId: res("res-1"),
          linkId: link("link-1"),
          publicationId: pub("pub-1"),
          tokenHash: tok("tok-1"),
          expectedHeadVersionId: ver("v1"),
        });
        expect(published.isOk()).toBe(true);
        expect(await opts.reader.getPublicProjection(db, tok("tok-1"))).not.toBeNull();

        await opts.writer.setDependencyRedistribution(db, {
          ownerId: OWNER_B,
          dependencyVersionId: depVer("unrelated-dep"),
          enabled: false,
        });
        expect(await opts.reader.getPublicProjection(db, tok("tok-1"))).not.toBeNull();
      });
    });

    test("7.06: repeated dependency version references are deduplicated on save", async () => {
      await withDb(async (db) => {
        await seedDependencyVersion(db, {
          id: depVer("dep-v1"),
          dependencyId: dep("dep-1"),
          ownerId: OWNER_B,
          redistributionEnabled: true,
        });

        const init = await seedResource(db, { id: res("res-1"), ownerId: OWNER_A });
        const saved = await opts.writer.saveVersion(db, {
          ownerId: OWNER_A,
          resourceId: res("res-1"),
          expectedHeadVersionId: init,
          newVersionId: ver("v1"),
          payload: makePayload({ label: "dedup", privateSecret: "sec" }),
          dependencyVersionIds: [depVer("dep-v1"), depVer("dep-v1"), depVer("dep-v1")],
        });
        expect(saved.isOk()).toBe(true);

        const refs = await db
          .select()
          .from(versionDependencyRefs)
          .where(eq(versionDependencyRefs.versionId, ver("v1")));
        expect(refs).toEqual([{ versionId: ver("v1"), dependencyVersionId: depVer("dep-v1") }]);
      });
    });

    test("7.07: non-owner cannot change another owner's redistribution setting", async () => {
      await withDb(async (db) => {
        await seedDependencyVersion(db, {
          id: depVer("dep-v1"),
          dependencyId: dep("dep-1"),
          ownerId: OWNER_B,
          redistributionEnabled: false,
        });

        const refused = await opts.writer.setDependencyRedistribution(db, {
          ownerId: OWNER_A,
          dependencyVersionId: depVer("dep-v1"),
          enabled: true,
        });
        expect(refused.isErr()).toBe(true);
        if (refused.isErr()) {
          expect(refused.error).toEqual({ type: "not_found" });
        }

        const [row] = await db
          .select()
          .from(dependencyVersions)
          .where(eq(dependencyVersions.id, depVer("dep-v1")));
        expect(row?.redistributionEnabled).toBe(false);
      });
    });

    test("7.08: active link serves before disable, denies after disable, and resumes after re-enable without republishing", async () => {
      await withDb(async (db) => {
        await seedDependencyVersion(db, {
          id: depVer("dep-v1"),
          dependencyId: dep("dep-1"),
          ownerId: OWNER_B,
          redistributionEnabled: true,
        });

        const init = await seedResource(db, { id: res("res-1"), ownerId: OWNER_A });
        await opts.writer.saveVersion(db, {
          ownerId: OWNER_A,
          resourceId: res("res-1"),
          expectedHeadVersionId: init,
          newVersionId: ver("v1"),
          payload: makePayload({ label: "toggle-cycle", privateSecret: "sec" }),
          dependencyVersionIds: [depVer("dep-v1")],
        });
        await opts.writer.createPublicLink(db, {
          ownerId: OWNER_A,
          resourceId: res("res-1"),
          linkId: link("link-1"),
          publicationId: pub("pub-1"),
          tokenHash: tok("tok-1"),
          expectedHeadVersionId: ver("v1"),
        });

        const before = await opts.reader.getPublicProjection(db, tok("tok-1"));
        expect(before).not.toBeNull();

        await opts.writer.setDependencyRedistribution(db, {
          ownerId: OWNER_B,
          dependencyVersionId: depVer("dep-v1"),
          enabled: false,
        });
        expect(await opts.reader.getPublicProjection(db, tok("tok-1"))).toBeNull();
        await assertHttpNotFound(db, tok("tok-1"));

        await opts.writer.setDependencyRedistribution(db, {
          ownerId: OWNER_B,
          dependencyVersionId: depVer("dep-v1"),
          enabled: true,
        });
        const after = await opts.reader.getPublicProjection(db, tok("tok-1"));
        expect(after).toEqual(before);
      });
    });

    test("7.09: owner can revoke entitlement-blocked links and neither order revives a revoked link", async () => {
      await withDb(async (db) => {
        await seedDependencyVersion(db, {
          id: depVer("dep-v1"),
          dependencyId: dep("dep-1"),
          ownerId: OWNER_B,
          redistributionEnabled: true,
        });

        // Order A: revoke first, then toggle entitlement off and back on
        const initA = await seedResource(db, { id: res("res-a"), ownerId: OWNER_A });
        await opts.writer.saveVersion(db, {
          ownerId: OWNER_A,
          resourceId: res("res-a"),
          expectedHeadVersionId: initA,
          newVersionId: ver("va-1"),
          payload: makePayload({ label: "order-a", privateSecret: "sec-a" }),
          dependencyVersionIds: [depVer("dep-v1")],
        });
        await opts.writer.createPublicLink(db, {
          ownerId: OWNER_A,
          resourceId: res("res-a"),
          linkId: link("link-a"),
          publicationId: pub("pub-a"),
          tokenHash: tok("tok-a"),
          expectedHeadVersionId: ver("va-1"),
        });

        const revA = await opts.writer.revokePublicLink(db, {
          ownerId: OWNER_A,
          resourceId: res("res-a"),
          linkId: link("link-a"),
        });
        expect(revA.isOk()).toBe(true);

        await opts.writer.setDependencyRedistribution(db, {
          ownerId: OWNER_B,
          dependencyVersionId: depVer("dep-v1"),
          enabled: false,
        });
        await opts.writer.setDependencyRedistribution(db, {
          ownerId: OWNER_B,
          dependencyVersionId: depVer("dep-v1"),
          enabled: true,
        });
        expect(await opts.reader.getPublicProjection(db, tok("tok-a"))).toBeNull();
        await assertHttpNotFound(db, tok("tok-a"));

        // Order B: disable entitlement first, then revoke blocked link, then re-enable
        const initB = await seedResource(db, { id: res("res-b"), ownerId: OWNER_A });
        await opts.writer.saveVersion(db, {
          ownerId: OWNER_A,
          resourceId: res("res-b"),
          expectedHeadVersionId: initB,
          newVersionId: ver("vb-1"),
          payload: makePayload({ label: "order-b", privateSecret: "sec-b" }),
          dependencyVersionIds: [depVer("dep-v1")],
        });
        await opts.writer.createPublicLink(db, {
          ownerId: OWNER_A,
          resourceId: res("res-b"),
          linkId: link("link-b"),
          publicationId: pub("pub-b"),
          tokenHash: tok("tok-b"),
          expectedHeadVersionId: ver("vb-1"),
        });

        await opts.writer.setDependencyRedistribution(db, {
          ownerId: OWNER_B,
          dependencyVersionId: depVer("dep-v1"),
          enabled: false,
        });
        expect(await opts.reader.getPublicProjection(db, tok("tok-b"))).toBeNull();

        const revB = await opts.writer.revokePublicLink(db, {
          ownerId: OWNER_A,
          resourceId: res("res-b"),
          linkId: link("link-b"),
        });
        expect(revB.isOk()).toBe(true);
        if (revB.isOk()) {
          expect(revB.value.alreadyRevoked).toBe(false);
        }

        await opts.writer.setDependencyRedistribution(db, {
          ownerId: OWNER_B,
          dependencyVersionId: depVer("dep-v1"),
          enabled: true,
        });
        expect(await opts.reader.getPublicProjection(db, tok("tok-b"))).toBeNull();
        await assertHttpNotFound(db, tok("tok-b"));
      });
    });

    test("7.10: soft-deleted resource link remains denied even after dependency toggle off and on", async () => {
      await withDb(async (db) => {
        await seedDependencyVersion(db, {
          id: depVer("dep-v1"),
          dependencyId: dep("dep-1"),
          ownerId: OWNER_B,
          redistributionEnabled: true,
        });

        const init = await seedResource(db, { id: res("res-1"), ownerId: OWNER_A });
        await opts.writer.saveVersion(db, {
          ownerId: OWNER_A,
          resourceId: res("res-1"),
          expectedHeadVersionId: init,
          newVersionId: ver("v1"),
          payload: makePayload({ label: "to-delete", privateSecret: "sec" }),
          dependencyVersionIds: [depVer("dep-v1")],
        });
        await opts.writer.createPublicLink(db, {
          ownerId: OWNER_A,
          resourceId: res("res-1"),
          linkId: link("link-1"),
          publicationId: pub("pub-1"),
          tokenHash: tok("tok-1"),
          expectedHeadVersionId: ver("v1"),
        });

        await softDeleteResource(db, res("res-1"));

        await opts.writer.setDependencyRedistribution(db, {
          ownerId: OWNER_B,
          dependencyVersionId: depVer("dep-v1"),
          enabled: false,
        });
        await opts.writer.setDependencyRedistribution(db, {
          ownerId: OWNER_B,
          dependencyVersionId: depVer("dep-v1"),
          enabled: true,
        });

        expect(await opts.reader.getPublicProjection(db, tok("tok-1"))).toBeNull();
        await assertHttpNotFound(db, tok("tok-1"));
      });
    });

    test("7.11: updating active link to newest version with disabled dependency is refused and preserves prior snapshot", async () => {
      await withDb(async (db) => {
        await seedDependencyVersion(db, {
          id: depVer("dep-enabled"),
          dependencyId: dep("dep-1"),
          ownerId: OWNER_B,
          redistributionEnabled: true,
        });
        await seedDependencyVersion(db, {
          id: depVer("dep-disabled"),
          dependencyId: dep("dep-2"),
          ownerId: OWNER_C,
          redistributionEnabled: false,
        });

        const init = await seedResource(db, { id: res("res-1"), ownerId: OWNER_A });
        await opts.writer.saveVersion(db, {
          ownerId: OWNER_A,
          resourceId: res("res-1"),
          expectedHeadVersionId: init,
          newVersionId: ver("v1"),
          payload: makePayload({ label: "snap-v1", privateSecret: "sec-1" }),
          dependencyVersionIds: [depVer("dep-enabled")],
        });
        await opts.writer.createPublicLink(db, {
          ownerId: OWNER_A,
          resourceId: res("res-1"),
          linkId: link("link-1"),
          publicationId: pub("pub-1"),
          tokenHash: tok("tok-1"),
          expectedHeadVersionId: ver("v1"),
        });

        await opts.writer.saveVersion(db, {
          ownerId: OWNER_A,
          resourceId: res("res-1"),
          expectedHeadVersionId: ver("v1"),
          newVersionId: ver("v2"),
          payload: makePayload({ label: "snap-v2", privateSecret: "sec-2" }),
          dependencyVersionIds: [depVer("dep-disabled")],
        });

        const refused = await opts.writer.updatePublicLinkToNewest(db, {
          ownerId: OWNER_A,
          resourceId: res("res-1"),
          linkId: link("link-1"),
          expectedPublicationId: pub("pub-1"),
          expectedHeadVersionId: ver("v2"),
          newPublicationId: pub("pub-2"),
        });
        expect(refused.isErr()).toBe(true);
        if (refused.isErr()) {
          expect(refused.error).toEqual({
            type: "entitlement_denied",
            dependencyVersionIds: [depVer("dep-disabled")],
          });
        }

        // Prior snapshot still serves
        const read = await opts.reader.getPublicProjection(db, tok("tok-1"));
        expect(read).not.toBeNull();
        assertProjectionSanitized(read as TProjection, {
          label: "snap-v1",
          privateSecret: "sec-1",
        });

        // No publication row appended and pointer unchanged
        const pubRows = await db
          .select()
          .from(publications)
          .where(eq(publications.linkId, link("link-1")));
        expect(pubRows).toHaveLength(1);
        expect(pubRows[0]?.id).toBe(pub("pub-1"));

        const [linkRow] = await db
          .select()
          .from(publicLinks)
          .where(eq(publicLinks.id, link("link-1")));
        expect(linkRow?.currentPublicationId).toBe(pub("pub-1"));
      });
    });

    test("7.12: explicit rollback to older version with disabled dependency is refused with history unchanged", async () => {
      if (!opts.allowVersionRollback) {
        return;
      }

      await withDb(async (db) => {
        await seedDependencyVersion(db, {
          id: depVer("dep-old"),
          dependencyId: dep("dep-old"),
          ownerId: OWNER_B,
          redistributionEnabled: true,
        });

        const init = await seedResource(db, { id: res("res-1"), ownerId: OWNER_A });
        await opts.writer.saveVersion(db, {
          ownerId: OWNER_A,
          resourceId: res("res-1"),
          expectedHeadVersionId: init,
          newVersionId: ver("v1"),
          payload: makePayload({ label: "older-v1", privateSecret: "sec-1" }),
          dependencyVersionIds: [depVer("dep-old")],
        });
        await opts.writer.saveVersion(db, {
          ownerId: OWNER_A,
          resourceId: res("res-1"),
          expectedHeadVersionId: ver("v1"),
          newVersionId: ver("v2"),
          payload: makePayload({ label: "current-v2", privateSecret: "sec-2" }),
          dependencyVersionIds: [],
        });
        await opts.writer.createPublicLink(db, {
          ownerId: OWNER_A,
          resourceId: res("res-1"),
          linkId: link("link-1"),
          publicationId: pub("pub-1"),
          tokenHash: tok("tok-1"),
          expectedHeadVersionId: ver("v2"),
        });

        // Disable dependency pinned by older v1
        await opts.writer.setDependencyRedistribution(db, {
          ownerId: OWNER_B,
          dependencyVersionId: depVer("dep-old"),
          enabled: false,
        });

        const refused = await opts.writer.updatePublicLinkToVersion(db, {
          ownerId: OWNER_A,
          resourceId: res("res-1"),
          linkId: link("link-1"),
          expectedPublicationId: pub("pub-1"),
          targetVersionId: ver("v1"),
          newPublicationId: pub("pub-2"),
          disclosureConfirmed: true,
        });
        expect(refused.isErr()).toBe(true);
        if (refused.isErr()) {
          expect(refused.error).toEqual({
            type: "entitlement_denied",
            dependencyVersionIds: [depVer("dep-old")],
          });
        }

        const pubRows = await db
          .select()
          .from(publications)
          .where(eq(publications.linkId, link("link-1")));
        expect(pubRows).toHaveLength(1);
        expect(pubRows[0]?.id).toBe(pub("pub-1"));

        const read = await opts.reader.getPublicProjection(db, tok("tok-1"));
        expect(read).not.toBeNull();
        assertProjectionSanitized(read as TProjection, {
          label: "current-v2",
          privateSecret: "sec-2",
        });
      });
    });

    test("7.13: unknown token, revoked link, deleted resource, and entitlement-blocked link produce uniform denial", async () => {
      await withDb(async (db) => {
        await seedDependencyVersion(db, {
          id: depVer("dep-block"),
          dependencyId: dep("dep-block"),
          ownerId: OWNER_B,
          redistributionEnabled: true,
        });

        // 1. Revoked link
        const initRev = await seedResource(db, { id: res("res-revoked"), ownerId: OWNER_A });
        await opts.writer.saveVersion(db, {
          ownerId: OWNER_A,
          resourceId: res("res-revoked"),
          expectedHeadVersionId: initRev,
          newVersionId: ver("v-rev"),
          payload: makePayload({ label: "rev", privateSecret: "sec-rev" }),
          dependencyVersionIds: [],
        });
        await opts.writer.createPublicLink(db, {
          ownerId: OWNER_A,
          resourceId: res("res-revoked"),
          linkId: link("link-rev"),
          publicationId: pub("pub-rev"),
          tokenHash: tok("tok-rev"),
          expectedHeadVersionId: ver("v-rev"),
        });
        await opts.writer.revokePublicLink(db, {
          ownerId: OWNER_A,
          resourceId: res("res-revoked"),
          linkId: link("link-rev"),
        });

        // 2. Soft-deleted resource
        const initDel = await seedResource(db, { id: res("res-deleted"), ownerId: OWNER_A });
        await opts.writer.saveVersion(db, {
          ownerId: OWNER_A,
          resourceId: res("res-deleted"),
          expectedHeadVersionId: initDel,
          newVersionId: ver("v-del"),
          payload: makePayload({ label: "del", privateSecret: "sec-del" }),
          dependencyVersionIds: [],
        });
        await opts.writer.createPublicLink(db, {
          ownerId: OWNER_A,
          resourceId: res("res-deleted"),
          linkId: link("link-del"),
          publicationId: pub("pub-del"),
          tokenHash: tok("tok-del"),
          expectedHeadVersionId: ver("v-del"),
        });
        await softDeleteResource(db, res("res-deleted"));

        // 3. Entitlement-blocked link
        const initBlk = await seedResource(db, { id: res("res-blocked"), ownerId: OWNER_A });
        await opts.writer.saveVersion(db, {
          ownerId: OWNER_A,
          resourceId: res("res-blocked"),
          expectedHeadVersionId: initBlk,
          newVersionId: ver("v-blk"),
          payload: makePayload({ label: "blk", privateSecret: "sec-blk" }),
          dependencyVersionIds: [depVer("dep-block")],
        });
        await opts.writer.createPublicLink(db, {
          ownerId: OWNER_A,
          resourceId: res("res-blocked"),
          linkId: link("link-blk"),
          publicationId: pub("pub-blk"),
          tokenHash: tok("tok-blk"),
          expectedHeadVersionId: ver("v-blk"),
        });
        await opts.writer.setDependencyRedistribution(db, {
          ownerId: OWNER_B,
          dependencyVersionId: depVer("dep-block"),
          enabled: false,
        });

        const deniedTokens = [tok("tok-unknown"), tok("tok-rev"), tok("tok-del"), tok("tok-blk")];

        for (const tokenHash of deniedTokens) {
          expect(await opts.reader.getPublicProjection(db, tokenHash)).toBeNull();
          await assertHttpNotFound(db, tokenHash);
        }
      });
    });

    test("7.14: pins & projection persist atomically on success and roll back completely on injected failure", async () => {
      await withDb(async (db) => {
        await seedDependencyVersion(db, {
          id: depVer("dep-1"),
          dependencyId: dep("d-1"),
          ownerId: OWNER_B,
          redistributionEnabled: true,
        });
        await seedDependencyVersion(db, {
          id: depVer("dep-2"),
          dependencyId: dep("d-2"),
          ownerId: OWNER_C,
          redistributionEnabled: true,
        });

        const ctx: ContractSuitePayloadContext = {
          label: "atomic-ok",
          privateSecret: "top-secret-provenance-xyz",
        };
        const initOk = await seedResource(db, { id: res("res-ok"), ownerId: OWNER_A });
        const saved = await opts.writer.saveVersion(db, {
          ownerId: OWNER_A,
          resourceId: res("res-ok"),
          expectedHeadVersionId: initOk,
          newVersionId: ver("v-ok"),
          payload: makePayload(ctx),
          dependencyVersionIds: [depVer("dep-2"), depVer("dep-1")],
        });
        expect(saved.isOk()).toBe(true);

        const published = await opts.writer.createPublicLink(db, {
          ownerId: OWNER_A,
          resourceId: res("res-ok"),
          linkId: link("link-ok"),
          publicationId: pub("pub-ok"),
          tokenHash: tok("tok-ok"),
          expectedHeadVersionId: ver("v-ok"),
        });
        expect(published.isOk()).toBe(true);

        // Verify stored pins match submitted dependencies
        const storedRefs = await db
          .select({ dependencyVersionId: versionDependencyRefs.dependencyVersionId })
          .from(versionDependencyRefs)
          .where(eq(versionDependencyRefs.versionId, ver("v-ok")))
          .orderBy(asc(versionDependencyRefs.dependencyVersionId));
        expect(storedRefs.map((r) => r.dependencyVersionId)).toEqual([
          depVer("dep-1"),
          depVer("dep-2"),
        ]);

        // Verify projection excludes private metadata
        const projection = await opts.reader.getPublicProjection(db, tok("tok-ok"));
        expect(projection).not.toBeNull();
        assertProjectionSanitized(projection as TProjection, ctx);

        // Inject a failure after writes begin inside a composed transaction
        await expect(
          db.transaction(async (tx) => {
            const v2 = await opts.writer.saveVersion(tx, {
              ownerId: OWNER_A,
              resourceId: res("res-ok"),
              expectedHeadVersionId: ver("v-ok"),
              newVersionId: ver("v-fail"),
              payload: makePayload({ label: "should-rollback", privateSecret: "sec-fail" }),
              dependencyVersionIds: [depVer("dep-1")],
            });
            expect(v2.isOk()).toBe(true);

            const u2 = await opts.writer.updatePublicLinkToNewest(tx, {
              ownerId: OWNER_A,
              resourceId: res("res-ok"),
              linkId: link("link-ok"),
              expectedPublicationId: pub("pub-ok"),
              expectedHeadVersionId: ver("v-fail"),
              newPublicationId: pub("pub-fail"),
            });
            expect(u2.isOk()).toBe(true);

            throw new Error("injected mid-transaction failure");
          }),
        ).rejects.toThrow("injected mid-transaction failure");

        // Zero partial writes committed
        const failedVersions = await db
          .select()
          .from(resourceVersions)
          .where(eq(resourceVersions.id, ver("v-fail")));
        expect(failedVersions).toHaveLength(0);

        const failedRefs = await db
          .select()
          .from(versionDependencyRefs)
          .where(eq(versionDependencyRefs.versionId, ver("v-fail")));
        expect(failedRefs).toHaveLength(0);

        const allPubs = await db
          .select()
          .from(publications)
          .where(eq(publications.linkId, link("link-ok")));
        expect(allPubs.map((p) => p.id)).toEqual([pub("pub-ok")]);

        const [linkRow] = await db
          .select()
          .from(publicLinks)
          .where(eq(publicLinks.id, link("link-ok")));
        expect(linkRow?.currentPublicationId).toBe(pub("pub-ok"));

        // Public projection still reflects the original committed snapshot
        const afterFail = await opts.reader.getPublicProjection(db, tok("tok-ok"));
        expect(afterFail).toEqual(projection);
      });
    });
  });
}
