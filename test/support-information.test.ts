/**
 * What docs-content/collect-support-information.md tells a reader to send: every command on the page
 * is run on a project whose message, its file's name, and its error text carry the synthetic marker
 * TESTPATIENT, and whose key and token are known, and none of what they print, nor the engine's log,
 * holds the marker or a secret.
 */

import { readFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import { EXIT, run } from "../src/cli.js";
import { generateKey } from "../src/encryption/keys.js";
import { titled } from "./_helpers/docs-helpers.js";
import { ADT_A01, captureLogger, cleanUp, dropFile, makeProject } from "./_helpers/helpers.js";

afterEach(cleanUp);

const PAGE = "collect-support-information.md";
const TOKEN = "synthetic-health-token-0001";

/** Each `npx pathways` command of the page's script, with the file it writes. */
const COMMANDS = [
  ...titled(PAGE, "collect.sh").matchAll(/^npx pathways (.+?) >>? support\/(\S+)$/gm),
].map(([, args = "", file = ""]) => ({ argv: args.split(" "), file }));

describe("the support information", () => {
  it("is the version, the status, the nodes and the configuration", () => {
    expect(COMMANDS.map(({ file }) => file)).toEqual([
      "versions.txt",
      "status.json",
      "nodes.json",
      "configuration.json",
    ]);
  });

  it("holds no message content, error text, file name or secret, and neither does the log", async () => {
    const root = await makeProject({
      "test.key": `${generateKey()}\n`,
      "pathways.yaml":
        "encryption:\n  keys: [{ id: test, file: ./test.key }]\n  current: test\nhealth:\n  port: 9090\n  plaintext: true\n",
      "channels/adt/channel.yaml":
        "source:\n  file: { dir: ../../data/in, minAge: 0 }\ntransform: ./transform.ts\ndestinations:\n  - file: { dir: ../../data/out }\n  - file: { dir: ../../data/blocked/out }\n",
      // Fails on one message, with the patient's name in the error's own text.
      "channels/adt/transform.ts":
        'export default (msg: { get(path: string): string | undefined }) => {\n  if (msg.get("MSH.10") === "FAIL1") throw new Error("TESTPATIENT in the error text");\n  return msg;\n};\n',
      // A file where the second destination's folder should be, so its delivery is retried.
      "data/blocked": "",
    });
    const key = (await readFile(join(root, "test.key"), "utf8")).trim();
    const { logger, lines } = captureLogger();
    const cli = async (argv: readonly string[]): Promise<{ code: number; text: string }> => {
      let text = "";
      const code = await run([...argv, "-C", root], {
        out: (chunk) => (text += chunk),
        err: (chunk) => (text += chunk),
        logger,
        env: { PATHWAYS_HEALTH_TOKEN: TOKEN },
      });
      return { code, text };
    };

    await dropFile(join(root, "data/in/TESTPATIENT-1.hl7"), ADT_A01);
    await dropFile(join(root, "data/in/TESTPATIENT-2.hl7"), ADT_A01.replace("MSG00001", "FAIL1"));
    expect((await cli(["start", "--once"])).code).toBe(EXIT.ok);

    // The marker is there to be found: the stored message, printed as content, holds it.
    expect((await cli(["messages", "show", "1", "--content"])).text).toContain("TESTPATIENT");

    const collected: Record<string, string> = { "engine.log": lines.join("\n") };
    for (const { argv, file } of COMMANDS) {
      const { code, text } = await cli(argv);
      expect(code, file).toBe(EXIT.ok);
      collected[file] = text;
    }
    // They say something: a failed message, a retried delivery, and the configuration.
    expect(JSON.parse(collected["status.json"] ?? "")).toMatchObject({
      channels: { adt: { messages: { failed: 1 }, deliveries: { retrying: 1 } } },
    });
    expect(collected["engine.log"]).toContain("transform-failed");
    expect(collected["engine.log"]).toContain("delivery-retry");
    expect(collected["configuration.json"]).toContain("PATHWAYS_HEALTH_TOKEN");
    for (const [file, text] of Object.entries(collected)) {
      for (const planted of ["TESTPATIENT", "TEST000001", key, TOKEN]) {
        expect(text.includes(planted), `${file} holds a planted value`).toBe(false);
      }
    }
  });
});
