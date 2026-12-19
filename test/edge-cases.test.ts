import { describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { ResultAsync } from "neverthrow";
import { z } from "zod";

import { assertSecurityBoundary } from "../src/audit/index.js";
import { createExequaturReader } from "../src/reader/index.js";
import { createExequaturSchema } from "../src/schema/index.js";
import {
  DependencyVersionIdSchema,
  OwnerIdSchema,
  ResourceIdSchema,
  VersionIdSchema,
  type DependencyVersionId,
  type LinkId,
  type OwnerId,
  type PublicationId,
  type ResourceId,
  type TokenHash,
  type VersionId,
} from "../src/types.js";
import { createExequaturWriter, type PgDbOrTx } from "../src/writer/index.js";

describe("edge cases: mixed-case DDL, schema-free reader, fail-fast projectionSchema.parse", () => {
  test("1. DDL handles mixed-case / hyphenated schema and role identifiers idempotently", async () => {
    const schema = createExequaturSchema<{ title: string; secret: string }, { title: string }>({
      entitlementSchema: "My-Ent",
      publicationSchema: "My-Pub",
      definerRole: "My-Definer",
      viewerRole: "My-Viewer",
    });

    const client = new PGlite();
    try {
      await client.exec(schema.generateTablesDdl());
      // Run twice inside transactions to confirm idempotency of pg_namespace lookup + PG16 bracket
      await client.exec(`BEGIN;\n${schema.generateSecurityDdl()}\nCOMMIT;`);
      await client.exec(`BEGIN;\n${schema.generateSecurityDdl()}\nCOMMIT;`);

      const db = drizzle(client);
      const writer = createExequaturWriter({
        schema,
        projectionSchema: z.object({ title: z.string() }),
      });

      await db.insert(schema.tables.resources).values({
        id: "res-1",
        ownerId: "owner-a",
        name: "Resource 1",
        headVersionId: "v1",
      });
      await db.insert(schema.tables.resourceVersions).values({
        id: "v1",
        resourceId: "res-1",
        payload: { title: "Hello", secret: "nope" },
        publicProjection: { title: "Hello" },
      });

      const created = await writer.createPublicLink(db, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-1" as ResourceId,
        linkId: "link-1" as LinkId,
        publicationId: "pub-1" as PublicationId,
        tokenHash: "tok-1" as TokenHash,
        expectedHeadVersionId: "v1" as VersionId,
      });
      expect(created.isOk()).toBe(true);

      // 2. Reader accepts `{ publicationSchema, projectionSchema }` directly without importing `./schema`
      const reader = createExequaturReader({
        publicationSchema: "My-Pub",
        projectionSchema: z.object({ title: z.string() }),
      });
      expect(await reader.getPublicProjection(db, "tok-1" as TokenHash)).toEqual({
        title: "Hello",
      });

      // Audit also works cleanly with mixed-case / hyphenated schema & role names
      await assertSecurityBoundary({
        adminDb: db,
        config: schema.config,
      });
    } finally {
      await client.close();
    }
  });

  test("2. createExequaturReader defaults to 'publication' when called with no arguments", async () => {
    const schema = createExequaturSchema<{ title: string }, { title: string }>();
    const client = new PGlite();
    try {
      await client.exec(schema.generateTablesDdl());
      await client.exec(`BEGIN;\n${schema.generateSecurityDdl()}\nCOMMIT;`);

      const db = drizzle(client);
      const reader = createExequaturReader({
        projectionSchema: z.object({ title: z.string() }),
      });
      expect(await reader.getPublicProjection(db, "unknown-tok" as TokenHash)).toBeNull();
    } finally {
      await client.close();
    }
  });

  test("3. saveVersion validates projectionSchema before opening a transaction or locking resources", async () => {
    const schema = createExequaturSchema<{ title: string }, { upperTitle: string }>();
    const projectionSchema = z
      .object({ title: z.string().min(1) })
      .transform(({ title }) => ({ upperTitle: title.toUpperCase() }));

    const writer = createExequaturWriter({
      schema,
      projectionSchema,
    });

    let transactionCalls = 0;
    const spyDb = {
      transaction() {
        transactionCalls += 1;
        throw new Error("DB transaction must not be opened on invalid payload");
      },
    } as unknown as PgDbOrTx;

    let mapCallbackRan = false;

    // Does not throw synchronously — keeps ResultAsync chaining safe without opening a DB tx
    const invalidResult = writer.saveVersion(spyDb, {
      ownerId: OwnerIdSchema.parse("owner-a"),
      resourceId: ResourceIdSchema.parse("res-1"),
      expectedHeadVersionId: VersionIdSchema.parse("v1"),
      newVersionId: VersionIdSchema.parse("v2"),
      // Invalid payload: empty title fails z.string().min(1)
      payload: { title: "" },
      dependencyVersionIds: [],
    });

    expect(invalidResult).toBeInstanceOf(ResultAsync);

    const chained = invalidResult.map((value) => {
      mapCallbackRan = true;
      return value;
    });

    await expect(Promise.resolve(chained)).rejects.toThrow(z.ZodError);
    expect(mapCallbackRan).toBe(false);
    expect(transactionCalls).toBe(0);

    // Confirm .transform() reshapes the persisted projection on valid payload
    const client = new PGlite();
    try {
      await client.exec(schema.generateTablesDdl());
      await client.exec(`BEGIN;\n${schema.generateSecurityDdl()}\nCOMMIT;`);
      const db = drizzle(client);

      await db.insert(schema.tables.resources).values({
        id: "res-1",
        ownerId: "owner-a",
        name: "Resource 1",
        headVersionId: "v1",
      });
      await db.insert(schema.tables.resourceVersions).values({
        id: "v1",
        resourceId: "res-1",
        payload: { title: "v1" },
        publicProjection: { upperTitle: "V1" },
      });

      const saved = await writer.saveVersion(db, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-1" as ResourceId,
        expectedHeadVersionId: "v1" as VersionId,
        newVersionId: "v2" as VersionId,
        payload: { title: "hello world" },
        dependencyVersionIds: [],
      });
      expect(saved.isOk()).toBe(true);

      await writer.createPublicLink(db, {
        ownerId: "owner-a" as OwnerId,
        resourceId: "res-1" as ResourceId,
        linkId: "link-1" as LinkId,
        publicationId: "pub-1" as PublicationId,
        tokenHash: "tok-transform" as TokenHash,
        expectedHeadVersionId: "v2" as VersionId,
      });

      const reader = createExequaturReader({
        projectionSchema: z.object({ upperTitle: z.string() }),
      });
      expect(await reader.getPublicProjection(db, "tok-transform" as TokenHash)).toEqual({
        upperTitle: "HELLO WORLD",
      });
    } finally {
      await client.close();
    }
  });

  test("4. saveVersion resolves dependencies inside the transaction after lockActiveResource and head CAS", async () => {
    const schema = createExequaturSchema<{ title: string; refs: string[] }, { title: string }>();
    const writer = createExequaturWriter({
      schema,
      projectionSchema: z.object({ title: z.string().min(1) }),
    });

    const client = new PGlite();
    try {
      await client.exec(schema.generateTablesDdl());
      await client.exec(`BEGIN;\n${schema.generateSecurityDdl()}\nCOMMIT;`);
      const db = drizzle(client);

      await db.insert(schema.tables.dependencyVersions).values([
        { id: "dep-v1", dependencyId: "dep-1", ownerId: "owner-b", redistributionEnabled: true },
        { id: "dep-v2", dependencyId: "dep-2", ownerId: "owner-b", redistributionEnabled: true },
      ]);
      await db.insert(schema.tables.resources).values({
        id: "res-1",
        ownerId: "owner-a",
        name: "Resource 1",
        headVersionId: "v1",
      });
      await db.insert(schema.tables.resourceVersions).values({
        id: "v1",
        resourceId: "res-1",
        payload: { title: "v1", refs: [] },
        publicProjection: { title: "v1" },
      });

      // A. Not called when lockActiveResource fails (not_found) or head CAS fails (stale_head)
      let callsOnFailure = 0;
      const missingRes = await writer.saveVersion(db, {
        ownerId: OwnerIdSchema.parse("wrong-owner"),
        resourceId: ResourceIdSchema.parse("res-1"),
        expectedHeadVersionId: VersionIdSchema.parse("v1"),
        newVersionId: VersionIdSchema.parse("v2-nope"),
        payload: { title: "V2", refs: ["dep-v1"] },
        resolveDependencies: () => {
          callsOnFailure += 1;
          return [];
        },
      });
      expect(missingRes.isErr()).toBe(true);
      expect(callsOnFailure).toBe(0);

      const staleRes = await writer.saveVersion(db, {
        ownerId: OwnerIdSchema.parse("owner-a"),
        resourceId: ResourceIdSchema.parse("res-1"),
        expectedHeadVersionId: VersionIdSchema.parse("wrong-head"),
        newVersionId: VersionIdSchema.parse("v2-stale"),
        payload: { title: "V2", refs: ["dep-v1"] },
        resolveDependencies: () => {
          callsOnFailure += 1;
          return [];
        },
      });
      expect(staleRes.isErr()).toBe(true);
      if (staleRes.isErr()) {
        expect(staleRes.error).toEqual({ type: "conflict", reason: "stale_head" });
      }
      expect(callsOnFailure).toBe(0);

      // B. Runs inside the active transaction, queries Postgres through tx, and deduplicates IDs
      let sawSameTx = false;
      const saved = await writer.saveVersion(db, {
        ownerId: OwnerIdSchema.parse("owner-a"),
        resourceId: ResourceIdSchema.parse("res-1"),
        expectedHeadVersionId: VersionIdSchema.parse("v1"),
        newVersionId: VersionIdSchema.parse("v2"),
        payload: { title: "V2", refs: ["dep-v1", "dep-v1", "dep-v2"] },
        resolveDependencies: async (tx, ctx) => {
          expect(ctx.headVersionId).toBe(VersionIdSchema.parse("v1"));
          expect(ctx.ownerId).toBe(OwnerIdSchema.parse("owner-a"));
          expect(ctx.resourceId).toBe(ResourceIdSchema.parse("res-1"));

          // Verify we are inside an active PG transaction
          const res = await tx.execute(sql`SELECT pg_current_xact_id_if_assigned() AS xid`);
          const rows = (res as { rows?: Array<{ xid: string | null }> }).rows ?? [];
          sawSameTx = rows.length === 1 && rows[0]?.xid !== null;

          // Resolve against the dependency catalog via tx
          const catalogRows = await tx
            .select({ id: schema.tables.dependencyVersions.id })
            .from(schema.tables.dependencyVersions);
          const known = new Set(catalogRows.map((r) => r.id));

          return ctx.payload.refs
            .filter((id) => known.has(id))
            .map((id) => DependencyVersionIdSchema.parse(id));
        },
      });
      expect(saved.isOk()).toBe(true);
      expect(sawSameTx).toBe(true);

      const refs = await db
        .select({ depId: schema.tables.versionDependencyRefs.dependencyVersionId })
        .from(schema.tables.versionDependencyRefs)
        .where(eq(schema.tables.versionDependencyRefs.versionId, "v2"));
      expect(refs.map((r) => r.depId).toSorted()).toEqual(["dep-v1", "dep-v2"]);

      // C. Throwing inside resolveDependencies rolls back cleanly (no version or head update)
      const aborted = writer.saveVersion(db, {
        ownerId: OwnerIdSchema.parse("owner-a"),
        resourceId: ResourceIdSchema.parse("res-1"),
        expectedHeadVersionId: VersionIdSchema.parse("v2"),
        newVersionId: VersionIdSchema.parse("v3-aborted"),
        payload: { title: "V3", refs: ["ghost"] },
        resolveDependencies: async (): Promise<DependencyVersionId[]> => {
          throw new Error("catalog_lookup_failed");
        },
      });
      await expect(Promise.resolve(aborted)).rejects.toThrow("catalog_lookup_failed");

      const [resAfterAbort] = await db
        .select({ headVersionId: schema.tables.resources.headVersionId })
        .from(schema.tables.resources)
        .where(eq(schema.tables.resources.id, "res-1"));
      expect(resAfterAbort?.headVersionId).toBe("v2");
      const v3Rows = await db
        .select()
        .from(schema.tables.resourceVersions)
        .where(eq(schema.tables.resourceVersions.id, "v3-aborted"));
      expect(v3Rows).toHaveLength(0);
    } finally {
      await client.close();
    }
  });
});
