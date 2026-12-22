// The fault points: a real `pathways` process stopped hard at a named step, as a power cut or an
// out-of-memory kill stops it, then started again. The child is started with
// PATHWAYS_TEST_FAULT_POINT naming the step; it says so on stderr and freezes there, with its
// connections and transactions open, and the test ends it with SIGKILL (TerminateProcess on
// Windows, which has no other way to end a process from outside; SIGTERM is never sent here). The
// database sees a dropped connection. After a restart no message is lost, each delivery is made at
// least once, and a clean restart after that sends nothing again.
//
// Each runs on SQLite and on each server whose URL is set; each test has a database of its own,
// and stops its own processes and closes its own stores before it ends.
import { spawn } from "node:child_process";
import { readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterAll, afterEach, describe, expect, it } from "vitest";

import { generateKey } from "../src/encryption/keys.js";
import {
  FAULT_POINT_ENV,
  FAULT_POINT_REACHED,
  FAULT_POINT_RESUME_ENV,
  FAULT_POINTS,
  faultPoints,
  type FaultPoint,
} from "../src/fault-points.js";
import type { Store } from "../src/storage/store.js";
import {
  available,
  closeAdmins,
  dropDatabases,
  leaseLapsed,
  requiredServers,
  TEST_DATABASES,
  testStorage,
  type TestDatabase,
  type TestStorage,
} from "./_helpers/databases.js";
import { cleanUp, dropFile, makeProject } from "./_helpers/helpers.js";

afterEach(async () => {
  await dropDatabases();
  await cleanUp();
});
afterAll(closeAdmins);

const BIN = join(import.meta.dirname, "../src/bin/pathways.ts");

describe("faultPoints", () => {
  it("is inert unless armed, and halts at the armed point's count-th call only", () => {
    const halted: FaultPoint[] = [];
    const halt = (point: FaultPoint): void => {
      halted.push(point);
    };
    for (const armed of [undefined, ""]) {
      const point = faultPoints(armed, halt);
      for (const name of FAULT_POINTS) point(name);
    }
    expect(halted).toEqual([]);

    const once = faultPoints("mid-requeue", halt);
    once("after-send-before-record");
    once("mid-requeue");
    once("mid-requeue");
    expect(halted).toEqual(["mid-requeue"]);

    const third = faultPoints("after-store-before-ack@3", halt);
    for (let i = 0; i < 5; i += 1) third("after-store-before-ack");
    expect(halted).toEqual(["mid-requeue", "after-store-before-ack"]);

    // Several, separated by commas, each at its own count.
    const two = faultPoints("before-claim-move,mid-move-back@2", halt);
    two("mid-move-back");
    two("before-claim-move");
    two("mid-move-back");
    two("before-claim-move");
    expect(halted.slice(2)).toEqual(["before-claim-move", "mid-move-back"]);
  });

  it("refuses a value that names no point, so a typo cannot pass by never stopping", () => {
    const halt = (): void => undefined;
    for (const armed of [
      "after-send",
      "mid-requeue@0",
      "mid-requeue@x",
      "mid-requeue@1@2",
      "mid-requeue,",
      "mid-requeue,after-send",
    ]) {
      expect(() => faultPoints(armed, halt)).toThrow(`${FAULT_POINT_ENV} names no fault point`);
    }
  });
});

describe("The servers a run must reach", () => {
  it("are every server with PATHWAYS_TEST_ALL_DATABASES, or those PATHWAYS_TEST_DATABASES lists", () => {
    expect(requiredServers({})).toEqual([]);
    expect(requiredServers({ PATHWAYS_TEST_ALL_DATABASES: "1" })).toEqual([
      "postgres",
      "mysql",
      "mariadb",
      "sqlserver",
    ]);
    expect(requiredServers({ PATHWAYS_TEST_DATABASES: " mariadb, sqlserver ," })).toEqual([
      "mariadb",
      "sqlserver",
    ]);
    expect(() => requiredServers({ PATHWAYS_TEST_DATABASES: "postgress" })).toThrow(
      "PATHWAYS_TEST_DATABASES names postgress",
    );
  });

  it("fail the run when one has no URL, and the rest are skipped", () => {
    const [sqlite, postgres, mysql] = TEST_DATABASES as [TestDatabase, TestDatabase, TestDatabase];
    const env = { PATHWAYS_TEST_DATABASES: "postgres" };
    expect(available(sqlite, env)).toBe(true);
    expect(available(mysql, env)).toBe(false);
    expect(() => available(postgres, env)).toThrow(
      "postgres must run here, and PATHWAYS_TEST_POSTGRES_URL is not set",
    );
    expect(available(postgres, { ...env, PATHWAYS_TEST_POSTGRES_URL: "postgres://x/y" })).toBe(
      true,
    );
  });
});

