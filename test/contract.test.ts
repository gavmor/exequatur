import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";
import { createExequaturReader } from "../src/reader/index.js";
import { createExequaturSchema } from "../src/schema/index.js";
import { registerContractSuite } from "../src/testing/index.js";
import { createExequaturWriter } from "../src/writer/index.js";

interface SamplePayload {
  label: string;
  privateProvenance: string;
}

interface SampleProjection {
  label: string;
}

const schema = createExequaturSchema<SamplePayload, SampleProjection>();
const writer = createExequaturWriter({
  schema,
  project: (payload) => ({ label: payload.label }),
  allowVersionRollback: true,
});
const reader = createExequaturReader<SampleProjection>(schema);

const clients = new WeakMap<object, PGlite>();

registerContractSuite({
  async createDb() {
    const pglite = new PGlite();
    await pglite.exec(schema.generateTablesDdl());
    await pglite.exec(schema.generateSecurityDdl());
    const db = drizzle(pglite);
    clients.set(db, pglite);
    return db;
  },
  async closeDb(db) {
    const pglite = clients.get(db);
    if (pglite) {
      await pglite.close();
    }
  },
  writer,
  reader,
  allowVersionRollback: true,
  makePayload: ({ label, privateSecret }) => ({
    label,
    privateProvenance: privateSecret,
  }),
  async fetchPublicLink(db, tokenHash) {
    const projection = await reader.getPublicProjection(db, tokenHash);
    if (projection === null) {
      return Response.json(
        { error: "not_found" },
        { status: 404, headers: { "cache-control": "no-store" } },
      );
    }
    return Response.json(projection, {
      status: 200,
      headers: { "cache-control": "no-store" },
    });
  },
});
