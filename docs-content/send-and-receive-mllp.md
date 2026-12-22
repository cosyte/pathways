---
id: send-and-receive-mllp
title: Send and receive HL7 v2 over MLLP
sidebar_label: MLLP
description: "Listen for HL7 v2 over MLLP and send it on, over TLS or mutual TLS, with the ACK sent only once each message is stored."
---

# Send and receive HL7 v2 over MLLP

MLLP carries HL7 v2, so a channel with an MLLP source or destination has `format: hl7v2` (the
default). Both ends run over TLS unless the block says `plaintext: true`.

## Listen for messages

```yaml title="channels/adt-in/channel.yaml"
source:
  mllp:
    port: 2575
    host: 0.0.0.0
    tls:
      cert: ../../certs/server.pem
      key: ../../certs/server.key
      ca: ../../certs/senders-ca.pem
destinations:
  - file: { dir: ../../data/adt-in/out }
```

- **`host`** is `127.0.0.1` by default: only this machine can connect. Set the address of an interface,
  or `0.0.0.0`, to take connections from other machines.
- **`tls.cert` and `tls.key`** are the server's certificate and key.
- **`tls.ca`** turns on mutual TLS: every sender must present a certificate this CA signed, and one
  that does not fails the handshake. MLLP carries no credentials of its own, so mutual TLS is how the
  source checks who is sending.
- **`plaintext: true`** in place of `tls` listens without TLS. The engine logs `plaintext` for the
  channel at every start.

