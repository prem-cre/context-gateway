# For coding agents

Context Gateway serves permission-checked company context to AI agents. One organisation is one YAML pack. Start with `docs/architecture.md` (code map at the end) and `docs/packs.md`.

- Test: `docker compose up -d --wait`, `npm run typecheck`, `npm test`. One file: `node --import tsx --test test/pack.test.ts`. Tests share one database, so do not run files in parallel against it.
- `src/` must not name any business type. Tests use the small ontology in `test/work-ontology.ts`.
- Every read goes through `Gateway.request` in `src/gateway.ts`: organisation, permission, operation, ledger, in that order. Do not add a path around it.
- Access defaults to closed. A failing source means "unavailable", never partial data.
- To plug in an organisation, run `cgw init` and edit the pack. Do not certify types or widen access without a person deciding it.
