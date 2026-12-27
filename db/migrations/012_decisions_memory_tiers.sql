-- Decision layer and memory tiers.

-- What was decided for each run: route, model tier and model, tools offered, budget, calls the guard blocked, advice
-- followed. Kept with the run's trace, so graded runs train the decision model. Written once, with the run.
ALTER TABLE cg.agent_run ADD COLUMN decisions jsonb NOT NULL DEFAULT '{}'::jsonb;

-- Important memories never fade (a person pinned them); they still go stale, are superseded and are erased.
ALTER TABLE mem.record ADD COLUMN pinned boolean NOT NULL DEFAULT false;
-- A person's preference for one agent only (the finance agent shows crores, the site agent short sentences).
-- NULL: every agent.
ALTER TABLE mem.record ADD COLUMN agent text;
CREATE INDEX memory_profile_idx ON mem.record (tenant_id, scope_kind, scope_id, agent) WHERE status = 'active';
