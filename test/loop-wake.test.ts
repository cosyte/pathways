// A message is taken through its channel as soon as it is stored, not at the next poll. The engine's
// loop is woken by each message this process stores; the poll still finds everything else (what
// another process stored, retries, states). Most tests here run on a fake clock with a poll interval
// of an hour that nothing moves, so a message that is delivered was delivered by its wake. The last
// part runs on every database, on Node's own timers.
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { afterAll, afterEach, describe, expect, it } from "vitest";

import { loadProject } from "../src/config/load.js";
import type {
  DestinationConnector,
  MessageSink,
  OutgoingMessage,
  SourceConnector,
} from "../src/connectors/types.js";
import { Engine, type EngineWait } from "../src/engine/engine.js";
import { type MessageStore, Store } from "../src/storage/store.js";
import {
  available,
  closeAdmins,
  dropDatabases,
  TEST_DATABASES,
  testStorage,
} from "./_helpers/databases.js";
import { eventually } from "./_helpers/extension-helpers.js";
import { AT, FakeClock } from "./_helpers/fake-clock.js";
import { captureLogger, cleanUp, makeProject, type LogEvent } from "./_helpers/helpers.js";

const engines: Engine[] = [];
const stores: Store[] = [];
const runs: { stop: AbortController; running: Promise<void> }[] = [];

afterEach(async () => {
  for (const run of runs) run.stop.abort();
  await Promise.allSettled(runs.splice(0).map((run) => run.running));
  await Promise.all(engines.splice(0).map((engine) => engine.stop()));
  await Promise.all(stores.splice(0).map((store) => store.close()));
  await dropDatabases();
  await cleanUp();
});
afterAll(closeAdmins);

const HOUR = 3_600_000;
const ACTOR = { actor: "synthetic-operator" };

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const names = (count: number, prefix = "SYN"): string[] =>
  Array.from({ length: count }, (_, at) => `${prefix}-${String(at + 1)}`);

/** A source that listens: the test hands messages to its sink, as a sender would. */
class Listener implements SourceConnector {
  /** Set by a test whose source polls as well. */
  poll?: () => Promise<void>;
  private sink: MessageSink | undefined;

  start(sink: MessageSink): Promise<void> {
    this.sink = sink;
    return Promise.resolve();
  }

  /** Hands `text` in; settles once it is stored, which is when a sender is answered. */
  send(text: string): Promise<number> {
    return (this.sink as MessageSink).receive(bytes(text));
  }
}

/** A destination that records what it is sent, in order, and can be made to hang or to fail. */
class Recorder implements DestinationConnector {
  readonly sent: string[] = [];
  /** Every attempt, failed ones among them. */
  attempts = 0;
  /** How many of the next attempts fail, each to be retried. */
  failing = 0;
  private held: { readonly promise: Promise<void>; readonly open: () => void } | undefined;

  async deliver(message: OutgoingMessage): Promise<void> {
    this.attempts += 1;
    await this.held?.promise;
    if (this.failing > 0) {
      this.failing -= 1;
      throw Object.assign(new Error("synthetic"), { code: "ESYNTH" });
    }
    this.sent.push(new TextDecoder().decode(message.body));
  }

  /** Makes deliveries hang until the returned function is called. */
  hang(): () => void {
    let open!: () => void;
    const promise = new Promise<void>((resolve) => (open = resolve));
    this.held = { promise, open };
    return () => {
      this.held = undefined;
      open();
    };
  }
}

/** How often the engine called each method of its store. */
type Calls = Record<string, number>;

/** `store`, counting its calls in `calls`, with the methods in `instead` in place of its own. */
function counted(store: Store, calls: Calls, instead: Partial<MessageStore>): MessageStore {
  return new Proxy(store, {
    get(inner, property) {
      const own: unknown = Reflect.get(instead, property);
      const value: unknown = own ?? Reflect.get(inner, property, inner);
      if (typeof value !== "function") return value;
      return (...args: unknown[]): unknown => {
        const name = String(property);
        calls[name] = (calls[name] ?? 0) + 1;
        return (value as (...given: unknown[]) => unknown).apply(inner, args);
      };
    },
  });
}

/** How many calls `calls` holds, by all names together. */
const total = (calls: Calls): number => Object.values(calls).reduce((sum, n) => sum + n, 0);

/** The log events named `event`. */
const named = (events: readonly LogEvent[], event: string): LogEvent[] =>
  events.filter((e) => e.event === event);

/** A channel of text, its source and destination replaced by the test's. */
const CHANNEL =
  "format: text\nsource:\n  file: { dir: ../../data/in }\ndestinations:\n  - file: { dir: ../../data/out }\n";

interface Harness {
  readonly engine: Engine;
  readonly store: Store;
  readonly clock: FakeClock;
  readonly calls: Calls;
  readonly events: LogEvent[];
  readonly root: string;
  readonly from: Record<string, Listener>;
  readonly to: Record<string, Recorder>;
}

