import { describe, expect, test } from "bun:test";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import { createExequaturReader } from "../reader/index.js";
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
import { createExequaturWriter, type PgDbOrTx } from "../writer/index.js";

export interface PostgresSecurityGateOptions<TPayload = unknown, TProjection = unknown> {
  /** PostgreSQL admin connection string (or lazy getter for Testcontainers `beforeAll`). */
  adminUrl: string | (() => string);
  /** PostgreSQL least-privilege `public_viewer` connection string (or lazy getter). */
  viewerUrl: string | (() => string);
  /** Schema instance produced by `createExequaturSchema()`. */
  schema: ExequaturSchema<TPayload, TProjection>;
  /** Optional suite title. */
  suiteName?: string;
}

interface TestPayload {
  label: string;
  privateSecret: string;
}

interface TestProjection {
  label: string;
}

const owner = (s: string) => s as OwnerId;
const res = (s: string) => s as ResourceId;
const ver = (s: string) => s as VersionId;
const dep = (s: string) => s as DependencyId;
const depVer = (s: string) => s as DependencyVersionId;
const link = (s: string) => s as LinkId;
const pub = (s: string) => s as PublicationId;
const tok = (s: string) => s as TokenHash;

function resolveUrl(urlOrGetter: string | (() => string)): string {
  return typeof urlOrGetter === "function" ? urlOrGetter() : urlOrGetter;
}

function getPgErrorCode(error: unknown): string | undefined {
  if (error !== null && typeof error === "object") {
    if ("code" in error && typeof (error as { code: unknown }).code === "string") {
      return (error as { code: string }).code;
    }
    if ("cause" in error) {
      return getPgErrorCode((error as { cause: unknown }).cause);
    }
  }
  return undefined;
}

function deferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((resFn, rejFn) => {
    resolve = resFn;
    reject = rejFn;
  });
  return { promise, resolve, reject };
}

async function waitUntilLockWaiting(
  observerSql: postgres.Sql,
  targetPid: number,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const rows = await observerSql<{ wait_event_type: string | null }[]>`
      SELECT wait_event_type
      FROM pg_stat_activity
      WHERE pid = ${targetPid}
    `;
    if (rows[0]?.wait_event_type === "Lock") {
      return;
    }
    await Bun.sleep(15);
  }
  throw new Error(`Timed out waiting for backend pid ${targetPid} to block on Lock`);
}

/**
 * Registers the real-PostgreSQL security gate suite (Cases 7.15–7.20):
 * role isolation, SECURITY DEFINER metadata & column grants, fail-closed
 * definer visibility, deferred composite FKs, multi-connection lock
 * interleavings, and statement-snapshot concurrency.
 */
