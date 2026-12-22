// The warnings before a certificate Pathways uses expires: which certificates are read, what each
// line says, and the daily check, which reads no file again. Every certificate is made here, now.
import { spawnSync } from "node:child_process";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { EXIT, run } from "../src/cli.js";
import { loadProject } from "../src/config/load.js";
import {
  CERTIFICATE_CHECK_MS,
  CertificateWatch,
  channelCertificates,
  engineCertificates,
} from "../src/engine/certificates.js";
import { Secrets } from "../src/secrets/resolve.js";
import { datedCertificate } from "./_helpers/dated-certificates.js";
import { captureLogger, cleanUp, makeProject } from "./_helpers/helpers.js";
import { OPENSSL } from "./_helpers/mllp-helpers.js";
import { onPickedPorts, orTaken } from "./_helpers/net-helpers.js";

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  await cleanUp();
});

const DAY = 24 * 60 * 60 * 1000;
/** A whole second, as a certificate's dates are. */
const NOW = Date.parse("2026-06-01T12:00:00.000Z");
const at = (days: number): Date => new Date(NOW + days * DAY);
const cert = (from: number, to: number): string => datedCertificate(at(from), at(to)).cert;

/** An MLLP source that lists its senders' CA, and a destination that sends nowhere. */
const CHANNEL = `
source:
  mllp:
    port: 2575
    tls: { cert: ../../tls/server.pem, key: ../../tls/server.key, ca: ../../tls/ca.pem }
format: hl7v2
destinations:
  - file: { dir: ../../data/outbox }
`;

/** What the watch logs at NOW for the MLLP source's certificate, the CA being fine. */
async function linesFor(server: string | undefined): Promise<Record<string, unknown>[]> {
  const root = await makeProject({
    "pathways.yaml": "encryption: none\n",
    "channels/adt/channel.yaml": CHANNEL,
    "tls/ca.pem": cert(-1, 365),
    ...(server === undefined ? {} : { "tls/server.pem": server }),
  });
  const { logger, events, lines } = captureLogger();
  const watch = new CertificateWatch({ logger, now: () => NOW });
  watch.add(channelCertificates(await loadProject(root), new Secrets({}), false));
  watch.stop();
  // The configuration key names the file: its path never does.
  expect(lines.join("")).not.toContain("server.pem");
  return events.map(said);
}

/** A log line without what pino adds to each. */
function said(event: Record<string, unknown>): Record<string, unknown> {
  const { time: _time, pid: _pid, hostname: _hostname, ...rest } = event;
  return rest;
}

const WARN = 40;
const ERROR = 50;
const SERVER = {
  channel: "adt",
  endpoint: "source",
  role: "server",
  setting: "source.mllp.tls.cert",
};

describe("what is logged of a certificate", () => {
  it("warns of one that ends in two days", async () => {
    expect(await linesFor(cert(-10, 2))).toEqual([
      {
        level: WARN,
        event: "certificate-expiring",
        ...SERVER,
        certificates: 1,
        validTo: "2026-06-03T12:00:00.000Z",
        daysLeft: 2,
      },
    ]);
  });

  it("logs an error for one that has expired, from the moment it ends", async () => {
    const line = { level: ERROR, event: "certificate-expired", ...SERVER, certificates: 1 };
    expect(await linesFor(cert(-10, -1.5))).toEqual([
      { ...line, validTo: "2026-05-31T00:00:00.000Z", daysLeft: -2 },
    ]);
    expect(await linesFor(cert(-10, 0))).toEqual([
      { ...line, validTo: "2026-06-01T12:00:00.000Z", daysLeft: 0 },
    ]);
  });

  it("logs an error for one that is not valid yet, and nothing once it begins", async () => {
    expect(await linesFor(cert(1, 365))).toEqual([
      {
        level: ERROR,
        event: "certificate-not-yet-valid",
        ...SERVER,
        certificates: 1,
        validFrom: "2026-06-02T12:00:00.000Z",
      },
    ]);
    expect(await linesFor(cert(0, 365))).toEqual([]);
  });

  it("says nothing of one that is fine, up to 30 days before it ends", async () => {
    expect(await linesFor(cert(-1, 30 + 1000 / DAY))).toEqual([]);
    expect(await linesFor(cert(-1, 30))).toMatchObject([
      { event: "certificate-expiring", daysLeft: 30 },
    ]);
  });

  it("reports the one that ends first of several in a file, and the last to begin", async () => {
    expect(await linesFor(cert(-1, 365) + cert(-1, 5) + cert(3, 9))).toMatchObject([
      { event: "certificate-not-yet-valid", certificates: 3, validFrom: at(3).toISOString() },
      { event: "certificate-expiring", certificates: 3, validTo: at(5).toISOString() },
    ]);
  });

  it("warns of a file it cannot read by its code, and goes on", async () => {
    const line = { level: WARN, event: "certificate-unreadable", ...SERVER };
    expect(await linesFor(undefined)).toEqual([{ ...line, code: "ENOENT" }]);
    expect(await linesFor("TESTPATIENT")).toEqual([
      { ...line, code: expect.any(String) as string },
    ]);
  });
});

