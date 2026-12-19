import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { PostgreSqlContainer, type StartedPostgreSqlContainer } from "@testcontainers/postgresql";
import { PgDialect } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/postgres-js";
import { PostgresError } from "pg-error-enum";
import postgres from "postgres";

const pgDialect = new PgDialect();

import {
  assertSecurityBoundary,
  auditSecurityBoundary,
  ExequaturAuditError,
} from "../src/audit/index.js";
import { createExequaturSchema } from "../src/schema/index.js";
import {
  GateProjectionSchema,
  registerPostgresSecurityGate,
  type GatePayload,
  type GateProjection,
} from "./helpers/security-gate.js";

const schema = createExequaturSchema<GatePayload, GateProjection>();

function getPgErrorCode(cause: unknown): string | undefined {
  if (cause !== null && typeof cause === "object") {
    if ("code" in cause && typeof cause.code === "string") {
      return cause.code;
    }
    if ("cause" in cause) {
      return getPgErrorCode(cause.cause);
    }
  }
  return undefined;
}

function buildRoleUrl(baseUri: string, username: string, password: string): string {
  const parsed = new URL(baseUri);
  parsed.username = username;
  parsed.password = password;
  return parsed.toString();
}

let container: StartedPostgreSqlContainer | undefined;
let migratorUrl = "";
let viewerUrl = "";

beforeAll(async () => {
  container = await new PostgreSqlContainer("postgres:16-alpine").start();
  const rootUrl = container.getConnectionUri();
  const dbIdent = pgDialect.escapeName(container.getDatabase());

  const migratorRole = "exequatur_migrator";
  const migratorPassword = "migrator_test_password";
  const viewerPassword = "viewer_test_password";

  // 1. Provision a managed-Postgres-style NOSUPERUSER CREATEROLE migration user
  const rootSql = postgres(rootUrl, { max: 1 });
  try {
    await rootSql.unsafe(`
      CREATE ROLE ${pgDialect.escapeName(migratorRole)}
        LOGIN PASSWORD ${pgDialect.escapeString(migratorPassword)}
        NOSUPERUSER CREATEROLE NOCREATEDB NOINHERIT NOBYPASSRLS;
      GRANT CREATE ON DATABASE ${dbIdent} TO ${pgDialect.escapeName(migratorRole)};
    `);
  } finally {
    await rootSql.end({ timeout: 5 });
  }

  migratorUrl = buildRoleUrl(rootUrl, migratorRole, migratorPassword);
  viewerUrl = buildRoleUrl(rootUrl, schema.config.viewerRole, viewerPassword);

  // 2. Apply table DDL and run generateSecurityDdl() TWICE as the non-superuser migrator
  const migratorSql = postgres(migratorUrl, { max: 1 });
  try {
    await migratorSql.begin(async (tx) => {
      await tx.unsafe(schema.generateTablesDdl());
      await tx.unsafe(schema.generateSecurityDdl());
    });

    // Run #2 proves bootstrap idempotence once definer already owns get_public_projection()
    await migratorSql.begin(async (tx) => {
      await tx.unsafe(schema.generateSecurityDdl());
    });

    // Migrator holds PG16 bootstrap ADMIN OPTION on viewerRole, so ALTER ROLE works without superuser
    await migratorSql.unsafe(
      `ALTER ROLE ${pgDialect.escapeName(schema.config.viewerRole)} WITH PASSWORD ${pgDialect.escapeString(viewerPassword)}`,
    );
  } finally {
    await migratorSql.end({ timeout: 5 });
  }
}, 60_000);

afterAll(async () => {
  if (container) {
    await container.stop();
  }
});

// Full Cases 7.15–7.20 running under the non-superuser migrator
registerPostgresSecurityGate({
  schema,
  projectionSchema: GateProjectionSchema,
  getConnectionInfo: () => ({ adminUrl: migratorUrl, viewerUrl }),
});

