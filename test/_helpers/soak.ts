// The seeded soak: a real engine on a real store, with channels that hand messages to each other,
// while senders send and a disturber stops, pauses, halts and reloads channels, makes store calls
// fail, and restarts or kills the engine. Then everything runs dry, and what the receivers took is
// held to what the engine promises. Everything random is drawn from the seed, each part of the
// round from a generator of its own, so a seed asks for the same things each time; how they
// interleave is the machine's.
import { setTimeout as sleep } from "node:timers/promises";

import { loadProject } from "../../src/config/load.js";
import type {
  DestinationConnector,
  MessageSink,
  OutgoingMessage,
  SourceConnector,
} from "../../src/connectors/types.js";
import { Engine } from "../../src/engine/engine.js";
import type { MessageStore, Store } from "../../src/storage/store.js";
import { testStorage, type TestDatabase } from "./databases.js";
import { captureLogger, makeProject } from "./helpers.js";

/** A random number in [0, 1). */
type Random = () => number;

/** The generator for one part of a round: mulberry32, from the seed and the part's name. */
function randomFrom(seed: number, part: string): Random {
  let state = seed >>> 0;
  for (const byte of Buffer.from(part)) state = Math.imul(state ^ byte, 0x01000193) >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), state | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const below = (random: Random, limit: number): number => Math.floor(random() * limit);

const IN = "source:\n  file: { dir: ../../data/in }\n";
const ROUTED = (more = ""): string => `source:\n  channel: { routed: true${more} }\n`;
const out = (name: string): string =>
  `  - name: ${name}\n    file: { dir: ../../data/out }\n    timeout: 300ms\n`;
const OUT = out("one");
const channel = (source: string, destinations: string, rotate = ""): string =>
  `format: text\n${source}transform: ./transform.ts\n` +
  `retry: { first: 5ms, max: 40ms${rotate} }\ndestinations:\n${destinations}`;

const CTX = "{ route(name: string, body: string): void }";
/** Sends each message on, and routes it to `target` as well. */
const alsoTo = (target: string): string =>
  `export default (msg: string, ctx: ${CTX}) => {\n  ctx.route("${target}", msg);\n  return msg;\n};\n`;
/** The same while the message's last field, a count, is above 0, routed with one less. */
const bounceTo = (target: string): string =>
  `export default (msg: string, ctx: ${CTX}) => {\n` +
  `  const at = msg.lastIndexOf("/") + 1;\n  const left = Number(msg.slice(at));\n` +
  `  if (left > 0) ctx.route("${target}", msg.slice(0, at) + String(left - 1));\n  return msg;\n};\n`;

/**
 * `orders` has two receivers and hands each message to `shared`; `results` routes each to `shared`
 * from its transform, and its receiver has `rotate`; `shared` lets few wait, so it is often full.
 * `ping` starts messages that `pong` and `pang` hand back and forth.
 */
const PROJECT: Readonly<Record<string, string>> = {
  "pathways.yaml": "lease:\n  ttl: 1s\ndefaults:\n  pollInterval: 25ms\n",
  "channels/orders/channel.yaml": channel(IN, `${OUT}${out("two")}  - channel: { name: shared }\n`),
  "channels/orders/transform.ts": "export default (msg: string): string => msg;\n",
  "channels/results/channel.yaml": channel(IN, OUT, ", rotate: true"),
  "channels/results/transform.ts": alsoTo("shared"),
  "channels/shared/channel.yaml": channel(ROUTED(", maxPending: 3"), OUT),
  "channels/shared/transform.ts": "export default (msg: string): string => msg;\n",
  "channels/ping/channel.yaml": channel(IN, OUT),
  "channels/ping/transform.ts": alsoTo("pong"),
  "channels/pong/channel.yaml": channel(ROUTED(), OUT),
  "channels/pong/transform.ts": bounceTo("pang"),
  "channels/pang/channel.yaml": channel(ROUTED(), OUT),
  "channels/pang/transform.ts": bounceTo("pong"),
};
const CHANNELS = ["orders", "results", "shared", "ping", "pong", "pang"] as const;
const SENDERS = ["orders/a", "orders/b", "results/a", "results/b", "ping/a", "ping/b"] as const;
/** The one receiver whose channel lets later messages go ahead of one waiting for a retry. */
const UNORDERED = "results-0";

