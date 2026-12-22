import { configDefaults, type ViteUserConfig } from "vitest/config";

import shared from "./vitest.config.js";

const config = shared as ViteUserConfig;

/**
 * The Vitest run StrykerJS uses for mutation testing (`stryker.config.mjs`): the suite of
 * `vitest.config.ts` without the two files that read the repository around the code rather than
 * the code itself.
 *
 * StrykerJS copies the repository into a sandbox that is not a git checkout and whose
 * node_modules is a link to the real one. `test/examples.test.ts` lists each example's files with
 * git to compare its page, and `test/docs-content.test.ts` checks that the synth package it runs
 * is installed inside the repository, so both fail there before any mutant runs. What they prove
 * is proved by `pnpm test` on every pull request.
 */
const mutation: ViteUserConfig = {
  ...config,
  test: {
    ...config.test,
    exclude: [
      ...(config.test?.exclude ?? configDefaults.exclude),
      "test/docs-content.test.ts",
      "test/examples.test.ts",
    ],
  },
};

export default mutation;
