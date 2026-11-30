import { cosyteVitest } from "@cosyte/vitest-config";
import { configDefaults } from "vitest/config";

/**
 * Vitest config for `@cosyte/pathways` from the shared @cosyte/vitest-config standard, with the
 * coverage floor raised to what the suite reaches without a database server (the `databases` job
 * reaches more). A floor only rises. Add `src/<dir>` names to `coverageDirs` to gate each directory
 * on its own as well.
 */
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

export default cosyteVitest({
  coverageDirs: [],
  coverageThresholds: { lines: 99, branches: 99, functions: 100, statements: 99 },
  test: {
    globals: false,
    environment: "node",
    include: ["test/**/*.test.ts", "src/**/*.test.ts"],
    // Skipped on Windows: test/scripts/phi-scan.test.ts starts the scanner through
    // node_modules/.bin/tsx, which is a shell script there (the runnable link is tsx.cmd), so every
    // case fails to start. The reason lives here, not in that file: it holds the scanner's own
    // realistic test values, which a scan of the file by path refuses to let through, so it is
    // changed only with them. The scan itself runs on Windows CI too (`pnpm phi-scan` in verify).
    exclude: [
      ...configDefaults.exclude,
      ...(process.platform === "win32" ? ["test/scripts/phi-scan.test.ts"] : []),
    ],
    testTimeout: 10_000,
    hookTimeout: 10_000,
  },
});
