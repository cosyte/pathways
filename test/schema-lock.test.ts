// The lock MySQL and MariaDB steps run under, against a stand-in for the server that says when the
// lock is free: it is asked for again until it is, nothing runs without it, and it is given back.
// test/schema-restart.test.ts holds the real servers to it.
import {
  Kysely,
  MysqlAdapter,
  MysqlIntrospector,
  MysqlQueryCompiler,
  type DatabaseConnection,
} from "kysely";
import { describe, expect, it } from "vitest";

import { applySteps, type SchemaStep } from "../src/storage/schema.js";

/** A server that answers each request for the lock with the next of `answers`, and what it was sent. */
function server(answers: (number | null | undefined)[]): { db: Kysely<unknown>; sent: string[] } {
  const sent: string[] = [];
  const connection: DatabaseConnection = {
    executeQuery: ({ sql: text }) => {
      sent.push(text);
      const rows =
        text.includes("pathways-schema-") && text.includes("get_lock")
          ? [answers.shift()].flatMap((held) => (held === undefined ? [] : [{ held }]))
          : [];
      return Promise.resolve({ rows: rows as never[] });
    },
    streamQuery: () => {
      throw new Error("nothing here streams");
    },
  };
  const nothing = (): Promise<void> => Promise.resolve();
  const db = new Kysely<unknown>({
    dialect: {
      createAdapter: () => new MysqlAdapter(),
      createIntrospector: (kysely) => new MysqlIntrospector(kysely),
      createQueryCompiler: () => new MysqlQueryCompiler(),
      createDriver: () => ({
        init: nothing,
        acquireConnection: () => Promise.resolve(connection),
        beginTransaction: nothing,
        commitTransaction: nothing,
        rollbackTransaction: nothing,
        releaseConnection: nothing,
        destroy: nothing,
      }),
    },
  });
  return { db, sent };
}

const TAKE = "select get_lock(concat('pathways-schema-', md5(database())), 60) as held";
const GIVE_BACK = "select release_lock(concat('pathways-schema-', md5(database())))";

describe("the migration lock on MySQL and MariaDB", () => {
  it("is asked for until it is free, held while the steps run, and given back, even when one fails", async () => {
    const failure = new Error("synthetic failure");
    for (const outcome of [undefined, failure]) {
      const { db, sent } = server([0, 0, 1]);
      const step: SchemaStep = {
        tag: "expand",
        up: () => {
          sent.push("the step");
          return outcome === undefined ? Promise.resolve() : Promise.reject(outcome);
        },
      };
      expect(await applySteps(db, "mysql", { "0001-step": step }, [], ["0001-step"])).toBe(outcome);
      expect(sent.slice(0, 3)).toEqual([TAKE, TAKE, TAKE]);
      expect(sent.filter((text) => text === TAKE)).toHaveLength(3);
      expect(sent).toContain("the step");
      expect(sent.at(-1)).toBe(GIVE_BACK);
    }
  });

  it("applies nothing when the server cannot give it", async () => {
    for (const answer of [null, undefined]) {
      const { db, sent } = server([answer]);
      const error = await applySteps(db, "mysql", {}, [], []);
      expect((error as Error).message).toBe("the server could not give the migration lock");
      expect(sent).toEqual([TAKE]);
    }
  });
});
