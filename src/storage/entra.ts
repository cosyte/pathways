/**
 * The scope of the access token Azure Database for PostgreSQL takes as a password from a Microsoft
 * Entra ID login.
 *
 * @example
 * ```ts
 * await credential.getToken(POSTGRES_ENTRA_SCOPE);
 * ```
 */
export const POSTGRES_ENTRA_SCOPE = "https://ossrdbms-aad.database.windows.net/.default";

/**
 * How long before its expiry a token is replaced, in milliseconds: a new connection never signs in
 * with a token that has less left than this.
 *
 * @example
 * ```ts
 * const fresh = token.expiresOnTimestamp - ENTRA_TOKEN_MARGIN_MS > Date.now();
 * ```
 */
export const ENTRA_TOKEN_MARGIN_MS = 300_000;

/**
 * The code of the error a new connection fails with when no token could be had. The key equals the
 * value.
 *
 * @example
 * ```ts
 * if (error.code === ENTRA_CODES.ERR_PATHWAYS_ENTRA_TOKEN) console.error("no token");
 * ```
 */
export const ENTRA_CODES = {
  ERR_PATHWAYS_ENTRA_TOKEN: "ERR_PATHWAYS_ENTRA_TOKEN",
} as const;

/**
 * An access token, as `@azure/identity`'s credentials give it.
 *
 * @example
 * ```ts
 * const token: EntraAccessToken = { token: "synthetic", expiresOnTimestamp: Date.now() + 3_600_000 };
 * ```
 */
export interface EntraAccessToken {
  readonly token: string;
  /** When the token expires, in milliseconds since the epoch. */
  readonly expiresOnTimestamp: number;
}

/**
 * A credential that gives access tokens: `DefaultAzureCredential` from `@azure/identity`, or a
 * stand-in in a test.
 *
 * @example
 * ```ts
 * const credential: EntraCredential = new DefaultAzureCredential();
 * ```
 */
export interface EntraCredential {
  getToken(scopes: string): Promise<EntraAccessToken | null>;
}

/**
 * Azure's default chain, `DefaultAzureCredential` from `@azure/identity`: a managed identity (with
 * `AZURE_CLIENT_ID` naming a user-assigned one), a workload identity, or the environment. Making it
 * asks for no token.
 *
 * @throws when `@azure/identity` is not installed, with the code `ERR_MODULE_NOT_FOUND`.
 * @example
 * ```ts
 * const password = entraPassword(await defaultEntraCredential());
 * ```
 */
export async function defaultEntraCredential(): Promise<EntraCredential> {
  const identity = (await import("@azure/identity")) as unknown as {
    readonly DefaultAzureCredential: new () => EntraCredential;
  };
  return new identity.DefaultAzureCredential();
}

/** The error a connection fails with when no token could be had: a fixed text and a code. */
function tokenFailure(): Error {
  return Object.assign(
    new Error("no Microsoft Entra ID access token could be had for the database login"),
    { code: ENTRA_CODES.ERR_PATHWAYS_ENTRA_TOKEN },
  );
}

/**
 * The password function for a PostgreSQL pool that signs in with Microsoft Entra ID: each call, made
 * for each new connection, returns an access token for {@link POSTGRES_ENTRA_SCOPE}. A token is
 * reused until {@link ENTRA_TOKEN_MARGIN_MS} before it expires, then asked for again; calls made
 * while one is asked for share it. When none can be had, the call rejects with a fixed text and the
 * code `ERR_PATHWAYS_ENTRA_TOKEN`, never the credential's own error or a token, and the next call
 * asks again.
 *
 * @example
 * ```ts
 * const pool = new pg.Pool({ host, user, database, password: entraPassword(credential) });
 * ```
 */
export function entraPassword(
  credential: EntraCredential,
  now: () => number = Date.now,
): () => Promise<string> {
  let current: EntraAccessToken | undefined;
  let asking: Promise<string> | undefined;
  const ask = async (): Promise<string> => {
    let token: EntraAccessToken | null;
    try {
      token = await credential.getToken(POSTGRES_ENTRA_SCOPE);
    } catch {
      // The credential's own text is left behind: it is Azure's, and can name the identity.
      throw tokenFailure();
    }
    if (token === null || typeof token.token !== "string" || token.token === "") {
      throw tokenFailure();
    }
    current = token;
    return token.token;
  };
  return () => {
    if (current !== undefined && current.expiresOnTimestamp - ENTRA_TOKEN_MARGIN_MS > now()) {
      return Promise.resolve(current.token);
    }
    asking ??= ask().finally(() => {
      asking = undefined;
    });
    return asking;
  };
}
