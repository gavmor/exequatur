import { asc, eq } from "drizzle-orm";
import type { ExequaturSchema } from "../schema/index.js";
import type { DependencyVersionId, OwnerId, PgDbOrTx, VersionId } from "../types.js";
import { lockDependenciesForShare } from "./lock.js";

export type EntitlementCheckResult =
  | { readonly allowed: true }
  | { readonly allowed: false; readonly deniedDependencyVersionIds: DependencyVersionId[] };

/**
 * Shared write-gate entitlement check.
 *
 * Acquires `FOR SHARE` locks in deterministic `ORDER BY id` order on every
 * dependency version pinned by `versionId`, then enforces:
 * - Same-owner dependencies are exempt from the redistribution toggle.
 * - All third-party dependencies MUST exist and have `redistribution_enabled = true`.
 */
export async function checkWriteEntitlement<TPayload, TProjection>(
  tx: PgDbOrTx,
  schema: ExequaturSchema<TPayload, TProjection>,
  input: {
    readonly ownerId: OwnerId;
    readonly versionId: VersionId;
  },
): Promise<EntitlementCheckResult> {
  const { versionDependencyRefs } = schema.tables;

  const refs = await tx
    .select({ dependencyVersionId: versionDependencyRefs.dependencyVersionId })
    .from(versionDependencyRefs)
    .where(eq(versionDependencyRefs.versionId, input.versionId))
    .orderBy(asc(versionDependencyRefs.dependencyVersionId));

  if (refs.length === 0) {
    return { allowed: true };
  }

  const refIds = refs.map((r) => r.dependencyVersionId as DependencyVersionId);
  const lockedDeps = await lockDependenciesForShare(tx, schema, refIds);
  const byId = new Map(lockedDeps.map((dep) => [dep.id, dep]));

  const deniedDependencyVersionIds: DependencyVersionId[] = [];
  for (const depId of refIds) {
    const dep = byId.get(depId);
    if (!dep) {
      deniedDependencyVersionIds.push(depId);
      continue;
    }
    const isSameOwner = dep.ownerId === input.ownerId;
    if (!isSameOwner && !dep.redistributionEnabled) {
      deniedDependencyVersionIds.push(depId);
    }
  }

  if (deniedDependencyVersionIds.length > 0) {
    return { allowed: false, deniedDependencyVersionIds };
  }

  return { allowed: true };
}
