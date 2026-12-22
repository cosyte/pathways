---
"@cosyte/pathways": patch
---

The log says when a database stall ends, and misses none. `receive-stalled` now counts the messages the database has not answered for (`waiting`), and is logged again when a message stalls while another already is. `receive-resumed` is new: it is logged once the database has answered for all of them.
