# Connectors

A connector teaches the gateway to read one kind of system. Walks, permissions, the ledger, context packages and MCP then work with it unchanged.

Export a factory from a file and name the file in the pack:

```yaml
sources:
  contracts: { kind: module, module: contracts-connector.ts }
types:
  contract: { source: contracts, access: connector, ... }
```

The complete example is [contracts-connector.ts](../examples/support-desk/contracts-connector.ts). It reads a JSON file and links its records to customers in Postgres.

## The contract

Defined in [types.ts](../src/connectors/types.ts).

| Method | Needed | Used by | Returns |
|---|---|---|---|
| `entities(type, after, limit)` | yes | sync | Ids of all records, in pages ordered by id |
| `links(link, after, limit)` | yes | sync | Pairs of ids, in pages ordered by (from, to) |
| `read(ctx, ref)` | yes | every question | Live properties, `forbidden` or `not_found` |
| `close()` | yes | shutdown | |
| `readMany(ctx, refs, opts)` | advised | walks | The same in one round trip. Without it, one `read` per record |
| `search(ctx, query)` | advised | find by name | Ids this person may open |
| `query(ctx, query)` | optional | lists, counts | Filter, count and group where the data is. Without it the gateway reads up to 1,000 records and does it itself |
| `metric(ctx, id, recordId)` | optional | `get_metric` | One number |
| `documents(name)` | optional | sync | Text for the knowledge tree |
| `asIndexer()` | optional | meaning index | The same connector without access rules; never used to answer a person |
| `introspect()` | optional | `cgw init` | A catalog to draft a pack from |

## Two rules

1. **Never write to the source.**
2. **Decide access for `ctx.subject`.** A record this person may not open is `forbidden`, never data. Throw when the source cannot answer: the gateway then says "unavailable" and returns nothing.

Dates must be `YYYY-MM-DD` and timestamps ISO 8601 in UTC, so that filters compare correctly.

A module connector is code that runs inside the gateway. Install only ones you trust.