/** An engine on `channels` (name to channel.yaml), started but not running, on a fake clock. */
async function harness(
  channels: Record<string, string> = { adt: CHANNEL },
  options: {
    readonly files?: Record<string, string>;
    readonly project?: string;
    readonly instead?: (store: Store, from: Record<string, Listener>) => Partial<MessageStore>;
    readonly wait?: (clock: FakeClock, from: Record<string, Listener>) => EngineWait;
  } = {},
): Promise<Harness> {
  const files: Record<string, string> = {
    "pathways.yaml": `defaults:\n  pollInterval: 1h\n${options.project ?? ""}`,
    ...options.files,
  };
  const from: Record<string, Listener> = {};
  const to: Record<string, Recorder> = {};
  for (const [name, yaml] of Object.entries(channels)) {
    files[`channels/${name}/channel.yaml`] = yaml;
    from[name] = new Listener();
    to[name] = new Recorder();
  }
  const root = await makeProject(files);
  const store = await Store.open(":memory:");
  stores.push(store);
  const clock = new FakeClock();
  const calls: Calls = {};
  const { logger, events } = captureLogger();
  const engine = new Engine({
    project: await loadProject(root),
    store: counted(store, calls, options.instead?.(store, from) ?? {}),
    logger,
    env: {},
    now: () => clock.now,
    monotonic: () => clock.now,
    wait: options.wait?.(clock, from) ?? clock.wait,
    connectors: ({ name }) => ({
      source: from[name] as Listener,
      destinations: [to[name] as Recorder],
    }),
  });
  engines.push(engine);
  await engine.start();
  return { engine, store, clock, calls, events, root, from, to };
}

/** Runs `engine` until the test ends, or until the returned `stop` is called. */
function run(engine: Engine): { stop: () => void; running: Promise<void> } {
  const stop = new AbortController();
  const running = engine.run(stop.signal);
  runs.push({ stop, running });
  return {
    stop: () => {
      stop.abort();
    },
    running,
  };
}

/** Runs the harness's engine and waits until its first pass is over and the loop asleep. */
async function asleep(h: Harness): Promise<ReturnType<typeof run>> {
  const running = run(h.engine);
  await eventually(() => h.clock.parkedUntil(AT + HOUR));
  return running;
}

describe("a message stored while the loop waits", () => {
  it("is delivered with no time passing, after its sender was answered", async () => {
    const steps: string[] = [];
    const h = await harness(undefined, {
      instead: (store) => ({
        nextToTransform: (channel) => {
          steps.push("read");
          return store.nextToTransform(channel);
        },
      }),
    });
    await asleep(h);
    steps.length = 0;
    await h.from["adt"]?.send("SYN-1");
    steps.push("answered");
    await eventually(() => h.to["adt"]?.sent.length === 1 && h.clock.parkedUntil(AT + HOUR));
    expect(h.to["adt"]?.sent).toEqual(["SYN-1"]);
    expect(steps[0]).toBe("answered");
    // And again: the loop went back to its wait.
    await h.from["adt"]?.send("SYN-2");
    await eventually(() => h.to["adt"]?.sent.length === 2);
    expect(h.clock.now).toBe(AT);
  });

  it("runs a pass for its own channel only, and reads no stored states", async () => {
    const h = await harness({ adt: CHANNEL, lab: CHANNEL });
    const read: string[] = [];
    const next = h.store.nextToTransform.bind(h.store);
    h.store.nextToTransform = (channel) => {
      read.push(channel);
      return next(channel);
    };
    await asleep(h);
    const states = h.calls["channelStates"];
    read.length = 0;
    await h.from["lab"]?.send("SYN-1");
    await eventually(() => h.to["lab"]?.sent.length === 1 && h.clock.parkedUntil(AT + HOUR));
    // The message, and then nothing more.
    expect(read).toEqual(["lab", "lab"]);
    expect(h.calls["channelStates"]).toBe(states);
  });

  it("leaves the store alone once every message is through", async () => {
    const h = await harness({ adt: CHANNEL, lab: CHANNEL });
    await asleep(h);
    // The loop is held by the first delivery until all the others are stored, so how many reads they
    // take does not hang on how fast they came.
    const [first = "", ...others] = names(50);
    const release = h.to["adt"]?.hang();
    await h.from["adt"]?.send(first);
    await eventually(() => h.to["adt"]?.attempts === 1);
    const reads = h.calls["nextToTransform"] ?? 0;
    await Promise.all([
      ...others.map((name) => h.from["adt"]?.send(name)),
      ...names(50).map((name) => h.from["lab"]?.send(name)),
    ]);
    release?.();
    await eventually(
      () =>
        h.to["adt"]?.sent.length === 50 &&
        h.to["lab"]?.sent.length === 50 &&
        h.clock.parkedUntil(AT + HOUR),
    );
    // In order on each channel, and one read a message with one on each channel that found nothing
    // more, not one pass for each of the wakes.
    expect(h.to["adt"]?.sent).toEqual(names(50));
    expect(h.to["lab"]?.sent).toEqual(names(50));
    expect(h.calls["nextToTransform"]).toBe(reads + 49 + 1 + 50 + 1);
    await sleep(20);
    const calls = total(h.calls);
    const waits = h.clock.asked.length;
    await sleep(150);
    expect(total(h.calls)).toBe(calls);
    expect(h.clock.asked).toHaveLength(waits);
  });
});

