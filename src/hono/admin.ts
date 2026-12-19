import { randomBytes } from "node:crypto";

import { zValidator } from "@hono/zod-validator";
import { Hono, type Context, type Env, type ValidationTargets } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import { z } from "zod";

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
  type OwnerId,
  type ResourceId,
} from "../types.js";
import { createExequaturWriter, type PgDbOrTx } from "../writer/index.js";
import { hashBearerToken } from "./public.js";

export function mintBearerToken(): string {
  return randomBytes(32).toString("base64url");
}

export type DependencyVerificationResult =
  | { ok: true; dependencyVersionIds: DependencyVersionId[] }
  | {
      ok: false;
      status: ContentfulStatusCode;
      body: Record<string, unknown>;
    };

export interface AdminRoutesOptions<
  TEnv extends Env = Env,
  TPayload = unknown,
  TProjection = unknown,
> {
  schema: ExequaturSchema<TPayload, TProjection>;
  payloadSchema: z.ZodType<TPayload>;
  projectionSchema: z.ZodType<TProjection>;
  /** Per-request privileged app DB runner (distinct from public viewer and migrator). */
  withAppDb: <T>(c: Context<TEnv>, run: (appDb: PgDbOrTx) => PromiseLike<T>) => PromiseLike<T>;
  /** Resolves the authenticated session owner ID, or null/undefined to trigger 401. */
  getOwnerId: (c: Context<TEnv>) => string | null | undefined | Promise<string | null | undefined>;
  /** Optional host hook to validate/derive dependency references against the host catalog. */
  verifyDependencies?: (input: {
    c: Context<TEnv>;
    ownerId: OwnerId;
    resourceId: ResourceId;
    payload: TPayload;
    dependencyVersionIds: DependencyVersionId[];
  }) => DependencyVerificationResult | Promise<DependencyVerificationResult>;
  /** Route segment for resource endpoints (e.g. `'resources'`). Defaults to `'resources'`. */
  resourceSegment?: string;
  /** Route segment for dependency endpoints. Defaults to `'dependencies'`. */
  dependencySegment?: string;
}

const validate = <T extends z.ZodType, Target extends keyof ValidationTargets>(
  target: Target,
  zodSchema: T,
) =>
  zValidator(target, zodSchema, (result, c) => {
    if (!result.success) {
      return c.json({ error: "invalid_request" }, 400);
    }
  });

function normalizeSegment(segment: string, fallback: string): string {
  const cleaned = segment.replace(/^\/+|\/+$/g, "");
  return cleaned.length > 0 ? cleaned : fallback;
}

export function mapExequaturError(c: Context, error: ExequaturError): Response {
  switch (error.type) {
    case "not_found":
      return c.json({ error: "not_found" }, 404);
    case "conflict":
      return c.json({ error: "conflict", reason: error.reason }, 409);
    case "entitlement_denied":
      return c.json(
        {
          error: "entitlement_denied",
          dependencyVersionIds: error.dependencyVersionIds,
        },
        403,
      );
    case "disclosure_required":
      return c.json({ error: "disclosure_required" }, 422);
  }
}

export function createAdminRoutes<
  TEnv extends Env = Env,
  TPayload = unknown,
  TProjection = unknown,
