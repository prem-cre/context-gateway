---
name: chains-of-blockers
description: How to answer how many records are held up, directly or indirectly, by a record.
applies_when: questions like "How many records are held up, directly or indirectly, by <record>?"
intents: count, dependency
tools: get_context, traverse
---
get_context follows the blocking link to the end of the chain and states the total, the direct count and the count by level; answer from that line. Counting only the direct blockers undercounts. Only if the package says records were left out, traverse the same link level by level until no new records appear.
