/**
 * The fences `scripts/example-pages.ts` writes for an example's files. A release runs every sample
 * that is not `no-run` against the packed tarball, installed alone, so a transform on a page that
 * imports a package the tarball does not bring (one only the example's own package.json installs)
 * must say so in its fence, or the release fails on it.
 */
import { readdirSync, readFileSync } from "node:fs";

import { describe, expect, it } from "vitest";

import { importsOutside, installedWithTarball } from "../../scripts/example-pages.js";

const installed = installedWithTarball(process.cwd());

describe("example page fences", () => {
  it("names the packages a file imports that the tarball does not bring", () => {
    const source = [
      'import { createHash } from "node:crypto";',
      'import type { Transform } from "@cosyte/pathways";',
      'import { toFhir } from "@cosyte/transform";',
      'import { serializeResource } from "@cosyte/fhir";',
      'import { helper } from "./helper.js";',
      'import { other } from "@cosyte/transform/other";',
    ].join("\n");
    expect(importsOutside(source, installed)).toEqual(["@cosyte/transform"]);
  });

  it("lets every runnable sample on an example page import only what the tarball brings", () => {
    const pages = readdirSync("docs-content").filter((file) => file.startsWith("example-"));
    expect(pages.length).toBeGreaterThan(0);
    for (const page of pages) {
      const text = readFileSync(`docs-content/${page}`, "utf8");
      for (const [, body = ""] of text.matchAll(/^```ts runnable[^\n]*\n([\s\S]*?)^```$/gm)) {
        expect(importsOutside(body, installed), page).toEqual([]);
      }
    }
  });
});