describe("the certificates read", () => {
  it("are those of every endpoint with TLS, by role and configuration key", async () => {
    const root = await makeProject({
      "tls/x.pem": cert(-1, 2),
      "pathways.yaml": `
encryption: none
storage:
  postgres:
    url: { env: SYNTHETIC_DATABASE_URL }
    tls: { ca: tls/x.pem, cert: tls/x.pem, key: tls/x.key }
health: { port: 9090, tls: { cert: tls/x.pem, key: tls/x.key, ca: tls/x.pem } }
hooks:
  - webhook: { url: "https://ops.example.test/hook", tls: { ca: tls/x.pem } }
  - module: ./hook.ts
`,
      "hook.ts": "export default () => ({ onEvent: () => undefined });\n",
      "channels/a/channel.yaml": `
source:
  http: { port: 8443, tls: { cert: ../../tls/x.pem, key: ../../tls/x.key } }
format: hl7v2
hooks:
  - webhook: { url: "https://ops.example.test/hook", tls: { ca: ../../tls/x.pem } }
destinations:
  - file: { dir: ../../data/out }
  - http: { url: "https://lab.example.test/", tls: { cert: ../../tls/x.pem, key: ../../tls/x.key } }
  - mllp: { host: lab.example.test, port: 2575, tls: { ca: ../../tls/x.pem } }
  - tcp:
      host: lab.example.test
      port: 2576
      framing: { start: "0x0b", end: "0x1c0d" }
      tls: { ca: ../../tls/x.pem }
  - smtp:
      host: smtp.example.test
      from: pathways@example.test
      to: [lab@example.test]
      subject: A result
      body: A result is ready.
      tls: { ca: ../../tls/x.pem }
  - http: { url: "https://dry.example.test/", dryRun: true, tls: { ca: ../../tls/x.pem } }
`,
      "channels/b/channel.yaml": `
source:
  mllp:
    connect: { host: ehr.example.test, port: 2575 }
    tls: { cert: ../../tls/x.pem, key: ../../tls/x.key }
format: hl7v2
destinations:
  - file: { dir: ../../data/out }
`,
      "channels/c/channel.yaml": `
source:
  tcp:
    port: 2577
    framing: { start: "0x0b", end: "0x1c0d" }
    tls: { cert: ../../tls/x.pem, key: ../../tls/x.key }
format: hl7v2
destinations:
  - file: { dir: ../../data/out }
`,
    });
    const project = await loadProject(root);
    const secrets = new Secrets({});
    const places = (held: ReturnType<typeof channelCertificates>): string[] =>
      held.map(({ place: { channel, endpoint, destination, role, setting } }) =>
        [channel, endpoint, destination, role, setting]
          .filter((part) => part !== undefined)
          .join(" "),
      );
    const health = ["health server health.tls.cert", "health ca health.tls.ca"];
    const rest = [
      "storage client storage.postgres.tls.cert",
      "storage ca storage.postgres.tls.ca",
      "hook ca hooks.0.webhook.tls.ca",
    ];
    expect(places(engineCertificates(project, secrets, false))).toEqual([...health, ...rest]);
    // A single pass serves no health endpoint.
    expect(places(engineCertificates(project, secrets, true))).toEqual(rest);
    const sources = {
      a: "a source server source.http.tls.cert",
      b: "b source client source.mllp.tls.cert",
      c: "c source server source.tcp.tls.cert",
    };
    const hook = "a hook ca hooks.0.webhook.tls.ca";
    expect(places(channelCertificates(project, secrets, false))).toEqual([
      sources.a,
      "a destination 1 client destinations.1.http.tls.cert",
      "a destination 2 ca destinations.2.mllp.tls.ca",
      "a destination 3 ca destinations.3.tcp.tls.ca",
      "a destination 4 ca destinations.4.smtp.tls.ca",
      hook,
      sources.b,
      sources.c,
    ]);
    // A destination that runs dry opens no connection.
    expect(places(channelCertificates(project, secrets, true))).toEqual([
      sources.a,
      hook,
      sources.b,
      sources.c,
    ]);
  });

  it.skipIf(!OPENSSL)("include the one in a pfx file, opened with its passphrase", async () => {
    const pair = datedCertificate(at(-1), at(2));
    const root = await makeProject({
      "tls/x.pem": pair.cert,
      "tls/x.key": pair.key,
      "pathways.yaml": "encryption: none\n",
      "channels/adt/channel.yaml": `
source:
  mllp:
    port: 2575
    tls: { pfx: ../../tls/x.p12, passphrase: { env: SYNTHETIC_PASSPHRASE } }
format: hl7v2
destinations:
  - file: { dir: ../../data/out }
`,
    });
    const tls = join(root, "tls");
    const pack = (passout: string): void => {
      const args = ["-inkey", "x.key", "-in", "x.pem", "-passout", passout, "-out", "x.p12"];
      expect(spawnSync("openssl", ["pkcs12", "-export", ...args], { cwd: tls }).status).toBe(0);
    };
    pack("pass:synthetic-passphrase");
    const project = await loadProject(root);
    const place = { ...SERVER, setting: "source.mllp.tls.pfx" };
    const held = { place, certificates: 1, validFrom: NOW - DAY, validTo: NOW + 2 * DAY };
    const right = new Secrets({ SYNTHETIC_PASSPHRASE: "synthetic-passphrase" });
    expect(channelCertificates(project, right, false)).toEqual([held]);
    const wrong = new Secrets({ SYNTHETIC_PASSPHRASE: "another-one" });
    expect(channelCertificates(project, wrong, false)).toEqual([
      { place, failure: { code: expect.any(String) as string } },
    ]);
    // One with no passphrase set is opened with none.
    pack("pass:");
    await writeFile(
      join(root, "channels/adt/channel.yaml"),
      CHANNEL.replace(/tls: .*/, "tls: { pfx: ../../tls/x.p12 }"),
    );
    expect(channelCertificates(await loadProject(root), right, false)).toEqual([held]);
  });
});