export function registerPostgresSecurityGate<TPayload = unknown, TProjection = unknown>(
  opts: PostgresSecurityGateOptions<TPayload, TProjection>,
): void {
  const schema = opts.schema as unknown as ExequaturSchema<TestPayload, TestProjection>;
  const {
    entitlementSchema: ent,
    publicationSchema: pubSchema,
    definerRole,
    viewerRole,
  } = schema.config;
  const { dependencyVersions, publications, publicLinks, resources, resourceVersions } =
    schema.tables;

  const writer = createExequaturWriter<TestPayload, TestProjection>({
    schema,
    project: (payload) => ({ label: payload.label }),
  });
  const reader = createExequaturReader<TestProjection>(schema);

  async function seedResource(
    db: PgDbOrTx,
    input: { id: ResourceId; ownerId: OwnerId },
  ): Promise<VersionId> {
    const initVersionId = ver(`${input.id}:init`);
    await db.insert(resources).values({
      id: input.id,
      ownerId: input.ownerId,
      name: input.id,
      headVersionId: initVersionId,
    });
    await db.insert(resourceVersions).values({
      id: initVersionId,
      resourceId: input.id,
      payload: { label: "init", privateSecret: "init-secret" },
      publicProjection: { label: "init" },
    });
    return initVersionId;
  }

  async function truncateAll(adminSql: postgres.Sql): Promise<void> {
    await adminSql.unsafe(`
      TRUNCATE TABLE
        ${pubSchema}.publications,
        ${pubSchema}.public_links,
        ${pubSchema}.version_dependency_refs,
        ${pubSchema}.resource_versions,
        ${pubSchema}.resources,
        ${ent}.dependency_versions
      CASCADE
    `);
  }

  async function withClients(
    fn: (clients: {
      adminSql: postgres.Sql;
      viewerSql: postgres.Sql;
      adminDb: ReturnType<typeof drizzle>;
      viewerDb: ReturnType<typeof drizzle>;
    }) => Promise<void>,
  ): Promise<void> {
    const adminSql = postgres(resolveUrl(opts.adminUrl), { max: 4 });
    const viewerSql = postgres(resolveUrl(opts.viewerUrl), { max: 4 });
    try {
      await truncateAll(adminSql);
      const adminDb = drizzle(adminSql);
      const viewerDb = drizzle(viewerSql);
      await fn({ adminSql, viewerSql, adminDb, viewerDb });
    } finally {
      await viewerSql.end({ timeout: 5 });
      await adminSql.end({ timeout: 5 });
    }
  }

  describe(opts.suiteName ?? "@gavmor/exequatur Postgres security gate (Cases 7.15–7.20)", () => {
    test("7.15: public_viewer gets 42501 on bare table reads, has no elevated roles, and can execute capability function", async () => {
      await withClients(async ({ adminSql, viewerSql, adminDb, viewerDb }) => {
        const init = await seedResource(adminDb, { id: res("res-1"), ownerId: owner("owner-a") });
        await writer.saveVersion(adminDb, {
          ownerId: owner("owner-a"),
          resourceId: res("res-1"),
          expectedHeadVersionId: init,
          newVersionId: ver("v1"),
          payload: { label: "public-ok", privateSecret: "secret-715" },
          dependencyVersionIds: [],
        });
        await writer.createPublicLink(adminDb, {
          ownerId: owner("owner-a"),
          resourceId: res("res-1"),
          linkId: link("link-1"),
          publicationId: pub("pub-1"),
          tokenHash: tok("tok-715"),
          expectedHeadVersionId: ver("v1"),
        });

        const protectedTables = [
          `${pubSchema}.resource_versions`,
          `${pubSchema}.resources`,
          `${pubSchema}.public_links`,
          `${pubSchema}.publications`,
          `${pubSchema}.version_dependency_refs`,
          `${ent}.dependency_versions`,
        ];

        for (const table of protectedTables) {
          let caught: unknown;
          try {
            await viewerSql.unsafe(`SELECT 1 FROM ${table} LIMIT 1`);
          } catch (error) {
            caught = error;
          }
          expect(getPgErrorCode(caught)).toBe("42501");
        }

        const [roleInfo] = await adminSql<
          {
            rolsuper: boolean;
            rolbypassrls: boolean;
            rolcreaterole: boolean;
            rolcreatedb: boolean;
            rolinherit: boolean;
          }[]
        >`
          SELECT rolsuper, rolbypassrls, rolcreaterole, rolcreatedb, rolinherit
          FROM pg_roles
          WHERE rolname = ${viewerRole}
        `;
        expect(roleInfo).toEqual({
          rolsuper: false,
          rolbypassrls: false,
          rolcreaterole: false,
          rolcreatedb: false,
          rolinherit: false,
        });

        const memberships = await adminSql<{ granted_role: string }[]>`
          SELECT r.rolname AS granted_role
          FROM pg_auth_members m
          JOIN pg_roles r ON r.oid = m.roleid
          JOIN pg_roles member ON member.oid = m.member
          WHERE member.rolname = ${viewerRole}
        `;
        expect([...memberships]).toEqual([]);

        const projection = await reader.getPublicProjection(viewerDb, tok("tok-715"));
        expect(projection).toEqual({ label: "public-ok" });
      });
    });

    test("7.16: get_public_projection owner, empty search_path, definer column grants, and allowlisted output", async () => {
      await withClients(async ({ adminSql, viewerSql, adminDb }) => {
        const [proc] = await adminSql<
          {
            owner_name: string;
            prosecdef: boolean;
            proconfig: string[] | null;
          }[]
        >`
          SELECT
            pg_get_userbyid(p.proowner) AS owner_name,
            p.prosecdef,
            p.proconfig
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = ${pubSchema}
            AND p.proname = 'get_public_projection'
        `;
        expect(proc?.owner_name).toBe(definerRole);
        expect(proc?.prosecdef).toBe(true);
        expect(
          proc?.proconfig?.some((entry) => entry === "search_path=" || entry === 'search_path=""'),
        ).toBe(true);

        const [privs] = await adminSql<
          { can_read_payload: boolean; can_read_projection: boolean }[]
        >`
          SELECT
            has_column_privilege(${definerRole}, ${`${pubSchema}.resource_versions`}, 'payload', 'SELECT') AS can_read_payload,
            has_column_privilege(${definerRole}, ${`${pubSchema}.resource_versions`}, 'public_projection', 'SELECT') AS can_read_projection
        `;
        expect(privs).toEqual({
          can_read_payload: false,
          can_read_projection: true,
        });

        const init = await seedResource(adminDb, {
          id: res("res-716"),
          ownerId: owner("owner-a"),
        });
        await writer.saveVersion(adminDb, {
          ownerId: owner("owner-a"),
          resourceId: res("res-716"),
          expectedHeadVersionId: init,
          newVersionId: ver("v-716"),
          payload: { label: "allowlisted-only", privateSecret: "never-leak-716" },
          dependencyVersionIds: [],
        });
        await writer.createPublicLink(adminDb, {
          ownerId: owner("owner-a"),
          resourceId: res("res-716"),
          linkId: link("link-716"),
          publicationId: pub("pub-716"),
          tokenHash: tok("tok-716"),
          expectedHeadVersionId: ver("v-716"),
        });

        const rawRows = await viewerSql.unsafe(
          `SELECT * FROM ${pubSchema}.get_public_projection($1)`,
          [tok("tok-716")],
        );
        expect(rawRows).toHaveLength(1);
        expect(Object.keys(rawRows[0] ?? {})).toEqual(["public_projection"]);
        expect(rawRows[0]?.public_projection).toEqual({ label: "allowlisted-only" });
        expect(JSON.stringify(rawRows[0])).not.toContain("never-leak-716");
        expect(JSON.stringify(rawRows[0])).not.toContain("res-716");
        expect(JSON.stringify(rawRows[0])).not.toContain("v-716");
      });
    });

    test("7.17: definer sees complete reference set; invisible entitlement row fails closed; FK prevents dangling refs", async () => {
      await withClients(async ({ adminSql, adminDb, viewerDb }) => {
        await adminDb.insert(dependencyVersions).values({
          id: depVer("dep-717"),
          dependencyId: dep("d-717"),
          ownerId: owner("owner-b"),
          redistributionEnabled: true,
        });

        const init = await seedResource(adminDb, {
          id: res("res-717"),
          ownerId: owner("owner-a"),
        });
        await writer.saveVersion(adminDb, {
          ownerId: owner("owner-a"),
          resourceId: res("res-717"),
          expectedHeadVersionId: init,
          newVersionId: ver("v-717"),
          payload: { label: "fail-closed", privateSecret: "sec-717" },
          dependencyVersionIds: [depVer("dep-717")],
        });
        await writer.createPublicLink(adminDb, {
          ownerId: owner("owner-a"),
          resourceId: res("res-717"),
          linkId: link("link-717"),
          publicationId: pub("pub-717"),
          tokenHash: tok("tok-717"),
          expectedHeadVersionId: ver("v-717"),
        });

        const [rlsInfo] = await adminSql<{ relrowsecurity: boolean }[]>`
          SELECT c.relrowsecurity
          FROM pg_class c
          JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = ${pubSchema}
            AND c.relname = 'version_dependency_refs'
        `;
        expect(rlsInfo?.relrowsecurity).toBe(false);

        const [adminCount] = await adminSql.unsafe<{ count: string }[]>(
          `SELECT count(*)::text AS count FROM ${pubSchema}.version_dependency_refs`,
        );
        const definerCount = await adminSql.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL ROLE ${definerRole}`);
          const rows = await tx.unsafe<{ count: string }[]>(
            `SELECT count(*)::text AS count FROM ${pubSchema}.version_dependency_refs`,
          );
          return rows[0]?.count;
        });
        expect(definerCount).toBe(adminCount?.count);
        expect(Number(definerCount)).toBe(1);

        let fkErr: unknown;
        try {
          await adminSql.unsafe(
            `INSERT INTO ${pubSchema}.version_dependency_refs (version_id, dependency_version_id) VALUES ($1, $2)`,
            [ver("v-717"), "does-not-exist"],
          );
        } catch (error) {
          fkErr = error;
        }
        expect(getPgErrorCode(fkErr)).toBe("23503");

        expect(await reader.getPublicProjection(viewerDb, tok("tok-717"))).toEqual({
          label: "fail-closed",
        });

        await adminSql.unsafe(`ALTER TABLE ${ent}.dependency_versions ENABLE ROW LEVEL SECURITY`);
        try {
          const visibility = await adminSql.begin(async (tx) => {
            await tx.unsafe(`SET LOCAL ROLE ${definerRole}`);
            const [refsRow] = await tx.unsafe<{ count: string }[]>(
              `SELECT count(*)::text AS count FROM ${pubSchema}.version_dependency_refs`,
            );
            const [depsRow] = await tx.unsafe<{ count: string }[]>(
              `SELECT count(*)::text AS count FROM ${ent}.dependency_versions`,
            );
            return { refs: Number(refsRow?.count), deps: Number(depsRow?.count) };
          });
          expect(visibility).toEqual({ refs: 1, deps: 0 });

          expect(await reader.getPublicProjection(viewerDb, tok("tok-717"))).toBeNull();
        } finally {
          await adminSql.unsafe(
            `ALTER TABLE ${ent}.dependency_versions DISABLE ROW LEVEL SECURITY`,
          );
        }

        expect(await reader.getPublicProjection(viewerDb, tok("tok-717"))).toEqual({
          label: "fail-closed",
        });
      });
    });

    test("7.18: deferred composite FK rejects cross-link/cross-resource pointers at COMMIT (23503); cross-resource publication insert fails FK", async () => {
      await withClients(async ({ adminSql, adminDb }) => {
        const init1 = await seedResource(adminDb, { id: res("res-1"), ownerId: owner("owner-a") });
        await writer.saveVersion(adminDb, {
          ownerId: owner("owner-a"),
          resourceId: res("res-1"),
          expectedHeadVersionId: init1,
          newVersionId: ver("res-1-v1"),
          payload: { label: "r1", privateSecret: "s1" },
          dependencyVersionIds: [],
        });
        await writer.createPublicLink(adminDb, {
          ownerId: owner("owner-a"),
          resourceId: res("res-1"),
          linkId: link("link-1a"),
          publicationId: pub("pub-1a"),
          tokenHash: tok("tok-1a"),
          expectedHeadVersionId: ver("res-1-v1"),
        });
        await writer.createPublicLink(adminDb, {
          ownerId: owner("owner-a"),
          resourceId: res("res-1"),
          linkId: link("link-1b"),
          publicationId: pub("pub-1b"),
          tokenHash: tok("tok-1b"),
          expectedHeadVersionId: ver("res-1-v1"),
        });

        const init2 = await seedResource(adminDb, { id: res("res-2"), ownerId: owner("owner-a") });
        await writer.saveVersion(adminDb, {
          ownerId: owner("owner-a"),
          resourceId: res("res-2"),
          expectedHeadVersionId: init2,
          newVersionId: ver("res-2-v1"),
          payload: { label: "r2", privateSecret: "s2" },
          dependencyVersionIds: [],
        });
        await writer.createPublicLink(adminDb, {
          ownerId: owner("owner-a"),
          resourceId: res("res-2"),
          linkId: link("link-2a"),
          publicationId: pub("pub-2a"),
          tokenHash: tok("tok-2a"),
          expectedHeadVersionId: ver("res-2-v1"),
        });

        // A. Different link, SAME resource -> fails at COMMIT with 23503
        const connA = await adminSql.reserve();
        let commitAttemptedA = false;
        try {
          await connA.unsafe("BEGIN");
          await connA.unsafe(
            `UPDATE ${pubSchema}.public_links SET current_publication_id = $1 WHERE id = $2`,
            [pub("pub-1b"), link("link-1a")],
          );
          let commitErr: unknown;
          commitAttemptedA = true;
          try {
            await connA.unsafe("COMMIT");
          } catch (error) {
            commitErr = error;
          }
          expect(getPgErrorCode(commitErr)).toBe("23503");
        } finally {
          if (!commitAttemptedA) {
            await connA.unsafe("ROLLBACK").catch(() => undefined);
          }
          connA.release();
        }

        // B. DIFFERENT resource -> fails at COMMIT with 23503
        const connB = await adminSql.reserve();
        let commitAttemptedB = false;
        try {
          await connB.unsafe("BEGIN");
          await connB.unsafe(
            `UPDATE ${pubSchema}.public_links SET current_publication_id = $1 WHERE id = $2`,
            [pub("pub-2a"), link("link-1a")],
          );
          let commitErr: unknown;
          commitAttemptedB = true;
          try {
            await connB.unsafe("COMMIT");
          } catch (error) {
            commitErr = error;
          }
          expect(getPgErrorCode(commitErr)).toBe("23503");
        } finally {
          if (!commitAttemptedB) {
            await connB.unsafe("ROLLBACK").catch(() => undefined);
          }
          connB.release();
        }

        // C. Cross-resource publication insert -> immediate 23503
        let insertErr: unknown;
        try {
          await adminSql.unsafe(
            `INSERT INTO ${pubSchema}.publications (id, link_id, resource_id, version_id) VALUES ($1, $2, $3, $4)`,
            [pub("pub-cross"), link("link-1a"), res("res-1"), ver("res-2-v1")],
          );
        } catch (error) {
          insertErr = error;
        }
        expect(getPgErrorCode(insertErr)).toBe("23503");
      });
    });

    test("7.19: multi-connection lock interleavings for publish and update versus disable in both commit orders", async () => {
      const observerSql = postgres(resolveUrl(opts.adminUrl), { max: 2 });
      const conn1Sql = postgres(resolveUrl(opts.adminUrl), { max: 1 });
      const conn2Sql = postgres(resolveUrl(opts.adminUrl), { max: 1 });
      const viewerSql = postgres(resolveUrl(opts.viewerUrl), { max: 2 });

      try {
        const observerDb = drizzle(observerSql);
        const conn1Db = drizzle(conn1Sql);
        const conn2Db = drizzle(conn2Sql);
        const viewerDb = drizzle(viewerSql);

        const pidRows = await conn2Sql<{ pid: number }[]>`
          SELECT pg_backend_pid() AS pid
        `;
        const pid2 = pidRows[0]?.pid;
        if (pid2 === undefined) {
          throw new Error("Failed to read pg_backend_pid()");
        }

        // --- 1. PUBLISH commits first vs DISABLE ---
        await truncateAll(observerSql);
        await observerDb.insert(dependencyVersions).values({
          id: depVer("dep-1"),
          dependencyId: dep("d-1"),
          ownerId: owner("owner-b"),
          redistributionEnabled: true,
        });
        const init1 = await seedResource(observerDb, {
          id: res("res-1"),
          ownerId: owner("owner-a"),
        });
        await writer.saveVersion(observerDb, {
          ownerId: owner("owner-a"),
          resourceId: res("res-1"),
          expectedHeadVersionId: init1,
          newVersionId: ver("v1"),
          payload: { label: "pub-first", privateSecret: "s" },
          dependencyVersionIds: [depVer("dep-1")],
        });

        const pubLocked = deferred();
        const allowPubCommit = deferred();
        const pubTxPromise = conn1Db.transaction(async (tx) => {
          const result = await writer.createPublicLink(tx, {
            ownerId: owner("owner-a"),
            resourceId: res("res-1"),
            linkId: link("link-1"),
            publicationId: pub("pub-1"),
            tokenHash: tok("tok-1"),
            expectedHeadVersionId: ver("v1"),
          });
          pubLocked.resolve();
          await allowPubCommit.promise;
          return result;
        });

        await pubLocked.promise;
        const disablePromise1 = writer.setDependencyRedistribution(conn2Db, {
          ownerId: owner("owner-b"),
          dependencyVersionId: depVer("dep-1"),
          enabled: false,
        });
        await waitUntilLockWaiting(observerSql, pid2);
        allowPubCommit.resolve();

        const [pubRes1, disableRes1] = await Promise.all([pubTxPromise, disablePromise1]);
        expect(pubRes1.isOk()).toBe(true);
        expect(disableRes1.isOk()).toBe(true);
        expect(await reader.getPublicProjection(viewerDb, tok("tok-1"))).toBeNull();

        // --- 2. DISABLE commits first vs PUBLISH ---
        await truncateAll(observerSql);
        await observerDb.insert(dependencyVersions).values({
          id: depVer("dep-2"),
          dependencyId: dep("d-2"),
          ownerId: owner("owner-b"),
          redistributionEnabled: true,
        });
        const init2 = await seedResource(observerDb, {
          id: res("res-2"),
          ownerId: owner("owner-a"),
        });
        await writer.saveVersion(observerDb, {
          ownerId: owner("owner-a"),
          resourceId: res("res-2"),
          expectedHeadVersionId: init2,
          newVersionId: ver("v2"),
          payload: { label: "disable-first", privateSecret: "s" },
          dependencyVersionIds: [depVer("dep-2")],
        });

        const disableLocked2 = deferred();
        const allowDisableCommit2 = deferred();
        const disableTxPromise2 = conn1Db.transaction(async (tx) => {
          const result = await writer.setDependencyRedistribution(tx, {
            ownerId: owner("owner-b"),
            dependencyVersionId: depVer("dep-2"),
            enabled: false,
          });
          disableLocked2.resolve();
          await allowDisableCommit2.promise;
          return result;
        });

        await disableLocked2.promise;
        const pubPromise2 = writer.createPublicLink(conn2Db, {
          ownerId: owner("owner-a"),
          resourceId: res("res-2"),
          linkId: link("link-2"),
          publicationId: pub("pub-2"),
          tokenHash: tok("tok-2"),
          expectedHeadVersionId: ver("v2"),
        });
        await waitUntilLockWaiting(observerSql, pid2);
        allowDisableCommit2.resolve();

        const [disableRes2, pubRes2] = await Promise.all([disableTxPromise2, pubPromise2]);
        expect(disableRes2.isOk()).toBe(true);
        expect(pubRes2.isErr()).toBe(true);
        if (pubRes2.isErr()) {
          expect(pubRes2.error).toEqual({
            type: "entitlement_denied",
            dependencyVersionIds: [depVer("dep-2")],
          });
        }
        expect(await observerDb.select().from(publicLinks)).toHaveLength(0);
        expect(await observerDb.select().from(publications)).toHaveLength(0);

        // --- 3. UPDATE commits first vs DISABLE ---
        await truncateAll(observerSql);
        await observerDb.insert(dependencyVersions).values({
          id: depVer("dep-3"),
          dependencyId: dep("d-3"),
          ownerId: owner("owner-b"),
          redistributionEnabled: true,
        });
        const init3 = await seedResource(observerDb, {
          id: res("res-3"),
          ownerId: owner("owner-a"),
        });
        await writer.saveVersion(observerDb, {
          ownerId: owner("owner-a"),
          resourceId: res("res-3"),
          expectedHeadVersionId: init3,
          newVersionId: ver("v3-1"),
          payload: { label: "v3-1", privateSecret: "s" },
          dependencyVersionIds: [],
        });
        await writer.createPublicLink(observerDb, {
          ownerId: owner("owner-a"),
          resourceId: res("res-3"),
          linkId: link("link-3"),
          publicationId: pub("pub-3-1"),
          tokenHash: tok("tok-3"),
          expectedHeadVersionId: ver("v3-1"),
        });
        await writer.saveVersion(observerDb, {
          ownerId: owner("owner-a"),
          resourceId: res("res-3"),
          expectedHeadVersionId: ver("v3-1"),
          newVersionId: ver("v3-2"),
          payload: { label: "v3-2", privateSecret: "s" },
          dependencyVersionIds: [depVer("dep-3")],
        });

        const updateLocked3 = deferred();
        const allowUpdateCommit3 = deferred();
        const updateTxPromise3 = conn1Db.transaction(async (tx) => {
          const result = await writer.updatePublicLinkToNewest(tx, {
            ownerId: owner("owner-a"),
            resourceId: res("res-3"),
            linkId: link("link-3"),
            expectedPublicationId: pub("pub-3-1"),
            expectedHeadVersionId: ver("v3-2"),
            newPublicationId: pub("pub-3-2"),
          });
          updateLocked3.resolve();
          await allowUpdateCommit3.promise;
          return result;
        });

        await updateLocked3.promise;
        const disablePromise3 = writer.setDependencyRedistribution(conn2Db, {
          ownerId: owner("owner-b"),
          dependencyVersionId: depVer("dep-3"),
          enabled: false,
        });
        await waitUntilLockWaiting(observerSql, pid2);
        allowUpdateCommit3.resolve();

        const [updateRes3, disableRes3] = await Promise.all([updateTxPromise3, disablePromise3]);
        expect(updateRes3.isOk()).toBe(true);
        expect(disableRes3.isOk()).toBe(true);
        expect(await reader.getPublicProjection(viewerDb, tok("tok-3"))).toBeNull();

        // --- 4. DISABLE commits first vs UPDATE ---
        await truncateAll(observerSql);
        await observerDb.insert(dependencyVersions).values({
          id: depVer("dep-4"),
          dependencyId: dep("d-4"),
          ownerId: owner("owner-b"),
          redistributionEnabled: true,
        });
        const init4 = await seedResource(observerDb, {
          id: res("res-4"),
          ownerId: owner("owner-a"),
        });
        await writer.saveVersion(observerDb, {
          ownerId: owner("owner-a"),
          resourceId: res("res-4"),
          expectedHeadVersionId: init4,
          newVersionId: ver("v4-1"),
          payload: { label: "v4-1", privateSecret: "s" },
          dependencyVersionIds: [],
        });
        await writer.createPublicLink(observerDb, {
          ownerId: owner("owner-a"),
          resourceId: res("res-4"),
          linkId: link("link-4"),
          publicationId: pub("pub-4-1"),
          tokenHash: tok("tok-4"),
          expectedHeadVersionId: ver("v4-1"),
        });
        await writer.saveVersion(observerDb, {
          ownerId: owner("owner-a"),
          resourceId: res("res-4"),
          expectedHeadVersionId: ver("v4-1"),
          newVersionId: ver("v4-2"),
          payload: { label: "v4-2", privateSecret: "s" },
          dependencyVersionIds: [depVer("dep-4")],
        });

        const disableLocked4 = deferred();
        const allowDisableCommit4 = deferred();
        const disableTxPromise4 = conn1Db.transaction(async (tx) => {
          const result = await writer.setDependencyRedistribution(tx, {
            ownerId: owner("owner-b"),
            dependencyVersionId: depVer("dep-4"),
            enabled: false,
          });
          disableLocked4.resolve();
          await allowDisableCommit4.promise;
          return result;
        });

        await disableLocked4.promise;
        const updatePromise4 = writer.updatePublicLinkToNewest(conn2Db, {
          ownerId: owner("owner-a"),
          resourceId: res("res-4"),
          linkId: link("link-4"),
          expectedPublicationId: pub("pub-4-1"),
          expectedHeadVersionId: ver("v4-2"),
          newPublicationId: pub("pub-4-2"),
        });
        await waitUntilLockWaiting(observerSql, pid2);
        allowDisableCommit4.resolve();

        const [disableRes4, updateRes4] = await Promise.all([disableTxPromise4, updatePromise4]);
        expect(disableRes4.isOk()).toBe(true);
        expect(updateRes4.isErr()).toBe(true);
        if (updateRes4.isErr()) {
          expect(updateRes4.error).toEqual({
            type: "entitlement_denied",
            dependencyVersionIds: [depVer("dep-4")],
          });
        }

        const pubRows4 = await observerDb
          .select()
          .from(publications)
          .where(eq(publications.linkId, link("link-4")));
        expect(pubRows4.map((p) => p.id)).toEqual([pub("pub-4-1")]);

        const [linkRow4] = await observerDb
          .select()
          .from(publicLinks)
          .where(eq(publicLinks.id, link("link-4")));
        expect(linkRow4?.currentPublicationId).toBe(pub("pub-4-1"));
      } finally {
        await viewerSql.end({ timeout: 5 });
        await conn2Sql.end({ timeout: 5 });
        await conn1Sql.end({ timeout: 5 });
        await observerSql.end({ timeout: 5 });
      }
    });

    test("7.20: pre-commit read statement snapshot completes while fresh read after disable or revoke returns zero rows", async () => {
      await withClients(async ({ viewerSql, adminDb, viewerDb }) => {
        await adminDb.insert(dependencyVersions).values({
          id: depVer("dep-720"),
          dependencyId: dep("d-720"),
          ownerId: owner("owner-b"),
          redistributionEnabled: true,
        });
        const init = await seedResource(adminDb, {
          id: res("res-720"),
          ownerId: owner("owner-a"),
        });
        await writer.saveVersion(adminDb, {
          ownerId: owner("owner-a"),
          resourceId: res("res-720"),
          expectedHeadVersionId: init,
          newVersionId: ver("v-720"),
          payload: { label: "snapshot-test", privateSecret: "sec-720" },
          dependencyVersionIds: [depVer("dep-720")],
        });
        await writer.createPublicLink(adminDb, {
          ownerId: owner("owner-a"),
          resourceId: res("res-720"),
          linkId: link("link-720"),
          publicationId: pub("pub-720"),
          tokenHash: tok("tok-720"),
          expectedHeadVersionId: ver("v-720"),
        });

        // A. Snapshot established BEFORE disable commits
        const snapDisable = await viewerSql.reserve();
        try {
          await snapDisable.unsafe("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ");
          await snapDisable.unsafe("SELECT 1");

          const disabled = await writer.setDependencyRedistribution(adminDb, {
            ownerId: owner("owner-b"),
            dependencyVersionId: depVer("dep-720"),
            enabled: false,
          });
          expect(disabled.isOk()).toBe(true);

          const preCommitRows = await snapDisable.unsafe(
            `SELECT public_projection FROM ${pubSchema}.get_public_projection($1)`,
            [tok("tok-720")],
          );
          expect(preCommitRows).toHaveLength(1);
          expect(preCommitRows[0]?.public_projection).toEqual({ label: "snapshot-test" });

          expect(await reader.getPublicProjection(viewerDb, tok("tok-720"))).toBeNull();
        } finally {
          await snapDisable.unsafe("COMMIT").catch(() => undefined);
          snapDisable.release();
        }

        await writer.setDependencyRedistribution(adminDb, {
          ownerId: owner("owner-b"),
          dependencyVersionId: depVer("dep-720"),
          enabled: true,
        });

        // B. Snapshot established BEFORE revoke commits
        const snapRevoke = await viewerSql.reserve();
        try {
          await snapRevoke.unsafe("BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ");
          await snapRevoke.unsafe("SELECT 1");

          const revoked = await writer.revokePublicLink(adminDb, {
            ownerId: owner("owner-a"),
            resourceId: res("res-720"),
            linkId: link("link-720"),
          });
          expect(revoked.isOk()).toBe(true);

          const preCommitRows = await snapRevoke.unsafe(
            `SELECT public_projection FROM ${pubSchema}.get_public_projection($1)`,
            [tok("tok-720")],
          );
          expect(preCommitRows).toHaveLength(1);
          expect(preCommitRows[0]?.public_projection).toEqual({ label: "snapshot-test" });

          expect(await reader.getPublicProjection(viewerDb, tok("tok-720"))).toBeNull();
        } finally {
          await snapRevoke.unsafe("COMMIT").catch(() => undefined);
          snapRevoke.release();
        }
      });
    });
  });
}
