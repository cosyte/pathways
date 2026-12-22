import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { PassThrough } from "node:stream";
import { createSecureContext, TLSSocket } from "node:tls";

import type { Logger } from "pino";

import type {
  ChannelConfig,
  DestinationConfig,
  HookConfig,
  MllpTlsChoices,
  ProjectConfig,
  SecretSource,
} from "../config/schema.js";
import type { Secrets } from "../secrets/resolve.js";
import { errorCode, runsDry } from "./engine.js";

const DAY_MS = 24 * 60 * 60 * 1000;

/** How long before a certificate ends the engine starts to warn of it: 30 days. */
export const CERTIFICATE_WARNING_MS = 30 * DAY_MS;

/** How often the certificates in use are checked again: once a day. */
export const CERTIFICATE_CHECK_MS = DAY_MS;

/** Which certificate a log line is about: ids, places and configuration keys, never a path. */
interface CertificatePlace {
  /** The channel, or undefined for one of the engine's own (`pathways.yaml`). */
  readonly channel?: string;
  readonly endpoint: "source" | "destination" | "hook" | "health" | "storage";
  /** The destination's place in its channel. */
  readonly destination?: number;
  /** `server` is presented to callers, `client` to a server, and `ca` verifies the other side. */
  readonly role: "server" | "client" | "ca";
  /** The configuration key that names the file, such as `source.mllp.tls.cert`. */
  readonly setting: string;
}

/** A configured certificate file, and how it is opened. */
interface CertificateFile {
  readonly place: CertificatePlace;
  readonly file: string;
  /** Set for a PKCS#12 file: where its passphrase is read, when it has one. */
  readonly pfx?: { readonly passphrase: SecretSource | undefined };
}

/**
 * What one certificate file held when it was read: how many certificates, when the first of them to
 * end ends, and when the last to begin begins, in epoch milliseconds.
 */
interface DatedCertificate {
  readonly place: CertificatePlace;
  readonly certificates: number;
  readonly validFrom: number;
  readonly validTo: number;
}

/** A certificate file as it was read, or the code of the failure to read it. */
export type HeldCertificate =
  | DatedCertificate
  | { readonly place: CertificatePlace; readonly failure: { readonly code: string | undefined } };

/** The certificate files a `tls:` block can name. */
type TlsFiles = Pick<MllpTlsChoices, "pfx" | "passphrase"> & {
  readonly cert?: string | undefined;
  readonly ca?: string | undefined;
};

/** What any source or storage block holds of TLS: nothing, for a kind that has none. */
interface TlsBlock {
  readonly kind: string;
  readonly tls?: TlsFiles | undefined;
  /** An MLLP source's, when it dials its sender. */
  readonly connect?: unknown;
}

/**
 * Reads the certificates of the engine's own endpoints: the health endpoint's, unless `once` (a
 * single pass serves none), the database server's, and the engine-wide webhooks'. Never throws.
 *
 * @example
 * ```ts
 * watch.add(engineCertificates(project, secrets, false));
 * ```
 */
export function engineCertificates(
  project: ProjectConfig,
  secrets: Secrets,
  once: boolean,
): HeldCertificate[] {
  const { health } = project;
  const storage: TlsBlock = project.storage;
  return read(
    [
      ...(once ? [] : filesOf(health?.tls, "server", { endpoint: "health" }, "health")),
      ...filesOf(storage.tls, "client", { endpoint: "storage" }, `storage.${storage.kind}`),
      ...hookFiles(project.hooks, {}),
    ],
    secrets,
  );
}

/**
 * Reads the certificates of every channel's source, destinations and webhooks. A destination that
 * runs dry opens no connection, so its files are not read. Never throws.
 *
 * @example
 * ```ts
 * watch.add(channelCertificates(project, secrets, false));
 * ```
 */
export function channelCertificates(
  project: ProjectConfig,
  secrets: Secrets,
  dryRun: boolean,
): HeldCertificate[] {
  return read(
    project.channels.flatMap((channel) => channelFiles(channel, dryRun)),
    secrets,
  );
}

function channelFiles(channel: ChannelConfig, dryRun: boolean): CertificateFile[] {
  const { name } = channel;
  const source: TlsBlock = channel.source;
  // A source that dials its sender is the client of that connection.
  const role = source.connect === undefined ? "server" : "client";
  const at = { channel: name, endpoint: "source" } as const;
  const files = filesOf(source.tls, role, at, `source.${source.kind}`);
  for (const [index, destination] of channel.destinations.entries()) {
    if (runsDry(channel, index, dryRun)) continue;
    const at = { channel: name, endpoint: "destination", destination: index } as const;
    const block = `destinations.${index}.${destination.kind}`;
    files.push(...filesOf(destinationTls(destination), "client", at, block));
  }
  files.push(...hookFiles(channel.hooks, { channel: name }));
  return files;
}

/** A destination's TLS files: an SMTP one's `tls` is its mode, with the CA beside it. */
function destinationTls(destination: DestinationConfig): TlsFiles | undefined {
  if (destination.kind === "smtp") return { ca: destination.ca };
  const block: TlsBlock = destination;
  return block.tls;
}

function hookFiles(
  hooks: readonly HookConfig[],
  at: { readonly channel?: string },
): CertificateFile[] {
  return hooks.flatMap((hook, index) =>
    hook.kind === "webhook"
      ? filesOf(hook.webhook.tls, "client", { ...at, endpoint: "hook" }, `hooks.${index}.webhook`)
      : [],
  );
}