describe("a wake that comes while the loop is busy", () => {
  it("is kept when the message comes during a delivery of a pass it woke", async () => {
    const h = await harness();
    await asleep(h);
    const release = h.to["adt"]?.hang();
    await h.from["adt"]?.send("SYN-1");
    await eventually(() => h.to["adt"]?.attempts === 1);
    await h.from["adt"]?.send("SYN-2");
    await h.from["adt"]?.send("SYN-3");
    await sleep(20);
    release?.();
    await eventually(() => h.to["adt"]?.sent.length === 3);
    expect(h.to["adt"]?.sent).toEqual(names(3));
    expect(h.clock.now).toBe(AT);
  });

  it("is kept when the message comes during a full pass, after its channel's turn", async () => {
    const h = await harness({ adt: CHANNEL, lab: CHANNEL });
    const release = h.to["lab"]?.hang();
    await h.from["lab"]?.send("SYN-1");
    run(h.engine);
    await eventually(() => h.to["lab"]?.attempts === 1);
    await h.from["adt"]?.send("SYN-2");
    await sleep(20);
    expect(h.to["adt"]?.sent).toEqual([]);
    release?.();
    await eventually(() => h.to["adt"]?.sent.length === 1);
    expect(h.clock.now).toBe(AT);
  });

  it("is kept when the message comes between a pass's last read and the wait", async () => {
    let late: string | undefined = "SYN-1";
    const h = await harness(undefined, {
      instead: (store, from) => ({
        // The last read of the first pass: the transform has already found nothing waiting.
        requeuedUnsettled: async (channel, limit) => {
          const found = await store.requeuedUnsettled(channel, limit);
          const text = late;
          late = undefined;
          if (text !== undefined) await from["adt"]?.send(text);
          return found;
        },
      }),
    });
    run(h.engine);
    await eventually(() => h.to["adt"]?.sent.length === 1);
    expect(h.clock.now).toBe(AT);
  });

  it("is kept when the message comes as the loop goes to sleep", async () => {
    let late: string | undefined = "SYN-1";
    const h = await harness(undefined, {
      wait: (clock, from) => (ms, signal) => {
        const text = late;
        late = undefined;
        if (text !== undefined) void from["adt"]?.send(text);
        return clock.wait(ms, signal);
      },
    });
    run(h.engine);
    await eventually(() => h.to["adt"]?.sent.length === 1);
    expect(h.clock.now).toBe(AT);
  });

  it("never sends a message ahead of one stored beside it with a lower id", async () => {
    let commit!: () => void;
    const committed = new Promise<void>((resolve) => (commit = resolve));
    let open = false;
    const h = await harness(undefined, {
      instead: (store) => ({
        // The first message has its id and is not committed: no read finds it yet.
        receive: async (channel, body, options) => {
          const received = await store.receive(channel, body, options);
          if (received.id === 1) await committed;
          return received;
        },
        nextToTransform: async (channel) => {
          const next = await store.nextToTransform(channel);
          if (open || next?.id !== 1) return next;
          return { id: 2, body: bytes("SYN-2") };
        },
      }),
    });
    await asleep(h);
    const first = h.from["adt"]?.send("SYN-1");
    await h.from["adt"]?.send("SYN-2");
    await sleep(20);
    expect(h.to["adt"]?.sent).toEqual([]);
    open = true;
    commit();
    await first;
    await eventually(() => h.to["adt"]?.sent.length === 2);
    expect(h.to["adt"]?.sent).toEqual(["SYN-1", "SYN-2"]);
  });
});

describe("the poll beside the wakes", () => {
  it("finds what another process stored at its interval, however many messages come meanwhile", async () => {
    const h = await harness({ adt: CHANNEL, lab: CHANNEL });
    await asleep(h);
    const states = h.calls["channelStates"] ?? 0;
    // Stored by another process: nothing wakes this one.
    await h.store.receive("lab", bytes("SYN-ELSEWHERE"), {});
    for (let minutes = 15; minutes < 60; minutes += 15) {
      h.clock.advance(15 * 60_000);
      await h.from["adt"]?.send(`SYN-${String(minutes)}`);
      await eventually(
        () => h.to["adt"]?.sent.length === minutes / 15 && h.clock.parkedUntil(AT + HOUR),
      );
    }
    expect(h.to["lab"]?.sent).toEqual([]);
    expect(h.calls["channelStates"]).toBe(states);
    h.clock.advance(15 * 60_000);
    await eventually(() => h.to["lab"]?.sent.length === 1 && h.clock.parkedUntil(AT + 2 * HOUR));
    expect(h.calls["channelStates"]).toBe(states + 1);
  });

  it("goes first when it is due, and a wake does not hold it up", async () => {
    const h = await harness();
    await asleep(h);
    const states = h.calls["channelStates"] ?? 0;
    // Due, with its timer not fired yet.
    h.clock.now += HOUR;
    await h.from["adt"]?.send("SYN-1");
    await eventually(() => h.clock.parkedUntil(AT + HOUR) && h.clock.asked.at(-1) === 0);
    await sleep(20);
    expect(h.to["adt"]?.sent).toEqual([]);
    await h.from["adt"]?.send("SYN-2");
    await eventually(() => h.to["adt"]?.sent.length === 2);
    expect(h.calls["channelStates"]).toBe(states + 1);
  });

  it("is due at once when the clock was set back", async () => {
    const h = await harness();
    await asleep(h);
    const states = h.calls["channelStates"] ?? 0;
    h.clock.now -= HOUR;
    await h.from["adt"]?.send("SYN-1");
    await eventually(() => h.clock.asked.at(-1) === 0);
    h.clock.advance(0);
    await eventually(() => h.to["adt"]?.sent.length === 1 && h.clock.parkedUntil(AT));
    expect(h.calls["channelStates"]).toBe(states + 1);
  });

  it("alone retries a delivery, at the time and the pace it had", async () => {
    const h = await harness();
    const out = h.to["adt"] as Recorder;
    out.failing = 2;
    await asleep(h);
    await h.from["adt"]?.send("SYN-1");
    await eventually(() => out.attempts === 1 && h.clock.parkedUntil(AT + HOUR));
    // Its wait of a second is over; the messages behind it wake the loop and do not retry it, nor
    // go ahead of it.
    h.clock.advance(5_000);
    await h.from["adt"]?.send("SYN-2");
    await h.from["adt"]?.send("SYN-3");
    await eventually(() => named(h.events, "transformed").length === 3);
    await eventually(() => h.clock.parkedUntil(AT + HOUR));
    expect(out.attempts).toBe(1);
    h.clock.advance(HOUR - 5_000);
    await eventually(() => out.attempts === 2 && h.clock.parkedUntil(AT + 2 * HOUR));
    h.clock.advance(HOUR);
    await eventually(() => out.sent.length === 3);
    expect(out.sent).toEqual(names(3));
    expect(named(h.events, "delivery-retry").map((e) => [e["attempt"], e["retryInMs"]])).toEqual([
      [1, 1_000],
      [2, 2_000],
    ]);
  });
});

