-- Foundation: extensions, the app role, and one tenant-scoped table with forced RLS.
-- Rule from the design: every table carries tenant_id, domain and cluster from day one.

CREATE EXTENSION IF NOT EXISTS vector;
CREATE EXTENSION IF NOT EXISTS pg_trgm;

-- The gateway connects as this role. It is NOT a superuser and owns nothing,
-- so row-level security always applies to it.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gateway_app') THEN
    CREATE ROLE gateway_app LOGIN PASSWORD 'app_dev_pw' NOSUPERUSER NOBYPASSRLS;
  END IF;
END $$;

CREATE SCHEMA IF NOT EXISTS core;
GRANT USAGE ON SCHEMA core TO gateway_app;

-- Identities: which records exist and their type. Properties are never stored here
-- (properties are read live from the owning module).
CREATE TABLE core.identity (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),          -- native in PostgreSQL 18
  tenant_id  uuid NOT NULL,
  type       text NOT NULL,                              -- e.g. work.project
  domain     text NOT NULL DEFAULT 'default',
  cluster    text NOT NULL DEFAULT 'default',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX identity_tenant_idx ON core.identity (tenant_id, type);

ALTER TABLE core.identity ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.identity FORCE ROW LEVEL SECURITY;      -- applies to the table owner too

-- Fails closed: with no tenant set, current_setting(..., true) is NULL and nothing matches.
CREATE POLICY tenant_isolation ON core.identity
  USING      (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);

GRANT SELECT, INSERT, UPDATE, DELETE ON core.identity TO gateway_app;
