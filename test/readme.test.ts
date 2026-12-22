// The README against the house skeleton every package README shares: the tile, the package name as
// its title, the tagline and four badges, the required sections in order with License last, and a
// link to the package's page on docs.cosyte.com. npm shows this file, so a reader arriving from npm,
// GitHub or the docs site finds the same page in the same order. `pnpm check:readme` runs the same
// check from the command line.
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { checkReadme } from "@cosyte/script-utils/readme";
import { describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..");

describe("the README", () => {
  it("follows the house skeleton", () => {
    const readme = readFileSync(join(ROOT, "README.md"), "utf8");
    const manifest = JSON.parse(readFileSync(join(ROOT, "package.json"), "utf8")) as Record<
      string,
      unknown
    >;
    expect(checkReadme(readme, manifest).map((f) => `${String(f.line)} [${f.rule}]`)).toEqual([]);
  });
});
