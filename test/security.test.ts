import { afterAll, beforeAll } from "bun:test";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import postgres from "postgres";

import { createExequaturSchema } from "../src/schema/index.js";
import {
  registerPostgresSecurityGate,
  type GatePayload,
  type GateProjection,
} from "../src/testing/index.js";

const schema = createExequaturSchema<GatePayload, GateProjection>();
const VIEWER_PASSWORD = "exequatur_viewer_password";

let container: StartedPostgreSqlContainer | undefined;
let adminUrl = "";
let viewerUrl = "";

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:16-alpine").start();
  adminUrl = container.getConnectionUri();

  const adminSql = postgres(adminUrl, { max: 1 });
  try {
    await adminSql.unsafe(schema.generateTablesDdl());
    await adminSql.unsafe(schema.generateSecurityDdl());
    await adminSql.unsafe(
      `ALTER ROLE ${schema.config.viewerRole} WITH LOGIN PASSWORD '${VIEWER_PASSWORD}'`,
    );
  } finally {
    await adminSql.end({ timeout: 5 });
  }

  const parsed = new URL(adminUrl);
  parsed.username = schema.config.viewerRole;
  parsed.password = VIEWER_PASSWORD;
  viewerUrl = parsed.toString();
}, 60_000);

afterAll(async () => {
  if (container) {
    await container.stop();
  }
});

registerPostgresSecurityGate({
  schema,
  getConnectionInfo: () => ({ adminUrl, viewerUrl }),
});
