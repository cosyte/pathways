// The restore drill: a real `pathways start` stores and delivers messages, the store is backed up
// while it runs, it takes more messages in, the process is killed and its store lost, and the store
// is restored. Every backup, restore and counter command is read from the page
// docs-content/back-up-and-restore.md and run as it stands there, so a step the page gets wrong
// fails here. The drill runs twice on each database: by the page, and with the step that moves the
// id counters left out, which must show the harm the page says that step prevents.
//
// The SQLite commands run in the project on this machine. A server's run inside its own container,
// which holds the client tools of its version: PATHWAYS_TEST_CONTAINERS names it, as
// `postgres=<container>`, comma separated, beside the server's URL.
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { readdir, readFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";

import { pino } from "pino";
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { generateKey } from "../src/encryption/keys.js";
import { loadProject } from "../src/config/load.js";
import { openStore, startingKeys } from "../src/storage/open.js";
import {
  available,
  closeAdmins,
  dropDatabase,
  dropDatabases,
  leaseLapsed,
  requiredServers,
  TEST_DATABASES,
  testStorage,
  type TestDatabase,
  type TestStorage,
} from "./_helpers/databases.js";
import { titled } from "./_helpers/docs-helpers.js";
import { cleanUp, dropFileWhileRunning, makeProject } from "./_helpers/helpers.js";

const BIN = join(import.meta.dirname, "../src/bin/pathways.ts");
const PAGE = "back-up-and-restore.md";

const engines = new Set<ChildProcess>();
const receivers = new Set<Server>();

afterEach(async () => {
  for (const engine of engines) await kill(engine);
  for (const server of receivers) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
  receivers.clear();
  await dropDatabases();
  await cleanUp();
});
afterAll(closeAdmins);

/** The container that runs `database`'s server; undefined for SQLite, or when none is named. */
function containerOf(database: TestDatabase): string | undefined {
  const pairs = (process.env["PATHWAYS_TEST_CONTAINERS"] ?? "").split(",");
  const named = pairs.find((pair) => pair.startsWith(`${database.label}=`));
  return named?.slice(database.label.length + 1) || undefined;
}

/**
 * Whether the drill can run on `database` here. A server also needs its container named: a run that
 * must reach the server fails without it, so the drill can never pass by not running.
 */
function drillable(database: TestDatabase): boolean {
  if (!available(database)) return false;
  // The page's commands are for a POSIX shell with the sqlite3 command, which Windows has not.
  if (database.kind === "sqlite") return process.platform !== "win32";
  if (containerOf(database) !== undefined) return true;
  if (requiredServers().includes(database.label)) {
    throw new Error(`${database.label} must run here, and PATHWAYS_TEST_CONTAINERS lacks it`);
  }
  return false;
}

/** What each server's client tools need to find the server, as a reader's own login would be. */
const CLIENT_SETUP: Readonly<Record<TestDatabase["kind"], string>> = {
  sqlite: "",
  postgres: "",
  // MariaDB's image has the same tools under its own names only.
  mysql: `export HOME="$(mktemp -d)"
printf '[client]\\nhost=127.0.0.1\\nuser=%s\\npassword=%s\\n' "$DB_USER" "$DB_PASSWORD" > "$HOME/.my.cnf"
if command -v mariadb > /dev/null; then
  mysql() { mariadb "$@"; }
  mysqldump() { mariadb-dump "$@"; }
fi
`,
  // The test server's certificate is its own, so -C trusts it.
  sqlserver: `export SQLCMDSERVER=127.0.0.1 SQLCMDUSER="$DB_USER" SQLCMDPASSWORD="$DB_PASSWORD"
sqlcmd() { /opt/mssql-tools18/bin/sqlcmd -C "$@"; }
`,
};

/** The name of a server's database; empty for SQLite. */
function nameOf({ url }: TestStorage): string {
  return url === undefined ? "" : new URL(url).pathname.slice(1);
}

/** One database the page's commands are run on: the project's folder, and a server's URL. */
interface Target {
  readonly database: TestDatabase;
  readonly root: string;
  readonly url: string | undefined;
}

/** Runs the page's block titled `title` on `target`, stopping at the first command that fails. */
function follow(title: string, target: Target, extra: Record<string, string>): string {
  const { database, root, url } = target;
  const script = `set -euo pipefail\n${CLIENT_SETUP[database.kind]}${titled(PAGE, title)}\n`;
  const env = { ...extra };
  if (url !== undefined) {
    const inside = new URL(url);
    env["DB_USER"] = decodeURIComponent(inside.username);
    env["DB_PASSWORD"] = decodeURIComponent(inside.password);
    env["PATHWAYS_DB"] = inside.pathname.slice(1);
    // Inside its container the server listens on its own port, whatever the host maps it to.
    inside.port = "";
    env["PATHWAYS_DATABASE_URL"] = inside.href;
  }
  const container = containerOf(database);
  const [command, args] =
    container === undefined
      ? ["bash", ["-c", script]]
      : [
          "docker",
          [
            "exec",
            ...Object.keys(env).flatMap((name) => ["-e", name]),
            container,
            "bash",
            "-c",
            script,
          ],
        ];
  const ended = spawnSync(command, args, {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, ...env },
    timeout: 60_000,
  });
  if (ended.status !== 0) {
    throw new Error(`${title} exited ${String(ended.status)}: ${ended.stdout}${ended.stderr}`);
  }
  return ended.stdout;
}

