// A schema upgrade cut off and started again, on every database. MySQL and MariaDB commit each change
// to a table by itself, so a process that ends part way through a step leaves the part it made, with
// no record of the step; the next start carries on from there. PostgreSQL, SQL Server and SQLite take
// the whole run back. On each, the schema and the data end as an upgrade nobody stopped leaves them,
// and as every released version's own statements left them. Every row is synthetic.
import { join } from "node:path";

import { Kysely, sql } from "kysely";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { changeOnce } from "../src/storage/change-once.js";
import { dialectFor } from "../src/storage/dialects.js";
import {
  available,
  closeAdmins,
  dropDatabases,
  TEST_DATABASES,
  testStorage,
  type TestStorage,
} from "./_helpers/databases.js";
import { cleanUp, makeProject } from "./_helpers/helpers.js";
import {
  cutOffStart,
  fillRelease,
  installRelease,
  RELEASES,
  snapshot,
  wholeStart,
} from "./_helpers/schema-restart.js";

const connections: Kysely<unknown>[] = [];

afterEach(async () => {
  await Promise.all(connections.splice(0).map((db) => db.destroy()));
  await dropDatabases();
  await cleanUp();
});
afterAll(closeAdmins);

/** A connection of the test's own to the database `storage` names. */
async function connect(storage: TestStorage): Promise<Kysely<unknown>> {
  const db = new Kysely<unknown>({
    dialect: await dialectFor(storage.storage, { env: storage.env }),
  });
  connections.push(db);
  return db;
}

/** The version the starts here record: any would do. */
const ENGINE = "9.9.9";
const [FIRST] = RELEASES as [(typeof RELEASES)[number]];
const LATEST = RELEASES.at(-1) as (typeof RELEASES)[number];

for (const database of TEST_DATABASES) {
  const { kind } = database;
  const timeout = kind === "sqlite" ? 30_000 : 180_000;
  describe.skipIf(!available(database))(`An upgrade on ${database.label}`, { timeout }, () => {
    async function fresh(): Promise<TestStorage> {
      return testStorage(database, join(await makeProject({}), "pathways.db"));
    }

    it.each([
      ["an empty database", (): Promise<void> => Promise.resolve()],
      [
        "a database of the first release",
        async (storage: TestStorage): Promise<void> => {
          await installRelease(storage, kind, FIRST);
          await fillRelease(storage);
        },
      ],
    ])(
      "cut off after each statement in turn, on %s, ends as one never stopped",
      async (_, prepare) => {
        const [stopped, whole] = [await fresh(), await fresh()];
        await prepare(stopped);
        await prepare(whole);

        // Each start gets one statement further than the last, on the same database.
        const passed = new Set<string>();
        while ((await cutOffStart(stopped, kind, ENGINE, passed)) !== undefined);
        await wholeStart(whole, kind, ENGINE);

        expect(passed.size).toBeGreaterThan(50);
        expect(await snapshot(stopped, kind)).toEqual(await snapshot(whole, kind));
      },
    );

    it("from each release, and a fresh install, has the schema the last release's own statements made", async () => {
      const released = await fresh();
      await installRelease(released, kind, LATEST);
      const { shape, data } = await snapshot(released, kind, { engines: false });

      const installed = await fresh();
      await wholeStart(installed, kind, ENGINE);
      expect(await snapshot(installed, kind, { engines: false })).toEqual({ shape, data });
      for (const release of RELEASES) {
        const upgraded = await fresh();
        await installRelease(upgraded, kind, release);
        await wholeStart(upgraded, kind, ENGINE);
        expect(await snapshot(upgraded, kind, { engines: false })).toEqual({ shape, data });
      }
    });

    it("makes each kind of change once, and refuses one it cannot check", async () => {
      const db = await connect(await fresh());
      const table = db.schema.createTable("synthetic").addColumn("id", "integer");
      const index = db.schema.createIndex("synthetic_by_id").on("synthetic").column("id");
      const added = db.schema.alterTable("synthetic").addColumn("extra", "integer");
      const dropped = db.schema.alterTable("synthetic").dropColumn("extra");
      for (const change of [table, index, added, dropped]) {
        for (let i = 0; i < 2; i += 1) await changeOnce(db, kind, change);
      }
      const tables = await db.introspection.getTables();
      expect(tables.map(({ name, columns }) => [name, columns.map((c) => c.name)])).toEqual([
        ["synthetic", ["id"]],
      ]);

      const unchecked = [
        db.schema.dropTable("synthetic"),
        db.schema.alterTable("synthetic").renameTo("other"),
        db.schema.alterTable("synthetic").renameColumn("id", "other"),
        db.schema.alterTable("synthetic").dropColumn("id").dropColumn("extra"),
        db.schema.createIndex("no_table"),
      ];
      for (const change of unchecked) {
        await expect(changeOnce(db, kind, change)).rejects.toThrow("cannot tell whether");
      }
    });

    it("refuses a table of the same name that is not its own, rather than take it over", async () => {
      for (const columns of [["id"], ["id", "extra", "third"], ["id", "third"]]) {
        const db = await connect(await fresh());
        let theirs = db.schema.createTable("synthetic");
        for (const column of columns) theirs = theirs.addColumn(column, "integer");
        await theirs.execute();
        const ours = db.schema
          .createTable("synthetic")
          .addColumn("id", "integer")
          .addColumn("extra", "integer");
        // The database's own refusal. Kysely's SQL Server driver may reject with a list of errors.
        const refused: unknown = await changeOnce(db, kind, ours).then(
          () => undefined,
          (error: unknown) => error,
        );
        expect(refused).toBeDefined();
      }
    });

    it.skipIf(kind !== "mysql")(
      "applies nothing while another engine holds the migration lock",
      async () => {
        const storage = await fresh();
        const holder = await connect(storage);
        const lock = sql`concat('pathways-schema-', md5(database()))`;
        await holder.connection().execute(async (connection) => {
          await sql`select get_lock(${lock}, 0)`.execute(connection);
          let done = false;
          const waiting = wholeStart(storage, kind, ENGINE).then(() => {
            done = true;
          });
          // Until the server shows the start waiting for the lock.
          for (let waits = 0; waits === 0;) {
            const { rows } = await sql<{ waits: number }>`select count(*) as waits
              from information_schema.processlist
              where db = database() and state = 'User lock'`.execute(connection);
            waits = Number(rows[0]?.waits);
          }
          expect(done).toBe(false);
          expect(await connection.introspection.getTables()).toEqual([]);
          await sql`select release_lock(${lock})`.execute(connection);
          await waiting;
        });
        const whole = await fresh();
        await wholeStart(whole, kind, ENGINE);
        expect(await snapshot(storage, kind)).toEqual(await snapshot(whole, kind));
      },
    );
  });
}
