import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import { PostgresError } from "pg-error-enum";
import postgres from "postgres";
import { z } from "zod";

const pgDialect = new PgDialect();

import { createExequaturReader } from "../../src/reader/index.js";
import type { ExequaturSchema } from "../../src/schema/index.js";
import type {
  DependencyVersionId,
  LinkId,
  OwnerId,
  PublicationId,
  ResourceId,
  TokenHash,
  VersionId,
} from "../../src/types.js";
import { createExequaturWriter } from "../../src/writer/index.js";

export interface GatePayload {
  title: string;
  provenance: { internalAuthorEmail: string; secretNotes: string };
}

export const GateProjectionSchema = z.object({
  title: z.string(),
});

export type GateProjection = z.infer<typeof GateProjectionSchema>;

export interface PostgresSecurityGateOptions {
  /** Resolves connection URIs (e.g. from @testcontainers/postgresql or CI Postgres). */
  getConnectionInfo: () => {
    adminUrl: string;
    viewerUrl: string;
  };
  schema: ExequaturSchema<GatePayload, GateProjection>;
  /** Optional projection schema override (defaults to `GateProjectionSchema`). */
  projectionSchema?: z.ZodType<GateProjection>;
  /** Optional suite title. */
  suiteName?: string;
}

function getPgErrorCode(cause: unknown): string | undefined {
  if (cause !== null && typeof cause === "object") {
    if ("code" in cause && typeof cause.code === "string") {
      return cause.code;
    }
    if ("cause" in cause) {
      return getPgErrorCode(cause.cause);
    }
  }
  return undefined;
}

async function waitUntilBlocked(
  adminSql: postgres.Sql,
  blockedPid: number,
  isSettled: () => boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (isSettled()) {
      throw new Error(
        `Expected backend PID ${blockedPid} to block on a lock, but it settled early`,
      );
    }
    const rows = await adminSql`
      SELECT 1
      FROM pg_locks
      WHERE pid = ${blockedPid}
        AND NOT granted
      LIMIT 1
    `;
    if (rows.length > 0) {
      return;
    }
    await Bun.sleep(10);
  }
  throw new Error(
    `Timed out after ${timeoutMs}ms waiting for PID ${blockedPid} to block in pg_locks`,
  );
}

/**
 * Registers the real-PostgreSQL security gate suite (Cases 7.15–7.20):
 * role isolation, SECURITY DEFINER metadata & column grants, fail-closed
 * definer visibility, deferred composite FKs, multi-connection lock
 * interleavings, and statement-snapshot concurrency.
 */
