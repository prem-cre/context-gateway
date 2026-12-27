<div align="center">

# Context Gateway

**Plug in your databases. Get an ontology, a knowledge tree and a graph that AI agents can ask,<br>where every person sees only what they are allowed to open.**

![TypeScript](https://img.shields.io/badge/TypeScript-5-3178C6?logo=typescript&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/PostgreSQL-18-4169E1?logo=postgresql&logoColor=white)
![MCP](https://img.shields.io/badge/protocol-MCP-000000)
![License](https://img.shields.io/badge/license-Apache--2.0-blue)

[Why](#why) · [How it works](#how-it-works) · [Quickstart](#quickstart) · [Plug in your company](#plug-in-your-company) · [Architecture](#architecture) · [Docs](#documentation)

</div>

---

## Why

Ask an AI agent *"How many open tickets are there by priority?"* and it needs three things a language model does not have: what your records mean, how they connect, and **who is asking**.

Context Gateway sits between agents and your systems and supplies all three. Here is the same question from two people in the example support desk:

```text
maya@shop.example (head of support)             tom@shop.example (agent, north team)

tickets with status open: 6.                    tickets with status open: 3.
high 2; urgent 2; low 1; normal 1.              3 matching record(s) are withheld: this
                                                person may not open them. Totals leave them out.
complete: true                                  complete: false
```

Tom gets the right answer for Tom, and the agent is told that it is not the whole picture.

| Problem | What the gateway does |
|---|---|
| The agent guesses what tables mean | An **ontology** names each kind of record, its properties and its links |
| Permissions leak through joins | Access is checked **on every record, at every hop** |
| Partial answers look complete | Every result carries `withheld` and `complete` |
| Copied data goes stale | It stores ids, links and search indexes; properties are **read live** |
| Nobody knows what an agent read | Each request writes one row to a **hash-chained ledger** |

## How it works

Everything about one organisation lives in one YAML file, a **pack**. The gateway code contains no business words. The repository ships two unrelated examples, a support desk and a clinic, that run on the same code.

```mermaid
flowchart LR
    DB[("Your database")] -->|"cgw init<br/>reads the schema"| Draft["Draft pack<br/>types, links, evidence"]
    Draft -->|"a person reviews:<br/>meaning and access"| Cert["Certified pack"]
    Cert -->|"cgw sync<br/>ids and links only"| GW["Context Gateway"]
    GW -->|"cgw serve"| Agent["Any MCP agent"]
```

The pack answers seven questions, each with its own element:

| Question | Element | Example |
|---|---|---|
| What exists? | **Type** | `ticket`, `customer`, with a description and synonyms |
| What is known about it? | **Property** | `status` with its known values, `due_on` |
| Where is it? | **Mapping** | table `tickets`, key `id`, in source `main` |
| How is it connected? | **Link** | `ticket_blocked_by`, walked in both directions |
| Which number is official? | **Metric** | `lifetime_value`, with an owner and a version |
| Who may open it? | **Access** | "agents see their own team's tickets" |
| Has someone checked it? | **Status** | `draft` or `certified`; only certified entries are served |

`cgw init` drafts the first four from the database. It uses declared foreign keys, and finds undeclared ones by name, keeping one only when at least 99% of its values exist in the other table. It makes **no model call**. Two things are always left to a person: every type starts closed, and nothing is served until it is certified.

## Quickstart

Needs Docker and Node 22 or newer. No API key and no model.

```sh
git clone https://github.com/prem-cre/context-gateway.git
cd context-gateway
npm install
docker compose up -d --wait postgres
npm run demo
```

The demo creates both example organisations, syncs them and asks the same questions as different people.

## Plug in your company

**1. Draft.** A read-only login is enough.

```sh
export SOURCE_DATABASE_URL=postgres://readonly:...@host/db
npm run cgw -- init --name my-company
```

```text
pack.yaml: 7 record types and 8 links drafted (1 of the links are not declared in the database; each was confirmed in the data).

Left out because the name looks like a secret:
  public.users.password_hash
```

**2. Review.** Open `pack.yaml`, say what each type means and who may open it.

```yaml
ticket:
  status: draft
  description: A problem or request a customer raised.
  synonyms: [issue, case, request]
  table: tickets
  key: id
  access:                       # :subject is the person asking
    sql: "t.assignee_id IN (SELECT u.id FROM users u WHERE u.email = :subject)"

ticket_comment:
  access: { inherit: ticket_comment_ticket }   # whoever may open the ticket
```

**3. Certify, sync, ask.**

```sh
export GATEWAY_SECRET=$(openssl rand -hex 32)
npm run cgw -- check
npm run cgw -- certify --all
npm run cgw -- sync
npm run cgw -- ask "Which tickets are overdue?" --as tom@shop.example
```

**4. Serve it to agents.** Each person's agent sends that person's signed token.

```sh
npm run cgw -- serve
npm run cgw -- token --as tom@shop.example
```

Any MCP client can then connect to `http://localhost:8790/mcp` with the token as its bearer.

**Not on Postgres?** Write a [connector](docs/connectors.md): three required methods and a `close`, 35 lines for the [contracts file](examples/support-desk/contracts-connector.ts) that the example joins to its database.

## Architecture

```mermaid
flowchart TB
    Agent["AI agent"] -->|"MCP + the person's signed token"| MCP

    subgraph GW["Context Gateway (read-only)"]
        direction TB
        MCP["MCP server"] --> Plan["Context planner<br/>reads the question against the ontology"]
        Plan --> Walk["Graph walk"]
        Plan --> List["Filter, count, group"]
        Plan --> Tree["Knowledge tree<br/>document, section, passage"]
        Plan --> Mem["Memory<br/>vocabulary, preferences, lessons"]
        Walk & List & Tree --> Gate{{"May this person open it?"}}
    end

    Pack["pack.yaml"] -.->|"ontology + access rules"| GW
    Gate <-->|"live properties"| Con["Connectors"]
    Con <--> S1[("Postgres")]
    Con <--> S2["Your own source"]
    GW --> Store[("Gateway database<br/>ids, links, passages, memory, ledger<br/>row-level security")]
    Store -.-> Graph[("Optional graph engine<br/>Apache AGE or Neo4j")]
```

| Layer | What it does |
|---|---|
| **Ontology** | The types, links, metrics and vocabulary the pack defines. Versioned and hashed |
| **Graph** | Ids and links from every source in one graph. Walks in Postgres, or in Apache AGE or Neo4j as a rebuildable copy |
| **Knowledge tree** | Documents split into sections and passages, searched by words and, if you turn it on, by meaning. A document about a record follows that record's access |
| **Memory** | A person's preferences and vocabulary, and lessons from graded runs. Hints, never facts |
| **Decision layer** | Tells the agent to answer now or which tool to use next, by rules, without a model call |
| **Ledger** | One append-only, hash-chained row per request: who, what, allowed or denied |

What happens to one question:

```mermaid
sequenceDiagram
    participant A as Agent
    participant G as Gateway
    participant S as Your source
    A->>G: "What is holding up T-7?" + token
    G->>G: T-7 is a ticket, "holding up" is a chain along blocked_by
    loop each hop
        G->>G: neighbours inside this organisation
        G->>S: which of these may this person open?
        S-->>G: the allowed ones, with live properties
    end
    G->>G: write the ledger row
    G-->>A: numbered evidence, withheld count, complete or not
```

More in [docs/architecture.md](docs/architecture.md).

### Design rules

- **Store the map, not the data.** Record properties stay in the systems that own them.
- **Closed by default.** A type without an access rule is open to nobody.
- **Say what is missing.** Withheld records are counted, conditions that could not be applied are reported, and unknown names are called unknown.
- **No model where a rule will do.** Drafting, planning and retrieval are deterministic, so the same question gives the same package and can be tested.

## Agent tools

| Tool | Use |
|---|---|
| `get_context` | Start here: a plain question in, one numbered evidence package out |
| `orient` | Which types and links exist; what one record is linked to |
| `find_records`, `find_similar` | Find records by name or by meaning |
| `list_records` | Filter, count, group and sort one type |
| `read_record`, `traverse`, `aggregate` | Read one record, walk links, count or sum along a walk |
| `get_metric` | A governed number for one record |
| `search_documents` | What documents say, with title and page |
| `recall_memory` | Learned preferences, vocabulary and lessons |

## Limits

- Only Postgres is built in. Other systems need a connector.
- The planner reads English and handles lookups, filters, counts, groupings, dates, chains and rankings. For anything else the agent combines the smaller tools.
- `withheld` tells a person that hidden records exist and how many, and `orient` shows how many records of each type exist. If counts are sensitive in your organisation, change this first.
- Person tokens are signed with one shared secret (HS256). Put your identity provider in front of it before real use.
- Links and ids are as fresh as the last `cgw sync`; properties and access are always live.
- It has not been benchmarked on public datasets, and it has not run in production.

## Documentation

| | |
|---|---|
| [Packs](docs/packs.md) | Every field, access rules, metrics and documents |
| [Connectors](docs/connectors.md) | Add a source that is not Postgres |
| [Architecture](docs/architecture.md) | Data model, security model, planner, memory, graph engines |
| [Contributing](CONTRIBUTING.md) · [Security](SECURITY.md) | Working on the code, reporting a problem |

## License

[Apache 2.0](LICENSE)