/**
 * A destination that appends each message it is handed to `options.log`, as a JSON line of its
 * name, the message's id and body, and its resend flag.
 */
const RECORDING_DESTINATION = `
import { appendFileSync } from "node:fs";
interface Outgoing { messageId: number; body: Uint8Array; resend?: { previousAttempts: number } }
export default (options: { log: string; name: string }) => ({
  deliver(message: Outgoing): Promise<void> {
    const sent = { to: options.name, id: message.messageId, body: new TextDecoder().decode(message.body), resend: message.resend ?? null };
    appendFileSync(options.log, JSON.stringify(sent) + "\\n");
    return Promise.resolve();
  },
});
`;

/** What the recording destination was handed. */
interface Sent {
  readonly to: string;
  readonly id: number;
  readonly body: string;
  readonly resend: { readonly previousAttempts: number } | null;
}

/** How many notes each test sends through, and the two destinations each goes to. */
const NOTES = 3;
const DESTINATIONS = ["a", "b"] as const;

interface Project {
  readonly root: string;
  readonly storage: TestStorage;
  /** The environment a child reads its database URL from. */
  readonly env: Record<string, string>;
  readonly sent: () => Promise<Sent[]>;
}

/** A project with one text channel to two recording destinations, stored on `database`. */
async function project(database: TestDatabase): Promise<Project> {
  const root = await makeProject({
    "test.key": `${generateKey()}\n`,
    "destination.ts": RECORDING_DESTINATION,
    "channels/notes/transform.ts": "export default (text: string): string => text;\n",
  });
  const log = join(root, "sent.jsonl");
  const storage = await testStorage(database, join(root, ".pathways/pathways.db"));
  // JSON's string is YAML's double-quoted one, so a Windows path keeps its backslashes.
  const block =
    storage.url === undefined
      ? ""
      : `storage:\n  ${database.kind}: { plaintext: true, pool: { max: 2 } }\n`;
  await writeFile(
    join(root, "pathways.yaml"),
    "encryption:\n  keys: [{ id: test, file: ./test.key }]\n  current: test\n" +
      "lease:\n  ttl: 3s\n" +
      block,
  );
  await writeFile(
    join(root, "channels/notes/channel.yaml"),
    "format: text\nsource:\n  file: { dir: ../../data/inbox, minAge: 0 }\n" +
      "transform: ./transform.ts\ndestinations:\n" +
      DESTINATIONS.map(
        (name) =>
          `  - name: ${name}\n    module: ../../destination.ts\n` +
          `    options: { log: ${JSON.stringify(log)}, name: ${name} }\n`,
      ).join(""),
  );
  for (let i = 1; i <= NOTES; i += 1) {
    await dropFile(join(root, `data/inbox/note-${String(i)}.txt`), `synthetic note ${String(i)}`);
  }
  const sent = async (): Promise<Sent[]> =>
    (await readFile(log, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Sent);
  return {
    root,
    storage,
    env: storage.url === undefined ? {} : { PATHWAYS_DATABASE_URL: storage.url },
    sent,
  };
}

interface Ended {
  readonly code: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly stderr: string;
}

/** Runs `pathways <args> -C root` to its end, as an operator does. */
function run(setup: Project, args: readonly string[]): Promise<Ended> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", BIN, ...args, "-C", setup.root], {
      stdio: ["ignore", "ignore", "pipe"],
      // tsx's loader draws a deprecation warning from Node 26; nothing else may reach stderr.
      env: { ...process.env, ...setup.env, NODE_NO_WARNINGS: "1" },
    });
    let stderr = "";
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    child.once("error", reject);
    child.once("exit", (code, signal) => resolve({ code, signal, stderr }));
  });
}