describe("a destination whose next delivery waits for a retry", () => {
  /** Hands `count` messages in one by one, each through its transform before the next. */
  async function pass(h: Harness, from: number, count: number): Promise<void> {
    for (let at = from; at < from + count; at += 1) {
      await h.from["adt"]?.send(`SYN-${String(at)}`);
      await eventually(() => named(h.events, "transformed").length === at);
    }
    await eventually(() => h.clock.parkedUntil(h.clock.now + HOUR));
  }

  it("is not read again until the next full pass, however many messages come", async () => {
    const h = await harness({ adt: `${CHANNEL}retry: { first: 90m, max: 90m }\n` });
    const out = h.to["adt"] as Recorder;
    out.failing = 1;
    await asleep(h);
    await pass(h, 1, 1);
    expect(out.attempts).toBe(1);
    const failed = h.calls["nextDelivery"];
    await pass(h, 2, 5);
    expect(h.calls["nextDelivery"]).toBe(failed);
    // A full pass that finds it not due yet reads it once, and the messages after that do not.
    h.clock.advance(HOUR);
    await eventually(() => h.clock.parkedUntil(AT + 2 * HOUR));
    const early = (failed ?? 0) + 1;
    expect(h.calls["nextDelivery"]).toBe(early);
    await pass(h, 7, 2);
    expect(h.calls["nextDelivery"]).toBe(early);
    expect(out.attempts).toBe(1);
    // Due, it goes, those behind it follow in order, and new messages go at once again.
    h.clock.advance(HOUR);
    await eventually(() => out.sent.length === 8 && h.clock.parkedUntil(AT + 3 * HOUR));
    await pass(h, 9, 1);
    expect(out.sent).toEqual(names(9));
  });

  it("goes on after an operator ended that delivery, from the next full pass", async () => {
    const h = await harness();
    const out = h.to["adt"] as Recorder;
    out.failing = 1;
    await asleep(h);
    await pass(h, 1, 2);
    // By another process, which wakes nothing here.
    const waiting = await h.store.nextDelivery("adt", 0);
    await h.store.failDelivery(waiting?.id ?? -1, "synthetic");
    h.clock.advance(HOUR);
    await eventually(() => out.sent.length === 1 && h.clock.parkedUntil(AT + 2 * HOUR));
    await pass(h, 3, 1);
    expect(out.sent).toEqual(["SYN-2", "SYN-3"]);
  });

  it("is tried when it is due and the channel is stopped and resumed", async () => {
    const h = await harness();
    const out = h.to["adt"] as Recorder;
    out.failing = 1;
    await asleep(h);
    await pass(h, 1, 2);
    h.clock.advance(5_000);
    await h.engine.command("stop", "adt", ACTOR);
    await h.engine.command("resume", "adt", ACTOR);
    await eventually(() => out.sent.length === 2);
    expect(out.sent).toEqual(names(2));
    expect(h.clock.now).toBe(AT + 5_000);
  });

  it("lets new deliveries go ahead with rotate, and is itself left to the next full pass", async () => {
    const h = await harness({ adt: `${CHANNEL}retry: { rotate: true }\n` });
    const out = h.to["adt"] as Recorder;
    out.failing = 1;
    await asleep(h);
    await h.from["adt"]?.send("SYN-1");
    await eventually(() => out.attempts === 1);
    await h.from["adt"]?.send("SYN-2");
    await eventually(() => out.sent.length === 1);
    // Its wait is over, and the next message does not wait behind it either.
    h.clock.advance(5_000);
    await h.from["adt"]?.send("SYN-3");
    await eventually(() => out.sent.length === 2 && h.clock.parkedUntil(AT + HOUR));
    expect(out.sent).toEqual(["SYN-2", "SYN-3"]);
    expect(out.attempts).toBe(3);
    h.clock.advance(HOUR - 5_000);
    await eventually(() => out.sent.length === 3);
    expect(out.sent).toEqual(["SYN-2", "SYN-3", "SYN-1"]);
  });
});

