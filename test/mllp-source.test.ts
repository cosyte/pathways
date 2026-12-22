import { connect } from "node:net";
import { setTimeout as sleep } from "node:timers/promises";

import { MllpConnectionError, type MllpServer } from "@cosyte/mllp";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";

import {
  MllpDestination,
  MllpSource,
  readHeader,
  type MllpEvent,
  type MllpSourceOptions,
} from "../src/connectors/mllp.js";
import { PassFailed, type MessageSink, type ReceiveOptions } from "../src/connectors/types.js";
import {
  ADT_A01,
  ADT_A08,
  joinedResults,
  SECOND_HEADER_BEHIND,
  SECOND_HEADER_JOINED,
} from "./_helpers/helpers.js";
import { errOf, exchange, msaOf, OPENSSL, TLS_TESTS } from "./_helpers/mllp-helpers.js";
import { makeCertificates, removeCertificates, type Certificates } from "./_helpers/net-helpers.js";

const sources: MllpSource[] = [];

afterEach(async () => {
  await Promise.all(sources.splice(0).map((source) => source.stop()));
});

interface Received {
  readonly body: string;
  readonly options: ReceiveOptions | undefined;
}

/** A sink that records what it is given; `behave` can delay or fail each call. */
function recordingSink(behave?: (index: number) => Promise<void>): {
  sink: MessageSink;
  received: Received[];
  calls: () => number;
} {
  const received: Received[] = [];
  let calls = 0;
  return {
    received,
    calls: () => calls,
    sink: {
      receive: async (body, options) => {
        const index = calls;
        calls += 1;
        await behave?.(index);
        received.push({ body: Buffer.from(body).toString("latin1"), options });
        return received.length;
      },
    },
  };
}

async function startSource(
  sink: MessageSink,
  options: Partial<MllpSourceOptions> = {},
): Promise<{ source: MllpSource; port: number; events: MllpEvent[] }> {
  const events: MllpEvent[] = [];
  const source = new MllpSource({
    host: "127.0.0.1",
    port: 0,
    tls: undefined,
    onEvent: (event) => events.push(event),
    ...options,
  });
  sources.push(source);
  await source.start(sink);
  return { source, port: source.port ?? 0, events };
}

const VT = "\u000b";
const FS = "\u001c";

/** `text` framed by hand, since the library refuses to frame a body that holds a VT or an FS. */
const framedByHand = (text: string): Buffer => Buffer.from(`${VT}${text}${FS}\r`, "latin1");

/** A frame of `text` with `stray` in front of its patient's name. */
const strayed = (text: string, stray: string): Buffer =>
  framedByHand(text.replace("TESTPATIENT", `${stray}TESTPATIENT`));

const MSG = (n: number): string => ADT_A01.replace("MSG00001", `MSG0000${n}`);

/** Waits until `check` holds, for at most `ms`. */
async function until(check: () => boolean, ms = 3_000): Promise<void> {
  for (const end = Date.now() + ms; !check() && Date.now() < end;) await sleep(5);
}

/** Whether a body holds an MLLP start or end byte, which the frame reader acts on. */
function framed(body: string): boolean {
  return body.includes("\u000b") || body.includes("\u001c");
}