/**
 * Runs `pathways <args> -C root` with `armed` in PATHWAYS_TEST_FAULT_POINT, waits for it to reach
 * the point, and ends it there with SIGKILL, then waits for its engine lease to lapse (3s). Rejects
 * when it ends first, or takes over 30 seconds.
 */
async function killAt(setup: Project, args: readonly string[], armed: string): Promise<Ended> {
  const child = spawn(process.execPath, ["--import", "tsx", BIN, ...args, "-C", setup.root], {
    stdio: ["ignore", "ignore", "pipe"],
    env: { ...process.env, ...setup.env, NODE_NO_WARNINGS: "1", [FAULT_POINT_ENV]: armed },
  });
  let stderr = "";
  const exited = new Promise<Ended>((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal, stderr })),
  );
  const point = armed.split("@")[0] ?? armed;
  try {
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`the child did not reach ${point} in time`));
      }, 30_000);
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString();
        if (stderr.includes(`${FAULT_POINT_REACHED}${point}\n`)) {
          clearTimeout(timer);
          resolve();
        }
      });
      void exited.then(({ code }) => {
        clearTimeout(timer);
        reject(new Error(`the child ended (${String(code)}) before ${point}: ${stderr}`));
      });
    });
  } finally {
    // A hard stop, on every system: SIGKILL on Linux and macOS, TerminateProcess on Windows.
    child.kill("SIGKILL");
  }
  const ended = await exited;
  // The killed engine's lease stays held until it lapses; the restart that follows takes it then.
  await leaseLapsed(() => setup.storage.open());
  return ended;
}

/**
 * Ends a run cleanly with exit code 0 and nothing on stderr, or fails the test. `plaintextWarnings`
 * is how many of the operator commands' warning that storage runs without TLS stderr must hold, and
 * nothing else: one for `pathways replay` on a test server, which runs without TLS; none otherwise
 * (`pathways start` logs it to stdout, and SQLite has no connection to warn about).
 */
async function cleanly(ended: Promise<Ended>, plaintextWarnings = 0): Promise<void> {
  const { code, signal, stderr } = await ended;
  const warning =
    /^\{"level":40,"time":\d+,"pid":\d+,"hostname":"[^"]*","event":"plaintext","endpoint":"storage"\}$/;
  const lines = stderr.split("\n").filter(Boolean);
  expect({
    code,
    signal,
    lines: lines.map((line) => (warning.test(line) ? "warning" : line)),
  }).toEqual({
    code: 0,
    signal: null,
    lines: Array.from({ length: plaintextWarnings }, () => "warning"),
  });
}

/** Opens the project's database in this process, hands it to `read`, and closes it. */
async function inStore<T>(setup: Project, read: (store: Store) => Promise<T>): Promise<T> {
  const store = await setup.storage.open();
  try {
    return await read(store);
  } finally {
    await store.close();
  }
}

/**
 * Checks what a restart after a crash must leave: every note stored once and delivered to each
 * destination, nothing pending or failed, the inbox empty, and each delivery made at least once and
 * at most once unflagged, besides the `resent` ones an operator queued again; then that a clean
 * restart sends nothing again. Notes are told apart by body: a crash can leave a gap in the ids.
 */
async function recovered(setup: Project, resent = 0): Promise<void> {
  await inStore(setup, async (store) => {
    expect(await store.messageCounts("notes")).toEqual({
      received: 0,
      transformed: NOTES,
      filtered: 0,
      failed: 0,
      cleared: 0,
    });
    expect(await store.deliveryCounts("notes")).toEqual({
      pending: 0,
      delivered: (NOTES + resent) * DESTINATIONS.length,
      failed: 0,
      cleared: 0,
    });
  });
  const inbox = join(setup.root, "data/inbox");
  expect((await readdir(inbox)).filter((name) => !name.startsWith("."))).toEqual([]);
  expect(await readdir(join(inbox, ".claimed/notes"))).toEqual([]);

  const sent = await setup.sent();
  const notes = Array.from({ length: NOTES }, (_, i) => `synthetic note ${String(i + 1)}`);
  for (const to of DESTINATIONS) {
    const copies = sent.filter((s) => s.to === to);
    expect([...new Set(copies.map((s) => s.body))].sort()).toEqual(notes);
    expect(new Set(copies.map((s) => s.id)).size).toBe(NOTES);
    const unflagged = copies.filter((s) => s.resend === null);
    expect(unflagged.length).toBe(NOTES + resent);
  }

  // A clean restart finds nothing left to do.
  await cleanly(run(setup, ["start", "--once"]));
  expect(await setup.sent()).toEqual(sent);
}