describe("a message one channel hands another", () => {
  const TARGET = "format: text\nsource:\n  channel: { routed: true, maxPending: 1 }\n";
  const OUT = "destinations:\n  - file: { dir: ../../data/out }\n";

  it("wakes the target alone when a destination hands it over, though its turn has passed", async () => {
    const read: string[] = [];
    const channels = {
      "a-target": TARGET + OUT,
      feeder:
        "format: text\nsource:\n  file: { dir: ../../data/in }\ndestinations:\n  - channel: { name: a-target }\n",
      lab: CHANNEL,
    };
    const h = await harness(channels, {
      instead: (store) => ({
        nextToTransform: (channel) => {
          read.push(channel);
          return store.nextToTransform(channel);
        },
      }),
    });
    await asleep(h);
    read.length = 0;
    await h.from["feeder"]?.send("SYN-1");
    await eventually(() => h.to["a-target"]?.sent.length === 1 && h.clock.parkedUntil(AT + HOUR));
    // Each reads the message and then finds nothing more; no other channel is read.
    expect(read).toEqual(["feeder", "feeder", "a-target", "a-target"]);
    expect(h.clock.now).toBe(AT);
  });

  it("reads a delivery to a full target again at full passes only", async () => {
    const h = await harness({
      "a-target": TARGET + OUT,
      feeder:
        "format: text\nsource:\n  file: { dir: ../../data/in }\ndestinations:\n  - channel: { name: a-target }\n",
    });
    await asleep(h);
    await h.engine.command("stop", "a-target", ACTOR);
    await h.from["feeder"]?.send("SYN-1");
    await eventually(
      () => named(h.events, "delivered").length === 1 && h.clock.parkedUntil(AT + HOUR),
    );
    const reads = (h.calls["nextDelivery"] ?? 0) + 1;
    await h.from["feeder"]?.send("SYN-2");
    await eventually(
      () => named(h.events, "hand-off-waiting").length === 1 && h.clock.parkedUntil(AT + HOUR),
    );
    // Read once, to be handed over.
    expect(h.calls["nextDelivery"]).toBe(reads);
    await h.from["feeder"]?.send("SYN-3");
    await eventually(
      () => named(h.events, "transformed").length === 3 && h.clock.parkedUntil(AT + HOUR),
    );
    expect(h.calls["nextDelivery"]).toBe(reads);
    await h.engine.command("resume", "a-target", ACTOR);
    await eventually(() => h.to["a-target"]?.sent.length === 1);
    h.clock.advance(HOUR);
    await eventually(() => h.to["a-target"]?.sent.length === 2);
    expect(h.to["a-target"]?.sent).toEqual(names(2));
  });

  it("wakes the target when a transform routes it, and tries a full target at full passes only", async () => {
    const h = await harness(
      { "a-target": TARGET + OUT, feeder: `${CHANNEL}transform: ./transform.ts\n` },
      {
        files: {
          "channels/feeder/transform.ts":
            'export default (msg: string, ctx: { route(name: string, body: string): void }) => {\n  ctx.route("a-target", msg);\n  return null;\n};\n',
        },
      },
    );
    await asleep(h);
    await h.from["feeder"]?.send("SYN-1");
    await eventually(() => h.to["a-target"]?.sent.length === 1);

    // Stopped, the target takes one more and is full. What comes in behind runs nothing again.
    await h.engine.command("stop", "a-target", ACTOR);
    await h.from["feeder"]?.send("SYN-2");
    await eventually(() => named(h.events, "handed-over").length === 2);
    await h.from["feeder"]?.send("SYN-3");
    await eventually(() => named(h.events, "hand-off-waiting").length === 1);
    await h.from["feeder"]?.send("SYN-4");
    await h.from["feeder"]?.send("SYN-5");
    await sleep(50);
    expect(named(h.events, "hand-off-waiting")).toHaveLength(1);

    // Each full pass hands one over (the resume makes the first), and once none is held a new
    // message goes through at once.
    await h.engine.command("resume", "a-target", ACTOR);
    await eventually(() => h.to["a-target"]?.sent.length === 3 && h.clock.parkedUntil(AT + HOUR));
    h.clock.advance(HOUR);
    await eventually(
      () => h.to["a-target"]?.sent.length === 4 && h.clock.parkedUntil(AT + 2 * HOUR),
    );
    h.clock.advance(HOUR);
    await eventually(
      () => h.to["a-target"]?.sent.length === 5 && h.clock.parkedUntil(AT + 3 * HOUR),
    );
    const { now } = h.clock;
    await h.from["feeder"]?.send("SYN-6");
    await eventually(() => h.to["a-target"]?.sent.length === 6);
    expect(h.to["a-target"]?.sent).toEqual(names(6));
    expect(h.clock.now).toBe(now);
  });
});

