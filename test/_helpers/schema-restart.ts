// What test/schema-restart.test.ts needs: a database as a released Pathways left it, a start that is
// cut off after a given statement, and a database's whole schema and data as plain values to compare.
import { readFileSync } from "node:fs";

import {
  Kysely,
  sql,
  type CompiledQuery,
  type DatabaseConnection,
  type Dialect,
  type Driver,
} from "kysely";
import { Migrator } from "kysely/migration";

import type { StorageKind } from "../../src/config/schema.js";
import { dialectFor } from "../../src/storage/dialects.js";
import {
  openSchema,
  recordedSteps,
  SCHEMA_INFO_STEP,
  type SchemaStep,
} from "../../src/storage/schema.js";
import { migrations } from "../../src/storage/store.js";
import type { TestStorage } from "./databases.js";

/** A statement as a release ran it: its text, with its values where it had any. */
type Released = string | { readonly sql: string; readonly parameters: readonly unknown[] };

/**
 * Every statement each released schema step ran, on each kind of database, compiled from the
 * releases' own source. A step that has shipped is never edited, so this file never changes: a new
 * release's steps are added after the last.
 */
const RELEASED_STEPS = JSON.parse(
  readFileSync(new URL("../fixtures/released-schema-steps.json", import.meta.url), "utf8"),
) as Readonly<Record<StorageKind, Readonly<Record<string, readonly Released[]>>>>;

/** Each release, and how many of the released steps it had. Those after 0.0.5 added none. */
export const RELEASES: readonly (readonly [version: string, steps: number])[] = [
  ["0.0.1", 4],
  ["0.0.2", 10],
  ["0.0.3", 12],
  ["0.0.4", 16],
  ["0.0.5", 17],
  ["0.0.6", 17],
  ["0.0.7", 17],
  ["0.0.8", 17],
  ["0.0.9", 17],
];

/** When every start here says it applied its steps, so two databases compare equal. */
const AT = new Date("2026-12-01T00:00:00.000Z");

/** Runs `statement` as it was compiled, its `?`, `$1` or `@1` placeholders filled in. */
async function runReleased(db: Kysely<unknown>, statement: Released): Promise<void> {
  const text = typeof statement === "string" ? statement : statement.sql;
  const parameters = typeof statement === "string" ? [] : statement.parameters;
  const parts = text.split(/\?|\$\d+|@\d+/);
  await sql`${sql.join(
    parts.flatMap((part, i) => (i === 0 ? [sql.raw(part)] : [sql`${parameters[i - 1]}`, sql.raw(part)])),
    sql.raw(""),
  )}`.execute(db);
}

/** Brings an empty database to the schema `release` left, by the statements it ran. */
export async function installRelease(
  storage: TestStorage,
  kind: StorageKind,
  [version, count]: (typeof RELEASES)[number],
): Promise<void> {
  const steps = Object.fromEntries(
    Object.entries(RELEASED_STEPS[kind])
      .slice(0, count)
      .map(([name, statements]): [string, SchemaStep] => [
        name,
        {
          tag: "expand",
          up: async (db: Kysely<unknown>) => {
            for (const statement of statements) await runReleased(db, statement);
          },
        },
      ]),
  );
  // The first release kept no record of its own beside Kysely's.
  const asRun = SCHEMA_INFO_STEP in steps ? recordedSteps(steps, version, () => AT) : steps;
  const db = new Kysely<unknown>({
    dialect: await dialectFor(storage.storage, { env: storage.env }),
  });
  try {
    const { error } = await new Migrator({
      db,
      provider: { getMigrations: () => Promise.resolve(asRun) },
    }).migrateToLatest();
    if (error !== undefined) throw error;
  } finally {
    await db.destroy();
  }
}

/** The columns of `messages` and `deliveries` every release has. */
interface FirstTables {
  messages: {
    channel: string;
    received_at: string;
    body: Uint8Array;
    status: string;
    updated_at: string;
    idempotency_key: string | null;
    generation: number;
  };
  deliveries: {
    message_id: number;
    channel: string;
    destination: number;
    seq: number;
    body: Uint8Array;
    status: string;
    attempts: number;
    next_attempt_at: number;
    generation: number;
  };
}

/**
 * Rows both backfills have work in: messages of one channel under one idempotency key, the same key
 * in another channel, and messages that have ended and that have not, one of them replayed.
 */
