-- Large-organisation shape, part 4: memory (what an agent learned) and the cache (never do the same work twice).

CREATE SCHEMA mem;
CREATE SCHEMA cache;
GRANT USAGE ON SCHEMA mem, cache TO gateway_app;

CREATE TABLE mem.record (
  id          uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id   uuid NOT NULL,
  kind        text NOT NULL CHECK (kind IN ('procedure', 'pitfall', 'fact', 'discovery', 'preference', 'tool_card')),
  scope_kind  text NOT NULL CHECK (scope_kind IN ('tenant', 'company', 'team', 'space', 'user', 'agent', 'session')),
  scope_id    text NOT NULL,
  statement   text NOT NULL,
  applies_when text, cause text, fix text,
  evidence    jsonb NOT NULL DEFAULT '[]'::jsonb,
  verified_uses int NOT NULL DEFAULT 0,
  trust_tier  text NOT NULL DEFAULT 'proposed' CHECK (trust_tier IN ('proposed', 'verified', 'reviewed')),
  valid_from  timestamptz NOT NULL DEFAULT now(),
  valid_until timestamptz,
  stale_if    jsonb NOT NULL DEFAULT '{}'::jsonb,
  status      text NOT NULL DEFAULT 'candidate'
              CHECK (status IN ('candidate', 'verified', 'active', 'stale', 'contradicted', 'superseded', 'archived')),
  domain      text NOT NULL DEFAULT 'default',
  cluster     text NOT NULL DEFAULT 'default',
  created_at  timestamptz NOT NULL DEFAULT now(),
  updated_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX memory_scope_idx ON mem.record (tenant_id, scope_kind, scope_id, status);

-- Edges to the records a lesson is about, so it follows the same permissions as the graph.
CREATE TABLE mem.about (
  tenant_id   uuid NOT NULL,
  memory_id   uuid NOT NULL REFERENCES mem.record (id) ON DELETE CASCADE,
  identity_id uuid NOT NULL,                         -- soft reference
  PRIMARY KEY (memory_id, identity_id)
);

-- "Models propose, rules promote": a memory can only ENTER as a candidate, and can only move along legal edges.
-- Which rule promotes it lives in code; the database guarantees nothing skips a step.
CREATE FUNCTION mem.guard_status() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'candidate' THEN RAISE EXCEPTION 'a memory must enter as a candidate'; END IF;
    RETURN NEW;
  END IF;
  IF NEW.status = OLD.status THEN RETURN NEW; END IF;
  IF (OLD.status, NEW.status) NOT IN (
       ('candidate','verified'), ('candidate','archived'), ('verified','active'), ('verified','archived'),
       ('active','stale'), ('active','contradicted'), ('active','superseded'), ('active','archived'),
       ('stale','active'), ('stale','archived'), ('contradicted','archived'), ('superseded','archived')) THEN
    RAISE EXCEPTION 'illegal memory status change % -> %', OLD.status, NEW.status;
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END $$;
CREATE TRIGGER guard_status BEFORE INSERT OR UPDATE ON mem.record FOR EACH ROW EXECUTE FUNCTION mem.guard_status();

-- Cache entries remember exactly what they were built from. Invalidation is by tag; a cluster tag
-- ("cluster:<domain>/<cluster>") means "anything read from that cluster". Payloads live outside this table.
CREATE TABLE cache.entry (
  id                  uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id           uuid NOT NULL,
  layer               text NOT NULL CHECK (layer IN ('C2', 'C3', 'C4', 'C5')),
  key_hash            text NOT NULL,
  scope_hash          text NOT NULL,            -- what the reader may see
  purpose             text,
  snapshot_hash       text,                     -- ontology snapshot
  policy_version      text,
  data_watermark      text,
  tags                text[] NOT NULL DEFAULT '{}',
  freshness_class     text NOT NULL DEFAULT 'daily'
                      CHECK (freshness_class IN ('live', 'operational', 'daily', 'snapshot', 'immutable')),
  soft_expires_at     timestamptz,
  hard_expires_at     timestamptz,
  state               text NOT NULL DEFAULT 'fresh'
                      CHECK (state IN ('building', 'fresh', 'stale', 'revalidating', 'expired', 'invalidated', 'evicted')),
  hits                bigint NOT NULL DEFAULT 0,
  last_validated_at   timestamptz,
  invalidated_at      timestamptz,
  invalidation_reason text,
  payload_ref         text,
  domain              text NOT NULL DEFAULT 'default',
  cluster             text NOT NULL DEFAULT 'default',
  created_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, layer, key_hash, scope_hash)
);
CREATE INDEX cache_entry_tags_idx ON cache.entry USING gin (tags);

CREATE TABLE cache.event (
  id        uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id uuid NOT NULL,
  entry_id  uuid,
  event     text NOT NULL CHECK (event IN ('hit', 'miss', 'write', 'stale_served', 'refresh', 'invalidate', 'evict')),
  reason    text,
  at        timestamptz NOT NULL DEFAULT now()
);

SELECT core.apply_tenant_rls(t) FROM unnest(ARRAY['mem.record','mem.about','cache.entry','cache.event']::regclass[]) AS t;
GRANT SELECT, INSERT, UPDATE ON mem.record TO gateway_app;      -- no DELETE: lessons are archived, not erased
GRANT SELECT, INSERT, DELETE ON mem.about TO gateway_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON cache.entry TO gateway_app;
GRANT SELECT, INSERT ON cache.event TO gateway_app;

