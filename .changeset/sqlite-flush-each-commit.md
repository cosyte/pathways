---
"@cosyte/pathways": patch
---

On SQLite, the default store, a message Pathways has acknowledged now survives a power cut or a host crash: each commit is flushed to the disk before the source is answered.

Before, a commit on SQLite reached the operating system but was flushed to the disk only at SQLite's next checkpoint. A crash of the Pathways process lost nothing, but a power cut, a host reset or a kernel crash could lose messages that had already been acknowledged, and their senders would not send them again. It could also undo a recorded delivery, so an output went out again without being flagged as a possible duplicate. If a host that ran Pathways on SQLite went down that way, compare what its senders had acknowledged with what the store holds.

Now every connection Pathways opens to a SQLite file, a new or an existing one, runs with `synchronous = FULL`, and with `fullfsync` on, which macOS needs for a flush to reach the disk. The folders made for a new database are flushed too. An existing file needs no migration. PostgreSQL, MySQL, MariaDB and SQL Server are unchanged: the server's own settings decide.

SQLite may be slower, and on a slow disk much slower: a message with one destination takes five commits, and each now waits for the disk. A disk or network volume that reports a flush it has not made can still lose the last commits in a power cut.
