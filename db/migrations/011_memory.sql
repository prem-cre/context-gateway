-- Memory, part 2: what the learner and recall need.
-- Memory keeps lessons for agents (procedure, pitfall, tool_card, discovery) and, per person, how they want answers
-- (preference) and what their words mean (vocabulary). It never keeps business state (read live from the module),
-- events (context graph) or answers (cache). Nothing here runs an engine: these are tables, indexes and two
-- owner-side erasure functions.

-- Early versions saved every answer as a 'discovery'. That is a cache of answers, not memory: archive those rows.
UPDATE mem.record SET status = 'archived' WHERE kind = 'discovery' AND evidence->0 ? 'answer';

-- 'fact' invited business facts. The only facts memory keeps are words and what they mean.
-- (Drop the old check first: it does not allow 'vocabulary'.)
ALTER TABLE mem.record DROP CONSTRAINT record_kind_check;
UPDATE mem.record SET kind = 'vocabulary' WHERE kind = 'fact';
ALTER TABLE mem.record ADD CONSTRAINT record_kind_check
  CHECK (kind IN ('procedure', 'pitfall', 'tool_card', 'discovery', 'preference', 'vocabulary'));

ALTER TABLE mem.record
  ADD COLUMN superseded_by   uuid REFERENCES mem.record (id) ON DELETE SET NULL,  -- the lesson that replaced this one
  ADD COLUMN content_hash    text,                     -- exact duplicates: kind, scope and the normalised statement
  ADD COLUMN support         int  NOT NULL DEFAULT 1,  -- how many runs or statements back it
  ADD COLUMN embedding       vector(1024),             -- same width as core.record_vector; the model is recorded
  ADD COLUMN embedding_model text,
  ADD COLUMN citations       jsonb NOT NULL DEFAULT '{}'::jsonb,  -- tools, links, record types, ontology version: re-checked before use
  ADD COLUMN cue             jsonb NOT NULL DEFAULT '{}'::jsonb,  -- when it applies: question intents and target; vocabulary: term and meaning
  ADD COLUMN source          text NOT NULL DEFAULT 'run' CHECK (source IN ('statement', 'run', 'person', 'import')),
  ADD COLUMN extractor       text,                     -- which extractor or learner wrote it
  ADD COLUMN prompt_hash     text,                     -- the extraction prompt it was written with, if a model was used
  ADD COLUMN last_used_at    timestamptz,
  ADD COLUMN use_count       int  NOT NULL DEFAULT 0,
  ADD COLUMN tsv tsvector GENERATED ALWAYS AS (to_tsvector('english',
    statement || ' ' || coalesce(applies_when, '') || ' ' || coalesce(cause, '') || ' ' || coalesce(fix, ''))) STORED;

CREATE UNIQUE INDEX memory_content_idx ON mem.record (tenant_id, content_hash)
  WHERE content_hash IS NOT NULL AND status NOT IN ('archived', 'superseded');
CREATE INDEX memory_live_idx ON mem.record (tenant_id, status, kind);
CREATE INDEX memory_tsv_idx ON mem.record USING gin (tsv);
CREATE INDEX memory_vec_idx ON mem.record USING hnsw (embedding vector_cosine_ops);
CREATE INDEX memory_about_identity_idx ON mem.about (tenant_id, identity_id);

-- Erased once, not learned again from old data: a hash of the record id, the person, or a lesson's content.
CREATE TABLE mem.tombstone (
  tenant_id uuid NOT NULL,
  key_kind  text NOT NULL CHECK (key_kind IN ('record', 'subject', 'content')),
  key_hash  text NOT NULL,
  reason    text,
  erased_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, key_kind, key_hash)
);

