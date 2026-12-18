import { sql } from "drizzle-orm";
import type { PgDatabase } from "drizzle-orm/pg-core";

import type { ExequaturSchema } from "../schema/index.js";
import type { TokenHash } from "../types.js";

export type { TokenHash };

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type PgViewerExecutor = Pick<PgDatabase<any, any, any>, "execute">;

export type ExequaturReaderInput<TProjection> =
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Pick<ExequaturSchema<any, TProjection>, "config"> | { readonly publicationSchema?: string };

function extractRows<TRow>(result: unknown): TRow[] {
  if (Array.isArray(result)) {
    return result as TRow[];
  }
  if (
    result !== null &&
    typeof result === "object" &&
    "rows" in result &&
    Array.isArray((result as { rows: unknown }).rows)
  ) {
    return (result as { rows: TRow[] }).rows;
  }
  return [];
}

export function createExequaturReader<TProjection>(input: ExequaturReaderInput<TProjection> = {}) {
  const publicationSchema =
    "config" in input ? input.config.publicationSchema : (input.publicationSchema ?? "publication");
  const pubSchema = sql.identifier(publicationSchema);

  return {
    async getPublicProjection(
      viewerDb: PgViewerExecutor,
      tokenHash: TokenHash,
    ): Promise<TProjection | null> {
      const raw: unknown = await viewerDb.execute(
        sql`SELECT public_projection FROM ${pubSchema}.get_public_projection(${tokenHash})`,
      );
      const [row] = extractRows<{ public_projection: TProjection }>(raw);
      return row ? row.public_projection : null;
    },
  };
}

export type ExequaturReader<TProjection> = ReturnType<typeof createExequaturReader<TProjection>>;
