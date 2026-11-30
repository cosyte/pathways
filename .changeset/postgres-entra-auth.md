---
"@cosyte/pathways": patch
---

A `storage.postgres` block now takes `auth: entra`, which signs in to Azure Database for PostgreSQL with a Microsoft Entra ID access token from Azure's default chain (a managed identity, with `AZURE_CLIENT_ID` naming a user-assigned one) in place of a password, for both `pathways start` and `pathways migrate`.

The connection URL names the database user and holds no password, such as `postgres://<database_user>@<host>:5432/pathways`. Each new connection signs in with a token for `https://ossrdbms-aad.database.windows.net/.default`, reused until 5 minutes before it expires and then asked for again. No token reaches a log or an error: when none can be had, the connection fails with the code `ERR_PATHWAYS_ENTRA_TOKEN`. It needs the optional peer dependency `@azure/identity`, which the Docker image carries. Without `auth`, or with `auth: password`, a block signs in with the login its URL holds, as before.
