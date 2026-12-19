import { and, eq, sql } from "drizzle-orm";
import { ResultAsync, errAsync } from "neverthrow";
import type { z } from "zod";

import type { ExequaturSchema } from "../schema/index.js";
import type {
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
import { assertVersionRedistributable } from "./entitlement.js";
import {
  DomainAbortError,
  lockActiveResource,
  lockPublicLink,
  runTransaction,
  type PgDbOrTx,
} from "./lock.js";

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
};
export { assertVersionRedistributable } from "./entitlement.js";
export {
  DomainAbortError,
  lockActiveResource,
  lockPublicLink,
  runTransaction,
  type PgDbOrTx,
} from "./lock.js";

export interface ExequaturWriterConfig<TPayload, TProjection> {
  schema: ExequaturSchema<TPayload, TProjection>;
  /**
   * Zod allowlist schema producing the sanitized public projection.
   * `z.object(...)` strips unknown/private keys by default, preventing accidental `...rest` leaks.
   */
  projectionSchema: z.ZodType<TProjection>;
  /** Opt-in: omit or set false to disable explicit older-version rollbacks. */
  allowVersionRollback?: boolean;
}

export interface ResolveDependenciesContext<TPayload> {
  ownerId: OwnerId;
  resourceId: ResourceId;
  headVersionId: VersionId;
  payload: TPayload;
}

/**
 * Resolves authoritative dependency version IDs inside `saveVersion`'s
 * transaction immediately after `lockActiveResource` and the head CAS check.
 *
 * Atomicity note: this eliminates TOCTOU drift between dependency lookup and
 * `version_dependency_refs` persistence **only** when the host dependency
 * catalog lives in the same PostgreSQL database and is queried through `tx`.
 */
export type ResolveDependenciesFn<TPayload> = (
  tx: PgDbOrTx,
  ctx: ResolveDependenciesContext<TPayload>,
) => readonly DependencyVersionId[] | Promise<readonly DependencyVersionId[]>;

export type SaveVersionInput<TPayload> = {
  ownerId: OwnerId;
  resourceId: ResourceId;
  expectedHeadVersionId: VersionId;
  newVersionId: VersionId;
  payload: TPayload;
} & (
  | {
      /**
       * Resolves dependency version IDs inside `saveVersion`'s transaction
       * after `lockActiveResource` and the head CAS check. Atomic with version
       * persistence only when the catalog lives in the same Postgres database
       * and is queried via `tx`.
       */
      resolveDependencies: ResolveDependenciesFn<TPayload>;
      dependencyVersionIds?: never;
    }
  | {
      dependencyVersionIds: readonly DependencyVersionId[];
      resolveDependencies?: never;
    }
);

