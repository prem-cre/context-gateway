-- Large-organisation shape, part 1: domains, clusters and cluster summaries.
-- A cluster is a group of closely related records inside one domain (a plant, a region, a key account).
-- It is formed from the business's own structure first; an algorithm only fills the gaps.

-- One place to give a table the tenant policy. Every tenant-scoped table (and every partition of one) uses it.
CREATE FUNCTION core.apply_tenant_rls(t regclass) RETURNS void LANGUAGE plpgsql AS $$
BEGIN
  EXECUTE format('ALTER TABLE %s ENABLE ROW LEVEL SECURITY', t);
  EXECUTE format('ALTER TABLE %s FORCE ROW LEVEL SECURITY', t);
  EXECUTE format($p$CREATE POLICY tenant_isolation ON %s
    USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
    WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)$p$, t);
END $$;

CREATE TABLE core.domain (
  tenant_id  uuid NOT NULL,
  key        text NOT NULL,
  name       text NOT NULL,
  owner      text,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key)
);

CREATE TABLE core.cluster (
  tenant_id  uuid NOT NULL,
  domain     text NOT NULL,
  key        text NOT NULL,
  name       text NOT NULL,
  kind       text NOT NULL DEFAULT 'business' CHECK (kind IN ('business', 'algorithm')),
  criteria   jsonb NOT NULL DEFAULT '{}'::jsonb,   -- how it was formed, e.g. {"plant":"Porto"}
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, domain, key),
  FOREIGN KEY (tenant_id, domain) REFERENCES core.domain (tenant_id, key) ON DELETE CASCADE
);

-- A summary is written from what is in the cluster and refreshed when that changes (members_hash).
-- Versions are appended, never edited. Summaries are built from metadata (types, counts), never from
-- property values, so a summary can be shown to anyone in the tenant.
CREATE TABLE core.cluster_summary (
  tenant_id       uuid NOT NULL,
  domain          text NOT NULL,
  cluster         text NOT NULL,
  version         int  NOT NULL,
  summary         text NOT NULL,
  members_hash    text NOT NULL,
  embedding       vector,            -- unconstrained on purpose: a few hundred rows, scanned, not indexed
  embedding_model text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, domain, cluster, version),
  FOREIGN KEY (tenant_id, domain, cluster) REFERENCES core.cluster (tenant_id, domain, key) ON DELETE CASCADE
);

SELECT core.apply_tenant_rls('core.domain');
SELECT core.apply_tenant_rls('core.cluster');
SELECT core.apply_tenant_rls('core.cluster_summary');
GRANT SELECT, INSERT ON core.domain, core.cluster, core.cluster_summary TO gateway_app;

-- A cheap fingerprint of what is in a cluster, to tell when its summary is stale.
CREATE FUNCTION core.cluster_fingerprint(p_domain text, p_cluster text) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT (SELECT count(*) || ':' || coalesce(sum(hashtextextended(type || '|' || source_id, 0)::numeric), 0)
            FROM core.identity WHERE domain = p_domain AND cluster = p_cluster)
      || '/' || (SELECT count(*) FROM core.link WHERE domain = p_domain AND cluster = p_cluster)
$$;
