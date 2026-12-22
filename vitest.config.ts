import { readFileSync } from "node:fs";

import { cosyteVitest } from "@cosyte/vitest-config";
import { configDefaults } from "vitest/config";

import { partFiles, testPart } from "./test/_helpers/parts.js";

/** The coverage floor in `quality-floor.json`, for every metric. */
interface CoverageFloor {
  readonly lines: number;
  readonly branches: number;
  readonly functions: number;
  readonly statements: number;
}

// `quality-floor.json` is the one place the coverage numbers are written, at what the suite reaches
// without a database server (the `databases` job reaches more), so the gate here reads them rather
// than keeping a second copy that could disagree. A floor only rises (`pnpm quality:raise`).
const qualityFloor = JSON.parse(
  readFileSync(new URL("quality-floor.json", import.meta.url), "utf8"),
) as { readonly packages: { readonly ".": { readonly coverage: CoverageFloor } } };
const { lines, branches, functions, statements } = qualityFloor.packages["."].coverage;

// On a GitHub Actions Windows runner the system temp folder is on the OS disk, whose writes and
// flushes are several times slower than the work disk's and now and then stall for seconds. A test
// that makes SQLite files in its temp project (a store migrated step by step, an operator command
// on a fresh database) took 25 ms to 0.4 s there and, a few runs in twenty, over its 10 s limit.
// RUNNER_TEMP is on the work disk, so the tests' temp folders, and those of every process they
// start, go there. Anywhere else the system temp folder stays.
const runnerTemp = process.env["RUNNER_TEMP"];
if (process.platform === "win32" && runnerTemp !== undefined && runnerTemp !== "") {
  process.env["TEMP"] = runnerTemp;
  process.env["TMP"] = runnerTemp;
}

// CI's `databases` workflow runs the suite in two parts, named by PATHWAYS_TEST_PART; everywhere else
// the variable is unset and the whole suite runs. A part alone covers less than the whole, so the
// floor is not judged on it: the workflow's last job merges each server's part with the other one
// and judges the merged coverage here, at the same floor, with the variable unset.
const part = testPart(process.env);
const suite = partFiles(part);

/**
 * Vitest config for `@cosyte/pathways` from the shared @cosyte/vitest-config standard, gated at the
 * floor in `quality-floor.json`. Add `src/<dir>` names to `coverageDirs` to gate each directory on
 * its own as well.
 */
export default cosyteVitest({
  coverageDirs: [],
  coverageThresholds:
    part === undefined
      ? { lines, branches, functions, statements }
      : { lines: 0, branches: 0, functions: 0, statements: 0 },
  test: {
    globals: false,
    environment: "node",
    include: suite.include,
    // Skipped on Windows: test/scripts/phi-scan.test.ts starts the scanner through
    // node_modules/.bin/tsx, which is a shell script there (the runnable link is tsx.cmd), so every
    // case fails to start. The reason lives here, not in that file: it holds the scanner's own
    // realistic test values, which a scan of the file by path refuses to let through, so it is
    // changed only with them. The scan itself runs on Windows CI too (`pnpm phi-scan` in verify).
    exclude: [
      ...configDefaults.exclude,
      ...suite.exclude,
      ...(process.platform === "win32" ? ["test/scripts/phi-scan.test.ts"] : []),
    ],
    testTimeout: 10_000,
    hookTimeout: 10_000,
  },
});
