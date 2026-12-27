# Architecture

## What is stored

| Schema | Holds |
|---|---|
| `core.identity`, `core.link` | One row per record (type and source id) and per link. No properties |
| `core.document`, `core.section`, `core.passage` | The knowledge tree, with word and vector indexes |
| `core.record_vector` | Optional meaning index of records: vectors and a hash of the text, not the text |
| `core.cluster*` | Optional partitions and their summaries |
| `cg.*` | Agent runs and their grades |
| `mem.*` | Memory, with its sources and erasure markers |
| `core.ledger` | One hash-chained row per request |

The text of documents is stored, because it has to be searched. Record properties are not.

## Security model

1. **Token.** The bearer is a signed token naming the organisation, the person and the agent. A bad one is refused before anything is read.
2. **Organisation.** Every table has forced row-level security. The gateway's login cannot bypass it, and `migrate` ends with probes that fail if a table is missing its policy.
3. **Person.** Between each two hops of a walk the source is asked which records this person may open. The rest are dropped, counted, and not walked through.
4. **Answer.** "Does not exist", "belongs to another organisation" and "not yours" look the same to the caller. The ledger keeps the true reason.
5. **Ledger.** The row is written in the same transaction as the read. If it cannot be written, nothing is returned.

Source databases are read in read-only transactions with a time limit. Names in SQL come only from the checked pack; values are always parameters.

## The planner

[context.ts](../src/context.ts) turns a question into gateway operations, without a model:

1. **Names.** Codes such as `T-7` and capitalised phrases are looked up. One that is not found is reported as not found.
2. **Nouns.** Type names and synonyms from the ontology say what is asked for.
3. **Filters.** Known property values, yes/no properties, dates and "overdue" become conditions. One that cannot be applied is reported.
4. **Route.** From a named record: the shortest link path to the type asked for, or a chain to its end. Without one: a list with exact counts. For topics and policies: records and documents by words and by meaning.
5. **Package.** Findings, groups and numbered records, plus `withheld`, `complete` and the plan that produced them.

## The graph

`core.link` is the record. Set `GRAPH_ENGINE=neo4j` or `age` and `sync` also writes ids and links to that engine. It is used only while its version matches Postgres, and any error falls back to Postgres. Permissions are checked by the gateway in every case. For most sizes Postgres alone is enough; `npm run bench` measures it on your machine.

## Search by meaning

Off by default. `EMBEDDINGS=local` runs a small model on your machine (downloaded once). Any other model can be added by implementing `Embedder` in [embed.ts](../src/embed.ts).

## Memory

Memory holds how a person wants answers, what their words mean, and lessons from graded agent runs. It does not hold business facts: those are always read again. Statements that look like instructions hidden in tool output are refused. Erasing a record or a person removes what was learned from them.

An agent runtime reports finished runs with `recordRun`. `npm run memory -- learn` turns them into lessons. The folder [skills/](../skills) holds lessons written by people, loaded with `npm run memory -- skills`.

## Code map

| Path | What |
|---|---|
| `src/pack.ts`, `src/ontology.ts` | The pack format and the ontology made from it |
| `src/draft.ts`, `src/connectors/` | Drafting, the connector contract, Postgres |
| `src/runtime.ts` | Sources behind one adapter, sync, document loading |
| `src/gateway.ts`, `src/walk.ts` | Operations, permission checks, walks |
| `src/context.ts`, `src/dates.ts` | The planner |
| `src/documents.ts`, `src/vectors.ts`, `src/embed.ts` | Knowledge tree and meaning search |
| `src/memory/`, `src/decide/` | Memory and the decision layer |
| `src/graph/` | Apache AGE and Neo4j |
| `src/mcp.ts`, `src/server.ts`, `src/cli.ts` | MCP, HTTP and command line |
