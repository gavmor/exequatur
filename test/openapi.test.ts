import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { OpenAPIHono } from "@hono/zod-openapi";
import { drizzle } from "drizzle-orm/pglite";
import type { InferRequestType, InferResponseType } from "hono";
import { hc } from "hono/client";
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
type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;
function assertType<T extends true>(): void {
  void (undefined as unknown as T);
}

const schema = createExequaturSchema<Payload, Projection>();

describe("@gavmor/exequatur/hono — OpenAPIHono mounted spec, redaction, hc inference, and runtime edges", () => {
  let pg: PGlite;
  let db: ReturnType<typeof drizzle>;
  let appDbCalls: number;
  let viewerDbCalls: number;

  function buildMountedApp() {
    const publicRoutes = createPublicRoutes({
      schema,
      projectionSchema: ProjectionSchema,
      withViewerDb: (_c, run) => {
        viewerDbCalls += 1;
        return run(db);
      },
    });

    const adminRoutes = createAdminRoutes({
      schema,
      payloadSchema: PayloadSchema,
      projectionSchema: ProjectionSchema,
      resourceSegment: "models",
      withAppDb: (_c, run) => {
        appDbCalls += 1;
        return run(db);
      },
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
    });

    const parent = new OpenAPIHono().route("/", publicRoutes).route("/api", adminRoutes);
    parent.doc("/openapi.json", {
      openapi: "3.0.0",
      info: { title: "Host API", version: "1.0.0" },
    });
    parent.doc31("/openapi-31.json", {
      openapi: "3.1.0",
      info: { title: "Host API", version: "1.0.0" },
    });
    return parent;
  }

  beforeEach(async () => {
    pg = new PGlite();
    db = drizzle(pg);
    appDbCalls = 0;
    viewerDbCalls = 0;

    await pg.exec(`
      BEGIN;
      ${schema.generateTablesDdl()}
      ${schema.generateSecurityDdl()}
      COMMIT;
    `);

    await pg.exec(`
      INSERT INTO entitlement.dependency_versions (id, dependency_id, owner_id, redistribution_enabled)
      VALUES ('dep-v1', 'dep-1', 'owner-b', TRUE);

      INSERT INTO publication.resources (id, owner_id, name, head_version_id)
      VALUES ('res-1', 'owner-a', 'Resource A', 'v1');

      INSERT INTO publication.resource_versions (id, resource_id, payload, public_projection)
      VALUES (
        'v1', 'res-1',
        '{"title":"Public V1","refs":["dep-v1"],"provenance":{"secret":"private-notes"}}'::jsonb,
        '{"title":"Public V1"}'::jsonb
      );

      INSERT INTO publication.version_dependency_refs (version_id, dependency_version_id)
      VALUES ('v1', 'dep-v1');
    `);
  });

  afterEach(async () => {
    await pg.close();
  });

  test("mounted parent OpenAPIHono emits exact /openapi.json (3.0 & 3.1) paths and single-source schemas", async () => {
    const app = buildMountedApp();

    for (const docPath of ["/openapi.json", "/openapi-31.json"]) {
      const res = await app.request(docPath);
      expect(res.status).toBe(200);
      const spec = (await res.json()) as {
        openapi: string;
        paths: Record<string, Record<string, unknown>>;
      };

      expect(Object.keys(spec.paths).toSorted()).toEqual([
        "/api/dependencies/versions/{dependencyVersionId}/redistribution",
        "/api/models/{resourceId}/public-links",
        "/api/models/{resourceId}/public-links/{linkId}",
        "/api/models/{resourceId}/versions",
        "/p/{token}",
      ]);

      // POST /versions omits dependencyVersionIds (fail-closed single source of truth)
      const saveOp = spec.paths["/api/models/{resourceId}/versions"]?.post as {
        requestBody: {
          content: {
            "application/json": { schema: { properties: Record<string, unknown> } };
          };
        };
      };
      const saveProps = saveOp.requestBody.content["application/json"].schema.properties;
      expect(Object.keys(saveProps).toSorted()).toEqual([
        "expectedHeadVersionId",
        "newVersionId",
        "payload",
      ]);
      expect("dependencyVersionIds" in saveProps).toBe(false);

      // PATCH /redistribution documents disclosureAccepted and 422
      const redistOp = spec.paths["/api/dependencies/versions/{dependencyVersionId}/redistribution"]
        ?.patch as {
        requestBody: {
          content: {
            "application/json": { schema: { properties: Record<string, unknown> } };
          };
        };
        responses: Record<string, unknown>;
      };
      expect(
        "disclosureAccepted" in redistOp.requestBody.content["application/json"].schema.properties,
      ).toBe(true);
      expect("422" in redistOp.responses).toBe(true);
    }

    // Custom Hono colon-style path option still normalizes to OpenAPI {token} syntax
    const customParent = new OpenAPIHono().route(
      "/",
      createPublicRoutes({
        schema,
        projectionSchema: ProjectionSchema,
        path: "/share/:token",
        withViewerDb: (_c, run) => run(db),
      }),
    );
    const customDoc = customParent.getOpenAPIDocument({
      openapi: "3.0.0",
      info: { title: "Custom", version: "1.0.0" },
    });
    expect(Object.keys(customDoc.paths ?? {})).toEqual(["/share/{token}"]);
  });

  test("redacts token examples and private provenance from generated OpenAPI docs", async () => {
    const app = buildMountedApp();

    type OpenApiSchemaObj = {
      $ref?: string;
      properties?: Record<string, Record<string, unknown>>;
      example?: unknown;
      examples?: unknown;
    };

    for (const docPath of ["/openapi.json", "/openapi-31.json"]) {
      const spec = (await (await app.request(docPath)).json()) as {
        paths: Record<string, Record<string, unknown>>;
        components?: { schemas?: Record<string, OpenApiSchemaObj> };
      };

      const resolveSchema = (s: OpenApiSchemaObj | undefined): OpenApiSchemaObj | undefined => {
        if (!s) return undefined;
        if (s.$ref?.startsWith("#/components/schemas/")) {
          const name = s.$ref.slice("#/components/schemas/".length);
          return spec.components?.schemas?.[name];
        }
        return s;
      };

      // 1. GET /p/{token} parameter has no example/examples and 200 schema has no private fields
      const getPublic = spec.paths["/p/{token}"]?.get as {
        parameters: Array<{
          name: string;
          example?: unknown;
          examples?: unknown;
          schema: Record<string, unknown>;
        }>;
        responses: Record<
          string,
          {
            headers?: Record<string, unknown>;
            content?: { "application/json": { schema: OpenApiSchemaObj } };
          }
        >;
      };

      const tokenParam = getPublic.parameters.find((p) => p.name === "token");
      expect(tokenParam).toBeDefined();
      expect(tokenParam?.example).toBeUndefined();
      expect(tokenParam?.examples).toBeUndefined();
      expect(tokenParam?.schema.example).toBeUndefined();
      expect(tokenParam?.schema.examples).toBeUndefined();

      const public200Schema = resolveSchema(
        getPublic.responses["200"]?.content?.["application/json"].schema,
      );
      expect(public200Schema).toBeDefined();
      expect(JSON.stringify(public200Schema)).not.toContain("provenance");
      expect(JSON.stringify(public200Schema)).not.toContain("secret");
      expect(getPublic.responses["200"]?.headers?.["Cache-Control"]).toBeDefined();
      expect(getPublic.responses["404"]?.headers?.["Cache-Control"]).toBeDefined();

      // 2. POST /public-links 201 token property (via $ref or inline) has no example/examples and documents Cache-Control
      const createLink = spec.paths["/api/models/{resourceId}/public-links"]?.post as {
        responses: Record<
          string,
          {
            headers?: Record<string, unknown>;
            content?: { "application/json": { schema: OpenApiSchemaObj } };
          }
        >;
      };
      const createLink201Schema = resolveSchema(
        createLink.responses["201"]?.content?.["application/json"].schema,
      );
      const tokenProp = createLink201Schema?.properties?.token;
      expect(tokenProp).toBeDefined();
      expect(tokenProp?.example).toBeUndefined();
      expect(tokenProp?.examples).toBeUndefined();
      expect(createLink.responses["201"]?.headers?.["Cache-Control"]).toBeDefined();

      // 3. No example/examples key exists anywhere in the generated spec
      const serialized = JSON.stringify(spec);
      expect(serialized).not.toContain('"example":');
      expect(serialized).not.toContain('"examples":');
    }
  });

  test("preserves typed hc inference and response typings across mounted parent.route()", async () => {
    const app = buildMountedApp();
    const client = hc<typeof app>("http://localhost", {
      fetch: (input: string | URL | Request, init?: RequestInit) => app.request(input, init),
    });

    // Compile-time hc request & response type assertions
    type PublicGet200 = InferResponseType<(typeof client.p)[":token"]["$get"], 200>;
    type PublicGet404 = InferResponseType<(typeof client.p)[":token"]["$get"], 404>;
    type SaveVersion201 = InferResponseType<
      (typeof client.api.models)[":resourceId"]["versions"]["$post"],
      201
    >;
    type SaveVersionReq = InferRequestType<
      (typeof client.api.models)[":resourceId"]["versions"]["$post"]
    >;
    type CreateLink201 = InferResponseType<
      (typeof client.api.models)[":resourceId"]["public-links"]["$post"],
      201
    >;
    type UpdateLink200 = InferResponseType<
      (typeof client.api.models)[":resourceId"]["public-links"][":linkId"]["$put"],
      200
    >;
    type RevokeLink200 = InferResponseType<
      (typeof client.api.models)[":resourceId"]["public-links"][":linkId"]["$delete"],
      200
    >;
    type Redist200 = InferResponseType<
      (typeof client.api.dependencies.versions)[":dependencyVersionId"]["redistribution"]["$patch"],
      200
    >;

    assertType<Equal<PublicGet200, { title: string }>>();
    assertType<Equal<PublicGet404, { error: "not_found" }>>();
    assertType<Equal<SaveVersion201["createdAt"], string>>();
    assertType<
      Equal<"dependencyVersionIds" extends keyof SaveVersionReq["json"] ? true : false, false>
    >();
    assertType<Equal<CreateLink201["token"], string>>();
    assertType<Equal<keyof UpdateLink200, "publicationId" | "versionId">>();
    assertType<Equal<RevokeLink200["revokedAt"], string>>();
    assertType<Equal<Redist200["enabled"], boolean>>();

    // Runtime round-trip through typed hc client
    const saveRes = await client.api.models[":resourceId"].versions.$post(
      {
        param: { resourceId: "res-1" },
        json: {
          expectedHeadVersionId: "v1",
          newVersionId: "v2",
          payload: { title: "Typed V2", refs: ["dep-v1"], provenance: { secret: "hidden" } },
        },
      },
      { headers: { "x-test-user": "owner-a" } },
    );
    expect(saveRes.status).toBe(201);
    const saved = await saveRes.json();
    if ("versionId" in saved) {
      expect(saved.versionId).toBe("v2");
      expect(typeof saved.createdAt).toBe("string");
    } else {
      throw new Error("Expected 201 version payload");
    }

    const createRes = await client.api.models[":resourceId"]["public-links"].$post(
      {
        param: { resourceId: "res-1" },
        json: { expectedHeadVersionId: "v2", disclosureAccepted: true },
      },
      { headers: { "x-test-user": "owner-a" } },
    );
    expect(createRes.status).toBe(201);
    const created = await createRes.json();
    if (!("token" in created)) {
      throw new Error("Expected 201 link payload");
    }

    const pubRes = await client.p[":token"].$get({ param: { token: created.token } });
    expect(pubRes.status).toBe(200);
    expect(await pubRes.json()).toEqual({ title: "Typed V2" });

    const disableRes = await client.api.dependencies.versions[
      ":dependencyVersionId"
    ].redistribution.$patch(
      {
        param: { dependencyVersionId: "dep-v1" },
        json: { enabled: false, disclosureAccepted: true },
      },
      { headers: { "x-test-user": "owner-b" } },
    );
    expect(disableRes.status).toBe(200);

    const blockedRes = await client.p[":token"].$get({ param: { token: created.token } });
    expect(blockedRes.status).toBe(404);
    expect(blockedRes.headers.get("cache-control")).toBe("no-store");
    expect(await blockedRes.json()).toEqual({ error: "not_found" });

    const revokeRes = await client.api.models[":resourceId"]["public-links"][":linkId"].$delete(
      { param: { resourceId: "res-1", linkId: created.linkId } },
      { headers: { "x-test-user": "owner-a" } },
    );
    expect(revokeRes.status).toBe(200);
    const revoked = await revokeRes.json();
    if ("revokedAt" in revoked) {
      expect(revoked.alreadyRevoked).toBe(false);
      expect(typeof revoked.revokedAt).toBe("string");
    } else {
      throw new Error("Expected 200 revoke payload");
    }
  });

  test("preserves auth-before-DB and enforces strict Content-Type (415) on authenticated JSON endpoints", async () => {
    const app = buildMountedApp();

    // Unauthenticated requests return 401 BEFORE touching appDb, even with unsupported Content-Type or bad JSON
    const unauthJson = await app.request("/api/models/res-1/versions", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        expectedHeadVersionId: "v1",
        payload: { title: "X", provenance: { secret: "s" } },
      }),
    });
    expect(unauthJson.status).toBe(401);
    expect(await unauthJson.json()).toEqual({ error: "unauthorized" });

    const unauthText = await app.request("/api/models/res-1/versions", {
      method: "POST",
      headers: { "content-type": "text/plain" },
      body: "not json",
    });
    expect(unauthText.status).toBe(401);
    expect(await unauthText.json()).toEqual({ error: "unauthorized" });
    expect(appDbCalls).toBe(0);

    // Authenticated request with unsupported Content-Type returns 415 BEFORE touching appDb
    const unsupportedCt = await app.request("/api/models/res-1/versions", {
      method: "POST",
      headers: {
        "content-type": "text/plain",
        "x-test-user": "owner-a",
      },
      body: JSON.stringify({
        expectedHeadVersionId: "v1",
        payload: { title: "X", provenance: { secret: "s" } },
      }),
    });
    expect(unsupportedCt.status).toBe(415);

    const missingCt = await app.request("/api/models/res-1/versions", {
      method: "POST",
      headers: { "x-test-user": "owner-a" },
      body: JSON.stringify({
        expectedHeadVersionId: "v1",
        payload: { title: "X", provenance: { secret: "s" } },
      }),
    });
    expect(missingCt.status).toBe(415);

    // Authenticated request with invalid JSON schema returns 400 { error: "invalid_request" } BEFORE appDb
    const badSchema = await app.request("/api/models/res-1/versions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-user": "owner-a",
      },
      body: JSON.stringify({ expectedHeadVersionId: "" }),
    });
    expect(badSchema.status).toBe(400);
    expect(await badSchema.json()).toEqual({ error: "invalid_request" });
    expect(appDbCalls).toBe(0);

    // Malformed public token returns exact uniform no-store 404 BEFORE viewerDb
    const malformed = await app.request("/p/bad");
    expect(malformed.status).toBe(404);
    expect(malformed.headers.get("cache-control")).toBe("no-store");
    expect(malformed.headers.get("content-type")).toBe("application/json");
    expect(await malformed.text()).toBe('{"error":"not_found"}');
    expect(viewerDbCalls).toBe(0);
  });
});
