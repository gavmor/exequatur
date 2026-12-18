import { and, eq } from "drizzle-orm";
import { ResultAsync, err, ok } from "neverthrow";
import type { ExequaturSchema } from "../schema/index.js";
import type {
  Brand,
  DependencyId,
  DependencyVersionId,
  ExequaturError,
  LinkId,
  OwnerId,
  PgDbOrTx,
  PublicationId,
  ResourceId,
  TokenHash,
  VersionId,
} from "../types.js";
import { checkWriteEntitlement } from "./entitlement.js";
import {
  lockDependenciesForShare,
  lockDependencyForUpdate,
  lockPublicLinkForUpdate,
  lockResourceForUpdate,
} from "./lock.js";

export type {
  Brand,
  DependencyId,
  DependencyVersionId,
  ExequaturError,
  LinkId,
  OwnerId,
  PgDbOrTx,
  PublicationId,
  ResourceId,
  TokenHash,
  VersionId,
};
export { checkWriteEntitlement } from "./entitlement.js";
export type { EntitlementCheckResult } from "./entitlement.js";
export {
  lockDependenciesForShare,
  lockDependencyForUpdate,
  lockPublicLinkForUpdate,
  lockResourceForUpdate,
} from "./lock.js";

class ExequaturRollback extends Error {
  constructor(readonly error: ExequaturError) {
    super(error.type);
    this.name = "ExequaturRollback";
  }
}

function runTransactional<T>(
  db: PgDbOrTx,
  fn: (tx: PgDbOrTx) => Promise<T>,
): ResultAsync<T, ExequaturError> {
  return new ResultAsync(
    db
      .transaction((tx) => fn(tx))
      .then(
        (value) => ok<T, ExequaturError>(value),
        (cause: unknown) => {
          if (cause instanceof ExequaturRollback) {
            return err<T, ExequaturError>(cause.error);
          }
          throw cause;
        },
      ),
  );
}

export interface ExequaturWriterConfig<TPayload, TProjection> {
  schema: ExequaturSchema<TPayload, TProjection>;
  /** Pure host-supplied sanitizer: strips private provenance before persistence. */
  project: (payload: TPayload) => TProjection;
  /** Opt-in: omit or set false to disable explicit older-version rollbacks. */
  allowVersionRollback?: boolean;
}

export interface ExequaturWriter<TPayload, TProjection> {
  readonly schema: ExequaturSchema<TPayload, TProjection>;

  saveVersion(
    db: PgDbOrTx,
    input: {
      ownerId: OwnerId;
      resourceId: ResourceId;
      /** Pass `null` to create a new resource together with its initial version. */
      expectedHeadVersionId: VersionId | null;
      newVersionId: VersionId;
      payload: TPayload;
      dependencyVersionIds: DependencyVersionId[];
      /** Optional display name used when creating a new resource (`expectedHeadVersionId: null`). */
      name?: string;
    },
  ): ResultAsync<{ versionId: VersionId; createdAt: Date }, ExequaturError>;

  createPublicLink(
    db: PgDbOrTx,
    input: {
      ownerId: OwnerId;
      resourceId: ResourceId;
      linkId: LinkId;
      publicationId: PublicationId;
      tokenHash: TokenHash;
      expectedHeadVersionId: VersionId;
    },
  ): ResultAsync<
    { linkId: LinkId; publicationId: PublicationId; versionId: VersionId },
    ExequaturError
  >;

  updatePublicLinkToNewest(
    db: PgDbOrTx,
    input: {
      ownerId: OwnerId;
      resourceId: ResourceId;
      linkId: LinkId;
      expectedPublicationId: PublicationId;
      expectedHeadVersionId: VersionId;
      newPublicationId: PublicationId;
    },
  ): ResultAsync<{ publicationId: PublicationId; versionId: VersionId }, ExequaturError>;

  updatePublicLinkToVersion(
    db: PgDbOrTx,
    input: {
      ownerId: OwnerId;
      resourceId: ResourceId;
      linkId: LinkId;
      expectedPublicationId: PublicationId;
      targetVersionId: VersionId;
      newPublicationId: PublicationId;
      disclosureConfirmed: true;
    },
  ): ResultAsync<{ publicationId: PublicationId; versionId: VersionId }, ExequaturError>;

