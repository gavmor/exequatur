# @gavmor/exequatur

Thin, domain-agnostic PostgreSQL + Drizzle library for capability-bound public publishing with cross-owner pinned dependency entitlements.

`@gavmor/exequatur` owns **deterministic lock ordering, composite foreign keys, the fail-closed `SECURITY DEFINER` read function, and read-only boundary auditing**, while the host application owns authentication, HTTP routing, token minting, and payload sanitization.

## Installation

Published to GitHub Packages (`@gavmor/exequatur`). Add the scope registry to `.npmrc`:

```ini
@gavmor:registry=https://npm.pkg.github.com
```

Then install with your package manager:

```bash
bun add @gavmor/exequatur drizzle-orm neverthrow zod
```

## Subpath Exports

There is intentionally no root `"."` barrel export so public-read workers can import `./reader` without pulling in the writer or privileged schema tables. All five runtime subpaths bundle cleanly for `workerd` (Cloudflare Workers) without CJS/`__dirname` hazards:

- `@gavmor/exequatur/schema` — Drizzle schemas/tables (`entitlement`, `publication`) and idempotent PG16+ `generateSecurityDdl()` / `generateFunctionReplacementDdl()` (deferrable composite FKs, least-privilege roles, column-scoped grants, and `get_public_projection(text)` with `SET search_path = ''` and `SET row_security = off`), using Drizzle's `PgDialect` for identifier/literal quoting.
- `@gavmor/exequatur/writer` — Transactional mutations (`saveVersion`, `createPublicLink`, `updatePublicLinkToNewest`, `updatePublicLinkToHead`, `updatePublicLinkToVersion`, `revokePublicLink`, `setDependencyRedistribution`) returning `neverthrow` `ResultAsync` values and enforcing the global lock DAG (`resources` → `public_links` → `dependency_versions ORDER BY id FOR SHARE`). `saveVersion` accepts an in-transaction `resolveDependencies(tx, ...)` callback invoked after `lockActiveResource` and head CAS (atomic against TOCTOU drift only when the host dependency catalog lives in the same Postgres database and is queried via `tx`).
- `@gavmor/exequatur/reader` — Capability-bound `createExequaturReader()` calling `get_public_projection($1)` on a dedicated, least-privilege `public_viewer` connection.
- `@gavmor/exequatur/audit` — Framework-agnostic, 100% read-only `auditSecurityBoundary()` and `assertSecurityBoundary()` for host migration CI tests and pre-cutover staging verification (checks role flags/memberships, function metadata & ACLs, definer payload isolation, RLS posture, composite FKs, and optional live `viewerDb` probing).
- `@gavmor/exequatur/hono` — Optional `OpenAPIHono` route factories (`createPublicRoutes` and `createAdminRoutes`), single-source Zod OpenAPI schemas, bearer token minting/hashing (`mintBearerToken`, `hashBearerToken`), uniform `Cache-Control: no-store` 404 responses, and `mapExequaturError()`. Keeps `hono` and `@hono/zod-openapi` as optional peer dependencies. Mounting the returned `OpenAPIHono` subapps via a parent `OpenAPIHono.route()` preserves `/openapi.json` paths and typed `hc` inference. `createAdminRoutes` fails closed by requiring `resolveDependencies(tx, ...)` (hosts without dependencies pass `() => []`), omitting `dependencyVersionIds` from the `POST .../versions` body, and requiring `disclosureAccepted: true` on `PATCH .../redistribution` for both enable and disable (`422 disclosure_required`).

## Usage

### Schema & Security DDL

```ts
import { createExequaturSchema } from "@gavmor/exequatur/schema";

interface ResourcePayload {
  title: string;
  provenance: { internalAuthorEmail: string };
}

interface PublicProjection {
  title: string;
}

export const exequaturSchema = createExequaturSchema<ResourcePayload, PublicProjection>();

// Apply inside a migration transaction after creating the Drizzle tables:
const securityDdl = exequaturSchema.generateSecurityDdl();
```

### Transactional Writer (Authenticated Routes)

```ts
import { createExequaturWriter } from "@gavmor/exequatur/writer";
import { z } from "zod";

const PublicProjectionSchema = z.object({
  title: z.string(),
});

export const writer = createExequaturWriter({
  schema: exequaturSchema,
  projectionSchema: PublicProjectionSchema,
  allowVersionRollback: false,
});
```

### Public Reader (Least-Privilege `public_viewer` Connection)

```ts
import { createExequaturReader, TokenHashSchema } from "@gavmor/exequatur/reader";

// No `./schema` import needed in public-read Workers
export const reader = createExequaturReader({
  publicationSchema: "publication",
  projectionSchema: PublicProjectionSchema,
});

const tokenHash = TokenHashSchema.parse(sha256Hex);
const projection = await reader.getPublicProjection(viewerDb, tokenHash);
```

### Hono / OpenAPI Route Factories (Optional `./hono` Subpath)

```ts
import { createAdminRoutes, createPublicRoutes } from "@gavmor/exequatur/hono";
import { OpenAPIHono } from "@hono/zod-openapi";

const app = new OpenAPIHono<{ Bindings: Env }>()
  .route(
    "/",
    createPublicRoutes({
      projectionSchema: PublicProjectionSchema,
      withViewerDb: (c, run) => withHyperdriveDb(c, c.env.PUBLIC_HYPERDRIVE, run),
    }),
  )
  .route(
    "/api",
    createAdminRoutes({
      schema: exequaturSchema,
      payloadSchema: ResourcePayloadSchema,
      projectionSchema: PublicProjectionSchema,
      withAppDb: (c, run) => withHyperdriveDb(c, c.env.APP_HYPERDRIVE, run),
      getOwnerId: (c) => resolveSessionUser(c)?.id,
      // Optional OpenAPI security requirement attached to admin routes only (public GET always emits `security: []`).
      openApiSecurity: [{ sessionCookie: [] }],
      // Required fail-closed resolver running inside saveVersion's tx after lockActiveResource.
      // Atomic against TOCTOU drift only when the catalog lives in the same Postgres and uses `tx`.
      // Hosts without dependencies explicitly pass `() => []`.
      resolveDependencies: (tx, ctx) => resolveHostDependencies(tx, ctx),
    }),
  );

app.doc("/openapi.json", {
  openapi: "3.0.0",
  info: { title: "Host API", version: "1.0.0" },
});
```

> **Recursive host schemas (`z.json()` / `z.lazy(...)`):** `@asteasolutions/zod-to-openapi` can overflow the call stack when generating OpenAPI schemas for unannotated recursive types like `z.record(z.string(), z.json()).optional()`. Annotate those fields with native Zod metadata (e.g. `z.record(z.string(), z.json()).optional().meta({ type: "object", additionalProperties: true })`) to keep full runtime `z.json()` validation while emitting clean OpenAPI 3.1/3.0 without a custom generator.

### Read-Only Boundary Audit (Host Migration CI & Staging Cutover)

```ts
import { assertSecurityBoundary } from "@gavmor/exequatur/audit";

await assertSecurityBoundary({
  adminDb: migratorDb,
  viewerDb,
  migratorRole: "app_migrator",
});
```

## Development

```bash
bun install
bun run build       # ESM bundle + .d.ts declarations into dist/
bun run typecheck   # bun check (TypeScript 7)
bun run lint        # oxlint
bun run fmt         # oxfmt
bun run verify      # typecheck + lint + fmt:check + build
bun run test:unit   # PGlite contract suite + fast-check invariants + edge cases + Hono + workerd bundle checks
bun run test:pg     # Real Postgres 16 security gate + PG16 CREATEROLE lifecycle + audit tests
```
