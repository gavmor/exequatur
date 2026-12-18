import type { SQL } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";

declare const brand: unique symbol;

export type Brand<T, B extends string> = T & { readonly [brand]: B };

export type OwnerId = Brand<string, "OwnerId">;
export type ResourceId = Brand<string, "ResourceId">;
export type VersionId = Brand<string, "VersionId">;
export type DependencyId = Brand<string, "DependencyId">;
export type DependencyVersionId = Brand<string, "DependencyVersionId">;
export type LinkId = Brand<string, "LinkId">;
export type PublicationId = Brand<string, "PublicationId">;
export type TokenHash = Brand<string, "TokenHash">;

export type ExequaturError =
  | {
      type: "conflict";
      reason: "stale_head" | "stale_publication" | "link_revoked";
    }
  | {
      type: "entitlement_denied";
      dependencyVersionIds: DependencyVersionId[];
    }
  | { type: "not_found" }
  | { type: "disclosure_required" };

/**
 * Accepts any Drizzle PostgreSQL database or transaction instance
 * (PGlite, postgres.js, node-postgres, Neon, etc.).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type PgDbOrTx = PgDatabase<PgQueryResultHKT, any, any>;

/**
 * Minimal structural interface for a least-privilege `public_viewer` connection.
 */
export interface PgViewerConnection {
  execute(query: SQL): Promise<unknown>;
}

/**
 * Normalizes `db.execute(...)` results across Drizzle PostgreSQL drivers
 * (`postgres.js` returns an array; `pglite`/`node-postgres` return `{ rows }`).
 */
export function extractRows<T>(result: unknown): T[] {
  if (Array.isArray(result)) {
    return result as T[];
  }
  if (
    result !== null &&
    typeof result === "object" &&
    "rows" in result &&
    Array.isArray((result as { rows: unknown }).rows)
  ) {
    return (result as { rows: T[] }).rows;
  }
  return [];
}
