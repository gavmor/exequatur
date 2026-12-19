import { sql } from "drizzle-orm";
import { PgDialect, type PgDatabase } from "drizzle-orm/pg-core";
import { PostgresError } from "pg-error-enum";
import { z } from "zod";

import type { ExequaturSchemaConfig } from "../schema/index.js";

const pgDialect = new PgDialect();

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type PgExecutor = Pick<PgDatabase<any, any, any>, "execute">;

export interface SecurityBoundaryAuditOptions {
  /** Privileged or migrator Drizzle connection for catalog inspection. */
  adminDb: PgExecutor;
  /** Optional dedicated `public_viewer` connection for live TCP/privilege probing. */
  viewerDb?: PgExecutor;
  /** Schema & role names (pass `schema.config` directly or override defaults). */
  config?: ExequaturSchemaConfig;
  /** Optional migration role to verify no lingering `SET`/`INHERIT` on `definerRole`. */
  migratorRole?: string;
}

export interface AuditFinding {
  check: string;
  message: string;
}

export class ExequaturAuditError extends Error {
  readonly findings: readonly AuditFinding[];

  constructor(findings: AuditFinding[]) {
    super(
      `Exequatur security boundary audit failed (${findings.length} finding${findings.length === 1 ? "" : "s"}):\n` +
        findings.map((f) => `  - [${f.check}] ${f.message}`).join("\n"),
    );
    this.name = "ExequaturAuditError";
    this.findings = findings;
  }
}

const PgErrorCodeSchema = z.union([
  z.object({ code: z.string() }).transform((e) => e.code),
  z.object({ cause: z.object({ code: z.string() }) }).transform((e) => e.cause.code),
]);

function extractRows<T>(raw: unknown, rowSchema: z.ZodType<T>): T[] {
  const list = Array.isArray(raw)
    ? raw
    : raw && typeof raw === "object" && "rows" in raw && Array.isArray(raw.rows)
      ? raw.rows
      : [];
  return z.array(rowSchema).parse(list);
}

const RoleRowSchema = z.object({
  rolname: z.string(),
  rolsuper: z.boolean(),
  rolcreatedb: z.boolean(),
  rolcreaterole: z.boolean(),
  rolbypassrls: z.boolean(),
  rolinherit: z.boolean(),
  rolcanlogin: z.boolean(),
});

const FunctionMetaRowSchema = z.object({
  owner: z.string(),
  is_definer: z.boolean(),
  volatility: z.string(),
  config: z.array(z.string()).nullable(),
  public_exec: z.boolean(),
  viewer_exec: z.boolean(),
  definer_schema_create: z.boolean(),
  definer_reads_payload: z.boolean(),
  definer_reads_projection: z.boolean(),
  definer_reads_ref_ver: z.boolean(),
  definer_reads_ref_dep: z.boolean(),
});

const ConstraintRowSchema = z.object({
  conname: z.string(),
  condeferrable: z.boolean(),
  condeferred: z.boolean(),
});

const RlsRowSchema = z.object({
  relname: z.string(),
  relrowsecurity: z.boolean(),
});

const MembershipRowSchema = z.object({
  role_name: z.string(),
  inherit_option: z.boolean(),
  set_option: z.boolean(),
});

/**
 * 100% read-only audit of the PostgreSQL security boundary (`roles`, grants,
 * `SECURITY DEFINER` function attributes, RLS posture, composite FKs, and an
 * optional live `viewerDb` probe). Safe to run in CI migration tests and
 * against live staging databases.
 */
