// The list of test files CI runs once rather than once per database server (test/server-free.json),
// held to what makes that safe: a file on it reaches no server, and a file not on it runs in every
// server's job.
import { existsSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { available, TEST_DATABASES } from "./_helpers/databases.js";
import { partFiles, SERVER_FREE, testPart } from "./_helpers/parts.js";

const root = new URL("../", import.meta.url);

/** What a test file names to run on a server: each is an export of test/_helpers/databases.ts. */
const SERVER_HELPERS = ["available", "SERVER_DATABASES", "freshDatabase", "requiredServers"];

describe("the test files that run once", () => {
  it("are listed once each, in order, and exist", () => {
    expect(SERVER_FREE).toEqual([...new Set(SERVER_FREE)].sort());
    expect(SERVER_FREE.filter((file) => !existsSync(new URL(file, root)))).toEqual([]);
  });

  it("import nothing that reaches a server", () => {
    const reaching = SERVER_FREE.filter((file) => {
      if (file === "test/server-free.test.ts") return false;
      const text = readFileSync(new URL(file, root), "utf8");
      const imported =
        /import \{([^}]*)\} from "[^"]*_helpers\/databases\.js"/.exec(text)?.[1] ?? "";
      return SERVER_HELPERS.some((name) => new RegExp(`\\b${name}\\b`).test(imported));
    });
    expect(reaching).toEqual([]);
  });

  it("fail when they ask for a server", () => {
    const env = { PATHWAYS_TEST_PART: "server-free" };
    for (const database of TEST_DATABASES) {
      if (database.kind === "sqlite") expect(available(database, env)).toBe(true);
      else expect(() => available(database, env)).toThrow("take it out of test/server-free.json");
    }
  });
});

describe("the parts of the suite", () => {
  it("are the listed files, and every file but those", () => {
    const every = partFiles(undefined);
    expect(every).toEqual({ include: ["test/**/*.test.ts", "src/**/*.test.ts"], exclude: [] });
    expect(partFiles("server-free")).toEqual({ include: SERVER_FREE, exclude: [] });
    // A file nobody listed matches the globs and no exclusion.
    expect(partFiles("per-server")).toEqual({ include: every.include, exclude: SERVER_FREE });
  });

  it("are named by PATHWAYS_TEST_PART, and a name that is neither fails", () => {
    expect(testPart({})).toBeUndefined();
    expect(testPart({ PATHWAYS_TEST_PART: "" })).toBeUndefined();
    expect(testPart({ PATHWAYS_TEST_PART: "server-free" })).toBe("server-free");
    expect(testPart({ PATHWAYS_TEST_PART: "per-server" })).toBe("per-server");
    expect(() => testPart({ PATHWAYS_TEST_PART: "serverfree" })).toThrow("PATHWAYS_TEST_PART");
  });
});
