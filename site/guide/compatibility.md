# Compatibility with nats-server

nats-ceesafe aims to behave as nats-server does, byte for byte where a client or another server can see it. This
page says which nats-server it follows, what is the same, and where the two still part.

## Which nats-server

The port follows nats-server at commit
[`4d45963`](https://github.com/nats-io/nats-server/commit/4d459637232a0d157265aaf4d3ccddaa7fb0b98c). The
[NOTICE](https://github.com/CeeSafe/nats-ceesafe/blob/main/NOTICE) file records it, and CI builds nats-server from
that commit to compare against.

Two version numbers are in play:

| Where | Shows | Why |
|---|---|---|
| `nats-ceesafe --version` | `nats-ceesafe: v1.0.3 (NATS server 2.16.0)` | nats-ceesafe's own version, then the protocol version |
| The `INFO` line sent to clients, `/varz` | `"version":"2.16.0"` | clients decide which features to use from the server version they see |

So a client, or `nats server list`, reports version 2.16.0. The startup log shows both:
`Version:  1.0.3 (NATS server 2.16.0)`.

## What is the same

- **Wire protocol.** The client protocol (`INFO`, `CONNECT`, `PUB`, `HPUB`, `SUB`, `MSG`, `PING` and the rest), and
  the route, gateway and leaf node protocols. Error lines use nats-server's text, such as
  `-ERR 'Maximum Payload Violation'`.
- **Configuration.** The same file format (blocks, includes, variables, sizes and durations) and the same keys. The
  command-line flags are nats-server's; [Command line](/reference/command-line) lists those accepted.
- **Monitoring.** The HTTP endpoints that are served return the same JSON fields, and the system account answers the
  same `$SYS.REQ` requests. See [Monitoring endpoints](/reference/monitoring).
- **JetStream API.** The `$JS.API` requests, replies and error codes, including the key-value and object store
  conventions built on them.
- **Store directories.** A JetStream store directory written by either server can be read by the other: plain,
  S2-compressed and encrypted (ChaCha20 or AES). See [Moving from nats-server](/guide/operations/migrating).
- **Mixed clusters.** nats-ceesafe and nats-server nodes can form one cluster, link through gateways and leaf nodes,
  and share clustered JetStream assets and MQTT sessions.

## State by area

| Area | State |
|---|---|
| **Core NATS:** the client protocol, subjects and wildcards, queue groups, headers, request and reply, PING and PONG, slow consumers, `max_payload`, `max_pending`, subject mappings | done |
| **Security:** users and passwords (bcrypt), tokens, nkeys, permissions, accounts with imports and exports, operator mode with JWTs (memory and directory resolvers, claims updates), TLS and verified client certificates | done |
| **Operations:** the config file format, config reload, the monitoring endpoints `/varz`, `/connz`, `/subsz`, `/accountz`, `/jsz`, `/raftz`, `/healthz`, `/routez`, `/leafz`, `/gatewayz`, the system account and its requests, logging to a file (SIGUSR1 reopens it), lame duck mode (SIGUSR2) | done |
| **Clustering:** routes, leaf nodes, gateways, mixed with nats-server nodes | done |
| **JetStream on one server:** memory and file stores (compression, encryption at rest), streams, consumers (push and pull, every ack policy), direct get, subject transforms, republish, message TTLs, mirrors and sources, the KV and object stores | done |
| **Clustered JetStream:** the meta group, replicated streams and consumers, leader stepdowns, scaling, peer removal, server removal and evacuation, META.RESCUE, in clusters mixed with nats-server | done, experimental |
| **JetStream, the rest:** stream snapshots and restore (alone and clustered), JetStream limits from config and JWTs (with tiers), domains over leaf nodes | done |
| **WebSocket:** clients over `ws://` and `wss://` (cookies, browser detection, permessage-deflate), leaf nodes over WebSocket both ways | done |
| **MQTT 3.1.1:** QoS 0, 1 and 2, clean and persistent sessions, wills, retained messages, permissions, over TCP, TLS and WebSocket, in clusters mixed with nats-server | done |
| **Message tracing:** `Nats-Trace-Dest` and `traceparent` (with the accounts' `msg_trace` and sampling), across routes, gateways and leaf nodes, into streams, through imports with `allow_trace` | done |
| **Not yet:** MQTT's `js_domain`, consumer pause and priority groups | |

## What is refused

An option nats-ceesafe does not implement stops the server at startup, with an error that names it. For example:

```text
nats-ceesafe: nats.conf: tls 'cipher_suites' is not supported yet
```

A key that nats-server does not know either is refused as nats-server refuses it:

```text
nats-ceesafe: nats.conf: unknown field "foo_bar"
```

The full list is in [Not supported yet](/reference/not-supported). `nats-ceesafe -t -c nats.conf` checks a file without
starting the server.

## Kept differences

A few differences are known and kept, because removing them would cost more than they matter. In short: some JSON
and JWT error messages follow the wording of a particular Go release, and the memory and CPU figures in server
statistics (`statsz`) are measured differently. [Differences from nats-server](/reference/differences) lists them
all.

## Clients known to work

These clients were run against both servers and gave the same results:

| Client | Used for |
|---|---|
| [nats.go](https://github.com/nats-io/nats.go) v1.55.0 | core messaging, the security scenarios, cluster topologies, JetStream, the KV and object stores |
| [nats CLI](https://github.com/nats-io/natscli) v0.5.2 | pub/sub, request/reply, streams, consumers, KV, object store, bench, server ping and list |
| [nsc](https://github.com/nats-io/nsc) | an operator with the full resolver: push, pull, delete, credentials, JetStream limits from JWTs |
| [paho.mqtt.golang](https://github.com/eclipse/paho.mqtt.golang) v1.5.2 | MQTT over TCP and WebSocket, QoS 0, 1 and 2, retained messages |

Other NATS clients speak the same protocol and are expected to work, but have not been checked one by one.
