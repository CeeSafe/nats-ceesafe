# nats-ceesafe

[![ci](https://github.com/CeeSafe/nats-ceesafe/actions/workflows/ci.yml/badge.svg)](https://github.com/CeeSafe/nats-ceesafe/actions/workflows/ci.yml)

A [NATS](https://nats.io) server written in pure [CeeSafe](https://ceesafe.github.io/CeeSafe/), ported from
[nats-server](https://github.com/nats-io/nats-server). It speaks the same wire protocol, reads the same
configuration files and answers the same monitoring and JetStream API requests, so existing NATS clients (nats.go and
the others) connect to it unchanged, and it can run in one cluster with nats-server.

**Status: 1.0.** [1.0.14](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.14) is the latest release: messages that arrive faster than JetStream stores them are no longer lost without a word. Before it, 1.0.13 had an acknowledged message on an `interest` or `workqueue` stream of several replicas go from every replica, not from one alone, so that a new consumer no longer gets finished messages again. 1.0.12 was a security fix: messages on a subject that a user's `subscribe` deny list names are no longer delivered to that user. 1.0.11 was a security fix for two command-line flags: the user and password in `--cluster` are asked of routes, and `--tlscert`, `--tlskey` and `--tlscacert` turn TLS on. It is on top of 1.0.10, in which JetStream stops when its store cannot be written, as on a full disk, instead of acknowledging messages that are lost, a replicated group's votes, members and snapshots are synced to the disk, and `sync: always`, which was accepted without effect, is refused (`main` carries it out). 1.0.10 is on top of [1.0.9](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.9), a security fix for operator mode, in which a claims update no longer replaces an account's JWT with one issued before it, or with one no trusted operator key signed, of [1.0.8](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.8), in which a consumer whose filters are updated counts its pending messages again, an interest stream then drops the messages no consumer wants any more, and a work queue refuses filters that overlap another consumer's, and of [1.0.7](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.7), in which a push consumer whose deliver subject is updated goes on delivering, to the new one, [1.0.6](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.6), in which a pull request whose client has gone takes no more messages and JetStream works in a cluster whose list of gateways names the cluster itself, [1.0.5](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.5), which creates replicated streams and consumers without a delay of over four seconds, [1.0.4](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.4), whose replicated consumers keep their place when their leader changes, [1.0.3](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.3)'s security fix for leaf nodes that kept their access after their JWT was revoked or expired ([advisory](https://github.com/CeeSafe/nats-ceesafe/security/advisories/GHSA-mv4q-98r2-74ph)), [1.0.1](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.1)'s for hubs of leaf nodes and [1.0.2](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.2)'s fix for connections that the server closed but never forgot. In [1.0.0](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.0), the performance work and the every-release gates run in full on macOS and Linux, since [0.4.0](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v0.4.0). Read its known limits (file streams held in memory, one router task) before sizing a deployment. Every feature listed as done below is checked against nats-server itself:
the same sessions are run against both servers and every reply compared. What is not done yet is refused at startup,
not silently ignored. The release plan is in [RELEASE.md](RELEASE.md); the work, step by step and with what was run
for each step, is in [PLAN.md](PLAN.md).

## What it does

| Area | State |
|---|---|
| **Core NATS:** the client protocol, subjects and wildcards, queue groups, headers, request and reply, PING and PONG, slow consumers, `max_payload`, `max_pending` | done |
| **Security:** users and passwords (bcrypt), tokens, nkeys, permissions, accounts with imports and exports, operator mode with JWTs (memory and directory resolvers, claims updates), TLS and verified client certificates | done |
| **Operations:** the config file format, config reload, the monitoring endpoints (`/varz`, `/connz`, `/subsz`, `/accountz`, `/jsz`, `/raftz`, `/healthz`, `/routez`, `/leafz`, `/gatewayz`), the system account and its requests, logging to a file (SIGUSR1 reopens it), lame duck mode (SIGUSR2) | done |
| **Clustering:** routes, leaf nodes, gateways, mixed with nats-server nodes | done |
| **JetStream on one server:** memory and file stores (compression, encryption at rest), streams, consumers (push and pull, every ack policy), direct get, subject transforms, republish, message TTLs, mirrors and sources, the KV and object stores | done |
| **Clustered JetStream:** the meta group, replicated streams and consumers, leader stepdowns, scaling, peer removal, server removal and evacuation, META.RESCUE, in clusters mixed with nats-server | done, experimental ([what is not done yet](https://ceesafe.github.io/nats-ceesafe/guide/jetstream/clustered#what-is-not-done-yet)) |
| **JetStream, the rest:** stream snapshots and restore (alone and clustered), JetStream limits from config and JWTs (with tiers), domains over leaf nodes | done |
| **WebSocket:** clients over `ws://` and `wss://` (cookies, browser detection, permessage-deflate), leaf nodes over WebSocket both ways | done |
| **MQTT 3.1.1:** QoS 0, 1 and 2, clean and persistent sessions, wills, retained messages, permissions, over TCP, TLS and WebSocket, in clusters mixed with nats-server (sessions taken over across servers) | done |
| **Message tracing:** `Nats-Trace-Dest` and `traceparent`, across servers, into streams and through imports | done |
| **Not yet:** MQTT's `js_domain` | |

RELEASE.md lists every known gap and kept difference.

**File streams live in memory as well.** A file-backed stream is written to disk, but each server also keeps
every message it holds in memory. nats-server keeps only an index and a cache, so a file stream here must fit in the
server's memory, as a memory stream must: about 360 bytes per small message (200,000 messages of 128 bytes: 79 MB
resident, against nats-server's 43 MB). Size `max_bytes` and `max_msgs` on file streams with that in mind. A file
store that keeps messages on disk is planned after 1.0.

## Building

You need [ceesafec](https://ceesafe.github.io/CeeSafe/) 0.95.84 (the version CI and the Docker image pin), a C
compiler, git, and [CeeSafeLibs](https://github.com/CeeSafe/CeeSafeLibs) checked out next to the directory that holds
this repository. TLS comes from [ceetls](https://github.com/CeeSafe/ceetls), written in CeeSafe, which the first build
fetches with git at the commit the manifests name; nothing links OpenSSL.

```sh
mkdir nats && cd nats
git clone https://github.com/CeeSafe/CeeSafeLibs.git
mkdir apps && cd apps
git clone https://github.com/CeeSafe/nats-ceesafe.git
cd nats-ceesafe/server && ceesafec build -o out/nats-ceesafe
```

The packages name CeeSafeLibs by path (`../../../CeeSafeLibs` from each package); CI pins the CeeSafeLibs commit it
builds with in [.github/workflows/ci.yml](.github/workflows/ci.yml).

## Running

```sh
server/out/nats-ceesafe                        # port 4222
server/out/nats-ceesafe -c nats.conf           # a nats-server configuration file
server/out/nats-ceesafe -js -sd /var/lib/nats  # JetStream, file store in the given directory
server/out/nats-ceesafe -m 8222                # monitoring on port 8222
```

The other flags are nats-server's: `-a`, `-p`, `-n`, `--user`, `--pass`, `--auth`, `--tls*`, `--cluster`,
`--routes`, `--cluster_name`. `--workers n` sets the number of worker threads, and `-v` (`--version`) prints the version. The server advertises protocol
version 2.16.0 in its INFO, as the nats-server it follows does, so clients turn on the same features.

### Docker

Released versions are published to Docker Hub for linux/amd64 and linux/arm64:

```sh
docker run -p 4222:4222 -p 8222:8222 -v nats-data:/data vkuttyp/nats-ceesafe
```

The image runs as a non-root user on distroless, with JetStream on (its file store in the `/data` volume) and
monitoring on 8222. Arguments after the image name replace those flags, for example
`-c /etc/nats/nats.conf` with a config file mounted there. To build it yourself, see the top of the
[Dockerfile](Dockerfile). [docs/examples/alerts](docs/examples/alerts) is a worked example: one server with TLS,
per-machine users and permissions, explicit JetStream limits and a hardened Compose file.

## How it is checked

- **Unit tests** in `nats_core/tests`, run also under `ceesafec test --sweep alloc`, which fails every allocation in
  turn.
- **Conformance** (`conformance/`): raw protocol sessions run against nats-server and nats-ceesafe side by side, with
  every reply compared after server ids, nonces and times are normalised. Suites cover core, users, tokens,
  permissions, accounts, imports, nkeys, TLS, limits, operator mode, resolvers and JetStream. CI runs them against
  nats-server built from the commit the port follows.
- **Stores** replay operation scripts recorded from nats-server's own memory and file stores, and read store
  directories nats-server wrote (and the other way round).
- **Clusters** of nats-server and nats-ceesafe nodes, mixed, with traces of what each server sends compared against
  all-nats-server clusters, and nats.go programs run against both servers.

The probe scripts for the last two live outside this repository, since it holds only CeeSafe.

## Layout

```text
nats_core/      the server, a library package (protocol, routing, auth, config, monitoring, clustering, JetStream,
                Raft); tests/ and tests/fixtures/
server/         the nats-ceesafe executable
conformance/    the conformance suites and their configs and certificates
docs/examples/  deployment examples
history/        not part of the server: the 404 pure-logic units the port started from (modules/, app/,
                modules.json) and phase 0's experiments (spikes/); history/README.md
```

## License

Apache License 2.0, as nats-server: see [LICENSE](LICENSE). nats-ceesafe is a modified port of nats-server
(Copyright The NATS Authors); [NOTICE](NOTICE) says what it was ported from. It is not affiliated with or endorsed by
the NATS project.

CeeSafe is developed by Murshisoft LLP, India. NATS is a trademark of its owners and is used here only to say
which protocol this server speaks.
