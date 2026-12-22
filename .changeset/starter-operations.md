---
"@cosyte/pathways": patch
---

A project from `pathways init` now serves the health endpoint and its metrics on this machine only, behind a bearer token, and carries alert rules for Prometheus in `monitoring/pathways-alerts.yml`.

`npm start` writes the token to `.pathways/health-token` the first time. `npx pathways start` does not, so run `npm run health-token` once before it, or name an environment variable in `health.auth`.

The starter's `compose.yaml` limits the size of each service's log, asks for `PATHWAYS_HEALTH_TOKEN` in `.env`, and publishes the health endpoint to `127.0.0.1:9090`. Its health check now ends an engine that is stuck, so Docker starts it again; before, Compose left it running as `unhealthy`. A project that `pathways init` wrote earlier is not changed.