describe("a channel that is held", () => {
  it("is left alone while it is stopped, and its messages go through once it resumes", async () => {
    const h = await harness({ adt: CHANNEL, lab: CHANNEL });
    await asleep(h);
    await h.engine.command("stop", "adt", ACTOR);
    await eventually(() => h.clock.parkedUntil(AT + HOUR));
    await h.from["adt"]?.send("SYN-1");
    await sleep(50);
    const calls = total(h.calls);
    await sleep(50);
    expect(total(h.calls)).toBe(calls);
    expect(h.to["adt"]?.sent).toEqual([]);
    // The other channel is woken as before.
    await h.from["lab"]?.send("SYN-2");
    await eventually(() => h.to["lab"]?.sent.length === 1);
    await h.engine.command("resume", "adt", ACTOR);
    await eventually(() => h.to["adt"]?.sent.length === 1);
    expect(h.clock.now).toBe(AT);
  });

  it("still sends what is stored while it is paused", async () => {
    const h = await harness();
    await asleep(h);
    await h.engine.command("pause", "adt", ACTOR);
    await h.from["adt"]?.send("SYN-1");
    await eventually(() => h.to["adt"]?.sent.length === 1);
    expect(h.clock.now).toBe(AT);
  });

  it("goes through when it resumes during a full pass, after its turn", async () => {
    const h = await harness({ adt: CHANNEL, lab: CHANNEL });
    await h.engine.command("stop", "adt", ACTOR);
    await h.from["adt"]?.send("SYN-1");
    const release = h.to["lab"]?.hang();
    await h.from["lab"]?.send("SYN-2");
    run(h.engine);
    await eventually(() => h.to["lab"]?.attempts === 1);
    await h.engine.command("resume", "adt", ACTOR);
    await sleep(20);
    release?.();
    await eventually(() => h.to["adt"]?.sent.length === 1);
    expect(h.clock.now).toBe(AT);
  });

  it("is left alone while its replacement transform will not load", async () => {
    const h = await harness(
      { adt: `${CHANNEL}transform: ./transform.ts\ntimeout: 500ms\n` },
      {
        files: {
          "channels/adt/transform.ts": [
            'import { existsSync } from "node:fs";',
            'import { join } from "node:path";',
            'if (existsSync(join(import.meta.dirname, "broken"))) throw new RangeError("synthetic");',
            'export default (msg: string): string => { if (msg === "HANG") for (;;); return msg; };',
            "",
          ].join("\n"),
        },
      },
    );
    await asleep(h);
    await writeFile(join(h.root, "channels/adt/broken"), "");
    // Past its limit, the worker is replaced, and the new one does not load.
    await h.from["adt"]?.send("HANG");
    await h.from["adt"]?.send("SYN-1");
    await eventually(() => named(h.events, "transform-load-failed").length === 1, 10_000);
    await h.from["adt"]?.send("SYN-2");
    await sleep(50);
    const calls = total(h.calls);
    await sleep(50);
    expect(total(h.calls)).toBe(calls);
    expect(h.to["adt"]?.sent).toEqual([]);
  }, 20_000);
});

