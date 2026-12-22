---
id: back-up-and-restore
title: Take and restore a backup of the message store
sidebar_label: Back up and restore
description: "Back up the message store while the engine runs, restore it without reusing a message id, and find what was sent twice or lost since the backup."
---

# Take and restore a backup of the message store

A backup of the store brings back every message it held when it was taken. It also brings back the
counters that number messages, as they stood then. An engine started on a restored store gives new
messages the ids that messages after the backup already had, and receivers and output folders still
hold those. So a restore has one step that a restore of other software may not have: **move the id
counters before anything opens the store**. Skipping it loses messages without an error:

| Where the output goes                                                                                                                                    | What happens to a new message under an id used before                                                |
| -------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| A file destination, local or SFTP                                                                                                                        | its file replaces the file of the earlier message                                                    |
| An S3 or Azure Blob destination                                                                                                                          | its delivery fails with `OBJECT_EXISTS`; with `mode: overwrite`, its object replaces the earlier one |
| A receiver that [drops duplicates](./delivery-and-errors.md#drop-a-duplicate-at-the-receiver) by message id and output number, or by `idempotencyHeader` | the receiver drops the new message as a copy, and Pathways records it as delivered                   |
| An email destination                                                                                                                                     | its `Message-ID` repeats the earlier email's, so a mail system may take it for a copy                |

The commands on this page are the ones our tests run. On every pull request, a drill on SQLite,
PostgreSQL, MySQL, MariaDB, and SQL Server reads them from this page, backs up a store under a running
engine, loses the store, restores it, and sends more. It checks that no id is reused, no file is
replaced, and no message acknowledged before the backup is missing.

## What to keep

A database backup alone does not bring an engine back. Keep, for as long as the oldest backup you
might restore:

- **Every master key** that wrapped a value in a backup, the older keys as well as the current one,
  with the `id` each has in `pathways.yaml`. Without its key a stored message cannot be read by
  anyone, so a backup whose key is lost is useless. Keep the keys in your secret store, never beside
  the backups: whoever holds both can read every message. `pathways rekey` does not reach into a
  backup, so a backup from before a rotation still needs the old key
  ([rotate a master key](./encrypt-stored-messages.md#rotate-a-master-key)).
- **The project**: `pathways.yaml`, `channels/`, hooks, connectors, and the package lock file, in
  version control.
- **What the project reads from outside it**: environment variables, tokens, certificates, and their
  private keys.
- **The Pathways version in use**, or the image's digest. Restore with that version or a later one.
- **The engine's logs**, on another machine. They hold the id, the time, and the size of each message
  taken in, which is how you find what the backup lacks.

A backup holds encrypted bodies, but channel names, times, sizes, and hashes are in the clear, and
with `encryption: none` so is every message. Protect and expire backups as you would the store. A
backup also keeps messages that retention has since deleted from the live store.

## Set how often

Pathways acknowledges a message once it is stored. A message stored after the last backup is in no
backup, and its sender, which has its acknowledgment, does not send it again unless asked. The time
between two backups is therefore the most you can lose. Choose it as the longest stretch of traffic
your senders can send again. When that is shorter than the time a full backup takes, use what the
database server offers for it, such as continuous archiving, log backups, or a synchronous replica.

Copy each backup off the machine and test a restore on a schedule.

## Take a backup

Each backup below is consistent as of one moment, and the engine keeps running meanwhile. Do not
apply schema steps (`pathways migrate`, or the first start of a new version) while one is taken.

Give each backup a name of its own:

```bash
export BACKUP="/var/backups/pathways/$(date -u +%Y%m%dT%H%M%SZ).backup"
```

### SQLite

Never copy `pathways.db` with `cp`, `rsync`, or a backup agent that reads files while the engine runs.
The latest messages are in the write-ahead log beside it, `pathways.db-wal`, until SQLite moves them into the
file. When we copied the file alone from a running engine that had stored three messages, the copy
had no `messages` table at all.

On the engine's machine, as the engine's user, from the project root, with the `sqlite3` command:

```bash title="back-up-sqlite.sh"
umask 077
sqlite3 .pathways/pathways.db "VACUUM INTO '$BACKUP'"
sync
sqlite3 "$BACKUP" "PRAGMA integrity_check"
```

`VACUUM INTO` writes one complete file from one read of the store, its write-ahead log included, and
refuses a file that already holds something. The last command prints `ok` for a sound backup. If your
`pathways.yaml` puts the file elsewhere, use that path.

### PostgreSQL

`PATHWAYS_DATABASE_URL` is the URL the engine connects with:

```bash title="back-up-postgres.sh"
umask 077
pg_dump --dbname="$PATHWAYS_DATABASE_URL" --format=custom --file="$BACKUP"
pg_restore --list "$BACKUP" > /dev/null
```

### MySQL or MariaDB

Put the server's address, the login, and its password in `~/.my.cnf`, readable by you alone, and set
`PATHWAYS_DB` to the database's name. On MariaDB the commands are `mariadb-dump` and `mariadb` in
place of `mysqldump` and `mysql`:

```bash title="back-up-mysql.sh"
umask 077
mysqldump --single-transaction --no-tablespaces --hex-blob --max-allowed-packet=1G \
  --result-file="$BACKUP" "$PATHWAYS_DB"
tail -n 1 "$BACKUP" | grep "Dump completed"
```

`--single-transaction` is what makes the backup consistent beside a running engine. The last command
fails when the dump was cut short. On a MySQL server that runs with `gtid_mode=ON`, add
`--set-gtid-purged=OFF`.

### SQL Server

Put the server's address, the login, and its password in `SQLCMDSERVER`, `SQLCMDUSER`, and
`SQLCMDPASSWORD`, and set `PATHWAYS_DB` to the database's name. `BACKUP` is a path on the server's
machine, not on yours:

```bash title="back-up-sqlserver.sh"
sqlcmd -b -Q "BACKUP DATABASE [$PATHWAYS_DB] TO DISK = N'$BACKUP' WITH CHECKSUM"
sqlcmd -b -Q "RESTORE VERIFYONLY FROM DISK = N'$BACKUP' WITH CHECKSUM"
```

Use a new file each time: a second backup to the same file is added after the first, and a restore
takes the first unless told otherwise. If the server already has a schedule of differential backups,
add `COPY_ONLY` after `CHECKSUM` so this one stays out of it.

## Restore

### 1. Stop every engine

Stop every engine and standby on the store, and keep them from being restarted by a supervisor. The
engine lease that keeps two engines apart is a row in the store, so it does not reach across a lost
store and its restored copy: an old engine left running would go on sending beside the new one.

Keep the damaged store. If it can still be read, it holds messages the backup lacks.

### 2. Restore into an empty store

Restore beside the damaged store, never over it.

On SQLite, first move the old file away together with its `-wal` and `-shm` files. SQLite would apply
an old write-ahead log left beside a restored file, and damage it:

```bash title="set-aside-sqlite.sh"
mkdir -p damaged
mv .pathways/pathways.db* damaged/
```

Then set `BACKUP` to the backup and copy it into place, as the engine's user:

```bash title="restore-sqlite.sh"
umask 077
cp "$BACKUP" .pathways/pathways.db
```

On a database server, choose a name for a new database, and set `PATHWAYS_DATABASE_URL` and
`PATHWAYS_DB` to it. On PostgreSQL, MySQL, and MariaDB, create it empty, with the login Pathways uses,
[as for a first start](./store-messages-in-a-database.md#a-database-server).

PostgreSQL, signed in as the login Pathways uses, so that login owns the tables:

```bash title="restore-postgres.sh"
pg_restore --dbname="$PATHWAYS_DATABASE_URL" --no-owner --no-privileges \
  --exit-on-error --single-transaction "$BACKUP"
```

MySQL or MariaDB:

```bash title="restore-mysql.sh"
mysql --max-allowed-packet=1G "$PATHWAYS_DB" < "$BACKUP"
```

A dump writes a message at twice its size, and the server refuses a statement larger than its
`max_allowed_packet`. At MariaDB's default of 16 MB, our restore of a 10 MB message failed with
`ERROR 2006 (HY000)`, "Server has gone away". If that happens, run
`SET GLOBAL max_allowed_packet = 1073741824` as an administrator, empty the new database, restore
again, and then set the value back.

SQL Server creates the database itself. First list the backup's files:

```bash title="list-files-sqlserver.sh"
sqlcmd -b -Q "RESTORE FILELISTONLY FROM DISK = N'$BACKUP'"
```

Set `DATA_FILE` and `LOG_FILE` to the two names in the `LogicalName` column, the data file first, and
change the folder below to the one your server keeps its files in:

```bash title="restore-sqlserver.sh"
sqlcmd -b -Q "RESTORE DATABASE [$PATHWAYS_DB] FROM DISK = N'$BACKUP' WITH CHECKSUM,
  MOVE N'$DATA_FILE' TO N'/var/opt/mssql/data/$PATHWAYS_DB.mdf',
  MOVE N'$LOG_FILE' TO N'/var/opt/mssql/data/$PATHWAYS_DB.ldf'"
```

On another server, the restored database's user also has to be tied to a login there.

### 3. Move the id counters

Do this before any `pathways` command: the operator commands write to the store too. Each block moves
the counters of messages, deliveries, and audit entries to a number made from the clock: the
milliseconds since 1970. On SQLite:

```bash title="move-ids-sqlite.sh"
NEXT_ID="$(date +%s)000"
sqlite3 -bail .pathways/pathways.db "
  BEGIN IMMEDIATE;
  DELETE FROM sqlite_sequence WHERE name IN ('messages', 'deliveries', 'audit_log');
  INSERT INTO sqlite_sequence (name, seq)
    VALUES ('messages', $NEXT_ID), ('deliveries', $NEXT_ID), ('audit_log', $NEXT_ID);
  COMMIT;
  SELECT name, seq FROM sqlite_sequence;"
```

On PostgreSQL:

```bash title="move-ids-postgres.sh"
NEXT_ID="$(date +%s)000"
psql "$PATHWAYS_DATABASE_URL" --set=ON_ERROR_STOP=1 --command="
  SELECT setval(pg_get_serial_sequence('messages', 'id'), $NEXT_ID) AS messages,
         setval(pg_get_serial_sequence('deliveries', 'id'), $NEXT_ID) AS deliveries,
         setval(pg_get_serial_sequence('audit_log', 'id'), $NEXT_ID) AS audit_log"
```

On MySQL or MariaDB:

```bash title="move-ids-mysql.sh"
NEXT_ID="$(date +%s)000"
mysql "$PATHWAYS_DB" --execute="
  ALTER TABLE messages AUTO_INCREMENT = $NEXT_ID;
  ALTER TABLE deliveries AUTO_INCREMENT = $NEXT_ID;
  ALTER TABLE audit_log AUTO_INCREMENT = $NEXT_ID;
  SHOW CREATE TABLE messages"
```

On SQL Server:

```bash title="move-ids-sqlserver.sh"
NEXT_ID="$(date +%s)000"
sqlcmd -b -d "$PATHWAYS_DB" -Q "
  DBCC CHECKIDENT ('messages', RESEED, $NEXT_ID);
  DBCC CHECKIDENT ('deliveries', RESEED, $NEXT_ID);
  DBCC CHECKIDENT ('audit_log', RESEED, $NEXT_ID);
  SELECT IDENT_CURRENT('messages') AS messages"
```

Each block ends by showing the counter: check that it holds the new number.

You do not need to know the last id that was used. Ids count up by one from 1, or from the time of an
earlier restore, so they stay below the clock as long as the store has taken in fewer than 1,000
messages a second on average, and made fewer than 1,000 deliveries a second. The same holds at the
next restore, of the same backup or another. It does depend on the machine's clock being right: check
that the new number is above the highest id in your logs and output folders.

New ids then have 13 digits, such as `1797952013001`. If a receiver cannot hold a number that long,
use a smaller one that you know is above every id ever used, and write it down for the next restore.

### 4. Look before you start

These commands read the restored store and send nothing. The first shows the last message the backup
holds: note its id and its time. The others list what the engine will send once it starts:

```bash
npx pathways messages --limit 1
npx pathways messages --status received
npx pathways messages --status queued
npx pathways messages --status retrying
npx pathways messages show 1042 --content
```

The last one, with an id from the list, checks that your keys open the backup. It prints a patient's
message, and is written to the audit log.

A channel that was paused or stopped after the backup runs again on the restored store. If one must
not run, take its folder out of `channels/` before you start.

### 5. Start one engine

Start one engine, then any standby. A backup taken while an engine ran holds that engine's lease,
which lapses by itself after `lease.ttl` (15 seconds by default).

## What is sent again

- **Every delivery that was waiting when the backup was taken** is sent again, even if it was
  delivered since. It goes out **without** the
  [resend flag](./delivery-and-errors.md#a-resend-after-a-crash-is-flagged), unless the backup caught
  it in the middle of an attempt. It has the message id and output number it had before, so a file
  destination writes the same file again, and a receiver that drops duplicates by that pair drops it.
- **A message the backup holds as `received`** runs through its transform again, under its own id.
  Its output can differ from the one sent before if the transform has changed or writes the time.
- **What an operator did since the backup is undone.** A failed message that was replayed or cleared
  after the backup is `failed` again: check with its receiver before you replay it once more.

We have no command that marks a waiting delivery as already delivered. A receiver that cannot drop a
copy has to be warned before you start.

## What may be lost

The restored store has no trace of what came after the backup: the messages acknowledged since, their
deliveries, and the audit entries since then. Most of those messages were probably delivered before
the store was lost. Those that were still waiting were not, and no engine will send them now.

## Compare with the senders and receivers

Work from the time of the last message in the backup to the time the store was lost:

1. **List what was taken in.** In the engine's logs, take each `received` event whose `message` id is
   above the last id in the backup and below the number you moved the counters to. A file source with
   `keepProcessed: true` also kept each file, as `processed/<message id>-<file name>`.
2. **List what was delivered.** Files and objects in an output folder have the message id in their
   name. Ask every other receiver what it got in that time. A `delivered` line in the logs names a
   delivery and its destination, not the message, so it counts what went out and no more. The
   `delivered` [lifecycle event](./add-lifecycle-hooks.md) does name the message: a hook that keeps
   those events on another machine answers this step.
3. **Send the rest again.** For each message taken in and not delivered to every destination, ask its
   sender to send it again, or copy its kept file back into the source folder. If you have no logs,
   ask each sender for everything since the last message in the backup, starting a little before it.

A message sent again this way is a new message with a new id, and goes to every destination of its
channel. A receiver that already had it can recognize it by its content only, such as the MSH-10
control ID in HL7 v2, not by the message id. Pathways flags a repeat as a possible duplicate only when
the earlier copy is in the restored store.

## Snapshots, replicas, and other backups

A provider's snapshot, a point-in-time restore, or a physical backup also brings back old counters.
So does failing over to a replica that was behind. Whatever restored the store, do steps 1, 3, 4, and
5 above. Our drill covers the commands on this page only: test your own method the same way.

To practice, restore a backup into a database of its own and stop after step 4. Starting an engine on
the copy would send what was waiting to the real receivers.

## Related

- [Store messages in a database server](./store-messages-in-a-database.md).
- [How delivery and errors work](./delivery-and-errors.md).
- [Encrypt stored messages and rotate keys](./encrypt-stored-messages.md).
- [Upgrade Pathways](./upgrade-pathways.md).
- [Inspect, replay, and clear messages](./inspect-replay-and-clear-messages.md).