describe("the daily check", () => {
  it("logs once a day as the clock passes the end, and stops with the watch", () => {
    vi.useFakeTimers({ now: NOW });
    const { logger, events } = captureLogger();
    const watch = new CertificateWatch({ logger });
    const place = { ...SERVER, endpoint: "source", role: "server" } as const;
    watch.add([
      { place, certificates: 1, validFrom: NOW - DAY, validTo: NOW + 31.5 * DAY },
      { place, failure: { code: "ENOENT" } },
    ]);
    const seen = (): unknown[] =>
      events.splice(0).map((event) => [event["event"], event["daysLeft"]]);
    // An unreadable file is said once, and does not end the check.
    expect(seen()).toEqual([["certificate-unreadable", undefined]]);
    vi.advanceTimersByTime(DAY);
    expect(seen()).toEqual([]);
    vi.advanceTimersByTime(DAY - 1);
    expect(seen()).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(seen()).toEqual([["certificate-expiring", 29]]);
    vi.advanceTimersByTime(29 * DAY);
    expect(seen().at(-1)).toEqual(["certificate-expiring", 0]);
    vi.advanceTimersByTime(DAY);
    expect(seen()).toEqual([["certificate-expired", -1]]);
    watch.stop();
    vi.advanceTimersByTime(5 * DAY);
    expect(seen()).toEqual([]);
  });
});

