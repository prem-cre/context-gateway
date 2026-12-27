-- Large-organisation shape, part 3: the context graph (what happened). Append-only.
-- Episodes are plain; moments (one per utterance, the biggest table) are divided by month, so old
-- months can be moved to cheaper storage or archived. Weekly roll-ups per cluster serve long-range questions.
-- Identities (people, projects) are referenced by id WITHOUT a foreign key: records come and go in the
-- modules, and history must survive that. The application keeps the references honest.

CREATE SCHEMA cg;
GRANT USAGE ON SCHEMA cg TO gateway_app;

CREATE TABLE cg.episode (
  id               uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id        uuid NOT NULL,
  kind             text NOT NULL CHECK (kind IN ('meeting', 'call', 'thread', 'approval', 'agent_run')),
  occurred_at      timestamptz NOT NULL,           -- when it happened
  occurred_until   timestamptz,
  recorded_at      timestamptz NOT NULL DEFAULT now(),   -- when we learned of it
  channel          text,
  source_artifact  text,                           -- the transcript or document it came from
  visibility       text NOT NULL DEFAULT 'attendees',
  retention_class  text NOT NULL DEFAULT 'standard',
  thread_id        uuid,
  domain           text NOT NULL DEFAULT 'default',
  cluster          text NOT NULL DEFAULT 'default',
  UNIQUE (tenant_id, id)
);
CREATE INDEX episode_cluster_time_idx ON cg.episode (tenant_id, domain, cluster, occurred_at DESC);

CREATE TABLE cg.participant (
  tenant_id  uuid NOT NULL,
  episode_id uuid NOT NULL,
  person_id  uuid NOT NULL,                        -- identity id, soft reference
  role       text,
  PRIMARY KEY (episode_id, person_id),
  FOREIGN KEY (tenant_id, episode_id) REFERENCES cg.episode (tenant_id, id)
);

CREATE TABLE cg.moment (
  id          uuid NOT NULL DEFAULT uuidv7(),
  tenant_id   uuid NOT NULL,
  episode_id  uuid NOT NULL,
  speaker_id  uuid,
  occurred_at timestamptz NOT NULL,
  start_offset int, end_offset int,
  text_ref    text,
  embedding   vector(1024),
  domain      text NOT NULL DEFAULT 'default',
  cluster     text NOT NULL DEFAULT 'default',
  PRIMARY KEY (id, occurred_at),
  FOREIGN KEY (tenant_id, episode_id) REFERENCES cg.episode (tenant_id, id)
) PARTITION BY RANGE (occurred_at);
CREATE TABLE cg.moment_default PARTITION OF cg.moment DEFAULT;
CREATE INDEX moment_episode_idx ON cg.moment (tenant_id, episode_id);
CREATE INDEX moment_vec_idx ON cg.moment USING hnsw (embedding vector_cosine_ops);

-- A reversed decision is a NEW row that supersedes the old one; whether a decision still stands is derived.
CREATE TABLE cg.decision (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id   uuid NOT NULL,
  episode_id  uuid NOT NULL,
  statement   text NOT NULL,
  decided_by  uuid,
  rationale   text,
  evidence    jsonb NOT NULL DEFAULT '[]'::jsonb,  -- transcript spans
  supersedes  uuid,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  domain      text NOT NULL DEFAULT 'default',
  cluster     text NOT NULL DEFAULT 'default',
  FOREIGN KEY (tenant_id, episode_id) REFERENCES cg.episode (tenant_id, id)
);

-- Whether a commitment is done is read live from the task system; the task id is recorded once it exists.
CREATE TABLE cg.commitment (
  id             uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id      uuid NOT NULL,
  episode_id     uuid NOT NULL,
  owner_id       uuid,
  what           text NOT NULL,
  due            date,
  task_source_id text,
  evidence       jsonb NOT NULL DEFAULT '[]'::jsonb,
  recorded_at    timestamptz NOT NULL DEFAULT now(),
  domain         text NOT NULL DEFAULT 'default',
  cluster        text NOT NULL DEFAULT 'default',
  FOREIGN KEY (tenant_id, episode_id) REFERENCES cg.episode (tenant_id, id)
);