The TLS files are read when the engine starts. A file that cannot be read, or a certificate, key and
CA that do not load together, stops the start with the file and key at fault. The log warns from 30
days before a certificate ends: see
[Replace a certificate](./secure-endpoints.md#replace-a-certificate).

## Bound connections and messages

```yaml title="channels/adt-in/channel.yaml"
source:
  mllp:
    port: 2575
    tls: { cert: ../../certs/server.pem, key: ../../certs/server.key }
    maxConnections: 20
    receiveTimeout: 10m
    maxConnectionAge: 1h
    maxMessageSize: 8MB
    keepOpen: false
destinations:
  - file: { dir: ../../data/adt-in/out }
```

- **`maxConnections`** (100 by default) is the most connections the source holds at once. One that
  arrives over it is closed at once, before any byte of it is read or any TLS handshake starts. The
  engine logs `mllp-connection-refused` with the cap and the code `MLLP_CONNECTION_LIMIT_REACHED`, never
  who connected, and the [health report](./check-status-and-health.md) counts them in the channel's
  `connections.refused`. Over TLS, a sender that connects and then stalls its TLS handshake holds a
  place from the moment it connects until Node.js's handshake timeout closes it, 120 seconds; the
  engine then logs `mllp-tls-refused` with the code `ERR_TLS_HANDSHAKE_TIMEOUT`. `receiveTimeout`
  does not cover that wait, since its clock starts once the handshake is done. Pathways has no key for
  the handshake timeout, as `@cosyte/mllp` passes none through. To shorten it, end TLS in front of
  the source, at a proxy whose own handshake timeout is shorter, and run the source on `127.0.0.1`
  with `plaintext: true` behind it; to make stalled handshakes harmless without that, set
  `maxConnections` well above the senders you expect, so a few of them cannot fill it.
- **`receiveTimeout`** (no limit by default) closes a connection that goes this long without a whole
  message: one left idle, and one that sent part of a message and stopped. The clock starts again at
  each message. A part-sent message is never stored, so the sender sends it again on a new connection.
  Set it longer than the sender's own quiet periods, since many senders keep one connection open all
  day, and longer than storing a message takes: it also closes a connection whose message is still
  being stored, and that message then gets no ACK.
- **`maxConnectionAge`** (no limit by default) closes a connection once it is older than this, after
  the message it brings has been stored and answered. The sender connects again, and through a load
  balancer that can be another node, so long-lived connections spread out again after a node is added
  or restarted. Off by default, since how a sender takes a closed connection is its own: most connect
  again, and the message they were sending, if any, was answered first. The engine logs
  `mllp-connection-aged` when it closes one.
- **`maxMessageSize`** (4 MB by default, 1 MB being 1,024 KB) is the largest message taken. A frame
  that grows past it closes the connection, nothing of it is stored, and the engine logs
  `mllp-source-error` with the code `MLLP_FRAME_TOO_LARGE`.
- **`keepOpen: false`** closes each connection once every message it brought has been answered, for a
  sender that opens one connection per message. Each ACK is written out before the connection closes,
  and two messages that arrive together are each stored and answered first. By default the connection
  stays open for the next message.

## Dial out to a sender

Some senders do not connect to you: they listen, and expect the receiver to connect to them. Give
the source `connect` in place of `port`, and it dials out to the sender and reads messages from that
connection, storing each and answering it on the same connection, as it does on a connection a sender
opened.

```yaml title="channels/adt-in/channel.yaml"
source:
  mllp:
    connect: { host: ehr.example.test, port: 2575 }
    connectTimeout: 10s
    tls:
      ca: ../../certs/ehr-ca.pem
      cert: ../../certs/pathways-client.pem
      key: ../../certs/pathways-client.key
destinations:
  - file: { dir: ../../data/adt-in/out }
```

- **`connect`** is the sender's address and port. The name is looked up again at each dial.
- **`tls`** reads as a TLS client's here: **`tls: {}`** verifies the sender's certificate against
  Node.js's built-in roots, and **`tls.ca`** trusts your own CA in their place. The certificate is
  always verified. **`tls.cert` and `tls.key`**, or `tls.pfx`, present a client certificate, for a
  sender that requires mutual TLS. `minVersion`, `profile` and `ciphers` work as on a listening source.
- **`connectTimeout`** (10 seconds by default) bounds each dial, the TLS handshake included.

A dial that fails, or a connection that drops, is dialled again after 1 second, doubling with each
failure in a row to 5 minutes, and back to 1 second once a connection opens. Until it is back the
[health report](./check-status-and-health.md) shows the channel's source `down` and readiness fails;
the engine logs `source-lost` with a `code` such as `ECONNREFUSED`, `CONNECT_TIMEOUT` or
`MLLP_CONNECTION_CLOSED`, then `source-regained`, and logs `mllp-connected` at each connection.
`receiveTimeout` and `maxMessageSize` apply to the dialled connection as to any other: past either,
the connection closes and is dialled again. A source that dials out listens on no port, so `port`,
`host`, `maxConnections`, `keepOpen` and `replyTo` cannot be set with `connect`. A stop closes the
connection once the message it is handling has been stored and answered, and cuts it off at
[`drain.timeout`](./stop-and-upgrade-a-node.md) as it does a listening source's connections.

## Send each ACK to another address

A sender that wants its ACKs on a connection of their own, not the one it sent on, names an address
for them. Give the source `replyTo`, and it opens a new connection there for each ACK, writes the ACK,
and closes it. No ACK goes back on the connection the message came on.

```yaml title="channels/adt-in/channel.yaml"
source:
  mllp:
    port: 2575
    tls:
      cert: ../../certs/server.pem
      key: ../../certs/server.key
      ca: ../../certs/senders-ca.pem
    replyTo: { host: ehr.example.test, port: 2576 }
    connectTimeout: 5s
destinations:
  - file: { dir: ../../data/adt-in/out }
```

- **`replyTo`** comes from the channel's file only. The message's own header (MSH-3, MSH-4 or any
  other field) never chooses where its ACK goes.
- The reply connection runs over TLS when the source does: the reply host's certificate is verified
  against `tls.ca`, or Node.js's built-in roots when the source has none, and the source's own
  certificate is presented to it, so a reply host that requires a client certificate needs that
  certificate to allow client authentication.
- **`connectTimeout`** (10 seconds by default) bounds opening each reply connection, and then
  writing the ACK on it, so a reply host that takes the connection and never reads cannot hold the
  ACKs behind it for longer.

Each message is stored before its ACK is sent, as always. When the reply address refuses, or does
not answer in time, the message stays stored and the engine logs `mllp-reply-failed` with the
message id and a code such as `ECONNREFUSED`, `CONNECT_TIMEOUT` or `SEND_TIMEOUT`, never content.
The sender, with no ACK, sends the message again, and the copy is stored too:
[When a copy is flagged](#when-a-copy-is-flagged) says when it is marked as a possible duplicate.
Messages on one connection are still answered one at a time, in order, so a slow reply address
holds the next ACK behind it.

## Choose the TLS version and cipher suites

Both ends take the same TLS keys beside `cert`, `key` and `ca`:

```yaml title="channels/adt-in/channel.yaml"
source:
  mllp:
    port: 2575
    tls:
      pfx: ../../certs/server.p12
      passphrase: { env: ADT_IN_PFX_PASSPHRASE }
      minVersion: TLSv1.3
      profile: atna
destinations:
  - file: { dir: ../../data/adt-in/out }
```

- **`minVersion`** is the oldest TLS version accepted: `TLSv1.2` (the default) or `TLSv1.3`. Nothing
  older can be set, so a client that offers only TLS 1.1 or 1.0 fails the handshake.
- **`profile`** names the cipher suites offered. `bcp195`, the default, offers TLS 1.3's suites and,
  for TLS 1.2, only suites with ECDHE key exchange and AES-GCM: `ECDHE-ECDSA-AES128-GCM-SHA256`,
  `ECDHE-RSA-AES128-GCM-SHA256`, `ECDHE-ECDSA-AES256-GCM-SHA384` and `ECDHE-RSA-AES256-GCM-SHA384`.
  `atna` offers the IHE ATNA suites as `@cosyte/mllp` lists them: TLS 1.3's suites, and for TLS 1.2
  `ECDHE-RSA-AES128-GCM-SHA256`, `ECDHE-RSA-AES256-GCM-SHA384`, `DHE-RSA-AES128-GCM-SHA256` and
  `DHE-RSA-AES256-GCM-SHA384`, which need an RSA certificate.
- **`ciphers`** is an OpenSSL cipher list in place of a profile, for a peer no profile reaches. It
  cannot be set together with `profile`, and a list OpenSSL takes nothing from stops the start.
- **`pfx`** is a PKCS#12 file holding the certificate and key, in place of `cert` and `key` (set one
  or the other). Its **`passphrase`** is read at start from a
  [secret reference](./read-secrets.md), never written in the YAML. PEM files in `cert` and `key` stay
  the usual choice. A pfx file that does not open with its passphrase stops the start, naming the key,
  never the file's path or the passphrase.

A TLS client that worked before may now fail the handshake: before, the source and destination
offered Node.js's default cipher list, which still holds TLS 1.2 suites without forward secrecy or
without AES-GCM. A peer that can use none of the `bcp195` suites needs `profile: atna` or a `ciphers`
list.

## What the source answers

Each message is stored before it is acknowledged, and messages on one connection are handled one at a
time, in order.

A frame is one message. A frame that holds a second message is refused with `MULTIPLE_MESSAGES`,
however its second header is written: a segment id of `MSH`, `FHS` or `BHS` in any case (`msh`,
`Msh`), after any line ending the HL7 parser accepts (CR, LF, CR LF, mixed, or a blank line between),
behind or inside the id any bytes that are not printable ASCII (a space, a tab, a NUL, a form feed, a
byte order mark), and a whole header (`MSH|^~\&|`) anywhere on a line: joined to the end of the
first message with no line break, or behind a printable byte (`-MSH|^~\&|`). The parser would read it
as one message with two MSH segments, with an unknown segment where the second header stood, or with
the second header inside the first message's last field, the second message's segments counted as
the first's every way. A field that quotes a header escapes it (`\F\` for the field separator), as
any field text must. A frame with a VT or an FS inside it never reaches the channel: it is
[refused whole](#a-frame-with-a-stray-vt-or-fs). Send each message in its own frame.

| The message                                                         | Stored         | Answer                                 |
| ------------------------------------------------------------------- | -------------- | -------------------------------------- |
| has a usable MSH segment with an MSH-10 control ID                  | yes            | `AA`                                   |
| has no usable MSH, no MSH-10, or more than one message in the frame | yes, as failed | `AR`                                   |
| holds a VT or an FS inside its frame                                | no             | none: the connection closes            |
| could not be stored (the database is unreachable or full)           | no             | by default none: the connection closes |

When a message cannot be stored, `onStoreFailure` decides: `close` (the default) sends no ACK and
closes the connection, so the sender sends the message again; `AE` or `AR` answers with that code
instead. Set it on the source, the channel or `defaults`.

A channel that stores nothing (`storage.content: none`) answers `AA` only once every destination
accepted the message, closes without an ACK when one failed in a way that may pass, and answers `AE`
when the transform failed or a destination rejected it for good. See [Pass messages through without
storing them](./pass-messages-through-without-storing.md).

Bytes that cannot be read end the connection: a frame with a stray VT or FS, one over
`maxMessageSize`, or bytes outside any frame. Each message that came whole before them on that
connection is stored and answered first, and the connection then closes; what comes behind them is
not read. Three things end that wait before the answer:

- **[`drain.timeout`](./stop-and-upgrade-a-node.md)** (30 seconds by default), the same bound a stop
  gives a connection to finish what it is handling.
- **`receiveTimeout`**, when the source sets one and it is up first.
- **The sender closing the connection**, or only its own side of it: the source then closes too, and
  no ACK can reach the sender. Every message it had sent whole is still handled.

When one of the two timeouts closes a connection with messages unanswered, or the sender closes it
during that wait, the engine logs one `mllp-closed-unanswered` line with how many. After a timeout,
the message being stored at that moment may still be stored, and those behind it are not started. The
sender, with no ACK, sends them all again. A source with a `replyTo` logs no such line: every message
is still handled, and its ACK goes to that address.

### When a copy is flagged

A message whose sender (MSH-3 and MSH-4) and MSH-10 repeat an earlier one is stored and processed as
usual, and flagged as a possible duplicate of it: never dropped. The engine logs
`possible-duplicate`, and `pathways messages` shows the earlier message's id. A copy is not flagged:

- when the first one was not stored yet as the copy was, such as two stored at the same moment on
  PostgreSQL;
- on a channel that stores nothing, which has no earlier message to compare with;
- when the message has no usable MSH header or no MSH-10, or its frame holds more than one message.

A receiver that must not act twice on one message should check its control ID (MSH-10) itself.

### What an ACK holds

The ACK swaps sender and receiver, echoes MSH-10 in MSA-2, and on a negative ACK adds one ERR segment
with an HL7 table 0357 code: 207 when storing failed or a channel that stores nothing could not pass
the message on, 101 for a missing MSH-10, 100 otherwise. It never
carries message content. To answer differently, write your own
[ACK builder](./write-custom-connectors.md#build-your-own-mllp-ack).

## A frame with a stray VT or FS

MLLP starts a frame with the byte VT (0x0B) and ends it with FS (0x1C) and a CR. When one of them
stands inside a frame, in a field's text or between two messages joined in one frame, where the
frame ends cannot be told from its bytes. Keeping a part of it would store half a message, or lose
one without a word, so the source refuses the frame whole: nothing of it is stored, no ACK is sent,
and the connection closes.

**What the sender sees** is a connection that closed with no answer, so most senders connect again
and send the same frame again. A frame damaged on its way arrives whole the next time. One whose
message holds the byte, or whose sender ends every frame with the wrong bytes, is refused every time,
and a sender that sends in order keeps every message behind it waiting until someone corrects or
skips that one. Pathways cannot answer such a frame, so it cannot tell the sender to move on.

**What you see** is one `mllp-frame-refused` line in the log for each try, with the channel, the
`code` and `byteOffset`, where the stray byte stood in the bytes of that connection; never the bytes
themselves or who sent them. Each also adds one to `pathways_messages_refused_total` with the
outcome `rejected`, so an alert on a rise in it catches a sender that keeps trying:

```text
increase(pathways_messages_refused_total{channel="adt-in", outcome="rejected"}[30m]) > 2
```

That fires for a sender that tries again every 5 minutes, and not for one damaged frame. For a sender
that waits longer between tries, widen the window to hold at least four of them. A frame over
`maxMessageSize` and bytes outside a frame are not counted there: they show only as
`mllp-source-error` lines.

`pathways status`, `pathways messages` and the health report do not show it, since nothing was
stored. A source that dials out is the one exception: health shows it `down` until it has dialled
again.

| Code                       | What stood inside the frame                                                            |
| -------------------------- | -------------------------------------------------------------------------------------- |
| `MLLP_PAYLOAD_CONTAINS_VT` | a VT                                                                                   |
| `MLLP_PAYLOAD_CONTAINS_FS` | an FS with neither a CR, a LF nor the next frame's VT after it, or a wrong frame end   |
| `MLLP_FS_WITHOUT_CR`       | an FS with no CR after it, on a connection the source [dialled](#dial-out-to-a-sender) |
| `MLLP_LF_AFTER_FS`         | an FS with a LF after it, on a connection the source [dialled](#dial-out-to-a-sender)  |

**To fix it**, find the message at the sender: it is the one at the head of its queue, with no
acknowledgment. If the byte is in a field, have the sender leave it out or write it as the HL7
escape `\X0B\` (VT) or `\X1C\` (FS), then send the message again. If two messages were joined, have
it send each in its own frame. If every frame from that sender is refused with
`MLLP_PAYLOAD_CONTAINS_FS`, look at how it ends a frame: the end is one FS and then one CR (`1C 0D`),
and a second FS, a space or a NUL after the FS is refused. Correct the end-of-frame setting at the
sender. If the message is not needed, skip it at the sender, and the ones behind it follow.

## Send messages

```yaml title="channels/adt-to-lab/channel.yaml"
source:
  file: { dir: ../../data/adt-to-lab/in }
transform: ./transform.ts
destinations:
  - mllp:
      host: lab.example.com
      port: 2576
      tls:
        ca: ../../certs/lab-ca.pem
        cert: ../../certs/pathways-client.pem
        key: ../../certs/pathways-client.key
      ackTimeout: 10s
```

- **`tls: {}`** verifies the receiver's certificate against Node.js's built-in roots; **`tls.ca`**
  trusts your own CA in their place. The certificate is always verified.
- **`tls.cert` and `tls.key`** present a client certificate, for a receiver that requires mutual TLS.
  Set both or neither, or `tls.pfx` with its `passphrase` in their place.
- **`tls.minVersion`, `tls.profile` and `tls.ciphers`** work as on the source: see
  [Choose the TLS version and cipher suites](#choose-the-tls-version-and-cipher-suites).
- **`ackTimeout`** (10 seconds by default) is how long to wait to connect, and then for each ACK.

The destination keeps one connection open and reuses it, and opens a new one after any failure so a
late ACK can never answer the wrong message. The ACK decides what happens:

| The receiver answers                                                                                 | The delivery                                   |
| ---------------------------------------------------------------------------------------------------- | ---------------------------------------------- |
| `AA` or `CA`                                                                                         | delivered                                      |
| `AE` or `CE`                                                                                         | failed for good; the destination moves on      |
| `AR` or `CR`, no ACK in time, an ACK that cannot be read or answers another MSH-10, or no connection | retried, with later messages waiting behind it |

An output that holds an MLLP framing byte can never be sent, so it fails at once.

A resend after an attempt was cut off by a stop is sent unchanged: the same bytes, with the same
MSH-10 control ID, so a receiver that checks control IDs can spot the repeat. Pathways adds no field
to the message. The engine logs it as a `possible-duplicate`; see
[Delivery and errors](./delivery-and-errors.md#a-resend-after-a-crash-is-flagged).

## Related

- [Authenticate endpoints and use TLS](./secure-endpoints.md).
- [How delivery and errors work](./delivery-and-errors.md): retries and order.
- [Configuration reference: MLLP](./configuration-reference.md#mllp-source).