describe("pathways start", () => {
  const TOKEN = "synthetic-health-token-0123456789";

  it("checks at start and each day, through a reload and with the files gone, until it stops", async () => {
    const pair = datedCertificate(new Date(Date.now() - DAY), new Date(Date.now() + 2.5 * DAY));
    const line = { event: "certificate-expiring", role: "server", daysLeft: 2 };
    const health = { ...line, endpoint: "health", setting: "health.tls.cert" };
    const source = {
      ...line,
      channel: "adt",
      endpoint: "source",
      setting: "source.http.tls.cert",
    };
    await onPickedPorts(2, async ([healthPort = 0, port = 0]) => {
      const tls = "cert: ../../tls/x.pem, key: ../../tls/x.key";
      const root = await makeProject({
        "tls/x.pem": pair.cert,
        "tls/x.key": pair.key,
        "pathways.yaml": `encryption: none\nhealth: { port: ${healthPort}, tls: { cert: tls/x.pem, key: tls/x.key } }\n`,
        "channels/adt/channel.yaml": `
source:
  http: { port: ${port}, tls: { ${tls} } }
format: text
destinations:
  - file: { dir: ../../data/outbox }
`,
      });
      const intervals = vi.spyOn(globalThis, "setInterval");
      const { logger, events } = captureLogger();
      const seen = (): Record<string, unknown>[] =>
        events
          .splice(0)
          .filter((event) => String(event["event"]).startsWith("certificate-"))
          .map(said);
      const env = { PATHWAYS_HEALTH_TOKEN: TOKEN, PATHWAYS_HTTP_TOKEN: TOKEN };
      const cli = async (
        argv: string[],
        signal?: AbortSignal,
      ): Promise<{ code: number; err: string }> => {
        let err = "";
        const code = await run([...argv, "-C", root], {
          out: () => undefined,
          err: (text) => {
            err += text;
          },
          logger,
          env,
          ...(signal === undefined ? {} : { signal }),
        });
        return { code, err };
      };
      const stop = new AbortController();
      const running = cli(["start"], stop.signal);
      await orTaken(
        async () => {
          await vi.waitFor(() => {
            expect(
              events.filter((event) => event["event"] === "certificate-expiring"),
            ).toHaveLength(2);
          });
          expect(seen()).toMatchObject([health, source]);
          const index = intervals.mock.calls.findIndex(([, ms]) => ms === CERTIFICATE_CHECK_MS);
          const nextDay = intervals.mock.calls[index]?.[0] as () => void;
          const timer = intervals.mock.results[index]?.value as NodeJS.Timeout;
          expect(timer.hasRef()).toBe(false);

          // Reloading needs the control socket, which opens after the engine has started.
          await vi.waitFor(async () => {
            expect(await cli(["channel", "reload", "adt"])).toEqual({ code: EXIT.ok, err: "" });
          });
          await rm(join(root, "tls"), { recursive: true });
          seen();
          nextDay();
          expect(seen()).toMatchObject([health, source]);

          const cleared = vi.spyOn(globalThis, "clearInterval");
          stop.abort();
          expect(await running).toEqual({ code: EXIT.ok, err: "" });
          expect(cleared).toHaveBeenCalledWith(timer);
        },
        async () => {
          stop.abort();
          return (await running).err;
        },
      );
    });
  });
});
