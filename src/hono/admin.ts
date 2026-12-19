import { randomBytes } from "node:crypto";

import { createRoute, OpenAPIHono, z } from "@hono/zod-openapi";
import type { Context, Env, MiddlewareHandler, ToSchema, TypedResponse } from "hono";

import type { ExequaturSchema } from "../schema/index.js";
import {
  DependencyVersionIdSchema,
  LinkIdSchema,
  OwnerIdSchema,
  PublicationIdSchema,
  ResourceIdSchema,
  VersionIdSchema,
  type DependencyVersionId,
  type ExequaturError,
  type LinkId,
  type OwnerId,
  type PublicationId,
  type ResourceId,
  type VersionId,
} from "../types.js";
import { createExequaturWriter, type PgDbOrTx } from "../writer/index.js";
import { hashBearerToken } from "./public.js";
import {
  ConflictErrorSchema,
  CreatePublicLinkResponseSchema,
  DisclosureRequiredErrorSchema,
  EntitlementDeniedErrorSchema,
  InvalidRequestErrorSchema,
  NoStoreHeadersSchema,
  NotFoundErrorSchema,
  RevokePublicLinkResponseSchema,
  SaveVersionResponseSchema,
  SetRedistributionResponseSchema,
  UnauthorizedErrorSchema,
  UnsupportedMediaTypeErrorSchema,
  UpdatePublicLinkResponseSchema,
  type ConflictErrorBody,
  type CreatePublicLinkResponseBody,
  type DisclosureRequiredErrorBody,
  type EntitlementDeniedErrorBody,
  type InvalidRequestErrorBody,
  type NotFoundErrorBody,
  type RevokePublicLinkResponseBody,
  type SaveVersionResponseBody,
  type SetRedistributionResponseBody,
  type UnauthorizedErrorBody,
  type UnsupportedMediaTypeErrorBody,
  type UpdatePublicLinkResponseBody,
} from "./schemas.js";

export function mintBearerToken(): string {
  return randomBytes(32).toString("base64url");
}

export type DependencyRejectionStatusCode = 400 | 403 | 404 | 409 | 422;

export type DependencyResolutionResult =
  | readonly DependencyVersionId[]
  | { ok: true; dependencyVersionIds: readonly DependencyVersionId[] }
  | {
      ok: false;
      status: DependencyRejectionStatusCode;
      body: Record<string, unknown>;
    };

class DependencyResolutionAbortError extends Error {
  readonly status: DependencyRejectionStatusCode;
  readonly body: Record<string, unknown>;

  constructor(status: DependencyRejectionStatusCode, body: Record<string, unknown>) {
    super("dependency_resolution_rejected");
    this.name = "DependencyResolutionAbortError";
    this.status = status;
    this.body = body;
  }
}

type TrimSlashes<S extends string> = S extends `/${infer Rest}`
  ? TrimSlashes<Rest>
  : S extends `${infer Rest}/`
    ? TrimSlashes<Rest>
    : S;

type ResolveSegment<S extends string, Fallback extends string> =
  TrimSlashes<S> extends "" ? Fallback : TrimSlashes<S>;

export type AdminRoutesSchema<
  TPayloadInput = unknown,
  TResourceSegment extends string = "resources",
  TDependencySegment extends string = "dependencies",
> = ToSchema<
  "post",
  `/${ResolveSegment<TResourceSegment, "resources">}/:resourceId/versions`,
  {
    in: {
      param: { resourceId: string };
      json: {
        expectedHeadVersionId: string;
        newVersionId?: string;
        payload: TPayloadInput;
      };
    };
    out: {
      param: { resourceId: ResourceId };
      json: {
        expectedHeadVersionId: VersionId;
        newVersionId?: VersionId;
        payload: TPayloadInput;
      };
    };
  },
  | TypedResponse<SaveVersionResponseBody, 201, "json">
  | TypedResponse<InvalidRequestErrorBody | Record<string, unknown>, 400, "json">
  | TypedResponse<UnauthorizedErrorBody, 401, "json">
  | TypedResponse<Record<string, unknown>, 403, "json">
  | TypedResponse<NotFoundErrorBody | Record<string, unknown>, 404, "json">
  | TypedResponse<ConflictErrorBody | Record<string, unknown>, 409, "json">
  | TypedResponse<UnsupportedMediaTypeErrorBody, 415, "json">
  | TypedResponse<Record<string, unknown>, 422, "json">