/** One message as a receiver took it. */
export interface Taken {
  readonly body: string;
  readonly messageId: number;
  /** Flagged by the engine as one it may have sent before. */
  readonly resend: boolean;
}

/** What a round sent and what its receivers took. */
export interface Round {
  /** Every body a sender was answered for. */
  readonly sent: readonly string[];
  /** By receiver, in the order it took them. */
  readonly taken: Readonly<Record<string, readonly Taken[]>>;
  /** How often each disturbance happened. */
  readonly did: Readonly<Record<string, number>>;
}

/** Where a sent body is to arrive, and as what: `[receiver, body]` pairs. */
function arrivals(sent: string): [string, string][] {
  const [from] = sent.split("/");
  if (from === "orders") {
    return [
      ["orders-0", sent],
      ["orders-1", sent],
      ["shared-0", sent],
    ];
  }
  if (from === "results") {
    return [
      [UNORDERED, sent],
      ["shared-0", sent],
    ];
  }
  const bounced = sent.slice(0, -1);
  return [
    ["ping-0", `${bounced}2`],
    ["pong-0", `${bounced}2`],
    ["pang-0", `${bounced}1`],
    ["pong-0", `${bounced}0`],
  ];
}

/**
 * What of the engine's promises `round` breaks, a line each: every message a sender was answered for
 * arrives everywhere it should and nothing else does; it is stored once in each channel; a receiver
 * is sent it again only flagged as a possible duplicate; and each sender's messages come in order,
 * one sent again only straight after itself.
 */
export function broken({ sent, taken }: Pick<Round, "sent" | "taken">): string[] {
  const problems: string[] = [];
  const due = new Map<string, Set<string>>();
  for (const [receiver, body] of sent.flatMap(arrivals)) {
    due.set(receiver, (due.get(receiver) ?? new Set()).add(body));
  }
  for (const receiver of new Set([...due.keys(), ...Object.keys(taken)])) {
    const missing = new Set(due.get(receiver));
    const seen = new Map<string, number>();
    const last = new Map<string, string>();
    for (const { body, messageId, resend } of taken[receiver] ?? []) {
      if (due.get(receiver)?.has(body) !== true)
        problems.push(`${receiver}: ${body} is not its own`);
      missing.delete(body);
      const before = seen.get(body);
      seen.set(body, messageId);
      if (before !== undefined && before !== messageId) {
        problems.push(`${receiver}: ${body} was stored twice`);
      } else if (before !== undefined && !resend) {
        problems.push(`${receiver}: ${body} was sent again unflagged`);
      }
      if (receiver === UNORDERED) continue;
      // The sender and the count left, with the number, which is padded, between them.
      const [from, sender, number = "", left] = body.split("/");
      const stream = [from, sender, left].join("/");
      const previous = last.get(stream) ?? "";
      if (number < previous) problems.push(`${receiver}: ${body} came after ${previous}`);
      last.set(stream, number);
    }
    for (const body of missing) problems.push(`${receiver}: ${body} never came`);
  }
  return problems;
}

/** A source the round's senders hand messages to, as a listener's connections do. */
class Listener implements SourceConnector {
  sink: MessageSink | undefined;
  private readonly under = new Set<Promise<unknown>>();

  start(sink: MessageSink): Promise<void> {
    this.sink = sink;
    return Promise.resolve();
  }

  async stop(): Promise<void> {
    this.sink = undefined;
    await Promise.allSettled(this.under);
  }

  /** Hands `body` in and settles as the engine answers; false when nothing listens. */
  async send(body: string, again: boolean): Promise<boolean> {
    if (this.sink === undefined) return false;
    const call = this.sink.receive(new TextEncoder().encode(body), {
      idempotencyKey: body,
      resumed: again,
    });
    this.under.add(call);
    try {
      await call;
      return true;
    } catch {
      return false;
    } finally {
      this.under.delete(call);
    }
  }
}