/** What the receiver was sent and did not take, since it had a body under that key already. */
interface Dropped {
  readonly key: string;
  readonly body: string;
  readonly resend: string | undefined;
}

/**
 * An HTTP receiver that keeps the key of each body it took and drops a second one under the same
 * key, as our delivery page tells a receiver to. While `open` is false it answers 503.
 */
interface Receiver {
  open: boolean;
  readonly port: number;
  readonly taken: Map<string, string>;
  readonly dropped: Dropped[];
}

async function receiver(): Promise<Receiver> {
  const taken = new Map<string, string>();
  const dropped: Dropped[] = [];
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      if (!state.open) {
        response.writeHead(503).end();
        return;
      }
      const key = String(request.headers["idempotency-key"]);
      const body = Buffer.concat(chunks).toString();
      if (taken.has(key)) {
        dropped.push({ key, body, resend: request.headers["x-resend"]?.toString() });
      } else taken.set(key, body);
      response.writeHead(200).end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  receivers.add(server);
  const state = { open: true, port: (server.address() as AddressInfo).port, taken, dropped };
  return state;
}

/** Starts `pathways start` on the project, reading its database URL from `storage`. */
function start(root: string, storage: TestStorage): ChildProcess {
  const engine = spawn(process.execPath, ["--import", "tsx", BIN, "start", "-C", root], {
    stdio: ["ignore", "ignore", "pipe"],
    env: {
      ...process.env,
      NODE_NO_WARNINGS: "1",
      ...(storage.url === undefined ? {} : { PATHWAYS_DATABASE_URL: storage.url }),
    },
  });
  engines.add(engine);
  // An engine that stops by itself says why on stderr, so the test that waits on it shows it.
  engine.stderr?.pipe(process.stderr, { end: false });
  return engine;
}

/** Ends an engine as a lost machine does: SIGKILL, with no drain. */
async function kill(engine: ChildProcess): Promise<void> {
  engines.delete(engine);
  if (engine.exitCode !== null || engine.signalCode !== null) return;
  const gone = new Promise((resolve) => engine.once("exit", resolve));
  engine.kill("SIGKILL");
  await gone;
}

