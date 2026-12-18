import { sql } from "drizzle-orm";
import { extractRows } from "../types.js";
import type { Brand, PgViewerConnection, TokenHash } from "../types.js";

export type { Brand, PgViewerConnection, TokenHash };

const IDENTIFIER_PATTERN = /^[a-z_][a-z0-9_]*$/;

export interface ExequaturReaderConfig {
  /** PostgreSQL schema containing `get_public_projection`. Default: `'publication'`. */
  readonly publicationSchema?: string;
}

export interface ExequaturReader<TProjection> {
  readonly publicationSchema: string;
  /**
   * Calls `SELECT public_projection FROM <publicationSchema>.get_public_projection($1)`
   * on a least-privilege `public_viewer` connection.
   *
   * Returns `null` uniformly for unknown tokens, revoked links, soft-deleted
   * resources, and entitlement-blocked links.
   */
  getPublicProjection(
    viewerDb: PgViewerConnection,
    tokenHash: TokenHash,
  ): Promise<TProjection | null>;
}

/**
 * Creates a capability-bound public reader with zero dependency on the writer
 * or schema table definitions.
 */
export function createExequaturReader<TProjection>(
  config: ExequaturReaderConfig = {},
): ExequaturReader<TProjection> {
  const publicationSchema = config.publicationSchema ?? "publication";
  if (!IDENTIFIER_PATTERN.test(publicationSchema)) {
    throw new Error(
      `Invalid SQL identifier for publicationSchema: "${publicationSchema}". Must match ${IDENTIFIER_PATTERN.source}.`,
    );
  }

  const fnIdent = sql.raw(`"${publicationSchema}"."get_public_projection"`);

  return {
    publicationSchema,

    async getPublicProjection(viewerDb, tokenHash) {
      const result = await viewerDb.execute(
        sql`SELECT public_projection FROM ${fnIdent}(${tokenHash})`,
      );
      const rows = extractRows<{ public_projection: TProjection }>(result);
      const row = rows[0];
      if (!row) {
        return null;
      }
      return row.public_projection;
    },
  };
}