export async function fillRelease(storage: TestStorage): Promise<void> {
  const db = new Kysely<FirstTables>({
    dialect: await dialectFor(storage.storage, { env: storage.env }),
  });
  const at = AT.toISOString();
  const body = Buffer.from("synthetic-body");
  const messages: readonly (readonly [string, string, string | null, number])[] = [
    ["adt", "transformed", "synthetic-key-1", 0],
    ["adt", "transformed", "synthetic-key-1", 0],
    ["lab", "filtered", "synthetic-key-1", 0],
    ["adt", "failed", null, 0],
    ["adt", "received", "synthetic-key-2", 0],
    ["lab", "transformed", "synthetic-key-3", 2],
  ];
  try {
    for (const [channel, status, key, generation] of messages) {
      await db
        .insertInto("messages")
        .values({
          channel,
          received_at: at,
          body,
          status,
          updated_at: at,
          idempotency_key: key,
          generation,
        })
        .execute();
    }
    // Message 1 is done, message 2 still has a delivery to make, message 6 ended on its replay.
    const deliveries: readonly (readonly [number, string, string, number])[] = [
      [1, "adt", "delivered", 0],
      [2, "adt", "pending", 0],
      [6, "lab", "pending", 1],
      [6, "lab", "delivered", 2],
    ];
    for (const [id, channel, status, generation] of deliveries) {
      await db
        .insertInto("deliveries")
        .values({
          message_id: id,
          channel,
          destination: 0,
          seq: 0,
          body,
          status,
          attempts: 1,
          next_attempt_at: 0,
          generation,
        })
        .execute();
    }
  } finally {
    await db.destroy();
  }
}

/**
 * Thrown in place of a statement's result, and by every statement after it: the process ended as the
 * first was done, so it sends no rollback and gives no lock back. Closing its connections does both.
 */
class CutOff extends Error {}

/** A statement that changes the database, as against one that reads it or takes a lock. */
const CHANGES = /^\s*(?:create|alter|drop|insert|update|delete)\b/i;

/**
 * `dialect`, calling `done` after each statement that changes the database, with what names it. Once
 * `done` returns true the process counts as ended: that statement and all after it throw.
 */
function watched(dialect: Dialect, done: (statement: string) => boolean): Dialect {
  let ended = false;
  const seen = new WeakSet<DatabaseConnection>();
  return {
    createAdapter: () => dialect.createAdapter(),
    createIntrospector: (db) => dialect.createIntrospector(db),
    createQueryCompiler: () => dialect.createQueryCompiler(),
    createDriver: (): Driver => {
      const driver = dialect.createDriver();
      const acquire = driver.acquireConnection.bind(driver);
      driver.acquireConnection = async (...args) => {
        const connection = await acquire(...args);
        if (seen.has(connection)) return connection;
        seen.add(connection);
        const execute = connection.executeQuery.bind(connection);
        connection.executeQuery = async <R>(query: CompiledQuery) => {
          if (ended) throw new CutOff();
          const result = await execute<R>(query);
          // The rows that record steps share one text, and their first value is the step's name.
          if (CHANGES.test(query.sql)) ended = done(`${query.sql} ${String(query.parameters[0])}`);
          if (ended) throw new CutOff();
          return result;
        };
        return connection;
      };
      return driver;
    },
  };
}

/**
 * Starts this version on the database, as `Store.open` brings its schema up, and cuts it off after
 * the first statement that changes the database and is not in `passed`, which it adds there.
 *
 * @returns The statement it was cut off after, or undefined when the start ran to its end.
 */
export async function cutOffStart(
  storage: TestStorage,
  kind: StorageKind,
  version: string,
  passed: Set<string>,
): Promise<string | undefined> {
  let last: string | undefined;
  const dialect = await dialectFor(storage.storage, { env: storage.env });
  const db = new Kysely<unknown>({
    dialect: watched(dialect, (statement) => {
      if (passed.has(statement)) return false;
      passed.add(statement);
      last = statement;
      return true;
    }),
  });
  try {
    const steps = recordedSteps(migrations(kind), version, () => AT);
    const { error } = await openSchema(db, kind, steps, version, "expand");
    if (error !== undefined) throw error;
    return undefined;
  } catch (error) {
    if (error instanceof CutOff) return last;
    throw error;
  } finally {
    await db.destroy();
  }
}

/** Starts this version on the database and lets it finish. */
export async function wholeStart(
  storage: TestStorage,
  kind: StorageKind,
  version: string,
): Promise<void> {
  const db = new Kysely<unknown>({
    dialect: await dialectFor(storage.storage, { env: storage.env }),
  });
  try {
    const steps = recordedSteps(migrations(kind), version, () => AT);
    const { error } = await openSchema(db, kind, steps, version, "expand");
    if (error !== undefined) throw error;
  } finally {
    await db.destroy();
  }
}