// PG16 follow-on replacement lifecycle check (two sequential replacements as non-superuser)
describe("PG16 NOSUPERUSER CREATEROLE follow-on replacement lifecycle", () => {
  test("replaces get_public_projection twice in sequence, preserves security metadata, and cleans up grants", async () => {
    const migratorSql = postgres(migratorUrl, { max: 1 });
    const viewerSql = postgres(viewerUrl, { max: 1 });

    const {
      entitlementSchema: ent,
      publicationSchema: pub,
      definerRole,
      viewerRole,
    } = schema.config;
    const pubIdent = pgDialect.escapeName(pub);
    const entIdent = pgDialect.escapeName(ent);
    const fnSignature = `${pubIdent}.get_public_projection(text)`;

    try {
      // Confirm non-superuser CREATEROLE connection
      const [migrator] = await migratorSql<
        {
          rolsuper: boolean;
          rolcreaterole: boolean;
        }[]
      >`
        SELECT rolsuper, rolcreaterole
        FROM pg_roles
        WHERE rolname = current_user
      `;
      expect(migrator).toEqual({ rolsuper: false, rolcreaterole: true });

      // Seed a live public link so viewer reads can be verified after each replacement
      await migratorSql.unsafe(`
        TRUNCATE TABLE
          ${pubIdent}.publications,
          ${pubIdent}.public_links,
          ${pubIdent}.version_dependency_refs,
          ${pubIdent}.resource_versions,
          ${pubIdent}.resources,
          ${entIdent}.dependency_versions
        CASCADE;

        INSERT INTO ${entIdent}.dependency_versions (id, dependency_id, owner_id, redistribution_enabled)
        VALUES ('dep-v1', 'dep-1', 'owner-b', TRUE);

        INSERT INTO ${pubIdent}.resources (id, owner_id, name, head_version_id)
        VALUES ('res-1', 'owner-a', 'Resource A', 'res-1-v1');

        INSERT INTO ${pubIdent}.resource_versions (id, resource_id, payload, public_projection)
        VALUES (
          'res-1-v1', 'res-1',
          '{"title":"Public View","provenance":{"secretNotes":"do-not-leak"}}'::jsonb,
          '{"title":"Public View"}'::jsonb
        );

        INSERT INTO ${pubIdent}.version_dependency_refs (version_id, dependency_version_id)
        VALUES ('res-1-v1', 'dep-v1');

        INSERT INTO ${pubIdent}.public_links (id, resource_id, token_hash, current_publication_id)
        VALUES ('link-1', 'res-1', 'hash-1', 'pub-1');

        INSERT INTO ${pubIdent}.publications (id, link_id, resource_id, version_id)
        VALUES ('pub-1', 'link-1', 'res-1', 'res-1-v1');
      `);

      for (const marker of ["follow-on-migration:v2", "follow-on-migration:v3"]) {
        await migratorSql.begin(async (tx) => {
          await tx.unsafe(schema.generateFunctionReplacementDdl({ commentMarker: marker }));
        });

        // 1. Replacement actually updated the stored function body
        const [fnDef] = await migratorSql<{ definition: string }[]>`
          SELECT pg_get_functiondef(${fnSignature}::regprocedure) AS definition
        `;
        expect(fnDef?.definition).toContain(`-- ${marker}`);

        // 2. Ownership, SECURITY DEFINER, STABLE, search_path, row_security, and ACLs survived intact
        const [meta] = await migratorSql<
          {
            owner: string;
            is_definer: boolean;
            volatility: string;
            config: string[] | null;
            public_exec: boolean;
            viewer_exec: boolean;
            definer_reads_payload: boolean;
            definer_schema_create: boolean;
          }[]
        >`
          SELECT
            pg_get_userbyid(p.proowner) AS owner,
            p.prosecdef AS is_definer,
            p.provolatile::text AS volatility,
            p.proconfig AS config,
            has_function_privilege('public', ${fnSignature}, 'EXECUTE') AS public_exec,
            has_function_privilege(${viewerRole}, ${fnSignature}, 'EXECUTE') AS viewer_exec,
            has_column_privilege(${definerRole}, ${`${pubIdent}.resource_versions`}, 'payload', 'SELECT')
              AS definer_reads_payload,
            has_schema_privilege(${definerRole}, ${pub}, 'CREATE') AS definer_schema_create
          FROM pg_proc p
          JOIN pg_namespace n ON n.oid = p.pronamespace
          WHERE n.nspname = ${pub}
            AND p.proname = 'get_public_projection'
        `;

        expect(meta?.owner).toBe(definerRole);
        expect(meta?.is_definer).toBe(true);
        expect(meta?.volatility).toBe("s");
        expect(
          meta?.config?.some((entry) => entry === 'search_path=""' || entry === "search_path="),
        ).toBe(true);
        expect(meta?.config).toContain("row_security=off");
        expect(meta?.public_exec).toBe(false);
        expect(meta?.viewer_exec).toBe(true);
        expect(meta?.definer_reads_payload).toBe(false);
        expect(meta?.definer_schema_create).toBe(false);

        // 3. Temporary role membership removed (bootstrap ADMIN OPTION preserved, SET/INHERIT false)
        const memberships = await migratorSql<
          {
            admin_option: boolean;
            inherit_option: boolean;
            set_option: boolean;
          }[]
        >`
          SELECT m.admin_option, m.inherit_option, m.set_option
          FROM pg_auth_members m
          JOIN pg_roles r ON r.oid = m.roleid
          JOIN pg_roles u ON u.oid = m.member
          WHERE r.rolname = ${definerRole}
            AND u.rolname = current_user
        `;
        expect(memberships.some((m) => m.admin_option)).toBe(true);
        expect(memberships.every((m) => !m.set_option && !m.inherit_option)).toBe(true);

        let setRoleErr: unknown;
        try {
          await migratorSql.unsafe(`SET ROLE ${pgDialect.escapeName(definerRole)}`);
        } catch (err) {
          setRoleErr = err;
        } finally {
          await migratorSql.unsafe("RESET ROLE");
        }
        expect(getPgErrorCode(setRoleErr)).toBe(PostgresError.INSUFFICIENT_PRIVILEGE);

        // 4. Separate public_viewer login still gets strictly the allowlisted projection
        const rows = await viewerSql.unsafe(`SELECT * FROM ${pubIdent}.get_public_projection($1)`, [
          "hash-1",
        ]);
        expect(rows).toHaveLength(1);
        expect(Object.keys(rows[0] ?? {})).toEqual(["public_projection"]);
        expect(rows[0]?.public_projection).toEqual({ title: "Public View" });
        expect(JSON.stringify(rows[0])).not.toContain("provenance");
      }
    } finally {
      await Promise.all([migratorSql.end({ timeout: 5 }), viewerSql.end({ timeout: 5 })]);
    }
  });
});