-- How far the background learner has read the run traces of each tenant.
CREATE TABLE mem.learner_state (
  tenant_id  uuid PRIMARY KEY,
  watermark  timestamptz NOT NULL DEFAULT '-infinity',
  runs_seen  bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- An agent run is an episode in the context graph (kind 'agent_run', already allowed by migration 006). Its trace is
-- what the learner reads: the question, each tool call (name, arguments, whether it worked, the error, the record ids it
-- returned) and the answer. Tool output text is never stored. History: added to, never edited.
CREATE TABLE cg.agent_run (
  tenant_id   uuid NOT NULL,
  episode_id  uuid PRIMARY KEY,
  subject     text NOT NULL,             -- whose request it was
  actor       text NOT NULL,             -- the agent
  purpose     text,
  question    text NOT NULL,
  answer      text,
  steps       jsonb NOT NULL DEFAULT '[]'::jsonb,
  turns       int,
  tokens      int,
  flags       text[] NOT NULL DEFAULT '{}',   -- e.g. instruction_in_tool_output
  recorded_at timestamptz NOT NULL DEFAULT now(),
  domain      text NOT NULL DEFAULT 'default',
  cluster     text NOT NULL DEFAULT 'default',
  FOREIGN KEY (tenant_id, episode_id) REFERENCES cg.episode (tenant_id, id)
);
CREATE INDEX agent_run_time_idx ON cg.agent_run (tenant_id, recorded_at);
CREATE INDEX agent_run_subject_idx ON cg.agent_run (tenant_id, subject);

-- A grade comes with the run (an eval checked it against ground truth) or later (a person). Appended, never edited.
CREATE TABLE cg.run_grade (
  id         uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id  uuid NOT NULL,
  episode_id uuid NOT NULL,
  outcome    text NOT NULL CHECK (outcome IN ('correct', 'wrong', 'partial')),
  source     text NOT NULL CHECK (source IN ('eval', 'check', 'person')),
  graded_by  text,
  feedback   text,
  graded_at  timestamptz NOT NULL DEFAULT now(),
  domain     text NOT NULL DEFAULT 'default',
  cluster    text NOT NULL DEFAULT 'default',
  FOREIGN KEY (tenant_id, episode_id) REFERENCES cg.episode (tenant_id, id)
);
CREATE INDEX run_grade_episode_idx ON cg.run_grade (tenant_id, episode_id, graded_at DESC);
CREATE INDEX run_grade_time_idx ON cg.run_grade (tenant_id, graded_at);

SELECT core.apply_tenant_rls(t) FROM unnest(ARRAY['mem.tombstone', 'mem.learner_state', 'cg.agent_run', 'cg.run_grade']::regclass[]) AS t;
GRANT SELECT ON mem.tombstone TO gateway_app;                     -- checked before learning; written only by erasure
GRANT SELECT, INSERT, UPDATE ON mem.learner_state TO gateway_app;
GRANT SELECT, INSERT ON cg.agent_run, cg.run_grade TO gateway_app;

-- ---- Erasure: owner-side only, follows lineage, leaves tombstones ----
CREATE FUNCTION mem.key_hash(p_kind text, p_value text) RETURNS text LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(sha256(convert_to(p_kind || ':' || p_value, 'UTF8')), 'hex')
$$;

-- Deletes the given memories and runs (trace, grades, anchors, participants, episode). Called by the erase functions.
CREATE FUNCTION mem.forget(p_tenant uuid, p_memories uuid[], p_runs uuid[]) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  UPDATE mem.record SET superseded_by = NULL WHERE tenant_id = p_tenant AND superseded_by = ANY(p_memories);
  DELETE FROM mem.record WHERE tenant_id = p_tenant AND id = ANY(p_memories);          -- mem.about rows cascade
  DELETE FROM cg.run_grade WHERE tenant_id = p_tenant AND episode_id = ANY(p_runs);
  DELETE FROM cg.agent_run WHERE tenant_id = p_tenant AND episode_id = ANY(p_runs);
  DELETE FROM cg.anchor WHERE tenant_id = p_tenant AND episode_id = ANY(p_runs);
  DELETE FROM cg.participant WHERE tenant_id = p_tenant AND episode_id = ANY(p_runs);
  DELETE FROM cg.episode WHERE tenant_id = p_tenant AND id = ANY(p_runs) AND kind = 'agent_run';
END $$;

-- Erasing a record removes the memories that cite it, the runs that touched it, and the memories learned from those
-- runs. Tombstones: the record (never cited again) and the content of memories made from it (not relearned from old data).
CREATE FUNCTION mem.erase_record(p_tenant uuid, p_identity uuid, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE runs uuid[]; direct uuid[]; mems uuid[];
BEGIN
  PERFORM set_config('app.tenant_id', p_tenant::text, true);   -- RLS still scopes every statement below
  SELECT coalesce(array_agg(DISTINCT a.episode_id), '{}') INTO runs
    FROM cg.anchor a JOIN cg.agent_run r ON r.tenant_id = a.tenant_id AND r.episode_id = a.episode_id
   WHERE a.tenant_id = p_tenant AND a.identity_id = p_identity;
  SELECT coalesce(array_agg(DISTINCT m.memory_id), '{}') INTO direct FROM mem.about m
   WHERE m.tenant_id = p_tenant AND m.identity_id = p_identity;
  SELECT coalesce(array_agg(r.id), '{}') INTO mems FROM mem.record r
   WHERE r.tenant_id = p_tenant AND (r.id = ANY(direct)
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(r.evidence) e WHERE e->>'run' = ANY(runs::text[])));
  INSERT INTO mem.tombstone (tenant_id, key_kind, key_hash, reason)
    SELECT p_tenant, 'record', mem.key_hash('record', p_identity::text), p_reason
    UNION SELECT p_tenant, 'content', r.content_hash, p_reason FROM mem.record r
           WHERE r.id = ANY(direct) AND r.content_hash IS NOT NULL
    ON CONFLICT DO NOTHING;
  PERFORM mem.forget(p_tenant, mems, runs);
  RETURN jsonb_build_object('memories', cardinality(mems), 'runs', cardinality(runs));
END $$;

-- Erasing a person removes their own memories, their runs, and the memories learned from those runs.
CREATE FUNCTION mem.erase_subject(p_tenant uuid, p_subject text, p_reason text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE runs uuid[]; mems uuid[];
BEGIN
  PERFORM set_config('app.tenant_id', p_tenant::text, true);
  SELECT coalesce(array_agg(episode_id), '{}') INTO runs FROM cg.agent_run WHERE tenant_id = p_tenant AND subject = p_subject;
  SELECT coalesce(array_agg(r.id), '{}') INTO mems FROM mem.record r
   WHERE r.tenant_id = p_tenant AND ((r.scope_kind = 'user' AND r.scope_id = p_subject)
      OR EXISTS (SELECT 1 FROM jsonb_array_elements(r.evidence) e WHERE e->>'run' = ANY(runs::text[])));
  INSERT INTO mem.tombstone (tenant_id, key_kind, key_hash, reason)
    SELECT p_tenant, 'subject', mem.key_hash('subject', p_subject), p_reason
    UNION SELECT p_tenant, 'content', r.content_hash, p_reason FROM mem.record r
           WHERE r.id = ANY(mems) AND r.scope_kind = 'user' AND r.content_hash IS NOT NULL
    ON CONFLICT DO NOTHING;
  PERFORM mem.forget(p_tenant, mems, runs);
  RETURN jsonb_build_object('memories', cardinality(mems), 'runs', cardinality(runs));
END $$;

REVOKE ALL ON FUNCTION mem.forget(uuid, uuid[], uuid[]), mem.erase_record(uuid, uuid, text),
  mem.erase_subject(uuid, text, text) FROM PUBLIC;
