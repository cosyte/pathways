---
id: read-the-audit-log
title: Read and forward the audit log
sidebar_label: Audit log
description: "Read who searched, viewed, replayed, resent or cleared which message, and forward each audit entry to a file or a SIEM with a hook."
---

# Read and forward the audit log

Pathways writes an entry to its audit log for every operator action on stored messages, and for the
engine's own starts and stops, its retention runs and the configuration changes it sees at start. The log is a table,
`audit_log`, in the same database as the messages. The code has no path that updates or deletes an
entry.

## What is recorded

| Action                                                                              | Written when                                                                                                                                                                                                                                                                                                                                                                 |
| ----------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `search`                                                                            | `pathways messages` lists messages                                                                                                                                                                                                                                                                                                                                           |
| `view`                                                                              | `pathways messages show <id>` shows one message, without its content                                                                                                                                                                                                                                                                                                         |
| `content-view`                                                                      | `pathways messages show <id> --content`; written before the content is shown, and the content is not shown if it cannot be                                                                                                                                                                                                                                                   |
| `replay`                                                                            | `pathways replay <id>`, whether it was done or refused                                                                                                                                                                                                                                                                                                                       |
| `resend`                                                                            | `pathways replay <id> --resend`, whether it was done or refused                                                                                                                                                                                                                                                                                                              |
| `bulk-replay`                                                                       | `pathways replay --status failed`: its scope before the first replay (`phase: scope`, the run's id), each batch, and a summary; `phase: resume` when `--resume` goes on with it                                                                                                                                                                                              |
| `clear`                                                                             | `pathways clear <id>`, whether it was done or refused                                                                                                                                                                                                                                                                                                                        |
| `retention`                                                                         | each retention run, from the engine or `pathways retention`, but not a dry run                                                                                                                                                                                                                                                                                               |
| `config`                                                                            | `pathways start` finds `pathways.yaml`, a `channel.yaml` or a transform added, changed or removed since the last start                                                                                                                                                                                                                                                       |
| `migrate`                                                                           | `pathways migrate` applied schema steps, said which it would apply (a dry run), or refused; once the database has an audit log                                                                                                                                                                                                                                               |
| `verify`                                                                            | `pathways verify` reads a stored message to run it through the project's transform; written before its content is read                                                                                                                                                                                                                                                       |
| `archive`                                                                           | retention wrote and checked a sealed archive, with its step and how many messages it holds; written before they change                                                                                                                                                                                                                                                       |
| `batch`                                                                             | a source read a [batch](./read-batch-files.md) to its end: its counts, or `refused` with the `reason` it was failed whole                                                                                                                                                                                                                                                    |
| `engine-start`                                                                      | `pathways start` started its channels: `version`, `channels` (how many) and `node` (its node id)                                                                                                                                                                                                                                                                             |
| `engine-stop`                                                                       | `pathways start` began a clean stop, before its sources close, with the same particulars                                                                                                                                                                                                                                                                                     |
| `unclean-shutdown`                                                                  | found at a start: the run before it left an `engine-start` and no `engine-stop` of its own `node` after it (killed, or its host lost); `since` is that start's entry id, with its `version` and `node`. A stop is matched to its start by node id, which no two live engines share, so a late stop from a node that lost its lease hides no crash of the node that took over |
| `channel-pause`, `channel-resume`, `channel-stop`, `channel-halt`, `channel-reload` | a `pathways channel` command, whether it was done or refused, with the user the command reports                                                                                                                                                                                                                                                                              |
| `node-forget`                                                                       | `pathways nodes forget` removed a stale node's row, or was refused: no such node, a live one, rows it could not read, a row it could not remove, or an argument that is no node id (without it)                                                                                                                                                                              |

Each entry holds the time, the operating system user who acted, the action, its outcome (`ok`,
`refused` or `not-found`), the channel and the message, and a detail of counts, states, codes and
SHA-256 hashes. A `config` entry holds hashes of the files, never their contents, and, for a file
that reads settings from the environment, `env`: each key and the variable it is read from, such as
`health.port=HEALTH_PORT`, never the value. A key that starts or stops reading a variable is a
change. A value changed only in the environment, with the files the same, is not audited: the audit
shows which variables a setting came from, not what they held. No entry holds a message's content.

## Read it

```bash
npx pathways audit
npx pathways audit --action content-view --since 7d
npx pathways audit --message 12
npx pathways audit --channel adt-to-lab --json
```

Entries come newest first, 50 to a page by default (`--limit`, up to 1,000). When there are more, the
last line gives the `--before <id>` that shows the next page. `--since` and `--until` take a date
(`2026-11-07`), a date and time (`2026-11-07T12:00:00Z`, UTC unless a zone is given), or a duration
ago (`24h`, `7d`).

```text
ID  AT                        ACTOR  ACTION  OUTCOME  CHANNEL     MESSAGE  DETAIL
3   2026-11-10T07:40:37.193Z  ops    search  ok       -           -        results=2
```

## Forward it

The lifecycle hooks in `pathways.yaml` receive every audit entry as an `audit` event, once it is
stored: from the engine, and from each operator command that writes one. A hook can send them to a
file, a log shipper or a SIEM. This one appends each entry as a JSON line to a file:

```ts runnable title="hooks/audit-to-file.ts"
import { appendFile } from "node:fs/promises";
import { resolve } from "node:path";

import type { HookFactory } from "@cosyte/pathways";

export default ((options, context) => {
  const file = resolve(context.dir, options.file);
  return {
    async onEvent(event) {
      if (event.type !== "audit") return;
      await appendFile(file, `${JSON.stringify(event)}\n`);
    },
  };
}) satisfies HookFactory<{ file: string }>;
```

```yaml title="pathways.yaml"
hooks:
  - module: ./hooks/audit-to-file.ts
    options:
      file: audit.jsonl
    events: [audit]
```

Channels' own hooks do not receive audit events: only the engine-wide hooks in `pathways.yaml` do. A
hook that fails or runs past its time limit is logged, and the action and its entry stand. The
built-in webhook can forward entries too; see [Add lifecycle hooks](./add-lifecycle-hooks.md).

### Forward it out of the database

A copy on another system is the one a database administrator cannot change. The hook above and the
built-in webhook each send an entry once. A call that fails is logged as `hook-failed` and is not
tried again, and each command an operator runs calls the hooks from its own process, so a file named
there must be one that operator can write.

To miss nothing, also read the log on a schedule, from a machine that ships what it gets:

```bash
npx pathways audit --since 2h --limit 1000 --json > audit-entries.json
```

Run it every hour. The runs overlap, so an entry comes more than once: keep the first of each `id`.
When a run returns 1,000 entries, read on with `--before` and the lowest `id` it returned.

## Give each operator an account of their own

An entry's actor is the operating system user that ran the command. If everyone signs in as one user,
or runs commands in the engine's container, every entry names that user, and the log cannot say who
looked at a message.

**On a host**, give each operator their own account, and have them run `pathways` as themselves, never
through a shared account. The actor is then their account name. An operator needs to read the project
folder and the secrets it names, and to reach the database server. With SQLite they would also need to
write the database file, so use a database server when several people operate the engine.

**In a container**, every command runs as the image's user, and every entry says `nonroot`. Run the
command under the operator's own user id instead, with `--user`. The image has no account of that id,
so the entry names the number, such as `uid 10042`. Who may run `docker` can choose any id, so do not
hand out Docker itself. Let operators run one script through `sudo`, which sets `SUDO_UID` itself:

```sh title="/usr/local/sbin/pathways-operator"
#!/bin/sh
exec docker compose --project-directory /srv/pathways exec --user "$SUDO_UID:$SUDO_GID" \
  pathways /nodejs/bin/node /app/dist/bin/pathways.mjs "$@"
```

```text title="/etc/sudoers.d/pathways"
%pathways-operators ALL=(root) NOPASSWD: /usr/local/sbin/pathways-operator
```

`sudo pathways-operator messages --status failed` then writes an entry that names the caller. It
works with a database server, as in the starter's `compose.yaml`.

Two limits:

- `pathways channel` works only as the user the engine runs as, since
  [the control socket](./pause-stop-and-reload-a-channel.md#the-control-socket) lets no one else in.
  In a container those entries name `nonroot`. The log `sudo` keeps says who ran them, if they go
  through a script of their own.
- `kubectl exec` has no choice of user. Run operator commands from a host with accounts, as above, or
  from a pod of their own with `runAsUser`. The cluster's audit log says who started it.

The actor is what the operating system says, so it is as good as the accounts are. Anyone who holds the
database URL can write an entry with any actor in it.

## Keep it append-only

Pathways never changes an entry, but a database login can. So use two logins: one that owns the
tables, which only `pathways migrate` uses, and one for the engine and the operators, which may add
audit entries and read them, and not change or delete them. An owner can always give itself the right
back, which is why the engine must not be the owner.

1. As the owner, make the tables:

   ```bash
   PATHWAYS_DATABASE_URL="$OWNER_URL" npx pathways migrate
   ```

2. As an administrator, create the login `pathways_engine`, and give it these permissions. The
   database is `pathways` here.

   On PostgreSQL, in the database:

   ```sql title="postgres-grants.sql"
   BEGIN;
   GRANT USAGE ON SCHEMA public TO pathways_engine;
   GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO pathways_engine;
   GRANT USAGE ON ALL SEQUENCES IN SCHEMA public TO pathways_engine;
   REVOKE UPDATE, DELETE ON audit_log FROM pathways_engine;
   COMMIT;
   ```

   On MySQL and MariaDB a permission on the whole database cannot be taken back for one table, so name
   each table:

   ```sql title="mysql-grants.sql"
   GRANT SELECT, INSERT, UPDATE, DELETE ON pathways.messages TO 'pathways_engine'@'%';
   GRANT SELECT, INSERT, UPDATE, DELETE ON pathways.deliveries TO 'pathways_engine'@'%';
   GRANT SELECT, INSERT, UPDATE, DELETE ON pathways.meta_index TO 'pathways_engine'@'%';
   GRANT SELECT, INSERT, UPDATE, DELETE ON pathways.channel_states TO 'pathways_engine'@'%';
   GRANT SELECT, INSERT, UPDATE, DELETE ON pathways.leases TO 'pathways_engine'@'%';
   GRANT SELECT, INSERT, UPDATE, DELETE ON pathways.nodes TO 'pathways_engine'@'%';
   GRANT SELECT, INSERT ON pathways.audit_log TO 'pathways_engine'@'%';
   GRANT SELECT ON pathways.schema_info TO 'pathways_engine'@'%';
   GRANT SELECT ON pathways.kysely_migration TO 'pathways_engine'@'%';
   ```

   On SQL Server, in the database, where a denial wins over every grant:

   ```sql title="sqlserver-grants.sql"
   ALTER ROLE db_datareader ADD MEMBER pathways_engine;
   ALTER ROLE db_datawriter ADD MEMBER pathways_engine;
   DENY UPDATE, DELETE ON dbo.audit_log TO pathways_engine;
   ```

3. Start the engine with the URL of `pathways_engine`, and with `--no-migrate`, since this login cannot
   change the schema.

On an [upgrade](./upgrade-pathways.md), run steps 1 and 2 again before you start the new version: a new
table needs its permissions, on MySQL and MariaDB a line of its own.

SQLite has no logins. Whoever can write the file can change the log, so there the forwarded copy is
the only one that holds.

These permissions stop the engine's login, and whoever takes it. They do not stop the owner or an
administrator of the server. Our tests run the engine and the operator commands under exactly these
permissions on PostgreSQL, MySQL, MariaDB, and SQL Server, and check that a change to an entry is
refused.

## Related

- [The security model](./security-model.md).
- Reference: [`AuditEvent`](./api/README.md#auditevent) and [`AuditEntry`](./api/README.md#auditentry).
