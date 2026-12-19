import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { Hono } from "hono";
import { z } from "zod";

import { createAdminRoutes, createPublicRoutes } from "../src/hono/index.js";
import { createExequaturSchema } from "../src/schema/index.js";

const PayloadSchema = z.object({
  title: z.string().min(1),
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

    // 3. Entitlement-blocked (owner-b disables redistribution)
    const disableRes = await app.request("/api/dependencies/versions/dep-v1/redistribution", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        "x-test-user": "owner-b",
      },
      body: JSON.stringify({ enabled: false }),
    });
    expect(disableRes.status).toBe(200);
    const blocked = await snapshotResponse(await app.request(`/p/${linkA.token}`));

    // Re-enable redistribution so linkA recovers while linkB is revoked
    await app.request("/api/dependencies/versions/dep-v1/redistribution", {
      method: "PATCH",
      headers: {
        "content-type": "application/json",
        "x-test-user": "owner-b",
      },
      body: JSON.stringify({ enabled: true }),
    });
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

  test("enforces 401 auth, 422 disclosure, 409 CAS, PUT update-to-head, and host verifyDependencies hook", async () => {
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

    // Create link on v1, save v2, and advance link to head via PUT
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
        payload: { title: "Public V2", provenance: { secret: "top-secret" } },
        dependencyVersionIds: ["dep-v1"],
      }),
    });
    expect(savedV2.status).toBe(201);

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

    // Custom verifyDependencies rejection short-circuits before writer runs, and custom resourceSegment works
    const verifyDependencies = mock(() =>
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
        verifyDependencies,
        resourceSegment: "artifacts",
      }),
    );

    const saveRes = await guardedApp.request("/api/artifacts/res-1/versions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "owner-a" },
      body: JSON.stringify({
        expectedHeadVersionId: "v2",
        payload: { title: "V3", provenance: { secret: "s" } },
        dependencyVersionIds: ["ghost-dep"],
      }),
    });

    expect(verifyDependencies).toHaveBeenCalledTimes(1);
    expect(saveRes.status).toBe(422);
    expect(await saveRes.json()).toEqual({ error: "unknown_dependency_ref" });
  });
});