CREATE TABLE cg.question (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id   uuid NOT NULL,
  episode_id  uuid NOT NULL,
  raised_by   uuid,
  text        text NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  domain      text NOT NULL DEFAULT 'default',
  cluster     text NOT NULL DEFAULT 'default',
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, episode_id) REFERENCES cg.episode (tenant_id, id)
);
CREATE TABLE cg.question_answer (
  tenant_id   uuid NOT NULL,
  question_id uuid NOT NULL,
  episode_id  uuid NOT NULL,
  recorded_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (question_id, episode_id),
  FOREIGN KEY (tenant_id, question_id) REFERENCES cg.question (tenant_id, id),
  FOREIGN KEY (tenant_id, episode_id)  REFERENCES cg.episode (tenant_id, id)
);

-- Anchoring is what ties an episode to the records it was about.
CREATE TABLE cg.anchor (
  tenant_id   uuid NOT NULL,
  episode_id  uuid NOT NULL,
  identity_id uuid NOT NULL,                       -- soft reference
  role        text,
  PRIMARY KEY (episode_id, identity_id),
  FOREIGN KEY (tenant_id, episode_id) REFERENCES cg.episode (tenant_id, id)
);
CREATE INDEX anchor_identity_idx ON cg.anchor (tenant_id, identity_id);

CREATE TABLE cg.thread (
  id        uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id uuid NOT NULL,
  title     text NOT NULL,
  anchor_id uuid,
  domain    text NOT NULL DEFAULT 'default',
  cluster   text NOT NULL DEFAULT 'default'
);

-- One roll-up per cluster per week: what the long-range questions read instead of every episode.
CREATE TABLE cg.rollup_week (
  tenant_id   uuid NOT NULL,
  domain      text NOT NULL,
  cluster     text NOT NULL,
  week_start  date NOT NULL,
  summary     text NOT NULL,
  counts      jsonb NOT NULL DEFAULT '{}'::jsonb,
  source_hash text NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, domain, cluster, week_start)
);

-- Month partitions for moments.
CREATE FUNCTION cg.ensure_month_partition(p_month date) RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, cg, core AS $$
DECLARE m date := date_trunc('month', p_month)::date; part text := 'moment_' || to_char(m, 'YYYY_MM');
BEGIN
  PERFORM set_config('timezone', 'UTC', true);   -- bounds must not depend on the caller's time zone
  PERFORM pg_advisory_xact_lock(hashtext('cg.' || part));
  IF to_regclass('cg.' || part) IS NULL THEN
    EXECUTE format('CREATE TABLE cg.%I PARTITION OF cg.moment FOR VALUES FROM (%L) TO (%L)',
                   part, m, (m + interval '1 month')::date);
    PERFORM core.apply_tenant_rls(format('cg.%I', part)::regclass);
  END IF;
  RETURN part;
END $$;
REVOKE ALL ON FUNCTION cg.ensure_month_partition(date) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION cg.ensure_month_partition(date) TO gateway_app;

SELECT cg.ensure_month_partition(d::date) FROM generate_series('2025-01-01'::date, '2027-12-01'::date, interval '1 month') d;

SELECT core.apply_tenant_rls(t) FROM unnest(ARRAY[
  'cg.episode','cg.participant','cg.moment','cg.moment_default','cg.decision','cg.commitment',
  'cg.question','cg.question_answer','cg.anchor','cg.thread','cg.rollup_week']::regclass[]) AS t;

-- History is never edited: INSERT and SELECT only. (Roll-ups may be replaced.)
GRANT SELECT, INSERT ON cg.episode, cg.participant, cg.moment, cg.decision, cg.commitment,
  cg.question, cg.question_answer, cg.anchor, cg.thread TO gateway_app;
GRANT SELECT, INSERT, DELETE ON cg.rollup_week TO gateway_app;
