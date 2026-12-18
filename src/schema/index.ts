import {
  boolean,
  foreignKey,
  index,
  jsonb,
  pgSchema,
  primaryKey,
  text,
  timestamp,
  unique,
} from "drizzle-orm/pg-core";

import {
  buildFollowOnReplacementDdl,
  buildSecurityDdl,
  buildTablesDdl,
  type FunctionReplacementOptions,
  type ResolvedSchemaConfig,
} from "./ddl.js";

export {
  DependencyIdSchema,
  DependencyVersionIdSchema,
  LinkIdSchema,
  OwnerIdSchema,
  PublicationIdSchema,
  ResourceIdSchema,
  TokenHashSchema,
  VersionIdSchema,
} from "../types.js";
export type {
  DependencyId,
  DependencyVersionId,
  ExequaturError,
  LinkId,
  OwnerId,
  PublicationId,
  ResourceId,
  TokenHash,
  VersionId,
} from "../types.js";
export {
  buildFollowOnReplacementDdl,
  buildSecurityDdl,
  buildTablesDdl,
  type FunctionReplacementOptions,
  type ResolvedSchemaConfig,
} from "./ddl.js";

export interface ExequaturSchemaConfig {
  entitlementSchema?: string;
  publicationSchema?: string;
  definerRole?: string;
  viewerRole?: string;
}

export function createExequaturSchema<TPayload = unknown, TProjection = unknown>(
  config: ExequaturSchemaConfig = {},
) {
  const resolved: ResolvedSchemaConfig = {
    entitlementSchema: config.entitlementSchema ?? "entitlement",
    publicationSchema: config.publicationSchema ?? "publication",
    definerRole: config.definerRole ?? "public_read_definer",
    viewerRole: config.viewerRole ?? "public_viewer",
  };

  const entitlement = pgSchema(resolved.entitlementSchema);
  const publication = pgSchema(resolved.publicationSchema);

  const dependencyVersions = entitlement.table("dependency_versions", {
    id: text("id").primaryKey(),
    dependencyId: text("dependency_id").notNull(),
    ownerId: text("owner_id").notNull(),
    redistributionEnabled: boolean("redistribution_enabled").notNull().default(false),
    updatedAt: timestamp("updated_at", { withTimezone: true }).notNull().defaultNow(),
  });

  const resources = publication.table("resources", {
    id: text("id").primaryKey(),
    ownerId: text("owner_id").notNull(),
    name: text("name").notNull(),
    headVersionId: text("head_version_id").notNull(),
    deletedAt: timestamp("deleted_at", { withTimezone: true }),
  });

  const resourceVersions = publication.table(
    "resource_versions",
    {
      id: text("id").primaryKey(),
      resourceId: text("resource_id")
        .notNull()
        .references(() => resources.id),
      payload: jsonb("payload").$type<TPayload>().notNull(),
      publicProjection: jsonb("public_projection").$type<TProjection>().notNull(),
      createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [unique("resource_versions_id_resource_uq").on(t.id, t.resourceId)],
  );

  const versionDependencyRefs = publication.table(
    "version_dependency_refs",
    {
      versionId: text("version_id")
        .notNull()
        .references(() => resourceVersions.id),
      dependencyVersionId: text("dependency_version_id")
        .notNull()
        .references(() => dependencyVersions.id),
    },
    (t) => [primaryKey({ columns: [t.versionId, t.dependencyVersionId] })],
  );

  const publicLinks = publication.table(
    "public_links",
    {
      id: text("id").primaryKey(),
      resourceId: text("resource_id")
        .notNull()
        .references(() => resources.id),
      tokenHash: text("token_hash").notNull().unique(),
      currentPublicationId: text("current_publication_id"),
      revokedAt: timestamp("revoked_at", { withTimezone: true }),
    },
    (t) => [
      unique("public_links_id_resource_uq").on(t.id, t.resourceId),
      index("public_links_resource_idx").on(t.resourceId),
    ],
  );

  const publications = publication.table(
    "publications",
    {
      id: text("id").primaryKey(),
      linkId: text("link_id").notNull(),
      resourceId: text("resource_id").notNull(),
      versionId: text("version_id").notNull(),
      createdAt: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
    },
    (t) => [
      foreignKey({
        name: "publications_link_resource_fk",
        columns: [t.linkId, t.resourceId],
        foreignColumns: [publicLinks.id, publicLinks.resourceId],
      }),
      foreignKey({
        name: "publications_version_resource_fk",
        columns: [t.versionId, t.resourceId],
        foreignColumns: [resourceVersions.id, resourceVersions.resourceId],
      }),
      unique("publications_id_link_resource_uq").on(t.id, t.linkId, t.resourceId),
    ],
  );

  return {
    config: resolved,
    entitlement,
    publication,
    tables: {
      dependencyVersions,
      resources,
      resourceVersions,
      versionDependencyRefs,
      publicLinks,
      publications,
    },
    generateTablesDdl: () => buildTablesDdl(resolved),
    generateSecurityDdl: () => buildSecurityDdl(resolved),
    generateFunctionReplacementDdl: (options?: FunctionReplacementOptions) =>
      buildFollowOnReplacementDdl(resolved, options),
  };
}

export type ExequaturSchema<TPayload = unknown, TProjection = unknown> = ReturnType<
  typeof createExequaturSchema<TPayload, TProjection>
>;