>(opts: AdminRoutesOptions<TEnv, TPayload, TProjection>): Hono<TEnv> {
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
    dependencyVersionIds: z.array(DependencyVersionIdSchema).default([]),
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
  });

  async function requireOwner(c: Context<TEnv>): Promise<OwnerId | Response> {
    const raw = await opts.getOwnerId(c);
    const parsed = OwnerIdSchema.safeParse(raw);
    if (!parsed.success) {
      return c.json({ error: "unauthorized" }, 401);
    }
    return parsed.data;
  }

  const app = new Hono<TEnv>();

  // 1. Save a new immutable version (CAS on expectedHeadVersionId)
  app
    .post(
      `/${resourceSegment}/:resourceId/versions`,
      validate("param", z.object({ resourceId: ResourceIdSchema })),
      validate("json", SaveVersionBodySchema),
      async (c) => {
        const ctx = c as unknown as Context<TEnv>;
        const ownerOrRes = await requireOwner(ctx);
        if (ownerOrRes instanceof Response) return ownerOrRes;

        const { resourceId } = c.req.valid("param");
        const body = c.req.valid("json");

        let depIds = body.dependencyVersionIds;
        if (opts.verifyDependencies) {
          const verified = await opts.verifyDependencies({
            c: ctx,
            ownerId: ownerOrRes,
            resourceId,
            payload: body.payload,
            dependencyVersionIds: depIds,
          });
          if (!verified.ok) {
            return c.json(verified.body, verified.status);
          }
          depIds = verified.dependencyVersionIds;
        }

        const result = await opts.withAppDb(ctx, (appDb) =>
          writer.saveVersion(appDb, {
            ownerId: ownerOrRes,
            resourceId,
            expectedHeadVersionId: body.expectedHeadVersionId,
            newVersionId: body.newVersionId ?? VersionIdSchema.parse(crypto.randomUUID()),
            payload: body.payload,
            dependencyVersionIds: depIds,
          }),
        );

        return result.match(
          (saved) => c.json(saved, 201),
          (err) => mapExequaturError(c, err),
        );
      },
    )
    // 2. Create a public link (mint plaintext token once, return with no-store)
    .post(
      `/${resourceSegment}/:resourceId/public-links`,
      validate("param", z.object({ resourceId: ResourceIdSchema })),
      validate("json", CreateLinkBodySchema),
      async (c) => {
        const ctx = c as unknown as Context<TEnv>;
        const ownerOrRes = await requireOwner(ctx);
        if (ownerOrRes instanceof Response) return ownerOrRes;

        const { resourceId } = c.req.valid("param");
        const body = c.req.valid("json");

        if (!body.disclosureAccepted) {
          return mapExequaturError(c, { type: "disclosure_required" });
        }

        const token = mintBearerToken();
        const tokenHash = hashBearerToken(token);

        const result = await opts.withAppDb(ctx, (appDb) =>
          writer.createPublicLink(appDb, {
            ownerId: ownerOrRes,
            resourceId,
            linkId: LinkIdSchema.parse(crypto.randomUUID()),
            publicationId: PublicationIdSchema.parse(crypto.randomUUID()),
            tokenHash,
            expectedHeadVersionId: body.expectedHeadVersionId,
          }),
        );

        return result.match(
          (created) => c.json({ ...created, token }, 201, { "cache-control": "no-store" }),
          (err) => mapExequaturError(c, err),
        );
      },
    )
    // 3. Advance an existing public link to current head (no older-version rollback)
    .put(
      `/${resourceSegment}/:resourceId/public-links/:linkId`,
      validate("param", z.object({ resourceId: ResourceIdSchema, linkId: LinkIdSchema })),
      validate("json", UpdateLinkBodySchema),
      async (c) => {
        const ctx = c as unknown as Context<TEnv>;
        const ownerOrRes = await requireOwner(ctx);
        if (ownerOrRes instanceof Response) return ownerOrRes;

        const { resourceId, linkId } = c.req.valid("param");
        const body = c.req.valid("json");

        if (!body.disclosureAccepted) {
          return mapExequaturError(c, { type: "disclosure_required" });
        }

        const newPublicationId = PublicationIdSchema.parse(crypto.randomUUID());
        const result = await opts.withAppDb(ctx, (appDb) =>
          body.expectedPublicationId !== undefined
            ? writer.updatePublicLinkToNewest(appDb, {
                ownerId: ownerOrRes,
                resourceId,
                linkId,
                expectedPublicationId: body.expectedPublicationId,
                expectedHeadVersionId: body.expectedHeadVersionId,
                newPublicationId,
              })
            : writer.updatePublicLinkToHead(appDb, {
                ownerId: ownerOrRes,
                resourceId,
                linkId,
                publicationId: newPublicationId,
                expectedHeadVersionId: body.expectedHeadVersionId,
              }),
        );

        return result.match(
          (updated) => c.json(updated, 200),
          (err) => mapExequaturError(c, err),
        );
      },
    )
    // 4. Revoke / unpublish a public link
    .delete(
      `/${resourceSegment}/:resourceId/public-links/:linkId`,
      validate("param", z.object({ resourceId: ResourceIdSchema, linkId: LinkIdSchema })),
      async (c) => {
        const ctx = c as unknown as Context<TEnv>;
        const ownerOrRes = await requireOwner(ctx);
        if (ownerOrRes instanceof Response) return ownerOrRes;

        const { resourceId, linkId } = c.req.valid("param");
        const result = await opts.withAppDb(ctx, (appDb) =>
          writer.revokePublicLink(appDb, {
            ownerId: ownerOrRes,
            resourceId,
            linkId,
          }),
        );

        return result.match(
          (revoked) => c.json(revoked, 200),
          (err) => mapExequaturError(c, err),
        );
      },
    )
    // 5. Toggle third-party redistribution on a dependency version
    .patch(
      `/${dependencySegment}/versions/:dependencyVersionId/redistribution`,
      validate("param", z.object({ dependencyVersionId: DependencyVersionIdSchema })),
      validate("json", RedistributionBodySchema),
      async (c) => {
        const ctx = c as unknown as Context<TEnv>;
        const ownerOrRes = await requireOwner(ctx);
        if (ownerOrRes instanceof Response) return ownerOrRes;

        const { dependencyVersionId } = c.req.valid("param");
        const { enabled } = c.req.valid("json");

        const result = await opts.withAppDb(ctx, (appDb) =>
          writer.setDependencyRedistribution(appDb, {
            ownerId: ownerOrRes,
            dependencyVersionId,
            enabled,
          }),
        );

        return result.match(
          (updated) => c.json(updated, 200),
          (err) => mapExequaturError(c, err),
        );
      },
    );

  return app;
}
