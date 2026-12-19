import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/pglite";
import { Hono } from "hono";
import { z } from "zod";

import { createAdminRoutes, createPublicRoutes } from "../src/hono/index.js";
import { createExequaturSchema, DependencyVersionIdSchema } from "../src/schema/index.js";

const PayloadSchema = z.object({
  title: z.string().min(1),
  refs: z.array(z.string().min(1)).default([]),
  provenance: z.object({ secret: z.string() }),
});
const ProjectionSchema = z.object({ title: z.string().min(1) });

type Payload = z.infer<typeof PayloadSchema>;
type Projection = z.infer<typeof ProjectionSchema>;

const schema = createExequaturSchema<Payload, Projection>();

async function snapshotResponse(res: Response) {
  return {
    status: res.status,
    cacheControl: res.headers.get("cache-control"),
    contentType: res.headers.get("content-type"),
    body: await res.text(),
  };
}

describe("@gavmor/exequatur/hono — Case 7.13 & HTTP lifecycle", () => {
  let pg: PGlite;
  let db: ReturnType<typeof drizzle>;
  let viewerDbCalls: number;
  let app: Hono;

  beforeEach(async () => {
    pg = new PGlite();
    db = drizzle(pg);
    viewerDbCalls = 0;

    await pg.exec(`
      BEGIN;
      ${schema.generateTablesDdl()}
      ${schema.generateSecurityDdl()}
      COMMIT;
    `);

    // Seed owner-b's dependency and owner-a's resource with head v1
    await pg.exec(`
      INSERT INTO entitlement.dependency_versions (id, dependency_id, owner_id, redistribution_enabled)
      VALUES ('dep-v1', 'dep-1', 'owner-b', TRUE);

      INSERT INTO publication.resources (id, owner_id, name, head_version_id)
      VALUES ('res-1', 'owner-a', 'Resource A', 'v1');

      INSERT INTO publication.resource_versions (id, resource_id, payload, public_projection)
      VALUES (
        'v1', 'res-1',
        '{"title":"Public V1","provenance":{"secret":"private-notes"}}'::jsonb,
        '{"title":"Public V1"}'::jsonb
      );

      INSERT INTO publication.version_dependency_refs (version_id, dependency_version_id)
      VALUES ('v1', 'dep-v1');
    `);

    app = new Hono();
    app.route(
      "/",
      createPublicRoutes({
        schema,
        projectionSchema: ProjectionSchema,
        withViewerDb: (_c, run) => {
          viewerDbCalls += 1;
          return run(db);
        },
      }),
    );
    app.route(
      "/api",
      createAdminRoutes({
        schema,
        payloadSchema: PayloadSchema,
        projectionSchema: ProjectionSchema,
        withAppDb: (_c, run) => run(db),
        getOwnerId: (c) => c.req.header("x-test-user"),
        resolveDependencies: async (tx, { payload }) => {
          if (payload.refs.length === 0) return [];
          const rows = await tx
            .select({ id: schema.tables.dependencyVersions.id })
            .from(schema.tables.dependencyVersions);
          const known = new Set(rows.map((r) => r.id));
          for (const ref of payload.refs) {
            if (!known.has(ref)) {
              return {
                ok: false,
                status: 422,
                body: { error: "unknown_dependency_ref", ref },
              };
            }
          }
          return payload.refs.map((ref) => DependencyVersionIdSchema.parse(ref));
        },
      }),
    );
  });

  afterEach(async () => {
    await pg.close();
  });

  test("7.13: returns identical no-store 404 responses across malformed, unknown, entitlement-blocked, revoked, and deleted paths", async () => {
    const mintLink = async () => {
      const res = await app.request("/api/resources/res-1/public-links", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-test-user": "owner-a",
        },
        body: JSON.stringify({
          expectedHeadVersionId: "v1",
          disclosureAccepted: true,
        }),
      });
      expect(res.status).toBe(201);
      expect(res.headers.get("cache-control")).toBe("no-store");
      return (await res.json()) as { linkId: string; publicationId: string; token: string };
    };

    const linkA = await mintLink();
    const linkB = await mintLink();

    // Active read returns 200, no-store, strictly allowlisted projection
    const liveRes = await app.request(`/p/${linkA.token}`);
    expect(liveRes.status).toBe(200);
    expect(liveRes.headers.get("cache-control")).toBe("no-store");
    expect(await liveRes.json()).toEqual({ title: "Public V1" });

    // 1. Malformed token — must short-circuit BEFORE touching viewerDb
    const callsBeforeMalformed = viewerDbCalls;
    const malformed = await snapshotResponse(await app.request("/p/too-short"));
    expect(viewerDbCalls).toBe(callsBeforeMalformed);

    // 2. Unknown syntactically valid token
    const unknown = await snapshotResponse(await app.request(`/p/${"A".repeat(43)}`));

    // 3. Entitlement-blocked (owner-b disables redistribution with disclosure)
    const disableRes = await app.request("/api/dependencies/versions/dep-v1/redistribution", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        "x-test-user": "owner-b",
      },
      body: JSON.stringify({ enabled: false, disclosureAccepted: true }),
    });
    expect(disableRes.status).toBe(200);
    const blocked = await snapshotResponse(await app.request(`/p/${linkA.token}`));

    // Re-enable redistribution so linkA recovers while linkB is revoked
    const reenableRes = await app.request("/api/dependencies/versions/dep-v1/redistribution", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        "x-test-user": "owner-b",
      },
      body: JSON.stringify({ enabled: true, disclosureAccepted: true }),
    });
    expect(reenableRes.status).toBe(200);
    expect((await app.request(`/p/${linkA.token}`)).status).toBe(200);

    // 4. Revoked link
    const revokeRes = await app.request(`/api/resources/res-1/public-links/${linkB.linkId}`, {
      method: "DELETE",
      headers: { "x-test-user": "owner-a" },
    });
    expect(revokeRes.status).toBe(200);
    const revoked = await snapshotResponse(await app.request(`/p/${linkB.token}`));

    // 5. Soft-deleted resource
    await pg.exec(`UPDATE publication.resources SET deleted_at = NOW() WHERE id = 'res-1'`);
    const deleted = await snapshotResponse(await app.request(`/p/${linkA.token}`));

    const expected = {
      status: 404,
      cacheControl: "no-store",
      contentType: "application/json",
      body: '{"error":"not_found"}',
    };

    for (const snap of [malformed, unknown, blocked, revoked, deleted]) {
      expect(snap).toEqual(expected);
    }
  });

  test("requires disclosureAccepted on redistribution PATCH for both disable and enable", async () => {
    // Disabling without disclosureAccepted -> 422 and state unchanged (still TRUE)
    const disableOmitted = await app.request("/api/dependencies/versions/dep-v1/redistribution", {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-test-user": "owner-b" },
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableOmitted.status).toBe(422);
    expect(await disableOmitted.json()).toEqual({ error: "disclosure_required" });

    const disableFalse = await app.request("/api/dependencies/versions/dep-v1/redistribution", {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-test-user": "owner-b" },
      body: JSON.stringify({ enabled: false, disclosureAccepted: false }),
    });
    expect(disableFalse.status).toBe(422);
    expect(await disableFalse.json()).toEqual({ error: "disclosure_required" });

    const [stillEnabled] = await db
      .select({ enabled: schema.tables.dependencyVersions.redistributionEnabled })
      .from(schema.tables.dependencyVersions)
      .where(eq(schema.tables.dependencyVersions.id, "dep-v1"));
    expect(stillEnabled?.enabled).toBe(true);

    // Disable with disclosureAccepted: true -> 200
    const disableOk = await app.request("/api/dependencies/versions/dep-v1/redistribution", {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-test-user": "owner-b" },
      body: JSON.stringify({ enabled: false, disclosureAccepted: true }),
    });
    expect(disableOk.status).toBe(200);

    // Re-enabling without disclosureAccepted -> 422 and state unchanged (still FALSE)
    const enableOmitted = await app.request("/api/dependencies/versions/dep-v1/redistribution", {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-test-user": "owner-b" },
      body: JSON.stringify({ enabled: true }),
    });
    expect(enableOmitted.status).toBe(422);
    expect(await enableOmitted.json()).toEqual({ error: "disclosure_required" });

    const enableFalse = await app.request("/api/dependencies/versions/dep-v1/redistribution", {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-test-user": "owner-b" },
      body: JSON.stringify({ enabled: true, disclosureAccepted: false }),
    });
    expect(enableFalse.status).toBe(422);
    expect(await enableFalse.json()).toEqual({ error: "disclosure_required" });

    const [stillDisabled] = await db
      .select({ enabled: schema.tables.dependencyVersions.redistributionEnabled })
      .from(schema.tables.dependencyVersions)
      .where(eq(schema.tables.dependencyVersions.id, "dep-v1"));
    expect(stillDisabled?.enabled).toBe(false);

    // Re-enable with disclosureAccepted: true -> 200
    const enableOk = await app.request("/api/dependencies/versions/dep-v1/redistribution", {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-test-user": "owner-b" },
      body: JSON.stringify({ enabled: true, disclosureAccepted: true }),
    });
    expect(enableOk.status).toBe(200);

    const [reenabled] = await db
      .select({ enabled: schema.tables.dependencyVersions.redistributionEnabled })
      .from(schema.tables.dependencyVersions)
      .where(eq(schema.tables.dependencyVersions.id, "dep-v1"));
    expect(reenabled?.enabled).toBe(true);
  });

  test("enforces 401 auth, 422 disclosure, 409 CAS, PUT update-to-head, in-tx resolveDependencies, and fail-closed POST /versions", async () => {
    // Missing session -> 401
    const unauth = await app.request("/api/resources/res-1/public-links", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expectedHeadVersionId: "v1",
        disclosureAccepted: true,
      }),
    });
    expect(unauth.status).toBe(401);

    // Missing disclosure -> 422
    const noDisclosure = await app.request("/api/resources/res-1/public-links", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "owner-a" },
      body: JSON.stringify({
        expectedHeadVersionId: "v1",
        disclosureAccepted: false,
      }),
    });
    expect(noDisclosure.status).toBe(422);
    expect(await noDisclosure.json()).toEqual({ error: "disclosure_required" });

    // Create link on v1, save v2 (with spoofed dependencyVersionIds: [] in body — must be ignored!), and advance link to head
    const created = (await (
      await app.request("/api/resources/res-1/public-links", {
        method: "POST",
        headers: { "content-type": "application/json", "x-test-user": "owner-a" },
        body: JSON.stringify({ expectedHeadVersionId: "v1", disclosureAccepted: true }),
      })
    ).json()) as { linkId: string; publicationId: string; token: string };

    const savedV2 = await app.request("/api/resources/res-1/versions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "owner-a" },
      body: JSON.stringify({
        expectedHeadVersionId: "v1",
        newVersionId: "v2",
        payload: { title: "Public V2", refs: ["dep-v1"], provenance: { secret: "top-secret" } },
        dependencyVersionIds: [], // spoofed client field must be ignored
      }),
    });
    expect(savedV2.status).toBe(201);

    // Authoritative dep-v1 ref was persisted from resolveDependencies, NOT client's []
    const v2Refs = await db
      .select({ depId: schema.tables.versionDependencyRefs.dependencyVersionId })
      .from(schema.tables.versionDependencyRefs)
      .where(eq(schema.tables.versionDependencyRefs.versionId, "v2"));
    expect(v2Refs.map((r) => r.depId)).toEqual(["dep-v1"]);

    // Stale expectedPublicationId -> 409 conflict
    const stalePub = await app.request(`/api/resources/res-1/public-links/${created.linkId}`, {
      method: "PUT",
      headers: { "content-type": "application/json", "x-test-user": "owner-a" },
      body: JSON.stringify({
        expectedHeadVersionId: "v2",
        expectedPublicationId: "wrong-pub",
        disclosureAccepted: true,
      }),
    });
    expect(stalePub.status).toBe(409);
    expect(await stalePub.json()).toEqual({ error: "conflict", reason: "stale_publication" });

    // Advance link to head (without expectedPublicationId) -> 200 and serves V2
    const advanced = await app.request(`/api/resources/res-1/public-links/${created.linkId}`, {
      method: "PUT",
      headers: { "content-type": "application/json", "x-test-user": "owner-a" },
      body: JSON.stringify({
        expectedHeadVersionId: "v2",
        disclosureAccepted: true,
      }),
    });
    expect(advanced.status).toBe(200);
    expect(await (await app.request(`/p/${created.token}`)).json()).toEqual({
      title: "Public V2",
    });

    // resolveDependencies rejection aborts inside tx, rolls back, and is NOT called on stale_head
    const resolveDependencies = mock(() =>
      Promise.resolve({
        ok: false as const,
        status: 422 as const,
        body: { error: "unknown_dependency_ref" },
      }),
    );

    const guardedApp = new Hono().route(
      "/api",
      createAdminRoutes({
        schema,
        payloadSchema: PayloadSchema,
        projectionSchema: ProjectionSchema,
        withAppDb: (_c, run) => run(db),
        getOwnerId: (c) => c.req.header("x-test-user"),
        resolveDependencies,
        resourceSegment: "artifacts",
      }),
    );

    // Stale head fails BEFORE resolveDependencies runs (proves it runs after lockActiveResource + CAS)
    const staleSave = await guardedApp.request("/api/artifacts/res-1/versions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "owner-a" },
      body: JSON.stringify({
        expectedHeadVersionId: "v1",
        payload: { title: "Stale V3", refs: ["ghost-dep"], provenance: { secret: "s" } },
      }),
    });
    expect(staleSave.status).toBe(409);
    expect(resolveDependencies).not.toHaveBeenCalled();

    // Matching head runs resolveDependencies inside tx; rejection returns 422 and commits nothing
    const saveRes = await guardedApp.request("/api/artifacts/res-1/versions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "owner-a" },
      body: JSON.stringify({
        expectedHeadVersionId: "v2",
        newVersionId: "v3-rejected",
        payload: { title: "V3", refs: ["ghost-dep"], provenance: { secret: "s" } },
      }),
    });

    expect(resolveDependencies).toHaveBeenCalledTimes(1);
    expect(saveRes.status).toBe(422);
    expect(await saveRes.json()).toEqual({ error: "unknown_dependency_ref" });
    expect(
      await db
        .select()
        .from(schema.tables.resourceVersions)
        .where(eq(schema.tables.resourceVersions.id, "v3-rejected")),
    ).toHaveLength(0);

    // Hosts without dependencies pass `() => []`
    const noDepApp = new Hono().route(
      "/api",
      createAdminRoutes({
        schema,
        payloadSchema: PayloadSchema,
        projectionSchema: ProjectionSchema,
        withAppDb: (_c, run) => run(db),
        getOwnerId: (c) => c.req.header("x-test-user"),
        resolveDependencies: () => [],
      }),
    );

    const savedNoDeps = await noDepApp.request("/api/resources/res-1/versions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "owner-a" },
      body: JSON.stringify({
        expectedHeadVersionId: "v2",
        newVersionId: "v3-nodeps",
        payload: { title: "V3 No Deps", refs: [], provenance: { secret: "s" } },
      }),
    });
    expect(savedNoDeps.status).toBe(201);
    expect(
      await db
        .select()
        .from(schema.tables.versionDependencyRefs)
        .where(eq(schema.tables.versionDependencyRefs.versionId, "v3-nodeps")),
    ).toHaveLength(0);

    // Runtime fail-closed guard if untyped caller omits resolveDependencies
    expect(() =>
      // @ts-expect-error resolveDependencies is required
      createAdminRoutes({
        schema,
        payloadSchema: PayloadSchema,
        projectionSchema: ProjectionSchema,
        withAppDb: (_c, run) => run(db),
        getOwnerId: (c) => c.req.header("x-test-user"),
      }),
    ).toThrow(TypeError);
  });
});