type Row = Readonly<Record<string, unknown>>;

/** Each kind's own account of its tables, columns, defaults, collations, keys and indexes. */
const SHAPE: Readonly<Record<StorageKind, (db: Kysely<unknown>) => Promise<readonly Row[]>>> = {
  sqlite: async (db) =>
    (
      await sql<Row>`select type, name, tbl_name, sql from sqlite_master order by type, name`.execute(
        db,
      )
    ).rows,
  postgres: async (db) => {
    const columns = await sql<Row>`select table_name, column_name, data_type, is_nullable,
      column_default, is_identity, identity_generation, collation_name
      from information_schema.columns where table_schema = current_schema()
      order by table_name, ordinal_position`.execute(db);
    const indexes = await sql<Row>`select tablename, indexdef from pg_indexes
      where schemaname = current_schema() order by indexname`.execute(db);
    const keys = await sql<Row>`select conrelid::regclass::text as on_table, conname,
      pg_get_constraintdef(oid) as def from pg_constraint
      where connamespace = current_schema()::regnamespace order by 1, 2`.execute(db);
    return [...columns.rows, ...indexes.rows, ...keys.rows];
  },
  mysql: async (db) => {
    const shape: Row[] = [];
    for (const name of await tableNames(db)) {
      const { rows } = await sql<Row>`show create table ${sql.table(name)}`.execute(db);
      // The next id is the data's, not the schema's.
      shape.push({ sql: String(rows[0]?.["Create Table"]).replace(/ AUTO_INCREMENT=\d+/, "") });
    }
    return shape;
  },
  sqlserver: async (db) => {
    const columns = await sql<Row>`select object_name(c.object_id) as on_table, c.name,
      type_name(c.user_type_id) as type, c.max_length, c.is_nullable, c.is_identity,
      c.collation_name, object_definition(c.default_object_id) as default_value
      from sys.columns c join sys.tables t on t.object_id = c.object_id
      order by 1, c.column_id`.execute(db);
    // The names SQL Server makes up for primary and foreign keys differ in every database.
    const indexes = await sql<Row>`select object_name(i.object_id) as on_table,
      case when i.is_primary_key = 1 then 'primary key' else i.name end as index_name,
      i.type_desc, i.is_unique, i.filter_definition, c.name, k.key_ordinal
      from sys.indexes i join sys.tables t on t.object_id = i.object_id
      join sys.index_columns k on k.object_id = i.object_id and k.index_id = i.index_id
      join sys.columns c on c.object_id = k.object_id and c.column_id = k.column_id
      order by 1, 2, k.key_ordinal`.execute(db);
    const keys = await sql<Row>`select object_name(parent_object_id) as on_table,
      col_name(parent_object_id, parent_column_id) as from_column,
      object_name(referenced_object_id) as to_table,
      col_name(referenced_object_id, referenced_column_id) as to_column
      from sys.foreign_key_columns order by 1, 2`.execute(db);
    return [...columns.rows, ...indexes.rows, ...keys.rows];
  },
};

async function tableNames(db: Kysely<unknown>): Promise<string[]> {
  const tables = await db.introspection.getTables({ withInternalKyselyTables: true });
  return tables.map((table) => table.name).sort();
}

/**
 * The database's whole schema and every row of it, as plain values. Left out: the time Kysely's
 * migrator writes beside each step's name, and, with `engines: false`, which version applied each.
 */
export async function snapshot(
  storage: TestStorage,
  kind: StorageKind,
  { engines = true }: { readonly engines?: boolean } = {},
): Promise<{ readonly shape: readonly Row[]; readonly data: Readonly<Record<string, unknown>> }> {
  const db = new Kysely<unknown>({
    dialect: await dialectFor(storage.storage, { env: storage.env }),
  });
  try {
    const data: Record<string, unknown> = {};
    for (const name of await tableNames(db)) {
      const { rows } = await sql<Row>`select * from ${sql.table(name)}`.execute(db);
      const left = new Set(name === "kysely_migration" ? ["timestamp"] : []);
      if (!engines) left.add("applied_by");
      data[name] = rows
        .map((row) =>
          JSON.stringify(Object.entries(row).filter(([column]) => !left.has(column))),
        )
        .sort();
    }
    return { shape: await SHAPE[kind](db), data };
  } finally {
    await db.destroy();
  }
}
