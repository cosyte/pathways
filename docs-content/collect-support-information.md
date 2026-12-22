---
id: collect-support-information
title: Collect information for support
sidebar_label: Support information
description: "What to send whoever helps you with Pathways: versions, status, nodes, logs, and configuration, with no message content and no secrets in it."
---

# Collect information for support

Five things let someone help you without seeing a message: the versions, the status, the nodes, the
log, and the configuration. None of these commands prints a message's content, its output, an error's
own text, or a secret's value.

## Collect it

Run this in the project folder, with the environment the engine runs with:

```bash title="collect.sh"
mkdir support
node --version > support/versions.txt
npx pathways --version >> support/versions.txt
npx pathways status --json > support/status.json
npx pathways nodes --json > support/nodes.json
npx pathways validate --print > support/configuration.json
```

Then add the engine's log from an hour before the problem until now, from wherever it goes:

```bash
docker compose logs --no-color --since 2h pathways > support/engine.log
journalctl --unit pathways --since "2 hours ago" --output cat > support/engine.log
```

Under Docker Compose, run each `pathways` command inside the engine's container, as
`docker compose exec -T pathways /nodejs/bin/node /app/dist/bin/pathways.mjs status --json`, and add
the output of `docker compose images`.

Write down what you saw too: when it started, the channel, the message ids, and what changed just
before.

## Read it before you send it

| File                 | What it holds                                                                                             | What to look for                                                                                                                                                                                                            |
| -------------------- | --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `versions.txt`       | two version numbers                                                                                       | nothing                                                                                                                                                                                                                     |
| `status.json`        | channel names, counts, ids, times                                                                         | channel names that tell more than you want to share                                                                                                                                                                         |
| `nodes.json`         | node ids, host names, process ids, versions                                                               | host names                                                                                                                                                                                                                  |
| `configuration.json` | every setting, with a secret as the name of the variable, file, or store it is read from, never its value | addresses and folder names, and anything secret typed into the YAML as plain text, such as a token in a URL or in a transform's `config:`. Remove it, then move it to [a secret](./read-secrets.md), since it was never one |
| `engine.log`         | JSON lines with ids, counts, and codes, and whatever your own code prints                                 | lines that are not the engine's. A `console.log` in a transform goes to the same output, unfiltered, and can hold patient data: see [what your own code writes](./logs-and-codes.md)                                        |

If your own code prints to the log, keep only the lines that are JSON with an `event`, and read what
is left:

```bash
grep '^{.*"event":' support/engine.log > support/engine-events.log
```

## Never send

- A message, or a part of one, a screenshot of one included. Send its id, and what kind of message it
  is, such as `ORU^R01`. If a message is needed to show the problem, [make a synthetic
  one](./make-sample-messages.md) that shows it too.
- The output of `pathways messages show` with `--content`, or of `pathways test` on a real message.
- The database, a backup of it, or a file from a message folder.
- `.env`, a master key, a token, or a connection URL. If one was sent, replace it.

The [issues of the repository](https://github.com/cosyte/pathways/issues) are public. Host names,
addresses, and the names of your partners do not belong there, so paste the few lines that matter
rather than whole files.

## Related

- [Troubleshooting](./troubleshooting.md): the errors people meet most.
- [Logs, errors and codes](./logs-and-codes.md): what each log line means.
- [Check status and health](./check-status-and-health.md).
