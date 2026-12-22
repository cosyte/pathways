// Temporary: shows on a real SQL Server that a schema step whose statement takes longer than the
// driver's 15 seconds fails every time, and that a request with no limit of its own does not.
import { Kysely, sql } from "kysely";
import { afterAll, afterEach, expect, it } from "vitest";

import { dialectFor } from "../src/storage/dialects.js";
import { openSchema, recordedSteps, type SchemaStep } from "../src/storage/schema.js";
import { migrations } from "../src/storage/store.js";
import {
  available,
  closeAdmins,
  dropDatabases,
  freshDatabase,
  TEST_DATABASES,
  type TestDatabase,
} from "./_helpers/databases.js";

afterEach(dropDatabases);
afterAll(closeAdmins);

const server = TEST_DATABASES.find((database) => database.kind === "sqlserver") as TestDatabase;

it.skipIf(!available(server))(
  "a statement of 20 seconds in a schema step on SQL Server",
  { timeout: 120_000 },
  async () => {
    const { storage, env } = await freshDatabase(server);
    const slow: SchemaStep = {
      tag: "expand",
      up: async (db) => {
        await sql`waitfor delay '00:00:20'`.execute(db);
        await db.schema.createTable("slow_step").addColumn("id", "integer").execute();
      },
    };
    const steps = recordedSteps(
      { ...migrations("sqlserver"), "0090-slow": slow },
      "9.9.9",
      () => new Date(),
    );
    const attempt = async (unlimited: boolean): Promise<string> => {
      const dialect = await dialectFor(storage, {
        env,
        importDriver: async (name) => {
          const module = (await import(name)) as { default?: object };
          if (name !== "tedious" || !unlimited) return module;
          const tedious = await import("tedious");
          return {
            ...tedious.default,
            Request: class extends tedious.Request {
              constructor(...args: ConstructorParameters<typeof tedious.Request>) {
                super(...args);
                this.setTimeout(0);
              }
            },
          };
        },
      });
      const db = new Kysely<unknown>({ dialect });
      const started = Date.now();
      try {
        const { error, state } = await openSchema(db, "sqlserver", steps, "9.9.9", "expand");
        const each = (Array.isArray(error) ? error : [error]) as { code?: string }[];
        return `${String(Math.round((Date.now() - started) / 1000))}s code=${String(each[0]?.code)} pending=${String(state?.pending.length)}`;
      } finally {
        await db.destroy();
      }
    };
    const seen = [await attempt(false), await attempt(false), await attempt(true)];
    console.log("SCHEMA-TIME-LIMIT", seen);
    expect(seen[0]).toContain("ETIMEOUT");
    expect(seen[1]).toContain("ETIMEOUT");
    expect(seen[2]).toContain("pending=0");
  },
);
