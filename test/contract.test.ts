import { PGlite } from "@electric-sql/pglite";
import { drizzle } from "drizzle-orm/pglite";

import { createExequaturSchema } from "../src/schema/index.js";
import { registerContractSuite } from "./helpers/contract.js";
import type { GatePayload, GateProjection } from "./helpers/security-gate.js";

const schema = createExequaturSchema<GatePayload, GateProjection>();

registerContractSuite({
  schema,
  allowVersionRollback: true,
  async createDb() {
    const client = new PGlite();
    await client.exec(schema.generateTablesDdl());
    await client.exec(`BEGIN;\n${schema.generateSecurityDdl()}\nCOMMIT;`);
    return {
      db: drizzle(client),
      close: () => client.close(),
    };
  },
});