for (const database of TEST_DATABASES) {
  describe.skipIf(!available(database))(
    `A process killed at a fault point on ${database.label}`,
    () => {
      it("after-store-before-ack: the restart reads the file again and stores it once", async () => {
        const setup = await project(database);
        const killed = await killAt(setup, ["start", "--once"], "after-store-before-ack@2");
        expect(killed.code === 0 && killed.signal === null).toBe(false);
        await inStore(setup, async (store) => {
          expect((await store.messageCounts("notes")).received).toBe(2);
        });
        // Every file was claimed before the first was stored; the second is stored and its file not
        // yet deleted, and the third is not stored.
        expect(await readdir(join(setup.root, "data/inbox/.claimed/notes"))).toHaveLength(2);

        await cleanly(run(setup, ["start", "--once"]));
        // Each note once to each destination: nothing stored twice, nothing sent twice.
        expect(await setup.sent()).toHaveLength(NOTES * DESTINATIONS.length);
        await recovered(setup);
      }, 120_000);

      it("after-transform-before-complete: the restart transforms the message again", async () => {
        const setup = await project(database);
        const killed = await killAt(
          setup,
          ["start", "--once"],
          "after-transform-before-complete@2",
        );
        expect(killed.code === 0 && killed.signal === null).toBe(false);
        await inStore(setup, async (store) => {
          expect(await store.messageCounts("notes")).toMatchObject({ received: 2, transformed: 1 });
          expect(await store.deliveryCounts("notes")).toMatchObject({ pending: 2, delivered: 0 });
        });
        expect(await setup.sent()).toEqual([]);

        await cleanly(run(setup, ["start", "--once"]));
        expect(await setup.sent()).toHaveLength(NOTES * DESTINATIONS.length);
        await recovered(setup);
      }, 120_000);

      it("after-send-before-record: the restart sends that delivery once more, flagged", async () => {
        const setup = await project(database);
        const killed = await killAt(setup, ["start", "--once"], "after-send-before-record@2");
        expect(killed.code === 0 && killed.signal === null).toBe(false);
        expect((await setup.sent()).map((s) => [s.to, s.id])).toEqual([
          ["a", 1],
          ["a", 2],
        ]);
        await inStore(setup, async (store) => {
          expect(await store.deliveryCounts("notes")).toMatchObject({ pending: 5, delivered: 1 });
        });

        await cleanly(run(setup, ["start", "--once"]));
        const sent = await setup.sent();
        expect(sent.filter((s) => s.to === "a").map((s) => [s.id, s.resend])).toEqual([
          [1, null],
          [2, null],
          [2, { previousAttempts: 1 }],
          [3, null],
        ]);
        expect(sent.filter((s) => s.to === "b").map((s) => [s.id, s.resend])).toEqual([
          [1, null],
          [2, null],
          [3, null],
        ]);
        await recovered(setup);
      }, 120_000);

      it("after-schema-change: the restart brings the half-made schema up, and loses nothing", async () => {
        const setup = await project(database);
        // The second of the five columns 0015-channel-links adds, on an empty database.
        await killAt(setup, ["start", "--once"], "after-schema-change@35");
        await cleanly(run(setup, ["start", "--once"]));
        await recovered(setup);
      }, 120_000);

      it("mid-requeue: the resend is rolled back whole, and the next one is recorded once", async () => {
        const setup = await project(database);
        await cleanly(run(setup, ["start", "--once"]));
        expect(await setup.sent()).toHaveLength(NOTES * DESTINATIONS.length);

        const killed = await killAt(setup, ["replay", "2", "--resend"], "mid-requeue");
        expect(killed.code === 0 && killed.signal === null).toBe(false);
        // Nothing of the transaction is kept: no new deliveries, no new generation, no audit entry.
        await inStore(setup, async (store) => {
          expect(await store.message(2)).toMatchObject({ generation: 0, status: "transformed" });
          expect(await store.deliveries(2)).toHaveLength(DESTINATIONS.length);
          expect(await store.deliveryCounts("notes")).toMatchObject({ pending: 0 });
          expect((await store.auditEntries({ action: "resend", limit: 10 })).items).toEqual([]);
        });

        // On a server, the one line on stderr is the warning that storage runs without TLS.
        await cleanly(
          run(setup, ["replay", "2", "--resend"]),
          setup.storage.url === undefined ? 0 : 1,
        );
        await inStore(setup, async (store) => {
          expect(await store.message(2)).toMatchObject({ generation: 1 });
          const entries = (await store.auditEntries({ action: "resend", limit: 10 })).items;
          expect(entries.map((e) => [e.messageId, e.outcome])).toEqual([[2, "ok"]]);
        });
        await cleanly(run(setup, ["start", "--once"]));
        const resent = (await setup.sent()).slice(NOTES * DESTINATIONS.length);
        expect(resent.map((s) => [s.to, s.id, s.resend])).toEqual([
          ["a", 2, null],
          ["b", 2, null],
        ]);
        await recovered(setup, 1);
      }, 120_000);
    },
  );
}

