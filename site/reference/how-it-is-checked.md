# How it is checked

CeeSafe rules out memory errors. It does not rule out a server that answers wrongly. nats-ceesafe's main check is
therefore a comparison: nats-server is the specification, and every feature is run against both servers with the
results compared. This page describes each kind of check, where it lives, and what the release gates require.

Some checks live in the repository and run in CI on every commit. Others, such as the cluster traces and the soak,
run from probe scripts kept outside the repository, because the repository holds only CeeSafe code. The record of
every run, step by step, is in [PLAN.md](https://github.com/CeeSafe/nats-ceesafe/blob/main/PLAN.md).

## Unit tests and the allocation sweep

The server package `nats_core` has its unit tests in `nats_core/tests`, with fixtures in `nats_core/tests/fixtures`.
At 1.0.0 there are 223.

```sh
cd nats_core
ceesafec test                  # the tests
ceesafec test --sweep alloc    # the same tests, failing each allocation in turn
```

The allocation sweep runs each test again and again, making a different memory allocation fail each time. A server
that runs out of memory must fail cleanly: return an error, close a connection, refuse a request. It must not leak
or crash. At 1.0.0 the sweep makes about 17,000 runs, clean on macOS and Linux.

CI also runs `ceesafec check` and `ceesafec fmt --check` on each package, and the tests of the 404 ported units in
`history/modules/` and `history/app/` that the port started from.

## Conformance suites

The suites in `conformance/` open raw protocol sessions, the bytes a client would send, against nats-server and
nats-ceesafe started with the same flags on two ports. Every reply is compared after the parts that must differ
(server ids, nonces, times) are normalised. A suite prints `cases N, differing M`; any difference fails.

The suites cover core messaging, users, tokens, permissions, accounts, imports, nkeys, TLS, verified client
certificates, limits, responses, operator mode, resolvers, routes, leaf nodes, gateways and JetStream. CI runs the
ones that need one server on macOS and Linux, against nats-server built from the followed commit
([`4d45963`](https://github.com/nats-io/nats-server/commit/4d459637232a0d157265aaf4d3ccddaa7fb0b98c)) with the Go
version pinned in [ci.yml](https://github.com/CeeSafe/nats-ceesafe/blob/main/.github/workflows/ci.yml), since some
JSON error wording comes from Go's standard library.

## Client programs

Programs written against [nats.go](https://github.com/nats-io/nats.go) v1.55.0 are run against both servers and
must print the same lines:

- core messaging;
- ten security scenarios;
- fifteen cluster topologies (routes, gateways, leaf nodes, mixed);
- JetStream, and the key-value and object stores, on one server and in three-server clusters.

The `nats` CLI and `nsc` have smoke runs of their own: pub/sub, request/reply, streams, consumers, KV, object store,
bench and server ping for the CLI; an operator with the full resolver (push, pull, delete, credentials, JetStream
limits from JWTs, a limit changed while running) for `nsc`. MQTT is checked with paho.mqtt.golang and raw packet
transcripts.

## Mixed clusters

The route, gateway and leaf protocols are shared, so a cluster that mixes nats-ceesafe and nats-server nodes checks
each side of every link. Each clustering step was checked by tracing what every server sends in a mixed cluster
and comparing it with an all-nats-server cluster. For clustered JetStream, a key-value and object store program
runs on three servers, R3 and R1, with nats-ceesafe as each one of the three and as all three. Raft scenarios
(leader follow, leader moves, rolling restarts, snapshots both ways) run in mixed clusters too.

## Store directories

The file store must read what nats-server writes, and the other way round. Store directories (plain, S2-compressed,
encrypted with ChaCha20 or AES) written by each server are read by the other after a restart. The stores' unit tests
also replay operation scripts recorded from nats-server's own memory and file stores.

## Fuzzing

`nats_core/tests/fuzz_tests.cee` feeds the decoders their seed inputs and mutations of them: bit flips, inserted,
cut and repeated bytes, splices, and awkward words such as `\r\n`, `-1` and very large numbers. A decoder may refuse
an input. It may not panic, crash, leak, or take more than two seconds. The decoders covered:

- the client parser, fed in random chunks; the route parser, as a route, a leaf and in its handshake;
- the configuration parser; `CONNECT`'s JSON; the JetStream API requests;
- Raft's decoders; MQTT packets; WebSocket upgrades and frames;
- S2, DEFLATE and file store blocks; JWTs; stored message and consumer state records.

```sh
cd nats_core
NATS_FUZZ_ROUNDS=5000 NATS_FUZZ_SEED=1 ceesafec test --filter fuzz --timeout 1200
```

CI runs 5,000 rounds on every commit with a new seed each time. Fuzzing found two places where Go's arithmetic wraps
on overflow and CeeSafe's stops; both now wrap as Go does.

## Crash recovery

A kill loop runs one server on a file store over and over. Each round starts the server, checks what came back,
works for up to 1.5 seconds (pipelined publishes up to 200 KB, deletes, pulls with acknowledgement), then kills it
with SIGKILL. After every restart:

- every acknowledged message that was not deleted is present with its payload (each carries a CRC32);
- deleted messages stay deleted;
- a durable consumer's acknowledgement floor is not behind what it acknowledged.

The streams are plain, S2-compressed and size-limited, and a second set of runs encrypts the store. For 1.0.0 the
loop ran 150 rounds plain and 150 encrypted on Linux, with no failures.

## The 24-hour soak

For 0.4.0, a three-server cluster ran under steady JetStream load for 24 hours on Linux (Debian 13, 8 cores): R3
streams on file, compressed, in memory and size-limited, and a KV bucket, at about 100 publishes a second with
deletes and KV updates mixed in. Every 6 to 14 minutes one server was killed (SIGKILL or SIGTERM) and restarted.
Every hour, under each leader in turn, samples of acknowledged messages were read back; at the end every
acknowledged message was.

| Cluster | Kills | Publishes | Failures |
|---|---|---|---|
| three nats-ceesafe | 143 | 8,318,608 | 0 |
| nats-ceesafe, nats-server, nats-ceesafe | 144 | 8,292,531 | 9 reported, all deletes the probe had not counted; every replica, nats-server's included, agreed |

The soak was not repeated for 1.0.0.

## Release gates

[RELEASE.md](https://github.com/CeeSafe/nats-ceesafe/blob/main/RELEASE.md) sets what must pass before a release.

### Every release

Run on every platform shipped, with the binary built from the tagged commit:

1. **Unit tests** clean under the allocation sweep; the ported units' tests pass; `ceesafec fmt --check` lists no
   file.
2. **Conformance:** every suite (core, auth, accounts, operator mode, TLS, limits, routes, leaf nodes, gateways,
   JetStream), every case the same as nats-server's, **looped 10 times in a row**. Single passes have hidden timing
   faults before.
3. **Clients:** the nats.go programs, and the `nats` CLI and `nsc` smoke runs, give the same lines against both
   servers.
4. **Clustered JetStream:** the regression of Raft scenarios in mixed clusters, the KV check at R3 and R1 on every
   mix, and the WebSocket and MQTT probes, with no difference beyond those recorded.
5. **Data across servers:** a store directory (plain, compressed, encrypted) written by each server is read by the
   other.
6. **Refused, not ignored:** each unsupported option is refused at startup with a clear error. For 1.0.0, 20 options
   and flags were checked.

### Added for 1.0

- **Performance:** throughput against nats-server on the same hardware, one core and several. Run with load on the
  same machine; the run with load from another machine is still to be done. See
  [Performance](/guide/operations/performance).
- **Soak:** the 24-hour mixed-cluster run above (done for 0.4.0).
- **Crash recovery:** the kill loop above.
- **Fuzzing:** the decoders above, with no crash and no hang.
- **Open items a production user needs:** lame duck mode and signals, logging options, the real memory limit.

### The 10-pass loops for 1.0.0

On macOS (arm64) and Linux (Debian 13, x86-64, 8 cores), every conformance suite ran 10 times in a row: no case
differed in any pass. The loops ran before the last three fixes of 1.0.0 (`max_payload` against `max_pending`,
`-t`, and the close of a refused client), and the suites were run once more after them, with the same result.
