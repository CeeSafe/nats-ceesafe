# Releases

nats-ceesafe's version numbers are its own. Whatever the release, the server advertises protocol version `2.16.0`
to clients, the version of the nats-server it follows. Each release is a boundary between phases of the port
described in [PLAN.md](https://github.com/CeeSafe/nats-ceesafe/blob/main/PLAN.md), so what it holds was checked by
that phase's completion criteria.

## All releases

| Release | Date | What it held | Docker image |
|---|---|---|---|
| [1.1.4](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.1.4) | 2026-12-28 | Fix: `Nats-Rollup` is read in any case (`SUB`, `All`), and a roll-up that comes from a source purges only where the stream allows roll-ups; on a replicated stream it no longer stops the source. Nothing else changes from 1.1.3. | `vkuttyp/nats-ceesafe:1.1.4` |
| [1.1.3](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.1.3) | 2026-12-28 | Fix: a replicated stream with a `subject_transform` that this server leads no longer refuses `Nats-Expected-Last-Subject-Sequence` after the first message, nor reaches `discard: new` limits early. Nothing else changes from 1.1.2. | `vkuttyp/nats-ceesafe:1.1.3` |
| [1.1.2](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.1.2) | 2026-12-27 | Fix: in a cluster with nats-server, a replicated stream's copy on this server no longer keeps the client information a service import with `share` adds (`Nats-Request-Info`). Nothing else changes from 1.1.1. | `vkuttyp/nats-ceesafe:1.1.2` |
| [1.1.1](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.1.1) | 2026-12-27 | Fix: in a cluster with nats-server, a stream of several replicas with `allow_atomic` keeps the same messages on every server; such streams can now be made here too. Nothing else changes from 1.1.0. | `vkuttyp/nats-ceesafe:1.1.1` |
| [1.1.0](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.1.0) | 2026-12-27 | New features: message tracing, auth callout, subject mappings, reload of accounts, consumer pause and priority groups, atomic batch publish, `sync`, the server's JetStream limits, more monitoring, and TLS without OpenSSL. Every fix of 1.0.1 to 1.0.15. | `vkuttyp/nats-ceesafe:1.1.0` |
| [1.0.15](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.15) | 2026-12-25 | Security fix: the login of a leaf node can no longer stop the server or send messages into other accounts. Fix: a stream that was deleted and made again is no longer lost when a cluster is stopped hard. Nothing else changes from 1.0.14. | `vkuttyp/nats-ceesafe:1.0.15` |
| [1.0.14](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.14) | 2026-12-23 | Fix: messages, acknowledgements and API requests that arrive faster than JetStream handles them wait, up to nats-server's limits, instead of being dropped without a word. Nothing else changes from 1.0.13. | `vkuttyp/nats-ceesafe:1.0.14` |
| [1.0.13](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.13) | 2026-12-23 | Fix: an acknowledged message on an `interest` or `workqueue` stream of several replicas goes from every replica, and a new Raft leader leads only once its log is applied. Nothing else changes from 1.0.12. | `vkuttyp/nats-ceesafe:1.0.13` |
| [1.0.12](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.12) | 2026-12-23 | Security fix: messages on a subject that a user's `subscribe` deny list names are no longer delivered to that user. Nothing else changes from 1.0.11. | `vkuttyp/nats-ceesafe:1.0.12` |
| [1.0.11](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.11) | 2026-12-23 | Security fix: the user and password in `--cluster` are asked of routes, and `--tlscert`, `--tlskey` and `--tlscacert` turn TLS on. Nothing else changes from 1.0.10. | `vkuttyp/nats-ceesafe:1.0.11` |
| [1.0.10](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.10) | 2026-12-23 | Fix: JetStream stops when its store cannot be written, instead of acknowledging messages that are lost; votes, members and snapshots of replicated groups are synced to the disk; `sync: always` is refused. Nothing else changes from 1.0.9. | `vkuttyp/nats-ceesafe:1.0.10` |
| [1.0.9](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.9) | 2026-12-22 | Security fix: a claims update no longer replaces an account's JWT with one issued before it, or with one no trusted operator key signed. Nothing else changes from 1.0.8. | `vkuttyp/nats-ceesafe:1.0.9` |
| [1.0.8](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.8) | 2026-12-22 | Fix: after an update of a consumer's filters, its pending messages are counted again, an interest stream drops the messages no consumer wants, and a work queue refuses overlapping filters. Nothing else changes from 1.0.7. | `vkuttyp/nats-ceesafe:1.0.8` |
| [1.0.7](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.7) | 2026-12-21 | Fix: a push consumer whose deliver subject is updated goes on delivering, to the new one. Nothing else changes from 1.0.6. | `vkuttyp/nats-ceesafe:1.0.7` |
| [1.0.6](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.6) | 2026-12-21 | Fix: a pull request whose client has gone takes no more messages, and JetStream works in a cluster whose list of gateways names the cluster itself. Nothing else changes from 1.0.5. | `vkuttyp/nats-ceesafe:1.0.6` |
| [1.0.5](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.5) | 2026-12-21 | Fix: creating a replicated stream or consumer no longer sometimes takes over four seconds. Nothing else changes from 1.0.4. | `vkuttyp/nats-ceesafe:1.0.5` |
| [1.0.4](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.4) | 2026-12-21 | Fix: a replicated consumer keeps its place when its leader changes. Nothing else changes from 1.0.3. | `vkuttyp/nats-ceesafe:1.0.4` |
| [1.0.3](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.3) | 2026-12-17 | Security fix: a leaf node is closed when its JWT is revoked or expires. Nothing else changes from 1.0.2. | `vkuttyp/nats-ceesafe:1.0.3` |
| [1.0.2](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.2) | 2026-12-16 | Fix: a route, gateway or leaf node connection that the server closed is forgotten. Nothing else changes from 1.0.1. | `vkuttyp/nats-ceesafe:1.0.2` |
| [1.0.1](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.1) | 2026-12-16 | Security fix: the permissions of the user a leaf node logs in as are enforced. Nothing else changes from 1.0.0. | `vkuttyp/nats-ceesafe:1.0.1` |
| [1.0.0](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.0) | 2026-12-10 | No new protocol features. Performance work, and the every-release gates run in full on macOS and Linux, with the faults they found fixed. | `vkuttyp/nats-ceesafe:1.0.0` |
| [0.4.0](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v0.4.0) | 2026-12-09 | Operations: logging options, signals and lame duck mode, the real JetStream memory limit on Linux; and the fixes from fuzzing, crash recovery and the 24-hour soak. | `vkuttyp/nats-ceesafe:0.4.0` |
| [0.3.0](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v0.3.0) | 2026-12-07 | Clustered JetStream completed (the remaining meta group work, META.RESCUE, snapshots and restore, JetStream in operator mode, domains over leaf nodes), MQTT 3.1.1 and WebSocket. | `vkuttyp/nats-ceesafe:0.3.0` |
| [0.1.0](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v0.1.0) | 2026-12-05 | Preview. Core NATS, security, operations, routes, leaf nodes, gateways, and JetStream on one server (memory and file stores, compression, encryption, streams, consumers, direct get, transforms, TTLs, mirrors and sources, KV and object store). Clustered JetStream shipped as experimental. | `vkuttyp/nats-ceesafe:0.1.0` |

There is no 0.2.0. Its planned contents, the rest of clustered JetStream, were finished in the same days as MQTT and
WebSocket, and were checked and released together in 0.3.0.

Each release's notes on GitHub list what it does not do yet, the known differences from nats-server, the toolchain
it was built with, and how it was checked.

## 1.1.4: roll-ups

nats-server reads `Nats-Rollup` in any case; nats-ceesafe refused `SUB` and `All` (`rollup value invalid`, 10111).
A message with `Nats-Rollup` that a stream sources from another purged the stream's subject (or the stream) even where
the stream does not allow roll-ups, and on a stream of several replicas it was refused (`rollup not permitted`), which
stopped the source. nats-server stores it, and purges only where the stream has `allow_rollup_hdrs`. This was so in
every release before this one.

**Upgrade if clients publish with `Nats-Rollup`, or a stream sources from a stream that takes roll-ups.**

## 1.1.3: replicated streams with a subject transform

A replicated stream's leader keeps track of the messages it has sent to the other servers and they have not yet
stored. With a stream `subject_transform`, nats-ceesafe never cleared them, in every release before this one. While it
led such a stream, a publish with `Nats-Expected-Last-Subject-Sequence` after the first on a subject was refused
(`wrong last sequence`, 10164), and `discard: new` limits were reached early. No message was lost or changed.

**Upgrade if a replicated stream has a `subject_transform`.**

## 1.1.2: an import's client information on replicated streams

A service import with `share: true` adds the requester's client information to a request, in a `Nats-Request-Info`
header, which a stream removes before it stores the message. In a cluster with nats-server, a nats-ceesafe server kept
the header on its copy of the messages a nats-server leader had sent it: that copy was larger than the others (and
`max_bytes` removed different messages there), and messages read from it carried the header.

**Upgrade if nats-ceesafe shares a cluster with nats-server and a replicated stream captures a service import with
`share: true`.** Messages stored earlier keep the header; the [release notes](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.1.2)
say how to replace such a copy.

## 1.1.1: atomic batches on replicated streams

In 1.1.0, in a cluster with nats-server, a stream of several replicas with `allow_atomic` that nats-server made lost every atomic
batch on the nats-ceesafe server's copy, without a word, and that copy then took no more messages. As the stream's leader, 1.1.0
served the short copy and gave new messages sequences the other servers had already used. 1.0.x does not load such a stream.

**Upgrade if a nats-ceesafe 1.1.0 server shares a cluster with nats-server and you use atomic batch publish.** A copy that 1.1.0
left behind is not repaired by the upgrade: the [release notes](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.1.1)
say how to find and replace it.

## 1.1.0: new features {#_1-1-0-new-features}

1.1.0 opens the store of a 1.0.14 or 1.0.15 server as it is, and runs in one cluster with them. From an older 1.0.x, upgrade to 1.0.15 first. Upgrade a cluster one server at a time, and wait until its streams are current before the next. Both were tested, and so was going back. Before you go back, remove settings and stream or consumer features that are new in 1.1.0; that was not tested.

Check your file first with `nats-ceesafe -t -c <file>`, using the 1.1.0 binary. These changes can affect a server that ran well with 1.0.x:

- **Settings that were accepted and ignored now work.** Look for them in your file:
  - `cluster` and `leafnodes`: `ping_interval`, `ping_max`
  - `cluster` and `gateway`: `connect_retries`, `connect_backoff`
  - `gateway` and `leafnodes`: `write_deadline`, `write_timeout`
  - `cluster`: `authorization { timeout }`
  - `leafnodes` and its remotes: `dial_timeout`; remotes: `first_info_timeout`
  - `jetstream`: `sync_interval`
- **A value of the wrong type now stops the start in 26 more settings**, all values that nats-server refuses too. An example is `ping_interval: 30` in `cluster` (write `"30s"`).
- **A client that stops reading is closed** when a write to it makes no headway for `write_deadline`, 10 seconds by default. 1.0.x set no time limit.
- **Routes ping every 30 seconds and gateways every 15**, instead of every two minutes, so a dead link is found sooner.
- **A listener on `0.0.0.0` accepts IPv6 connections too.** Check firewalls that cover IPv4 only.
- **`--routes` and `--cluster` replace the file's settings.** 1.0.x added `--routes` to the file's routes. With `--cluster`, the user and password in its URL replace the cluster's `authorization`: **if the URL has none, other servers can connect as routes without a password**, as with nats-server. 1.0.14 kept the file's. Put the user and password in the URL, or leave `--cluster` out.
- **In operator mode**, there is no system account unless the configuration or the operator's JWT names one, and a user signed by the account's own key is refused when the operator requires signing keys.
- **In a cluster, `/healthz` answers 503 while JetStream has no meta leader.** 1.0.x answered 200. A load balancer or Kubernetes probe that uses `/healthz` takes such a server out, or restarts it: for a liveness probe, use `/healthz?js-server-only=true`.
- **Permissions are stricter.** A subscription wider than the user's `allow` list, such as `foo.>` with `allow: "foo.*"`, is refused. 1.0.x and nats-server up to 2.15 accept it. One wider than a `deny` entry is now let in, without the denied subjects.
- **Leaf nodes whose cluster name has white space are refused**, as nats-server refuses them.
- **Streams store what their account imports.** If an account imports a stream whose subjects one of its own JetStream streams has, those messages are now stored there, as with nats-server. 1.0.x left them out.
- **A second `CONNECT` on a connection logs in again** and drops the subscriptions made before it. Client libraries send one.
- **TLS error reasons** in the log are ceetls's words, not OpenSSL's.

The [release notes](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.1.0) list what is new.

## 1.0.15: logins of leaf nodes, and a lost stream

In every earlier 1.0.x release:

- **A leaf node could stop the server** by logging in with a subject that is not valid, such as `a..b`, in its permissions.
- **A leaf node could send messages into other accounts** on the other servers of a cluster, with line ends in its cluster name.
- **A stream with one replica that was deleted and made again could come back empty** after all servers of a cluster were stopped
  hard, as by a power cut.

**Upgrade if you accept leaf nodes, or run JetStream in a cluster.** Without authentication on the leaf node port, anyone who can
reach it can use the first two. If you cannot upgrade, let only leaf nodes you trust reach that port.

A leaf node whose cluster name has a space no longer connects: give it a name without one. See the
[release notes](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.15).

## 1.0.14: messages lost in a burst

In every earlier release, work for JetStream was dropped when more than 4,096 pieces waited, without a line in the log and
without an answer. Publishers that send many messages without waiting for JetStream's acknowledgement could lose most
of a burst: 1.0.13 stored about 6,700 of 80,000 messages sent at once.

**Upgrade if you use JetStream.** What arrives now waits, up to nats-server's limits, and past them the server logs a warning
and answers with an error: see [When more arrives than JetStream handles](/guide/jetstream/limits#when-more-arrives-than-jetstream-handles). Messages
that earlier releases dropped cannot be recovered. See the
[release notes](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.14).

## 1.0.13: acknowledged messages on replicated streams

In every earlier release, an acknowledged message on an `interest` or `workqueue` stream of several replicas left only
one replica. The stream's message count changed with its leader, and a consumer deleted and created again could get
finished messages a second time. Single servers and streams with one replica are not affected.

**Upgrade every server of the cluster.** Shortly after the servers start, they remove the acknowledged messages that earlier
releases left behind, so message counts may drop. See the
[release notes](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.13).

## 1.0.12: `subscribe` deny lists

In every earlier release, a user could receive messages on subjects that their `subscribe` deny list names: when the entry
and the subscription only partly overlap (`foo.*.bar` and `foo.a.>`), when a reload or an account update brought the entry,
when the entry names a queue group, and over MQTT at QoS 1 and 2 and for retained messages. Servers without such lists are
not affected.

**Upgrade every server of a cluster, and the hub of leaf nodes:** each server filters what it sends to its own clients. See
the [release notes](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.12) and the
[advisory](https://github.com/CeeSafe/nats-ceesafe/security/advisories/GHSA-fm3j-49m4-2chp).

## 1.0.11: the `--cluster` and TLS flags

Every earlier release ignores the user and password in `--cluster nats://user:pass@host:port`: any host that can reach
the cluster port can join as a route, read clients' messages and publish to them. They also leave the client port in
plaintext when `--tlscert` and `--tlskey` are given without `--tls`. Settings in a configuration file are not affected.

**Before you upgrade a cluster started with a password in `--cluster`,** give the same user and password in every server's
`--routes` addresses: 1.0.11 refuses a server without them. See the
[release notes](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.11).

## 1.0.10: a store that cannot be written

1.0.9 and earlier pass over a write to the store that fails. On a full disk, publishers still get their
acknowledgements, but the messages are only in memory and are lost at the next restart, and neither the log nor
`/healthz` shows it. Now JetStream stops at the first write that fails: nothing is acknowledged after it, the log has an
`[ERR]` line, and `/healthz` answers 503. Core messaging goes on. Make room, then restart the server.

A replicated group's votes, members and snapshots are now synced to the disk and replaced whole.

**A server with `sync: always` does not start with 1.0.10** (`jetstream 'sync: always' is not supported yet`): 1.0.x
accepted the setting without effect. Remove it before you upgrade. See the
[release notes](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.10).

## 1.0.9: older account JWTs in claims updates

In operator mode with a directory resolver (`resolver { type: full }`), 1.0.8 and earlier take a claims update without
looking at when its JWT was issued. A client of the system account that has an old JWT of an account can put it back:
users revoked since then can log in again, and signing keys removed since then are valid again. An account JWT that no
trusted operator key signed is stored too, which makes the account unusable until a good one is sent. Now both are
refused, as in nats-server 2.15.4. To go back to an older state of an account, sign it again. Servers without an
operator, or with the MEMORY resolver, are not affected. See the
[release notes](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.9) and
[GHSA-3xxh-jvj7-q2jh](https://github.com/CeeSafe/nats-ceesafe/security/advisories/GHSA-3xxh-jvj7-q2jh).

## 1.0.8: consumers whose filters are updated

In 1.0.7 and earlier, an update that changed a consumer's `filter_subject` or `filter_subjects` was accepted and the
consumer delivered the messages of its new filters, but its `num_pending` stayed the old filters' count until it had read
to the stream's end, an interest stream kept the messages no consumer wanted any more, and on a single server a work
queue took filters that overlap another consumer's. Now the count is taken again, those messages go, and the overlap is
refused, as in nats-server. See the [release notes](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.8).

## 1.0.7: push consumers whose deliver subject is updated

In 1.0.6 and earlier, updating a push consumer's `deliver_subject` was accepted, but when no client was listening on the
old subject at that moment, a consumer in a cluster delivered nothing to the new one. On a single server, the messages
that waited were delivered only once another message arrived. Messages delivered to the old subject and not acknowledged
were not sent to the new one at once; now they are, as in nats-server, unless they have reached `max_deliver`. Pull
consumers are not affected. See the [release notes](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.7).

## 1.0.6: pull requests whose client has gone, and JetStream clusters with gateways

In 1.0.5 and earlier, a pull request that waits for messages stays when its client disconnects or stops listening for
the answer. It takes messages until its batch is full or it expires, though nobody receives them. With an ack policy they
are delivered again after `ack_wait`; with `ack_policy: none` they are lost to that consumer. Servers can be upgraded one
at a time; a consumer led by a server not yet upgraded still has the problem.

Also in 1.0.5 and earlier, a server whose `gateway` block lists its own cluster among the `gateways` connects to itself,
and in a JetStream cluster set up like this, creating a stream gets no answer. Clusters that list only the others are not
affected. See the [release notes](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.6).

## 1.0.5: slow creation of replicated streams and consumers

In a JetStream cluster, 1.0.4 and earlier sometimes take a little over four seconds to create a replicated stream or
consumer. A client that waits less than that reports a timeout, although the stream or consumer is then created. Servers
can be upgraded one at a time; the delay can still happen until the last one is upgraded. It was seen on macOS only, but
the code is the same on Linux. Single servers, and streams and
consumers with one replica, are not affected. See the [release notes](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.5).

## 1.0.4: replicated consumers whose leader changes

In a JetStream cluster, 1.0.3 and earlier can lose a replicated consumer's place when another server becomes its leader,
or when the whole cluster restarts. A consumer created on an empty stream that has delivered nothing yet skips messages:
with deliver policy `new` all that were published before the change, with `last` and `last_per_subject` all but the last
ones. A `last_per_subject` consumer also delivers acknowledged messages again. Upgrade a cluster with replicated
consumers. Single servers and consumers with one replica are not affected. See the [release notes](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.4).

## 1.0.3: revoked and expired leaf nodes

In operator mode, 1.0.2 and earlier check a leaf node's user JWT only when it connects. A connected leaf node keeps its
access after its user is revoked, its signing key is removed, its account is deleted or its JWT expires. Upgrade if your
server runs in operator mode and accepts leaf nodes. Until then, restart the server after such a change. See the
[advisory](https://github.com/CeeSafe/nats-ceesafe/security/advisories/GHSA-mv4q-98r2-74ph) and the [release notes](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.3).

## 1.0.2: links the server closes

When the server itself closed a leaf node's connection, for example because it broke its user's permissions, 1.0.1 kept
the connection's record and its subscriptions until a restart. A leaf node that came back and was closed again left
another each time, and the server's memory grew. Upgrade a server that accepts leaf nodes, above all from 1.0.1. 1.0.0 has
the same code, and so do routes and gateways. See the [release notes](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.2).

## 1.0.1: security fix

Before 1.0.1, a hub ignored the permissions of the user a leaf node logged in as: the leaf node could publish and
subscribe to everything in that user's account. Upgrade a server that accepts leaf nodes logging in as its own users
(configured or JWT), and its nats-ceesafe leaf nodes. Servers without leaf nodes, and the users of
`leafnodes { authorization }`, are not affected.

Check those users' permissions before you upgrade, since limits that had no effect now apply. See
[Authorization on the hub](/guide/clustering/leaf-nodes#authorization-on-the-hub) and the
[release notes](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.1).

## 1.0.0 highlights

### Faster

- **JetStream publishes.** On Linux (8 cores, 128-byte messages, 256 in flight), a single server with a file stream
  went from 21.8k to 149k messages a second (nats-server: 159k). An R3 cluster went from 4.2k to 49–66k (nats-server:
  95–104k). The JetStream task now handles all waiting messages in one turn, consecutive appends to a block are one
  write, and a stream leader sends a turn's messages to its followers together.
- **Core messaging.** Less work per message in hashing, file paths, connection lookups and internal maps. Server
  CPU time for the core benchmark fell from 9 s to 6 s (nats-server: 14 s).

[Performance](/guide/operations/performance) has the full tables.

### Fixed

- The `nats` CLI's consumers and object stores were refused, because of how it encodes an unset pause time and an
  empty placement. Both are now read as nats-server reads them.
- After a claims update (`nsc push`), every account lost its system imports and JWT imports until a restart.
- An account JWT with a connection limit of zero let clients in.
- `nsc pull` timed out; `$SYS.REQ.CLAIMS.PACK` is now answered.
- A `max_payload` above `max_pending` was accepted; it is now refused, and a `max_payload` above 64 MiB is refused
  as not supported.
- `-t` printed the usage; it is now refused with a clear error.
- On Linux, a client refused at `max_connections` could miss the error. The server now drains for up to 250 ms
  before closing, so the client reads `maximum connections exceeded`.
- `$SYS.REQ.USER.INFO` now gives a JWT user's `user_name`.

### Known limits

- File streams are held in memory as well as on disk: about 360 bytes per 128-byte message.
- All core routing runs in one task, which tops out at about 2.5 to 3 million deliveries a second.

Both are explained in [Production checklist](/guide/operations/production). A disk-backed file store and a sharded
router are planned after 1.0.

### Built with

ceesafec v0.95.66, CeeSafeLibs at commit `02964bcd891cc9314694df24bcb07eb40f5fb599`, and OpenSSL 3. It follows
nats-server at commit `4d45963`.