describe("MllpSource", () => {
  it("stores each message before it answers AA, echoing the message's control ID", async () => {
    const order: string[] = [];
    const { sink, received } = recordingSink(async () => {
      order.push("storing");
      await sleep(100);
      order.push("stored");
    });
    const { port, events } = await startSource(sink);
    const { replies } = await exchange(port, [ADT_A01], { replies: 1 });
    order.push("acknowledged");

    expect(order).toEqual(["storing", "stored", "acknowledged"]);
    expect(received).toEqual([
      {
        body: ADT_A01,
        options: {
          duplicateKey: "SYNTH|TESTFAC\u0000MSG00001",
          // Over plain TCP there is no certificate, so no TLS peer.
          source: { remoteAddress: "127.0.0.1" },
        },
      },
    ]);
    const [ack = ""] = replies;
    expect(msaOf(ack)).toEqual(["AA", "MSG00001"]);
    // Sender and receiver swap sides; no ERR segment on a positive ACK.
    expect(ack).toMatch(/^MSH\|\^~\\&\|LAB\|TESTFAC\|SYNTH\|TESTFAC\|/);
    expect(errOf(ack)).toBeUndefined();
    expect(events).toContainEqual(
      expect.objectContaining({ event: "mllp-listening", port, tls: false }),
    );
  });

  it("by default sends no ACK when storing fails, and closes the connection", async () => {
    const { sink, calls } = recordingSink(() => Promise.reject(new Error("synthetic disk full")));
    const { port, events } = await startSource(sink);
    // Two messages at once: the second is never stored, so it cannot overtake the first.
    const result = await exchange(port, [MSG(1), MSG(2)], { replies: 1 });

    expect(result).toEqual({ replies: [], closed: true });
    expect(calls()).toBe(1);
    const failed = events.find((e) => e.event === "mllp-store-failed");
    expect(failed).toEqual({
      level: "warn",
      event: "mllp-store-failed",
      name: "Error",
      code: undefined,
      onStoreFailure: "close",
    });
    expect(JSON.stringify(events)).not.toContain("synthetic");
  });

  it("sends no ACK and closes the connection when handling a message fails past storing it", async () => {
    const { sink, received } = recordingSink();
    const events: MllpEvent[] = [];
    const { port } = await startSource(sink, {
      onEvent: (event) => {
        events.push(event);
        // The report of an unreadable message fails, once: the next report is the failure's own.
        if (event.event === "mllp-unreadable") throw new TypeError("synthetic report failure");
      },
    });
    const result = await exchange(port, ["not an HL7 message"], { replies: 1 });
    expect(result).toEqual({ replies: [], closed: true });
    expect(received).toHaveLength(1);
    expect(events.at(-1)).toEqual({
      level: "warn",
      event: "mllp-source-failed",
      name: "TypeError",
      code: undefined,
    });
  });

  it("warns when it listens on every interface", async () => {
    const { sink } = recordingSink();
    const { events } = await startSource(sink, { host: "0.0.0.0" });
    expect(events).toContainEqual({
      level: "warn",
      event: "mllp-security-warning",
      code: "MLLP_BIND_ALL_INTERFACES",
    });
  });

  it.each(["AE", "AR"] as const)(
    "answers %s when storing fails and onStoreFailure says so",
    async (code) => {
      const { sink } = recordingSink(() => Promise.reject(new Error("synthetic")));
      const { port } = await startSource(sink, { onStoreFailure: code });
      const { replies, closed } = await exchange(port, [ADT_A01, "not a message"], {
        replies: 2,
      });
      expect(closed).toBe(false);
      // Correlated when the header could be read; otherwise MSA-2 is left empty.
      expect(replies.map(msaOf)).toEqual([
        [code, "MSG00001"],
        [code, ""],
      ]);
      expect(replies.map(errOf)).toEqual(["207", "207"]);
    },
  );

  it.each([
    ["not an HL7 message", "HL7_NO_MSH_SEGMENT", "", "100"],
    [
      "MSH|^~\\&|SYNTH|TESTFAC|LAB|TESTFAC|20261107120000||ADT^A01||P|2.5.1\rPID|1\r",
      "NO_CONTROL_ID",
      "",
      "101",
    ],
    [ADT_A01 + ADT_A08, "MULTIPLE_MESSAGES", "MSG00001", "100"],
    [`FHS|^~\\&\rBHS|^~\\&\r${ADT_A01}`, "HL7_NO_MSH_SEGMENT", "", "100"],
  ])(
    "stores a message with no usable header as failed and answers AR (%#: %s)",
    async (message, problem, controlId, condition) => {
      const { sink, received } = recordingSink();
      const { port, events } = await startSource(sink);
      const { replies } = await exchange(port, [message], { replies: 1 });

      expect(received).toEqual([{ body: message, options: { failure: `inbound: ${problem}` } }]);
      const [ack = ""] = replies;
      expect(msaOf(ack)).toEqual(["AR", controlId]);
      expect(errOf(ack)).toBe(condition);
      expect(events).toContainEqual({
        level: "warn",
        event: "mllp-unreadable",
        message: 1,
        problem,
      });
    },
  );

  it.each([
    ["msh", ADT_A01 + "msh" + ADT_A08.slice(3)],
    ["Msh", ADT_A01 + "Msh" + ADT_A08.slice(3)],
    [
      "mixed line endings",
      ADT_A01.replaceAll("\r", "\r\n") + "mSh" + ADT_A08.slice(3).replaceAll("\r", "\n"),
    ],
    ["a blank line", `${ADT_A01}\r\nmsh${ADT_A08.slice(3)}`],
  ])(
    "refuses a frame holding a second message whose header is %s, answering AR",
    async (_, message) => {
      const { sink, received } = recordingSink();
      const { port, events } = await startSource(sink);
      const { replies } = await exchange(port, [message], { replies: 1 });

      // Kept as failed, for the operator, and never handed on as a message.
      expect(received).toEqual([
        { body: message, options: { failure: "inbound: MULTIPLE_MESSAGES" } },
      ]);
      const [ack = ""] = replies;
      expect(msaOf(ack)).toEqual(["AR", "MSG00001"]);
      expect(errOf(ack)).toBe("100");
      expect(events).toContainEqual({
        level: "warn",
        event: "mllp-unreadable",
        message: 1,
        problem: "MULTIPLE_MESSAGES",
      });
    },
  );

  it.each([...SECOND_HEADER_BEHIND, ...SECOND_HEADER_JOINED.filter(([, body]) => !framed(body))])(
    "refuses a frame holding a second message whose header stands behind %s, answering AR",
    async (_, message) => {
      const { sink, received } = recordingSink();
      const { port, events } = await startSource(sink);
      const { replies } = await exchange(port, [message], { replies: 1 });

      expect(received).toEqual([
        { body: message, options: { failure: "inbound: MULTIPLE_MESSAGES" } },
      ]);
      const [ack = ""] = replies;
      expect(msaOf(ack)).toEqual(["AR", "MSG00001"]);
      expect(errOf(ack)).toBe("100");
      expect(events).toContainEqual({
        level: "warn",
        event: "mllp-unreadable",
        message: 1,
        problem: "MULTIPLE_MESSAGES",
      });
    },
  );

  // A VT or an FS inside a frame never reaches the parser here: the frame reader refuses such a
  // frame whole, and only an FS that the next frame's VT follows is the end of one. So two results
  // joined by them with no line break reach the sink apart, or not at all, and never as one body
  // holding both patients.
  it.each([
    ["an FS", "\u001c", [], []],
    ["a VT", "\u000b", [], []],
    [
      "an FS and a VT",
      "\u001c\u000b",
      [
        ["MSG00001", undefined],
        ["MSG00002", undefined],
      ],
      ["AA", "AA"],
    ],
  ] as const)(
    "never stores two results joined by %s with no line break as one body",
    async (_, joiner, stored, codes) => {
      const { sink, received } = recordingSink();
      const { port } = await startSource(sink);
      // Framed by hand: the client refuses to frame a body holding VT or FS, and a sender need not.
      const frame = Buffer.concat([
        Buffer.from([0x0b]),
        Buffer.from(joinedResults(joiner), "latin1"),
        Buffer.from([0x1c, 0x0d]),
      ]);
      const { replies } = await exchange(port, [frame], { replies: codes.length });

      expect(
        received.map(({ body, options }) => [
          body.includes("MSG00002") ? "MSG00002" : "MSG00001",
          options?.failure,
        ]),
      ).toEqual(stored);
      for (const { body } of received) {
        expect(body.includes("TEST000001") && body.includes("TEST000002")).toBe(false);
      }
      expect(replies.map((reply) => msaOf(reply)[0])).toEqual(codes);
    },
  );

  it.each([
    ["a VT", VT, "MLLP_PAYLOAD_CONTAINS_VT"],
    ["an FS", FS, "MLLP_PAYLOAD_CONTAINS_FS"],
  ])(
    "refuses a frame with %s inside it whole: nothing stored, no answer, one log event, closed",
    async (_, stray, code) => {
      const { sink, calls } = recordingSink();
      const { port, events } = await startSource(sink);
      const refused = strayed(ADT_A01, stray);
      // A sender that sends the same frame again gets the same outcome, and a line each time.
      for (let i = 0; i < 2; i += 1) {
        expect(await exchange(port, [refused], { replies: 1 })).toEqual({
          replies: [],
          closed: true,
        });
      }

      expect(calls()).toBe(0);
      const offset = 1 + ADT_A01.indexOf("TESTPATIENT");
      expect(events.filter((e) => e.level === "warn")).toEqual([
        { level: "warn", event: "mllp-frame-refused", code, byteOffset: offset },
        { level: "warn", event: "mllp-frame-refused", code, byteOffset: offset },
      ]);
      expect(JSON.stringify(events)).not.toContain("TESTPATIENT");
      // The source takes the next sender's message as before.
      const next = await exchange(port, [MSG(2)], { replies: 1 });
      expect(next.replies.map(msaOf)).toEqual([["AA", "MSG00002"]]);
    },
  );

  it.each([
    ["FS FS CR", `${FS}${FS}\r`],
    ["FS SP CR", `${FS} \r`],
    ["FS NUL", `${FS}\u0000`],
  ])("refuses a frame that ends in %s, which is not the trailer FS CR", async (_, trailer) => {
    const { sink, calls } = recordingSink();
    const { port, events } = await startSource(sink);
    const write = Buffer.from(`${VT}${ADT_A01}${trailer}`, "latin1");
    expect(await exchange(port, [write], { replies: 1 })).toEqual({ replies: [], closed: true });
    expect(calls()).toBe(0);
    expect(events).toContainEqual({
      level: "warn",
      event: "mllp-frame-refused",
      code: "MLLP_PAYLOAD_CONTAINS_FS",
      byteOffset: 1 + ADT_A01.length,
    });
  });

  it("answers in Latin-1 a message that declares it in MSH-18, so MSA-2 echoes the control ID byte for byte", async () => {
    const { sink } = recordingSink();
    const { port } = await startSource(sink);
    const latin1 = ADT_A01.replace("MSG00001", "MSG\u00e901").replace(
      "|P|2.5.1",
      "|P|2.5.1||||||8859/1",
    );
    const { replies } = await exchange(port, [latin1], { replies: 1 });
    expect(msaOf(replies[0] ?? "")).toEqual(["AA", "MSG\u00e901"]);
  });

  it("passes one duplicate key for a repeated sender and control ID, and another for anything else", async () => {
    const { sink, received } = recordingSink();
    const { port } = await startSource(sink);
    const otherSender = ADT_A01.replace("|SYNTH|", "|OTHER|");
    await exchange(port, [ADT_A01, ADT_A01, ADT_A08, otherSender], { replies: 4 });

    const keys = received.map((r) => r.options?.duplicateKey);
    expect(keys[0]).toBe(keys[1]);
    expect(new Set(keys).size).toBe(3);
  });

  it("handles one connection's messages one at a time, in order", async () => {
    let active = 0;
    let most = 0;
    const { sink, received } = recordingSink(async (index) => {
      active += 1;
      most = Math.max(most, active);
      await sleep(index === 0 ? 100 : 0);
      active -= 1;
    });
    const { port } = await startSource(sink);
    const { replies } = await exchange(port, [MSG(1), MSG(2), MSG(3)], { replies: 3 });

    expect(most).toBe(1);
    expect(received.map((r) => r.options?.duplicateKey?.split("\u0000")[1])).toEqual([
      "MSG00001",
      "MSG00002",
      "MSG00003",
    ]);
    expect(replies.map((reply) => msaOf(reply)[1])).toEqual(["MSG00001", "MSG00002", "MSG00003"]);
  });

  it("sends what a custom ACK builder builds, and the default ACK if the builder throws", async () => {
    const { sink } = recordingSink();
    const custom = await startSource(sink, {
      ackBuilder: (request) =>
        Buffer.from(`MSH|^~\\&|CUSTOM\rMSA|${request.code}|${String(request.messageId)}\r`),
    });
    const { replies: built } = await exchange(custom.port, [ADT_A01], { replies: 1 });
    expect(msaOf(built[0] ?? "")).toEqual(["AA", "1"]);

    const failing = await startSource(sink, {
      ackBuilder: () => {
        throw new TypeError("synthetic builder bug");
      },
    });
    const { replies: fallback } = await exchange(failing.port, [ADT_A01], { replies: 1 });
    expect(msaOf(fallback[0] ?? "")).toEqual(["AA", "MSG00001"]);
    expect(failing.events).toContainEqual({
      level: "warn",
      event: "mllp-ack-builder-failed",
      name: "TypeError",
    });
  });

  it("tells a custom ACK builder why a message it stored as failed is refused", async () => {
    const { sink } = recordingSink();
    const { port } = await startSource(sink, {
      ackBuilder: ({ code, reason, problem, messageId }) =>
        Buffer.from(
          `MSH|^~\\&|CUSTOM\rMSA|${code}|${[reason, problem, String(messageId)].join(" ")}\r`,
        ),
    });
    const { replies } = await exchange(port, ["not an HL7 message"], { replies: 1 });
    expect(replies.map(msaOf)).toEqual([["AR", "unreadable HL7_NO_MSH_SEGMENT 1"]]);
  });

  it("reports a port it cannot listen on by code, and rejects the start", async () => {
    const { sink } = recordingSink();
    const { port } = await startSource(sink);
    const events: MllpEvent[] = [];
    const second = new MllpSource({
      host: "127.0.0.1",
      port,
      tls: undefined,
      onEvent: (event) => events.push(event),
    });
    await expect(second.start(sink)).rejects.toThrow();
    expect(events).toEqual([
      { level: "warn", event: "mllp-source-error", name: "Error", code: "EADDRINUSE" },
    ]);
  });

  it("closes the connection when the ACK cannot be framed", async () => {
    const { sink, received } = recordingSink();
    const { port, events } = await startSource(sink, {
      ackBuilder: () => Promise.resolve(Uint8Array.from([0x4d, 0x0b, 0x41])),
    });
    const result = await exchange(port, [ADT_A01], { replies: 1 });
    expect(result).toEqual({ replies: [], closed: true });
    expect(received).toHaveLength(1);
    expect(events).toContainEqual(
      expect.objectContaining({ event: "mllp-ack-unsendable", code: "MLLP_PAYLOAD_CONTAINS_VT" }),
    );
  });

  it("finishes storing and answering what it has before it stops, and ignores what arrives meanwhile", async () => {
    const { sink, received, calls } = recordingSink((index) => sleep(index === 0 ? 200 : 0));
    const { source, port } = await startSource(sink);
    const first = exchange(port, [MSG(1)], { replies: 1 });
    while (calls() === 0) await sleep(5);
    const stopping = source.stop();
    const late = await exchange(port, [MSG(2)], { replies: 1, timeoutMs: 150 });
    await stopping;

    expect(msaOf((await first).replies[0] ?? "")).toEqual(["AA", "MSG00001"]);
    expect(late.replies).toEqual([]);
    expect(received).toHaveLength(1);
    expect(source.port).toBeUndefined();
  });

  it("reports a peer that does not speak MLLP, by code only", async () => {
    const { sink, received } = recordingSink();
    const { port, events } = await startSource(sink);
    await exchange(port, [Buffer.from("GET / HTTP/1.0\r\n\r\n")], { replies: 1, timeoutMs: 500 });
    expect(received).toEqual([]);
    expect(events.find((e) => e.event === "mllp-source-error")).toMatchObject({
      level: "warn",
      code: expect.stringMatching(/^MLLP_[A-Z_]+$/) as unknown,
    });
  });
});

