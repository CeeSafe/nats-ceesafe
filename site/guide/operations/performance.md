# Performance

This page gives the figures measured for 1.0.0, explains what limits throughput, and says what has not been
measured yet.

## How the 1.0 figures were taken

- **Machine:** a Linux box running Debian 13, 8 cores, otherwise idle.
- **Load:** generated on the same machine as the servers. The clients therefore compete with the server for the
  same cores.
- **Core:** `natsbench`, 128-byte messages, counted in deliveries a second (a message delivered to ten subscribers
  counts ten times).
- **JetStream:** a pipelined publisher, 128-byte messages, 256 publishes in flight, each acknowledged by the server.
- **Comparison:** nats-server built from the commit the port follows, on the same machine.

## Core messaging

Millions of deliveries a second:

| Test | nats-ceesafe 1.0 | nats-server |
|---|---|---|
| 1 process, 1 subscriber | 0.71 | 1.41 |
| 1 process, 10 subscribers | 2.65 | 1.91 |
| 2 processes | 3.00 | 2.69 |
| 4 processes | 2.73 | 3.74 |
| 6 processes | 2.56 | 4.05 |

With a wide fan-out or a little parallel load, nats-ceesafe matches or passes nats-server. As more client processes
are added, nats-server keeps gaining because it spreads the work over its cores; nats-ceesafe levels off at about
2.5 to 3 million deliveries a second. A single publisher to a single subscriber gets about half nats-server's rate.

The server's CPU time for the whole core benchmark was 6 s, against 14 s for nats-server (and 9 s for nats-ceesafe
before the 1.0 work).

## JetStream publishes

Acknowledged publishes a second:

| Test | nats-ceesafe 0.4.0 | nats-ceesafe 1.0 | nats-server |
|---|---|---|---|
| One server, file stream | 21.8k | 149k | 159k |
| R3 stream, three servers | 4.2k | 49–66k | 95–104k |

On one server, nats-ceesafe is within about 7% of nats-server. A replicated stream reaches between half and
two-thirds of nats-server's rate. R3 results vary from run to run with the server the stream's leader lands on.

## What limits it

### One router task

All core message routing (matching subjects to subscriptions and handing messages to connections) happens in a
single task. One task uses at most one core at a time. Once the router's core is busy, adding clients or cores adds
nothing, which is the plateau in the core table. nats-server does the equivalent work in each client's own
goroutine, so it scales with cores.

Splitting the router across several tasks is planned after 1.0.

### Work per message

On the single-subscriber path, what remains is the router, reader and parser themselves, and subject matching,
mostly hashing each token. The hashing stays keyed, because clients choose subjects and an unkeyed hash would let a
client force collisions. nats-server also has a subject match cache, which nats-ceesafe does not have yet.

### Memory per message

A file stream is held in memory as well as on disk, about 360 bytes per 128-byte message. That costs memory rather
than speed, but it bounds how much a server can hold. See the
[production checklist](/guide/operations/production).

## Worker threads: --workers

```sh
nats-ceesafe --workers 4 -js -sd /data
```

`--workers n` sets the executor's thread count; the default is 1. Connections, the router and the JetStream task
share the executor, and disk writes have a thread pool of their own. More workers do not split the router, but they
let connection and JetStream work run beside it. During the 1.0 performance work, on the same 8-core machine:

| Test | 1 worker | 4 workers |
|---|---|---|
| R3 JetStream publishes | 45k/s | 63k/s |
| One server, file stream | no change | no change |
| Core, 6 client processes | 1.61M/s | 2.36M/s |

Those runs were taken before the last round of core optimisations, so the absolute numbers are lower than the
release tables; the direction is what they show. The release notes do not say how many workers the release figures
used. Try 2 to 4 workers under your own load and keep the setting that helps.

## Still to be measured

[RELEASE.md](https://github.com/CeeSafe/nats-ceesafe/blob/main/RELEASE.md)'s 1.0 performance gate asks for load
from **another machine**, so that clients and server do not share cores. That run has not been done yet. Until it
is, treat the tables above as a comparison between the two servers under identical conditions, not as the ceiling
of either.

## Measuring it yourself

The `nats` CLI has a benchmark that works against either server. Run the same command against nats-ceesafe and
nats-server on the same hardware, with the clients on a different machine if you can:

```sh
nats bench --help
```
