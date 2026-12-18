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