> &
  ToSchema<
    "post",
    `/${ResolveSegment<TResourceSegment, "resources">}/:resourceId/public-links`,
    {
      in: {
        param: { resourceId: string };
        json: {
          expectedHeadVersionId: string;
          disclosureAccepted?: boolean;
        };
      };
      out: {
        param: { resourceId: ResourceId };
        json: {
          expectedHeadVersionId: VersionId;
          disclosureAccepted: boolean;
        };
      };
    },
    | TypedResponse<CreatePublicLinkResponseBody, 201, "json">
    | TypedResponse<InvalidRequestErrorBody, 400, "json">
    | TypedResponse<UnauthorizedErrorBody, 401, "json">
    | TypedResponse<EntitlementDeniedErrorBody, 403, "json">
    | TypedResponse<NotFoundErrorBody, 404, "json">
    | TypedResponse<ConflictErrorBody, 409, "json">
    | TypedResponse<UnsupportedMediaTypeErrorBody, 415, "json">
    | TypedResponse<DisclosureRequiredErrorBody, 422, "json">
  > &
  ToSchema<
    "put",
    `/${ResolveSegment<TResourceSegment, "resources">}/:resourceId/public-links/:linkId`,
    {
      in: {
        param: { resourceId: string; linkId: string };
        json: {
          expectedHeadVersionId: string;
          expectedPublicationId?: string;
          disclosureAccepted?: boolean;
        };
      };
      out: {
        param: { resourceId: ResourceId; linkId: LinkId };
        json: {
          expectedHeadVersionId: VersionId;
          expectedPublicationId?: PublicationId;
          disclosureAccepted: boolean;
        };
      };
    },
    | TypedResponse<UpdatePublicLinkResponseBody, 200, "json">
    | TypedResponse<InvalidRequestErrorBody, 400, "json">
    | TypedResponse<UnauthorizedErrorBody, 401, "json">
    | TypedResponse<EntitlementDeniedErrorBody, 403, "json">
    | TypedResponse<NotFoundErrorBody, 404, "json">
    | TypedResponse<ConflictErrorBody, 409, "json">
    | TypedResponse<UnsupportedMediaTypeErrorBody, 415, "json">
    | TypedResponse<DisclosureRequiredErrorBody, 422, "json">
  > &
  ToSchema<
    "delete",
    `/${ResolveSegment<TResourceSegment, "resources">}/:resourceId/public-links/:linkId`,
    {
      in: { param: { resourceId: string; linkId: string } };
      out: { param: { resourceId: ResourceId; linkId: LinkId } };
    },
    | TypedResponse<RevokePublicLinkResponseBody, 200, "json">
    | TypedResponse<InvalidRequestErrorBody, 400, "json">
    | TypedResponse<UnauthorizedErrorBody, 401, "json">
    | TypedResponse<NotFoundErrorBody, 404, "json">
  > &
  ToSchema<
    "patch",
    `/${ResolveSegment<TDependencySegment, "dependencies">}/versions/:dependencyVersionId/redistribution`,
    {
      in: {
        param: { dependencyVersionId: string };
        json: {
          enabled: boolean;
          disclosureAccepted?: boolean;
        };
      };
      out: {
        param: { dependencyVersionId: DependencyVersionId };
        json: {
          enabled: boolean;
          disclosureAccepted: boolean;
        };
      };
    },
    | TypedResponse<SetRedistributionResponseBody, 200, "json">
    | TypedResponse<InvalidRequestErrorBody, 400, "json">
    | TypedResponse<UnauthorizedErrorBody, 401, "json">
    | TypedResponse<NotFoundErrorBody, 404, "json">
    | TypedResponse<UnsupportedMediaTypeErrorBody, 415, "json">
    | TypedResponse<DisclosureRequiredErrorBody, 422, "json">
  >;

