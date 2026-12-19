import { z } from "@hono/zod-openapi";

import {
  DependencyVersionIdSchema,
  LinkIdSchema,
  PublicationIdSchema,
  VersionIdSchema,
} from "../types.js";

export const NoStoreHeadersSchema = z.object({
  "Cache-Control": z.literal("no-store").openapi({
    description: "Prevents edge, proxy, and browser caching of capability-gated responses.",
  }),
});

export const NotFoundErrorSchema = z
  .object({
    error: z.literal("not_found"),
  })
  .openapi("ExequaturNotFoundError");

export const InvalidRequestErrorSchema = z
  .object({
    error: z.literal("invalid_request"),
  })
  .openapi("ExequaturInvalidRequestError");

export const UnsupportedMediaTypeErrorSchema = z
  .object({
    error: z.literal("unsupported_media_type"),
  })
  .openapi("ExequaturUnsupportedMediaTypeError");

export const UnauthorizedErrorSchema = z
  .object({
    error: z.literal("unauthorized"),
  })
  .openapi("ExequaturUnauthorizedError");

export const ConflictErrorSchema = z
  .object({
    error: z.literal("conflict"),
    reason: z.enum(["stale_head", "stale_publication", "link_revoked"]),
  })
  .openapi("ExequaturConflictError");

export const EntitlementDeniedErrorSchema = z
  .object({
    error: z.literal("entitlement_denied"),
    dependencyVersionIds: z.array(DependencyVersionIdSchema),
  })
  .openapi("ExequaturEntitlementDeniedError");

export const DisclosureRequiredErrorSchema = z
  .object({
    error: z.literal("disclosure_required"),
  })
  .openapi("ExequaturDisclosureRequiredError");

export const SaveVersionResponseSchema = z
  .object({
    versionId: VersionIdSchema,
    createdAt: z.iso.datetime(),
  })
  .openapi("ExequaturSaveVersionResponse");

export const CreatePublicLinkResponseSchema = z
  .object({
    linkId: LinkIdSchema,
    publicationId: PublicationIdSchema,
    versionId: VersionIdSchema,
    token: z.string().min(32).openapi({
      description:
        "One-time bearer capability token returned only at creation time. Never stored in plaintext or illustrated with example values.",
    }),
  })
  .openapi("ExequaturCreatePublicLinkResponse");

export const UpdatePublicLinkResponseSchema = z
  .object({
    publicationId: PublicationIdSchema,
    versionId: VersionIdSchema,
  })
  .openapi("ExequaturUpdatePublicLinkResponse");

export const RevokePublicLinkResponseSchema = z
  .object({
    linkId: LinkIdSchema,
    revokedAt: z.iso.datetime(),
    alreadyRevoked: z.boolean(),
  })
  .openapi("ExequaturRevokePublicLinkResponse");

export const SetRedistributionResponseSchema = z
  .object({
    dependencyVersionId: DependencyVersionIdSchema,
    enabled: z.boolean(),
  })
  .openapi("ExequaturSetRedistributionResponse");

export type NotFoundErrorBody = z.infer<typeof NotFoundErrorSchema>;
export type InvalidRequestErrorBody = z.infer<typeof InvalidRequestErrorSchema>;
export type UnsupportedMediaTypeErrorBody = z.infer<typeof UnsupportedMediaTypeErrorSchema>;
export type UnauthorizedErrorBody = z.infer<typeof UnauthorizedErrorSchema>;
export type ConflictErrorBody = z.infer<typeof ConflictErrorSchema>;
export type EntitlementDeniedErrorBody = z.infer<typeof EntitlementDeniedErrorSchema>;
export type DisclosureRequiredErrorBody = z.infer<typeof DisclosureRequiredErrorSchema>;
export type SaveVersionResponseBody = z.infer<typeof SaveVersionResponseSchema>;
export type CreatePublicLinkResponseBody = z.infer<typeof CreatePublicLinkResponseSchema>;
export type UpdatePublicLinkResponseBody = z.infer<typeof UpdatePublicLinkResponseSchema>;
export type RevokePublicLinkResponseBody = z.infer<typeof RevokePublicLinkResponseSchema>;
export type SetRedistributionResponseBody = z.infer<typeof SetRedistributionResponseSchema>;
