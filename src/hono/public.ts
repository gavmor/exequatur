import { createHash } from "node:crypto";

import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context, Env, MiddlewareHandler, ToSchema, TypedResponse } from "hono";
import type { JSONParsed } from "hono/utils/types";

import {
  createExequaturReader,
  TokenHashSchema,
  type PgViewerExecutor,
  type TokenHash,
} from "../reader/index.js";
import type { ExequaturSchema } from "../schema/index.js";
import { NoStoreHeadersSchema, NotFoundErrorSchema, type NotFoundErrorBody } from "./schemas.js";

const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;

export function hashBearerToken(token: string): TokenHash {
  return TokenHashSchema.parse(createHash("sha256").update(token).digest("hex"));
}

export const PublicTokenParamSchema = z.object({
  token: z
    .string()
    .regex(TOKEN_RE)
    .openapi({
      description: "Opaque bearer capability token.",
      param: {
        name: "token",
        in: "path",
      },
    }),
});

type NormalizeHonoPath<P extends string> = P extends `${infer Start}/{${infer Param}}${infer Rest}`
  ? `${Start}/:${Param}${NormalizeHonoPath<Rest>}`
  : P;

function normalizeOpenApiPath(path: string): string {
  return path.replace(/:([A-Za-z_][A-Za-z0-9_]*)/g, "{$1}");
}

export type PublicRoutesSchema<TProjection, TPath extends string = "/p/:token"> = ToSchema<
  "get",
  NormalizeHonoPath<TPath>,
  {
    in: { param: { token: string } };
    out: { param: { token: string } };
  },
  | TypedResponse<JSONParsed<TProjection>, 200, "json">
  | TypedResponse<NotFoundErrorBody, 404, "json">
>;

export type PublicRoutesOptions<
  TEnv extends Env = Env,
  TProjection = unknown,
  TPath extends string = "/p/{token}",
> = {
  /**
   * Host allowlist Zod schema validating the public projection.
   * If the schema contains recursive Zod types such as `z.json()`, annotate the
   * field with native Zod metadata (e.g. `.meta({ type: "object", additionalProperties: true })`)
   * so `@asteasolutions/zod-to-openapi` can emit OpenAPI 3.1/3.0 without recursing.
   */
  projectionSchema: z.ZodType<TProjection>;
  /** Per-request viewer DB runner (e.g., Hyperdrive `public_viewer` client or PGlite). */
  withViewerDb: <T>(
    c: Context<TEnv>,
    run: (viewerDb: PgViewerExecutor) => PromiseLike<T>,
  ) => PromiseLike<T>;
  /** Route pattern containing `{token}` or `:token`. Defaults to `'/p/{token}'`. */
  path?: TPath;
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

export function createPublicRoutes<
  TEnv extends Env = Env,
  TProjection = unknown,
  const TPath extends string = "/p/{token}",
>(
  opts: PublicRoutesOptions<TEnv, TProjection, TPath>,
): OpenAPIHono<TEnv, PublicRoutesSchema<TProjection, TPath>>;
export function createPublicRoutes<TEnv extends Env, TProjection>(
  opts: PublicRoutesOptions<TEnv, TProjection, string>,
): OpenAPIHono<TEnv, PublicRoutesSchema<TProjection, string>>;
export function createPublicRoutes<
  TEnv extends Env = Env,
  TProjection = unknown,
  const TPath extends string = "/p/{token}",
>(
  opts: PublicRoutesOptions<TEnv, TProjection, TPath>,
): OpenAPIHono<TEnv, PublicRoutesSchema<TProjection, TPath>> {
  const reader = createExequaturReader<TProjection>(
    opts.schema
      ? { schema: opts.schema, projectionSchema: opts.projectionSchema }
      : {
          publicationSchema: opts.publicationSchema,
          projectionSchema: opts.projectionSchema,
        },
  );

  const openApiPath = normalizeOpenApiPath(opts.path ?? "/p/{token}");

  const getPublicProjectionRoute = createRoute({
    method: "get",
    path: openApiPath,
    middleware: [noStore],
    // Explicitly mark public capability reads as unauthenticated (overrides any document-level security).
    security: [],
    request: {
      params: PublicTokenParamSchema,
    },
    responses: {
      200: {
        description: "Allowlisted public projection for the active capability token.",
        headers: NoStoreHeadersSchema,
        content: {
          "application/json": {
            schema: opts.projectionSchema,
          },
        },
      },
      404: {
        description:
          "Uniform not-found response for malformed, unknown, revoked, deleted, or entitlement-blocked tokens.",
        headers: NoStoreHeadersSchema,
        content: {
          "application/json": {
            schema: NotFoundErrorSchema,
          },
        },
      },
    },
  });

  const app = new OpenAPIHono<TEnv>({
    defaultHook: (result, c) => {
      if (!result.success) {
        return c.json({ error: "not_found" as const }, 404);
      }
    },
  });

  app.openapi(getPublicProjectionRoute, async (c) => {
    const ctx = c as unknown as Context<TEnv>;
    const { token } = c.req.valid("param");
    const tokenHash = hashBearerToken(token);
    const projection = await opts.withViewerDb(ctx, (viewerDb) =>
      reader.getPublicProjection(viewerDb, tokenHash),
    );

    if (!projection) {
      return c.json({ error: "not_found" as const }, 404);
    }

    return c.json(projection as TProjection, 200);
  });

  return app as unknown as OpenAPIHono<TEnv, PublicRoutesSchema<TProjection, TPath>>;
}