export interface AdminRoutesOptions<
  TEnv extends Env = Env,
  TPayload = unknown,
  TProjection = unknown,
  TPayloadInput = TPayload,
  TResourceSegment extends string = "resources",
  TDependencySegment extends string = "dependencies",
> {
  schema: ExequaturSchema<TPayload, TProjection>;
  /**
   * Host Zod schema validating incoming version payloads.
   *
   * Note on recursive Zod schemas (e.g. `z.json()` or `z.lazy(...)`):
   * `@asteasolutions/zod-to-openapi` recurses unboundedly on unannotated
   * `z.record(z.string(), z.json()).optional()` during OpenAPI generation.
   * Annotate such fields with native Zod metadata such as
   * `.meta({ type: "object", additionalProperties: true })` to preserve runtime
   * validation while emitting valid OpenAPI 3.1/3.0 without a custom generator.
   */
  payloadSchema: z.ZodType<TPayload, TPayloadInput>;
  /**
   * Host allowlist Zod schema producing the public projection.
   * Same native `.meta(...)` guidance applies if recursive schemas like
   * `z.json()` appear inside the projection.
   */
  projectionSchema: z.ZodType<TProjection>;
  /** Per-request privileged app DB runner (distinct from public viewer and migrator). */
  withAppDb: <T>(c: Context<TEnv>, run: (appDb: PgDbOrTx) => PromiseLike<T>) => PromiseLike<T>;
  /** Resolves the authenticated session owner ID, or null/undefined to trigger 401. */
  getOwnerId: (c: Context<TEnv>) => string | null | undefined | Promise<string | null | undefined>;
  /**
   * Required fail-closed host hook that authoritatively resolves dependency
   * version IDs from `payload` and the host catalog. Invoked inside
   * `writer.saveVersion`'s transaction immediately after `lockActiveResource`
   * and the head CAS check.
   *
   * Hosts without dependencies must explicitly pass `() => []`.
   *
   * Atomicity note: resolution is atomic with version persistence (eliminating
   * TOCTOU drift) **only** when the host dependency catalog lives in the same
   * PostgreSQL database and is queried through the provided `tx`.
   */
  resolveDependencies: (
    tx: PgDbOrTx,
    ctx: {
      c: Context<TEnv>;
      ownerId: OwnerId;
      resourceId: ResourceId;
      headVersionId: VersionId;
      payload: TPayload;
    },
  ) => DependencyResolutionResult | Promise<DependencyResolutionResult>;
  /** Route segment for resource endpoints (e.g. `'resources'`). Defaults to `'resources'`. */
  resourceSegment?: TResourceSegment;
  /** Route segment for dependency endpoints. Defaults to `'dependencies'`. */
  dependencySegment?: TDependencySegment;
  /**
   * Optional OpenAPI Security Requirement Objects (e.g. `[{ sessionCookie: [] }]`
   * or `[{ bearerAuth: [] }]`) attached to all five authenticated admin routes.
   * Register the matching `securitySchemes` on the parent `OpenAPIHono` registry
   * (`app.openAPIRegistry.registerComponent("securitySchemes", ...)`).
   * Public capability routes (`createPublicRoutes`) always declare `security: []`
   * and never inherit admin authentication schemes.
   */
  openApiSecurity?: Array<Record<string, string[]>>;
}

function normalizeSegment(segment: string, fallback: string): string {
  const cleaned = segment.replace(/^\/+|\/+$/g, "");
  return cleaned.length > 0 ? cleaned : fallback;
}

