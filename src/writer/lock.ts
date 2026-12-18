import { and, eq, isNull } from "drizzle-orm";
import type { PgDatabase } from "drizzle-orm/pg-core";
import { ResultAsync, err, ok } from "neverthrow";

import type { ExequaturSchema } from "../schema/index.js";
import type { ExequaturError, LinkId, OwnerId, ResourceId } from "../types.js";

// Accepts either a top-level Drizzle DB or an active transaction (SAVEPOINT)
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type PgDbOrTx = PgDatabase<any, any, any>;

export class DomainAbortError extends Error {
  readonly error: ExequaturError;

  constructor(error: ExequaturError) {
    super(error.type);
    this.name = "DomainAbortError";
    this.error = error;
  }
}

/**
 * Drizzle only rolls back a transaction when the callback throws.
 * Domain failures throw DomainAbortError to trigger ROLLBACK, then convert
 * cleanly into neverthrow Err values; unexpected DB errors still reject.
 */
export function runTransaction<T>(
  db: PgDbOrTx,
  fn: (tx: PgDbOrTx) => Promise<T>,
): ResultAsync<T, ExequaturError> {
  return new ResultAsync(
    db
      .transaction(async (tx) => ok<T, ExequaturError>(await fn(tx)))
      .catch((cause: unknown) => {
        if (cause instanceof DomainAbortError) {
          return err<T, ExequaturError>(cause.error);
        }
        throw cause;
      }),
  );
}

export async function lockActiveResource<TPayload, TProjection>(
  tx: PgDbOrTx,
  schema: ExequaturSchema<TPayload, TProjection>,
  input: { resourceId: ResourceId; ownerId: OwnerId },
) {
  const { resources } = schema.tables;
  const [resource] = await tx
    .select({
      id: resources.id,
      ownerId: resources.ownerId,
      headVersionId: resources.headVersionId,
    })
    .from(resources)
    .where(
      and(
        eq(resources.id, input.resourceId),
        eq(resources.ownerId, input.ownerId),
        isNull(resources.deletedAt),
      ),
    )
    .for("update");

  if (!resource) {
    throw new DomainAbortError({ type: "not_found" });
  }

  return resource;
}

export async function lockPublicLink<TPayload, TProjection>(
  tx: PgDbOrTx,
  schema: ExequaturSchema<TPayload, TProjection>,
  input: { linkId: LinkId; resourceId: ResourceId },
) {
  const { publicLinks } = schema.tables;
  const [link] = await tx
    .select({
      id: publicLinks.id,
      currentPublicationId: publicLinks.currentPublicationId,
      revokedAt: publicLinks.revokedAt,
    })
    .from(publicLinks)
    .where(and(eq(publicLinks.id, input.linkId), eq(publicLinks.resourceId, input.resourceId)))
    .for("update");

  if (!link) {
    throw new DomainAbortError({ type: "not_found" });
  }

  return link;
}
