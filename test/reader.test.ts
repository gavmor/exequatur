import { describe, expect, mock, test } from "bun:test";
import { z } from "zod";

import {
  createExequaturReader,
  TokenHashSchema,
  type PgViewerExecutor,
  type TokenHash,
} from "../src/reader/index.js";

const ProjectionSchema = z.object({
  title: z.string().min(1),
  version: z.number().int().positive(),
});

const VALID_HASH = TokenHashSchema.parse("a".repeat(64));

function createMockViewerDb(resolvedValue: unknown) {
  const execute = mock(() => Promise.resolve(resolvedValue));
  const db: PgViewerExecutor = { execute };
  return { db, execute };
}

describe("exequatur/reader validation boundaries", () => {
  const reader = createExequaturReader({
    projectionSchema: ProjectionSchema,
  });

  test.each([
    ["empty string", ""],
    ["null at runtime", null],
    ["undefined at runtime", undefined],
    ["number at runtime", 12345],
  ])(
    "rejects invalid TokenHash (%s) with ZodError before querying Postgres",
    async (_label, badInput) => {
      const { db, execute } = createMockViewerDb({ rows: [] });

      await expect(reader.getPublicProjection(db, badInput as TokenHash)).rejects.toThrow(
        z.ZodError,
      );

      expect(execute).not.toHaveBeenCalled();
    },
  );

  test.each([
    ["node-postgres / PGlite ({ rows })", (row: unknown) => ({ rows: [row] })],
    ["postgres.js (array)", (row: unknown) => [row]],
  ])("strips extra/private keys from returned JSONB projections (%s)", async (_driver, wrap) => {
    const { db, execute } = createMockViewerDb(
      wrap({
        public_projection: {
          title: "Public View",
          version: 2,
          provenance: {
            authorEmail: "author@example.com",
            secretNotes: "must-not-leak",
          },
          internalFlags: ["beta"],
        },
        unexpectedExtraColumn: "ignored",
      }),
    );

    const projection = await reader.getPublicProjection(db, VALID_HASH);

    expect(execute).toHaveBeenCalledTimes(1);
    expect(projection).toEqual({ title: "Public View", version: 2 });
    expect(Object.keys(projection ?? {})).toEqual(["title", "version"]);
  });

  test.each([
    ["node-postgres / PGlite ({ rows: [] })", { rows: [] }],
    ["postgres.js ([])", []],
  ])("returns null when get_public_projection yields 0 rows (%s)", async (_driver, empty) => {
    const { db, execute } = createMockViewerDb(empty);

    const projection = await reader.getPublicProjection(db, VALID_HASH);

    expect(execute).toHaveBeenCalledTimes(1);
    expect(projection).toBeNull();
  });

  test.each([
    ["missing required field", { rows: [{ public_projection: { title: "No Version" } }] }],
    ["wrong field types", { rows: [{ public_projection: { title: "", version: "2" } }] }],
    ["null projection value", { rows: [{ public_projection: null }] }],
    ["unparsed JSON string", { rows: [{ public_projection: '{"title":"Public","version":1}' }] }],
    ["missing public_projection column", { rows: [{ payload: { title: "Public", version: 1 } }] }],
    ["malformed driver envelope", { notRows: [] }],
  ])("rejects malformed JSONB rows with ZodError (%s)", async (_caseName, rawResult) => {
    const { db, execute } = createMockViewerDb(rawResult);

    await expect(reader.getPublicProjection(db, VALID_HASH)).rejects.toThrow(z.ZodError);

    expect(execute).toHaveBeenCalledTimes(1);
  });
});
