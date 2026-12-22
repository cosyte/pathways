// A source acknowledges a message once SQLite has committed it, so a commit has to be on the disk,
// not only in the system's cache, when it returns. These read the settings that decide it from every
// connection Pathways itself opens, as the connection closes, and the folder flushes a new database
// needs.

import type * as fs from "node:fs/promises";
import { dirname, join } from "node:path";

import SqliteDatabase from "better-sqlite3";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";

import { EXIT, run } from "../src/cli.js";
import { generateKey } from "../src/encryption/keys.js";
import { StorageError, Store } from "../src/storage/store.js";
import {
  ADT_A01,
  captureLogger,
  cleanUp,
  dropFile,
  LAB_TRANSFORM,
  makeProject,
  usePlatform,
} from "./_helpers/helpers.js";

/** Each folder flushed, in order, and the error the next flush of one fails with, if any. */
const disk = vi.hoisted(() => ({
  flushed: [] as string[],
  failWith: undefined as string | undefined,
  onWindows: process.platform === "win32",
}));

// Notes each folder flushed. On Windows itself, which refuses to flush a folder, it is noted only.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof fs>();
  return {
    ...actual,
    open: async (...args: Parameters<typeof actual.open>) => {
      const handle = await actual.open(...args);
      if (!(await handle.stat()).isDirectory()) return handle;
      const sync = handle.sync.bind(handle);
      handle.sync = async () => {
        disk.flushed.push(String(args[0]));
        if (disk.failWith !== undefined) {
          throw Object.assign(new Error("synthetic"), { code: disk.failWith });
        }
        if (!disk.onWindows) await sync();
      };
      return handle;
    },
  };
});

afterEach(async () => {
  vi.restoreAllMocks();
  disk.flushed.length = 0;
  disk.failWith = undefined;
  await cleanUp();
});

/** What a connection does at each commit, and at each checkpoint. */
interface Settings {
  readonly journal: unknown;
  readonly synchronous: unknown;
  readonly fullfsync: unknown;
}

/** WAL, `synchronous = FULL` (2), and macOS's flush of the drive itself. */
const DURABLE: Settings = { journal: "wal", synchronous: 2, fullfsync: 1 };

/** The settings of every SQLite connection closed from now on, read just before it closes. */
function settingsAtClose(): Settings[] {
  const seen: Settings[] = [];
  // eslint-disable-next-line @typescript-eslint/unbound-method -- called on the connection, below
  const close = SqliteDatabase.prototype.close;
  vi.spyOn(SqliteDatabase.prototype, "close").mockImplementation(function (
    this: SqliteDatabase.Database,
  ) {
    const read = (name: string): unknown => this.pragma(name, { simple: true });
    seen.push({
      journal: read("journal_mode"),
      synchronous: read("synchronous"),
      fullfsync: read("fullfsync"),
    });
    return close.call(this);
  });
  return seen;
}

describe("a commit on SQLite", () => {
  it("is flushed to the disk before it returns, on a new file and on one opened again", async () => {
    const file = join(await makeProject({}), ".pathways", "pathways.db");
    const settings = settingsAtClose();
    for (let n = 0; n < 2; n++) {
      const store = await Store.open(file);
      await store.receive("adt", new TextEncoder().encode("synthetic"));
      await store.close();
    }
    expect(settings).toEqual([DURABLE, DURABLE]);
  });

  it("is flushed on every connection the command opens: a start, a migration, a rekey and its checkpoint", async () => {
    const root = await makeProject({
      "pathways.yaml":
        "encryption:\n  keys: [{ id: prod, env: PATHWAYS_SYNTHETIC_KEY }]\n  current: prod\n",
      "channels/adt/channel.yaml":
        "source:\n  file: { dir: ../../data/inbox, minAge: 0 }\ntransform: ./transform.ts\ndestinations:\n  - file: { dir: ../../data/outbox }\n",
      "channels/adt/transform.ts": LAB_TRANSFORM,
    });
    await dropFile(join(root, "data/inbox/1.hl7"), ADT_A01);
    const env = { PATHWAYS_SYNTHETIC_KEY: generateKey() };
    const settings = settingsAtClose();
    const connections: number[] = [];
    for (const argv of [["start", "--once"], ["migrate"], ["rekey"]]) {
      const before = settings.length;
      const { logger } = captureLogger();
      const io = { out: () => undefined, err: () => undefined, logger, env };
      expect(await run([...argv, "-C", root], io)).toBe(EXIT.ok);
      connections.push(settings.length - before);
    }
    // The rekey's second connection empties the write-ahead log.
    expect(connections).toEqual([1, 1, 2]);
    expect(settings).toEqual(settings.map(() => DURABLE));
  });
});

describe("the folders made for a new SQLite database", () => {
  it("are flushed to the disk, each by its name in the folder above it", async () => {
    onTestFinished(usePlatform("linux"));
    const root = await makeProject({});
    const file = join(root, "var", "lib", "pathways.db");
    await (await Store.open(file)).close();
    expect(disk.flushed).toEqual([join(root, "var"), root]);

    disk.flushed.length = 0;
    await (await Store.open(file)).close();
    expect(disk.flushed).toEqual([]);
  });

  it("are not flushed on Windows, which refuses to flush a folder", async () => {
    onTestFinished(usePlatform("win32"));
    const root = await makeProject({});
    await (await Store.open(join(root, "var", "pathways.db"))).close();
    expect(disk.flushed).toEqual([]);
  });

  it.each(["EACCES", "EINVAL"])(
    "do not stop the store from opening where the system will not flush a folder (%s)",
    async (code) => {
      onTestFinished(usePlatform("linux"));
      const file = join(await makeProject({}), "var", "pathways.db");
      disk.failWith = code;
      await (await Store.open(file)).close();
      expect(disk.flushed).toEqual([dirname(dirname(file))]);
    },
  );

  it("stop the store from opening when the disk fails the flush", async () => {
    onTestFinished(usePlatform("linux"));
    disk.failWith = "EIO";
    const opening = Store.open(join(await makeProject({}), "var", "pathways.db"));
    await expect(opening).rejects.toBeInstanceOf(StorageError);
    await expect(opening).rejects.toMatchObject({ reason: "open", code: "EIO" });
  });
});
