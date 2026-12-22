---
"@cosyte/pathways": patch
---

`pathways start` now warns before a TLS certificate it uses expires: it logs `certificate-expiring` at start and then once a day from 30 days before the end, and `certificate-expired`, at error level, once it has ended.

Before, nothing in the log said so until connections failed. The check covers every certificate file the configuration names: those of sources, destinations, webhooks, the health endpoint and the database server, client certificates and CAs included. A certificate that is not valid yet logs `certificate-not-yet-valid`. Each line names the channel or endpoint, the certificate's role and its configuration key, with the date and the days left, and never a path or a subject. When a file holds several certificates, the line is for the first to end.

A replaced certificate still takes effect only at a restart, and the documentation now says how to replace one without losing messages.
