/**
 * The database permissions docs-content/read-the-audit-log.md gives for an audit log the engine can
 * add to and not change, tried as printed on each server: the owner makes the tables, and then a
 * login with those permissions alone runs the engine and every operator command, while the server
 * refuses it an update or a delete of an audit entry.
 */

import { randomBytes } from "node:crypto";
import { join } from "node:path";

import SqliteDatabase from "better-sqlite3";
import { Kysely, sql } from "kysely";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { EXIT, run } from "../src/cli.js";
import type { StorageKind } from "../src/config/schema.js";
import { generateKey } from "../src/encryption/keys.js";
import { dialectFor } from "../src/storage/dialects.js";
import { Store } from "../src/storage/store.js";
import {
  available,
  closeAdmins,
  dropDatabases,
  freshDatabase,
  SERVER_DATABASES,
  serverStorage,
  URL_ENV,
} from "./_helpers/databases.js";
import { titled } from "./_helpers/docs-helpers.js";
import { ADT_A01, captureLogger, cleanUp, dropFile, makeProject } from "./_helpers/helpers.js";

type ServerKind = Exclude<StorageKind, "sqlite">;

const PAGE = "read-the-audit-log.md";
const LOGIN = "pathways_engine";

afterEach(cleanUp);
afterAll(closeAdmins);

/** The statements of the page's block for `kind`, for the database and login of this test. */
function grants(kind: ServerKind, database: string, login: string): string[] {
  return titled(PAGE, `${kind}-grants.sql`)
    .replaceAll(LOGIN, login)
    .replaceAll("pathways.", `${database}.`)
    .split(/;\s*$/m)
    .map((statement) => statement.trim())
    .filter((statement) => statement !== "");
}

async function connect(kind: ServerKind, url: string): Promise<Kysely<unknown>> {
  return new Kysely({
    dialect: await dialectFor(serverStorage(kind), { env: { [URL_ENV]: url } }),
  });
}

/** Makes the login, with a throwaway password, and its user in the database `db` is connected to. */
async function createLogin(
  db: Kysely<unknown>,
  kind: ServerKind,
  login: string,
  password: string,
): Promise<void> {
  const statements = {
    postgres: [`CREATE ROLE ${login} LOGIN PASSWORD '${password}'`],
    mysql: [`CREATE USER '${login}'@'%' IDENTIFIED BY '${password}'`],
    sqlserver: [
      `CREATE LOGIN ${login} WITH PASSWORD = '${password}'`,
      `CREATE USER ${login} FOR LOGIN ${login}`,
    ],
  }[kind];
  for (const statement of statements) await sql.raw(statement).execute(db);
}

async function dropLogin(url: string, kind: ServerKind, login: string): Promise<void> {
  const db = await connect(kind, url);
  try {
    const statement = {
      postgres: `DROP ROLE IF EXISTS ${login}`,
      mysql: `DROP USER IF EXISTS '${login}'@'%'`,
      sqlserver: `IF SUSER_ID('${login}') IS NOT NULL DROP LOGIN ${login}`,
    }[kind];
    await sql.raw(statement).execute(db);
  } finally {
    await db.destroy();
  }
}