export function mapExequaturError(c: Context, error: ExequaturError): Response {
  switch (error.type) {
    case "not_found":
      return c.json({ error: "not_found" as const }, 404);
    case "conflict":
      return c.json({ error: "conflict" as const, reason: error.reason }, 409);
    case "entitlement_denied":
      return c.json(
        {
          error: "entitlement_denied" as const,
          dependencyVersionIds: error.dependencyVersionIds,
        },
        403,
      );
    case "disclosure_required":
      return c.json({ error: "disclosure_required" as const }, 422);
  }
}

// Clone the canonical branded ID schemas from `src/types.ts` after `@hono/zod-openapi`
// has run `extendZodWithOpenApi(z)`: in Zod 4, `$constructor` copies `ZodType.prototype`
// methods onto instances at creation time, so pre-constructed schemas lack `.openapi()`
// while `.clone()` constructs a fresh instance with `.openapi()` and identical rules/brands.
const ResourceIdParamSchema = ResourceIdSchema.clone().openapi({
  param: { name: "resourceId", in: "path" },
});

const LinkIdParamSchema = LinkIdSchema.clone().openapi({
  param: { name: "linkId", in: "path" },
});

const DependencyVersionIdParamSchema = DependencyVersionIdSchema.clone().openapi({
  param: { name: "dependencyVersionId", in: "path" },
});

const ResourceParamSchema = z.object({
  resourceId: ResourceIdParamSchema,
});

const ResourceLinkParamSchema = z.object({
  resourceId: ResourceIdParamSchema,
  linkId: LinkIdParamSchema,
});

const DependencyVersionParamSchema = z.object({
  dependencyVersionId: DependencyVersionIdParamSchema,
});

const CreateLinkBodySchema = z.object({
  expectedHeadVersionId: VersionIdSchema,
  disclosureAccepted: z.boolean().default(false),
});

const UpdateLinkBodySchema = z.object({
  expectedHeadVersionId: VersionIdSchema,
  expectedPublicationId: PublicationIdSchema.optional(),
  disclosureAccepted: z.boolean().default(false),
});

const RedistributionBodySchema = z.object({
  enabled: z.boolean(),
  disclosureAccepted: z.boolean().default(false),
});

const HostRejectionErrorSchema = z.record(z.string(), z.unknown());
// Exact subset of @hono/zod-openapi's `jsonRequestRegex` tested on the raw Content-Type header,
// guaranteeing any header accepted here also passes zod-openapi's internal `mediaTypeGate`
// without throwing HTTPException(415) into host `onError` handlers.
const JSON_MEDIA_TYPE_RE = /^application\/([a-z-.]+\+)?json(;\s*[a-zA-Z0-9-]+=(?:[^;]+))*$/i;

/**
 * Normalizes missing/non-JSON Content-Type (415) and malformed JSON (400)
 * directly into JSON responses after `requireAuth`, preventing raw
 * `HTTPException(415)` / plain-text `HTTPException(400)` from leaking into
 * host `onError` handlers (which often map unknown `HTTPException`s to 503).
 */
const requireJsonBody: MiddlewareHandler = async (c, next) => {
  const contentType = c.req.header("content-type");
  if (!contentType || !JSON_MEDIA_TYPE_RE.test(contentType)) {
    return c.json({ error: "unsupported_media_type" as const }, 415, {
      "cache-control": "no-store",
    });
  }
  try {
    await c.req.raw.clone().json();
  } catch {
    return c.json({ error: "invalid_request" as const }, 400, {
      "cache-control": "no-store",
    });
  }
  await next();
};

export function createAdminRoutes<
  TEnv extends Env = Env,
  TPayload = unknown,
  TProjection = unknown,
  TPayloadInput = TPayload,
  const TResourceSegment extends string = "resources",
  const TDependencySegment extends string = "dependencies",
