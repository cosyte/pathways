import { createServer, type Server, type Socket } from "node:net";
import { inspect } from "node:util";

import { DefaultAzureCredential } from "@azure/identity";
import { Ajv } from "ajv";
import { Kysely, sql } from "kysely";
import pg from "pg";
import { afterEach, describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";

import { ConfigError, loadProject } from "../src/config/load.js";
import { configJsonSchemas, projectSchema, type ServerStorage } from "../src/config/schema.js";
import { dialectFor, type DriverImport } from "../src/storage/dialects.js";
import {
  ENTRA_CODES,
  ENTRA_TOKEN_MARGIN_MS,
  POSTGRES_ENTRA_SCOPE,
  defaultEntraCredential,
  entraPassword,
  type EntraAccessToken,
  type EntraCredential,
} from "../src/storage/entra.js";
import { StorageError } from "../src/storage/store.js";
import { serverStorage, URL_ENV } from "./_helpers/databases.js";
import { cleanUp, makeProject } from "./_helpers/helpers.js";

afterEach(cleanUp);

/** Made-up tokens and a made-up password, so a test can check none reaches an error. */
const TOKEN_ONE = "synthetic-entra-token-0001";
const TOKEN_TWO = "synthetic-entra-token-0002";
const PASSWORD = "synthetic-pw-0000";

const HOUR = 3_600_000;

/** A stand-in credential that hands out `answers` in turn and records each scope it was asked for. */
function fakeCredential(answers: (() => EntraAccessToken | null)[]) {
  const scopes: string[] = [];
  const credential: EntraCredential = {
    getToken: (scope) => {
      scopes.push(scope);
      const answer = answers.shift();
      if (answer === undefined) return Promise.reject(new Error("no answer left"));
      // A throw in the answer becomes the rejection.
      return new Promise((resolve) => {
        resolve(answer());
      });
    },
  };
  return { credential, scopes };
}

/** What a rejected promise rejected with. */
async function failureOf(promise: Promise<unknown>): Promise<Error & { code?: unknown }> {
  const error: unknown = await promise.then(
    () => undefined,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(Error);
  return error as Error & { code?: unknown };
}

/** Asserts that nothing an error shows, its text, its fields or its cause, holds `secrets`. */
function expectNoSecret(error: unknown, ...secrets: string[]): void {
  const shown = `${String(error)} ${inspect(error, { depth: 5, showHidden: true })} ${JSON.stringify(error)}`;
  for (const secret of secrets) expect(shown).not.toContain(secret);
}

describe("entraPassword", () => {
  it("asks for a token for Azure Database for PostgreSQL's scope, and reuses it until near expiry", async () => {
    let now = 1_000_000;
    const { credential, scopes } = fakeCredential([
      () => ({ token: TOKEN_ONE, expiresOnTimestamp: now + HOUR }),
      () => ({ token: TOKEN_TWO, expiresOnTimestamp: now + HOUR }),
    ]);
    const password = entraPassword(credential, () => now);
    expect(await password()).toBe(TOKEN_ONE);
    expect(scopes).toEqual(["https://ossrdbms-aad.database.windows.net/.default"]);
    expect(POSTGRES_ENTRA_SCOPE).toBe("https://ossrdbms-aad.database.windows.net/.default");

    // A connection opened later in the token's life reuses it.
    now += HOUR - ENTRA_TOKEN_MARGIN_MS - 1;
    expect(await password()).toBe(TOKEN_ONE);
    expect(scopes).toHaveLength(1);

    // Within the margin of its expiry, the next connection gets a new token.
    now += 1;
    expect(await password()).toBe(TOKEN_TWO);
    expect(scopes).toHaveLength(2);
  });

  it("replaces a token that has expired, and one handed out already near its expiry", async () => {
    let now = 5_000_000;
    const { credential, scopes } = fakeCredential([
      () => ({ token: TOKEN_ONE, expiresOnTimestamp: now + ENTRA_TOKEN_MARGIN_MS }),
      () => ({ token: TOKEN_TWO, expiresOnTimestamp: now + HOUR }),
    ]);
    const password = entraPassword(credential, () => now);
    expect(await password()).toBe(TOKEN_ONE);
    // That token was within the margin from the start, so the next connection asks again.
    expect(await password()).toBe(TOKEN_TWO);
    now += 2 * HOUR;
    await expect(password()).rejects.toMatchObject({ code: "ERR_PATHWAYS_ENTRA_TOKEN" });
    expect(scopes).toHaveLength(3);
  });

  it("asks once for connections opened together", async () => {
    let release: (token: EntraAccessToken) => void = () => undefined;
    let asked = 0;
    const credential: EntraCredential = {
      getToken: () => {
        asked += 1;
        return new Promise((resolve) => {
          release = resolve;
        });
      },
    };
    const password = entraPassword(credential, () => 0);
    const waiting = [password(), password(), password()];
    release({ token: TOKEN_ONE, expiresOnTimestamp: HOUR });
    expect(await Promise.all(waiting)).toEqual([TOKEN_ONE, TOKEN_ONE, TOKEN_ONE]);
    expect(asked).toBe(1);
  });

  it("fails with a fixed text and a code, never the credential's text or a token, and asks again next time", async () => {
    let now = 0;
    const { credential } = fakeCredential([
      () => ({ token: TOKEN_ONE, expiresOnTimestamp: now + HOUR }),
      () => {
        throw Object.assign(new Error(`refused for id-pw-example after ${TOKEN_ONE}`), {
          name: "CredentialUnavailableError",
        });
      },
      () => null,
      () => ({ expiresOnTimestamp: now + HOUR }) as unknown as EntraAccessToken,
      () => ({ token: "", expiresOnTimestamp: now + HOUR }),
      () => ({ token: TOKEN_TWO, expiresOnTimestamp: now + HOUR }),
    ]);
    const password = entraPassword(credential, () => now);
    expect(await password()).toBe(TOKEN_ONE);
    now += HOUR;

    for (let failure = 0; failure < 4; failure += 1) {
      const error = await failureOf(password());
      expect(error.message).toBe(
        "no Microsoft Entra ID access token could be had for the database login",
      );
      expect(error.code).toBe(ENTRA_CODES.ERR_PATHWAYS_ENTRA_TOKEN);
      expect(error.cause).toBeUndefined();
      expectNoSecret(error, TOKEN_ONE, "id-pw-example");
    }
    // The failures kept nothing: the next connection asks again, and gets a token.
    expect(await password()).toBe(TOKEN_TWO);
  });
});

/** A stand-in pg whose Pool records what it was given. */
function fakePg() {
  const seen: { options?: Record<string, unknown> } = {};
  const importDriver: DriverImport = () =>
    Promise.resolve({
      default: {
        Pool: class {
          constructor(options: Record<string, unknown>) {
            seen.options = options;
          }
          on(): void {
            // The dialect listens for an idle connection's error; nothing is emitted here.
          }
        },
      },
    });
  return { seen, importDriver };
}

const entraStorage = (overrides: Partial<ServerStorage> = {}): ServerStorage =>
  serverStorage("postgres", { auth: "entra", ...overrides });

async function problemsOf(promise: Promise<unknown>): Promise<readonly string[]> {
  const error: unknown = await promise.catch((e: unknown) => e);
  expect(error).toBeInstanceOf(ConfigError);
  return (error as ConfigError).problems;
}

describe("dialectFor: PostgreSQL with auth: entra", () => {
  const credentialOf = (credential: EntraCredential) => () => Promise.resolve(credential);

  it("gives pg the URL taken apart, with a password function that hands out the token", async () => {
    const { seen, importDriver } = fakePg();
    const { credential } = fakeCredential([
      () => ({ token: TOKEN_ONE, expiresOnTimestamp: Date.now() + HOUR }),
    ]);
    await dialectFor(entraStorage({ pool: { max: 3, idleTimeoutMs: 2_000 } }), {
      env: {
        [URL_ENV]: "postgres://id-pw%2Dexample@example.test/pathways?application_name=pathways",
      },
      importDriver,
      entraCredential: credentialOf(credential),
    });
    const { password, ...rest } = seen.options ?? {};
    expect(rest).toEqual({
      application_name: "pathways",
      host: "example.test",
      port: 5_432,
      user: "id-pw-example",
      database: "pathways",
      ssl: false,
      max: 3,
      idleTimeoutMillis: 2_000,
      connectionTimeoutMillis: 15_000,
    });
    expect(rest).not.toHaveProperty("connectionString");
    // A URL with no database leaves it to pg, which uses the user's name.
    await dialectFor(entraStorage(), {
      env: { [URL_ENV]: "postgres://id-pw-example@example.test:6432" },
      importDriver,
      entraCredential: credentialOf(credential),
    });
    expect(seen.options).toMatchObject({ host: "example.test", port: 6_432 });
    expect(seen.options).not.toHaveProperty("database");
    expect(typeof password).toBe("function");
    expect(await (password as () => Promise<string>)()).toBe(TOKEN_ONE);
  });

  it("makes Azure's default chain from @azure/identity when no credential is given, asking for nothing yet", async () => {
    const { seen, importDriver } = fakePg();
    await dialectFor(entraStorage(), {
      env: { [URL_ENV]: "postgres://id-pw-example@example.test/pathways" },
      importDriver,
    });
    expect(typeof seen.options?.["password"]).toBe("function");
    expect(await defaultEntraCredential()).toBeInstanceOf(DefaultAzureCredential);
  });

  it("leaves a block without auth on the URL as it is", async () => {
    const { seen, importDriver } = fakePg();
    let made = 0;
    const url = `postgres://u:${PASSWORD}@example.test:5433/pathways`;
    for (const storage of [serverStorage("postgres"), entraStorage({ auth: "password" })]) {
      await dialectFor(storage, {
        env: { [URL_ENV]: url },
        importDriver,
        entraCredential: () => {
          made += 1;
          return Promise.reject(new Error("not asked for"));
        },
      });
      expect(seen.options).toMatchObject({ connectionString: url });
      expect(seen.options).not.toHaveProperty("password");
    }
    expect(made).toBe(0);
  });

  it("hands pg a password it calls: the URL's empty password does not replace it", () => {
    // pg reads a connection string's empty password over the one it is given, so the URL is taken
    // apart for auth: entra. This holds pg to that.
    const password = (): Promise<string> => Promise.resolve(TOKEN_ONE);
    const parsed = new pg.Client({ connectionString: "postgres://u@h/d", password });
    expect(typeof (parsed as unknown as { password: unknown }).password).not.toBe("function");
    const apart = new pg.Client({ host: "h", user: "u", database: "d", password });
    expect((apart as unknown as { password: unknown }).password).toBe(password);
  });

  it("refuses a URL with a password or no user, without repeating it", async () => {
    const { importDriver } = fakePg();
    const cases = [
      [`postgres://id-pw-example:${PASSWORD}@example.test/pathways`, "holds a password"],
      ["postgres://example.test/pathways", "names no user"],
      ["postgres://id%zz@example.test/pathways", "is not percent-encoded correctly"],
    ];
    for (const [url, what] of cases) {
      const problems = await problemsOf(
        dialectFor(entraStorage(), {
          env: { [URL_ENV]: url ?? "" },
          importDriver,
          entraCredential: () => Promise.reject(new Error("not asked for")),
        }),
      );
      expect(problems).toHaveLength(1);
      expect(problems[0]).toContain(`pathways.yaml: storage.postgres.url: the URL in ${URL_ENV} `);
      expect(problems[0]).toContain(what);
      expect(problems[0]).not.toContain(PASSWORD);
    }
  });

  it("names the package to install when @azure/identity is not there", async () => {
    const { importDriver } = fakePg();
    expect(
      await problemsOf(
        dialectFor(entraStorage(), {
          env: { [URL_ENV]: "postgres://id-pw-example@example.test/pathways" },
          importDriver,
          entraCredential: () =>
            Promise.reject(Object.assign(new Error("synthetic"), { code: "ERR_MODULE_NOT_FOUND" })),
        }),
      ),
    ).toEqual(
      await problemsOf(
        dialectFor(entraStorage(), {
          env: { [URL_ENV]: "postgres://id-pw-example@example.test/pathways" },
          importDriver,
          // A bundler's CommonJS build reports a missing package with the older code.
          entraCredential: () =>
            Promise.reject(Object.assign(new Error("synthetic"), { code: "MODULE_NOT_FOUND" })),
        }),
      ),
    );
    expect(
      await problemsOf(
        dialectFor(entraStorage(), {
          env: { [URL_ENV]: "postgres://id-pw-example@example.test/pathways" },
          importDriver,
          entraCredential: () =>
            Promise.reject(Object.assign(new Error("synthetic"), { code: "ERR_MODULE_NOT_FOUND" })),
        }),
      ),
    ).toEqual([
      "pathways.yaml: storage.postgres.auth: entra needs the package @azure/identity, which is not installed; add it to the project with npm install @azure/identity",
    ]);
    // A package that is there and fails to load is not reported as missing.
    const broken = new SyntaxError("synthetic");
    await expect(
      dialectFor(entraStorage(), {
        env: { [URL_ENV]: "postgres://id-pw-example@example.test/pathways" },
        importDriver,
        entraCredential: () => Promise.reject(broken),
      }),
    ).rejects.toBe(broken);
  });
});

/**
 * A stand-in PostgreSQL server that asks each connection for a cleartext password, records it, lets
 * it in, and answers every query with an empty result. It speaks only as much of the protocol as pg
 * needs for `select 1`.
 */
async function fakeServer(): Promise<{ server: Server; port: number; passwords: string[] }> {
  const passwords: string[] = [];
  const message = (type: string, body: Buffer): Buffer => {
    const length = Buffer.alloc(4);
    length.writeInt32BE(body.length + 4);
    return Buffer.concat([Buffer.from(type), length, body]);
  };
  const int32 = (value: number): Buffer => {
    const buffer = Buffer.alloc(4);
    buffer.writeInt32BE(value);
    return buffer;
  };
  const ready = message("Z", Buffer.from("I"));
  const serve = (socket: Socket): void => {
    let pending = Buffer.alloc(0);
    let started = false;
    socket.on("data", (data: Buffer) => {
      pending = Buffer.concat([pending, data]);
      for (;;) {
        if (!started) {
          if (pending.length < 4) return;
          const length = pending.readInt32BE(0);
          if (pending.length < length) return;
          pending = pending.subarray(length);
          started = true;
          socket.write(message("R", int32(3)));
          continue;
        }
        if (pending.length < 5) return;
        const type = String.fromCharCode(pending[0] ?? 0);
        const length = pending.readInt32BE(1);
        if (pending.length < length + 1) return;
        const body = pending.subarray(5, length + 1);
        pending = pending.subarray(length + 1);
        if (type === "p") {
          passwords.push(body.subarray(0, body.length - 1).toString());
          socket.write(Buffer.concat([message("R", int32(0)), ready]));
        } else if (type === "Q") {
          socket.write(Buffer.concat([message("I", Buffer.alloc(0)), ready]));
        } else if (type === "X") {
          socket.end();
        }
      }
    });
    socket.on("error", () => undefined);
  };
  const server = createServer(serve);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address !== null ? address.port : 0;
  return { server, port, passwords };
}

describe("pg with auth: entra, against a server that asks for a password", () => {
  it("sends a token on each new connection, a new one once the last nears expiry", async () => {
    const { server, port, passwords } = await fakeServer();
    let now = Date.now();
    const { credential } = fakeCredential([
      () => ({ token: TOKEN_ONE, expiresOnTimestamp: now + HOUR }),
      () => ({ token: TOKEN_TWO, expiresOnTimestamp: now + 2 * HOUR }),
    ]);
    const realNow = Date.now;
    Date.now = () => now;
    try {
      const dialect = await dialectFor(
        entraStorage({ pool: { max: 3, idleTimeoutMs: 60_000 }, connectTimeoutMs: 5_000 }),
        {
          env: { [URL_ENV]: `postgres://id-pw-example@127.0.0.1:${String(port)}/pathways` },
          entraCredential: () => Promise.resolve(credential),
        },
      );
      const db = new Kysely<unknown>({ dialect });
      const together = (count: number) =>
        Promise.all(Array.from({ length: count }, () => sql`select 1`.execute(db)));
      // Two queries at once: the pool opens two connections, and each sends the one token.
      await together(2);
      expect(passwords).toEqual([TOKEN_ONE, TOKEN_ONE]);

      // An hour on, the token is past the margin: the two open connections stay, and the third,
      // opened now, signs in with a new token.
      now += HOUR;
      await together(3);
      expect(passwords).toEqual([TOKEN_ONE, TOKEN_ONE, TOKEN_TWO]);
      await db.destroy();
    } finally {
      Date.now = realNow;
      server.close();
    }
  });

  it("fails a connection with the code and a fixed text when no token can be had, and sends nothing", async () => {
    const { server, port, passwords } = await fakeServer();
    const { credential } = fakeCredential([
      () => {
        throw new Error(`synthetic failure holding ${TOKEN_ONE}`);
      },
    ]);
    try {
      const db = new Kysely<unknown>({
        dialect: await dialectFor(entraStorage({ connectTimeoutMs: 5_000 }), {
          env: { [URL_ENV]: `postgres://id-pw-example@127.0.0.1:${String(port)}/pathways` },
          entraCredential: () => Promise.resolve(credential),
        }),
      });
      const error = await failureOf(sql`select 1`.execute(db));
      expect(error.code).toBe("ERR_PATHWAYS_ENTRA_TOKEN");
      expectNoSecret(error, TOKEN_ONE);
      // As Store.open reports it: the code, and the fixed text.
      const storage = new StorageError("open", error);
      expect(storage).toMatchObject({
        reason: "open",
        code: "ERR_PATHWAYS_ENTRA_TOKEN",
        message: "the database could not be opened",
      });
      expect(passwords).toEqual([]);
      await db.destroy();
    } finally {
      server.close();
    }
  });
});

describe("pathways.yaml: storage.postgres.auth", () => {
  const MINIMAL = "source:\n  file: { dir: ./inbox }\ndestinations:\n  - file: { dir: ./outbox }\n";
  const project = (postgres: string, kind = "postgres") => ({
    "pathways.yaml": `storage:\n  ${kind}: ${postgres}\n`,
    "channels/a/channel.yaml": MINIMAL,
  });

  it("reads auth: entra, from the YAML or the environment, and leaves it out otherwise", async () => {
    const entra = await loadProject(await makeProject(project("{ tls: {}, auth: entra }")));
    expect(entra.storage).toMatchObject({ kind: "postgres", auth: "entra" });

    const fromEnv = project("{ tls: {}, auth: { env: DB_AUTH, default: password } }");
    const deployed = await loadProject(await makeProject(fromEnv), { env: { DB_AUTH: "entra" } });
    expect(deployed.storage).toMatchObject({ auth: "entra" });
    const local = await loadProject(await makeProject(fromEnv), { env: {} });
    expect(local.storage).not.toHaveProperty("auth");

    const password = await loadProject(await makeProject(project("{ tls: {}, auth: password }")));
    expect(password.storage).not.toHaveProperty("auth");
    const none = await loadProject(await makeProject(project("{ tls: {} }")));
    expect(none.storage).not.toHaveProperty("auth");
  });

  it("refuses another value, and auth on a server other than PostgreSQL", async () => {
    const problems = async (files: Record<string, string>): Promise<string> => {
      const error: unknown = await loadProject(await makeProject(files)).catch((e: unknown) => e);
      expect(error).toBeInstanceOf(ConfigError);
      return (error as ConfigError).problems.join("\n");
    };
    expect(await problems(project("{ tls: {}, auth: token }"))).toContain(
      "pathways.yaml: storage.postgres.auth",
    );
    for (const kind of ["mysql", "sqlserver"]) {
      expect(await problems(project("{ tls: {}, auth: password }", kind))).toBe(
        `pathways.yaml: storage.${kind}.auth: is for PostgreSQL only; this server signs in with the login its URL holds`,
      );
    }
  });

  it("is in the JSON Schema an editor checks, as Zod reads it", () => {
    const ajv = new Ajv({ strict: true, strictRequired: false, allErrors: true });
    const validate = ajv.compile(configJsonSchemas().project);
    for (const [yaml, accepted] of [
      ["storage:\n  postgres: { tls: {}, auth: entra }\n", true],
      ["storage:\n  postgres: { tls: {}, auth: { env: DB_AUTH, default: entra } }\n", true],
      ["storage:\n  postgres: { tls: {}, auth: token }\n", false],
    ] as const) {
      const value = parseYaml(yaml) as unknown;
      expect(validate(value)).toBe(accepted);
      expect(projectSchema.safeParse(value).success).toBe(accepted);
    }
    // The JSON Schema checks less than start does, never more: it lets auth on another server
    // through, and start refuses it.
    const mysql = parseYaml("storage:\n  mysql: { tls: {}, auth: entra }\n") as unknown;
    expect(validate(mysql)).toBe(true);
    expect(projectSchema.safeParse(mysql).error?.issues).toEqual([
      expect.objectContaining({ code: "custom", path: ["storage", "mysql", "auth"] }),
    ]);
  });
});
