---
"@cosyte/pathways": patch
---

An upgrade interrupted while it applies schema steps on MySQL or MariaDB now carries on at the next start, where before every later start failed and the engine never ran again.

MySQL and MariaDB commit each change to a table by itself, so a process that ended part way through a schema step left some of the step's tables, columns or indexes made and the step not recorded. The next start made the first of them again, was refused, and stopped with `the database schema could not be brought up to date`. Each start, and `pathways migrate`, now looks for each table, column and index before it makes it, and applies only what is missing. A database that an earlier version left half upgraded is finished by starting this version on it, with no change by hand. SQLite, PostgreSQL and SQL Server apply the steps in one transaction and were not affected. The schema an upgrade ends with is the same as before on every database.

On MySQL and MariaDB, an engine that starts while another applies steps now waits until that one is done. Before, it waited an hour at most and then applied the same steps beside it.
