---
"@cosyte/pathways": patch
---

Two engines started at once in one project with no `node.id` now agree on one node id. The second used to read the id file while the first had made it and not yet written it, and so ran under an id of its own that was never saved.
