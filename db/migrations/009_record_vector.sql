-- Meaning search over records (tasks, projects, comments, notes, messages, meetings, approvals, activities).
-- Holds only the vector and a hash of the text it was made from: the text itself stays in the owning module and is read
-- live, so this is an index like a search index, not a copy of the record. Rebuilt when the hash changes.
-- 1024 wide like core.passage: a smaller model's vectors are zero-padded (cosine is unchanged); re-embed when the AI
-- Gateway's model is chosen (embedding_model says which model made each row).

CREATE TABLE core.record_vector (
  tenant_id       uuid NOT NULL,
  entity_id       uuid NOT NULL,
  type            text NOT NULL,
  text_hash       text NOT NULL,
  embedding       vector(1024) NOT NULL,
  embedding_model text NOT NULL,
  cluster         text NOT NULL DEFAULT 'default',
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, entity_id)
);
CREATE INDEX record_vector_type_idx ON core.record_vector (tenant_id, type);
CREATE INDEX record_vector_vec_idx ON core.record_vector USING hnsw (embedding vector_cosine_ops);

SELECT core.apply_tenant_rls('core.record_vector');
GRANT SELECT, INSERT, UPDATE, DELETE ON core.record_vector TO gateway_app;
