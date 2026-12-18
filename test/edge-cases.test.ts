import { describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { z } from "zod";

import { createExequaturReader } from "../src/reader/index.js";
import { createExequaturSchema } from "../src/schema/index.js";
import type {
  LinkId,
  OwnerId,
  PublicationId,
  ResourceId,
  TokenHash,
  VersionId,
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

      // 2. Reader accepts `{ publicationSchema }` directly without importing `./schema`
      const reader = createExequaturReader<{ title: string }>({
        publicationSchema: "My-Pub",
      });
      expect(await reader.getPublicProjection(db, "tok-1" as TokenHash)).toEqual({
        title: "Hello",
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
      const reader = createExequaturReader<{ title: string }>();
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

    let transactionOpened = false;
    const spyDb = {
      transaction() {
        transactionOpened = true;
        throw new Error("DB transaction must not be opened on invalid payload");
      },
    } as unknown as PgDbOrTx;

    // Does not throw synchronously — keeps ResultAsync chaining safe without opening a DB tx
    const invalidResult = writer.saveVersion(spyDb, {
      ownerId: "owner-a" as OwnerId,
      resourceId: "res-1" as ResourceId,
      expectedHeadVersionId: "v1" as VersionId,
      newVersionId: "v2" as VersionId,
      // Invalid payload: empty title fails z.string().min(1)
      payload: { title: "" },
      dependencyVersionIds: [],
    });
    await expect(Promise.resolve(invalidResult)).rejects.toThrow();
    expect(transactionOpened).toBe(false);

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

      const reader = createExequaturReader<{ upperTitle: string }>();
      expect(await reader.getPublicProjection(db, "tok-transform" as TokenHash)).toEqual({
        upperTitle: "HELLO WORLD",
      });
    } finally {
      await client.close();
    }
  });
});