/**
 * `pathways <args> -C root` with `armed` in PATHWAYS_TEST_FAULT_POINT and `resume` named as the file
 * that lets a held point carry on: `reached` waits for the child to say it reached a point, and
 * `exited` for its end.
 */
function holdAt(setup: Project, args: readonly string[], armed: string, resume: string) {
  const child = spawn(process.execPath, ["--import", "tsx", BIN, ...args, "-C", setup.root], {
    stdio: ["ignore", "ignore", "pipe"],
    env: {
      ...process.env,
      ...setup.env,
      NODE_NO_WARNINGS: "1",
      [FAULT_POINT_ENV]: armed,
      [FAULT_POINT_RESUME_ENV]: resume,
    },
  });
  let stderr = "";
  const exited = new Promise<Ended>((resolve) =>
    child.once("exit", (code, signal) => resolve({ code, signal, stderr })),
  );
  const listeners = new Set<() => void>();
  child.stderr.on("data", (chunk: Buffer) => {
    stderr += chunk.toString();
    for (const listener of listeners) listener();
  });
  const reached = (point: FaultPoint): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      const check = (): void => {
        if (!stderr.includes(`${FAULT_POINT_REACHED}${point}\n`)) return;
        listeners.delete(check);
        resolve();
      };
      listeners.add(check);
      check();
      void exited.then(({ code }) => {
        reject(new Error(`the child ended (${String(code)}) before ${point}: ${stderr}`));
      });
    });
  return { child, exited, reached };
}