describe("a store that is slow to take one channel's message", () => {
  /**
   * `adt` and `lab`, where storing a body that starts with `SYN-SLOW` settles only once the test
   * commits it, or refuses it: until then no read finds it, as with a transaction under way.
   */
  async function slowStore() {
    const commits: Record<string, () => void> = {};
    const refusals: Record<string, (error: Error) => void> = {};
    const h = await harness(
      { adt: CHANNEL, lab: CHANNEL },
      {
        instead: (store) => ({
          receive: async (channel, body, options) => {
            const text = new TextDecoder().decode(body);
            if (text.startsWith("SYN-SLOW")) {
              await new Promise<void>((resolve, reject) => {
                commits[text] = resolve;
                refusals[text] = reject;
              });
            }
            return store.receive(channel, body, options);
          },
        }),
      },
    );
    return {
      ...h,
      commit: (text: string) => commits[text]?.(),
      refuse: (text: string) => refusals[text]?.(new Error("synthetic")),
    };
  }

  it("holds up no other channel, and its own only until the next poll", async () => {
    const h = await slowStore();
    await asleep(h);
    const slow = h.from["adt"]?.send("SYN-SLOW");
    await h.from["adt"]?.send("SYN-1");
    for (const name of names(3, "LAB")) await h.from["lab"]?.send(name);
    await eventually(() => h.to["lab"]?.sent.length === 3 && h.clock.parkedUntil(AT + HOUR));
    expect(h.to["lab"]?.sent).toEqual(names(3, "LAB"));
    expect(h.to["adt"]?.sent).toEqual([]);
    // Nothing runs again and again while it waits.
    await sleep(20);
    const calls = total(h.calls);
    const waits = h.clock.asked.length;
    await sleep(50);
    expect(total(h.calls)).toBe(calls);
    expect(h.clock.asked).toHaveLength(waits);
    // A full pass does not wait for it, as before.
    h.clock.advance(HOUR);
    await eventually(() => h.to["adt"]?.sent.length === 1 && h.clock.parkedUntil(AT + 2 * HOUR));
    // The next message still waits for the one being stored.
    await h.from["adt"]?.send("SYN-2");
    await sleep(20);
    expect(h.to["adt"]?.sent).toEqual(["SYN-1"]);
    h.commit("SYN-SLOW");
    await slow;
    await eventually(() => h.to["adt"]?.sent.length === 3);
    expect(h.to["adt"]?.sent).toEqual(["SYN-1", "SYN-2", "SYN-SLOW"]);
    expect(h.clock.now).toBe(AT + HOUR);
  });

  it("does not hold its own channel up for messages that start being stored later", async () => {
    const h = await slowStore();
    await asleep(h);
    const first = h.from["adt"]?.send("SYN-SLOW-1");
    await h.from["adt"]?.send("SYN-1");
    // The loop waits for the first by now, and not for this one.
    await sleep(20);
    const second = h.from["adt"]?.send("SYN-SLOW-2");
    h.commit("SYN-SLOW-1");
    await first;
    await eventually(() => h.to["adt"]?.sent.length === 2 && h.clock.parkedUntil(AT + HOUR));
    expect(h.to["adt"]?.sent).toEqual(["SYN-1", "SYN-SLOW-1"]);
    // One stored after that does wait for the second.
    await h.from["adt"]?.send("SYN-2");
    await sleep(20);
    expect(h.to["adt"]?.sent).toHaveLength(2);
    h.commit("SYN-SLOW-2");
    await second;
    await eventually(() => h.to["adt"]?.sent.length === 4);
    expect(h.to["adt"]?.sent.slice(2)).toEqual(["SYN-2", "SYN-SLOW-2"]);
    expect(h.clock.now).toBe(AT);
  });

  it("holds a message with no facts only for those being stored when it was read", async () => {
    const h = await slowStore();
    await h.store.receive("adt", bytes("SYN-EARLIER"), {});
    const first = h.from["adt"]?.send("SYN-SLOW-1");
    await asleep(h);
    const second = h.from["adt"]?.send("SYN-SLOW-2");
    await sleep(20);
    expect(h.to["adt"]?.sent).toEqual([]);
    // Refused, so it wakes nothing by itself.
    h.refuse("SYN-SLOW-1");
    await expect(first).rejects.toThrow("synthetic");
    await eventually(() => h.to["adt"]?.sent.length === 1);
    expect(h.to["adt"]?.sent).toEqual(["SYN-EARLIER"]);
    expect(h.clock.now).toBe(AT);
    h.commit("SYN-SLOW-2");
    await second;
  });

  it("is logged once for each stall, and when the last has ended, with no content", async () => {
    const h = await slowStore();
    const stall = { event: "receive-stalled", channel: "adt", limitMs: 30_000, waiting: 1 };
    /** Every line about a stall, as logged but for the logger's own fields. */
    const stalls = () =>
      h.events
        .filter(({ event }) => event === "receive-stalled" || event === "receive-resumed")
        .map((line) =>
          Object.fromEntries(
            Object.entries(line).filter(
              ([key]) => !["level", "time", "pid", "hostname"].includes(key),
            ),
          ),
        );
    const first = h.from["adt"]?.send("SYN-SLOW-1");
    h.clock.now += 30_000;
    await h.engine.tick();
    await h.engine.tick();
    expect(stalls()).toEqual([stall]);
    // Two more, later: not logged while they are young, and then in one line, with the first.
    const second = h.from["adt"]?.send("SYN-SLOW-2");
    const third = h.from["adt"]?.send("SYN-SLOW-3");
    h.clock.now += 29_999;
    await h.engine.tick();
    expect(stalls()).toEqual([stall]);
    h.clock.now += 1;
    await h.engine.tick();
    await h.engine.tick();
    expect(stalls()).toEqual([stall, { ...stall, waiting: 3 }]);
    // It ends when the store has answered for the last, a refusal among them.
    h.commit("SYN-SLOW-1");
    await first;
    h.refuse("SYN-SLOW-2");
    await expect(second).rejects.toThrow("synthetic");
    expect(stalls()).toHaveLength(2);
    h.clock.now += 5_000.4;
    h.commit("SYN-SLOW-3");
    await third;
    expect(stalls().slice(2)).toEqual([
      { event: "receive-resumed", channel: "adt", waitedMs: 35_000 },
    ]);
    // A message stored in time ends nothing, and the next stall is logged as the first was.
    await h.from["adt"]?.send("SYN-1");
    const last = h.from["adt"]?.send("SYN-SLOW-4");
    h.clock.now += 30_000;
    await h.engine.tick();
    expect(stalls().slice(3)).toEqual([stall]);
    h.commit("SYN-SLOW-4");
    await last;
    expect(stalls()).toHaveLength(5);
  });

  it("is waited for when the run stops, and its message is delivered", async () => {
    const h = await slowStore();
    const { stop, running } = await asleep(h);
    const slow = h.from["adt"]?.send("SYN-SLOW");
    stop();
    await sleep(20);
    h.commit("SYN-SLOW");
    await slow;
    await running;
    expect(h.to["adt"]?.sent).toEqual(["SYN-SLOW"]);
  });

  it("holds up no other channel when a full pass finds a message with no facts", async () => {
    const h = await slowStore();
    // Stored before this engine started, so what its source knew is not here.
    await h.store.receive("adt", bytes("SYN-EARLIER"), {});
    const slow = h.from["adt"]?.send("SYN-SLOW");
    await h.from["lab"]?.send("LAB-1");
    await asleep(h);
    expect(h.to["lab"]?.sent).toEqual(["LAB-1"]);
    await h.from["lab"]?.send("LAB-2");
    await eventually(() => h.to["lab"]?.sent.length === 2);
    expect(h.to["adt"]?.sent).toEqual([]);
    h.commit("SYN-SLOW");
    await slow;
    await eventually(() => h.to["adt"]?.sent.length === 2);
    expect(h.to["adt"]?.sent).toEqual(["SYN-EARLIER", "SYN-SLOW"]);
    expect(h.clock.now).toBe(AT);
  });
});

