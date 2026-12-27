-- Iteration 2: stable identity keys and the link table (the graph of record).

-- An identity is the gateway's handle for one record that lives in a module.
-- source_id is the module's own id for it; the module is asked for properties by that id.
ALTER TABLE core.identity ADD COLUMN source_id text;
UPDATE core.identity SET source_id = id::text WHERE source_id IS NULL;
ALTER TABLE core.identity ALTER COLUMN source_id SET NOT NULL;
ALTER TABLE core.identity ALTER COLUMN source_id SET DEFAULT (uuidv7())::text;
ALTER TABLE core.identity ADD CONSTRAINT identity_source_key UNIQUE (tenant_id, type, source_id);
-- Lets links reference (tenant_id, id), so a link can never join two tenants.
ALTER TABLE core.identity ADD CONSTRAINT identity_tenant_id_key UNIQUE (tenant_id, id);

CREATE TABLE core.link (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid NOT NULL,
  type       text NOT NULL,                       -- forward name from the ontology, e.g. has_project
  from_id    uuid NOT NULL,
  to_id      uuid NOT NULL,
  domain     text NOT NULL DEFAULT 'default',
  cluster    text NOT NULL DEFAULT 'default',
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, from_id) REFERENCES core.identity (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, to_id)   REFERENCES core.identity (tenant_id, id) ON DELETE CASCADE,
  UNIQUE (tenant_id, from_id, type, to_id),       -- also serves walks that follow a link forward
  CHECK (from_id <> to_id)
);
CREATE INDEX link_in_idx ON core.link (tenant_id, to_id, type);   -- walks that follow a link backward

ALTER TABLE core.link ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.link FORCE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON core.link
  USING      (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
-- No UPDATE: a link is added or removed, never edited.
GRANT SELECT, INSERT, DELETE ON core.link TO gateway_app;
