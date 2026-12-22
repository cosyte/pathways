---
"@cosyte/pathways": patch
---

A running engine takes a message through its transform and on to its destinations as soon as it is stored, where before it waited for the next poll, up to `pollInterval` (1 second by default) later.

This holds for every source, and for a message one channel hands another. The poll still runs at `pollInterval`: it makes the retries, and finds what another process stored in the same database, such as a replay. Retry times and waits, the order within a channel, and the queries an idle engine makes are as they were. When the database has not answered for a message within 30 seconds, the engine logs `receive-stalled` once, with the channel.
