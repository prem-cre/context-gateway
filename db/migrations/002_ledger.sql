-- Access ledger: one row per request, hash-chained per tenant, append-only for the app role.

CREATE TABLE core.ledger (
  id        uuid PRIMARY KEY DEFAULT uuidv7(),
  tenant_id uuid NOT NULL,
  seq       bigint NOT NULL,
  at        timestamptz NOT NULL,
  subject   text NOT NULL,                 -- whose data is being read
  actor     text NOT NULL,                 -- the agent acting for them
  purpose   text NOT NULL,
  operation text NOT NULL,
  target    uuid,                          -- identity asked about, if it parsed
  outcome   text NOT NULL CHECK (outcome IN ('allowed', 'denied', 'error')),
  reason    text,                          -- true internal reason; never sent to the caller
  domain    text NOT NULL DEFAULT 'default',
  cluster   text NOT NULL DEFAULT 'default',
  prev_hash text NOT NULL,
  hash      text NOT NULL,
  UNIQUE (tenant_id, seq)
);

ALTER TABLE core.ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE core.ledger FORCE ROW LEVEL SECURITY;
CREATE POLICY ledger_read   ON core.ledger FOR SELECT
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
CREATE POLICY ledger_insert ON core.ledger FOR INSERT
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
-- No UPDATE or DELETE grant: the app role cannot rewrite history.
GRANT SELECT, INSERT ON core.ledger TO gateway_app;

CREATE FUNCTION core.ledger_row_hash(
  prev text, t uuid, s bigint, a timestamptz, subj text, act text, pur text,
  op text, tgt uuid, outc text, rsn text, dom text, clu text
) RETURNS text LANGUAGE sql STABLE AS $$
  SELECT encode(sha256(convert_to(concat_ws(chr(31), prev, t, s,
    to_char(a AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US'),
    subj, act, pur, op, coalesce(tgt::text, ''), outc, coalesce(rsn, ''), dom, clu), 'UTF8')), 'hex')
$$;

-- Appends under an advisory lock so concurrent requests cannot fork the chain.
-- SECURITY INVOKER: RLS applies, so it can only ever write to the current tenant's chain.
CREATE FUNCTION core.ledger_append(
  p_subject text, p_actor text, p_purpose text, p_operation text, p_target uuid,
  p_outcome text, p_reason text, p_domain text, p_cluster text
) RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE
  t uuid := nullif(current_setting('app.tenant_id', true), '')::uuid;
  prev text; s bigint; a timestamptz := clock_timestamp(); h text;
BEGIN
  IF t IS NULL THEN RAISE EXCEPTION 'ledger_append: no tenant set'; END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended(t::text, 0));
  SELECT l.seq, l.hash INTO s, prev FROM core.ledger l WHERE l.tenant_id = t ORDER BY l.seq DESC LIMIT 1;
  s := coalesce(s, 0) + 1;
  prev := coalesce(prev, repeat('0', 64));
  h := core.ledger_row_hash(prev, t, s, a, p_subject, p_actor, p_purpose, p_operation,
                            p_target, p_outcome, p_reason, p_domain, p_cluster);
  INSERT INTO core.ledger (tenant_id, seq, at, subject, actor, purpose, operation, target,
                           outcome, reason, domain, cluster, prev_hash, hash)
  VALUES (t, s, a, p_subject, p_actor, p_purpose, p_operation, p_target,
          p_outcome, p_reason, p_domain, p_cluster, prev, h);
  RETURN s;
END $$;

-- Returns the first sequence number that does not verify, or NULL if the chain is intact.
CREATE FUNCTION core.ledger_verify() RETURNS bigint LANGUAGE plpgsql AS $$
DECLARE r record; prev text := repeat('0', 64); want bigint := 1;
BEGIN
  FOR r IN SELECT * FROM core.ledger
           WHERE tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid ORDER BY seq LOOP
    IF r.seq <> want OR r.prev_hash <> prev OR r.hash <> core.ledger_row_hash(
         prev, r.tenant_id, r.seq, r.at, r.subject, r.actor, r.purpose, r.operation,
         r.target, r.outcome, r.reason, r.domain, r.cluster) THEN
      RETURN r.seq;
    END IF;
    prev := r.hash; want := want + 1;
  END LOOP;
  RETURN NULL;
END $$;
