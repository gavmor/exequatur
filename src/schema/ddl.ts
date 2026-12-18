import format from "pg-format";

export interface ResolvedSchemaConfig {
  entitlementSchema: string;
  publicationSchema: string;
  definerRole: string;
  viewerRole: string;
}

/**
 * Emits idempotent SQL for the base schemas, tables, indexes, and immediate FKs
 * matching the Drizzle definitions in `createExequaturSchema()`. Useful for
 * standalone bootstrapping and tests.
 */
export function buildTablesDdl(cfg: ResolvedSchemaConfig): string {
  const ent = format.ident(cfg.entitlementSchema);
  const pub = format.ident(cfg.publicationSchema);

  return `
CREATE SCHEMA IF NOT EXISTS ${ent};
CREATE SCHEMA IF NOT EXISTS ${pub};

CREATE TABLE IF NOT EXISTS ${ent}.dependency_versions (
  id TEXT PRIMARY KEY NOT NULL,
  dependency_id TEXT NOT NULL,
  owner_id TEXT NOT NULL,
  redistribution_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS ${pub}.resources (
  id TEXT PRIMARY KEY NOT NULL,
  owner_id TEXT NOT NULL,
  name TEXT NOT NULL,
  head_version_id TEXT NOT NULL,
  deleted_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS ${pub}.resource_versions (
  id TEXT PRIMARY KEY NOT NULL,
  resource_id TEXT NOT NULL REFERENCES ${pub}.resources(id),
  payload JSONB NOT NULL,
  public_projection JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT resource_versions_id_resource_uq UNIQUE (id, resource_id)
);

CREATE TABLE IF NOT EXISTS ${pub}.version_dependency_refs (
  version_id TEXT NOT NULL REFERENCES ${pub}.resource_versions(id),
  dependency_version_id TEXT NOT NULL REFERENCES ${ent}.dependency_versions(id),
  PRIMARY KEY (version_id, dependency_version_id)
);

CREATE TABLE IF NOT EXISTS ${pub}.public_links (
  id TEXT PRIMARY KEY NOT NULL,
  resource_id TEXT NOT NULL REFERENCES ${pub}.resources(id),
  token_hash TEXT NOT NULL UNIQUE,
  current_publication_id TEXT,
  revoked_at TIMESTAMPTZ,
  CONSTRAINT public_links_id_resource_uq UNIQUE (id, resource_id)
);

CREATE INDEX IF NOT EXISTS public_links_resource_idx
  ON ${pub}.public_links (resource_id);

CREATE TABLE IF NOT EXISTS ${pub}.publications (
  id TEXT PRIMARY KEY NOT NULL,
  link_id TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  version_id TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT publications_link_resource_fk
    FOREIGN KEY (link_id, resource_id)
    REFERENCES ${pub}.public_links (id, resource_id),
  CONSTRAINT publications_version_resource_fk
    FOREIGN KEY (version_id, resource_id)
    REFERENCES ${pub}.resource_versions (id, resource_id),
  CONSTRAINT publications_id_link_resource_uq UNIQUE (id, link_id, resource_id)
);
`.trim();
}

export function buildSecurityDdl(cfg: ResolvedSchemaConfig): string {
  const ent = format.ident(cfg.entitlementSchema);
  const pub = format.ident(cfg.publicationSchema);
  const definer = format.ident(cfg.definerRole);
  const viewer = format.ident(cfg.viewerRole);

  const pubLit = format.literal(cfg.publicationSchema);
  const definerLit = format.literal(cfg.definerRole);
  const viewerLit = format.literal(cfg.viewerRole);

  return `
-- 1. Roles (idempotent, least privilege, no RLS bypass, no inheritance)
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${definerLit}) THEN
    CREATE ROLE ${definer}
      NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;

  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = ${viewerLit}) THEN
    CREATE ROLE ${viewer}
      LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOINHERIT NOBYPASSRLS;
  END IF;
END
$$;

-- 2. Deferred composite FK: current_publication_id must belong to THIS link and THIS resource
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1
    FROM pg_constraint
    WHERE conname = 'public_links_current_pub_fk'
      AND connamespace = (SELECT oid FROM pg_namespace WHERE nspname = ${pubLit})
  ) THEN
    ALTER TABLE ${pub}.public_links
      ADD CONSTRAINT public_links_current_pub_fk
      FOREIGN KEY (current_publication_id, id, resource_id)
      REFERENCES ${pub}.publications (id, link_id, resource_id)
      DEFERRABLE INITIALLY DEFERRED;
  END IF;
END
$$;

-- 3. Capability-bound SECURITY DEFINER function (fail-closed)
CREATE OR REPLACE FUNCTION ${pub}.get_public_projection(p_token_hash TEXT)
RETURNS TABLE (public_projection JSONB)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT rv.public_projection
  FROM ${pub}.public_links AS pl
  JOIN ${pub}.resources AS res
    ON res.id = pl.resource_id
  JOIN ${pub}.publications AS p
    ON p.id = pl.current_publication_id
   AND p.link_id = pl.id
   AND p.resource_id = pl.resource_id
  JOIN ${pub}.resource_versions AS rv
    ON rv.id = p.version_id
   AND rv.resource_id = pl.resource_id
  WHERE pl.token_hash = p_token_hash
    AND pl.revoked_at IS NULL
    AND res.deleted_at IS NULL
    AND NOT EXISTS (
      SELECT 1
      FROM ${pub}.version_dependency_refs AS r
      LEFT JOIN ${ent}.dependency_versions AS dv
        ON dv.id = r.dependency_version_id
      WHERE r.version_id = rv.id
        AND (
          dv.id IS NULL
          OR (dv.owner_id <> res.owner_id AND dv.redistribution_enabled = FALSE)
        )
    )
  LIMIT 1;
$$;

ALTER FUNCTION ${pub}.get_public_projection(TEXT) OWNER TO ${definer};

-- 4. Minimal grants (public_viewer gets zero table grants)
REVOKE ALL ON SCHEMA ${ent}, ${pub} FROM PUBLIC, ${viewer}, ${definer};
REVOKE ALL ON ALL TABLES IN SCHEMA ${ent}, ${pub} FROM PUBLIC, ${viewer}, ${definer};
REVOKE ALL ON FUNCTION ${pub}.get_public_projection(TEXT) FROM PUBLIC, ${viewer}, ${definer};

GRANT USAGE ON SCHEMA ${ent}, ${pub} TO ${definer};
GRANT SELECT (id, owner_id, redistribution_enabled)
  ON ${ent}.dependency_versions TO ${definer};
GRANT SELECT (id, owner_id, deleted_at)
  ON ${pub}.resources TO ${definer};
GRANT SELECT (id, resource_id, public_projection)
  ON ${pub}.resource_versions TO ${definer};
GRANT SELECT (version_id, dependency_version_id)
  ON ${pub}.version_dependency_refs TO ${definer};
GRANT SELECT (id, resource_id, token_hash, current_publication_id, revoked_at)
  ON ${pub}.public_links TO ${definer};
GRANT SELECT (id, link_id, resource_id, version_id)
  ON ${pub}.publications TO ${definer};

GRANT USAGE ON SCHEMA ${pub} TO ${viewer};
GRANT EXECUTE ON FUNCTION ${pub}.get_public_projection(TEXT) TO ${viewer};
`.trim();
}