/** Waits until `done`, or fails naming `what`. */
async function until(what: string, done: () => boolean | Promise<boolean>): Promise<void> {
  for (const started = Date.now(); Date.now() - started < 30_000;) {
    if (await done()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`waited 30 s: ${what}`);
}

const note = (n: number): string => `synthetic note ${String(n)}`;

/** The messages the project's store holds, read through its keys, as their bodies by id. */
async function storedBodies(root: string, storage: TestStorage): Promise<Map<number, string>> {
  const project = await loadProject(root);
  const env = storage.url === undefined ? {} : { PATHWAYS_DATABASE_URL: storage.url };
  const context = { env, logger: pino({ level: "silent" }) };
  const store = await openStore(project, {
    ...context,
    keys: await startingKeys(project, context),
  });
  try {
    const { items } = await store.listMessages({ limit: 100 });
    const bodies = new Map<number, string>();
    for (const { id } of items) {
      bodies.set(id, Buffer.from((await store.messageBody(id)) ?? []).toString());
    }
    return bodies;
  } finally {
    await store.close();
  }
}

/** What the drill leaves: the files and the receiver before the loss and after the restore. */
interface Outcome {
  readonly before: ReadonlyMap<string, string>;
  readonly after: ReadonlyMap<string, string>;
  readonly lab: Receiver;
  /** The bodies the restored store holds, by message id. */
  readonly stored: ReadonlyMap<number, string>;
}

/**
 * The drill. Notes 1 and 2 are stored and delivered; note 3 is stored, written as a file, and
 * waiting for the receiver when the backup is taken; note 3 is then delivered and notes 4 and 5 are
 * stored and delivered after it; the engine is killed and its store lost and restored; note 6 is
 * the first new message.
 */
async function drill(database: TestDatabase, moveIds: boolean): Promise<Outcome> {
  const lab = await receiver();
  const root = await makeProject({
    "test.key": `${generateKey()}\n`,
    "pathways.yaml":
      "encryption:\n  keys: [{ id: test, file: ./test.key }]\n  current: test\n" +
      "lease:\n  ttl: 3s\ndefaults:\n  pollInterval: 100ms\n" +
      (database.kind === "sqlite" ? "" : `storage:\n  ${database.kind}: { plaintext: true }\n`),
    "channels/notes/transform.ts": "export default (text: string): string => text;\n",
    "channels/notes/channel.yaml": `format: text
source:
  file: { dir: ../../data/in, minAge: 0 }
transform: ./transform.ts
retry: { first: 5s, max: 5s }
destinations:
  - file: { dir: ../../data/out }
  - http:
      url: http://127.0.0.1:${String(lab.port)}/notes
      plaintext: true
      allowNetworks: [127.0.0.1]
      idempotencyHeader: Idempotency-Key
      resendHeader: X-Resend
`,
  });
  const out = join(root, "data/out");
  const files = async (): Promise<Map<string, string>> => {
    const names = (await readdir(out).catch(() => [])).filter((name) => !name.startsWith("."));
    return new Map(
      await Promise.all(
        names.map(async (name) => [name, await readFile(join(out, name), "utf8")] as const),
      ),
    );
  };
  const drop = (n: number): Promise<void> =>
    dropFileWhileRunning(join(root, `data/in/note-${String(n)}.txt`), note(n));
  const written = async (n: number): Promise<boolean> =>
    [...(await files()).values()].includes(note(n));
  const received = (n: number): boolean =>
    [...lab.taken.values(), ...lab.dropped.map(({ body }) => body)].includes(note(n));

  const lost = await testStorage(database, join(root, ".pathways/pathways.db"));
  const engine = start(root, lost);
  for (const n of [1, 2]) {
    await drop(n);
    await until(`note ${String(n)} is delivered`, async () => (await written(n)) && received(n));
  }
  lab.open = false;
  await drop(3);
  await until("note 3 waits for the receiver", async () => {
    if (!(await written(3))) return false;
    const store = await lost.open();
    try {
      return (await store.deliveries(3)).some(({ status, attempts }) => {
        return status === "pending" && attempts === 1;
      });
    } finally {
      await store.close();
    }
  });

  // The backup, while the engine runs.
  const backup = lost.url === undefined ? join(root, "backup.db") : `/tmp/${nameOf(lost)}.backup`;
  const live: Target = { database, root, url: lost.url };
  follow(`back-up-${database.kind}.sh`, live, { BACKUP: backup });

  lab.open = true;
  for (const n of [4, 5]) {
    await drop(n);
    await until(`note ${String(n)} is delivered`, async () => (await written(n)) && received(n));
  }
  const before = await files();

  // The loss. On SQLite the killed engine's files stay, its write-ahead log among them.
  await kill(engine);
  let restored = lost;
  const lostName = nameOf(lost);
  if (database.kind === "sqlite") follow("set-aside-sqlite.sh", live, {});
  else {
    await dropDatabase(database, lostName);
    restored = await testStorage(database, "");
    // RESTORE makes the database itself, and refuses one that is there.
    if (database.kind === "sqlserver") await dropDatabase(database, nameOf(restored));
  }
  const target: Target = { database, root, url: restored.url };
  if (database.kind === "sqlserver") {
    // The names a reader takes from the list are the ones the restore is given.
    const listed = follow("list-files-sqlserver.sh", target, { BACKUP: backup });
    expect(listed).toMatch(new RegExp(`^${lostName} .*\\n${lostName}_log `, "m"));
  }
  follow(`restore-${database.kind}.sh`, target, {
    BACKUP: backup,
    DATA_FILE: lostName,
    LOG_FILE: `${lostName}_log`,
  });
  if (moveIds) follow(`move-ids-${database.kind}.sh`, target, {});
  await leaseLapsed(() => restored.open());

  await drop(6);
  const again = start(root, restored);
  await until("note 6 is delivered", async () => (await written(6)) && received(6));
  await until("note 3 is sent again", () => lab.dropped.some(({ body }) => body === note(3)));
  await kill(again);

  return { before, after: await files(), lab, stored: await storedBodies(root, restored) };
}

/** The files the engine wrote before the loss, by the ids it gave each note. */
const WRITTEN = [1, 2, 3, 4, 5].map((n) => [`${String(n)}-1.txt`, note(n)] as const);

for (const database of TEST_DATABASES) {
  describe.skipIf(!drillable(database))(`A store lost and restored on ${database.label}`, () => {
    it("reuses no id, overwrites no file and loses nothing stored before the backup", async () => {
      const started = Date.now();
      const { before, after, lab, stored } = await drill(database, true);
      expect(new Map([...before].sort())).toEqual(new Map(WRITTEN));

      // Every file from before the loss is as it was, and the new message has one of its own.
      expect(new Map([...after].filter(([name]) => before.has(name)).sort())).toEqual(
        new Map(WRITTEN),
      );
      const added = [...after].filter(([name]) => !before.has(name));
      expect(added.map(([, body]) => body)).toEqual([note(6)]);

      // Its id is above every id used, and no higher than the clock, so the next restore, of this
      // backup or a later one, starts above it too.
      const id = Number(added[0]?.[0].split("-")[0]);
      expect(id).toBeGreaterThan(Math.floor(started / 1000) * 1000);
      expect(id).toBeLessThanOrEqual(Date.now());

      // The store holds what was acknowledged before the backup, readable, and the new message.
      expect([...stored].sort(([a], [b]) => a - b)).toEqual([
        [1, note(1)],
        [2, note(2)],
        [3, note(3)],
        [id, note(6)],
      ]);

      // The receiver took all six notes. It dropped only the copy of note 3, which was waiting when
      // the backup was taken and went out again, under its own key and with no resend flag.
      expect([...lab.taken.values()].sort()).toEqual([1, 2, 3, 4, 5, 6].map(note));
      expect(lab.dropped).toEqual([{ key: "3-0", body: note(3), resend: undefined }]);
    }, 120_000);

    it("reuses an id, overwrites a file and has a new message dropped when the ids are not moved", async () => {
      const { before, after, lab, stored } = await drill(database, false);
      expect(new Map([...before].sort())).toEqual(new Map(WRITTEN));
      const [reused] = [...stored].find(([, body]) => body === note(6)) ?? [];

      expect(reused).toBe(4);
      expect(after.get("4-1.txt")).toBe(note(6));
      expect([...after.values()]).not.toContain(note(4));
      expect([...lab.taken.values()]).not.toContain(note(6));
      expect(lab.dropped).toContainEqual({ key: "4-0", body: note(6), resend: undefined });
    }, 120_000);
  });
}
