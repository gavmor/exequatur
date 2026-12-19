import { sql, type SQL } from "drizzle-orm";
import { z } from "zod";

import type { ExequaturSchema } from "../schema/index.js";
import { TokenHashSchema, type TokenHash } from "../types.js";

export { TokenHashSchema, type TokenHash } from "../types.js";

export interface PgViewerExecutor {
  execute(query: SQL): PromiseLike<unknown>;
}

export type ExequaturReaderConfig<TProjection> = {
  /** Allowlist Zod schema validating the JSONB returned by `get_public_projection()`. */
  projectionSchema: z.ZodType<TProjection>;
} & (
  | {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      schema: Pick<ExequaturSchema<any, TProjection>, "config">;
      publicationSchema?: never;
    }
  | {
      schema?: never;
      publicationSchema?: string;
    }
);

// Normalizes postgres.js (Array subclass) and node-postgres / PGlite ({ rows })
const RowEnvelopeSchema = z.union([
  z.array(z.unknown()),
  z.object({ rows: z.array(z.unknown()) }).transform((r) => r.rows),
]);

export function createExequaturReader<TProjection>(config: ExequaturReaderConfig<TProjection>) {
  const publicationSchema =
    config.schema?.config.publicationSchema ?? config.publicationSchema ?? "publication";
  const pubIdent = sql.identifier(publicationSchema);
  const rowSchema = z.object({
    public_projection: config.projectionSchema,
  });

  return {
    async getPublicProjection(
      viewerDb: PgViewerExecutor,
      tokenHash: TokenHash,
    ): Promise<TProjection | null> {
      const validTokenHash = TokenHashSchema.parse(tokenHash);
      const raw: unknown = await viewerDb.execute(
        sql`SELECT public_projection FROM ${pubIdent}.get_public_projection(${validTokenHash})`,
      );

      const rows = RowEnvelopeSchema.parse(raw);
      if (rows.length === 0) {
        return null;
      }

      return rowSchema.parse(rows[0]).public_projection;
    },
  };
}

export type ExequaturReader<TProjection> = ReturnType<typeof createExequaturReader<TProjection>>;