/** The certificate files a `tls:` block names: its own certificate, or pfx, and its CA. */
function filesOf(
  tls: TlsFiles | undefined,
  role: "server" | "client",
  at: Omit<CertificatePlace, "role" | "setting">,
  block: string,
): CertificateFile[] {
  const files: CertificateFile[] = [];
  const setting = (key: string): string => `${block}.tls.${key}`;
  if (tls?.cert !== undefined) {
    files.push({ place: { ...at, role, setting: setting("cert") }, file: tls.cert });
  }
  if (tls?.pfx !== undefined) {
    const place = { ...at, role, setting: setting("pfx") };
    files.push({ place, file: tls.pfx, pfx: { passphrase: tls.passphrase } });
  }
  if (tls?.ca !== undefined) {
    files.push({ place: { ...at, role: "ca", setting: setting("ca") }, file: tls.ca });
  }
  return files;
}

function read(files: readonly CertificateFile[], secrets: Secrets): HeldCertificate[] {
  return files.map(({ place, file, pfx }) => {
    try {
      const contents = readFileSync(file);
      const found =
        pfx === undefined
          ? pemCertificates(contents)
          : [pfxCertificate(contents, pfx.passphrase, secrets, place.setting)];
      return {
        place,
        certificates: found.length,
        validFrom: Math.max(...found.map((certificate) => Date.parse(certificate.validFrom))),
        validTo: Math.min(...found.map((certificate) => Date.parse(certificate.validTo))),
      };
    } catch (error) {
      // The code alone: an error's text can hold the path.
      return { place, failure: { code: errorCode(error) } };
    }
  });
}

/** Every certificate in a PEM file, which may hold a chain or several CAs. */
function pemCertificates(contents: Buffer): X509Certificate[] {
  const blocks = contents
    .toString("latin1")
    .match(/-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----/gs);
  // With no PEM block, Node.js says what is wrong with the file.
  return (blocks ?? [contents]).map((block) => new X509Certificate(block));
}

/**
 * The certificate a PKCS#12 file presents. Node.js reads such a file only into a TLS context, so it
 * is asked of a socket made on that context and connected to nothing. The file's CA certificates, if
 * it has any, cannot be asked for.
 */
function pfxCertificate(
  pfx: Buffer,
  source: SecretSource | undefined,
  secrets: Secrets,
  setting: string,
): X509Certificate {
  const passphrase = source === undefined ? undefined : secrets.read(source, setting);
  const secureContext = createSecureContext({ pfx, passphrase });
  const socket = new TLSSocket(new PassThrough(), { secureContext });
  try {
    // A context made from a pfx file always has its certificate: one without does not load.
    return socket.getX509Certificate() as X509Certificate;
    // Stryker disable next-line BlockStatement: a socket left open holds memory, which no test sees
  } finally {
    socket.destroy();
  }
}

/** What a {@link CertificateWatch} runs on. */
export interface CertificateWatchOptions {
  readonly logger: Logger;
  /** Epoch milliseconds now. Tests pass their own clock. */
  readonly now?: () => number;
}

/**
 * Logs each certificate in use that has expired, ends within {@link CERTIFICATE_WARNING_MS} or is
 * not valid yet: when it is added, and once a day until the watch stops. It holds the dates read at
 * start and never opens a file again, since the engine goes on using the certificate it read then:
 * a file replaced, or gone, changes nothing until a restart. Its timer does not hold the process
 * open.
 *
 * @example
 * ```ts
 * const watch = new CertificateWatch({ logger });
 * watch.add(channelCertificates(project, secrets, false));
 * watch.stop();
 * ```
 */
export class CertificateWatch {
  private readonly logger: Logger;
  private readonly now: () => number;
  private readonly held: DatedCertificate[] = [];
  private readonly timer: NodeJS.Timeout;

  /** @param options The logger and, for tests, a clock. */
  constructor(options: CertificateWatchOptions) {
    this.logger = options.logger;
    this.now = options.now ?? Date.now;
    this.timer = setInterval(() => {
      for (const held of this.held) this.check(held);
    }, CERTIFICATE_CHECK_MS);
    this.timer.unref();
  }

  /** Checks `certificates` now, and once a day from here on. */
  add(certificates: readonly HeldCertificate[]): void {
    for (const held of certificates) {
      if ("failure" in held) {
        // Said once: the file is not read again.
        this.logger.warn({ event: "certificate-unreadable", ...held.place, ...held.failure });
        continue;
      }
      this.held.push(held);
      this.check(held);
    }
  }

  /** Ends the daily check. */
  stop(): void {
    clearInterval(this.timer);
  }

  private check({ place, certificates, validFrom, validTo }: DatedCertificate): void {
    const now = this.now();
    if (validFrom > now) {
      this.logger.error({
        event: "certificate-not-yet-valid",
        ...place,
        certificates,
        validFrom: new Date(validFrom).toISOString(),
      });
    }
    const left = validTo - now;
    if (left > CERTIFICATE_WARNING_MS) return;
    const line = {
      ...place,
      certificates,
      validTo: new Date(validTo).toISOString(),
      daysLeft: Math.floor(left / DAY_MS),
    };
    if (left > 0) this.logger.warn({ event: "certificate-expiring", ...line });
    else this.logger.error({ event: "certificate-expired", ...line });
  }
}
