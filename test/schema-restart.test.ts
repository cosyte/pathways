// A schema upgrade cut off and started again, on every database. MySQL and MariaDB commit each change
// to a table by itself, so a process that ends part way through a step leaves the part it made, with
// no record of the step; the next start carries on from there. PostgreSQL, SQL Server and SQLite take
// the whole run back. On each, the schema and the data end as an upgrade nobody stopped leaves them,
// and as every released version's own statements left them. Every row is synthetic.
import { join } from "node:path";

import { afterAll, afterEach, describe, expect, it } from "vitest";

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

afterEach(async () => {
  await dropDatabases();
  await cleanUp();
});
afterAll(closeAdmins);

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
    ])("cut off after each statement in turn, on %s, ends as one never stopped", async (_, prepare) => {
      const [stopped, whole] = [await fresh(), await fresh()];
      await prepare(stopped);
      await prepare(whole);

      // Each start gets one statement further than the last, on the same database.
      const passed = new Set<string>();
      while ((await cutOffStart(stopped, kind, ENGINE, passed)) !== undefined);
      await wholeStart(whole, kind, ENGINE);

      expect(passed.size).toBeGreaterThan(50);
      expect(await snapshot(stopped, kind)).toEqual(await snapshot(whole, kind));
    });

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
  });
}
