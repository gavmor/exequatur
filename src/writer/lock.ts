import { and, asc, eq, inArray } from "drizzle-orm";
import type { ExequaturSchema } from "../schema/index.js";
import type { DependencyVersionId, LinkId, PgDbOrTx, ResourceId } from "../types.js";

/**
 * Deterministic deadlock-free lock helpers.
 *
 * All multi-table write paths MUST acquire locks strictly in this order:
 *   1. `publication.resources`           (`FOR UPDATE`)
 *   2. `publication.public_links`        (`FOR UPDATE`)
 *   3. `entitlement.dependency_versions` (`ORDER BY id ASC FOR SHARE` or `FOR UPDATE`)
 */

export async function lockResourceForUpdate<TPayload, TProjection>(
  tx: PgDbOrTx,
  schema: ExequaturSchema<TPayload, TProjection>,
  resourceId: ResourceId,
) {
  const { resources } = schema.tables;
  const rows = await tx.select().from(resources).where(eq(resources.id, resourceId)).for("update");
  return rows[0] ?? null;
}

export async function lockPublicLinkForUpdate<TPayload, TProjection>(
  tx: PgDbOrTx,
  schema: ExequaturSchema<TPayload, TProjection>,
  linkId: LinkId,
  resourceId: ResourceId,
) {
  const { publicLinks } = schema.tables;
  const rows = await tx
    .select()
    .from(publicLinks)
    .where(and(eq(publicLinks.id, linkId), eq(publicLinks.resourceId, resourceId)))
    .for("update");
  return rows[0] ?? null;
}

export async function lockDependenciesForShare<TPayload, TProjection>(
  tx: PgDbOrTx,
  schema: ExequaturSchema<TPayload, TProjection>,
  dependencyVersionIds: readonly DependencyVersionId[],
) {
  const uniqueSortedIds = [...new Set(dependencyVersionIds)].toSorted();
  if (uniqueSortedIds.length === 0) {
    return [];
  }

  const { dependencyVersions } = schema.tables;
  return tx
    .select()
    .from(dependencyVersions)
    .where(inArray(dependencyVersions.id, uniqueSortedIds))
    .orderBy(asc(dependencyVersions.id))
    .for("share");
}

export async function lockDependencyForUpdate<TPayload, TProjection>(
  tx: PgDbOrTx,
  schema: ExequaturSchema<TPayload, TProjection>,
  dependencyVersionId: DependencyVersionId,
) {
  const { dependencyVersions } = schema.tables;
  const rows = await tx
    .select()
    .from(dependencyVersions)
    .where(eq(dependencyVersions.id, dependencyVersionId))
    .for("update");
  return rows[0] ?? null;
}
