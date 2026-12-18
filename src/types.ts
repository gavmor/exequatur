import { z } from "zod";

export const OwnerIdSchema = z.string().min(1).brand<"OwnerId">();
export const ResourceIdSchema = z.string().min(1).brand<"ResourceId">();
export const VersionIdSchema = z.string().min(1).brand<"VersionId">();
export const DependencyIdSchema = z.string().min(1).brand<"DependencyId">();
export const DependencyVersionIdSchema = z.string().min(1).brand<"DependencyVersionId">();
export const LinkIdSchema = z.string().min(1).brand<"LinkId">();
export const PublicationIdSchema = z.string().min(1).brand<"PublicationId">();
export const TokenHashSchema = z.string().min(1).brand<"TokenHash">();

export type OwnerId = z.infer<typeof OwnerIdSchema>;
export type ResourceId = z.infer<typeof ResourceIdSchema>;
export type VersionId = z.infer<typeof VersionIdSchema>;
export type DependencyId = z.infer<typeof DependencyIdSchema>;
export type DependencyVersionId = z.infer<typeof DependencyVersionIdSchema>;
export type LinkId = z.infer<typeof LinkIdSchema>;
export type PublicationId = z.infer<typeof PublicationIdSchema>;
export type TokenHash = z.infer<typeof TokenHashSchema>;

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
