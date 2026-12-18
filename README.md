# @gavmor/exequatur

Thin, domain-agnostic PostgreSQL + Drizzle library for capability-bound public publishing with cross-owner pinned dependency entitlements.

`@gavmor/exequatur` owns **deterministic lock ordering, composite foreign keys, the fail-closed `SECURITY DEFINER` read function, and reusable contract/security test suites**, while the host application owns authentication, HTTP routing, token minting, and payload sanitization.

## Subpath Exports

There is intentionally no root `"."` barrel export so public-read workers can import `./reader` without pulling in the writer or privileged schema tables:

- `@gavmor/exequatur/schema` — Drizzle schemas/tables (`entitlement`, `publication`) and idempotent `generateSecurityDdl()` (deferrable composite FKs, least-privilege roles, column-scoped grants, and `get_public_projection(text)`).
- `@gavmor/exequatur/writer` — Transactional mutations (`saveVersion`, `createPublicLink`, `updatePublicLinkToNewest`, `updatePublicLinkToVersion`, `revokePublicLink`, `setDependencyRedistribution`) returning `neverthrow` `ResultAsync` values and enforcing the global lock DAG (`resources` → `public_links` → `dependency_versions ORDER BY id FOR SHARE`).
- `@gavmor/exequatur/reader` — Capability-bound `createExequaturReader()` calling `get_public_projection($1)` on a dedicated, least-privilege `public_viewer` connection.
- `@gavmor/exequatur/testing` — Reusable `bun:test` release-gate suites:
  - `registerContractSuite()` — PGlite domain contract suite (Cases `7.01`–`7.14`) plus a `fast-check` stateful property-based invariant test.
  - `registerPostgresSecurityGate()` — Real PostgreSQL security gate (Cases `7.15`–`7.20`) verifying role isolation, `SECURITY DEFINER` grants, fail-closed RLS visibility, deferred composite FKs, multi-connection lock races, and snapshot boundaries.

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

// Apply once in your SQL migrations after creating the Drizzle tables:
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
import { createExequaturReader } from "@gavmor/exequatur/reader";

// No `./schema` import needed in public-read Workers
export const reader = createExequaturReader<PublicProjection>({
  publicationSchema: "publication",
});

const projection = await reader.getPublicProjection(viewerDb, tokenHash);
```

## Development

```bash
bun install
bun run build       # ESM bundle + .d.ts declarations into dist/
bun run typecheck   # bun check (TypeScript 7)
bun run lint        # oxlint
bun run fmt         # oxfmt
bun run verify      # typecheck + lint + fmt:check + build
bun run test:unit   # PGlite contract suite + fast-check stateful invariants
bun run test:pg     # Real Postgres 16 security gate (@testcontainers/postgresql)
```
