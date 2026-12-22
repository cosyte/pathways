---
"@cosyte/pathways": patch
---

An MLLP source now answers every message it stored before it closes the connection, and refuses whole a frame with a stray start or end byte inside it, instead of storing or delivering a part of it.

When a whole message and bytes the source cannot read (a frame it refuses, or stray bytes outside a frame) arrived together, the message was stored and the connection closed before its `AA` went out, so the sender sent it again and it was delivered twice. The connection now reads nothing more, answers each message it already took in, then closes. The wait is bounded by `drain.timeout` (30 seconds by default). `AA` is still sent only for a message that was stored or, on a channel that stores nothing, that every destination accepted. The same holds for a source that dials out.

`@cosyte/mllp` moves to 0.2.0, in the Docker image too. Where a frame with a VT (0x0B) or an FS (0x1C) inside it ends cannot be told, so nothing of it is stored, no ACK is sent and the connection closes. The image, on 0.1.14, stored and delivered the part before a stray FS as if it were the whole message, and stored the part after a stray VT as failed, answering `AE`. A new npm install already refused such a frame. Each refusal is logged as `mllp-frame-refused`, with a `code` and a `byteOffset` and never the bytes, and is counted in `pathways_messages_refused_total` with the outcome `rejected`. A sender that keeps sending the same frame is refused each time: the documentation says how to find and correct it.

What a caller must change: an alert on failed messages with `inbound: MLLP_TRAILING_BYTES`, on `mllp-unreadable` lines with that problem, or on `mllp-source-error` lines with the code `MLLP_PAYLOAD_CONTAINS_VT` or `MLLP_PAYLOAD_CONTAINS_FS`, watches for `mllp-frame-refused` instead. On the sending side, a delivery whose ACK holds a stray VT is still retried, under the code `MLLP_PAYLOAD_CONTAINS_VT` where it was `ACK_UNREADABLE`. An ACK builder is no longer called with the problem `MLLP_TRAILING_BYTES`, or with `AE` for an `unreadable` message.
