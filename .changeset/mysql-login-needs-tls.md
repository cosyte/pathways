---
"@cosyte/pathways": patch
---

`pathways start`, and every other command that opens the store, now says what to do when a MySQL login fails with `PUBLIC_KEY_RETRIEVAL_NOT_ALLOWED`: connect with TLS, by setting `tls` under `storage.mysql` in place of `plaintext: true`.

`mysql2` 3.26 and later refuses some MySQL logins on a connection without TLS, and Pathways printed only the code. The code and the exit code are unchanged. The storage documentation says which accounts are affected and why the failure can start after a database restart.
