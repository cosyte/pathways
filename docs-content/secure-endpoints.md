---
id: secure-endpoints
title: Authenticate endpoints and use TLS
sidebar_label: Endpoint security
description: "Bind to the right address, run every endpoint over TLS, and authenticate callers with a bearer token or mutual TLS."
---

# Authenticate endpoints and use TLS

Every endpoint Pathways opens or connects to runs over TLS unless its block says `plaintext: true`,
and every endpoint that listens binds to `127.0.0.1` and asks for credentials by default. Secrets and
TLS files are read when a command starts, never from the YAML.

| Endpoint                                 | TLS by default                              | Who may call, by default                        |
| ---------------------------------------- | ------------------------------------------- | ----------------------------------------------- |
| HTTP source                              | HTTPS, with `tls: { cert, key }`            | a bearer token, from `PATHWAYS_HTTP_TOKEN`      |
| Health endpoint                          | HTTPS, with `tls: { cert, key }`            | a bearer token, from `PATHWAYS_HEALTH_TOKEN`    |
| MLLP and tcp sources                     | TLS, with `tls: { cert, key }`              | anyone who can connect; `tls.ca` for mutual TLS |
| MLLP, tcp, HTTP and webhook destinations | the server's certificate is always verified | (they call out)                                 |
| Database server                          | TLS, with `tls: {}` or `tls: { ca }`        | (it calls out)                                  |

## Choose the address

A listening endpoint binds to `127.0.0.1` unless its block sets `host`, so only the same machine can
reach it. Set `host` to one interface's address, or `0.0.0.0` for every interface, and put a firewall
in front of it.

## Require a bearer token

The HTTP source and the health endpoint require `Authorization: Bearer <token>` by default. Name the
variable that holds the token:

```yaml title="pathways.yaml"
health:
  port: 9090
  tls:
    cert: certs/health.pem
    key: certs/health.key
  auth:
    bearer: { env: HEALTH_TOKEN }
```

The token can also come from a file (`bearer: { file: path }`) or a secret store
(`bearer: { secret: { provider, name } }`); see
[Read secrets from files and secret stores](./read-secrets.md).

A token is at least 16 characters of letters, digits and `-._~+/` (a base64 or hex string works);
`openssl rand -base64 32` makes one. A missing or weak token stops the start. Pathways compares tokens
in constant time and answers a wrong one with 401.

## Require a client certificate

Set `tls.ca` on a listening endpoint and every caller must present a certificate that CA signed; one
without fails the TLS handshake. On an HTTP source or the health endpoint, `tls.ca` with no `auth`
means mutual TLS takes the token's place. Set `auth` too to require both.

```yaml title="channels/results-in/channel.yaml"
source:
  http:
    port: 8443
    host: 0.0.0.0
    tls:
      cert: ../../certs/server.pem
      key: ../../certs/server.key
      ca: ../../certs/clients-ca.pem
destinations:
  - file: { dir: ../../data/results-in/out }
```

MLLP and tcp have no credentials of their own, so on an MLLP or tcp source `tls.ca` is the way to
check who sends.

## Choose TLS versions and cipher suites for MLLP

An MLLP source or destination accepts TLS 1.2 and later, and offers only suites with forward secrecy
and authenticated encryption (the `bcp195` profile) unless its `tls` block says otherwise:
`minVersion: TLSv1.3` raises the floor, `profile: atna` offers the IHE ATNA suites, and `ciphers`
names an OpenSSL list for a peer neither profile reaches. A PKCS#12 file can stand in for `cert` and
`key`, its passphrase read from a secret reference. See
[Choose the TLS version and cipher suites](./send-and-receive-mllp.md#choose-the-tls-version-and-cipher-suites).

## Present a client certificate

A destination, a webhook or a database server that requires mutual TLS gets a client certificate from
`tls.cert` and `tls.key`, set together. `tls.ca` trusts your own CA in place of Node.js's built-in
roots. There is no setting that turns verification of the server's certificate off.

## Replace a certificate

From 30 days before a certificate ends, Pathways logs `certificate-expiring` at start and then once a
day, and `certificate-expired`, at error level, once it has ended. Each line names the channel or
endpoint and the configuration key; see [Certificates](./logs-and-codes.md#certificates). Send both
events to whoever renews your certificates.

A new certificate needs a restart. The engine reads its TLS files when it starts and uses what it read
until it stops, so replacing a file changes nothing on its own, `pathways channel reload` does not read
it, and the daily line goes on until the restart. To replace one:

1. Write the new certificate and key over the old files. The running engine does not notice. Replace
   both before anything can restart the engine: a certificate and key that do not belong together stop
   the start.
2. Stop the engine with SIGTERM and wait for it to exit. It answers what it is storing, finishes the
   sends under way within `drain.timeout`, and keeps the rest in its store: see
   [Stop and upgrade a node](./stop-and-upgrade-a-node.md#what-a-stop-does).
3. Start it again, and check that the line for that `setting` is gone from the log.

No stored message is lost, and what was waiting to be sent goes out after the start. While the engine
is down its listeners refuse connections, so a sender must keep a message it got no answer for and send
it again. Check that each of yours does before you rely on it. On a channel that stores nothing, the
sender's copy is the only one.

To keep that gap short on a database server, use [a standby](./running-more-than-one-engine.md#a-standby).
Put the new files on both nodes, restart the standby first, then stop the active engine: the standby
takes over with the new certificate. Start the stopped node again as the standby.

To change a CA, put the old and the new CA certificate in the one `ca` file, restart, and move each
partner to a certificate from the new CA. Then take the old one out and restart again. While both are
in the file, the lines report the one that ends first.

## Run without TLS or authentication

`plaintext: true` in place of `tls` runs an endpoint without TLS, and `auth: none` lets anyone who can
connect call an HTTP source or the health endpoint. Pathways logs each at every start, with the
endpoint it concerns:

- `plaintext`, for an endpoint without TLS;
- `unauthenticated`, for an HTTP source or the health endpoint with neither a token nor `tls.ca`.

## What Pathways keeps out of reach

- Logs, errors, the health body and lifecycle events carry ids, counts, states and codes, never a
  message's content, an error's own text or a source file's name.
- Configuration errors name the file, the key and the environment variable, never a value, a URL or a
  password.

## Related

- [The security model](./security-model.md): what stays with you.
- [Send and receive HL7 v2 over MLLP](./send-and-receive-mllp.md) and
  [over HTTP](./send-and-receive-http.md).
