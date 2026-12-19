import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

function runNodeEsm(script: string) {
  const proc = spawnSync("node", ["--input-type=module", "-e", script], {
    cwd: process.cwd(),
    encoding: "utf8",
  });
  return {
    status: proc.status,
    stdout: proc.stdout,
    stderr: proc.stderr,
  };
}

describe("packaged dist/ Node ESM import-order independence", () => {
  const distHonoUrl = `file://${resolve(process.cwd(), "dist/hono/index.js")}`;
  const distSchemaUrl = `file://${resolve(process.cwd(), "dist/schema/index.js")}`;

  test("imports dist/hono/index.js first in a fresh Node ESM process and generates mounted OpenAPI 3.1/3.0 specs", () => {
    const script = `
      import assert from "node:assert/strict";
      // Deliberately import @gavmor/exequatur/hono BEFORE @hono/zod-openapi or zod
      import { createAdminRoutes, createPublicRoutes } from ${JSON.stringify(distHonoUrl)};
      import { createExequaturSchema } from ${JSON.stringify(distSchemaUrl)};
      import { OpenAPIHono } from "@hono/zod-openapi";
      import { z } from "zod";

      const schema = createExequaturSchema();
      const payloadSchema = z.object({ title: z.string().min(1) });
      const projectionSchema = z.object({ title: z.string().min(1) });

      const app = new OpenAPIHono()
        .route(
          "/api/public",
          createPublicRoutes({
            publicationSchema: schema.config.publicationSchema,
            projectionSchema,
            path: "/:token",
            withViewerDb: async () => { throw new Error("unexpected viewer db"); },
          }),
        )
        .route(
          "/api",
          createAdminRoutes({
            schema,
            payloadSchema,
            projectionSchema,
            resourceSegment: "models",
            dependencySegment: "libraries",
            openApiSecurity: [{ sessionCookie: [] }],
            withAppDb: async () => { throw new Error("unexpected app db"); },
            getOwnerId: async (c) => c.req.header("x-test-user"),
            resolveDependencies: () => [],
          }),
        );

      const doc31 = app.getOpenAPI31Document({
        openapi: "3.1.0",
        info: { title: "Packaged ESM Check", version: "1.0.0" },
      });
      const doc30 = app.getOpenAPIDocument({
        openapi: "3.0.0",
        info: { title: "Packaged ESM Check", version: "1.0.0" },
      });

      const expectedPaths = [
        "/api/libraries/versions/{dependencyVersionId}/redistribution",
        "/api/models/{resourceId}/public-links",
        "/api/models/{resourceId}/public-links/{linkId}",
        "/api/models/{resourceId}/versions",
        "/api/public/{token}",
      ];
      assert.deepEqual(Object.keys(doc31.paths ?? {}).sort(), expectedPaths);
      assert.deepEqual(Object.keys(doc30.paths ?? {}).sort(), expectedPaths);

      // Verify cloned path param schemas preserve minLength: 1 and param metadata in OpenAPI 3.1 & 3.0
      for (const doc of [doc31, doc30]) {
        const putParams = doc.paths["/api/models/{resourceId}/public-links/{linkId}"].put.parameters;
        assert.deepEqual(
          putParams.map((p) => ({ name: p.name, in: p.in, required: p.required, minLength: p.schema.minLength })),
          [
            { name: "resourceId", in: "path", required: true, minLength: 1 },
            { name: "linkId", in: "path", required: true, minLength: 1 },
          ],
        );
        const patchParams =
          doc.paths["/api/libraries/versions/{dependencyVersionId}/redistribution"].patch.parameters;
        assert.deepEqual(
          patchParams.map((p) => ({ name: p.name, in: p.in, required: p.required, minLength: p.schema.minLength })),
          [{ name: "dependencyVersionId", in: "path", required: true, minLength: 1 }],
        );
        // Verify nested branded schemas in components & optional fields also render cleanly
        assert.equal(doc.components?.schemas?.ExequaturSaveVersionResponse?.properties?.versionId?.minLength, 1);
        assert.equal(
          doc.components?.schemas?.ExequaturEntitlementDeniedError?.properties?.dependencyVersionIds?.items?.minLength,
          1,
        );
      }

      // Verify runtime boundaries without touching DB
      const badTok = await app.request("/api/public/short");
      assert.equal(badTok.status, 404);
      assert.equal(badTok.headers.get("cache-control"), "no-store");
      assert.deepEqual(await badTok.json(), { error: "not_found" });

      const unauth = await app.request("/api/models/m1/versions", { method: "POST" });
      assert.equal(unauth.status, 401);
      assert.equal(unauth.headers.get("cache-control"), "no-store");
      assert.deepEqual(await unauth.json(), { error: "unauthorized" });

      const badCt = await app.request("/api/models/m1/versions", {
        method: "POST",
        headers: { "content-type": "application/json;", "x-test-user": "owner-a" },
        body: "{}",
      });
      assert.equal(badCt.status, 415);
      assert.deepEqual(await badCt.json(), { error: "unsupported_media_type" });

      console.log("PACKAGED_ESM_OK");
    `;

    const res = runNodeEsm(script);
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe("PACKAGED_ESM_OK");
  });

  test("imports dist/schema/index.js before dist/hono/index.js in a fresh Node ESM process", () => {
    const script = `
      import assert from "node:assert/strict";
      // Force shared types chunk to evaluate with unextended zod BEFORE loading /hono
      const { createExequaturSchema } = await import(${JSON.stringify(distSchemaUrl)});
      const { createAdminRoutes, createPublicRoutes } = await import(${JSON.stringify(distHonoUrl)});
      const { OpenAPIHono } = await import("@hono/zod-openapi");
      const { z } = await import("zod");

      const schema = createExequaturSchema();
      const payloadSchema = z.object({ title: z.string().min(1) });
      const projectionSchema = z.object({ title: z.string().min(1) });

      const app = new OpenAPIHono()
        .route(
          "/api/public",
          createPublicRoutes({
            publicationSchema: schema.config.publicationSchema,
            projectionSchema,
            path: "/:token",
            withViewerDb: async () => null,
          }),
        )
        .route(
          "/api",
          createAdminRoutes({
            schema,
            payloadSchema,
            projectionSchema,
            resourceSegment: "models",
            dependencySegment: "libraries",
            withAppDb: async () => { throw new Error("unexpected app db"); },
            getOwnerId: async () => undefined,
            resolveDependencies: () => [],
          }),
        );

      const doc = app.getOpenAPI31Document({
        openapi: "3.1.0",
        info: { title: "Schema-First ESM Check", version: "1.0.0" },
      });
      const doc30 = app.getOpenAPIDocument({
        openapi: "3.0.0",
        info: { title: "Schema-First ESM Check", version: "1.0.0" },
      });
      assert.equal(Object.keys(doc.paths ?? {}).length, 5);
      assert.equal(Object.keys(doc30.paths ?? {}).length, 5);
      assert.equal(
        doc.paths["/api/models/{resourceId}/versions"].post.parameters[0].schema.minLength,
        1,
      );
      assert.equal(
        doc.paths["/api/libraries/versions/{dependencyVersionId}/redistribution"].patch.parameters[0].schema.minLength,
        1,
      );
      console.log("SCHEMA_FIRST_ESM_OK");
    `;

    const res = runNodeEsm(script);
    expect(res.stderr).toBe("");
    expect(res.status).toBe(0);
    expect(res.stdout.trim()).toBe("SCHEMA_FIRST_ESM_OK");
  });
});
