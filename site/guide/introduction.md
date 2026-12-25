# What nats-ceesafe is

nats-ceesafe is a NATS server. It is a port of [nats-server](https://github.com/nats-io/nats-server), the reference
server written in Go, to [CeeSafe](https://ceesafe.github.io/CeeSafe/). Existing NATS clients connect to it without
change, and it can join a cluster alongside nats-server nodes.

## NATS in brief

NATS is a messaging system. Programs connect to a server over TCP and exchange messages addressed by *subject*, a
dotted name such as `orders.eu.created`. A program that publishes does not need to know who, if anyone, is
listening. A program that subscribes says which subjects it wants, and may use wildcards to match many at once. On
top of this one idea sit request and reply, load sharing through queue groups, and multi-tenant isolation through
accounts.

JetStream is the persistence layer built into the server. It records messages in *streams*, on disk or in memory,
and lets *consumers* read them later, at their own pace, with acknowledgements. Key-value buckets and object stores
are built on streams.

Servers link together in three ways: routes join servers into a cluster, gateways join clusters into a
super-cluster, and leaf nodes extend a cluster to an edge server that keeps its own local security.

## What this server is

nats-ceesafe re-implements nats-server's behaviour in CeeSafe, a memory-safe language that compiles to C. It
follows nats-server at commit
[`4d45963`](https://github.com/nats-io/nats-server/commit/4d459637232a0d157265aaf4d3ccddaa7fb0b98c) and keeps to it
closely:

- the same client, route, gateway and leaf node protocols;
- the same configuration file format and command-line flags;
- the same monitoring endpoints and JSON, and the same system account requests;
- the same JetStream API, and store directories that either server can read;
- MQTT 3.1.1 and WebSocket, as nats-server serves them.

Where a feature is not implemented yet, the server refuses to start with an error naming the option. A few
tuning keys (retry counts, some timeouts) are accepted without effect, and some JetStream
settings are accepted but not applied; [Not supported yet](/reference/not-supported) lists every one.

## Why

A messaging server parses untrusted input from the network all day. In C or C++ that is where buffer overruns and
use-after-free bugs live. CeeSafe rules out that class of memory error, and still compiles to C, which an ordinary C
compiler then builds into a native executable.

Memory safety does not rule out logic errors. So nats-ceesafe is checked, feature by feature, against nats-server
itself: the same protocol sessions, client programs and cluster scenarios are run against both servers and the
results compared. [How it is checked](/reference/how-it-is-checked) describes this in full.

## Status

Version 1.0.0 was released on 2026-12-10, and 1.0.1, a security fix, and 1.0.2, a fix for connections the server closes, on 2026-12-16. 1.0.3, a security fix, followed on 2026-12-17, and 1.0.4, a fix for replicated consumers, 1.0.5, a fix for slow creation of replicated streams and consumers, 1.0.6, a fix for pull requests whose client has gone and for JetStream clusters with gateways, and 1.0.7, a fix for push consumers whose deliver subject is updated, on 2026-12-21. 1.0.8, a fix for consumers whose filters are updated, and 1.0.9, a security fix for account updates in operator mode, followed on 2026-12-22, and 1.0.10, a fix for a JetStream store that cannot be written, 1.0.11, a security fix for the `--cluster` and TLS flags, 1.0.12, a security fix for `subscribe` deny lists, 1.0.13, a fix for acknowledged messages on replicated interest and work-queue streams, and 1.0.14, a fix for messages lost when more arrives than JetStream handles, on 2026-12-23. 1.0.15, a security fix for the logins of leaf nodes, followed on 2026-12-25. It serves core NATS, accounts and JWTs, TLS, clusters, gateways, leaf
nodes, JetStream on one server and in clusters, key-value and object stores, MQTT and WebSocket. Clustered JetStream
is marked experimental. [Releases](/reference/releases) lists every version, and
[Not supported yet](/reference/not-supported) lists what is refused.

## Two limits to know before sizing

- **File streams are held in memory as well as on disk.** Every message in a file-backed stream is also kept in the
  server's memory: about 360 bytes for a 128-byte message. A file stream has to fit in memory just as a memory
  stream does. nats-server keeps only an index and a cache. A file store that leaves messages on disk is planned
  after 1.0.
- **One router task.** All core message routing runs in a single task. Past one busy core, nats-server delivers more
  messages a second. See [Performance](/guide/operations/performance) for the figures.

The [production checklist](/guide/operations/production) explains how to size for both.

## Where to go next

- [Installation](/guide/installation): the Docker image, or building from source.
- [Quick start](/guide/quick-start): run a server and send your first messages.
- [Compatibility with nats-server](/guide/compatibility): what is the same, and what differs.
- [Subjects and messaging](/guide/concepts/messaging): the core model.
- [Moving from nats-server](/guide/operations/migrating): swap servers using the same configuration and data.
