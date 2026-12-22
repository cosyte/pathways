---
"@cosyte/pathways": patch
---

The SMTP destination now sends through `nodemailer` 10.6.10, up from 10.4.0, and reads a refusal correctly when the mail server hangs up right after it.

A server that offers `PIPELINING` gets the sender, the recipients and `DATA` in one go. When it refused the sender or every recipient and then closed the connection in place of answering `DATA`, the delivery was read as a lost connection and retried. It now carries the server's own reply, so a 5xx is rejected (such as `SMTP_RCPT_550`) and a 4xx is retried under its own code (such as `SMTP_RCPT_452`).

The Docker image also moves to `croner` 11.2.0, `kysely` 0.29.10, `@cosyte/hl7` 0.2.1, `@cosyte/x12` 0.2.1 and `@cosyte/fhir` 0.2.1. The version ranges in `package.json` already admitted these, so a new npm install has them today.

What a caller must change: with `croner` 11.2.0, a `poll: { cron: ... }` whose stepped range ends outside its field, such as `0 0-24/7 * * *`, is refused when the project loads, where it used to run. End the range at the field's last value, as in `0 0-23/7 * * *`. Two rare forms are still accepted and run on other days: `SUN-SUN` now means Sunday only, where it meant every day, and a day-of-month list that starts with `*`, such as `*,1`, no longer limits the days, so `0 12 *,1 * MON` runs on Mondays only, where it ran every day.
