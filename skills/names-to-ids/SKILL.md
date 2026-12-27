---
name: names-to-ids
description: traverse, aggregate and read_record take record ids, not names; resolve a name first.
applies_when: calling traverse, aggregate or read_record when only a name is known
tools: find_records, traverse, aggregate, read_record
---
Use the ids in get_context's evidence, or call find_records with the name and use the id it returns. Passing a name where an id is expected fails ("project must be an id, not a name").