export function createExequaturWriter<TPayload, TProjection>(
  config: ExequaturWriterConfig<TPayload, TProjection>,
) {
  const { schema, projectionSchema, allowVersionRollback = false } = config;
  const {
    dependencyVersions,
    publications,
    publicLinks,
    resources,
    resourceVersions,
    versionDependencyRefs,
  } = schema.tables;

  async function commitLinkUpdate(
    tx: PgDbOrTx,
    input: {
      ownerId: OwnerId;
      resourceId: ResourceId;
      linkId: LinkId;
      expectedPublicationId?: PublicationId;
      targetVersionId: VersionId;
      newPublicationId: PublicationId;
    },
  ) {
    // 2. Lock public_links after resources (preserves global lock DAG)
    const link = await lockPublicLink(tx, schema, {
      linkId: input.linkId,
      resourceId: input.resourceId,
    });

    if (link.revokedAt !== null) {
      throw new DomainAbortError({ type: "conflict", reason: "link_revoked" });
    }

    if (
      input.expectedPublicationId !== undefined &&
      link.currentPublicationId !== input.expectedPublicationId
    ) {
      throw new DomainAbortError({
        type: "conflict",
        reason: "stale_publication",
      });
    }

    // 3. Lock dependency_versions (ORDER BY id FOR SHARE) & enforce write gate
    await assertVersionRedistributable(tx, schema, {
      versionId: input.targetVersionId,
      resourceOwnerId: input.ownerId,
    });

    // 4. Append immutable publication history & advance link pointer
    await tx.insert(publications).values({
      id: input.newPublicationId,
      linkId: input.linkId,
      resourceId: input.resourceId,
      versionId: input.targetVersionId,
    });

    await tx
      .update(publicLinks)
      .set({ currentPublicationId: input.newPublicationId })
      .where(and(eq(publicLinks.id, input.linkId), eq(publicLinks.resourceId, input.resourceId)));

    return {
      publicationId: input.newPublicationId,
      versionId: input.targetVersionId,
    };
  }

  return {
    schema,

    saveVersion(
      db: PgDbOrTx,
      input: SaveVersionInput<TPayload>,
    ): ResultAsync<{ versionId: VersionId; createdAt: Date }, ExequaturError> {
      return new ResultAsync(
        Promise.resolve().then(() => {
          const publicProjection = projectionSchema.parse(input.payload);
          return runTransaction(db, async (tx) => {
            const resource = await lockActiveResource(tx, schema, {
              resourceId: input.resourceId,
              ownerId: input.ownerId,
            });

            if (resource.headVersionId !== input.expectedHeadVersionId) {
              throw new DomainAbortError({
                type: "conflict",
                reason: "stale_head",
              });
            }

            const resolvedDepIds = input.resolveDependencies
              ? await input.resolveDependencies(tx, {
                  ownerId: input.ownerId,
                  resourceId: input.resourceId,
                  headVersionId: resource.headVersionId as VersionId,
                  payload: input.payload,
                })
              : input.dependencyVersionIds;
            const uniqueDepIds = [...new Set(resolvedDepIds)];

            const [inserted] = await tx
              .insert(resourceVersions)
              .values({
                id: input.newVersionId,
                resourceId: input.resourceId,
                payload: input.payload,
                publicProjection,
              })
              .returning({ createdAt: resourceVersions.createdAt });

            if (!inserted) {
              throw new Error("Expected inserted resource_versions row");
            }

            if (uniqueDepIds.length > 0) {
              await tx.insert(versionDependencyRefs).values(
                uniqueDepIds.map((dependencyVersionId) => ({
                  versionId: input.newVersionId,
                  dependencyVersionId,
                })),
              );
            }

            await tx
              .update(resources)
              .set({ headVersionId: input.newVersionId })
              .where(eq(resources.id, input.resourceId));

            return {
              versionId: input.newVersionId,
              createdAt: inserted.createdAt,
            };
          });
        }),
      );
    },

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
    > {
      return runTransaction(db, async (tx) => {
        // 1. Lock resource & verify head CAS
        const resource = await lockActiveResource(tx, schema, {
          resourceId: input.resourceId,
          ownerId: input.ownerId,
        });

        if (resource.headVersionId !== input.expectedHeadVersionId) {
          throw new DomainAbortError({
            type: "conflict",
            reason: "stale_head",
          });
        }

        // 2. Lock dependency_versions (FOR SHARE) & enforce write gate
        await assertVersionRedistributable(tx, schema, {
          versionId: resource.headVersionId,
          resourceOwnerId: input.ownerId,
        });

        // 3. Insert public_links first (public_links_current_pub_fk is DEFERRED),
        //    then insert publications (publications_link_resource_fk is IMMEDIATE).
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
          versionId: resource.headVersionId,
        });

        return {
          linkId: input.linkId,
          publicationId: input.publicationId,
          versionId: resource.headVersionId as VersionId,
        };
      });
    },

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
    ): ResultAsync<{ publicationId: PublicationId; versionId: VersionId }, ExequaturError> {
      return runTransaction(db, async (tx) => {
        // 1. Lock resource & enforce newest-at-commit CAS
        const resource = await lockActiveResource(tx, schema, {
          resourceId: input.resourceId,
          ownerId: input.ownerId,
        });

        if (resource.headVersionId !== input.expectedHeadVersionId) {
          throw new DomainAbortError({
            type: "conflict",
            reason: "stale_head",
          });
        }

        return commitLinkUpdate(tx, {
          ownerId: input.ownerId,
          resourceId: input.resourceId,
          linkId: input.linkId,
          expectedPublicationId: input.expectedPublicationId,
          targetVersionId: resource.headVersionId as VersionId,
          newPublicationId: input.newPublicationId,
        });
      });
    },

    updatePublicLinkToHead(
      db: PgDbOrTx,
      input: {
        ownerId: OwnerId;
        resourceId: ResourceId;
        linkId: LinkId;
        publicationId: PublicationId;
        expectedHeadVersionId: VersionId;
      },
    ): ResultAsync<{ publicationId: PublicationId; versionId: VersionId }, ExequaturError> {
      return runTransaction(db, async (tx) => {
        // 1. Lock resource & enforce newest-at-commit CAS
        const resource = await lockActiveResource(tx, schema, {
          resourceId: input.resourceId,
          ownerId: input.ownerId,
        });

        if (resource.headVersionId !== input.expectedHeadVersionId) {
          throw new DomainAbortError({
            type: "conflict",
            reason: "stale_head",
          });
        }

        return commitLinkUpdate(tx, {
          ownerId: input.ownerId,
          resourceId: input.resourceId,
          linkId: input.linkId,
          targetVersionId: resource.headVersionId as VersionId,
          newPublicationId: input.publicationId,
        });
      });
    },

    updatePublicLinkToVersion(
      db: PgDbOrTx,
      input: {
        ownerId: OwnerId;
        resourceId: ResourceId;
        linkId: LinkId;
        expectedPublicationId: PublicationId;
        targetVersionId: VersionId;
        newPublicationId: PublicationId;
        disclosureConfirmed: boolean;
      },
    ): ResultAsync<{ publicationId: PublicationId; versionId: VersionId }, ExequaturError> {
      if (!allowVersionRollback || !input.disclosureConfirmed) {
        return errAsync({ type: "disclosure_required" });
      }

      return runTransaction(db, async (tx) => {
        // 1. Lock resource
        await lockActiveResource(tx, schema, {
          resourceId: input.resourceId,
          ownerId: input.ownerId,
        });

        // Verify target version belongs to this resource
        const [version] = await tx
          .select({ id: resourceVersions.id })
          .from(resourceVersions)
          .where(
            and(
              eq(resourceVersions.id, input.targetVersionId),
              eq(resourceVersions.resourceId, input.resourceId),
            ),
          );

        if (!version) {
          throw new DomainAbortError({ type: "not_found" });
        }

        return commitLinkUpdate(tx, {
          ownerId: input.ownerId,
          resourceId: input.resourceId,
          linkId: input.linkId,
          expectedPublicationId: input.expectedPublicationId,
          targetVersionId: input.targetVersionId,
          newPublicationId: input.newPublicationId,
        });
      });
    },

    revokePublicLink(
      db: PgDbOrTx,
      input: {
        ownerId: OwnerId;
        resourceId: ResourceId;
        linkId: LinkId;
      },
    ): ResultAsync<{ linkId: LinkId; revokedAt: Date; alreadyRevoked: boolean }, ExequaturError> {
      return runTransaction(db, async (tx) => {
        // Verify ownership (intentionally allows revoking links on soft-deleted resources)
        const [resource] = await tx
          .select({ id: resources.id })
          .from(resources)
          .where(and(eq(resources.id, input.resourceId), eq(resources.ownerId, input.ownerId)));

        if (!resource) {
          throw new DomainAbortError({ type: "not_found" });
        }

        // Only locks public_links (cannot deadlock with resources -> public_links)
        const link = await lockPublicLink(tx, schema, {
          linkId: input.linkId,
          resourceId: input.resourceId,
        });

        if (link.revokedAt !== null) {
          return {
            linkId: input.linkId,
            revokedAt: link.revokedAt,
            alreadyRevoked: true,
          };
        }

        const [revoked] = await tx
          .update(publicLinks)
          .set({ revokedAt: sql`now()` })
          .where(
            and(eq(publicLinks.id, input.linkId), eq(publicLinks.resourceId, input.resourceId)),
          )
          .returning({ revokedAt: publicLinks.revokedAt });

        if (!revoked?.revokedAt) {
          throw new Error("Expected revoked_at timestamp after update");
        }

        return {
          linkId: input.linkId,
          revokedAt: revoked.revokedAt,
          alreadyRevoked: false,
        };
      });
    },

    setDependencyRedistribution(
      db: PgDbOrTx,
      input: {
        ownerId: OwnerId;
        dependencyVersionId: DependencyVersionId;
        enabled: boolean;
      },
    ): ResultAsync<{ dependencyVersionId: DependencyVersionId; enabled: boolean }, ExequaturError> {
      return runTransaction(db, async (tx) => {
        // Only locks dependency_versions (sink node of the lock DAG)
        const [dep] = await tx
          .select({ id: dependencyVersions.id })
          .from(dependencyVersions)
          .where(
            and(
              eq(dependencyVersions.id, input.dependencyVersionId),
              eq(dependencyVersions.ownerId, input.ownerId),
            ),
          )
          .for("update");

        if (!dep) {
          throw new DomainAbortError({ type: "not_found" });
        }

        await tx
          .update(dependencyVersions)
          .set({
            redistributionEnabled: input.enabled,
            updatedAt: sql`now()`,
          })
          .where(eq(dependencyVersions.id, input.dependencyVersionId));

        return {
          dependencyVersionId: input.dependencyVersionId,
          enabled: input.enabled,
        };
      });
    },
  };
}

export type ExequaturWriter<TPayload, TProjection> = ReturnType<
  typeof createExequaturWriter<TPayload, TProjection>
>;
