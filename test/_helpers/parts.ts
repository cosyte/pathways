import { readFileSync } from "node:fs";

/**
 * The two parts CI's `databases` workflow runs the suite in. `server-free` is the files
 * `test/server-free.json` lists: they reach no database server, so they would do the same in every
 * server's job, and they run once. `per-server` is every other file, and runs once per server.
 *
 * The list names what runs once, never what runs per server, so a new test file that nobody listed
 * runs in every server's job.
 */
export type TestPart = "server-free" | "per-server";

/** The files `test/server-free.json` lists, by path from the repository's root. */
export const SERVER_FREE = JSON.parse(
  readFileSync(new URL("../server-free.json", import.meta.url), "utf8"),
) as readonly string[];

/** Every test file, as Vitest's `include` globs. */
const EVERY_FILE = ["test/**/*.test.ts", "src/**/*.test.ts"];

/**
 * The part `PATHWAYS_TEST_PART` names, or undefined for the whole suite when it is unset or empty.
 * Any other value fails the run, so a typo never passes by running the wrong files.
 */
export function testPart(env: NodeJS.ProcessEnv): TestPart | undefined {
  const part = env["PATHWAYS_TEST_PART"] ?? "";
  if (part === "") return undefined;
  if (part === "server-free" || part === "per-server") return part;
  throw new Error("PATHWAYS_TEST_PART is not server-free or per-server");
}

/** The `include` and `exclude` globs that select `part`, or the whole suite for undefined. */
export function partFiles(part: TestPart | undefined): { include: string[]; exclude: string[] } {
  return {
    include: part === "server-free" ? [...SERVER_FREE] : EVERY_FILE,
    exclude: part === "per-server" ? [...SERVER_FREE] : [],
  };
}