describe("MllpSource, with a message stored and bytes behind it that end the connection", () => {
  const good = (n: number): Buffer => framedByHand(MSG(n));
  const bad = strayed(MSG(9), VT);

  it.each([
    ["a frame with a VT inside it", bad],
    ["a frame with an FS inside it", strayed(MSG(9), FS)],
    ["bytes outside a frame", Buffer.from("stray bytes")],
  ])("answers the message before it closes on %s in the same write", async (_, behind) => {
    const { sink, received } = recordingSink();
    const { port, events } = await startSource(sink);
    const result = await exchange(port, [Buffer.concat([good(1), behind])], { replies: 2 });

    expect(result.replies.map(msaOf)).toEqual([["AA", "MSG00001"]]);
    expect(result.closed).toBe(true);
    expect(received.map((r) => r.body)).toEqual([MSG(1)]);
    // Every message was answered, so there is nothing more to say.
    expect(events.map((e) => e.event)).not.toContain("mllp-closed-unanswered");
  });

  it("answers every message that came before it, in order, however slow the store", async () => {
    const { sink, received } = recordingSink(() => sleep(100));
    const { port } = await startSource(sink);
    const write = Buffer.concat([good(1), good(2), good(3), bad, good(4)]);
    const result = await exchange(port, [write], { replies: 4 });

    // What came behind the refused frame is neither stored nor answered.
    expect(result.replies.map(msaOf)).toEqual([
      ["AA", "MSG00001"],
      ["AA", "MSG00002"],
      ["AA", "MSG00003"],
    ]);
    expect(result.closed).toBe(true);
    expect(received.map((r) => r.body)).toEqual([MSG(1), MSG(2), MSG(3)]);
  });

  it("sends no AA for a message whose store fails while the connection is held open", async () => {
    const failing = (): ReturnType<typeof recordingSink> =>
      recordingSink(async (index) => {
        await sleep(50);
        if (index === 1) throw new Error("synthetic disk full");
      });
    const write = Buffer.concat([good(1), good(2), good(3), bad]);

    const closing = failing();
    const { port, events } = await startSource(closing.sink);
    const result = await exchange(port, [write], { replies: 4 });
    expect(result.replies.map(msaOf)).toEqual([["AA", "MSG00001"]]);
    expect(result.closed).toBe(true);
    // The third is not stored either, so it cannot overtake the second.
    expect(closing.calls()).toBe(2);
    // We closed it over the store, which has its own line, not over a wait that ran out.
    expect(events.map((e) => e.event)).toContain("mllp-store-failed");
    expect(events.map((e) => e.event)).not.toContain("mllp-closed-unanswered");

    const answering = failing();
    const second = await startSource(answering.sink, { onStoreFailure: "AE" });
    const answered = await exchange(second.port, [write], { replies: 4 });
    expect(answered.replies.map(msaOf)).toEqual([
      ["AA", "MSG00001"],
      ["AE", "MSG00002"],
      ["AA", "MSG00003"],
    ]);
    expect(answered.closed).toBe(true);
  });

  it("on a channel that stores nothing, answers AA only for what every destination accepted", async () => {
    const { sink } = recordingSink(async (index) => {
      await sleep(50);
      if (index === 1) throw new PassFailed("DESTINATION_REJECTED", true);
      if (index === 2) throw new PassFailed("DESTINATION_FAILED", false);
    });
    const { port } = await startSource(sink);
    const write = Buffer.concat([good(1), good(2), good(3), good(4), bad]);
    const result = await exchange(port, [write], { replies: 5 });
    expect(result.replies.map(msaOf)).toEqual([
      ["AA", "MSG00001"],
      ["AE", "MSG00002"],
    ]);
    expect(result.closed).toBe(true);
  });

  it("keeps the message, and serves other senders, when the sender hangs up meanwhile", async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { sink, received, calls } = recordingSink((index) =>
      index === 0 ? held : Promise.resolve(),
    );
    const { source, port, events } = await startSource(sink);
    const socket = connect({ host: "127.0.0.1", port });
    socket.on("error", () => undefined);
    socket.write(Buffer.concat([good(1), bad]));
    await until(() => calls() === 1);
    socket.destroy();
    await until(() => source.openConnections === 0);
    release();
    await until(() => received.length === 1);

    expect(received.map((r) => r.body)).toEqual([MSG(1)]);
    const next = await exchange(port, [MSG(2)], { replies: 1 });
    expect(next.replies.map(msaOf)).toEqual([["AA", "MSG00002"]]);
    expect(events.filter((e) => e.event === "mllp-source-failed")).toEqual([]);
  });

  it("answers the message when the source stops while the connection is held open", async () => {
    const { sink, received, calls } = recordingSink(() => sleep(200));
    const { source, port } = await startSource(sink);
    const sending = exchange(port, [Buffer.concat([good(1), bad])], { replies: 2 });
    await until(() => calls() === 1);
    await source.stop();

    expect(received).toHaveLength(1);
    const { replies, closed } = await sending;
    expect(replies.map(msaOf)).toEqual([["AA", "MSG00001"]]);
    expect(closed).toBe(true);
  });

  it("closes without an answer once drainTimeoutMs is up, when the store never answers", async () => {
    const { sink, received, calls } = recordingSink(() => new Promise<void>(() => undefined));
    const { source, port, events } = await startSource(sink, { drainTimeoutMs: 200 });
    const began = Date.now();
    const result = await exchange(port, [Buffer.concat([good(1), bad])], { replies: 1 });

    expect(result).toEqual({ replies: [], closed: true });
    // Held for the bound, less a little for the timer's own rounding.
    expect(Date.now() - began).toBeGreaterThanOrEqual(190);
    expect(calls()).toBe(1);
    expect(received).toEqual([]);
    await until(() => source.openConnections === 0);
    expect(source.openConnections).toBe(0);
    expect(events.filter((e) => e.level === "warn")).toEqual([
      expect.objectContaining({ event: "mllp-frame-refused" }),
      { level: "warn", event: "mllp-closed-unanswered", messages: 1 },
    ]);
  });

  it("once the wait is cut off, finishes the message it is storing and starts none behind it", async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { sink, received, calls } = recordingSink((index) =>
      index === 1 ? held : Promise.resolve(),
    );
    const { port, events } = await startSource(sink, { drainTimeoutMs: 200 });
    const write = Buffer.concat([good(1), good(2), good(3), good(4), bad]);
    const result = await exchange(port, [write], { replies: 5 });
    release();
    await until(() => received.length === 2);
    await sleep(50);

    expect(result.replies.map(msaOf)).toEqual([["AA", "MSG00001"]]);
    expect(result.closed).toBe(true);
    // The sender, with no answer to the last three, sends them again.
    expect(received.map((r) => r.body)).toEqual([MSG(1), MSG(2)]);
    expect(calls()).toBe(2);
    expect(events.filter((e) => e.event === "mllp-closed-unanswered")).toEqual([
      { level: "warn", event: "mllp-closed-unanswered", messages: 3 },
    ]);
    expect(JSON.stringify(events)).not.toContain("MSG0000");
  });

  it("still stores every message of a sender that hung up, past the receive timeout too", async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { sink, received, calls } = recordingSink((index) =>
      index === 0 ? held : Promise.resolve(),
    );
    const { source, port, events } = await startSource(sink, { receiveTimeoutMs: 300 });
    const socket = connect({ host: "127.0.0.1", port });
    socket.on("error", () => undefined);
    socket.write(Buffer.concat([good(1), good(2), good(3)]));
    await until(() => calls() === 1);
    socket.destroy();
    await until(() => source.openConnections === 0);
    await sleep(400);
    release();
    await until(() => received.length === 3);

    expect(received.map((r) => r.body)).toEqual([MSG(1), MSG(2), MSG(3)]);
    expect(events.map((e) => e.event)).not.toContain("mllp-closed-unanswered");
  });
});