/** A store call to fail: the `countdown`th from now, before it runs or once it has. */
interface Fault {
  countdown: number;
  readonly after: boolean;
}

const failure = (code: string): Error => Object.assign(new Error("synthetic"), { code });

/** One engine's life on the store, from its start until it is stopped, killed or ends on an error. */
class Life {
  readonly stop = new AbortController();
  readonly listeners: Record<string, Listener> = {};
  fault: Fault | undefined;
  private dead = false;
  private readonly calls = new Set<Promise<unknown>>();

  constructor(
    private readonly inner: Store,
    private readonly failed: () => void,
  ) {}

  /** The store as this engine sees it: its calls fail as asked, and all of them once it is killed. */
  readonly store = (): MessageStore =>
    new Proxy(this.inner, {
      get: (inner, property) => {
        const value: unknown = Reflect.get(inner, property, inner);
        if (typeof value !== "function") return value;
        return (...args: unknown[]): unknown =>
          this.call(() => (value as (...given: unknown[]) => unknown).apply(inner, args));
      },
    });

  private async call(run: () => unknown): Promise<unknown> {
    if (this.dead) throw failure("EKILLED");
    const { fault } = this;
    let failing = false;
    if (fault !== undefined) {
      fault.countdown -= 1;
      failing = fault.countdown <= 0;
    }
    if (failing) {
      this.fault = undefined;
      this.failed();
    }
    if (failing && fault?.after === false) throw failure("ESOAK");
    const running = Promise.resolve(run());
    this.calls.add(running);
    try {
      const result = await running;
      if (this.dead) throw failure("EKILLED");
      if (failing) throw failure("ESOAK");
      return result;
    } finally {
      this.calls.delete(running);
    }
  }

  /** As a kill: no store call it makes from now on runs, and none under way answers it. */
  kill(): void {
    this.dead = true;
    this.stop.abort();
  }

  /** Settles once no store call of this life is under way. */
  async over(): Promise<void> {
    await Promise.allSettled(this.calls);
  }
}

