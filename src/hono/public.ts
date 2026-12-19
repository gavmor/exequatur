import { createHash } from "node:crypto";

import { zValidator } from "@hono/zod-validator";
import { Hono, type Context, type Env, type MiddlewareHandler } from "hono";
import { z } from "zod";

import {
  createExequaturReader,
  TokenHashSchema,
  type PgViewerExecutor,
  type TokenHash,
} from "../reader/index.js";
import type { ExequaturSchema } from "../schema/index.js";

const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;

export function hashBearerToken(token: string): TokenHash {
  return TokenHashSchema.parse(createHash("sha256").update(token).digest("hex"));
}

const PublicTokenParamSchema = z.object({
  token: z
    .string()
    .regex(TOKEN_RE)
    .transform((token) => hashBearerToken(token)),
});

export type PublicRoutesOptions<TEnv extends Env = Env, TProjection = unknown> = {
  projectionSchema: z.ZodType<TProjection>;
  /** Per-request viewer DB runner (e.g., Hyperdrive `public_viewer` client or PGlite). */
  withViewerDb: <T>(
    c: Context<TEnv>,
    run: (viewerDb: PgViewerExecutor) => PromiseLike<T>,
  ) => PromiseLike<T>;
  /** Route pattern containing `:token`. Defaults to `'/p/:token'`. */
  path?: string;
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

const noStore: MiddlewareHandler = async (c, next) => {
  c.header("cache-control", "no-store");
  await next();
};

export function createPublicRoutes<TEnv extends Env = Env, TProjection = unknown>(
  opts: PublicRoutesOptions<TEnv, TProjection>,
): Hono<TEnv> {
  const reader = createExequaturReader<TProjection>(
    opts.schema
      ? { schema: opts.schema, projectionSchema: opts.projectionSchema }
      : {
          publicationSchema: opts.publicationSchema,
          projectionSchema: opts.projectionSchema,
        },
  );

  const path = opts.path ?? "/p/:token";

  const app = new Hono<TEnv>();
  app.get(
    path,
    noStore,
    zValidator("param", PublicTokenParamSchema, (res, c) => {
      if (!res.success) {
        return c.json({ error: "not_found" }, 404);
      }
    }),
    async (c) => {
      const ctx = c as unknown as Context<TEnv>;
      const { token: tokenHash } = c.req.valid("param");
      const projection = await opts.withViewerDb(ctx, (viewerDb) =>
        reader.getPublicProjection(viewerDb, tokenHash),
      );

      if (!projection) {
        return c.json({ error: "not_found" }, 404);
      }

      return c.json(projection, 200);
    },
  );
  return app;
}
