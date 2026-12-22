import {
  AddColumnNode,
  AlterTableNode,
  CreateIndexNode,
  CreateTableNode,
  DropColumnNode,
  sql,
  type Kysely,
  type OperationNode,
  type RawBuilder,
} from "kysely";

import type { StorageKind } from "../config/schema.js";
import { faultPoint } from "../fault-points.js";

/**
 * A change to the schema as Kysely's builders make one, not yet run.
 *
 * @example
 * ```ts
 * const change: SchemaChange = db.schema.alterTable("messages").addColumn("size", "bigint");
 * ```
 */
export interface SchemaChange {
  toOperationNode(): OperationNode;
  execute(): Promise<void>;
}

/** The schema new tables go to, on each server: the connection's own. */
const CURRENT_SCHEMA = {
  postgres: sql`current_schema()`,
  mysql: sql`database()`,
  sqlserver: sql`schema_name()`,
} as const;

/** The names of the columns `table` has, none when there is no such table. */
function columnsQuery(kind: StorageKind, table: string): RawBuilder<{ name: string }> {
  if (kind === "sqlite") return sql`select name from pragma_table_info(${table})`;
  // Upper case, as a SQL Server database whose collation tells case apart needs.
  return sql`select COLUMN_NAME as name from INFORMATION_SCHEMA.COLUMNS where TABLE_SCHEMA = ${CURRENT_SCHEMA[kind]} and TABLE_NAME = ${table}`;
}

/** A row when `table` has the index `index`. */
function indexQuery(kind: StorageKind, table: string, index: string): RawBuilder<unknown> {
  switch (kind) {
    case "sqlite":
      return sql`select name from sqlite_master where type = 'index' and tbl_name = ${table} and name = ${index}`;
    case "postgres":
      return sql`select indexname from pg_indexes where schemaname = ${CURRENT_SCHEMA.postgres} and tablename = ${table} and indexname = ${index}`;
    case "mysql":
      return sql`select INDEX_NAME from INFORMATION_SCHEMA.STATISTICS where TABLE_SCHEMA = ${CURRENT_SCHEMA.mysql} and TABLE_NAME = ${table} and INDEX_NAME = ${index}`;
    case "sqlserver":
      return sql`select name from sys.indexes where object_id = object_id(${table}) and name = ${index}`;
  }
}

/**
 * A schema step made a change {@link changeOnce} has no check for: a mistake in the step, not in the
 * database.
 */
class UncheckedChangeError extends Error {
  /** @param change Kysely's name for the kind of change. */
  constructor(change: string) {
    super(`a schema step cannot tell whether this change was made already: ${change}`);
    this.name = "UncheckedChangeError";
  }
}

/** Whether the database already stands as `node` would leave it. */
async function isMade(
  db: Kysely<unknown>,
  kind: StorageKind,
  node: OperationNode,
): Promise<boolean> {
  const columnsOf = async (table: string): Promise<string[]> =>
    (await columnsQuery(kind, table).execute(db)).rows.map((row) => row.name);

  if (CreateTableNode.is(node)) {
    const found = await columnsOf(node.table.table.identifier.name);
    const wanted = node.columns.map((column) => column.column.column.name);
    // A table of this name with other columns is not ours. The create then runs, and the database
    // refuses it.
    return found.length === wanted.length && wanted.every((name) => found.includes(name));
  }
  if (CreateIndexNode.is(node) && node.table !== undefined) {
    const query = indexQuery(kind, node.table.table.identifier.name, node.name.name);
    return (await query.execute(db)).rows.length > 0;
  }
  if (AlterTableNode.is(node)) {
    const [alteration, ...more] = node.columnAlterations ?? [];
    const table = node.table.table.identifier.name;
    if (alteration === undefined || more.length > 0) throw new UncheckedChangeError(node.kind);
    if (AddColumnNode.is(alteration)) {
      return (await columnsOf(table)).includes(alteration.column.column.column.name);
    }
    if (DropColumnNode.is(alteration)) {
      return !(await columnsOf(table)).includes(alteration.column.column.name);
    }
  }
  throw new UncheckedChangeError(node.kind);
}

/**
 * Makes one change to the schema, unless the database already has it. MySQL and MariaDB commit each
 * change by itself, so a process that ends part way through a schema step leaves the changes it made
 * and no record of the step; the step then runs again from its first change, and passes over those.
 *
 * It takes a new table, a new index, and one column added or dropped, and refuses any other change,
 * so a step cannot make one that does not bear running again.
 *
 * @throws {Error} for a change it cannot check.
 * @example
 * ```ts
 * await changeOnce(db, "mysql", db.schema.alterTable("messages").addColumn("size", "bigint"));
 * ```
 */
export async function changeOnce(
  db: Kysely<unknown>,
  kind: StorageKind,
  change: SchemaChange,
): Promise<void> {
  if (await isMade(db, kind, change.toOperationNode())) return;
  await change.execute();
  faultPoint("after-schema-change");
}