describe("MllpSource, cutting off a connection whose message is not answered yet", () => {
  const never = (): ReturnType<typeof recordingSink> =>
    recordingSink(() => new Promise<void>(() => undefined));

  it("says so once at a stop whose drain timeout is up, and logs no error for it", async () => {
    const { sink, calls } = never();
    const { source, port, events } = await startSource(sink, { drainTimeoutMs: 200 });
    const sending = exchange(port, [MSG(1), MSG(2)], { replies: 1 });
    await until(() => calls() === 1);
    await source.stop();

    expect(await sending).toEqual({ replies: [], closed: true });
    expect(events.filter((e) => e.level === "warn")).toEqual([
      { level: "warn", event: "mllp-closed-unanswered", messages: 2 },
    ]);
  });

  it("logs the code of a connection the sender reset while the source was stopping", async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { sink, calls } = recordingSink(() => held);
    const { source, port, events } = await startSource(sink);
    const socket = connect({ host: "127.0.0.1", port });
    socket.on("error", () => undefined);
    socket.write(framedByHand(MSG(1)));
    await until(() => calls() === 1);
    const stopping = source.stop();
    socket.resetAndDestroy();
    await until(() => events.some((e) => e.event === "mllp-source-error"));
    release();
    await stopping;

    expect(events.filter((e) => e.level === "warn")).toEqual([
      {
        level: "warn",
        event: "mllp-source-error",
        name: "MllpConnectionError",
        code: "ECONNRESET",
      },
      { level: "warn", event: "mllp-closed-unanswered", messages: 1 },
    ]);
  });

  it("says so once when the sender closes first while the source is stopping, and stores both", async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const { sink, received, calls } = recordingSink(() => held);
    const { source, port, events } = await startSource(sink);
    const socket = connect({ host: "127.0.0.1", port });
    socket.on("error", () => undefined);
    socket.write(Buffer.concat([framedByHand(MSG(1)), framedByHand(MSG(2))]));
    await until(() => calls() === 1);
    const stopping = source.stop();
    socket.end();
    await until(() => events.some((e) => e.event === "mllp-closed-unanswered"));
    release();
    await stopping;

    expect(received.map((r) => r.body)).toEqual([MSG(1), MSG(2)]);
    expect(events.filter((e) => e.level === "warn")).toEqual([
      { level: "warn", event: "mllp-closed-unanswered", messages: 2 },
    ]);
  });

  it("logs any other connection error, with a code or without", async () => {
    const { source, events } = await startSource(recordingSink().sink);
    const { server } = source as unknown as { server: MllpServer };
    const error = new MllpConnectionError("synthetic", {
      cause: new Error("synthetic"),
      phase: "receive",
    });
    server.emit("error", { connectionId: "1", error });
    server.emit("error", { connectionId: "1", error: new Error("synthetic") });
    expect(events.filter((e) => e.level === "warn").map((e) => [e.event, e["name"]])).toEqual([
      ["mllp-source-error", "MllpConnectionError"],
      ["mllp-source-error", "Error"],
    ]);
  });

  it("says so once when the receive timeout closes it", async () => {
    const { sink } = never();
    const { port, events } = await startSource(sink, {
      receiveTimeoutMs: 200,
      drainTimeoutMs: 200,
    });
    expect(await exchange(port, [MSG(1)], { replies: 1 })).toEqual({ replies: [], closed: true });
    expect(events.filter((e) => e.level === "warn")).toEqual([
      { level: "warn", event: "mllp-closed-unanswered", messages: 1 },
    ]);
  });
});