export async function auditSecurityBoundary(
  opts: SecurityBoundaryAuditOptions,
): Promise<{ ok: boolean; findings: AuditFinding[] }> {
  const ent = opts.config?.entitlementSchema ?? "entitlement";
  const pub = opts.config?.publicationSchema ?? "publication";
  const definerRole = opts.config?.definerRole ?? "public_read_definer";
  const viewerRole = opts.config?.viewerRole ?? "public_viewer";

  const entIdent = pgDialect.escapeName(ent);
  const pubIdent = pgDialect.escapeName(pub);
  const fnSignature = `${pubIdent}.get_public_projection(text)`;
  const findings: AuditFinding[] = [];

  const fail = (check: string, message: string) => {
    findings.push({ check, message });
  };

  // 1. Role flags (viewer & definer)
  const roles = extractRows(
    await opts.adminDb.execute(sql`
      SELECT rolname, rolsuper, rolcreatedb, rolcreaterole, rolbypassrls, rolinherit, rolcanlogin
      FROM pg_roles
      WHERE rolname IN (${viewerRole}, ${definerRole})
    `),
    RoleRowSchema,
  );

  const viewer = roles.find((r) => r.rolname === viewerRole);
  if (!viewer) {
    fail("roles.viewer", `Role "${viewerRole}" does not exist`);
  } else if (
    viewer.rolsuper ||
    viewer.rolcreatedb ||
    viewer.rolcreaterole ||
    viewer.rolbypassrls ||
    viewer.rolinherit ||
    !viewer.rolcanlogin
  ) {
    fail("roles.viewer", `Unexpected role flags on "${viewerRole}": ${JSON.stringify(viewer)}`);
  }

  const definer = roles.find((r) => r.rolname === definerRole);
  if (!definer) {
    fail("roles.definer", `Role "${definerRole}" does not exist`);
  } else if (
    definer.rolsuper ||
    definer.rolcreatedb ||
    definer.rolcreaterole ||
    definer.rolbypassrls ||
    definer.rolinherit ||
    definer.rolcanlogin
  ) {
    fail("roles.definer", `Unexpected role flags on "${definerRole}": ${JSON.stringify(definer)}`);
  }

  // 2. Role memberships (viewer must have none; migrator must not keep SET/INHERIT on definer)
  const viewerMemberships = extractRows(
    await opts.adminDb.execute(sql`
      SELECT r.rolname AS role_name, m.inherit_option, m.set_option
      FROM pg_auth_members m
      JOIN pg_roles r ON r.oid = m.roleid
      JOIN pg_roles u ON u.oid = m.member
      WHERE u.rolname = ${viewerRole}
    `),
    MembershipRowSchema,
  );
  if (viewerMemberships.length > 0) {
    fail(
      "roles.viewer_memberships",
      `"${viewerRole}" belongs to parent roles: ${viewerMemberships.map((m) => m.role_name).join(", ")}`,
    );
  }

  if (opts.migratorRole) {
    const lingering = extractRows(
      await opts.adminDb.execute(sql`
        SELECT r.rolname AS role_name, m.inherit_option, m.set_option
        FROM pg_auth_members m
        JOIN pg_roles r ON r.oid = m.roleid
        JOIN pg_roles u ON u.oid = m.member
        WHERE r.rolname = ${definerRole}
          AND u.rolname = ${opts.migratorRole}
          AND (m.inherit_option OR m.set_option)
      `),
      MembershipRowSchema,
    );
    if (lingering.length > 0) {
      fail(
        "roles.migrator_cleanup",
        `Migrator "${opts.migratorRole}" still retains SET or INHERIT on "${definerRole}"`,
      );
    }
  }

  // 3. SECURITY DEFINER function metadata, config, and definer column privileges
  const [fn] = extractRows(
    await opts.adminDb.execute(sql`
      SELECT
        pg_get_userbyid(p.proowner) AS owner,
        p.prosecdef AS is_definer,
        p.provolatile::text AS volatility,
        p.proconfig AS config,
        has_function_privilege('public', ${fnSignature}, 'EXECUTE') AS public_exec,
        has_function_privilege(${viewerRole}, ${fnSignature}, 'EXECUTE') AS viewer_exec,
        has_schema_privilege(${definerRole}, ${pub}, 'CREATE') AS definer_schema_create,
        has_column_privilege(${definerRole}, ${`${pubIdent}.resource_versions`}, 'payload', 'SELECT')
          AS definer_reads_payload,
        has_column_privilege(${definerRole}, ${`${pubIdent}.resource_versions`}, 'public_projection', 'SELECT')
          AS definer_reads_projection,
        has_column_privilege(${definerRole}, ${`${pubIdent}.version_dependency_refs`}, 'version_id', 'SELECT')
          AS definer_reads_ref_ver,
        has_column_privilege(${definerRole}, ${`${pubIdent}.version_dependency_refs`}, 'dependency_version_id', 'SELECT')
          AS definer_reads_ref_dep
      FROM pg_proc p
      JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = ${pub}
        AND p.proname = 'get_public_projection'
    `),
    FunctionMetaRowSchema,
  );

  if (!fn) {
    fail("function.exists", `${fnSignature} not found`);
  } else {
    if (fn.owner !== definerRole) {
      fail("function.owner", `Expected owner "${definerRole}", got "${fn.owner}"`);
    }
    if (!fn.is_definer) {
      fail("function.security_definer", `${fnSignature} is not SECURITY DEFINER`);
    }
    if (fn.volatility !== "s") {
      fail("function.volatility", `Expected STABLE ('s'), got '${fn.volatility}'`);
    }
    const hasEmptySearchPath =
      fn.config?.some((c) => c === 'search_path=""' || c === "search_path=") ?? false;
    if (!hasEmptySearchPath) {
      fail("function.search_path", `${fnSignature} does not pin empty search_path`);
    }
    if (!fn.config?.includes("row_security=off")) {
      fail("function.row_security", `${fnSignature} does not set row_security = off`);
    }
    if (fn.public_exec) {
      fail("function.public_exec", `PUBLIC holds EXECUTE on ${fnSignature}`);
    }
    if (!fn.viewer_exec) {
      fail("function.viewer_exec", `"${viewerRole}" lacks EXECUTE on ${fnSignature}`);
    }
    if (fn.definer_schema_create) {
      fail("definer.schema_create", `"${definerRole}" still holds CREATE on schema "${pub}"`);
    }
    if (fn.definer_reads_payload) {
      fail("definer.payload_isolation", `"${definerRole}" has SELECT on resource_versions.payload`);
    }
    if (!fn.definer_reads_projection) {
      fail(
        "definer.projection_grant",
        `"${definerRole}" lacks SELECT on resource_versions.public_projection`,
      );
    }
    if (!fn.definer_reads_ref_ver || !fn.definer_reads_ref_dep) {
      fail("definer.ref_grants", `"${definerRole}" lacks SELECT on version_dependency_refs`);
    }
  }

  // 4. Zero table privileges for viewerRole
  const protectedTables = [
    `${pubIdent}.resources`,
    `${pubIdent}.resource_versions`,
    `${pubIdent}.version_dependency_refs`,
    `${pubIdent}.public_links`,
    `${pubIdent}.publications`,
    `${entIdent}.dependency_versions`,
  ];

  for (const table of protectedTables) {
    const [priv] = extractRows(
      await opts.adminDb.execute(sql`
        SELECT has_table_privilege(${viewerRole}, ${table}, 'SELECT, INSERT, UPDATE, DELETE') AS granted
      `),
      z.object({ granted: z.boolean() }),
    );
    if (priv?.granted) {
      fail("viewer.table_privs", `"${viewerRole}" has direct table privileges on ${table}`);
    }
  }

  // 5. RLS must be disabled on entitlement/ref tables (compatible with SET row_security = off)
  const rlsRows = extractRows(
    await opts.adminDb.execute(sql`
      SELECT c.relname, c.relrowsecurity
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE (n.nspname = ${pub} AND c.relname = 'version_dependency_refs')
         OR (n.nspname = ${ent} AND c.relname = 'dependency_versions')
    `),
    RlsRowSchema,
  );
  if (rlsRows.length < 2) {
    fail(
      "rls.posture",
      `Expected both version_dependency_refs and dependency_versions tables, found ${rlsRows.length}`,
    );
  }
  for (const row of rlsRows) {
    if (row.relrowsecurity) {
      fail(
        "rls.posture",
        `RLS is enabled on "${row.relname}" (breaks NOBYPASSRLS + row_security=off)`,
      );
    }
  }

  // 6. Composite FK posture (deferred cycle-breaker + two immediate publication FKs)
  const constraints = extractRows(
    await opts.adminDb.execute(sql`
      SELECT c.conname, c.condeferrable, c.condeferred
      FROM pg_constraint c
      JOIN pg_namespace n ON n.oid = c.connamespace
      WHERE n.nspname = ${pub}
        AND c.contype = 'f'
        AND c.conname IN (
          'public_links_current_pub_fk',
          'publications_link_resource_fk',
          'publications_version_resource_fk'
        )
    `),
    ConstraintRowSchema,
  );

  const byName = new Map(constraints.map((c) => [c.conname, c]));
  const deferredFk = byName.get("public_links_current_pub_fk");
  if (!deferredFk) {
    fail("fk.deferred_current_pub", "Missing public_links_current_pub_fk");
  } else if (!deferredFk.condeferrable || !deferredFk.condeferred) {
    fail(
      "fk.deferred_current_pub",
      "public_links_current_pub_fk is not DEFERRABLE INITIALLY DEFERRED",
    );
  }
  for (const name of ["publications_link_resource_fk", "publications_version_resource_fk"]) {
    if (!byName.has(name)) {
      fail("fk.composite", `Missing composite FK "${name}"`);
    }
  }

  // 7. Optional live viewer connection probe (safe & read-only)
  if (opts.viewerDb) {
    const [who] = extractRows(
      await opts.viewerDb.execute(sql`SELECT current_user::text AS current_user`),
      z.object({ current_user: z.string() }),
    );
    if (who?.current_user !== viewerRole) {
      fail(
        "viewer.connection_role",
        `viewerDb connected as "${who?.current_user}", expected "${viewerRole}"`,
      );
    }

    for (const table of protectedTables) {
      let code: string | undefined;
      try {
        await opts.viewerDb.execute(sql.raw(`SELECT 1 FROM ${table} LIMIT 1`));
      } catch (err) {
        const parsed = PgErrorCodeSchema.safeParse(err);
        code = parsed.success ? parsed.data : undefined;
      }
      if (code !== PostgresError.INSUFFICIENT_PRIVILEGE) {
        fail(
          "viewer.live_deny",
          `Bare SELECT on ${table} returned ${code ?? "success"} instead of 42501`,
        );
      }
    }

    // Smoke-check RPC execution with a synthetic hash (must succeed with 0 rows)
    try {
      await opts.viewerDb.execute(
        sql`SELECT public_projection FROM ${sql.identifier(pub)}.get_public_projection(${"0".repeat(64)})`,
      );
    } catch (err) {
      fail("viewer.live_rpc", `get_public_projection probe failed: ${String(err)}`);
    }
  }

  return { ok: findings.length === 0, findings };
}

/**
 * Runs `auditSecurityBoundary` and throws `ExequaturAuditError` with all
 * findings if any security boundary invariant has drifted.
 */
export async function assertSecurityBoundary(opts: SecurityBoundaryAuditOptions): Promise<void> {
  const { ok, findings } = await auditSecurityBoundary(opts);
  if (!ok) {
    throw new ExequaturAuditError(findings);
  }
}
