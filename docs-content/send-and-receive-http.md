---
id: send-and-receive-http
title: Send and receive messages over HTTP
sidebar_label: HTTP
description: "Take each POST or PUT over HTTPS as one message, with a bearer token or mutual TLS, answered as you choose, and send each output to a URL by the method you set."
---

# Send and receive messages over HTTP

The HTTP source takes the body of each POST (or PUT, when you allow it) as one message. The HTTP
destination sends each output to a URL, by POST unless you name another method. Both run over HTTPS unless the block says `plaintext: true`,
and both work with any format.

## Take messages over HTTPS

```yaml title="channels/results-in/channel.yaml"
format: fhir
source:
  http:
    port: 8443
    path: /results
    tls:
      cert: ../../certs/server.pem
      key: ../../certs/server.key
    auth:
      bearer: { env: RESULTS_TOKEN }
    maxBytes: 5MB
destinations:
  - file: { dir: ../../data/results-in/out }
```

- **`host`** is `127.0.0.1` by default; set it to take requests from other machines.
- **`path`** is `/` by default. Any other path answers 404. To listen on several, list them in
  **`paths`** instead, such as `paths: [/adt, /results]`; a channel sets one or the other.
- **`methods`** is `[POST]` by default. `[POST, PUT]` takes both, and `[PUT]` takes PUT alone.
- **`response`** says how a stored message is answered: by default 202 with its id as JSON. See
  [Answer with an HL7 ACK](#answer-with-an-hl7-ack) and
  [Answer with a fixed response](#answer-with-a-fixed-response).
- **`auth`** is a bearer token by default, read at start from the environment variable `bearer.env`
  names, or from `PATHWAYS_HTTP_TOKEN` when `auth` is not set. A token is at least 16 characters of
  letters, digits and `-._~+/`, and never goes in the YAML. With `tls.ca` set and no `auth`, mutual
  TLS authenticates instead; `auth: none` turns authentication off.
- **`maxBytes`** is 10 MB by default.

A sender POSTs the message as the request body:

```bash
curl --cacert certs/ca.pem \
  -H "Authorization: Bearer $RESULTS_TOKEN" \
  --data-binary @patient.json \
  https://pathways.example.com:8443/results
```

The source answers once it knows what became of the message, and never echoes the body:

| Status | When                                                              |
| ------ | ----------------------------------------------------------------- |
| 202    | stored; the body is `{"id": <message id>}`                        |
| 400    | the body is empty, or the path breaks the path rule below         |
| 401    | the bearer token is missing or wrong                              |
| 404    | a path the source does not listen on                              |
| 405    | a method `methods` does not name; `Allow` lists the ones it does  |
| 413    | the body is larger than `maxBytes`                                |
| 415    | the body is compressed (`Content-Encoding` other than `identity`) |
| 422    | the channel refuses the body; sending it again will not help      |
| 503    | the message could not be stored; the sender should send it again  |

On an `hl7v2` channel a body that holds a second message (see
[Work with formats](./work-with-formats.md)) is stored as failed with
`inbound: MULTIPLE_MESSAGES` and answered 422, with
`{"error": ..., "code": "MULTIPLE_MESSAGES", "id": <message id>}`, whatever `response` says: a sender
is never told such a body was taken. Before this release it was answered 202 (or the fixed
response), though the engine stored it as failed and a replay failed again; a sender that read every
2xx as taken now sees the refusal. With `response: ack` it is answered `AE` at 200, as before. The
engine logs `http-unreadable` with the message id and the code. With `batch:` the answer is for the
whole batch, and stays 202 with every piece's id (or the fixed response) when a piece is stored as
failed, such as one that holds a second message: the `batch` log line counts it in `failed`.

On a channel that stores nothing (`storage.content: none`), 202 means every destination accepted the
message, and its `id` is the message's pass id, which no command can look up. A destination that failed in a way that may pass
gets 503 with `Retry-After`, and a transform that failed or a destination that rejected the message
for good gets 422 (with `response: ack`, 200 and an `AE` ACK). See [Pass messages through without
storing them](./pass-messages-through-without-storing.md).

### How a request's path is matched

Each request's path is read by one rule, and the paths you configure pass the same rule when the
configuration loads:

1. The path is everything before the first `?`. The query string never changes which path matched.
2. A `\`, or an encoded `/` or `\` (`%2F`, `%5C`, in either case), answers 400: decoded, it would
   move a boundary between segments.
3. Every other percent-encoded byte is decoded as UTF-8, so `/lab%20results` is `/lab results`. An
   encoding that does not decode, or a control character, answers 400.
4. One trailing `/` is ignored, except on `/` itself: `/adt/` is `/adt`.
5. An empty segment (`//`) or a dot segment (`.` or `..`, written or encoded) answers 400. Nothing is
   resolved, so `/adt/../admin` never reaches `/admin`.

What remains is compared exactly, letter case included, with each configured path. A configured path
holds no `%`, `?` or `#`, and two that read the same, such as `/adt` and `/adt/`, are refused.

## Answer with an HL7 ACK

HL7 over HTTP is a draft transport for HL7 v2 messages in HTTP requests. It is published as
[HL7 over HTTP on NIST's v2+ pages](https://pages.nist.gov/v2plusDemo/hl7-over-http.html) and as
[the transport chapter of HL7 Europe's v2+ rendering](https://www.hl7.eu/refactored/transport02http.html).
What Pathways takes from it:

- A message is the body of a POST, with the media type `x-application/hl7-v2+er7` for the pipe and
  hat encoding.
- The receiver answers 200 with the HL7 ACK as the body, in the same media type, whether the ACK is
  `AA`, `AE` or `AR`: the ACK, not the HTTP status, says what became of the message.
- An HTTP error status means the request itself failed, and its body is not an HL7 message.

With `response: ack`, on a channel whose format is `hl7v2`, the source answers that way:

```yaml title="channels/adt-in/channel.yaml"
source:
  http:
    port: 8443
    path: /hl7
    response: ack
    tls:
      cert: ../../certs/server.pem
      key: ../../certs/server.key
destinations:
  - file: { dir: ../../data/adt-in/out }
```

- The message is stored first, and the ACK is sent only once it is: `AA`, built the way the
  [MLLP source](./send-and-receive-mllp.md) builds it, with MSA-2 echoing the message's MSH-10.
- A message with no usable MSH header (none that parses, no MSH-10, or more than one message in the
  body: a second `MSH`, `FHS` or `BHS` header in any letter case) is stored as failed and answered
  `AE`, at 200. A body is one message. The engine logs `http-unreadable` with the
  message id and the problem's code.
- The request's `Content-Type` must be `x-application/hl7-v2+er7` or `application/hl7-v2`, in any
  letter case, with any parameters. The ACK goes back in the same one, with `charset=utf-8`, or
  `charset=iso-8859-1` when the message's MSH-18 names an ISO 8859 character set, as the ACK is then
  written in it. Any other media type, or none, answers 415.
- POST is the only method, whatever `methods` says, and another answers 405 with `Allow: POST`.
- When the message cannot be stored, the answer is 503 with no ACK, so the sender sends it again.
- Every answer that is not 2xx (400, 401, 404, 405, 413, 415, 500, 503) is plain text, never JSON and
  never HL7. Each answer carries a `Date` header.

A sender POSTs the message as the body:

```bash
curl --cacert certs/ca.pem \
  -H "Authorization: Bearer $PATHWAYS_HTTP_TOKEN" \
  -H "Content-Type: x-application/hl7-v2+er7; charset=utf-8" \
  --data-binary @a01.hl7 \
  https://pathways.example.com:8443/hl7
```

## Answer with a fixed response

Some senders want a particular status or header back. `response` can give the same answer to every
stored message:

```yaml title="channels/orders-in/channel.yaml"
format: json
source:
  http:
    port: 8443
    paths: [/orders, /orders/v2]
    methods: [POST, PUT]
    response:
      status: 200
      contentType: text/plain
      headers:
        X-Receiver: pathways
      body: OK
    tls:
      cert: ../../certs/server.pem
      key: ../../certs/server.key
destinations:
  - file: { dir: ../../data/orders-in/out }
```

- **`status`** is a 2xx status, 200 to 299, checked when the configuration loads.
- **`contentType`** is the `Content-Type` sent, a media type such as `text/plain`. None is sent when it
  is not set.
- **`headers`** are sent with every answer, by the HTTP destination's rules: a valid name and value,
  and a header whose name suggests a credential read with `{ env: NAME }`. `Content-Type`,
  `Content-Length`, `Date`, `Connection`, `Keep-Alive` and `Transfer-Encoding` are set by Pathways and
  cannot be set here. Nothing is copied from the request.
- **`body`** is the text sent, at most 4,096 characters, empty by default, and none with a 204 or 205.
  It is what you wrote, never the message.

Refusals and a store failure are answered as in the table above.

## Send each output to a URL

```yaml title="channels/adt-to-fhir/channel.yaml"
source:
  file: { dir: ../../data/adt-to-fhir/in }
transform: ./transform.ts
destinations:
  - http:
      url: https://fhir.example.com/Bundle
      headers:
        Authorization: { env: FHIR_SERVER_AUTH }
        X-Source: pathways
      timeout: 30s
```

- **`url`** is `https://`. An `http://` URL needs `plaintext: true`, and credentials never go in the
  URL.
- **`headers`** are sent with every request. A header whose name holds `auth`, `cookie`, `token`,
  `secret`, `password`, `key`, `signature` or `credential`, in any case, carries a credential, so it
  must be read from the environment with `{ env: NAME }`. `Content-Type` is set
  from the channel's format (`application/hl7-v2`, `application/fhir+json`, `application/edi-x12`,
  `application/xml`, `application/json` or `text/plain`) unless you set it.
- **`tls.ca`** trusts your own CA in place of Node.js's built-in roots; **`tls.cert` and `tls.key`**
  present a client certificate. The server's certificate is always verified.
- **`timeout`** (30 seconds by default) is how long one attempt may take, from connecting to the
  answer.
- **`resendHeader`**, when set, names a header sent only on a possible duplicate: a resend after an
  attempt was cut off by a stop, so the server may have the message already. Its value is the number
  of attempts before, such as `1`. The body is the same either way. See
  [Delivery and errors](./delivery-and-errors.md#a-resend-after-a-crash-is-flagged).

## Choose the method, fill the URL, and name each output

```yaml title="channels/orders-out/channel.yaml"
source:
  file: { dir: ../../data/orders-out/in }
transform: ./transform.ts
destinations:
  - http:
      url: https://orders.example.com/patients/{mrn}/orders
      method: PUT
      query:
        visit: "{visit}"
        source: pathways
      idempotencyHeader: Idempotency-Key
      headers:
        Authorization: { env: ORDERS_AUTH }
```

- **`method`** is `POST` (the default), `PUT`, `PATCH`, `DELETE` or `GET`. `GET` and `DELETE` send no
  body and no `Content-Type`.
- **A placeholder**, a [`ctx.meta`](./use-the-message-context.md) key in braces such as `{mrn}`, may
  stand in the URL's path and in each `query` value. Each message's own value fills it,
  percent-encoded: `SYN/0001` becomes `SYN%2F0001`, so it stays one path segment, and no value can
  change the scheme, the host or the port. A placeholder in the host, the port or the URL's own
  query is refused when the configuration loads; put query values in `query:`.
- **A message that cannot fill the URL** fails that delivery for good, and the destination moves on:
  a key its metadata lacks (`rejected: URL_TEMPLATE_MISSING mrn`), an empty value in the path
  (`URL_TEMPLATE_EMPTY`), a value of `.` or `..`, which would move the path (`URL_TEMPLATE_REFUSED`),
  or text that cannot be encoded (`URL_TEMPLATE_ENCODING`). The error names the key, never the
  value.
- **The metadata** is the message's stored `ctx.meta`. In this release nothing sets it yet (see
  [Use the message context](./use-the-message-context.md)), so a URL with a placeholder fails each
  delivery until it is.
- **`idempotencyHeader`** names a header sent on every attempt, `<messageId>-<seq>` such as `12-0`,
  the same for each attempt of one output, so a receiver that keeps idempotency keys drops a copy
  it already has. After you restore the database from a backup,
  [move its id counters](./back-up-and-restore.md#3-move-the-id-counters) first, or a new message is
  sent under a key the receiver has seen, and dropped.

:::warning
A value in a URL is written to the server's access log, and to the log of any proxy on the way.
Fill a URL with an identifier such as an MRN only when the receiver's API asks for it there, and
send the rest in the body.
:::

## Allow a destination on your own network

Every connection the destination opens is checked against the address it connects to, at each
connect, so a name that once resolved to a public address and now resolves to an internal one (DNS
rebinding) is caught too. These are refused unless the destination allows them:

- loopback: `127.0.0.0/8` and `::1`;
- link-local: `169.254.0.0/16` and `fe80::/10`, where cloud metadata services answer;
- private: `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10` and `fc00::/7`;
- unspecified: `0.0.0.0/8` and `::`.

A refused connection is retried, with the code `ADDRESS_REFUSED`, until the configuration changes.
List the networks a destination may reach in `allowNetworks`, each an address or a CIDR range:

```yaml title="channels/adt-to-lab/channel.yaml"
source:
  file: { dir: ../../data/adt-to-lab/in }
destinations:
  - http:
      url: https://lab.internal.example.com/hl7
      allowNetworks: [10.20.0.0/16]
```

A name that resolves to both refused and allowed addresses connects to an allowed one. The webhook
hook is not checked this way.

## What the answer does

The answer decides what happens:

| The server answers                                     | The delivery                                                      |
| ------------------------------------------------------ | ----------------------------------------------------------------- |
| 2xx                                                    | delivered                                                         |
| 408, 425, 429, 5xx, no answer in time, a network error | retried, with later outputs waiting behind it                     |
| 3xx                                                    | held: retried every 5 minutes, never followed, with its own event |
| 101, any other 4xx                                     | failed for good; the destination moves on                         |

A retry waits 1 second, then 2, 4, 8 and so on, up to 5 minutes. When a 429 or a 503 carries a
`Retry-After` header, the retry waits as long as it asks if that is longer, still never more than 5
minutes. `Retry-After` is read as a whole number of seconds (`Retry-After: 120`) or as an HTTP date
(`Retry-After: Wed, 11 Nov 2026 09:30:00 GMT`), and a date already past counts as no wait. A value
that is negative, has a fraction, is empty, has more than nine digits or is not a date that exists,
or a header sent twice, is ignored, and the retry waits its usual time. On any other status the
header is ignored. The time of the next attempt is stored, so a restart keeps the wait.

Redirects are not followed, since following one could send a message to a host nobody configured. A
3xx answer holds the delivery: no connection is made to its `Location`, the delivery is tried again
every 5 minutes, and the engine logs `delivery-redirected` and sends hooks a `delivery-redirected`
event, each naming the status and the host the `Location` names, never its path or query. Fix the
destination's `url` and the queue moves on. The response body is read and dropped, never logged.

## Settle by an HL7 v2 XML acknowledgement

Some web services take HL7 v2 in the XML encoding and answer each POST, on the same connection, with
an XML acknowledgement: an `ACK` whose `MSA.1` says whether the message was taken. With `ack: xml`,
the destination reads that answer and settles the delivery by its code, much as an
[MLLP destination](./send-and-receive-mllp.md) settles one by its ACK, with `AE` and `AR` the
other way round (see below).

```yaml title="channels/results-to-lab-network/channel.yaml"
source:
  file: { dir: ../../data/results-out }
transform: ./transform.ts
destinations:
  - http:
      url: https://results.example.test/hl7
      headers:
        Content-Type: application/xml
      # The client certificate the service issued to the lab, and the CA its server's is signed by.
      tls: { ca: service-ca.crt, cert: lab.crt, key: lab.key }
      ack: xml
```

| A 2xx answer whose body is                                                            | The delivery                              |
| ------------------------------------------------------------------------------------- | ----------------------------------------- |
| an acknowledgement with `AA` or `CA`                                                  | delivered                                 |
| an acknowledgement with `AE` or `CE`                                                  | retried, coded `ACK_AE` or `ACK_CE`       |
| an acknowledgement with `AR` or `CR`                                                  | failed for good; the destination moves on |
| an acknowledgement whose `MSA.2` is not the `MSH.10` sent                             | retried, coded `ACK_CONTROL_ID_MISMATCH`  |
| not XML, not exactly one acknowledgement, a code not listed, over 1 MiB, or cut short | retried, coded `ACK_UNREADABLE`           |

- **Any other status** is read by the status table above, whatever its body says.
- **The answer is read within `timeout`**, from connecting to its last byte.
- **The XML is read safely**: a document type declaration or an entity is refused, and so is a
  document deeper than 32 elements or one with more than 20,000 nodes. Elements are matched by their
  local name, so an answer in the HL7 namespace (`urn:hl7-org:v2xml`), one under a prefix and one in
  no namespace read the same.
- **One acknowledgement, in one shape.** An answer is read only when the whole document holds
  exactly one `MSA`, a child of its root element; exactly one `MSA.1`, a child of that `MSA`; at most
  one `MSA.2`, a child of that `MSA`; and at most one `MSH`. `MSA.1` and `MSA.2` hold text alone, no
  element and no comment, and the code is one of the six above in upper case with nothing around
  it: a code with spaces or a line break before or after it, or in lower case such as aa, is not
  read. Anything else is unreadable and retried, never settled by the first thing found: an
  answer that also holds a second `MSA` or `MSA.1` at any depth or under any prefix could also be
  rejecting the message. An answer wrapped in a SOAP envelope, where the `MSA` sits deeper, is
  unreadable and retried too.
- **Only `MSA.1` and `MSA.2` are read**, and `MSH.10` of the message sent, to match them. The rest of
  the answer is dropped, never logged.
- **The message sent is read once per delivery**, before its first POST, whatever its size, so a
  result with a large embedded report is checked like a small one, and an attempt after the first
  does not read it again. It must hold exactly one `MSH`, at any depth, with exactly one `MSH.10`
  child holding text alone. Two kinds of message sent as XML are not sent at all, and the delivery
  fails at once, since the same body goes on every attempt and sending it again could only post it
  to the receiver once more:
  - XML in any other shape (no `MSH`, a batch with several, or an `MSH` without one `MSH.10`), whose
    answer could never be matched to it, fails with the reason `SENT_XML_NO_CONTROL_ID`;
  - XML the reader refuses (not well-formed, not UTF-8, or with a document type declaration or an
    entity anywhere, even in a CDATA section) fails with the reason `SENT_XML_UNREADABLE`.

  Either is stored as the reason, fires a `delivery-rejected` event, and can be
  [replayed](./inspect-replay-and-clear-messages.md#replay-a-failed-message) once the transform is
  fixed.

- **The control ID check is skipped only for a body that is not XML at all**: one that does not open
  with `<`, after any spaces, tabs, line breaks or byte order mark. So a pipe-delimited HL7 v2 body
  sent with `ack: xml` is not checked: its answer is settled by its code alone. A destination whose
  format is `hl7v2` or `text` sends whichever text its transform returns, pipe-delimited or XML, so
  that cannot be told at load. A destination whose format is `fhir`, `x12`, `ccda`, `json` or `csv`
  is refused at load with `ack: xml`, since what it sends is not an HL7 v2 message. So is one whose
  `method` is `GET` or `DELETE`, since it sends no body for the acknowledgement to answer.
- **The body is sent as the transform returned it.** Writing the message in the v2 XML encoding is
  the transform's work; `ack: xml` reads the answer only.
  [Send a lab result as v2 XML over HTTPS](./send-a-lab-result-as-v2-xml.md) writes it with
  `toHl7Xml` from `@cosyte/hl7`, in a project to copy.

### For the animal diagnostic lab network

This setting follows the public description of how labs in the US National Animal Health Laboratory
Network send results to USDA APHIS: an HTTPS web-service call that carries one message in the HL7
v2.6 XML encoding, answered on the same connection by an XML `ACK_R25` with `AA`, `AE` or `AR`. We
have not tested it against the network itself: onboarding needs accounts, a lab OID and certificates
that only a lab holds. Before production, a lab sends test messages to the network's test endpoint
until each comes back `AA`, as the network's onboarding asks.

Where the network's public documents and this setting differ, or say nothing:

- `AE` and `CE` are retried and `AR` and `CR` fail the delivery, following the network's public
  description of the exchange. This is the other way round from the
  [MLLP destination](./send-and-receive-mllp.md), where `AE` fails and `AR` is retried. A failed
  delivery waits for someone to replay it, so a lost result is the larger harm; the retries after an
  `AE` stop where the destination's [`retry`](./configuration-reference.md#retry) settings say,
  and an exhausted delivery can be
  [replayed](./inspect-replay-and-clear-messages.md#replay-a-failed-message) once the message or
  the transform is fixed.
- The destination always POSTs. A public walkthrough of one lab system shows it sending with PUT and
  an account's credentials in headers; the network's quick guide asks only for an HTTPS web-service
  call. Send credentials with `headers`, read from a secret (see [Read secrets](./read-secrets.md)),
  and confirm the method with the network before relying on POST.

## Related

- [Authenticate endpoints and use TLS](./secure-endpoints.md).
- [Check status and health](./check-status-and-health.md): the health endpoint runs on the same server
  code.
- [Configuration reference: HTTP](./configuration-reference.md#http-source).