/** Runs one round on `database`, with `messages` from each sender and `disturbances` meanwhile. */
export async function soak(
  database: TestDatabase,
  seed: number,
  { messages, disturbances }: { readonly messages: number; readonly disturbances: number },
): Promise<Round> {
  const root = await makeProject(PROJECT);
  const project = await loadProject(root);
  const storage = await testStorage(database, project.databaseFile);
  const store = await storage.open();
  const { logger, events } = captureLogger();
  const taken: Record<string, Taken[]> = {};
  const did: Record<string, number> = {};
  const count = (what: string): void => void (did[what] = (did[what] ?? 0) + 1);
  let calm = false;
  let ended = false;
  let life: { readonly life: Life; readonly engine: Engine } | undefined;

  const receiver = (name: string): DestinationConnector => {
    const random = randomFrom(seed, name);
    const took = (taken[name] ??= []);
    return {
      async deliver({ body, messageId, resend, signal }: OutgoingMessage): Promise<void> {
        const chance = random();
        const wait = below(random, 4);
        if (!calm && chance < 0.05) {
          count("send-failed");
          throw failure("ESOAK");
        }
        if (!calm && chance < 0.06) {
          count("send-hung");
          await new Promise((resolve) =>
            signal?.addEventListener("abort", resolve, { once: true }),
          );
        } else if (wait > 0) await sleep(wait);
        // Given up on: a receiver that honours the signal takes nothing.
        if (signal?.aborted === true) throw failure("ECUT");
        took.push({
          body: new TextDecoder().decode(body),
          messageId,
          resend: resend !== undefined,
        });
      },
    };
  };
  const receivers = Object.fromEntries(
    project.channels.map(({ name, destinations }) => [
      name,
      destinations.map((_, index) => receiver(`${name}-${String(index)}`)),
    ]),
  );

  /** Starts an engine again each time one stops, as a supervisor does, until the round has ended. */
  const supervise = async (): Promise<void> => {
    while (!ended) {
      const mine = new Life(store, () => {
        count("store-fault");
      });
      const engine = new Engine({
        project,
        store: mine.store(),
        logger,
        env: {},
        connectors: ({ name }) => ({
          source: (mine.listeners[name] = new Listener()),
          destinations: receivers[name] ?? [],
        }),
      });
      try {
        await engine.start();
        life = { life: mine, engine };
        await engine.run(mine.stop.signal);
      } catch {
        count("engine-ended");
      }
      life = undefined;
      await engine.stop();
      await mine.over();
    }
  };

  const sent: string[] = [];
  const send = async (sender: string): Promise<void> => {
    const random = randomFrom(seed, sender);
    const [to = ""] = sender.split("/");
    for (let number = 1; number <= messages; number += 1) {
      const body = `${sender}/${String(number).padStart(5, "0")}/2`;
      for (let again = false; ; again = true) {
        if ((await life?.life.listeners[to]?.send(body, again)) === true) break;
        await sleep(5);
      }
      sent.push(body);
      await sleep(below(random, 12));
    }
  };

  /** Gives a channel a command; false when it was refused, failed, or met no engine. */
  const command = async (
    what: "stop" | "halt" | "pause" | "resume" | "reload",
    name: string,
  ): Promise<boolean> => {
    const config = project.channels.find((candidate) => candidate.name === name);
    try {
      const report = await life?.engine.command(what, name, {
        actor: "synthetic-operator",
        ...(config && { config }),
      });
      if (report === undefined || report.refused !== undefined) return false;
      count(what);
      return true;
    } catch {
      // The store call it needed was made to fail, or its engine was killed.
      return false;
    }
  };

  /** Resumes `name`, however often that takes: its write can be made to fail like any other. */
  const resume = async (name: string): Promise<void> => {
    while (!(await command("resume", name))) await sleep(5);
  };

  const disturb = async (): Promise<void> => {
    const random = randomFrom(seed, "disturber");
    for (let n = 0; n < disturbances; n += 1) {
      // Spread over the whole round, and each on an engine that runs.
      const from = (n / disturbances) * messages * SENDERS.length;
      while (sent.length < from || life === undefined) await sleep(2);
      const now = life;
      const name = CHANNELS[below(random, CHANNELS.length)] as string;
      const rest = below(random, 80);
      const kind = below(random, 14);
      if (kind < 6) {
        await command((["stop", "halt", "pause"] as const)[kind % 3] as "stop", name);
        await sleep(rest);
        await resume(name);
      } else if (kind < 8) {
        await command("reload", name);
      } else if (kind < 12) {
        now.life.fault = { countdown: 1 + below(random, 40), after: kind % 2 === 0 };
      } else if (kind === 12) {
        count("restart");
        now.life.stop.abort();
      } else {
        count("kill");
        now.life.kill();
      }
    }
  };

  /** Whether everything stored has been through its channel and to its receivers. */
  const dry = async (): Promise<boolean> => {
    for (const name of CHANNELS) {
      if ((await store.messageCounts(name)).received > 0) return false;
      if ((await store.deliveryCounts(name)).pending > 0) return false;
    }
    return true;
  };

  const supervised = supervise();
  try {
    await Promise.all([...SENDERS.map(send), disturb()]);
    calm = true;
    const deadline = Date.now() + 60_000;
    while (!(await dry())) {
      if (Date.now() > deadline) {
        const said = events.slice(-20).map((e) => `${String(e.event)} ${String(e["channel"])}`);
        throw new Error(`seed ${String(seed)}: not dry after 60 s; last: ${said.join(", ")}`);
      }
      if (life !== undefined) life.life.fault = undefined;
      await sleep(25);
    }
  } finally {
    calm = true;
    ended = true;
    (life as { readonly life: Life } | undefined)?.life.stop.abort();
    await supervised;
    await store.close();
  }
  return { sent, taken, did };
}