// A file the source moved that is not the one it checked goes to a held name in `.claimed/` before
// it is linked back where it came from. A process killed between the link and the removal of the
// held name leaves the file under two names, and only one of them is in a folder a pass reads.
describe("A file source killed while it moves a refused file back", () => {
  const sqlite = TEST_DATABASES.find((database) => database.kind === "sqlite");

  it("leaves it under one name a restart reads, and the restart stores it once", async () => {
    if (sqlite === undefined) throw new Error("the test databases have no SQLite");
    const setup = await project(sqlite);
    const inbox = join(setup.root, "data/inbox");
    const resume = join(setup.root, "resume");
    const held = holdAt(setup, ["start", "--once"], "before-claim-move,mid-move-back", resume);
    try {
      // Held after its last check of note-1.txt, the first by name: another file takes its place.
      await held.reached("before-claim-move");
      await dropFile(join(setup.root, "data/swap/note-1.txt"), "synthetic swapped note");
      await rename(join(inbox, "note-1.txt"), join(setup.root, "data/kept-note-1.txt"));
      await rename(join(setup.root, "data/swap/note-1.txt"), join(inbox, "note-1.txt"));
      await writeFile(resume, "");
      // The move takes the swapped file, which the check after it refuses: killed mid move back.
      await held.reached("mid-move-back");
    } finally {
      // A hard stop, on every system: SIGKILL on Linux and macOS, TerminateProcess on Windows.
      held.child.kill("SIGKILL");
    }
    const killed = await held.exited;
    expect(killed.code === 0 && killed.signal === null).toBe(false);
    const claimed = await readdir(join(inbox, ".claimed/notes"));
    const names = (await readdir(join(inbox, ".claimed"))).filter((n) => n.startsWith("refused-"));
    const heldText = await Promise.all(
      names.map((name) => readFile(join(inbox, ".claimed", name), "utf8")),
    );

    await leaseLapsed(() => setup.storage.open());
    await cleanly(run(setup, ["start", "--once"]));
    // The restart remembers no refusal: it takes the swapped file from the inbox, once.
    const bodies = (await setup.sent()).filter((s) => s.to === "a").map((s) => s.body);
    expect(bodies.sort()).toEqual([
      "synthetic note 2",
      "synthetic note 3",
      "synthetic swapped note",
    ]);
    // At the kill, nothing waited in the claim folder: the swapped file was back in the inbox, and
    // its second name held in .claimed/, where no pass reads.
    expect(claimed).toEqual([]);
    expect(heldText).toEqual(["synthetic swapped note"]);
    expect(await readFile(join(setup.root, "data/kept-note-1.txt"), "utf8")).toBe(
      "synthetic note 1",
    );
  }, 120_000);
});

describe("A channel that stores nothing, killed between its sends and its answer", () => {
  const sqlite = TEST_DATABASES.find((database) => database.kind === "sqlite") as TestDatabase;

  it("loses nothing the sender was answered for, and the restart sends the rest again", async () => {
    const setup = await project(sqlite);
    const log = join(setup.root, "sent.jsonl");
    await writeFile(
      join(setup.root, "channels/notes/channel.yaml"),
      "format: text\nstorage: { content: none }\n" +
        "source:\n  file: { dir: ../../data/inbox, errorDir: ../../data/error, minAge: 0 }\n" +
        "transform: ./transform.ts\ndestinations:\n" +
        DESTINATIONS.map(
          (name) =>
            `  - name: ${name}\n    module: ../../destination.ts\n` +
            `    options: { log: ${JSON.stringify(log)}, name: ${name} }\n`,
        ).join(""),
    );
    const notes = Array.from({ length: NOTES }, (_, i) => `synthetic note ${String(i + 1)}`);
    const killed = await killAt(setup, ["start", "--once"], "pass-sent-before-answer@2");
    expect(killed.code === 0 && killed.signal === null).toBe(false);
    // The second note reached both destinations, and its file was not deleted: the sender, here
    // the folder, was never answered for it. The first was answered for, and is gone.
    const before = await setup.sent();
    expect(before.map((s) => [s.to, s.body])).toEqual([
      ["a", notes[0]],
      ["b", notes[0]],
      ["a", notes[1]],
      ["b", notes[1]],
    ]);
    const inbox = join(setup.root, "data/inbox");
    expect((await readdir(inbox)).filter((name) => !name.startsWith("."))).toEqual([]);
    expect(await readdir(join(inbox, ".claimed/notes"))).toHaveLength(2);

    await cleanly(run(setup, ["start", "--once"]));
    // The second note again, a duplicate from the source's own retry, then the third.
    const after = (await setup.sent()).slice(before.length);
    expect(after.map((s) => [s.to, s.body])).toEqual([
      ["a", notes[1]],
      ["b", notes[1]],
      ["a", notes[2]],
      ["b", notes[2]],
    ]);
    expect(await readdir(join(inbox, ".claimed/notes"))).toEqual([]);
    // Nothing was stored, by either run.
    await inStore(setup, async (store) => {
      expect(await store.messageCounts("notes")).toEqual({
        received: 0,
        transformed: 0,
        filtered: 0,
        failed: 0,
        cleared: 0,
      });
    });
  }, 120_000);
});
