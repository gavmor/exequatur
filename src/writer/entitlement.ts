import { asc, eq, inArray } from "drizzle-orm";

import type { ExequaturSchema } from "../schema/index.js";
import type { DependencyVersionId, OwnerId } from "../types.js";
import { DomainAbortError, type PgDbOrTx } from "./lock.js";

export async function assertVersionRedistributable<TPayload, TProjection>(
  tx: PgDbOrTx,
  schema: ExequaturSchema<TPayload, TProjection>,
  input: {
    versionId: string;
    resourceOwnerId: OwnerId;
  },
): Promise<void> {
  const { dependencyVersions, versionDependencyRefs } = schema.tables;

  const refs = await tx
    .select({ dependencyVersionId: versionDependencyRefs.dependencyVersionId })
    .from(versionDependencyRefs)
    .where(eq(versionDependencyRefs.versionId, input.versionId));

  const uniqueIds = [...new Set(refs.map((r) => r.dependencyVersionId))].toSorted();
  if (uniqueIds.length === 0) {
    return;
  }

  // Deterministic ORDER BY id + FOR SHARE serializes with toggle writes cleanly
  const deps = await tx
    .select({
      id: dependencyVersions.id,
      ownerId: dependencyVersions.ownerId,
      redistributionEnabled: dependencyVersions.redistributionEnabled,
    })
    .from(dependencyVersions)
    .where(inArray(dependencyVersions.id, uniqueIds))
    .orderBy(asc(dependencyVersions.id))
    .for("share");

  const byId = new Map(deps.map((d) => [d.id, d]));
  const denied: DependencyVersionId[] = [];

  for (const depId of uniqueIds) {
    const dep = byId.get(depId);
    const allowed =
      dep !== undefined && (dep.ownerId === input.resourceOwnerId || dep.redistributionEnabled);

    if (!allowed) {
      denied.push(depId as DependencyVersionId);
    }
  }

  if (denied.length > 0) {
    throw new DomainAbortError({
      type: "entitlement_denied",
      dependencyVersionIds: denied,
    });
  }
}
