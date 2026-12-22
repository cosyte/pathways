---
id: watch-the-engine
title: Watch the engine
sidebar_label: Watch the engine
description: "The five things to watch on a running engine, what each alert means and what to do, a check from outside, and how a stuck engine is restarted."
---

# Watch the engine

Five things tell you whether messages move. A project from `pathways init` serves them all on its
[health endpoint](./check-status-and-health.md#serve-a-health-endpoint), and
`monitoring/pathways-alerts.yml` holds a Prometheus alert for each.

1. **The engine answers**, from outside its own host.
2. **The database answers.** Without it nothing is stored, so nothing is acknowledged.
3. **Every source is up.** A source that is down takes no messages.
4. **No message waits too long.** The oldest pending delivery's age rises while a destination is
   down or refusing.
5. **No failure waits for an operator.** Failed messages and deliveries stay until someone replays or
   clears them.

Watch the free space of the disk that holds the database, the message folders, and the logs too,
with whatever watches the host. Pathways does not measure it.

## What each alert means

Put your own channel and message id in the commands. Under
Docker, run a command as `docker compose exec pathways /nodejs/bin/node /app/dist/bin/pathways.mjs`
in place of `npx pathways`.

| Alert                       | What it means                                                                                       | What to do                                                                                                                                                           |
| --------------------------- | --------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PathwaysDown`              | Prometheus got no answer from an engine for 2 minutes, or its token was refused                     | See whether the process runs, and read the last lines of its log. If it runs, compare the token Prometheus sends with the engine's                                   |
| `PathwaysNoActiveEngine`    | no engine is running the channels: all are down, or each is a standby                               | Run `npx pathways nodes` to see which engines have a heartbeat, and start one                                                                                        |
| `PathwaysStoreDown`         | the database failed or did not answer in 5 seconds. The other alerts are quiet meanwhile            | Bring the database back. An engine that stopped because of it starts again under its supervisor                                                                      |
| `PathwaysSourceDown`        | a channel's source cannot listen or poll, or lost its connection                                    | Find `source-start-failed` or `source-read-failed` in the log: its code says why, such as `EADDRINUSE` (another process holds the port). The engine keeps trying     |
| `PathwaysQueueStuck`        | a delivery has waited over 10 minutes, for 5 minutes                                                | Run `npx pathways status adt-to-lab`: is it retrying, or is the channel paused? Then see [A delivery keeps retrying](./troubleshooting.md#a-delivery-keeps-retrying) |
| `PathwaysRetrying`          | a destination has refused or not answered for 15 minutes                                            | Ask whoever runs the receiver. The deliveries go on by themselves once it answers                                                                                    |
| `PathwaysDeliveriesFailing` | a delivery failed for good in the last 15 minutes: the receiver rejected it, or its retries ran out | Run `npx pathways messages show 12` for its code. Fix the cause, then [replay it](./inspect-replay-and-clear-messages.md)                                            |
| `PathwaysFailuresWaiting`   | a channel holds failed messages or deliveries                                                       | Run `npx pathways messages --status failed`, then replay or clear each one                                                                                           |

Set the waits and the 10 minutes in the rules to what your receivers can live with. A channel that
only sends at night needs other numbers than one that carries emergency admissions.

## Check from outside

An engine that is dead cannot say so, and neither can a monitor on the same host. Ask from another
machine. Two things do this:

- **Prometheus on another host** scrapes the endpoint, and `PathwaysDown` fires when it gets no
  answer. Give the health endpoint a `host` that Prometheus can reach, and `tls`: see
  [Collect metrics](./collect-metrics.md#serve-them).
- **A scheduled request**, where you have no Prometheus. It fails when the engine does not answer in
  10 seconds, or answers that its database or a source is down (503):

```bash
curl --fail --silent --show-error --output /dev/null --max-time 10 \
  --cacert certs/ca.pem --header "Authorization: Bearer $PATHWAYS_HEALTH_TOKEN" \
  https://pathways.internal.example:9090/ || echo "Pathways does not answer, or is unavailable"
```

Put your own notice in place of the `echo`: an email, or a request to your paging service. A standby
answers 503 too, so ask only the address of the active engine, or accept either.

What watches can die as well. Have the watching side report to a service that raises an alarm when
the reports stop, often called a heartbeat or dead man's switch. In Prometheus that is a rule that
always fires (`expr: vector(1)`), sent to such a service.

## Restart a stuck engine

An engine that ends is started again by its supervisor: `restart: unless-stopped` in Compose,
`Restart=always` in systemd, and Kubernetes by default. An engine that is stuck still runs, so
something has to ask it. `/livez` on the
[probe listener](./check-status-and-health.md#probe-liveness-and-readiness) answers `stalled` when
the engine loop has made no step within its bound, and nothing at all when the process hangs.

Ending the engine loses no stored message. A delivery that was on its way can be sent again, as
[at-least-once delivery](./delivery-and-errors.md#at-least-once) allows. When it had to be killed,
the next start writes `unclean-shutdown` to the audit log.

Before you first shorten `retention` on a channel with a large backlog, run `pathways retention` by
hand: one very long delete reads as `stalled`, and each of the restarts below would cut it off and
start it over.

### Docker Compose

Compose restarts a container that exits, never one that is `unhealthy`. So the health check in the
starter's `compose.yaml` does the work itself: when `/livez` says `stalled` or gives no answer three
times in a row, it sends the engine SIGTERM, and SIGKILL 45 seconds later. The container then exits,
and `restart: unless-stopped` starts it. It needs `init: true`, since nothing inside a container can
force its process 1 to end. A source or a database that is down makes the container `unhealthy` and
ends nothing, because a restart would not bring either back.

Plain `docker run` has neither the check nor the init process. Use Compose, or run the engine under
systemd as below.

### systemd

systemd restarts an engine that exits. It cannot tell that one is stuck: Pathways does not send the
notifications `WatchdogSec=` waits for, so do not set it. Use a timer that asks `/livez` instead.
This needs a `probes` block in `pathways.yaml` with port 9091, and `curl`:

```ini title="/etc/systemd/system/pathways.service"
[Unit]
Description=Pathways
Wants=network-online.target
After=network-online.target

[Service]
User=pathways
WorkingDirectory=/srv/pathways
EnvironmentFile=/etc/pathways/env
ExecStart=/usr/bin/node node_modules/@cosyte/pathways/dist/bin/pathways.mjs start
Restart=always
RestartSec=5
# Longer than drain.timeout, 30 seconds by default. SIGKILL follows.
TimeoutStopSec=45

[Install]
WantedBy=multi-user.target
```

```ini title="/etc/systemd/system/pathways-live.service"
[Unit]
Description=Restart Pathways when it is stuck

[Service]
Type=oneshot
# Skipped while an operator has stopped the engine.
ExecCondition=/usr/bin/systemctl is-active --quiet pathways.service
ExecStart=/bin/sh -c 'curl --fail --silent --output /dev/null --max-time 10 --retry 2 --retry-delay 5 --retry-all-errors http://127.0.0.1:9091/livez || systemctl restart pathways.service'
```

```ini title="/etc/systemd/system/pathways-live.timer"
[Unit]
Description=Ask Pathways every 30 seconds whether it is stuck

[Timer]
OnBootSec=2min
OnUnitInactiveSec=30s

[Install]
WantedBy=timers.target
```

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now pathways.service pathways-live.timer
```

The log goes to the journal, which has a size limit of its own (`SystemMaxUse=` in
`journald.conf`).

### Kubernetes

A `livenessProbe` on `/livez` is all it takes: the kubelet ends a container whose probe keeps
failing, SIGTERM first, and starts it again. See the
[deployment on the stop and upgrade page](./stop-and-upgrade-a-node.md#kubernetes). Never point the
liveness probe at `/readyz`, or a database that is down restarts every engine. The kubelet also
limits each container's log (`containerLogMaxSize`, 10 MiB, and `containerLogMaxFiles`, 5, by
default).

## Related

- [Collect metrics](./collect-metrics.md): what each metric counts.
- [Check status and health](./check-status-and-health.md): the endpoint, the probes, and heartbeats.
- [Troubleshooting](./troubleshooting.md).