describe("a poll that fails", () => {
  it("ends the run when it fails during a delivery of a pass a message woke", async () => {
    const h = await harness();
    let fail!: (error: Error) => void;
    const source = h.from["adt"] as Listener;
    source.poll = () => new Promise((_, reject) => (fail = reject));
    const { running } = await asleep(h);
    const release = h.to["adt"]?.hang();
    await source.send("SYN-1");
    await eventually(() => h.to["adt"]?.attempts === 1);
    fail(Object.assign(new Error("synthetic"), { code: "ESYNTH" }));
    await sleep(20);
    release?.();
    await expect(running).rejects.toMatchObject({ code: "ESYNTH" });
    expect(h.clock.now).toBe(AT);
  });
});

describe("a stop", () => {
  it("ends a waiting loop at once, and delivers a message stored just before it", async () => {
    const h = await harness();
    const { stop, running } = await asleep(h);
    await h.from["adt"]?.send("SYN-1");
    stop();
    await running;
    expect(h.to["adt"]?.sent).toEqual(["SYN-1"]);
    expect(h.clock.parked).toBe(0);
    expect(h.clock.now).toBe(AT);
    // Nothing is left to wake once the run is over.
    await h.from["adt"]?.send("SYN-2");
    await sleep(20);
    expect(h.to["adt"]?.sent).toEqual(["SYN-1"]);
  });

  it("ends at its drain timeout with messages waiting behind a delivery that hangs", async () => {
    const h = await harness(undefined, { project: "drain:\n  timeout: 200ms\n" });
    const { stop, running } = await asleep(h);
    const release = h.to["adt"]?.hang();
    await h.from["adt"]?.send("SYN-1");
    await eventually(() => h.to["adt"]?.attempts === 1);
    await h.from["adt"]?.send("SYN-2");
    stop();
    await running;
    release?.();
    expect(h.to["adt"]?.sent).toEqual([]);
    // Both are still stored, for the next start.
    expect((await h.store.messageCounts("adt")).received).toBe(1);
    expect((await h.store.deliveryCounts("adt")).pending).toBe(1);
  });
});

for (const database of TEST_DATABASES) {
  describe.skipIf(!available(database))(`the loop's wake on ${database.label}`, () => {
    /** An engine on two channels, running on Node's timers, and a second connection as a process has. */
    async function live(pollInterval: string) {
      const root = await makeProject({
        "pathways.yaml": `defaults:\n  pollInterval: ${pollInterval}\n`,
        "channels/adt/channel.yaml": CHANNEL,
        "channels/lab/channel.yaml": CHANNEL,
      });
      const project = await loadProject(root);
      const storage = await testStorage(database, project.databaseFile);
      const [store, elsewhere] = [await storage.open(), await storage.open()];
      stores.push(store, elsewhere);
      const from: Record<string, Listener> = { adt: new Listener(), lab: new Listener() };
      const to: Record<string, Recorder> = { adt: new Recorder(), lab: new Recorder() };
      // A clock that stands still: a wait that ends by its timer is a pass due, whatever it reads.
      const now = Date.now();
      const engine = new Engine({
        project,
        store,
        logger: captureLogger().logger,
        env: {},
        now: () => now,
        connectors: ({ name }) => ({
          source: from[name] as Listener,
          destinations: [to[name] as Recorder],
        }),
      });
      engines.push(engine);
      await engine.start();
      run(engine);
      return { from, to, elsewhere };
    }

    it("delivers each channel's messages in order, long before the next poll", async () => {
      const { from, to } = await live("1h");
      // Each sender waits for its answer before the next, as one connection does.
      await Promise.all(
        ["adt", "lab"].map(async (channel) => {
          for (const name of names(25, channel)) await from[channel]?.send(name);
        }),
      );
      await eventually(
        () => to["adt"]?.sent.length === 25 && to["lab"]?.sent.length === 25,
        20_000,
      );
      expect(to["adt"]?.sent).toEqual(names(25, "adt"));
      expect(to["lab"]?.sent).toEqual(names(25, "lab"));
    }, 30_000);

    it("delivers what another process stored at the next poll", async () => {
      const { from, to, elsewhere } = await live("100ms");
      await from["adt"]?.send("SYN-HERE");
      await elsewhere.receive("lab", bytes("SYN-ELSEWHERE"), {});
      await eventually(() => to["adt"]?.sent.length === 1 && to["lab"]?.sent.length === 1, 10_000);
      expect(to["lab"]?.sent).toEqual(["SYN-ELSEWHERE"]);
    }, 30_000);
  });
}
