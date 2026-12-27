-- Large-organisation shape, part 2: the knowledge tree. Documents -> sections -> passages.
-- Passages are the big table, so they are divided by cluster: a question routed to a few clusters
-- only touches those partitions, and an old cluster can be moved or archived on its own.
-- Embedding size is fixed at 1024 here: CONFIRM against the AI Gateway's embedding model before loading data.

CREATE TABLE core.document (
  id             uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id      uuid NOT NULL,
  source_id      text NOT NULL,                 -- the document system's own id
  title          text NOT NULL,
  summary        text,
  content_hash   text NOT NULL,                 -- unchanged file = nothing to rebuild
  version        int  NOT NULL DEFAULT 1,
  classification text NOT NULL DEFAULT 'internal',
  region         text,
  acl_groups     text[] NOT NULL DEFAULT '{}',  -- snapshot used as an index prefilter; the owning module re-checks on read
  domain         text NOT NULL DEFAULT 'default',
  cluster        text NOT NULL DEFAULT 'default',
  created_at     timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, source_id, version)
);

CREATE TABLE core.section (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id   uuid NOT NULL,
  document_id uuid NOT NULL,
  parent_id   uuid,
  ordinal     int  NOT NULL,
  title       text NOT NULL,
  summary     text,
  page_from   int,
  page_to     int,
  acl_groups  text[] NOT NULL DEFAULT '{}',
  domain      text NOT NULL DEFAULT 'default',
  cluster     text NOT NULL DEFAULT 'default',
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, document_id) REFERENCES core.document (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, parent_id)   REFERENCES core.section (tenant_id, id) ON DELETE CASCADE
);

CREATE TABLE core.passage (
  id              uuid NOT NULL DEFAULT uuidv7(),
  tenant_id       uuid NOT NULL,
  document_id     uuid NOT NULL,
  section_id      uuid,
  ordinal         int  NOT NULL,
  page            int,
  text            text NOT NULL,
  tsv             tsvector GENERATED ALWAYS AS (to_tsvector('simple', text)) STORED,
  embedding       vector(1024),
  embedding_model text,
  acl_groups      text[] NOT NULL DEFAULT '{}',
  domain          text NOT NULL DEFAULT 'default',
  cluster         text NOT NULL DEFAULT 'default',
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (cluster, id),                    -- the partition key has to be in the key
  FOREIGN KEY (tenant_id, document_id) REFERENCES core.document (tenant_id, id) ON DELETE CASCADE,
  FOREIGN KEY (tenant_id, section_id)  REFERENCES core.section (tenant_id, id) ON DELETE CASCADE
) PARTITION BY LIST (cluster);

CREATE TABLE core.passage_default PARTITION OF core.passage DEFAULT;

-- Defined on the parent, so every partition (now and later) gets them.
CREATE INDEX passage_doc_idx  ON core.passage (tenant_id, document_id, ordinal);
CREATE INDEX passage_tsv_idx  ON core.passage USING gin (tsv);
CREATE INDEX passage_trgm_idx ON core.passage USING gin (text gin_trgm_ops);   -- codes, part numbers, names
CREATE INDEX passage_vec_idx  ON core.passage USING hnsw (embedding vector_cosine_ops);

SELECT core.apply_tenant_rls('core.document');
SELECT core.apply_tenant_rls('core.section');
SELECT core.apply_tenant_rls('core.passage');
SELECT core.apply_tenant_rls('core.passage_default');
-- The app role gets rights on the parent only. It has no rights on any partition directly.
GRANT SELECT, INSERT, DELETE ON core.document, core.section, core.passage TO gateway_app;

-- Creates the partition for a cluster. Run it BEFORE loading that cluster's passages
-- (the default partition would otherwise already hold them). Needs owner rights, hence SECURITY DEFINER.
CREATE FUNCTION core.ensure_cluster_partition(p_cluster text) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, core AS $$
DECLARE part text := 'passage_c_' || substr(md5(p_cluster), 1, 12);
BEGIN
  IF p_cluster = 'default' THEN RETURN 'passage_default'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('core.' || part));
  IF to_regclass('core.' || part) IS NULL THEN
    EXECUTE format('CREATE TABLE core.%I PARTITION OF core.passage FOR VALUES IN (%L)', part, p_cluster);
    PERFORM core.apply_tenant_rls(format('core.%I', part)::regclass);
  END IF;
  RETURN part;
END $$;
REVOKE ALL ON FUNCTION core.ensure_cluster_partition(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION core.ensure_cluster_partition(text) TO gateway_app;