export function registerPostgresSecurityGate(opts: PostgresSecurityGateOptions): void {
  const { schema } = opts;
  const { entitlementSchema: ent, publicationSchema: pub, definerRole, viewerRole } = schema.config;

  const projectionSchema = opts.projectionSchema ?? GateProjectionSchema;
  const writer = createExequaturWriter<GatePayload, GateProjection>({
    schema,
    projectionSchema,
  });
  const reader = createExequaturReader<GateProjection>({
    schema,
    projectionSchema,
  });

  describe(opts.suiteName ?? "@gavmor/exequatur Postgres security gate (Cases 7.15–7.20)", () => {
    let adminSql: postgres.Sql;
    let connA: postgres.Sql;
    let connB: postgres.Sql;
    let viewerSql: postgres.Sql;
    let viewerSnapshotSql: postgres.Sql;

    let adminDb: ReturnType<typeof drizzle>;
    let dbA: ReturnType<typeof drizzle>;
    let dbB: ReturnType<typeof drizzle>;
    let viewerDb: ReturnType<typeof drizzle>;

    let pidA: number;
    let pidB: number;

    beforeAll(async () => {
      const { adminUrl, viewerUrl } = opts.getConnectionInfo();

      adminSql = postgres(adminUrl, { max: 2 });
      connA = postgres(adminUrl, { max: 1 });
      connB = postgres(adminUrl, { max: 1 });
      viewerSql = postgres(viewerUrl, { max: 2 });
      viewerSnapshotSql = postgres(viewerUrl, { max: 1 });

      adminDb = drizzle(adminSql);
      dbA = drizzle(connA);
      dbB = drizzle(connB);
      viewerDb = drizzle(viewerSql);

      const [rowA] = await connA<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      const [rowB] = await connB<{ pid: number }[]>`SELECT pg_backend_pid() AS pid`;
      if (!rowA || !rowB) {
        throw new Error("Failed to read backend PIDs");
      }
      pidA = rowA.pid;
      pidB = rowB.pid;
    });

    afterAll(async () => {
      await Promise.all([
        adminSql.end({ timeout: 5 }),
        connA.end({ timeout: 5 }),
        connB.end({ timeout: 5 }),
        viewerSql.end({ timeout: 5 }),
        viewerSnapshotSql.end({ timeout: 5 }),
      ]);
    });

    beforeEach(async () => {
      await adminSql.unsafe(`
        TRUNCATE TABLE
          ${pub}.publications,
          ${pub}.public_links,
          ${pub}.version_dependency_refs,
          ${pub}.resource_versions,
          ${pub}.resources,
          ${ent}.dependency_versions
        CASCADE
      `);
    });

    async function seedBaseFixture(
      options: { redistributionEnabled?: boolean; linkActive?: boolean } = {},
    ) {
      const { redistributionEnabled = true, linkActive = true } = options;
      const { dependencyVersions, resources, resourceVersions, versionDependencyRefs } =
        schema.tables;

      await adminDb.insert(dependencyVersions).values({
        id: "dep-v1",
        dependencyId: "dep-1",
        ownerId: "owner-b",
        redistributionEnabled,
      });

      const payload: GatePayload = {
        title: "Public View",
        provenance: {
          internalAuthorEmail: "author@example.com",
          secretNotes: "do-not-leak",
        },
      };

      await adminDb.insert(resources).values({
        id: "res-1",
        ownerId: "owner-a",
        name: "Resource A",
        headVersionId: "res-1-v1",
      });

      await adminDb.insert(resourceVersions).values({
        id: "res-1-v1",
        resourceId: "res-1",
        payload,
        publicProjection: { title: payload.title },
      });

      await adminDb.insert(versionDependencyRefs).values({
        versionId: "res-1-v1",
        dependencyVersionId: "dep-v1",
      });

      if (linkActive) {
        const res = await writer.createPublicLink(adminDb, {
          ownerId: "owner-a" as OwnerId,
          resourceId: "res-1" as ResourceId,
          linkId: "link-1" as LinkId,
          publicationId: "pub-1" as PublicationId,
          tokenHash: "hash-1" as TokenHash,
          expectedHeadVersionId: "res-1-v1" as VersionId,
        });
        expect(res.isOk()).toBe(true);
      }
    }

    // -----------------------------------------------------------------------
    // 7.15: Role boundaries & zero bare-table access under public_viewer
    // -----------------------------------------------------------------------
    test("7.15: denies bare table reads (42501) and elevated memberships for public_viewer", async () => {
      await seedBaseFixture();

      const bareTables = [
        `${pub}.resource_versions`,
        `${pub}.resources`,
        `${pub}.public_links`,
        `${pub}.publications`,
        `${pub}.version_dependency_refs`,
        `${ent}.dependency_versions`,
      ];

      for (const table of bareTables) {
        let caught: unknown;
        try {
          await viewerSql.unsafe(`SELECT * FROM ${table} LIMIT 1`);
        } catch (err) {
          caught = err;
        }
        expect(getPgErrorCode(caught)).toBe(PostgresError.INSUFFICIENT_PRIVILEGE);
      }

      const [role] = await adminSql<
        {
          rolsuper: boolean;
          rolcreatedb: boolean;
          rolcreaterole: boolean;
          rolbypassrls: boolean;
          rolinherit: boolean;
          rolcanlogin: boolean;
        }[]
      >`
        SELECT rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolinherit, rolcanlogin
        FROM pg_roles
        WHERE rolname = ${viewerRole}
      `;
      expect(role).toEqual({
        rolsuper: false,
        rolcreatedb: false,
        rolcreaterole: false,
        rolbypassrls: false,
        rolinherit: false,
        rolcanlogin: true,
      });

      const memberships = await adminSql`
        SELECT r.rolname
        FROM pg_auth_members m
        JOIN pg_roles r ON r.oid = m.roleid
        WHERE m.member = (SELECT oid FROM pg_roles WHERE rolname = ${viewerRole})
      `;
      expect([...memberships]).toHaveLength(0);

      const projection = await reader.getPublicProjection(viewerDb, "hash-1" as TokenHash);
      expect(projection).toEqual({ title: "Public View" });
    });

    // -----------------------------------------------------------------------
    // 7.16: Definer audit, empty search_path, row_security=off, payload isolation
    // -----------------------------------------------------------------------
    test("7.16: audits definer owner, search_path, row_security=off, payload denial, and allowlisted projection", async () => {
      await seedBaseFixture();

      const [fn] = await adminSql<
        {
          owner: string;
          is_security_definer: boolean;
          volatility: string;
          config: string[] | null;
          definer_schema_create: boolean;
        }[]
      >`
        SELECT
          pg_get_userbyid(p.proowner) AS owner,
          p.prosecdef AS is_security_definer,
          p.provolatile::text AS volatility,
          p.proconfig AS config,
          has_schema_privilege(${definerRole}, ${pub}, 'CREATE') AS definer_schema_create
        FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = ${pub}
          AND p.proname = 'get_public_projection'
      `;

      expect(fn?.owner).toBe(definerRole);
      expect(fn?.is_security_definer).toBe(true);
      expect(fn?.volatility).toBe("s");
      expect(
        fn?.config?.some((entry) => entry === 'search_path=""' || entry === "search_path="),
      ).toBe(true);
      expect(fn?.config).toContain("row_security=off");
      expect(fn?.definer_schema_create).toBe(false);

      const [privs] = await adminSql<
        {
          can_read_payload: boolean;
          can_read_projection: boolean;
        }[]
      >`
        SELECT
          has_column_privilege(${definerRole}, ${`${pgDialect.escapeName(pub)}.resource_versions`}, 'payload', 'SELECT')
            AS can_read_payload,
          has_column_privilege(${definerRole}, ${`${pgDialect.escapeName(pub)}.resource_versions`}, 'public_projection', 'SELECT')
            AS can_read_projection
      `;
      expect(privs).toEqual({
        can_read_payload: false,
        can_read_projection: true,
      });

      const rawRows = await viewerSql.unsafe(
        `SELECT * FROM ${pgDialect.escapeName(pub)}.get_public_projection($1)`,
        ["hash-1"],
      );
      expect(rawRows).toHaveLength(1);
      expect(Object.keys(rawRows[0] ?? {})).toEqual(["public_projection"]);
      expect(rawRows[0]?.public_projection).toEqual({ title: "Public View" });
      expect(JSON.stringify(rawRows[0])).not.toContain("provenance");
      expect(JSON.stringify(rawRows[0])).not.toContain("do-not-leak");
      expect(JSON.stringify(rawRows[0])).not.toContain("res-1");
    });

    // -----------------------------------------------------------------------
    // 7.17: Complete reference visibility, dangling FK, & fail-closed RLS abort (42501)
    // -----------------------------------------------------------------------
    test("7.17: gives definer full ref visibility, fails closed (42501) if RLS is enabled on refs or entitlements, and blocks dangling FKs", async () => {
      await seedBaseFixture({ redistributionEnabled: true });

      const refsTable = `${pgDialect.escapeName(pub)}.version_dependency_refs`;
      const depsTable = `${pgDialect.escapeName(ent)}.dependency_versions`;

      // 1. Confirm RLS is off on both tables and definer holds column SELECT on refs
      const rlsRows = await adminSql<{ relname: string; relrowsecurity: boolean }[]>`
        SELECT c.relname, c.relrowsecurity
        FROM pg_class c
        JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE (n.nspname = ${pub} AND c.relname = 'version_dependency_refs')
           OR (n.nspname = ${ent} AND c.relname = 'dependency_versions')
      `;
      expect(rlsRows).toHaveLength(2);
      expect(rlsRows.every((r) => !r.relrowsecurity)).toBe(true);

      const [refPrivs] = await adminSql<
        {
          can_read_version_id: boolean;
          can_read_dep_id: boolean;
        }[]
      >`
        SELECT
          has_column_privilege(${definerRole}, ${refsTable}, 'version_id', 'SELECT')
            AS can_read_version_id,
          has_column_privilege(${definerRole}, ${refsTable}, 'dependency_version_id', 'SELECT')
            AS can_read_dep_id
      `;
      expect(refPrivs).toEqual({
        can_read_version_id: true,
        can_read_dep_id: true,
      });

      // 2. Normal FK prevents dangling references
      let fkErr: unknown;
      try {
        await adminSql.unsafe(
          `INSERT INTO ${refsTable} (version_id, dependency_version_id) VALUES ($1, $2)`,
          ["res-1-v1", "non-existent-dep"],
        );
      } catch (err) {
        fkErr = err;
      }
      expect(getPgErrorCode(fkErr)).toBe(PostgresError.FOREIGN_KEY_VIOLATION);

      // 3. Fault fixtures: enabling RLS on EITHER table aborts with 42501 under SET row_security = off
      for (const table of [refsTable, depsTable]) {
        try {
          await adminSql.unsafe(`ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY`);

          let caught: unknown;
          try {
            await reader.getPublicProjection(viewerDb, "hash-1" as TokenHash);
          } catch (err) {
            caught = err;
          }
          expect(getPgErrorCode(caught)).toBe(PostgresError.INSUFFICIENT_PRIVILEGE);
        } finally {
          await adminSql.unsafe(`ALTER TABLE ${table} DISABLE ROW LEVEL SECURITY`);
        }
      }

      // Clean recovery once RLS is disabled again
      expect(await reader.getPublicProjection(viewerDb, "hash-1" as TokenHash)).toEqual({
        title: "Public View",
      });
    });

    // -----------------------------------------------------------------------
    // 7.18: Deferred composite FKs (same-resource cross-link, cross-resource)
    // -----------------------------------------------------------------------
    test("7.18: rejects cross-link pointers at COMMIT and cross-resource publications (23503)", async () => {
      await seedBaseFixture();

      // Second link on the SAME resource (res-1)
      const secondLink = await writer.createPublicLink(adminDb, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-1" as ResourceId,
        linkId: "link-2" as LinkId,
        publicationId: "pub-2" as PublicationId,
        tokenHash: "hash-2" as TokenHash,
        expectedHeadVersionId: "res-1-v1" as VersionId,
      });
      expect(secondLink.isOk()).toBe(true);

      // Second resource (res-2) with its own link & publication
      await adminDb.insert(schema.tables.resources).values({
        id: "res-2",
        ownerId: "owner-a",
        name: "Resource B",
        headVersionId: "res-2-v1",
      });
      await adminDb.insert(schema.tables.resourceVersions).values({
        id: "res-2-v1",
        resourceId: "res-2",
        payload: {
          title: "Other",
          provenance: { internalAuthorEmail: "author@example.com", secretNotes: "x" },
        },
        publicProjection: { title: "Other" },
      });
      const otherLink = await writer.createPublicLink(adminDb, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-2" as ResourceId,
        linkId: "link-other" as LinkId,
        publicationId: "pub-other" as PublicationId,
        tokenHash: "hash-other" as TokenHash,
        expectedHeadVersionId: "res-2-v1" as VersionId,
      });
      expect(otherLink.isOk()).toBe(true);

      // A. Same-resource cross-link pointer: UPDATE succeeds in-txn, COMMIT fails with 23503
      let sameResourceUpdateRan = false;
      let sameResourceErr: unknown;
      try {
        await adminSql.begin(async (tx) => {
          await tx.unsafe(
            `UPDATE ${pub}.public_links SET current_publication_id = 'pub-2' WHERE id = 'link-1'`,
          );
          sameResourceUpdateRan = true;
        });
      } catch (err) {
        sameResourceErr = err;
      }
      expect(sameResourceUpdateRan).toBe(true);
      expect(getPgErrorCode(sameResourceErr)).toBe(PostgresError.FOREIGN_KEY_VIOLATION);

      // B. Different-resource cross-link pointer: UPDATE succeeds in-txn, COMMIT fails with 23503
      let diffResourceUpdateRan = false;
      let diffResourceErr: unknown;
      try {
        await adminSql.begin(async (tx) => {
          await tx.unsafe(
            `UPDATE ${pub}.public_links SET current_publication_id = 'pub-other' WHERE id = 'link-1'`,
          );
          diffResourceUpdateRan = true;
        });
      } catch (err) {
        diffResourceErr = err;
      }
      expect(diffResourceUpdateRan).toBe(true);
      expect(getPgErrorCode(diffResourceErr)).toBe(PostgresError.FOREIGN_KEY_VIOLATION);

      // C. Cross-resource publication insert: immediate FK failure (23503)
      let crossResourcePubErr: unknown;
      try {
        await adminSql.unsafe(`
          INSERT INTO ${pub}.publications (id, link_id, resource_id, version_id)
          VALUES ('pub-bad', 'link-1', 'res-1', 'res-2-v1')
        `);
      } catch (err) {
        crossResourcePubErr = err;
      }
      expect(getPgErrorCode(crossResourcePubErr)).toBe(PostgresError.FOREIGN_KEY_VIOLATION);
    });

    // -----------------------------------------------------------------------
    // 7.19: Multi-connection publish & update vs. disable in both lock orders
    // -----------------------------------------------------------------------
    test("7.19a: serializes createPublicLink vs. disable in both commit orders", async () => {
      // Order 1: Disable commits first -> createPublicLink unblocks and fails with entitlement_denied
      await seedBaseFixture({ redistributionEnabled: true, linkActive: false });

      let pubPromise!: ReturnType<typeof writer.createPublicLink>;
      let pubSettled = false;

      await dbB.transaction(async (txB) => {
        const disabled = await writer.setDependencyRedistribution(txB, {
          ownerId: "owner-b" as OwnerId,
          dependencyVersionId: "dep-v1" as DependencyVersionId,
          enabled: false,
        });
        expect(disabled.isOk()).toBe(true);

        // txB holds FOR UPDATE on dep-v1; connA must block on FOR SHARE
        pubPromise = writer.createPublicLink(dbA, {
          ownerId: "owner-a" as OwnerId,
          resourceId: "res-1" as ResourceId,
          linkId: "link-1" as LinkId,
          publicationId: "pub-1" as PublicationId,
          tokenHash: "hash-1" as TokenHash,
          expectedHeadVersionId: "res-1-v1" as VersionId,
        });
        void pubPromise.then(() => {
          pubSettled = true;
        });

        await waitUntilBlocked(adminSql, pidA, () => pubSettled);
      });

      const pubResult = await pubPromise;
      expect(pubResult.isErr()).toBe(true);
      if (pubResult.isErr()) {
        expect(pubResult.error).toEqual({
          type: "entitlement_denied",
          dependencyVersionIds: ["dep-v1" as DependencyVersionId],
        });
      }
      expect(await adminDb.select().from(schema.tables.publicLinks)).toHaveLength(0);
      expect(await adminDb.select().from(schema.tables.publications)).toHaveLength(0);

      // Order 2: createPublicLink commits first -> disable commits next -> subsequent read is denied
      await adminSql.unsafe(
        `UPDATE ${ent}.dependency_versions SET redistribution_enabled = TRUE WHERE id = 'dep-v1'`,
      );

      let disablePromise!: ReturnType<typeof writer.setDependencyRedistribution>;
      let disableSettled = false;

      await dbA.transaction(async (txA) => {
        const created = await writer.createPublicLink(txA, {
          ownerId: "owner-a" as OwnerId,
          resourceId: "res-1" as ResourceId,
          linkId: "link-1" as LinkId,
          publicationId: "pub-1" as PublicationId,
          tokenHash: "hash-1" as TokenHash,
          expectedHeadVersionId: "res-1-v1" as VersionId,
        });
        expect(created.isOk()).toBe(true);

        // txA holds FOR SHARE on dep-v1; connB must block on FOR UPDATE
        disablePromise = writer.setDependencyRedistribution(dbB, {
          ownerId: "owner-b" as OwnerId,
          dependencyVersionId: "dep-v1" as DependencyVersionId,
          enabled: false,
        });
        void disablePromise.then(() => {
          disableSettled = true;
        });

        await waitUntilBlocked(adminSql, pidB, () => disableSettled);
      });

      const disableResult = await disablePromise;
      expect(disableResult.isOk()).toBe(true);
      expect(await reader.getPublicProjection(viewerDb, "hash-1" as TokenHash)).toBeNull();
    });

    test("7.19b: serializes updatePublicLinkToNewest vs. disable in both commit orders", async () => {
      // Seed res-1 with v1 (no deps) published on link-1, and v2 pinning dep-v1
      await adminDb.insert(schema.tables.dependencyVersions).values({
        id: "dep-v1",
        dependencyId: "dep-1",
        ownerId: "owner-b",
        redistributionEnabled: true,
      });
      await adminDb.insert(schema.tables.resources).values({
        id: "res-1",
        ownerId: "owner-a",
        name: "Resource A",
        headVersionId: "res-1-v1",
      });
      await adminDb.insert(schema.tables.resourceVersions).values({
        id: "res-1-v1",
        resourceId: "res-1",
        payload: {
          title: "V1",
          provenance: { internalAuthorEmail: "author@example.com", secretNotes: "x" },
        },
        publicProjection: { title: "V1" },
      });
      await writer.createPublicLink(adminDb, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-1" as ResourceId,
        linkId: "link-1" as LinkId,
        publicationId: "pub-1" as PublicationId,
        tokenHash: "hash-1" as TokenHash,
        expectedHeadVersionId: "res-1-v1" as VersionId,
      });
      await writer.saveVersion(adminDb, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-1" as ResourceId,
        expectedHeadVersionId: "res-1-v1" as VersionId,
        newVersionId: "res-1-v2" as VersionId,
        payload: {
          title: "V2",
          provenance: { internalAuthorEmail: "author@example.com", secretNotes: "y" },
        },
        dependencyVersionIds: ["dep-v1" as DependencyVersionId],
      });

      // Order 1: Disable commits first -> update fails; link stays on pub-1 (V1)
      let updatePromise!: ReturnType<typeof writer.updatePublicLinkToNewest>;
      let updateSettled = false;

      await dbB.transaction(async (txB) => {
        await writer.setDependencyRedistribution(txB, {
          ownerId: "owner-b" as OwnerId,
          dependencyVersionId: "dep-v1" as DependencyVersionId,
          enabled: false,
        });

        updatePromise = writer.updatePublicLinkToNewest(dbA, {
          ownerId: "owner-a" as OwnerId,
          resourceId: "res-1" as ResourceId,
          linkId: "link-1" as LinkId,
          expectedPublicationId: "pub-1" as PublicationId,
          expectedHeadVersionId: "res-1-v2" as VersionId,
          newPublicationId: "pub-2" as PublicationId,
        });
        void updatePromise.then(() => {
          updateSettled = true;
        });

        await waitUntilBlocked(adminSql, pidA, () => updateSettled);
      });

      const updateRes = await updatePromise;
      expect(updateRes.isErr()).toBe(true);
      if (updateRes.isErr()) {
        expect(updateRes.error).toEqual({
          type: "entitlement_denied",
          dependencyVersionIds: ["dep-v1" as DependencyVersionId],
        });
      }
      const pubRows = await adminDb
        .select()
        .from(schema.tables.publications)
        .where(eq(schema.tables.publications.linkId, "link-1"));
      expect(pubRows.map((p) => p.id)).toEqual(["pub-1"]);
      expect(await reader.getPublicProjection(viewerDb, "hash-1" as TokenHash)).toEqual({
        title: "V1",
      });

      // Order 2: Update commits first -> disable commits next -> subsequent read is denied
      await adminSql.unsafe(
        `UPDATE ${ent}.dependency_versions SET redistribution_enabled = TRUE WHERE id = 'dep-v1'`,
      );

      let disablePromise!: ReturnType<typeof writer.setDependencyRedistribution>;
      let disableSettled = false;

      await dbA.transaction(async (txA) => {
        const updated = await writer.updatePublicLinkToNewest(txA, {
          ownerId: "owner-a" as OwnerId,
          resourceId: "res-1" as ResourceId,
          linkId: "link-1" as LinkId,
          expectedPublicationId: "pub-1" as PublicationId,
          expectedHeadVersionId: "res-1-v2" as VersionId,
          newPublicationId: "pub-2" as PublicationId,
        });
        expect(updated.isOk()).toBe(true);

        disablePromise = writer.setDependencyRedistribution(dbB, {
          ownerId: "owner-b" as OwnerId,
          dependencyVersionId: "dep-v1" as DependencyVersionId,
          enabled: false,
        });
        void disablePromise.then(() => {
          disableSettled = true;
        });

        await waitUntilBlocked(adminSql, pidB, () => disableSettled);
      });

      expect((await disablePromise).isOk()).toBe(true);
      expect(await reader.getPublicProjection(viewerDb, "hash-1" as TokenHash)).toBeNull();
    });

    // -----------------------------------------------------------------------
    // 7.20: Read statement snapshot boundary vs. disable & unpublish
    // -----------------------------------------------------------------------
    test("7.20: lets a pre-commit snapshot finish while denying any fresh read after disable or revoke", async () => {
      // Part A: Entitlement disable
      await seedBaseFixture({ redistributionEnabled: true });

      await viewerSnapshotSql.begin(
        "ISOLATION LEVEL REPEATABLE READ READ ONLY",
        async (txViewer) => {
          // First statement freezes the transaction snapshot before disable commits
          await txViewer`SELECT 1`;

          const disabled = await writer.setDependencyRedistribution(dbA, {
            ownerId: "owner-b" as OwnerId,
            dependencyVersionId: "dep-v1" as DependencyVersionId,
            enabled: false,
          });
          expect(disabled.isOk()).toBe(true);

          // Pre-commit snapshot still completes
          const snapshotRows = await txViewer.unsafe(
            `SELECT public_projection FROM ${pub}.get_public_projection($1)`,
            ["hash-1"],
          );
          expect(snapshotRows[0]?.public_projection).toEqual({
            title: "Public View",
          });
        },
      );

      // Fresh read after commit returns zero rows
      expect(await reader.getPublicProjection(viewerDb, "hash-1" as TokenHash)).toBeNull();

      // Part B: Unpublish (revoke)
      await writer.setDependencyRedistribution(dbA, {
        ownerId: "owner-b" as OwnerId,
        dependencyVersionId: "dep-v1" as DependencyVersionId,
        enabled: true,
      });

      await viewerSnapshotSql.begin(
        "ISOLATION LEVEL REPEATABLE READ READ ONLY",
        async (txViewer) => {
          await txViewer`SELECT 1`;

          const revoked = await writer.revokePublicLink(dbA, {
            ownerId: "owner-a" as OwnerId,
            resourceId: "res-1" as ResourceId,
            linkId: "link-1" as LinkId,
          });
          expect(revoked.isOk()).toBe(true);

          const snapshotRows = await txViewer.unsafe(
            `SELECT public_projection FROM ${pub}.get_public_projection($1)`,
            ["hash-1"],
          );
          expect(snapshotRows[0]?.public_projection).toEqual({
            title: "Public View",
          });
        },
      );

      expect(await reader.getPublicProjection(viewerDb, "hash-1" as TokenHash)).toBeNull();
    });
  });
}