  revokePublicLink(
    db: PgDbOrTx,
    input: {
      ownerId: OwnerId;
      resourceId: ResourceId;
      linkId: LinkId;
    },
  ): ResultAsync<{ linkId: LinkId; revokedAt: Date; alreadyRevoked: boolean }, ExequaturError>;

  setDependencyRedistribution(
    db: PgDbOrTx,
    input: {
      ownerId: OwnerId;
      dependencyVersionId: DependencyVersionId;
      enabled: boolean;
    },
  ): ResultAsync<{ dependencyVersionId: DependencyVersionId; enabled: boolean }, ExequaturError>;

  softDeleteResource(
    db: PgDbOrTx,
    input: {
      ownerId: OwnerId;
      resourceId: ResourceId;
    },
  ): ResultAsync<
    { resourceId: ResourceId; deletedAt: Date; alreadyDeleted: boolean },
    ExequaturError
  >;
}

export function createExequaturWriter<TPayload, TProjection>(
  config: ExequaturWriterConfig<TPayload, TProjection>,
): ExequaturWriter<TPayload, TProjection> {
  const { schema, project, allowVersionRollback = false } = config;
  const {
    dependencyVersions,
    resources,
    resourceVersions,
    versionDependencyRefs,
    publicLinks,
    publications,
  } = schema.tables;

  return {
    schema,

    saveVersion(db, input) {
      return runTransactional(db, async (tx) => {
        const existing = await lockResourceForUpdate(tx, schema, input.resourceId);

        if (input.expectedHeadVersionId === null) {
          if (existing !== null) {
            throw new ExequaturRollback({ type: "conflict", reason: "stale_head" });
          }
        } else {
          if (
            existing === null ||
            existing.ownerId !== input.ownerId ||
            existing.deletedAt !== null
          ) {
            throw new ExequaturRollback({ type: "not_found" });
          }
          if (existing.headVersionId !== input.expectedHeadVersionId) {
            throw new ExequaturRollback({ type: "conflict", reason: "stale_head" });
          }
        }

        const uniqueDeps = [
          ...new Set(input.dependencyVersionIds),
        ].toSorted() as DependencyVersionId[];
        const lockedDeps = await lockDependenciesForShare(tx, schema, uniqueDeps);
        if (lockedDeps.length !== uniqueDeps.length) {
          throw new ExequaturRollback({ type: "not_found" });
        }

        const publicProjection = project(input.payload);

        if (input.expectedHeadVersionId === null) {
          await tx.insert(resources).values({
            id: input.resourceId,
            ownerId: input.ownerId,
            name: input.name ?? input.resourceId,
            headVersionId: input.newVersionId,
          });
        }

        const insertedVersions = await tx
          .insert(resourceVersions)
          .values({
            id: input.newVersionId,
            resourceId: input.resourceId,
            payload: input.payload,
            publicProjection,
          })
          .returning({ createdAt: resourceVersions.createdAt });

        const insertedVersion = insertedVersions[0];
        if (!insertedVersion) {
          throw new Error("Failed to insert resource version");
        }

        if (uniqueDeps.length > 0) {
          await tx.insert(versionDependencyRefs).values(
            uniqueDeps.map((dependencyVersionId) => ({
              versionId: input.newVersionId,
              dependencyVersionId,
            })),
          );
        }

        if (input.expectedHeadVersionId !== null) {
          await tx
            .update(resources)
            .set({ headVersionId: input.newVersionId })
            .where(eq(resources.id, input.resourceId));
        }

        return {
          versionId: input.newVersionId,
          createdAt: insertedVersion.createdAt,
        };
      });
    },

    createPublicLink(db, input) {
      return runTransactional(db, async (tx) => {
        // 1. Lock resources FOR UPDATE
        const resource = await lockResourceForUpdate(tx, schema, input.resourceId);
        if (
          resource === null ||
          resource.ownerId !== input.ownerId ||
          resource.deletedAt !== null
        ) {
          throw new ExequaturRollback({ type: "not_found" });
        }
        if (resource.headVersionId !== input.expectedHeadVersionId) {
          throw new ExequaturRollback({ type: "conflict", reason: "stale_head" });
        }

        // 2. Lock dependency_versions FOR SHARE & run write-gate
        const gate = await checkWriteEntitlement(tx, schema, {
          ownerId: input.ownerId,
          versionId: input.expectedHeadVersionId,
        });
        if (!gate.allowed) {
          throw new ExequaturRollback({
            type: "entitlement_denied",
            dependencyVersionIds: gate.deniedDependencyVersionIds,
          });
        }

        // 3. Insert link (deferred FK to publications) then initial publication
        await tx.insert(publicLinks).values({
          id: input.linkId,
          resourceId: input.resourceId,
          tokenHash: input.tokenHash,
          currentPublicationId: input.publicationId,
        });

        await tx.insert(publications).values({
          id: input.publicationId,
          linkId: input.linkId,
          resourceId: input.resourceId,
          versionId: input.expectedHeadVersionId,
        });

        return {
          linkId: input.linkId,
          publicationId: input.publicationId,
          versionId: input.expectedHeadVersionId,
        };
      });
    },

    updatePublicLinkToNewest(db, input) {
      return runTransactional(db, async (tx) => {
        // 1. Lock resources FOR UPDATE
        const resource = await lockResourceForUpdate(tx, schema, input.resourceId);
        if (
          resource === null ||
          resource.ownerId !== input.ownerId ||
          resource.deletedAt !== null
        ) {
          throw new ExequaturRollback({ type: "not_found" });
        }
        if (resource.headVersionId !== input.expectedHeadVersionId) {
          throw new ExequaturRollback({ type: "conflict", reason: "stale_head" });
        }

        // 2. Lock public_links FOR UPDATE
        const link = await lockPublicLinkForUpdate(tx, schema, input.linkId, input.resourceId);
        if (link === null) {
          throw new ExequaturRollback({ type: "not_found" });
        }
        if (link.revokedAt !== null) {
          throw new ExequaturRollback({ type: "conflict", reason: "link_revoked" });
        }
        if (link.currentPublicationId !== input.expectedPublicationId) {
          throw new ExequaturRollback({ type: "conflict", reason: "stale_publication" });
        }

        // 3. Lock dependency_versions FOR SHARE & run write-gate
        const gate = await checkWriteEntitlement(tx, schema, {
          ownerId: input.ownerId,
          versionId: input.expectedHeadVersionId,
        });
        if (!gate.allowed) {
          throw new ExequaturRollback({
            type: "entitlement_denied",
            dependencyVersionIds: gate.deniedDependencyVersionIds,
          });
        }

        await tx.insert(publications).values({
          id: input.newPublicationId,
          linkId: input.linkId,
          resourceId: input.resourceId,
          versionId: input.expectedHeadVersionId,
        });

        await tx
          .update(publicLinks)
          .set({ currentPublicationId: input.newPublicationId })
          .where(eq(publicLinks.id, input.linkId));

        return {
          publicationId: input.newPublicationId,
          versionId: input.expectedHeadVersionId,
        };
      });
    },

    updatePublicLinkToVersion(db, input) {
      return runTransactional(db, async (tx) => {
        if (!allowVersionRollback) {
          throw new ExequaturRollback({ type: "not_found" });
        }
        if (input.disclosureConfirmed !== true) {
          throw new ExequaturRollback({ type: "disclosure_required" });
        }

        // 1. Lock resources FOR UPDATE
        const resource = await lockResourceForUpdate(tx, schema, input.resourceId);
        if (
          resource === null ||
          resource.ownerId !== input.ownerId ||
          resource.deletedAt !== null
        ) {
          throw new ExequaturRollback({ type: "not_found" });
        }

        // 2. Lock public_links FOR UPDATE
        const link = await lockPublicLinkForUpdate(tx, schema, input.linkId, input.resourceId);
        if (link === null) {
          throw new ExequaturRollback({ type: "not_found" });
        }
        if (link.revokedAt !== null) {
          throw new ExequaturRollback({ type: "conflict", reason: "link_revoked" });
        }
        if (link.currentPublicationId !== input.expectedPublicationId) {
          throw new ExequaturRollback({ type: "conflict", reason: "stale_publication" });
        }

        const targetVersions = await tx
          .select({ id: resourceVersions.id })
          .from(resourceVersions)
          .where(
            and(
              eq(resourceVersions.id, input.targetVersionId),
              eq(resourceVersions.resourceId, input.resourceId),
            ),
          );
        if (targetVersions.length === 0) {
          throw new ExequaturRollback({ type: "not_found" });
        }

        // 3. Lock dependency_versions FOR SHARE & run write-gate
        const gate = await checkWriteEntitlement(tx, schema, {
          ownerId: input.ownerId,
          versionId: input.targetVersionId,
        });
        if (!gate.allowed) {
          throw new ExequaturRollback({
            type: "entitlement_denied",
            dependencyVersionIds: gate.deniedDependencyVersionIds,
          });
        }

        await tx.insert(publications).values({
          id: input.newPublicationId,
          linkId: input.linkId,
          resourceId: input.resourceId,
          versionId: input.targetVersionId,
        });

        await tx
          .update(publicLinks)
          .set({ currentPublicationId: input.newPublicationId })
          .where(eq(publicLinks.id, input.linkId));

        return {
          publicationId: input.newPublicationId,
          versionId: input.targetVersionId,
        };
      });
    },

    revokePublicLink(db, input) {
      return runTransactional(db, async (tx) => {
        // 1. Lock resources FOR UPDATE
        const resource = await lockResourceForUpdate(tx, schema, input.resourceId);
        if (resource === null || resource.ownerId !== input.ownerId) {
          throw new ExequaturRollback({ type: "not_found" });
        }

        // 2. Lock public_links FOR UPDATE (no entitlement check: owner may revoke blocked links)
        const link = await lockPublicLinkForUpdate(tx, schema, input.linkId, input.resourceId);
        if (link === null) {
          throw new ExequaturRollback({ type: "not_found" });
        }

        if (link.revokedAt !== null) {
          return {
            linkId: input.linkId,
            revokedAt: link.revokedAt,
            alreadyRevoked: true,
          };
        }

        const now = new Date();
        const updated = await tx
          .update(publicLinks)
          .set({ revokedAt: now })
          .where(eq(publicLinks.id, input.linkId))
          .returning({ revokedAt: publicLinks.revokedAt });

        const revokedAt = updated[0]?.revokedAt ?? now;
        return {
          linkId: input.linkId,
          revokedAt,
          alreadyRevoked: false,
        };
      });
    },

    setDependencyRedistribution(db, input) {
      return runTransactional(db, async (tx) => {
        const dep = await lockDependencyForUpdate(tx, schema, input.dependencyVersionId);
        if (dep === null || dep.ownerId !== input.ownerId) {
          throw new ExequaturRollback({ type: "not_found" });
        }

        await tx
          .update(dependencyVersions)
          .set({
            redistributionEnabled: input.enabled,
            updatedAt: new Date(),
          })
          .where(eq(dependencyVersions.id, input.dependencyVersionId));

        return {
          dependencyVersionId: input.dependencyVersionId,
          enabled: input.enabled,
        };
      });
    },

    softDeleteResource(db, input) {
      return runTransactional(db, async (tx) => {
        const resource = await lockResourceForUpdate(tx, schema, input.resourceId);
        if (resource === null || resource.ownerId !== input.ownerId) {
          throw new ExequaturRollback({ type: "not_found" });
        }

        if (resource.deletedAt !== null) {
          return {
            resourceId: input.resourceId,
            deletedAt: resource.deletedAt,
            alreadyDeleted: true,
          };
        }

        const now = new Date();
        const updated = await tx
          .update(resources)
          .set({ deletedAt: now })
          .where(eq(resources.id, input.resourceId))
          .returning({ deletedAt: resources.deletedAt });

        const deletedAt = updated[0]?.deletedAt ?? now;
        return {
          resourceId: input.resourceId,
          deletedAt,
          alreadyDeleted: false,
        };
      });
    },
  };
}
