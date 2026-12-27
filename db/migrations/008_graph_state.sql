-- Which version of a tenant's links the graph projection must match. Bumped inside every sync transaction
-- that changes anything; the projection stores the version it has applied. Different numbers mean the
-- projection may be stale, and the gateway then reads from Postgres instead.
CREATE TABLE core.graph_state (
  tenant_id uuid PRIMARY KEY,
  version   bigint NOT NULL DEFAULT 0,
  updated_at timestamptz NOT NULL DEFAULT now()
);
SELECT core.apply_tenant_rls('core.graph_state');
GRANT SELECT, INSERT, UPDATE ON core.graph_state TO gateway_app;
