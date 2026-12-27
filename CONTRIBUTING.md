# Contributing

```sh
npm install
docker compose up -d --wait
npm run typecheck
npm test
```

The tests clear the gateway database they run against and recreate the `example_*` databases. Point `OWNER_DATABASE_URL` and `APP_DATABASE_URL` elsewhere if yours holds anything you need.

- **No business words in `src/`.** If a feature needs to know what a ticket is, it belongs in a pack.
- A new connector comes with a test that a person without rights gets nothing.
- A new table needs `core.apply_tenant_rls`; the probes fail without it.
- A fixed bug comes with the test that would have caught it.
- Use invented data in tests and examples, never a real organisation's.
