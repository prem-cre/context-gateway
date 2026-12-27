# Packs

A pack is one YAML file that tells the gateway about one organisation. `cgw init` drafts it; you edit it; `cgw check` lists every mistake at once. See the finished [support desk](../examples/support-desk/pack.yaml) and [clinic](../examples/clinic/pack.yaml).

## Sources

```yaml
sources:
  main:      { kind: postgres, url_env: SOURCE_DATABASE_URL }
  contracts: { kind: module, module: contracts-connector.ts }
```

`url_env` names an environment variable. Connection strings are refused inside a pack. With more than one source, each type says which one it belongs to: `source: main`.

## Types

| Field | Meaning |
|---|---|
| `status` | `draft` or `certified`. Drafts are not served |
| `description`, `synonyms` | What people call it. Synonyms are how a question finds the type |
| `table`, `key` | Where it is. `schema.table` works. The key is one column |
| `where` | Optional SQL condition on the row `t`, for example `t.deleted_at IS NULL` |
| `label` | The property that names a record to a reader |
| `search` | Properties searched by name and code |
| `text` | Properties used for search by meaning |
| `dates` | Which property is the `created`, `start`, `due` or `completed` date. "Overdue" means `due` is past and `completed` is empty |
| `cluster` | Optional column to partition by, such as region |
| `access` | Who may open it, below |
| `properties` | `name: type`, or a mapping with `type`, `column`, `sql`, `values`, `description` |

Property types are `text`, `number`, `boolean`, `date` and `timestamp`. List `values` for a category: they are what lets "urgent tickets" become a filter. A property you do not list can never be read.

## Access

| Rule | Who may open a record |
|---|---|
| `nobody` | No one. The default |
| `everyone` | Anyone with a valid token for this organisation |
| `{ sql: "..." }` | Those for whom the condition is true. `t` is the row, `:subject` the person asking, `:tenant` the organisation |
| `{ inherit: link }` | Whoever may open the record at the other end of the link. The link must be stored in this type's own table |
| `connector` | Module sources only: the connector decides |

`:subject` is whatever you put in `cgw token --as`: an email, a login, an employee number. It is always sent as a query parameter. A condition that gives no answer counts as no.

```yaml
# own team's tickets; the head of support sees all
access:
  sql: >
    EXISTS (SELECT 1 FROM users me WHERE me.email = :subject AND (me.role = 'head of support'
      OR t.assignee_id IN (SELECT mate.id FROM users mate WHERE mate.team_id = me.team_id)))
```

Access SQL is trusted configuration: review a change to a pack as you would review code. Test a rule by asking as different people with `cgw ask --as`.

## Links

```yaml
ticket_customer:
  status: certified
  from: ticket
  to: customer
  inverse: customer_tickets          # the name when walked backwards
  via: { table: tickets, from: id, to: customer_id }
```

`via` names a table and the two columns that hold the keys of each end. For a join table, name the join table. `cgw init` writes the evidence for each link above it, for example how many values were confirmed.

A link from a type to itself whose name suggests dependency (`blocked_by`, `depends_on`, `parent`) is followed to the end of the chain when a question asks what holds something up.

## Metrics

```yaml
metrics:
  lifetime_value:
    description: Total of a customer's orders, leaving out cancelled ones.
    on: customer
    owner: finance
    version: 1
    sql: SELECT sum(o.total) FROM orders o WHERE o.customer_id = :id AND o.status <> 'cancelled'
```

The person must be able to open the record the metric is for. The number itself covers all rows its SQL reads, including rows that person could not open one by one. That is the point of a governed number, so choose who may open the record with that in mind.

## Documents

```yaml
documents:
  - { name: handbook, folder: handbook, kind: policy, access: everyone }
  - { name: ticket-files, kind: attachment, table: attachments, id: id, title: file_name, text: body,
      subject: { type: ticket, column: ticket_id } }
```

Folders may hold Markdown, text and PDF files with a text layer. A document with a `subject` can be read by whoever may open that record. A document set starts closed, like a type.