describe("the audit log's permissions on the page", () => {
  it("name every table on MySQL, and change or delete rights on none but the engine's own", async () => {
    const root = await makeProject({});
    const file = join(root, "tables.db");
    await (await Store.open(file)).close();
    const db = new SqliteDatabase(file, { readonly: true });
    const tables = db
      .prepare("select name from sqlite_master where type = 'table' and name not like 'sqlite_%'")
      .pluck()
      .all() as string[];
    db.close();
    const granted = new Map(
      grants("mysql", "pathways", LOGIN).map((statement) => {
        const [, rights = "", table = ""] =
          /^GRANT (.+) ON pathways\.(\w+) TO /.exec(statement) ?? [];
        return [table, rights];
      }),
    );
    // Only a migration takes the migrator's own lock table, and the owner runs those.
    expect([...granted.keys()].sort()).toEqual(
      tables.filter((name) => name !== "kysely_migration_lock").sort(),
    );
    expect(granted.get("audit_log")).toBe("SELECT, INSERT");
  });

  for (const database of SERVER_DATABASES) {
    const kind = database.kind as ServerKind;
    it.skipIf(!available(database))(
      `let the engine and the operators work, and change no entry, on ${database.label}`,
      async () => {
        const fresh = await freshDatabase(database);
        const name = new URL(fresh.url).pathname.slice(1);
        const login = `${LOGIN}_${randomBytes(4).toString("hex")}`;
        const password = `Pw-${randomBytes(12).toString("hex")}`;
        const url = new URL(fresh.url);
        url.username = login;
        url.password = password;

        const root = await makeProject({
          "test.key": `${generateKey()}\n`,
          "pathways.yaml": `storage:\n  ${kind}: { url: { env: ${URL_ENV} }, plaintext: true }\nencryption:\n  keys: [{ id: test, file: ./test.key }]\n  current: test\n`,
          "channels/adt/channel.yaml":
            "source:\n  file: { dir: ../../data/in, minAge: 0 }\ntransform: ./transform.ts\ndestinations:\n  - file: { dir: ../../data/out }\n",
          // The second message fails, so there is one to clear.
          "channels/adt/transform.ts":
            'export default (msg: { get(path: string): string | undefined }) => {\n  if (msg.get("MSH.10") === "FAIL1") throw new Error("synthetic");\n  return msg;\n};\n',
        });
        const cli = async (as: string, ...argv: string[]): Promise<string> => {
          let out = "";
          let err = "";
          const code = await run([...argv, "-C", root], {
            out: (text) => (out += text),
            err: (text) => (err += text),
            logger: captureLogger().logger,
            env: { [URL_ENV]: as },
          });
          expect(code, `${argv.join(" ")}: ${err}`).toBe(EXIT.ok);
          return out;
        };

        const owner = await connect(kind, fresh.url);
        const engine = await connect(kind, url.href);
        try {
          await cli(fresh.url, "migrate");
          await owner.connection().execute(async (db) => {
            await createLogin(db, kind, login, password);
            for (const statement of grants(kind, name, login)) await sql.raw(statement).execute(db);
          });

          await dropFile(join(root, "data/in/1.hl7"), ADT_A01);
          await dropFile(join(root, "data/in/2.hl7"), ADT_A01.replace("MSG00001", "FAIL1"));
          await cli(url.href, "start", "--once", "--no-migrate");
          const status = JSON.parse(await cli(url.href, "status", "--json")) as {
            channels: Record<string, { messages: Record<string, number> }>;
          };
          expect(status.channels["adt"]?.messages).toMatchObject({ transformed: 1, failed: 1 });
          await cli(url.href, "messages");
          await cli(url.href, "messages", "show", "1", "--content");
          await cli(url.href, "replay", "1");
          await cli(url.href, "clear", "2");
          await cli(url.href, "retention");
          await cli(url.href, "nodes");
          await cli(url.href, "rekey");

          const entries = async (): Promise<unknown[]> =>
            (await sql`select id, actor, action from audit_log order by id`.execute(owner)).rows;
          const before = await entries();
          const actions = before.map((row) => (row as { action: string }).action);
          for (const action of ["engine-start", "content-view", "replay", "clear", "retention"]) {
            expect(actions).toContain(action);
          }

          const refused =
            /permission denied|command denied|permission was denied|cannot find the object/i;
          for (const statement of [
            "update audit_log set actor = 'someone-else'",
            "delete from audit_log",
            "truncate table audit_log",
          ]) {
            await expect(sql.raw(statement).execute(engine), statement).rejects.toThrow(refused);
          }
          expect(await entries()).toEqual(before);
        } finally {
          await engine.destroy();
          await owner.destroy();
          await dropDatabases();
          await dropLogin(process.env[database.urlEnv ?? ""] ?? "", kind, login);
        }
      },
      60_000,
    );
  }
});
