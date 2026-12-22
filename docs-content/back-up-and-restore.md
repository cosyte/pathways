---
id: back-up-and-restore
title: Back up and restore the message store
sidebar_label: Back up and restore
description: "PLACEHOLDER"
---

```bash title="back-up-sqlite.sh"
umask 077
sqlite3 .pathways/pathways.db "VACUUM INTO '$BACKUP'"
sync
sqlite3 "$BACKUP" "PRAGMA integrity_check"
```

```bash title="back-up-postgres.sh"
umask 077
pg_dump --dbname="$PATHWAYS_DATABASE_URL" --format=custom --file="$BACKUP"
pg_restore --list "$BACKUP" > /dev/null
```

```bash title="back-up-mysql.sh"
umask 077
mysqldump --single-transaction --no-tablespaces --hex-blob --max-allowed-packet=1G \
  --result-file="$BACKUP" "$PATHWAYS_DB"
tail -n 1 "$BACKUP" | grep "Dump completed"
```

```bash title="back-up-sqlserver.sh"
sqlcmd -b -Q "BACKUP DATABASE [$PATHWAYS_DB] TO DISK = N'$BACKUP' WITH CHECKSUM"
sqlcmd -b -Q "RESTORE VERIFYONLY FROM DISK = N'$BACKUP' WITH CHECKSUM"
```

```bash title="set-aside-sqlite.sh"
mkdir -p damaged
mv .pathways/pathways.db* damaged/
```

```bash title="restore-sqlite.sh"
umask 077
cp "$BACKUP" .pathways/pathways.db
```

```bash title="restore-postgres.sh"
pg_restore --dbname="$PATHWAYS_DATABASE_URL" --no-owner --no-privileges \
  --exit-on-error --single-transaction "$BACKUP"
```

```bash title="restore-mysql.sh"
mysql --max-allowed-packet=1G "$PATHWAYS_DB" < "$BACKUP"
```

```bash title="restore-sqlserver.sh"
sqlcmd -b -Q "RESTORE FILELISTONLY FROM DISK = N'$BACKUP'"
sqlcmd -b -Q "RESTORE DATABASE [$PATHWAYS_DB] FROM DISK = N'$BACKUP' WITH CHECKSUM,
  MOVE N'$DATA_FILE' TO N'/var/opt/mssql/data/$PATHWAYS_DB.mdf',
  MOVE N'$LOG_FILE' TO N'/var/opt/mssql/data/$PATHWAYS_DB.ldf'"
```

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

```bash title="move-ids-postgres.sh"
NEXT_ID="$(date +%s)000"
psql "$PATHWAYS_DATABASE_URL" --set=ON_ERROR_STOP=1 --command="
  SELECT setval(pg_get_serial_sequence('messages', 'id'), $NEXT_ID) AS messages,
         setval(pg_get_serial_sequence('deliveries', 'id'), $NEXT_ID) AS deliveries,
         setval(pg_get_serial_sequence('audit_log', 'id'), $NEXT_ID) AS audit_log"
```

```bash title="move-ids-mysql.sh"
NEXT_ID="$(date +%s)000"
mysql "$PATHWAYS_DB" --execute="
  ALTER TABLE messages AUTO_INCREMENT = $NEXT_ID;
  ALTER TABLE deliveries AUTO_INCREMENT = $NEXT_ID;
  ALTER TABLE audit_log AUTO_INCREMENT = $NEXT_ID;
  SHOW CREATE TABLE messages\G"
```

```bash title="move-ids-sqlserver.sh"
NEXT_ID="$(date +%s)000"
sqlcmd -b -d "$PATHWAYS_DB" -Q "
  DBCC CHECKIDENT ('messages', RESEED, $NEXT_ID);
  DBCC CHECKIDENT ('deliveries', RESEED, $NEXT_ID);
  DBCC CHECKIDENT ('audit_log', RESEED, $NEXT_ID);
  SELECT IDENT_CURRENT('messages') AS messages"
```