describe.skipIf(!OPENSSL)(`MllpSource ${TLS_TESTS}`, () => {
  let certs: Certificates;
  beforeAll(() => {
    certs = makeCertificates();
  });
  afterAll(() => {
    removeCertificates(certs);
  });

  it("answers a client that verifies it", async () => {
    const { sink, received } = recordingSink();
    const { port, events } = await startSource(sink, {
      tls: { cert: certs.serverCert, key: certs.serverKey, ca: undefined },
    });
    const { replies } = await exchange(port, [ADT_A01], { replies: 1, tls: { ca: certs.ca } });
    expect(msaOf(replies[0] ?? "")).toEqual(["AA", "MSG00001"]);
    expect(received).toHaveLength(1);
    // No ca, so no client certificate is asked for, and the transform is told of no TLS peer.
    expect(received[0]?.options?.source).toEqual({ remoteAddress: "127.0.0.1" });
    expect(events).toContainEqual(expect.objectContaining({ event: "mllp-listening", tls: true }));
  });

  it("with a ca, takes a client certificate it signed, and refuses others at the handshake", async () => {
    const { sink, received } = recordingSink();
    const { port, events } = await startSource(sink, {
      tls: { cert: certs.serverCert, key: certs.serverKey, ca: certs.ca },
    });

    const accepted = await exchange(port, [MSG(1)], {
      replies: 1,
      tls: { ca: certs.ca, cert: certs.clientCert, key: certs.clientKey },
    });
    expect(msaOf(accepted.replies[0] ?? "")).toEqual(["AA", "MSG00001"]);
    // The transform reads the common name of the certificate the client presented.
    expect(received[0]?.options?.source).toEqual({
      remoteAddress: "127.0.0.1",
      tlsPeerSubject: "localhost",
    });

    const without = await exchange(port, [MSG(2)], { replies: 1, tls: { ca: certs.ca } });
    expect(without).toEqual({ replies: [], closed: true });
    const otherCa = await exchange(port, [MSG(3)], {
      replies: 1,
      tls: { ca: certs.ca, cert: certs.otherClientCert, key: certs.otherClientKey },
    });
    expect(otherCa).toEqual({ replies: [], closed: true });

    expect(received).toHaveLength(1);
    for (
      let i = 0;
      i < 50 && events.filter((e) => e.event === "mllp-tls-refused").length < 2;
      i += 1
    ) {
      await sleep(10);
    }
    expect(events.filter((e) => e.event === "mllp-tls-refused")).toHaveLength(2);
  });

  // Pathways to Pathways, natively on each system CI runs: an MLLP destination sends to an MLLP
  // source over mutual TLS. Every listen names its host and asks for port 0, and the port the
  // system gave is read back, so the test never guesses at a free port another process can take
  // first.
  it("carries a message from a destination to a source and its ACK back, over mutual TLS", async () => {
    const { sink, received } = recordingSink();
    const { source, port } = await startSource(sink, {
      host: "127.0.0.1",
      port: 0,
      tls: { cert: certs.serverCert, key: certs.serverKey, ca: certs.ca },
    });
    expect(port).toBeGreaterThan(0);
    expect(source.port).toBe(port);
    const sender = new MllpDestination({
      host: "127.0.0.1",
      port,
      tls: { ca: certs.ca, cert: certs.clientCert, key: certs.clientKey },
      ackTimeoutMs: 5_000,
    });
    try {
      await sender.deliver({ messageId: 1, seq: 0, body: Buffer.from(ADT_A01, "latin1") });
      await sender.deliver({ messageId: 2, seq: 0, body: Buffer.from(ADT_A08, "latin1") });
    } finally {
      await sender.stop();
    }
    expect(received.map((r) => r.body)).toEqual([ADT_A01, ADT_A08]);
  });
});

describe("readHeader", () => {
  it("finds no control ID in an MSH that stops short of MSH-10", () => {
    expect(readHeader(Buffer.from("MSH|^~\\&|SYNTH|TESTFAC\r"))).toMatchObject({
      problem: "NO_CONTROL_ID",
      controlId: undefined,
      duplicateKey: undefined,
    });
  });

  it("skips blank lines before the header and reads MSH-10 whole", () => {
    const reading = readHeader(Buffer.from(`\r\n${ADT_A01.replace("MSG00001", "A^B")}`));
    expect(reading).toMatchObject({ problem: undefined, controlId: "A^B" });
    expect(reading.duplicateKey).toBe("SYNTH|TESTFAC\u0000A^B");
  });
});
