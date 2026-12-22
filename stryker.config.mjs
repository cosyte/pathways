import { cosyteStryker } from "@cosyte/vitest-config/stryker";

// Mutation testing for @cosyte/pathways, on the shared StrykerJS config: per-test coverage, static
// mutants ignored, the JSON report at reports/mutation/mutation.json, and no score threshold of its
// own (quality-floor.json decides).
//
//   pnpm mutate:full                           every source file; its score is the floor's
//   pnpm mutate changed --base origin/main     only the lines a change touched
//   pnpm quality:mutation [--base origin/main] the score against quality-floor.json
//
// The files mutated are the shared default: every `.ts` file under `src/` but declarations and
// barrels.
export default cosyteStryker({
  // The suite without the files that read the repository around the code (see that file).
  vitestConfig: "vitest.mutation.config.ts",
  stryker: {
    // A mutant times out when a test takes longer than timeoutFactor times its first, unmutated run
    // plus timeoutMS. Many of the engine's tests wait on timers, sockets and child processes, whose
    // time moves with the runner's load, so a wider margin than StrykerJS's defaults (1.5 and
    // 5,000 ms) lets a slow mutant that still finishes finish every time, and only a mutant that
    // never ends times out.
    timeoutFactor: 3,
    timeoutMS: 10_000,
    // The first run, the whole suite once with per-test coverage, takes over StrykerJS's default
    // 5 minutes here: many tests start an engine, a server or a child process.
    dryRunTimeoutMinutes: 30,
    // StrykerJS puts `// @ts-nocheck` atop every TypeScript file it copies, unless told which. The
    // starter in templates/ and the projects in examples/ are files the tests compare byte for
    // byte with the pages that show them, so only the files it mutates or runs are marked.
    disableTypeChecks: "{src,test}/**/*.{ts,mts,cts}",
  },
});
