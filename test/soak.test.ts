// The engine under everything at once, on every database: see test/_helpers/soak.ts. A round here is
// short. The nightly run (.github/workflows/databases.yml) makes many, from a seed of its own;
// PATHWAYS_SOAK_ROUNDS and PATHWAYS_SOAK_SEED ask for the same here, and a failure names its seed.
import { afterAll, afterEach, describe, expect, it } from "vitest";

import { available, closeAdmins, dropDatabases, TEST_DATABASES } from "./_helpers/databases.js";
import { cleanUp } from "./_helpers/helpers.js";
import { broken, soak, type Taken } from "./_helpers/soak.js";

afterEach(async () => {
  await dropDatabases();
  await cleanUp();
});
afterAll(closeAdmins);

const whole = (name: string, otherwise: number): number => {
  const value = Number(process.env[name] ?? "") || otherwise;
  if (!Number.isSafeInteger(value) || value < 1) throw new Error(`${name} is not a whole number`);
  return value;
};
const ROUNDS = whole("PATHWAYS_SOAK_ROUNDS", 1);
const SEED = whole("PATHWAYS_SOAK_SEED", 1);
/** From each of the six senders. */
const messages = 40;

describe("what a round is held to", () => {
  const take = (number: number, messageId = number, resend = false): Taken => ({
    body: `ping/a/0000${String(number)}/2`,
    messageId,
    resend,
  });
  const sent = [1, 2].map((number) => take(number).body);
  const others = {
    "pong-0": [1, 2].flatMap((number) => {
      const { body } = take(number);
      return [
        { body, messageId: number, resend: false },
        { body: `${body.slice(0, -1)}0`, messageId: number + 10, resend: false },
      ];
    }),
    "pang-0": [1, 2].map((number) => ({
      body: `${take(number).body.slice(0, -1)}1`,
      messageId: number,
      resend: false,
    })),
  };
  const judge = (...taken: Taken[]): string[] =>
    broken({ sent, taken: { ...others, "ping-0": taken } });

  it("is every message, in order, and one sent again flagged", () => {
    expect(judge(take(1), take(2))).toEqual([]);
    expect(judge(take(1), take(1, 1, true), take(2))).toEqual([]);
  });

  it("finds a message lost, repeated, stored twice, out of order or astray", () => {
    expect(judge(take(1))).toEqual(["ping-0: ping/a/00002/2 never came"]);
    expect(judge(take(1), take(1), take(2))).toEqual([
      "ping-0: ping/a/00001/2 was sent again unflagged",
    ]);
    expect(judge(take(1), take(1, 7, true), take(2))).toEqual([
      "ping-0: ping/a/00001/2 was stored twice",
    ]);
    expect(judge(take(2), take(1))).toEqual(["ping-0: ping/a/00001/2 came after 00002"]);
    expect(judge(take(1), take(2), take(3))).toEqual(["ping-0: ping/a/00003/2 is not its own"]);
  });
});

for (const database of TEST_DATABASES) {
  describe.skipIf(!available(database))(
    `the engine under everything at once on ${database.label}`,
    () => {
      for (let seed = SEED; seed < SEED + ROUNDS; seed += 1) {
        it(`loses, repeats and reorders nothing, from seed ${String(seed)}`, async () => {
          const round = await soak(database, seed, { messages, disturbances: 24 });
          expect(broken(round)).toEqual([]);
        expect(round.sent).toHaveLength(messages * 6);
        // A round in which little went wrong proves little.
        expect(round.did["send-failed"]).toBeGreaterThan(messages / 5);
        expect(Object.keys(round.did).length).toBeGreaterThanOrEqual(6);
      }, 120_000);
      }
    },
  );
}