>(
  opts: AdminRoutesOptions<
    TEnv,
    TPayload,
    TProjection,
    TPayloadInput,
    TResourceSegment,
    TDependencySegment
  >,
): OpenAPIHono<TEnv, AdminRoutesSchema<TPayloadInput, TResourceSegment, TDependencySegment>>;
export function createAdminRoutes<TEnv extends Env, TPayload, TProjection>(
  opts: AdminRoutesOptions<TEnv, TPayload, TProjection, unknown, string, string>,
): OpenAPIHono<TEnv, AdminRoutesSchema<TPayload, string, string>>;
export function createAdminRoutes<
  TEnv extends Env = Env,
  TPayload = unknown,
  TProjection = unknown,
  TPayloadInput = TPayload,
  const TResourceSegment extends string = "resources",
  const TDependencySegment extends string = "dependencies",
>(
  opts: AdminRoutesOptions<
    TEnv,
    TPayload,
    TProjection,
    TPayloadInput,
    TResourceSegment,
    TDependencySegment
  >,
): OpenAPIHono<TEnv, AdminRoutesSchema<TPayloadInput, TResourceSegment, TDependencySegment>> {
  if (typeof opts.resolveDependencies !== "function") {
    throw new TypeError("createAdminRoutes requires a resolveDependencies callback");
  }

  const writer = createExequaturWriter({
    schema: opts.schema,
    projectionSchema: opts.projectionSchema,
  });

  const resourceSegment = normalizeSegment(opts.resourceSegment ?? "resources", "resources");
  const dependencySegment = normalizeSegment(
    opts.dependencySegment ?? "dependencies",
    "dependencies",
  );

  const SaveVersionBodySchema = z.object({
    expectedHeadVersionId: VersionIdSchema,
    newVersionId: VersionIdSchema.optional(),
    payload: opts.payloadSchema,
  });

  // Store resolved OwnerId per Request without polluting host TEnv["Variables"].
  const authenticatedOwners = new WeakMap<Request, OwnerId>();

  const requireAuth: MiddlewareHandler<TEnv> = async (c, next) => {
    const raw = await opts.getOwnerId(c);
    const parsed = OwnerIdSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: "unauthorized" as const }, 401, { "cache-control": "no-store" });
    }
    authenticatedOwners.set(c.req.raw, parsed.data);
    await next();
  };

  const securityMeta = opts.openApiSecurity ? { security: opts.openApiSecurity } : {};

  function getAuthenticatedOwner(c: Context): OwnerId {
    const ownerId = authenticatedOwners.get(c.req.raw);
    if (!ownerId) {
      throw new Error("Expected requireAuth middleware to populate ownerId");
    }
    return ownerId;
  }

  const saveVersionRoute = createRoute({
    method: "post",
    path: `/${resourceSegment}/{resourceId}/versions`,
    middleware: [requireAuth, requireJsonBody],
    ...securityMeta,
    request: {
      params: ResourceParamSchema,
      body: {
        required: true,
        content: {
          "application/json": {
            schema: SaveVersionBodySchema,
          },
        },
      },
    },
    responses: {
      201: {
        description: "Immutable resource version saved and head pointer advanced.",
        content: { "application/json": { schema: SaveVersionResponseSchema } },
      },
      400: {
        description: "Invalid request parameters, malformed JSON, or host rejection.",
        content: {
          "application/json": {
            schema: z.union([InvalidRequestErrorSchema, HostRejectionErrorSchema]),
          },
        },
      },
      401: {
        description: "Authentication required.",
        content: { "application/json": { schema: UnauthorizedErrorSchema } },
      },
      403: {
        description: "Host dependency resolution rejected the request.",
        content: { "application/json": { schema: HostRejectionErrorSchema } },
      },
      404: {
        description: "Resource not found for authenticated owner or host dependency rejected.",
        content: {
          "application/json": {
            schema: z.union([NotFoundErrorSchema, HostRejectionErrorSchema]),
          },
        },
      },
      409: {
        description: "Head CAS conflict or host rejection.",
        content: {
          "application/json": {
            schema: z.union([ConflictErrorSchema, HostRejectionErrorSchema]),
          },
        },
      },
      415: {
        description: "Request body requires Content-Type: application/json.",
        content: { "application/json": { schema: UnsupportedMediaTypeErrorSchema } },
      },
      422: {
        description: "Host dependency resolution rejected the version references.",
        content: { "application/json": { schema: HostRejectionErrorSchema } },
      },
    },
  });

  const createPublicLinkRoute = createRoute({
    method: "post",
    path: `/${resourceSegment}/{resourceId}/public-links`,
    middleware: [requireAuth, requireJsonBody],
    ...securityMeta,
    request: {
      params: ResourceParamSchema,
      body: {
        required: true,
        content: {
          "application/json": {
            schema: CreateLinkBodySchema,
          },
        },
      },
    },
    responses: {
      201: {
        description: "Public link created; bearer token returned once with no-store.",
        headers: NoStoreHeadersSchema,
        content: { "application/json": { schema: CreatePublicLinkResponseSchema } },
      },
      400: {
        description: "Invalid request or malformed JSON.",
        content: { "application/json": { schema: InvalidRequestErrorSchema } },
      },
      401: {
        description: "Authentication required.",
        content: { "application/json": { schema: UnauthorizedErrorSchema } },
      },
      403: {
        description: "One or more third-party dependencies forbid redistribution.",
        content: { "application/json": { schema: EntitlementDeniedErrorSchema } },
      },
      404: {
        description: "Resource not found for authenticated owner.",
        content: { "application/json": { schema: NotFoundErrorSchema } },
      },
      409: {
        description: "Head CAS conflict.",
        content: { "application/json": { schema: ConflictErrorSchema } },
      },
      415: {
        description: "Request body requires Content-Type: application/json.",
        content: { "application/json": { schema: UnsupportedMediaTypeErrorSchema } },
      },
      422: {
        description: "Explicit disclosure acknowledgement is required.",
        content: { "application/json": { schema: DisclosureRequiredErrorSchema } },
      },
    },
  });

  const updatePublicLinkRoute = createRoute({
    method: "put",
    path: `/${resourceSegment}/{resourceId}/public-links/{linkId}`,
    middleware: [requireAuth, requireJsonBody],
    ...securityMeta,
    request: {
      params: ResourceLinkParamSchema,
      body: {
        required: true,
        content: {
          "application/json": {
            schema: UpdateLinkBodySchema,
          },
        },
      },
    },
    responses: {
      200: {
        description: "Public link advanced to the current head version.",
        content: { "application/json": { schema: UpdatePublicLinkResponseSchema } },
      },
      400: {
        description: "Invalid request or malformed JSON.",
        content: { "application/json": { schema: InvalidRequestErrorSchema } },
      },
      401: {
        description: "Authentication required.",
        content: { "application/json": { schema: UnauthorizedErrorSchema } },
      },
      403: {
        description: "One or more third-party dependencies forbid redistribution.",
        content: { "application/json": { schema: EntitlementDeniedErrorSchema } },
      },
      404: {
        description: "Resource or public link not found for authenticated owner.",
        content: { "application/json": { schema: NotFoundErrorSchema } },
      },
      409: {
        description: "Head CAS, publication CAS, or revoked-link conflict.",
        content: { "application/json": { schema: ConflictErrorSchema } },
      },
      415: {
        description: "Request body requires Content-Type: application/json.",
        content: { "application/json": { schema: UnsupportedMediaTypeErrorSchema } },
      },
      422: {
        description: "Explicit disclosure acknowledgement is required.",
        content: { "application/json": { schema: DisclosureRequiredErrorSchema } },
      },
    },
  });

  const revokePublicLinkRoute = createRoute({
    method: "delete",
    path: `/${resourceSegment}/{resourceId}/public-links/{linkId}`,
    middleware: [requireAuth],
    ...securityMeta,
    request: {
      params: ResourceLinkParamSchema,
    },
    responses: {
      200: {
        description: "Public link permanently revoked.",
        content: { "application/json": { schema: RevokePublicLinkResponseSchema } },
      },
      400: {
        description: "Invalid request.",
        content: { "application/json": { schema: InvalidRequestErrorSchema } },
      },
      401: {
        description: "Authentication required.",
        content: { "application/json": { schema: UnauthorizedErrorSchema } },
      },
      404: {
        description: "Resource or public link not found for authenticated owner.",
        content: { "application/json": { schema: NotFoundErrorSchema } },
      },
    },
  });

  const setRedistributionRoute = createRoute({
    method: "patch",
    path: `/${dependencySegment}/versions/{dependencyVersionId}/redistribution`,
    middleware: [requireAuth, requireJsonBody],
    ...securityMeta,
    request: {
      params: DependencyVersionParamSchema,
      body: {
        required: true,
        content: {
          "application/json": {
            schema: RedistributionBodySchema,
          },
        },
      },
    },
    responses: {
      200: {
        description: "Dependency version redistribution flag updated.",
        content: { "application/json": { schema: SetRedistributionResponseSchema } },
      },
      400: {
        description: "Invalid request or malformed JSON.",
        content: { "application/json": { schema: InvalidRequestErrorSchema } },
      },
      401: {
        description: "Authentication required.",
        content: { "application/json": { schema: UnauthorizedErrorSchema } },
      },
      404: {
        description: "Dependency version not found for authenticated owner.",
        content: { "application/json": { schema: NotFoundErrorSchema } },
      },
      415: {
        description: "Request body requires Content-Type: application/json.",
        content: { "application/json": { schema: UnsupportedMediaTypeErrorSchema } },
      },
      422: {
        description:
          "Explicit disclosure acknowledgement is required for both enabling and disabling redistribution.",
        content: { "application/json": { schema: DisclosureRequiredErrorSchema } },
      },
    },
  });

  const app = new OpenAPIHono<TEnv>({
    defaultHook: (result, c) => {
      if (!result.success) {
        return c.json({ error: "invalid_request" as const }, 400);
      }
    },
  });

  // 1. Save a new immutable version (CAS on expectedHeadVersionId; in-tx dependency resolution)
  app.openapi(saveVersionRoute, async (c) => {
    const ctx = c as unknown as Context<TEnv>;
    const ownerId = getAuthenticatedOwner(c);
    const { resourceId } = c.req.valid("param");
    const body = c.req.valid("json");

    try {
      const result = await opts.withAppDb(ctx, (appDb) =>
        writer.saveVersion(appDb, {
          ownerId,
          resourceId,
          expectedHeadVersionId: body.expectedHeadVersionId,
          newVersionId: body.newVersionId ?? VersionIdSchema.parse(crypto.randomUUID()),
          payload: body.payload,
          resolveDependencies: async (tx, saveCtx) => {
            const resolved = await opts.resolveDependencies(tx, {
              ...saveCtx,
              c: ctx,
            });
            if (Array.isArray(resolved)) {
              return resolved;
            }
            if ("ok" in resolved) {
              if (!resolved.ok) {
                throw new DependencyResolutionAbortError(resolved.status, resolved.body);
              }
              return resolved.dependencyVersionIds;
            }
            return resolved;
          },
        }),
      );

      if (result.isOk()) {
        return c.json(
          {
            versionId: result.value.versionId,
            createdAt: result.value.createdAt.toISOString(),
          },
          201,
        );
      }

      return mapExequaturError(c, result.error) as never;
    } catch (err) {
      if (err instanceof DependencyResolutionAbortError) {
        return c.json(err.body, err.status) as never;
      }
      throw err;
    }
  });

  // 2. Create a public link (mint plaintext token once, return with no-store)
  app.openapi(createPublicLinkRoute, async (c) => {
    const ctx = c as unknown as Context<TEnv>;
    const ownerId = getAuthenticatedOwner(c);
    const { resourceId } = c.req.valid("param");
    const body = c.req.valid("json");

    if (!body.disclosureAccepted) {
      return c.json({ error: "disclosure_required" as const }, 422);
    }

    const token = mintBearerToken();
    const tokenHash = hashBearerToken(token);

    const result = await opts.withAppDb(ctx, (appDb) =>
      writer.createPublicLink(appDb, {
        ownerId,
        resourceId,
        linkId: LinkIdSchema.parse(crypto.randomUUID()),
        publicationId: PublicationIdSchema.parse(crypto.randomUUID()),
        tokenHash,
        expectedHeadVersionId: body.expectedHeadVersionId,
      }),
    );

    if (result.isOk()) {
      return c.json({ ...result.value, token }, 201, { "cache-control": "no-store" });
    }
    return mapExequaturError(c, result.error) as never;
  });

  // 3. Advance an existing public link to current head (no older-version rollback)
  app.openapi(updatePublicLinkRoute, async (c) => {
    const ctx = c as unknown as Context<TEnv>;
    const ownerId = getAuthenticatedOwner(c);
    const { resourceId, linkId } = c.req.valid("param");
    const body = c.req.valid("json");

    if (!body.disclosureAccepted) {
      return c.json({ error: "disclosure_required" as const }, 422);
    }

    const newPublicationId = PublicationIdSchema.parse(crypto.randomUUID());
    const result = await opts.withAppDb(ctx, (appDb) =>
      body.expectedPublicationId !== undefined
        ? writer.updatePublicLinkToNewest(appDb, {
            ownerId,
            resourceId,
            linkId,
            expectedPublicationId: body.expectedPublicationId,
            expectedHeadVersionId: body.expectedHeadVersionId,
            newPublicationId,
          })
        : writer.updatePublicLinkToHead(appDb, {
            ownerId,
            resourceId,
            linkId,
            publicationId: newPublicationId,
            expectedHeadVersionId: body.expectedHeadVersionId,
          }),
    );

    if (result.isOk()) {
      return c.json(result.value, 200);
    }
    return mapExequaturError(c, result.error) as never;
  });

  // 4. Revoke / unpublish a public link
  app.openapi(revokePublicLinkRoute, async (c) => {
    const ctx = c as unknown as Context<TEnv>;
    const ownerId = getAuthenticatedOwner(c);
    const { resourceId, linkId } = c.req.valid("param");

    const result = await opts.withAppDb(ctx, (appDb) =>
      writer.revokePublicLink(appDb, {
        ownerId,
        resourceId,
        linkId,
      }),
    );

    if (result.isOk()) {
      return c.json(
        {
          linkId: result.value.linkId,
          revokedAt: result.value.revokedAt.toISOString(),
          alreadyRevoked: result.value.alreadyRevoked,
        },
        200,
      );
    }
    return mapExequaturError(c, result.error) as never;
  });

  // 5. Toggle third-party redistribution on a dependency version (disclosure required in both directions)
  app.openapi(setRedistributionRoute, async (c) => {
    const ctx = c as unknown as Context<TEnv>;
    const ownerId = getAuthenticatedOwner(c);
    const { dependencyVersionId } = c.req.valid("param");
    const { enabled, disclosureAccepted } = c.req.valid("json");

    if (!disclosureAccepted) {
      return c.json({ error: "disclosure_required" as const }, 422);
    }

    const result = await opts.withAppDb(ctx, (appDb) =>
      writer.setDependencyRedistribution(appDb, {
        ownerId,
        dependencyVersionId,
        enabled,
      }),
    );

    if (result.isOk()) {
      return c.json(result.value, 200);
    }
    return mapExequaturError(c, result.error) as never;
  });

  return app as unknown as OpenAPIHono<
    TEnv,
    AdminRoutesSchema<TPayloadInput, TResourceSegment, TDependencySegment>
  >;
}