describe("@gavmor/exequatur/audit read-only security boundary verifier", () => {
  test("passes cleanly on a properly migrated PG16 database and catches privilege, RLS, and connection-role drift", async () => {
    const migratorSql = postgres(migratorUrl, { max: 2 });
    const viewerSql = postgres(viewerUrl, { max: 2 });

    try {
      const adminDb = drizzle(migratorSql);
      const viewerDb = drizzle(viewerSql);

      // 1. Clean baseline passes assertSecurityBoundary (including live viewer probe + migrator cleanup)
      await assertSecurityBoundary({
        adminDb,
        viewerDb,
        config: schema.config,
        migratorRole: "exequatur_migrator",
      });

      // 2. Detects wrong viewerDb role (e.g. host accidentally wired admin/migrator pool to public route)
      const wrongViewer = await auditSecurityBoundary({
        adminDb,
        viewerDb: adminDb,
        config: schema.config,
      });
      expect(wrongViewer.ok).toBe(false);
      expect(wrongViewer.findings.some((f) => f.check === "viewer.connection_role")).toBe(true);
      expect(wrongViewer.findings.some((f) => f.check === "viewer.live_deny")).toBe(true);

      // 3. Detects RLS drift on version_dependency_refs and throws ExequaturAuditError
      const refsTable = `${pgDialect.escapeName(schema.config.publicationSchema)}.version_dependency_refs`;
      await migratorSql.unsafe(`ALTER TABLE ${refsTable} ENABLE ROW LEVEL SECURITY`);
      try {
        let caught: unknown;
        try {
          await assertSecurityBoundary({
            adminDb,
            viewerDb,
            config: schema.config,
          });
        } catch (err) {
          caught = err;
        }
        expect(caught).toBeInstanceOf(ExequaturAuditError);
        const auditErr = caught as ExequaturAuditError;
        expect(auditErr.findings.some((f) => f.check === "rls.posture")).toBe(true);
        expect(auditErr.findings.some((f) => f.check === "viewer.live_rpc")).toBe(true);
      } finally {
        await migratorSql.unsafe(`ALTER TABLE ${refsTable} DISABLE ROW LEVEL SECURITY`);
      }

      // 4. Detects accidental table grant drift to viewerRole
      const versionsTable = `${pgDialect.escapeName(schema.config.publicationSchema)}.resource_versions`;
      await migratorSql.unsafe(
        `GRANT SELECT ON ${versionsTable} TO ${pgDialect.escapeName(schema.config.viewerRole)}`,
      );
      try {
        const grantDrift = await auditSecurityBoundary({
          adminDb,
          viewerDb,
          config: schema.config,
        });
        expect(grantDrift.ok).toBe(false);
        expect(grantDrift.findings.some((f) => f.check === "viewer.table_privs")).toBe(true);
        expect(grantDrift.findings.some((f) => f.check === "viewer.live_deny")).toBe(true);
      } finally {
        await migratorSql.unsafe(
          `REVOKE SELECT ON ${versionsTable} FROM ${pgDialect.escapeName(schema.config.viewerRole)}`,
        );
      }

      // 5. Restored baseline passes again
      await assertSecurityBoundary({
        adminDb,
        viewerDb,
        config: schema.config,
        migratorRole: "exequatur_migrator",
      });
    } finally {
      await Promise.all([migratorSql.end({ timeout: 5 }), viewerSql.end({ timeout: 5 })]);
    }
  });
});
