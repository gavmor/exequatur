import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { PGlite } from "@electric-sql/pglite";
import { OpenAPIHono } from "@hono/zod-openapi";
import { drizzle } from "drizzle-orm/pglite";
import type { InferRequestType, InferResponseType } from "hono";
import { hc } from "hono/client";
import { HTTPException } from "hono/http-exception";
import { z } from "zod";

import {
  createAdminRoutes,
  createPublicRoutes,
  type DependencyResolutionResult,
} from "../src/hono/index.js";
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
      path: "/:token",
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
      dependencySegment: "libraries",
      openApiSecurity: [{ sessionCookie: [] }],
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
              status: ref === "missing-dep" ? 404 : 422,
              body:
                ref === "missing-dep"
                  ? { error: "not_found" }
                  : { error: "unknown_dependency_ref", ref },
            };
          }
        }
        return payload.refs.map((ref) => DependencyVersionIdSchema.parse(ref));
      },
    });

    const parent = new OpenAPIHono();
    // Mirror Jug's strict onError handler: non-400 HTTPExceptions map to 503.
    parent.onError((error, c) =>
      error instanceof HTTPException && error.status === 400
        ? c.json({ error: "invalid_request" }, 400, { "cache-control": "no-store" })
        : c.json({ error: "unavailable" }, 503, { "cache-control": "no-store" }),
    );
    parent.openAPIRegistry.registerComponent("securitySchemes", "sessionCookie", {
      type: "apiKey",
      in: "cookie",
      name: "jug_session",
    });

    const mounted = parent.route("/api/public", publicRoutes).route("/api", adminRoutes);
    mounted.doc("/openapi-30.json", {
      openapi: "3.0.0",
      info: { title: "Host API", version: "1.0.0" },
    });
    mounted.doc31("/openapi.json", {
      openapi: "3.1.0",
      info: { title: "Host API", version: "1.0.0" },
    });
    return mounted;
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

  test("mounted parent OpenAPIHono emits exact /openapi.json (3.1 & 3.0) paths, raw-string token schema, and single-source schemas", async () => {
    const app = buildMountedApp();

    for (const docPath of ["/openapi.json", "/openapi-30.json"]) {
      const res = await app.request(docPath);
      expect(res.status).toBe(200);
      const spec = (await res.json()) as {
        openapi: string;
        paths: Record<string, Record<string, unknown>>;
      };

      expect(Object.keys(spec.paths).toSorted()).toEqual([
        "/api/libraries/versions/{dependencyVersionId}/redistribution",
        "/api/models/{resourceId}/public-links",
        "/api/models/{resourceId}/public-links/{linkId}",
        "/api/models/{resourceId}/versions",
        "/api/public/{token}",
      ]);

      // GET /api/public/{token} documents raw bearer string regex (no Zod transform in JSON Schema)
      const getPublic = spec.paths["/api/public/{token}"]?.get as {
        parameters: Array<{
          name: string;
          in: string;
          required?: boolean;
          schema: { type?: string; pattern?: string; description?: string };
        }>;
      };
      expect(getPublic.parameters).toHaveLength(1);
      expect(getPublic.parameters[0]?.name).toBe("token");
      expect(getPublic.parameters[0]?.in).toBe("path");
      expect(getPublic.parameters[0]?.required).toBe(true);
      expect(getPublic.parameters[0]?.schema).toEqual({
        type: "string",
        pattern: "^[A-Za-z0-9_-]{32,128}$",
        description: "Opaque bearer capability token.",
      });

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

      // PATCH /redistribution documents disclosureAccepted, 415, and 422
      const redistOp = spec.paths["/api/libraries/versions/{dependencyVersionId}/redistribution"]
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
      expect("415" in redistOp.responses).toBe(true);
      expect("422" in redistOp.responses).toBe(true);

      // Verify host-configured openApiSecurity applies to all 5 admin ops while public GET stays security: []
      const specWithComponents = spec as {
        components?: { securitySchemes?: Record<string, unknown> };
        paths: Record<
          string,
          Record<string, { security?: unknown; responses?: Record<string, unknown> }>
        >;
      };
      expect(specWithComponents.components?.securitySchemes?.sessionCookie).toBeDefined();
      expect(specWithComponents.paths["/api/public/{token}"]?.get?.security).toEqual([]);
      for (const [p, m] of [
        ["/api/models/{resourceId}/versions", "post"],
        ["/api/models/{resourceId}/public-links", "post"],
        ["/api/models/{resourceId}/public-links/{linkId}", "put"],
        ["/api/models/{resourceId}/public-links/{linkId}", "delete"],
        ["/api/libraries/versions/{dependencyVersionId}/redistribution", "patch"],
      ] as const) {
        expect(specWithComponents.paths[p]?.[m]?.security).toEqual([{ sessionCookie: [] }]);
      }
      // All 4 JSON-body admin routes document 415 unsupported_media_type
      for (const [p, m] of [
        ["/api/models/{resourceId}/versions", "post"],
        ["/api/models/{resourceId}/public-links", "post"],
        ["/api/models/{resourceId}/public-links/{linkId}", "put"],
        ["/api/libraries/versions/{dependencyVersionId}/redistribution", "patch"],
      ] as const) {
        expect("415" in (specWithComponents.paths[p]?.[m]?.responses ?? {})).toBe(true);
      }
    }

    // Backwards-compatible v0.4.0-style explicit 2/3 type arguments still compile and emit exact runtime spec,
    // while explicitly demonstrating TypeScript's partial type-argument widening vs full literal hc inference.
    type HostEnv = { Bindings: Record<string, unknown> };
    const partialPublicSub = createPublicRoutes<HostEnv, Projection>({
      schema,
      projectionSchema: ProjectionSchema,
      path: "/:token",
      withViewerDb: (_c, run) => run(db),
    });
    const partialAdminSub = createAdminRoutes<HostEnv, Payload, Projection>({
      schema,
      payloadSchema: PayloadSchema,
      projectionSchema: ProjectionSchema,
      resourceSegment: "models",
      dependencySegment: "libraries",
      withAppDb: (_c, run) => run(db),
      getOwnerId: (c) => c.req.header("x-test-user"),
      resolveDependencies: () => [],
    });
    const explicitPartialApp = new OpenAPIHono<HostEnv>()
      .route("/api/public", partialPublicSub)
      .route("/api", partialAdminSub);
    const explicitDoc = explicitPartialApp.getOpenAPI31Document({
      openapi: "3.1.0",
      info: { title: "Explicit", version: "1.0.0" },
    });
    expect(Object.keys(explicitDoc.paths ?? {}).toSorted()).toEqual([
      "/api/libraries/versions/{dependencyVersionId}/redistribution",
      "/api/models/{resourceId}/public-links",
      "/api/models/{resourceId}/public-links/{linkId}",
      "/api/models/{resourceId}/versions",
      "/api/public/{token}",
    ]);

    // Prove partial explicit type args widen subapp schema keys to string (TypeScript lacks partial generic inference)
    type PartialPublicKeys =
      typeof partialPublicSub extends OpenAPIHono<HostEnv, infer S> ? keyof S : never;
    type PartialAdminSchema =
      typeof partialAdminSub extends OpenAPIHono<HostEnv, infer S> ? S : never;
    type PartialAdminKeys = keyof PartialAdminSchema;
    assertType<Equal<PartialPublicKeys, string>>();
    assertType<Equal<"/:token", PartialPublicKeys> extends false ? true : false>();
    assertType<
      Equal<"/models/:resourceId/versions", PartialAdminKeys> extends false ? true : false
    >();

    // Explicit 3-generic fallback still preserves TPayload (not unknown) for POST .../versions json.payload
    type PartialSavePayload =
      PartialAdminSchema[`/${string}/:resourceId/versions`]["$post"]["input"]["json"]["payload"];
    assertType<Equal<PartialSavePayload, Payload>>();
    assertType<Equal<PartialSavePayload, unknown> extends false ? true : false>();

    // By contrast, omitting redundant type args (or passing the path/segment literals explicitly) preserves exact hc paths
    const explicitFullApp = new OpenAPIHono<HostEnv>()
      .route(
        "/api/public",
        createPublicRoutes<HostEnv, Projection, "/:token">({
          schema,
          projectionSchema: ProjectionSchema,
          path: "/:token",
          withViewerDb: (_c, run) => run(db),
        }),
      )
      .route(
        "/api",
        createAdminRoutes<
          HostEnv,
          Payload,
          Projection,
          z.input<typeof PayloadSchema>,
          "models",
          "libraries"
        >({
          schema,
          payloadSchema: PayloadSchema,
          projectionSchema: ProjectionSchema,
          resourceSegment: "models",
          dependencySegment: "libraries",
          withAppDb: (_c, run) => run(db),
          getOwnerId: (c) => c.req.header("x-test-user"),
          resolveDependencies: () => [],
        }),
      );
    const explicitFullClient = hc<typeof explicitFullApp>("http://localhost");
    type ExplicitFullPublic200 = InferResponseType<
      (typeof explicitFullClient.api.public)[":token"]["$get"],
      200
    >;
    type ExplicitFullRedist200 = InferResponseType<
      (typeof explicitFullClient.api.libraries.versions)[":dependencyVersionId"]["redistribution"]["$patch"],
      200
    >;
    assertType<Equal<ExplicitFullPublic200, { title: string }>>();
    assertType<Equal<ExplicitFullRedist200["enabled"], boolean>>();
  });

  test("redacts token examples, never reflects raw tokens, and excludes private provenance from OpenAPI docs", async () => {
    const app = buildMountedApp();

    // Hit malformed public token before fetching docs; raw token must never appear in /openapi.json
    const malformedToken = "short";
    const malformedRes = await app.request(`/api/public/${malformedToken}`);
    expect(malformedRes.status).toBe(404);
    expect(malformedRes.headers.get("cache-control")).toBe("no-store");
    expect(await malformedRes.json()).toEqual({ error: "not_found" });
    expect(viewerDbCalls).toBe(0);

    type OpenApiSchemaObj = {
      $ref?: string;
      properties?: Record<string, Record<string, unknown>>;
      example?: unknown;
      examples?: unknown;
    };

    for (const docPath of ["/openapi.json", "/openapi-30.json"]) {
      const rawText = await (await app.request(docPath)).text();
      expect(rawText).not.toContain(malformedToken);

      const spec = JSON.parse(rawText) as {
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

      // 1. GET /api/public/{token} parameter has no example/examples and 200 schema has no private fields
      const getPublic = spec.paths["/api/public/{token}"]?.get as {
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
      expect(rawText).not.toContain('"example":');
      expect(rawText).not.toContain('"examples":');
    }
  });

  test("preserves typed hc inference and response typings across dynamically configured literal paths", async () => {
    const app = buildMountedApp();
    const client = hc<typeof app>("http://localhost", {
      fetch: (input: string | URL | Request, init?: RequestInit) => app.request(input, init),
    });

    // Compile-time hc request & response type assertions on custom mounted /api/public/:token, models, libraries
    type PublicGet200 = InferResponseType<(typeof client.api.public)[":token"]["$get"], 200>;
    type PublicGet404 = InferResponseType<(typeof client.api.public)[":token"]["$get"], 404>;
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
      (typeof client.api.libraries.versions)[":dependencyVersionId"]["redistribution"]["$patch"],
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

    // Runtime round-trip through typed hc client (also proves handler hashes raw bearer token)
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

    const pubRes = await client.api.public[":token"].$get({ param: { token: created.token } });
    expect(pubRes.status).toBe(200);
    expect(await pubRes.json()).toEqual({ title: "Typed V2" });

    // Confirm raw bearer token from live mint/read never leaks into /openapi.json
    const liveSpecText = await (await app.request("/openapi.json")).text();
    expect(liveSpecText).not.toContain(created.token);

    const disableRes = await client.api.libraries.versions[
      ":dependencyVersionId"
    ].redistribution.$patch(
      {
        param: { dependencyVersionId: "dep-v1" },
        json: { enabled: false, disclosureAccepted: true },
      },
      { headers: { "x-test-user": "owner-b" } },
    );
    expect(disableRes.status).toBe(200);

    const blockedRes = await client.api.public[":token"].$get({ param: { token: created.token } });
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

  test("preserves auth-before-DB under unsupported content types and enforces 415 on authenticated non-JSON endpoints", async () => {
    const app = buildMountedApp();

    // Unauthenticated requests return 401 no-store BEFORE touching appDb, even with unsupported or missing Content-Type
    for (const headers of [
      { "content-type": "application/json" },
      { "content-type": "text/plain" },
      { "content-type": "application/xml" },
      {} as Record<string, string>,
    ]) {
      const res = await app.request("/api/models/res-1/versions", {
        method: "POST",
        headers,
        body: "not valid json",
      });
      expect(res.status).toBe(401);
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({ error: "unauthorized" });
    }
    expect(appDbCalls).toBe(0);

    // Authenticated request with unsupported, missing, or malformed JSON Content-Type returns normalized JSON 415
    // (never leaking HTTPException(415) into host onError as 503) BEFORE touching appDb
    const authBadCtHeaders: Record<string, string>[] = [
      { "content-type": "text/plain", "x-test-user": "owner-a" },
      { "content-type": "application/xml", "x-test-user": "owner-a" },
      { "content-type": "application/json;", "x-test-user": "owner-a" },
      { "content-type": "application/json ; charset=utf-8", "x-test-user": "owner-a" },
      { "content-type": "application/json; charset=utf-8;", "x-test-user": "owner-a" },
      { "content-type": "application/vnd.foo2+json", "x-test-user": "owner-a" },
      { "x-test-user": "owner-a" },
    ];
    for (const headers of authBadCtHeaders) {
      const res = await app.request("/api/models/res-1/versions", {
        method: "POST",
        headers,
        body: JSON.stringify({
          expectedHeadVersionId: "v1",
          payload: { title: "X", provenance: { secret: "s" } },
        }),
      });
      expect(res.status).toBe(415);
      expect(res.headers.get("content-type")).toBe("application/json");
      expect(res.headers.get("cache-control")).toBe("no-store");
      expect(await res.json()).toEqual({ error: "unsupported_media_type" });
    }

    // Standard application/json; charset=utf-8 is accepted by both requireJsonBody and zod-openapi mediaTypeGate
    const jsonWithCharset = await app.request("/api/models/res-1/versions", {
      method: "POST",
      headers: {
        "content-type": "application/json; charset=utf-8",
        "x-test-user": "owner-a",
      },
      body: JSON.stringify({ expectedHeadVersionId: "" }),
    });
    expect(jsonWithCharset.status).toBe(400);
    expect(await jsonWithCharset.json()).toEqual({ error: "invalid_request" });

    // Authenticated request with malformed JSON returns normalized JSON 400 { error: "invalid_request" } BEFORE appDb
    const malformedJson = await app.request("/api/models/res-1/versions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-user": "owner-a",
      },
      body: "{not valid json",
    });
    expect(malformedJson.status).toBe(400);
    expect(malformedJson.headers.get("content-type")).toBe("application/json");
    expect(malformedJson.headers.get("cache-control")).toBe("no-store");
    expect(await malformedJson.json()).toEqual({ error: "invalid_request" });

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

    // Narrowed resolveDependencies rejection statuses (e.g. 404 from Jug catalog, 422) match OpenAPI & hc types
    const depNotFound = await app.request("/api/models/res-1/versions", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-test-user": "owner-a",
      },
      body: JSON.stringify({
        expectedHeadVersionId: "v1",
        payload: { title: "Missing Dep", refs: ["missing-dep"], provenance: { secret: "s" } },
      }),
    });
    expect(depNotFound.status).toBe(404);
    expect(await depNotFound.json()).toEqual({ error: "not_found" });

    // Compile-time check: resolveDependencies cannot return undocumented status codes like 500
    // @ts-expect-error status is narrowed to 400 | 403 | 404 | 409 | 422
    const badRejection: DependencyResolutionResult = {
      ok: false,
      status: 500,
      body: { error: "internal" },
    };
    void badRejection;

    // Malformed public token returns exact uniform no-store 404 BEFORE viewerDb
    const malformed = await app.request("/api/public/bad");
    expect(malformed.status).toBe(404);
    expect(malformed.headers.get("cache-control")).toBe("no-store");
    expect(malformed.headers.get("content-type")).toBe("application/json");
    expect(await malformed.text()).toBe('{"error":"not_found"}');
    expect(viewerDbCalls).toBe(0);
  });

  test("supports host recursive z.json() fields when annotated with native Zod .meta() without a custom generator", async () => {
    const RecursivePayloadSchema = z.object({
      title: z.string().min(1),
      provenance: z
        .record(z.string(), z.json())
        .optional()
        .meta({ type: "object", additionalProperties: true }),
    });
    type RecursivePayload = z.infer<typeof RecursivePayloadSchema>;

    const recSchema = createExequaturSchema<RecursivePayload, Projection>();
    const recApp = new OpenAPIHono().route(
      "/api",
      createAdminRoutes({
        schema: recSchema,
        payloadSchema: RecursivePayloadSchema,
        projectionSchema: ProjectionSchema,
        resourceSegment: "models",
        dependencySegment: "libraries",
        withAppDb: (_c, run) => run(db),
        getOwnerId: (c) => c.req.header("x-test-user"),
        resolveDependencies: () => [],
      }),
    );

    // OpenAPI 3.1 & 3.0 both emit clean object/additionalProperties without stack overflow
    for (const doc of [
      recApp.getOpenAPI31Document({ openapi: "3.1.0", info: { title: "Rec", version: "1.0.0" } }),
      recApp.getOpenAPIDocument({ openapi: "3.0.0", info: { title: "Rec", version: "1.0.0" } }),
    ]) {
      const reqBody = doc.paths?.["/api/models/{resourceId}/versions"]?.post?.requestBody as {
        content: {
          "application/json": {
            schema: {
              properties: {
                payload: {
                  properties: { provenance: Record<string, unknown> };
                };
              };
            };
          };
        };
      };
      expect(
        reqBody.content["application/json"].schema.properties.payload.properties.provenance,
      ).toEqual({
        type: "object",
        additionalProperties: true,
      });
    }

    // Runtime z.json() record validation stays active (accepts nested JSON, rejects non-object record)
    const validRes = await recApp.request("/api/models/res-1/versions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "owner-a" },
      body: JSON.stringify({
        expectedHeadVersionId: "v1",
        newVersionId: "v2-rec",
        payload: { title: "Recursive", provenance: { nested: [1, true, { ok: "yes" }] } },
      }),
    });
    expect(validRes.status).toBe(201);

    const invalidRes = await recApp.request("/api/models/res-1/versions", {
      method: "POST",
      headers: { "content-type": "application/json", "x-test-user": "owner-a" },
      body: JSON.stringify({
        expectedHeadVersionId: "v2-rec",
        payload: { title: "Bad Provenance", provenance: "not-a-record" },
      }),
    });
    expect(invalidRes.status).toBe(400);
    expect(await invalidRes.json()).toEqual({ error: "invalid_request" });
  });
});
