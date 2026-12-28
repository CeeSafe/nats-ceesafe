# Plan: a native NATS server in CeeSafe

Written 2026-11-30. nats-ceesafe is a NATS server in pure CeeSafe. Go programs keep using nats-server and CeeSafe
programs use nats-ceesafe. Both speak the same NATS wire protocol, so any NATS client can talk to either. Like
nats-server, it is a **library** a CeeSafe program can embed (`Server.create(options)`, `run`, `shutdown`) plus a
thin `nats-ceesafe` executable.

## What the 404 units give us, and what they don't

The units are faithful ports of nats-server logic, checked against Go, but their interfaces were shaped for the C
bridge they were called through:
- **Results packed into numbers.** Results are integers, offsets written into `SliceMut<i64>`, or checksums
  (`*_hash`, `*_summary`, `eval_script`). For example, `GenericSublist` stores `i64` values and `matchSum` returns
  their sum.
- **The parser runs once over a whole buffer.** `proto_parser.runParser(wire)` returns a summary. nats-server's
  parser is incremental: its state carries over from one socket read to the next.
- **Each unit is a separate struct of static functions,** named after the unit.

So the plan **reuses the algorithms, not the interfaces.** Each unit a phase needs is reshaped into a real API in a
new `nats_core` package, with ordinary types and results. Its existing `@test` stays as a regression check. The
units in `modules/` stay as they are, as the record of the Go behaviour.

## Phase 0: proving the design (spikes)

These are small programs under `spikes/`, each answering one question before the design depends on it:
1. **Fan-out.** Many connections run as tasks in a `TaskSet`. A publisher's reader task delivers a message to many
   subscribers' writer tasks through each one's bounded `Channel`, with the payload shared through `Arc`, not
   copied. Does it borrow-check, and what does it cost per message?
2. **Slow consumers.** When a subscriber's channel or pending bytes are full, the publisher must not block. nats
   drops the slow consumer with `-ERR 'Slow Consumer'` (`trySend` plus a byte budget).
3. **Shared state.** The sublist and the client registry live in `Arc<Mutex<…>>` on one thread (`Async.run`).
   Later, with `Async.runWorkers`, they need `spawnSend`. This spike measures lock cost against nats-server's
   sublist cache.
4. **Throughput baseline.** A CeeSafe client and server pass 1M small PUBs to one SUB over loopback, compared with
   nats-server on the same machine.
5. **Library gaps.** Check whether timers can drive PING/PONG and auth timeouts with many connections, and whether
   `pkey` (ed25519, for nkeys) and `tls` (CeeSafeLibs) work from async code.

### Results

**Spike 1, fan-out (`spikes/fanout`), 2026-11-30.** Run with ceesafec 0.95.30 (`ceesafec build`, the default
`-O2`), on this Mac with one executor thread (`Async.run`), in-process and with no sockets:

| Subscribers | Messages | Payload | Deliveries | Time | Per delivery |
|---:|---:|---:|---:|---:|---:|
| 1 | 1,000,000 | 128 B | 1,000,000 | 85.6 ms | 86 ns (includes allocating the payload and its `Arc`) |
| 10 | 200,000 | 128 B | 2,000,000 | 69.5 ms | 35 ns |
| 100 | 100,000 | 128 B | 10,000,000 | 337.9 ms | 34 ns |
| 1,000 | 10,000 | 128 B | 10,000,000 | 541.1 ms | 54 ns |
| 100 | 20,000 | 4,096 B | 2,000,000 | 74.2 ms | 37 ns |

What it shows:
- **The design compiles.** The router owns the subscriber list, the tasks share payloads through `Arc` (the time
  doesn't grow with payload size), and the channels are bounded.
- **Every message arrived.** No message was dropped and every subscriber received all of them.
- **Delivery is cheap.** A delivery through a channel costs about 35–55 ns, well below what one socket write costs.

What it doesn't show yet:
- **The slow-consumer path was never exercised.** No inbox ever filled.
- **Nothing went over a socket.** Sockets are spikes 2 and 4.
- **Two things to remember for the server:**
  - A blocking `Mutex` cannot be locked in async code (N0295), so shared state must be owned by one task, as here,
    or held in an `AsyncMutex`.
  - Async functions cannot write to `Console` (N0295 again); they use `AsyncConsole` or return their results.

**Spike 2, slow consumers (`spikes/slowconsumer`), 2026-11-30.** This is spike 1's design with one slow
subscriber, which sleeps 1 ms per message, and 128-byte payloads.

The first rule tried was "a full inbox means a slow consumer" (`trySend` failing on a bounded channel). It cut off
**every** subscriber, fast ones too, whenever the inbox was smaller than a burst:
- **The cause.** On one executor thread, the router handles up to 1,024 queued commands without waiting, so no
  subscriber runs in between.
- **Yielding didn't help.** `Timer.sleep(0)` returns at once without letting other tasks run, and CeeSafe has no
  per-task yield. `Async.runSlice(ms)` (ADR 0189) pauses a task only after a whole time slice, which is already
  thousands of deliveries.
- **The check.** A real `Timer.sleep(1)` every 32 messages did let the fast subscribers drain, which confirmed the
  cause, but no server can pay that.

The rule that works is **nats-server's**: a subscriber is slow when its pending **bytes** pass a budget
(`max_pending`, 64 MB by default). Each subscriber shares an `Arc<AtomicU64>` of pending bytes with the router. The
router adds to it when it queues a message and the subscriber subtracts when it has handled one. Past the budget,
the router closes that subscriber's inbox and drops it from the list, without ever waiting.

| Subscribers | Messages | Budget | Inbox capacity | Cut off | Slow got | Each fast one got | Router done | Peak RSS |
|---:|---:|---:|---:|---:|---:|---:|---:|---:|
| 10 | 100,000 | 1 MiB | 65,536 | 1 (the slow one) | 8,193 | 100,000 | 77.6 ms | — |
| 100 | 100,000 | 1 MiB | 65,536 | 1 | 8,199 | 100,000 | 433.9 ms | — |
| 1,000 | 20,000 | 1 MiB | 65,536 | 1 | 8,199 | 20,000 | 1,420 ms | 170 MB |
| 1,000 | 20,000 | 1 MiB | 4,096 | 1 (inbox full first) | 4,100 | 20,000 | 1,293 ms | 53 MB |
| 10 | 100,000 | 64 KiB | 65,536 | **10 (all)** | 512 | 512 | 6.8 ms | — |

What it shows:
- **Only the slow consumer is cut off,** and the router never waits for it.
- **The total run time includes the slow subscriber draining** what it already held (about 1 ms a message on
  macOS). The router's own time is in the "Router done" column.
- **The budget must be larger than one burst.** A burst is everything the router handles before others run, and in
  the server it is bounded by one socket read (64 KiB input → at most 64 KiB per subscriber), far below 64 MB.
- **For the server:**
  - The router should append to a **per-connection outbound byte buffer**, as nats-server does (`client.out`),
    instead of a channel entry per message. Per-entry channel slots cost memory (170 MB at 65,536 × 1,000), and
    their count becomes a second limit.
  - A per-task yield (`Async.yieldNow()`) would be a small CeeSafe addition (an ADR) if fairness turns out to
    matter for latency. Spike 4 will show whether it does.

**Spike 4, sockets (`spikes/sockets`), 2026-11-30.**

The spike server is a minimal NATS server in CeeSafe:
- **Protocol subset:** INFO, CONNECT, PING/PONG, SUB, UNSUB, and PUB delivered as MSG, with exact subjects (no
  wildcards, queue groups, headers or auth).
- **Tasks:** a reader and a writer task per connection share the socket. Each read's commands go to the router as
  one batch.
- **Delivery:** the router owns the subscriptions and appends MSGs to a byte buffer per connection.
- **Limits:** the slow-consumer budget is 64 MiB, and producers stall as in nats-server.

The comparison:
- **Same client for both:** each server was measured with the same Go client using `nats.go` v1.55.0, kept outside
  this tree. It has one publisher and N subscribers, each on its own connection.
- **Baseline:** upstream nats-server `4d4596372` (v2.16.0-dev), built from clean source.
- **Setup:** both run on this Mac, on loopback. ceesafec 0.95.30, default `-O2`, one executor thread.

The figures are delivered messages per second, from 3 runs each:

| Scenario | nats-server | CeeSafe spike | Ratio |
|---|---:|---:|---:|
| 1 subscriber, 1M × 128 B | 2.20–2.24 M/s | 2.80–2.86 M/s | ~1.3× |
| 1 subscriber, 200k × 4 KiB | 480–503 k/s | 414–440 k/s | ~0.87× |
| 10 subscribers, 200k × 128 B | 1.98–2.19 M/s | 6.43–7.34 M/s | ~3.3× |
| 10 subscribers, 50k × 4 KiB (2 runs) | 644–660 k/s | 771–818 k/s | ~1.2× |
| 100 subscribers, 20k × 128 B | 1.40–1.41 M/s | 6.50–6.53 M/s | ~4.6× |

**Correctness:** with `-verify`, the client checks every payload's sequence number and bytes, in order. Every
message arrived intact and in order at 1 × 300k × 128 B, 10 × 50k × 4 KiB and 50 × 20k × 64 B, on both servers.

**How to read these numbers:**
- **The spike does much less than nats-server.** It has no wildcard or queue-group sublist, no cache,
  permissions, headers, per-message statistics, TLS or JetStream hooks, and it runs on one thread where nats-server
  uses every core. Phase 1 adds that work, so the ratios will shrink. Treat them as evidence that the design isn't
  the bottleneck, not as a forecast.
- **The fan-out lead most likely comes from batching:** one socket write per subscriber per batch the router
  handles.
- **Large payloads are copied more than needed:** once at parse, once at flush. With one subscriber and 4 KiB, that
  is the one case where the spike is slower. Handing the buffer over without copying, or holding payloads in the read
  buffer, is phase-1 work.

**Bugs found on the way, and fixed:**
- **Slow consumers.** The first version cut off the subscriber of a fast publisher, and none of the 4 KiB runs
  finished. The reader queued up to 1,024 batches ahead of the router, so the router's "stall" arrived too late. The
  fix is nats-server's: after a batch with PUBs, the reader waits for the router's answer before reading on, so one
  batch per publisher is in flight. It then stalls (up to 2 s) while that subscriber is past 8 MiB pending.
  Afterwards, no run hit the slow-consumer limit.
- **Harness only.** A client started 0.3 s after the server can find it not yet listening. That is a race in my
  test script, not a server bug.

**Spike 3, several threads (`spikes/sockets` with a second argument), 2026-11-30.**

Connections start with `set.spawnSend` under `Async.runWorkers(n, …)`. The router stays one task, so the
subscriptions have one owner, as before. This compiled unchanged: the stream, the channels and the `Arc<AtomicU64>`
counters are all `Send`. With `-verify`, every message still arrived intact and in order with 1, 2, 4 and 8
workers.

One client process (as in spike 4) gave the same throughput with 1, 2, 4 or 8 workers. The server wasn't the limit:
- **With 1 worker,** it used about 0.8 s of CPU in 1.07 s of wall time, less than one core.
- **The bottleneck was the client:** one Go process with 100 NATS connections.

Load from several client processes, each with 10 subscribers × 100k × 128 B on its own subject. The table gives
the time for the slowest process to finish; the delivery rate is 1M deliveries per process divided by that time:

| Client processes | nats-server | CeeSafe, 1 worker | CeeSafe, 4 workers |
|---:|---:|---:|---:|
| 1 | 454 ms | 104 ms | 113 ms |
| 2 | 773 ms | 265 ms | 230 ms |
| 4 | 1,064 ms | 560 ms | 559 ms |
| 6 | 1,057 ms (≈ 5.7 M/s) | 897 ms (≈ 6.7 M/s) | 877 ms (≈ 6.8 M/s) |
| Server CPU for all four rows | 10.0 s | 1.5 s | 1.8 s |

What it shows:
- **Efficiency.** On this 8-core Mac, the CeeSafe server on **one thread** keeps up with nats-server on all its
  cores, at about **a sixth of the CPU**.
- **The clients saturate the machine first,** so whether more workers make the CeeSafe server faster cannot be
  measured here. The next step is to measure it with the load from another machine, for example the Linux boxes
  rq or hanan.
- **The router is a single task,** so it will become the limit once one core is saturated. If that happens, the
  options are to shard the sublist by subject across several routers, or to let readers match against a
  read-mostly copy of it. Phase 1 can start with one router.

**Spike 5, timers, nkeys and TLS (`spikes/timers`, `spikes/nkeys`, `spikes/tlsduplex`), 2026-11-30.**

*Timers.* Each task loops on `Timer.sleep` and records how late each wake-up was:

| Tasks | Interval | Wake-ups | Mean late | Worst late | Peak RSS | CPU |
|---:|---:|---:|---:|---:|---:|---:|
| 1,000 | 100 ms | 20,000 | 1.1 ms | 1.3 ms | 2.5 MB | ~0 s |
| 10,000 | 100 ms | 200,000 | 1.4 ms | 3.3 ms | 8.8 MB | 0.04 s |
| 100,000 | 100 ms | 1,000,000 | 18.0 ms | 23.5 ms | 71 MB | 0.34 s |
| 10,000 | 10 ms | 1,000,000 | 1.6 ms | 3.7 ms | 8.8 MB | 0.20 s |

nats-server's PING interval is 2 minutes and its auth timeout is seconds, so one timer per connection is cheap
even at 100k connections.

*nkeys.* The test used Ed25519 through CeeSafeLibs' `pkey` (OpenSSL), as a path dependency, inside async code. The
nonces were 16 bytes, like nats-server's.
- **It works from async code.** A good signature verifies, and a signature over another nonce is rejected.
- **It is slow:** **68 µs to sign and 92 µs to verify** (20,000 of each), several times what Ed25519 usually
  costs. `pkey` most likely parses the key again on every call. That still allows about 11k verifications a second
  per core, and only CONNECT pays it. A `pkey` improvement (keep the parsed key) is noted for later; it is not a
  blocker.

*TLS.* A `TlsStream` takes `borrow mut` for both `read` and `write`, so a TLS connection cannot have spike 4's
reader task and writer task.
- **The test:** one task races `session.read` against its outbound channel (`Async.race`) and writes when a message
  wins. A cancelled TLS read consumes nothing, and the session reads on.
- **The setup:** a producer fills the outbound channel while the client sends its own data, using the `tls` test
  certificates.
- **The result:** 1 MiB each way in 20 ms and 16 MiB each way in 128 ms. Every byte arrived in both directions.

### What phase 0 decided

1. **One router task owns the subscriptions.** Connections talk to it through channels, and payloads are shared
   through `Arc`. A blocking `Mutex` is not allowed in async code, and one owner needs no lock.
2. **Readers send the router batches,** one per socket read. After a batch with PUBs, the reader waits for the
   router's answer before reading on. That answer carries nats-server's producer stall.
3. **Delivery appends to a byte buffer per connection,** with nats-server's slow-consumer rule (pending bytes past
   `max_pending`, 64 MiB by default) and no per-message channel entries.
4. **Plain connections get a reader task and a writer task on the socket. TLS connections get one task** that races
   a read against the outbound channel.
5. **Connections start with `spawnSend` under `Async.runWorkers`.** On one machine the server never needed more
   than one thread. Scaling past one core is measured with load from another machine, and sharding the router comes
   only if that shows the need.
6. **Libraries:** `tls` and `pkey` from CeeSafeLibs, and a timer per connection. Nothing in phase 0 needed a new
   CeeSafe feature. Two improvements are worth having later: `Async.yieldNow()` (spike 2), if fairness hurts latency,
   and keeping `pkey`'s parsed keys.

If a spike shows a gap in CeeSafe or its libraries, it is designed in the CeeSafe repository: spec and ADR first,
never `unsafe` or C as a workaround.

## Phase 1: core NATS (no JetStream, no clustering)

The Go code involved is about 15–20k lines: `server/client.go`, `parser.go`, `sublist.go`, the accept loop and
lifecycle in `server.go`, `opts.go` and `conf/` for the subset below, and `auth.go` for user, password and token.

| Piece | nats-server source | Units to reshape |
|---|---|---|
| Config: CLI flags and the config file for listen, auth, limits, logging | `conf/lex.go`, `conf/parse.go`, `server/opts.go` | `conf_lex`, `opts_*` fields, `wire_math` (sizes), `opts_listen`, `redact_cli_args`; `conf/parse.go` is new work |
| Protocol parser, incremental | `server/parser.go` | `proto_parser` state machine, `client_pub_parse`, `sub_arg_parse`, `parser_err_fmt`, `client_parse_err` |
| INFO and CONNECT | `server/client.go`, `server.go` | `wire_proto_fmt`, `srv_url_fmt`, `json` (CeeSafeLibs) |
| Sublist: literal, `*` and `>`, queue groups, a cache | `server/sublist.go` | `gsl` (trie), `subject_match`, `sublist_match`, `subject_class`, `subj_tok_*`, `sublist_*_chk` |
| Delivery: MSG and HMSG, headers, the outbound buffer and flush, slow consumers | `server/client.go` | `client_msg_hdr`, `client_hdr_*`, `hdr_lookup`, `hdr_edit`, `client_err_fmt` |
| PING/PONG, max payload, max pending, write deadline | `server/client.go` | `client_kind_util`, `sendq_sz_fmt` |
| Request/reply (`_INBOX`), no-responders (HPUB status 503) | `server/client.go` | `reply_guard`, `client_id_fmt` |
| Auth: user, password and token; bcrypt | `server/auth.go` | `route_auth_util` (bcrypt check), `auth_tmpl_*` later |
| Monitoring: `/varz`, `/connz`, `/healthz` (minimal) | `server/monitor.go` | `mon_query_parse`, `closed_state_util`, `conn_state_util` |
| Signals and logging | `server/signal.go`, `logger/` | `sig_*`, `signal_err_fmt`; logging is new work |

### Progress

| Step | State | Where |
|---|---|---|
| 1. Sublist: literal, `*`, `>`, queue groups, pruning | **done** 2026-11-30 | `nats_core/src/sublist.cee`, `nats_core/tests/sublist_tests.cee` |
| 2. Incremental protocol parser (PUB, HPUB, SUB, UNSUB, PING, PONG, CONNECT, INFO, +OK/-ERR) | **done** 2026-11-30 | `nats_core/src/parser.cee`, `nats_core/tests/parser_tests.cee` |
| 3. Server core: the spike-4 design on the sublist and parser, CONNECT options, HPUB/HMSG, queue delivery, UNSUB max, PING timer, limits | **done** 2026-11-30 | `nats_core/src/{server,router,connect,subjects}.cee`, `server/` (the `nats-ceesafe` executable) |
| 4. Conformance suite against nats-server | **done** 2026-11-30 | `conformance/` (36 cases) |
| 5a. Auth: a single user, a token, bcrypt secrets, the auth timeout | **done** 2026-11-30 | `nats_core/src/auth.cee`, conformance suites `user` and `token` |
| 5b. Config file (nats-server's format) and `-c` | **done** 2026-11-30 | `nats_core/src/{conf_lex,conf,options}.cee`, `nats_core/tests/conf_tests.cee` |
| 5c. Minimal monitoring (`/varz`, `/connz`, `/healthz`) | **done** 2026-11-30 | `nats_core/src/monitor.cee`, router counters |

**Step 1, the sublist.** It has nats-server's semantics, from `server/sublist.go`:
- **Subjects:** insert rejects empty tokens and tokens after `>`, and a published subject with an empty token
  matches nothing.
- **Wildcards:** `>` needs at least one more token, and `*` is exactly one.
- **Queue groups:** groups of the same name are merged across matching subjects.
- **Removal:** empty nodes and levels are pruned.

What is different from nats-server:
- **Storage:** levels and nodes live in arenas with free lists. A literal token is found through one `HashMap`
  keyed by SipHash(level, token), using a random per-process key, so a match allocates nothing (`MatchResult` is
  reused).
- **Errors:** allocation failures are returned as errors, never ignored.
- **No match cache yet:** nats-server caches up to 1,024 results. One will be added if measurements in step 3 show
  it is needed.

The tests, run 2026-11-30 with ceesafec 0.95.30 (`ceesafec test`: 21 passed, 0 failed):
- **14 from nats-server:** they check what nats-server's own sublist tests check, with the same subjects and counts
  (`sublist_test.go`, upstream `4d4596372`).
- **7 of its rules:** `>` needs a token, `*` is one token, an empty token matches nothing, queue groups merge across
  subjects, and storage is reused under churn (43 nodes after the first of 50 rounds, and the same after the last).
- **Allocation sweep:** `ceesafec test --sweep alloc` passed, with 0 sweep failures in 488 runs.

**Step 2, the parser.** It is nats-server's `server/parser.go` state machine for client connections, with the
argument rules of `client.go` (processPub, processHeaderPub, parseSub, processUnsub, splitArg) and `parseSize`.
- **Split reads:** its state carries over between reads. A control line split by a read is kept, as nats-server
  keeps its argBuf, and the 4096-byte control-line limit is checked on that kept part too.
- **Payloads:** the payload is copied into the operation as it arrives, and operations come out as owned values.
- **Errors:** an unknown operation, the maximum control line, the maximum payload, headers not supported, bad
  arguments, and running out of memory.

What is different from nats-server:
- **No route, leaf or gateway operations.** MSG, HMSG, RS+, LS+ and A+ are protocol errors from a client.
  nats-server would parse a client's HMSG arguments and then ignore them.
- **CONNECT and INFO JSON is checked by the server, not the parser.** So `TestShouldFail`'s `"CONNECT \r\n"` and
  `"INFO  \r\n"` cases belong to step 3.

The tests, run 2026-11-30 with ceesafec 0.95.30 (`ceesafec test` for `nats_core`: 41 passed, 20 of them the
parser's, 0 failed):
- **From nats-server:** they check what its tests check (`parser_test.go`, `split_test.go`). That covers PING,
  PONG and +OK byte by byte, PUB and HPUB, all 32 PUB argument cases, an oversized size, `TestShouldFail`'s malformed
  inputs, the control-line limit (cut and whole), and split SUB, UNSUB, PUB and CONNECT.
- **New tests:**
  - **Any split:** one 11-operation stream gives the same operations in every chunk size from 1 byte to the
    whole stream.
  - **Large payloads:** a 1 MiB payload arrives whole across 4 KiB reads.
  - **Limits:** the maximum payload is enforced.
- **The tests catch bugs:** two planted bugs were caught. Making tabs non-blank failed 2 tests, and not keeping a
  split argument failed 6.
- **Allocation sweep:** `ceesafec test --sweep alloc` had 0 failures in 880 runs.

**Step 3, the server core.** It uses phase 0's design: one router task, a reader, writer and pinger per
connection, batches with an answer, byte buffers, slow consumers and stalls. Its behaviour is nats-server's,
taken from `client.go` and checked against raw sessions recorded from upstream nats-server (`4d4596372`, built
from clean source).

What it does:
- **INFO:** INFO is sent first, with the async INFO (`connect_info`) after the first PING.
- **CONNECT:** options with nats-server's defaults (verbose, pedantic and echo on). Bad JSON or a field of the
  wrong type closes the connection, protocol 2 or more is rejected, and no_responders requires headers.
- **Verbose and pedantic:** verbose `+OK` comes before the delivery it reports. In pedantic mode, `Invalid Publish
  Subject` is reported but the message is still delivered.
- **Subscriptions:** a bad subject gets `Invalid Subject` and the connection goes on; a duplicate sid is ignored.
- **Delivery:** MSG and HMSG; headers are left out for a client that didn't ask for them; echo can be turned off.
- **Queue groups:** a random member that can take the message.
- **UNSUB with a maximum:** auto-unsubscribe once that many messages are delivered.
- **No responders:** a 503 on the publisher's own reply subscription.
- **PING/PONG:** PONG, and a ping timer that skips connections that sent data recently. After ping_max unanswered
  PINGs, it sends `Stale Connection` and closes.
- **Errors:** `Unknown Protocol Operation`, `maximum control line exceeded` and `Maximum Payload Violation`, each
  followed by a close. Bad PUB arguments and HPUB without headers close the connection with no reply, as in
  nats-server.

How it differs from nats-server:
- **INFO** says version `2.16.0`, the protocol it speaks, and has no `go`, `api_lvl` or `xkey` (no JetStream, no
  auth callout).
- **The server ID** has nats-server's shape, "N" plus 55 base32 characters, but it is random, not an nkey.
- **IPv6 client addresses** are written in full in INFO, without Go's shortening of zero groups.
- **Not yet:** auth, config file, monitoring, max_connections, max_subscriptions.

What was run, 2026-11-30, with ceesafec 0.95.30 on this Mac:
- **Unit tests:** `ceesafec test` for `nats_core` gives 47 passed, 0 failed. The new 6 cover nats-server's
  subject-validation cases, CONNECT defaults, fields and invalid JSON, and the MSG/HMSG formats.
- **Raw-protocol comparison:** 21 scripted sessions sent the same bytes to nats-server and to nats-ceesafe. The
  sessions covered verbose/default CONNECT, the nats.go-style CONNECT and async INFO, SUB/PUB/UNSUB, echo off, HPUB
  with and without headers, no responders with and without headers, UNSUB max, a queue group, an unknown
  operation, bad PUB arguments, max payload, bad CONNECT JSON, a pedantic wildcard PUB, an invalid SUB subject,
  protocol 2, PUB before CONNECT, wildcards and their delivery order, max control line, and a duplicate sid.
  **Apart from INFO, every reply was identical.** On one run the queue group's randomly chosen member differed,
  as expected.
- **Ping timer:** with `--ping_interval 1`, a silent client got PING, PING, `-ERR 'Stale Connection'`, and the
  close at 3.0 s. A client that keeps publishing got no PING.
  - *A bug found and fixed on the way:* the pinger returned after queuing the `-ERR`, won the race, and cancelled
    the writer before the `-ERR` was sent. It now leaves the writer to end the connection.
- **The nats.go client (v1.55.0):** with `-verify`, the sequence and content of every message arrived intact at
  1 × 300k × 128 B, 10 × 50k × 4 KiB and 50 × 20k × 64 B.
- **Throughput,** delivered messages per second (2 runs each; nats-server's figures are spike 4's, from the same
  machine and client):

| Scenario | nats-server | nats-ceesafe |
|---|---:|---:|
| 1 subscriber, 1M × 128 B | 2.20–2.24 M/s | 1.93–1.99 M/s |
| 10 subscribers, 200k × 128 B | 1.98–2.19 M/s | 4.48–5.17 M/s |
| 100 subscribers, 20k × 128 B | 1.40–1.41 M/s | 5.04–5.12 M/s |
| 1 subscriber, 200k × 4 KiB | 480–503 k/s | 382–397 k/s |

  The server is below spike 4 because it does what the spike did not: a subject and payload copied per PUB, the
  router's answer for every batch, and the CONNECT state. The 1-subscriber cases trail nats-server by 10–20%.
  Finding where the time goes comes after the conformance suite.

**Step 4, the conformance suite.** `conformance/` is a CeeSafe program that plays 36 scripted raw-protocol
sessions against two servers and compares them.
- **How a session runs:** a script sends bytes on up to four connections, in writes that can split a command
  anywhere. After each write, every connection is read until it has been quiet for 150 ms.
- **INFO lines** are reduced to whether their JSON has the required fields.
- **Queue-group cases** compare the total number of messages, because the member is random.
- **Coverage:** the 21 sessions of step 3, plus:
  - ping before CONNECT;
  - a command split across five writes;
  - two connections;
  - headers stripped for a client without them;
  - echo off with another subscriber;
  - request and reply across connections;
  - a queue group across connections;
  - unsubscribing and reusing a sid;
  - lowercase operations;
  - tabs between arguments;
  - UNSUB with a maximum already reached;
  - empty payloads;
  - verbose PUB to nobody;
  - `CONNECT null`;
  - a CONNECT field of the wrong type;
  - PONG.

What was run, 2026-11-30:
- **Two real differences on the first run:**
  1. **A bug in nats-ceesafe:** CONNECT with `"headers":true` and an HPUB in the same write closed the connection.
     The parser read the whole buffer before the server applied CONNECT. nats-server applies CONNECT before the
     next byte, so the parser now pauses after each CONNECT (`Parser.parseSome`), with a test for it
     (`parseSomePausesAfterConnect`).
  2. **A weakness of the suite:** the queue case compared messages per connection. It now compares the total.
- **After both fixes:**
  - nats-server against nats-ceesafe gave **36 of 36 the same**, three times in a row, and again with the order
    of the servers swapped.
  - nats-server against a second nats-server gave 36 of 36 the same, which checks the suite itself.
  - `ceesafec test` for `nats_core` gave 48 passed.

To run it, start both servers, then `conformance/out/conformance <port-a> <port-b>`. Its exit status is the number
of cases that differ.

**Step 5a, auth.** This is nats-server's simple auth (`server/auth.go`, isClientAuthorized and
comparePasswords) for a single user (`--user`, `--pass`) or a token (`--auth`):
- **INFO** says `"auth_required":true` (after `headers`, as nats-server places it).
- **Before CONNECT,** any operation is `-ERR 'Authorization Violation'` and a close. nats-server checks the first
  byte of each operation while it awaits auth.
- **CONNECT** must carry the configured token, or else the configured user with its password, and the wrong kind
  of credential is a violation.
- **Secrets:** a secret that matches validBcryptPrefix (`$2a$`, `$2b$`, `$2x$` or `$2y$`, then two digits) is
  checked with CeeSafeLibs' bcrypt on a worker thread (`Async.blocking`, since it is CPU-bound). Others are compared
  in constant time.
- **Timeout:** without a successful CONNECT within the auth timeout (2 s, AUTH_TIMEOUT), the client gets
  `-ERR 'Authentication Timeout'` and a close.

What was run, 2026-11-30:
- **Conformance, nats-server against nats-ceesafe:**
  - `user` suite, 12 cases: 12 the same, both with `--pass s3cr3t` and with that password as a bcrypt hash made by
    Go's golang.org/x/crypto/bcrypt.
  - `token` suite, 5 cases: 5 the same, both plain and as a bcrypt hash.
  - `core` suite, 36 cases: still 36 the same.
  - The user suite covers good and bad credentials, the wrong kind of credential, operations and garbage before
    CONNECT, CONNECT followed by SUB and PUB in one write, the timeout, and a CONNECT just in time.
- **Unit tests:** `nats_core` gives 51 passed. The new tests cover the bcrypt prefixes, plain and bcrypt
  comparison (against the Go-made hash), and the simple-auth rules.
- **nats.go:** with `nats://derek:s3cr3t@…` and the bcrypt hash configured, 5 × 50k × 256 B arrived verified.
  With a wrong password, the client reports `nats: Authorization Violation`.

**Step 5b, config files.** nats-ceesafe reads nats-server's config format with `-c`:
- **Lexer:** `conf/lex.go`, the ported `conf_lex` unit, reused as it is.
- **Parser:** a port of `conf/parse.go` building a `ConfMap` tree. It covers size suffixes (k, kb, ki, kib … eb),
  booleans (true/yes/on and false/no/off), Zulu datetimes, arrays and nested blocks, and variables looked up in
  the enclosing blocks and then in the environment, parsed as config, with cycle detection. An unquoted bcrypt
  hash is a value. `include` is read relative to the including file.
- **Settings:** a port of the part of `opts.go` that phase 1 needs: listen, port, host/net, server_name (no
  spaces), max_payload and max_control_line (at most 2³¹−1), max_pending, ping_interval (a duration, or seconds
  with nats-server's warning), ping_max, and authorization (user/username, pass/password, token, timeout).
- **Flags override the file,** as nats-server merges them.
- **What is refused:** unknown keys are errors, as in nats-server. Features phase 1 does not have (cluster,
  jetstream, tls, accounts, …) are errors here, where nats-server would run them, so a config is never quietly
  half applied. Logging keys are warnings.

How it differs from nats-server:
- **Error messages carry no line numbers,** because the lexer port records none.
- **Integer arrays:** Go's lexer rejects an integer right after `[` (`bar=[1, 2]`, while `[ 1, 2 ]` passes). That
  is a lex.go quirk, not a rule of the format, and such arrays parse here.
- **A size suffix that overflows 64 bits** is an error here; Go wraps around.
- **The pedantic mode** (`ParseFileWithChecks`) is not ported.

What was run, 2026-11-30:
- **Parser against Go's parser:** a corpus of 49 config texts (Go's parse_test.go samples, common settings, edge
  cases and errors) was parsed by nats-server's own `conf.Parse`, through a small Go program kept outside this tree,
  into a canonical form (`tests/fixtures/conf_expected_go.txt`). nats-ceesafe gives the same for **47 of 49**. The
  other 2 are the integer-array quirk above, listed in the test as known differences; the test fails if they
  change.
- **Includes:** `tests/fixtures/includes/main.conf`, with relative includes at the top level and inside a block,
  matches Go's `conf.ParseFile`.
- **The same config file to both servers,** with `-p` choosing each port:
  - a user/bcrypt config with an include, the `user` conformance suite: 12 of 12 the same;
  - a token config, the `token` suite: 5 of 5;
  - in both, INFO's server_name, host, max_payload (2 MB from the include) and auth_required were the same.
- **Starting up with a bad config:** both servers refuse to start on an unknown field (top level and inside
  authorization) and on a port of the wrong type. Both start, with a warning, on an integer ping_interval.
  `jetstream` starts nats-server but stops nats-ceesafe, as intended.
- **Tests:** `ceesafec test` for `nats_core` gives 57 passed, and the `core` conformance suite still gives 36 of
  36 the same.

**Step 5c, monitoring.** `-m`/`--http_port`, or `http_port`, `monitor_port` or `http` in a config file, serves
HTTP. The router keeps nats-server's counters and answers `Cmd.Stats` with a snapshot.
- **`/healthz`:** `{"status":"ok"}`.
- **`/varz`:** 25 of nats-server's 58 fields, in its names and order: identity, limits, start, now, uptime,
  connections, total connections, messages and bytes in and out, slow consumers, subscriptions.
- **`/connz`:** with `?subs=1`, each connection's cid, kind, type, ip, port, start, last_activity, uptime, idle,
  pending bytes, counters, subscriptions, and name/lang/version, plus `subscriptions_list`.
- **Unknown paths:** `404 page not found`, as Go's `http.NotFound`.

How it differs from nats-server (also in `monitor.cee`):
- **Fields** phase 1 has no part of are left out, and so is rtt.
- **`subscriptions`** counts clients' subscriptions only. nats-server's count also includes its system account's
  internal ones (62 against 2 in the comparison below).
- **Times are all UTC.**
- **/connz takes only `subs`.**
- **HTTP:** one request per connection, GET only.

What was run, 2026-11-30:
- **The same activity against both servers** (two named connections, a plain and a queue subscription, three
  publishes), then their monitoring compared:
  - `/healthz` identical, and unknown paths 404 on both;
  - every `/varz` and `/connz` field nats-ceesafe gives exists in nats-server's with the same JSON type;
  - the limits and all counters equal (in_msgs 3, in_bytes 10, out_msgs 2, out_bytes 8, two connections), apart
    from the subscriptions count above;
  - each connection's name, lang, version, counters and `subscriptions_list` equal, the list in the same order.
- **Config:** `http_port` from a config file serves `/healthz`.
- **Unit tests:** time stamps (Python's datetime as the expectation, leap days and nanoseconds included) and
  myUptime's formats. `nats_core` gives 59 passed.
- **Regression:** the `core` conformance suite is still 36 of 36 the same.
- **Throughput,** delivered per second, 2 runs each, after the counters were added:

  | Subscribers | Throughput |
  |---:|---:|
  | 1 × 1M × 128 B | 2.39–2.53 M/s |
  | 10 × 200k | 5.51–6.44 M/s |
  | 100 × 20k | 5.60–5.64 M/s |

  That is higher than step 3's figures for the same server code paths, so most of the difference is run-to-run
  variance on this machine. Comparing builds needs both measured in one session.

### Phase 1: where it stands (2026-11-30)

All five steps are done:
- **The core server:** sublist, incremental parser, CONNECT, delivery with queue groups, headers, no responders,
  auto-unsubscribe, slow consumers and stalls, ping timer.
- **The conformance suite.**
- **Auth:** a single user or a token, with bcrypt.
- **Config files.**
- **Monitoring.**

Against the "done when" list:
1. **Unchanged NATS clients connect and work:** nats.go v1.55.0, verified delivery, credentials. The `nats` CLI
   was not tried; it is not installed here.
2. **The conformance suite gives the same transcript against both servers:** core 36/36, user 12/12, token 5/5.
3. **The throughput comparison was repeated end to end:** step 3 and above.

Still open from phase 1 (none of them blocks phase 2):
- **max_connections and max_subscriptions,** and `max_payload` above 64 MiB, which nats-server warns about.
- **Lame-duck mode and signals** (reload, stop).
- **Logging options.**
- **The match cache,** and finding where single-subscriber throughput goes against nats-server.
- **Scaling past one core,** measured with load from another machine.

**Done when:**
- Unchanged NATS clients connect and work, including nats.go and the `nats` CLI.
- The conformance suite gives the same transcript against nats-ceesafe as against nats-server.
- The phase-0 throughput comparison is repeated end to end and recorded.

## Testing against nats-server

The test is the protocol itself. A **conformance suite in CeeSafe** (`conformance/`) opens raw TCP connections,
sends protocol lines and checks the exact responses. Each case runs against nats-server (the Go binary from
`~/dev/nats-server`, started on a free port) and against nats-ceesafe, and the two transcripts must match, apart
from the fields that are expected to differ: server ID, version, timestamps and host names. nats-server's
`test/*_test.go` cases that use raw connections (`createClientConn`, `expectResult`) are the source of the cases.

The conformance suite is also the start of a CeeSafe NATS **client** library, which CeeSafe programs need in any
case to talk to either server.

## Phase 2: security and operations

The plan, in dependency order. Each step is checked as in phase 1: nats-server's own behaviour, recorded from raw
sessions, becomes conformance cases, and its tests become unit tests.

| Step | State | Where |
|---|---|---|
| 1. Users lists with permissions: publish/subscribe allow and deny, queue entries, default_permissions, the delivery deny filter | **done** 2026-11-30 | `nats_core/src/auth.cee`, `options.cee`; conformance suite `perms` |
| 2. Accounts: isolation (a subject space per account, `$G` by default), users in accounts | **done** 2026-11-30 | `router.cee` (a sublist per account), `options.cee`; conformance suite `accounts` |
| 3. Imports and exports: streams and services between accounts | **done** 2026-11-30 | `nats_core/src/imports.cee`, `router.cee` (shadow subscriptions, reply mappings), `options.cee`; conformance suite `imports` |
| 4. nkeys: users by public key, the INFO nonce, signature checks (pkey's Ed25519) | **done** 2026-11-30 | `nats_core/src/nkeys.cee`, `auth.cee`, `options.cee`, `server.cee` (the nonce); conformance suite `nkeys` |
| 5. TLS: client connections (the one-task design of spike 5), verify and certificates | **done** 2026-11-30 | `nats_core/src/secure.cee`, `server.cee` (the handshake, the TLS task), `options.cee`, `server/` flags; conformance suites `tls`, `tlsverify` |
| 6. allow_responses, max_connections and max_subscriptions, no_auth_user | **done** 2026-11-30 | `auth.cee`, `router.cee` (SUB answers, reply grants), `server.cee`, `options.cee`; conformance suites `limits`, `responses` |
| 7. Config reload (SIGHUP), system account events, more monitoring (/subsz, /accountz) | **done** 2026-11-30 (7a to 7d) | 7a: `monitor.cee`, `router.cee` (Cmd.Subs); 7b: `cli.cee`, `server.cee` (Settings, signals, reload), `router.cee` (Cmd.Reload) |
| 8. JWT and operator mode, resolver | **done** 2026-11-30 (8a to 8e) | 8a: `nats_core/src/jwt.cee`, `operator.cee`, `nkeys.cee`, `auth.cee`, `server.cee`, `router.cee` (events); conformance suite `operator`. 8b: `account_links.cee`, `operator.cee`, `router.cee` (expiry), `server.cee` (pinger); suite `links`. 8c: `scopes.cee`, `operator.cee`; suite `scoped`. 8d: `operator.cee` (the store), `options.cee`, `router.cee` (CLAIMS requests); `links` from `configs/dir.conf`. 8e: `operator.cee` (applyClaim), `router.cee` (adoptAccounts), `server.cee` (the control task); suite `updates` |

**Step 1, users lists and permissions.** `authorization { users: [...] }` has entries with a user/username,
pass/password (plain or bcrypt) and permissions; `default_permissions` applies to users without their own:
- **Config shapes** (parseUserPermissions, parseVariablePermissions, parsePermSubjects, checkPermSubjectArray):
  `publish`/`pub` and `subscribe`/`sub`, each a subject, an array, or `{allow, deny}`. Subscribe entries may be
  "subject queue". The same errors as nats-server: an unknown field, a bad subject or queue, and a users list
  together with a single user or a token.
- **Checks** (pubAllowedFullCheck, canSubscribe) are made with sublists, as nats-server makes them:
  - an allow list must match, if there is one; a deny list must not;
  - a queue entry allows (or denies) that queue only, and an entry without a queue allows any.
  - A publish violation gets `-ERR 'Permissions Violation for Publish to "<subject>"'` and the message is dropped.
    A subscribe violation gets `… for Subscription to "<subject>"`, with ` using queue "<q>"` for a queue. The
    connection goes on in both cases.
- **The delivery deny filter** (loadMsgDenyFilter, checkDenySub): a wildcard subscription that takes in a denied
  subject (isSubsetMatchTokenized) turns on a filter in the router, so messages on denied subjects are not
  delivered to that connection.
- **Not yet:** allow_responses (step 6), nkey users (step 4), accounts (step 2).

What was run, 2026-11-30:
- **The `perms` conformance suite,** 12 cases on `conformance/configs/perms.conf`, gave **12 of 12 the same**. It
  covers allowed and denied publishes (watched by an unrestricted user), allowed and denied subscriptions, queue
  permissions, the deny filter on a wildcard subscription, an unknown user, a wrong password, verbose with a
  violation, permission before subject validity, and an unrestricted user.
- **A bug the suite found:** with verbose on, nats-ceesafe sent `+OK` before the publish permission's `-ERR`.
  nats-server checks the permission first, and a denied PUB gets no `+OK`. Fixed.
- **Other suites:** core 36/36, user 12/12 (bcrypt) and token 5/5 are still the same.
- **Unit tests:** `nats_core` gives 62 passed. They include all 18 cases of nats-server's TestIsSubsetMatch, the
  subscribe and publish rules, and config refusals.

**Step 2, accounts.**
- **Config** (parseAccounts): `accounts { NAME: { users: [...] } }`, or a list of names. A user's permissions
  work as in step 1. Users of the `authorization` block are in the global account `$G`. Duplicate accounts and
  duplicate users are refused, as in nats-server, and so is any other account setting (imports, exports,
  jetstream, mappings, limits, ...) for now.
- **Router:** keeps one sublist per account. A connection's account comes with its CONNECT, and its
  subscriptions, publishes, queue groups and no responders stay in it.
- **Async INFO:** after the first PING, `remote_account` names the connection's account.

**A phase 1 gap the account sessions showed, and its fix: the first PING.**
- **What was missing:** nats-server sends a client its first PING 2 s after CONNECT, plus up to 20% at random
  (setFirstPingTimer, firstClientPingInterval), and it is always sent, since no RTT has been measured. Later PINGs
  come at the ping interval, skipped while the client was active within it, unless no RTT was measured within the
  hour. Activity is messages, SUB/UNSUB and PING; PONG and other bytes do not count (readLoop, processPing).
- **Why the suite missed it:** phase 1's cases are all shorter than 2 s.
- **The fix:** the pinger now follows these rules. The reader signals CONNECT through a channel, and the auth
  timer is part of the pinger.
- **Checked** with `ping_interval: "3s"` on both servers:

  | Connection | nats-server | nats-ceesafe |
  |---|---|---|
  | idle | PINGs at 2.34 s and 5.34 s | PINGs at 2.39 s and 5.39 s |
  | publishing every 0.5 s | one PING at 2.16 s | one PING at 2.21 s |

What was run, 2026-11-30:
- **The `accounts` conformance suite,** 8 cases on `conformance/configs/accounts.conf`, gave **8 of 8 the same**:
  each account sees only its own messages (two accounts and `$G`), two users of one account, remote_account in
  the async INFO, no responders across accounts, queue groups that do not span accounts, a user's permissions in
  an account, a wrong password, and wildcards staying in their account.
- **INFO comparison:** the suite now compares the remote_account value of INFO lines, not only that they are
  there.
- **Other suites:** perms 12/12, core 36/36, user 12/12 and token 5/5 are still the same.
- **Unit tests:** `nats_core` gives 63 passed; the new one is the account config, both forms and the refusals.

**Step 3, imports and exports.** Read from upstream `server/opts.go` (parseAccounts, parseAccountExports,
parseAccountImports, parseExportStreamOrService, parseImportStreamOrService), `server/accounts.go`
(addStreamImportWithClaim, addMappedStreamImportWithClaim, addServiceImport, the export approval checks,
newServiceReply, addRespServiceImport) and `server/client.go` (addShadowSubscriptions, addShadowSub,
processServiceImport, processMsgResults).
- **Config:** an account's `exports` (`stream` or `service`, optional `accounts` that may import it, a service's
  `response` type and `threshold`) and `imports` (`stream` or `service` from `{account, subject}`, a stream's
  `prefix` or `to`, a service's `to`). They are resolved once every account is known: the account must exist, an
  export must allow the import (the same subject, or else an export that takes it in, then its accounts list),
  a prefix must be literal, a mapping's wildcards must agree, duplicates are refused. The error texts are
  nats-server's, apart from its line and column.
- **Stream imports** are shadow subscriptions, as in nats-server: each subscription in the importing account that
  an import can deliver to gets a copy in the exporting account's sublist, on the import's subject (exact or
  wider subscriptions), the subscription mapped back (narrower ones), or the overlap of the two. A message that
  matches a shadow goes to its connection under the import's subject: the prefix and subject, the `to` mapping,
  or the subject. Queue groups work across both kinds, as the shadows sit in the same sublist.
- **Service imports:** a publish in the importing account on the import's subject goes to the exporting account
  under the export's subject, with a `Nats-Request-Info: {"acc":"<account>","rtt":<ns>}` header (setHeader,
  getClientInfo). A reply subject becomes `_R_.<6 characters per account>.<6 random>`, mapped back to the
  requester's reply: a singleton mapping ends with its first response, a stream or chunked one with an empty
  message, and any at its threshold (2 minutes by default). A response with a reply of its own gets a mapping the
  other way. If nothing in the exporting account takes a request, the requester gets no responders.
- **RTT:** each connection's RTT is now measured as nats-server measures it, from accept to CONNECT, then from
  each PING to its PONG, for the header.
- **Behaviour kept from nats-server** that looks odd: a message that came through a service import does not go on
  to stream imports, and an `UNSUB` maximum does not limit messages delivered through a stream import (the
  shadow is a copy made at SUB time).
- **Not yet:** service import chains (a request delivered through an import does not go through the exporting
  account's own service imports), `share`, `allow_trace`, latency tracking, `account_token_position`, mapping
  functions (`$1`, `{{...}}`), and the import cycle checks. The ones that can be configured are refused.

What was run, 2026-11-30:
- **First, raw sessions against nats-server** on a config with every kind of import: the stream and service
  behaviour above, and its order of delivery to two subscriptions of one client, which varies from run to run on
  nats-server itself. The cases avoid depending on it.
- **The `imports` conformance suite,** 17 cases on `conformance/configs/imports.conf`, gave **17 of 17 the
  same**. It covers streams with a prefix, under their own subject (the reply kept), private to one account, and
  mapped with `to`; narrowed wildcard subscriptions; an importer's own publish staying local; UNSUB ending the
  shadow; the UNSUB maximum; a queue group in the importing account (count); a request with a singleton response;
  a service on its own subject with and without a reply; a request with headers of its own; a streamed response
  ended by an empty message; no responders through an import; a service the account may not import; a requester
  and responder without headers; and a response with a reply of its own.
- **The harness** now has `<R>` in scripts, the last `_R_.` reply a connection received, so a case can answer a
  request, and it writes generated reply subjects as `_R_.<reply>` and the RTT in Nats-Request-Info as 1
  (adjusting the HMSG sizes).
- **A difference the suite found:** nats-ceesafe counted shadow deliveries towards the UNSUB maximum; nats-server
  does not. Fixed.
- **Config errors:** 14 invalid configs gave nats-server's error text on both; they are unit tests now.
- **Other suites,** each with freshly started servers: core 36/36, user 12/12, token 5/5, perms 12/12 and
  accounts 8/8 are still the same.
- **Unit tests:** `nats_core` gives 67 passed (the import config, the config errors, subject mapping and shadow
  subjects). `ceesafec test --sweep alloc` gave 0 failures in 2,381 runs.
- **Throughput** without imports: old and new builds run interleaved gave 2.04 to 2.24 M msgs/s with one
  subscriber and 4.7 to 6.0 M deliveries/s with ten, the same within this machine's noise.

**Step 4, nkeys.** Read from upstream `server/nkey.go`, `server/auth.go` (processClientOrLeafAuthentication) and
`server/opts.go` (parseUsers, the duplicate checks), with github.com/nats-io/nkeys v0.4.17 for the key format.
- **Config:** a users entry with `nkey` (in `authorization` or in an account) is an nkey user, with permissions as
  any user. The key must be a valid public user key (base32 of the prefix byte "U", the Ed25519 key and a
  CRC-16/XMODEM), and an nkey user takes no user name or password. User names and nkeys are checked for
  duplicates together, as nats-server's one map of them does. The error texts are nats-server's.
- **The nonce:** with nkey users, each client's first INFO has a `nonce` after `client_ip`: 11 random bytes,
  base64url without padding (15 characters). The INFO after the first PING has none, as on nats-server.
- **CONNECT:** a CONNECT with an `nkey` must name a configured nkey user and carry `sig`, that key's Ed25519
  signature of the nonce, in base64url without padding or in padded standard base64; anything else is an
  Authorization Violation. A CONNECT without an nkey goes on to the password users. The signature is checked
  with CeeSafeLibs' `pkey`; base64 is CeeSafeLibs' `encoding`.
- **Not yet:** `allowed_connection_types`, `proxy_required`, nkeys in `no_auth_user` (step 6), and account nkeys,
  which belong to JWT (step 8). The ones that can be configured are refused.

What was run, 2026-11-30:
- **Test keys:** a small Go program with github.com/nats-io/nkeys made three user keys from fixed seeds and
  signed a test nonce with each. These are the expected values of the unit tests and the keys of the suite.
- **Raw sessions against nats-server,** from a Go probe that signs the nonce: 14 sessions (good keys, a key with
  permissions, a key in an account, standard and padded signatures, another key's or nonce's signature, no or
  bad signature, an unknown key, a password user, both an nkey and a user, nothing, a key as a user name) gave
  the same output on nats-ceesafe once INFO's version, go, api_lvl and xkey were set aside.
- **The `nkeys` conformance suite,** 12 cases on `conformance/configs/nkeys.conf`, gave **12 of 12 the same**.
  The harness now signs: `<NKEY:n>` is test key n, `<SIG:n>` and `<SIGSTD:n>` its signature of the nonce the
  connection received, and INFO lines show whether they have a nonce and its length.
- **Config errors:** 8 invalid configs gave nats-server's error text; 5 of them are unit tests.
- **Other suites,** with freshly started servers: core 36, user 12, token 5, perms 12, accounts 8 and imports 17
  are all still the same.
- **Unit tests:** `nats_core` gives 72 passed (key text from the seeds is Go's, Go's signatures verify, invalid
  keys and padded signatures are refused, the nkey config). `ceesafec test --sweep alloc` gave 0 failures in
  2,711 runs.

**Step 5, TLS for clients.** Read from upstream `server/opts.go` (parseTLS, GenTLSConfig, getDefaultAuthTimeout)
and `server/server.go` (the client TLS handshake); TLS is CeeSafeLibs' `tls` (OpenSSL).
- **Config:** `tls { cert_file, key_file, ca_file, verify, timeout }`, and the flags `--tls`, `--tlscert`,
  `--tlskey`, `--tlscacert`, `--tlsverify`. The files are read and the configuration made when the config is
  applied, so a bad certificate is a config error, with nats-server's text. The timeout (2 s by default) is a
  number of seconds or a duration. With TLS and no auth timeout set, the auth timeout is the TLS timeout plus 1 s.
  nats-server's other TLS keys (cipher_suites, pinned_certs, handshake_first, verify_and_map, OCSP, ...) are
  refused as not supported yet.
- **The protocol:** INFO goes in plain text with `tls_required` (and `tls_verify`), after `auth_required`; then
  the client has the TLS timeout to complete its handshake, or the connection closes without a reply, as
  plaintext does. With verify, a client certificate signed by `ca_file` is required.
- **The connection:** a TLS session reads and writes through `borrow mut`, so (spike 5) one task owns it and races
  its read against the queue to send, as the writer does for a plain connection. The bytes it decrypts go to the
  same reader over a channel (at most 16 KiB each), so parsing, the router and the pinger are unchanged. The
  reader takes the socket or that channel; plain connections are as before.
- **Known limit:** while the reader waits on a stalled subscriber, the TLS task can fill the channel (64 chunks)
  and wait too, and then it does not write until the reader goes on; the stall's own 2 s limit bounds this.
- **Differences kept:** nats-server starts with `tls { }` and no certificate, then fails every handshake;
  nats-ceesafe refuses that config (missing 'key_file'). Certificate errors give nats-server's text up to the
  colon; the reason after it is OpenSSL's, not Go's.

What was run, 2026-11-30:
- **Raw sessions against nats-server** with Python's `ssl` (the tls library's test certificates): INFO, a
  session over TLS, a client certificate, a plaintext client, a silent client (closed at the 2 s timeout), and
  with verify a client without a certificate (handshake failure). Both servers did the same, both at TLS 1.2 with
  this client.
- **The conformance harness** now speaks TLS: in the `tls` and `tlsverify` suites each connection starts TLS after
  INFO (trusting `ca.pem`, presenting `client.pem` for tlsverify), unless the script starts with `<NOTLS>`, or
  `<NOCERT>` for a TLS client without a certificate. INFO summaries show `tls_required` and `tls_verify`.
- **The `tls` suite,** 8 cases, gave **8 of 8 the same**: a session over TLS, verbose with headers, two
  connections, a 5,000-byte message, a protocol error and max payload ending the connection, a plaintext CONNECT
  and a silent client. **The `tlsverify` suite,** 4 cases, gave **4 of 4 the same**: a certificate with a user,
  with a wrong password, no certificate, and plain text.
- **A harness gap the run showed:** a script with only a pause opens no connection, so the silent-client case
  first compared nothing. It now opens one.
- **Load over TLS** (natsbench with `-verify`, which checks every payload and its order, 300,000 messages of 128
  bytes, one worker): nats-ceesafe 1.21 M msgs/s to one subscriber and 2.35 M deliveries/s to ten; nats-server
  0.95 M and 0.93 M. Every message arrived intact.
- **Config errors:** 10 invalid tls blocks; 8 gave nats-server's text exactly, 2 its text up to the reason. They
  are unit tests.
- **Plain connections:** interleaved runs against the step-2 build showed nats-ceesafe about 5% slower since step 3.
  Ordinary subscriptions now skip the shadow-mapping call, which brings it to 2-4%, near this machine's noise.
- **Other suites,** with freshly started servers: core 36, user 12, token 5, perms 12, accounts 8, imports 17 and
  nkeys 12 are all still the same.
- **Unit tests:** `nats_core` gives 73 passed; `ceesafec test --sweep alloc` gave 0 failures in 2,889 runs.

**Step 6, allow_responses, connection and subscription limits, no_auth_user.** Read from upstream
`server/client.go` (createClientEx's max connections check, subsAtLimit, processSubEx, deliverMsg's reply
tracking, pubAllowedWithResp, responseAllowed, pruneReplyPerms), `server/auth.go` (validateResponsePermissions,
validateNoAuthUser, the no_auth_user substitution) and `server/opts.go` (parseAllowResponses).
- **max_connections** (`max_conn`; nats-server's default 65,536; negative refuses everyone): a client past it gets
  INFO, then `-ERR 'maximum connections exceeded'`, and is closed and not counted.
- **max_subscriptions** (`max_subs`) per connection: past it, a SUB gets `-ERR 'maximum subscriptions exceeded'` and
  the connection goes on. nats-server checks it before a duplicate sid and before the subject's validity, and
  sends verbose's +OK only after, so the router, which holds the subscriptions, now answers every SUB: the limit,
  then `Invalid Subject`, then +OK (a duplicate sid still gets its +OK).
- **no_auth_user:** a CONNECT without user, password and token becomes that user (by name, with its password as if
  sent, or as an nkey user without a signature). The first INFO leaves out `auth_required`; the one after the first
  PING has it again, as nats-server's does. A user with a bcrypt password cannot serve, since nats-server compares
  the hash with itself; both servers refuse it.
- **allow_responses** (`true`, or `{max, expires}`; default one response within 2 minutes; negative is no limit):
  without a publish allow list the user may publish only responses. Each message delivered with a reply to such a
  connection grants that reply subject; a publish the lists deny goes to the router, which allows it while the
  grant has uses left and has not expired (each try counts, as in responseAllowed). Grants are pruned past 4,096
  or every second.
- **Not yet:** account-level limits (accounts' `limits`, JWT limits), `max_subscription_tokens`.

What was run, 2026-11-30:
- **Raw sessions against nats-server** for each feature: the third connection with `max_connections: 2`,
  subscriptions at the limit (with a duplicate sid, after UNSUB, an invalid subject, queue groups), no_auth_user
  with and without credentials, and responses once, twice with `max: 2`, after `expires`, with an allow list. With
  the probes' own noise set aside (the first PING's random time), both servers gave the same.
- **A probe mistake:** an early `max`/`expires` session seemed to show nats-server refusing every response; it was
  the probe (a payload length was wrong, and three responders were sharing one request). Taken one at a time, the
  limits behave as the code reads.
- **The `limits` suite,** 7 cases on `conformance/configs/limits.conf`, gave **7 of 7 the same**. **The `responses`
  suite,** 9 cases on `conformance/configs/responses.conf`, gave **9 of 9 the same** once the INFO after the first
  PING kept `auth_required` (the suite found that difference; INFO summaries now show auth_required).
- **Config errors:** 7 invalid configs; 6 gave nats-server's text, and one (`max_connections: "x"`) is a Go panic
  message on nats-server and a plain error here. 6 are unit tests, with the no_auth_user identification.
- **Other suites,** with freshly started servers: core 36, user 12, token 5, perms 12, accounts 8, imports 17,
  nkeys 12, tls 8 and tlsverify 4 are all still the same.
- **Unit tests:** `nats_core` gives 75 passed; `ceesafec test --sweep alloc` gave 0 failures in 3,195 runs.

**Step 7 in three parts.** nats-server always runs a system account, `$SYS`, with about 70 internal
subscriptions and service imports into every account, and /subsz and /accountz count them. So the step is split:
7a the two endpoints for what clients make, 7b config reload, 7c the system account (its requests, events and
internal subscriptions), after which the endpoints' totals can match too.

**Step 7a, /subsz and /accountz.** Read from upstream `server/monitor.go` (Subsz, HandleSubsz, Accountz,
accountInfo, newExtImport).
- **/subsz** (and /subscriptionsz): the sublist stats of all accounts or of `acc`, and with `subs` the
  subscriptions, shadows included (in the exporting account, for a client of the importing one), each with its
  account, subject, queue, sid, delivered count, maximum and cid; filtered by `acc` and by `test` (a literal
  subject they would match), sorted by cid, sid and subject, paged by `offset` and `limit` (1,024). Bad values are
  400s with Go's strconv messages, and a non-literal test is nats-server's error.
- **/accountz:** the account names, or with `acc` an account's details: connections, subscriptions, exports
  (services then streams, with response_type and approved_accounts) and imports (streams with local_subject,
  services with to and local_subject), name_tag and sublist_stats. An unknown account is a 400.
- **Not the same yet:** without `$SYS`, the totals and the `$SYS` imports are missing (7c); without a match cache,
  num_cache, cache_hit_rate and the fanouts are 0.

What was run, 2026-11-30:
- **A comparison script** (Python, kept outside this tree with the phase 1 monitor script) ran the same clients
  on both servers (two accounts with a stream and a service import), set nats-server's `$SYS` entries and internal
  clients aside, and compared. /subsz with no filter, `acc=A`, `acc=B`, `test=foo`, `test=pub.x`, an unknown
  account, a wildcard test (400) and a bad `subs` (400) were **all the same**, including shadow subscriptions,
  delivered counts and an UNSUB maximum. /accountz's list, B's details and an unknown account were the same; A's
  and `$G`'s differ only in the `imports` key, which on nats-server holds only `$SYS` imports.
- **The phase 1 monitor comparison** (/healthz, /varz, /connz) found no problems.
- **All eleven suites** are still the same. **Unit tests:** 76 passed (the /subsz order, filters and paging);
  `ceesafec test --sweep alloc` gave 0 failures in 3,369 runs.

**Step 7b, config reload.** Read from upstream `server/reload.go` (Reload, diffOptions, reloadAuthorization,
clientHasMovedToDifferentAccount), `server/client.go` (processSubsOnConfigReload) and `server/signal.go`.
- **Signals:** the server subscribes to the process's signals (CeeSafe's ProcessSignals): SIGHUP reloads, SIGINT
  and SIGTERM end the server ("[INF] Server Exiting..").
- **The reload** reads the arguments and the config file again, so flags still override the file (nats-server's
  prepareReloadOptions), on a worker thread. It refuses what nats-server refuses, with its message
  (`[ERR] Failed to reload server configuration: config reload not supported for MaxSubs: old=0, new=1`): Host,
  Port, ServerName, HTTPHost, HTTPPort, MaxPending, MaxSubs, and a no_auth_user that is added or changed. It also
  refuses, for now, any change to the accounts, their imports or their exports (nats-server reloads those).
  Everything else applies: auth (users, nkeys, tokens, permissions, accounts' users), the ping settings, the auth
  timeout, max_payload, max_control_line, max_connections, TLS.
- **The settings** a reload changes moved out of the connections' shared state into `Settings`, behind a Mutex
  (only taken to clone or swap an Arc) with a generation counter. New connections use the new settings; existing
  readers take them when the generation moves (max_payload applies to them, as on nats-server); the pinger reads
  them at each ping.
- **Connected clients** are checked by the router, which now keeps each client's CONNECT credentials, as
  reloadAuthorization does: a client whose user or nkey is gone or in another account is closed without a word; one
  that is no longer authorized gets `Authorization Violation`; the others get their user's new permissions (through
  a per-connection permit slot the reader checks with one atomic load per read), and each subscription the new
  permissions refuse is removed with `-ERR 'Permissions Violation for Subscription to "x" (sid "1")'`.
- **A nats-server rule kept:** a client that sent a user name is closed by any reload unless that name is in a
  users list (so, with a single user, every reload closes its clients); a client with a token is not.
- **A fix found on the way:** a connection the router cut off (a slow consumer, and now a reload) ended without its
  reader telling the router, which kept it, and /connz showed it. Every connection now sends Gone when it ends.

What was run, 2026-11-30:
- **Reload sessions** (a probe that starts a server on a config file, connects, rewrites the file and sends SIGHUP),
  12 cases on both servers: auth turned on, a changed password, a removed user, new permissions, a user moved to
  another account, max_payload, a port change under `-p`, max_subscriptions (refused), a new no_auth_user
  (refused), a client with only a name, a single user, a token. **11 were the same**; the permissions case differs
  only in the order of the two removed subscriptions' -ERRs (a Go map's order) and the first PING's time.
- **/connz after a reload** closed one of two clients: it showed 1, then 0 after the other left.
- **All eleven suites** are still the same, and both monitor comparisons. **Unit tests:** 78 passed (flags and
  switches, refusals with nats-server's messages); `ceesafec test --sweep alloc` gave 0 failures in 3,440 runs.

**Step 7c, the system account (first part).** Read from upstream `server/events.go` (initEventTracking,
registerSystemImports, sendAccConnsUpdate, accountConnectEvent, accountDisconnectEvent, userInfoReq, zReq, the
event structs), `server/opts.go` and `server/server.go` (system_account, no_system_account).
- **The account:** `$SYS` always exists (as on nats-server), or the account `system_account` names, which must be
  defined ("error resolving system account: account missing"); `no_system_account` turns it off. /accountz lists it,
  with system_account and is_system.
- **The four services every account imports** from it, so any client can ask about its own account:
  `$SYS.REQ.USER.INFO` (its user, account and permissions, as publicPermissions writes them),
  `$SYS.REQ.ACCOUNT.PING.CONNZ` and `$SYS.REQ.SERVER.PING.CONNZ` (the account's connz), and
  `$SYS.REQ.ACCOUNT.PING.STATZ` (its account_statz). They are real service imports (/accountz shows them), answered
  by the system client's internal subscriptions in the router through the reply mapping of step 3. Other `$SYS`
  requests get no responders from an ordinary account, as on nats-server.
- **Events** for clients of the system account: `$SYS.ACCOUNT.<acc>.CONNECT` (when auth is required, as nats-server
  sends it from isClientAuthorized), `.DISCONNECT` (for every client, with its counts and reason: Client Closed,
  Authentication Failure, Protocol Violation, Slow Consumer, Stale Connection, ...; a refused CONNECT still reports
  its user, name, lang, version and RTT), and both conns updates, `$SYS.SERVER.ACCOUNT.<acc>.CONNS` and
  `$SYS.ACCOUNT.<acc>.SERVER.CONNS`, when a client joins or leaves an account other than `$G`. Events are written
  with an empty reply, so their MSG lines have two spaces before the size, as nats-server's do.
- **The JSON** is encoding/json's: compact, in the structs' field order, with `<`, `>` and `&` escaped. The server
  object has a sequence number per message; ids are nuids.
- **Per-account counters** (what an account's clients sent and received, slow consumers) feed statz and the conns
  events; an account's subscription count includes its service imports, which are subscriptions on nats-server.
- **The cost of four imports in every account:** a publish now checks the subject's first token against its
  account's import subjects before trying them (all the system ones begin with `$SYS`).
- **/connz** has `rtt` now, as Go's time.Duration writes it ("273.333µs"), and leaves out the system client.
- **Differences kept:** the server object has no `feature_flags` (JetStream capabilities this server does not have),
  so each system message is 93 bytes shorter; its version is 2.16.0, as in INFO. nats-server writes some times in its
  local zone; these are UTC. nats-server answers requests from a separate send loop, so its answers can come after
  the PONG that follows the request; nats-ceesafe's come before it.
- **Not yet (7d):** the system user's own requests (`$SYS.REQ.SERVER.PING`, `.VARZ`, `.SUBSZ`, ... and the
  `$SYS.REQ.SERVER.<id>.*` and `$SYS.REQ.ACCOUNT.<acc>.*` ones), the STATSZ heartbeat and the conns heartbeat every
  30 s, auth error events, and the rest of nats-server's internal `$SYS` subscriptions (so /subsz totals still
  differ).

What was run, 2026-11-30:
- **A system-account comparison** (Python, outside this tree) ran the same sessions on both servers, a system user
  subscribed to the events: a user of account A connecting, asking the four services and `$SYS.REQ.SERVER.PING`; a
  `$G` user asking for its user info; a refused login; a protocol error; a client leaving. Every system message was
  compared as JSON, with what differs between any two servers set aside (ids, times, sequence numbers, ports, client
  ids, RTTs, the version, and byte counts, which differ by the feature_flags). With freshly started servers, **15 of
  15 messages were the same**, in the same order. Two runs against one long-running nats-server first differed in
  the account counters, which had kept counting; the comparison restarts both servers.
- **A probe mistake:** the first runs reused one sid for every request's inbox, so later ones had no subscriber.
- **All eleven suites,** both monitor comparisons (now with the `$SYS` imports in /accountz on both sides, A's and
  `$G`'s details are the same too) and **unit tests:** 82 passed (Go's durations, JSON escaping, user info
  permissions, the system account set-up and its error); `ceesafec test --sweep alloc` gave 0 failures in 3,531
  runs.

**Step 7d, the system user's requests and the system account's timers.** Read from upstream `server/events.go`
(initEventTracking's handlers, zReq, statszReq, sendStatsz, heartbeatStatsz, accConnsUpdate, sendAuthErrorEvent,
EventFilterOptions).
- **Server requests,** as `$SYS.REQ.SERVER.PING.<kind>` (every server answers) and `$SYS.REQ.SERVER.<id>.<kind>`:
  STATSZ (also plain `$SYS.REQ.SERVER.PING`), VARZ, CONNZ, SUBSZ, HEALTHZ, IDZ, ACCOUNTZ, and ROUTEZ, GATEWAYZ,
  LEAFZ and JSZ, which answer as nats-server does without routes, gateways, leaf nodes or JetStream. The data is
  what the HTTP endpoints give, compact.
- **Account requests,** `$SYS.REQ.ACCOUNT.<acc>.<kind>`: SUBSZ, CONNZ, INFO, STATZ, CONNS, LEAFZ and JSZ (an
  error, "jetstream not enabled"), and `$SYS.REQ.ACCOUNT.PING.STATZ` for every account with clients (or all, with
  include_unused). An account with no clients gets nats-server's empty connz (no server_id, null connections); an
  unknown one an error for INFO.
- **Options** in the request's JSON: the filter (server_name, host, cluster, domain, tags: a request for another
  server gets no answer), CONNZ's acc, SUBSZ's subscriptions, account, test, offset and limit, ACCOUNTZ's account,
  STATZ's accounts and include_unused. A body that is not JSON gets a 400 error.
- **The wire, as nats-server writes it:** answers that go straight to a system user have an empty reply (two
  spaces before the size); answers that go back through an import, and the system user's own user info, have
  none.
- **Timers:** a tick every 250 ms drives the statsz heartbeat on `$SYS.SERVER.<id>.STATSZ` (first after 250 ms,
  doubling to every 10 s, at most one a second, and only when someone listens) and each account's conns update
  every 30 s while it has clients (the system account's too).
- **Auth errors:** a refused login also sends `$SYS.SERVER.<id>.CLIENT.AUTH.ERR`.
- **Counts as nats-server keeps them:** the system client's own messages are not client traffic, and a service
  import counts as a subscription of its account (in /subsz, /accountz and statsz); /subsz lists the imports'
  subscriptions, with their request counts.
- **Differences kept:** statsz has no mem, cpu or gomaxprocs and VARZ nats-server's extra fields (this server cannot
  read its memory or CPU, and has no cluster, gateway, leaf node, MQTT, WebSocket or JetStream); totals still leave
  out nats-server's ~60 other internal `$SYS` subscriptions; no match cache; Go's JSON error text; account and
  import lists in config order (nats-server's come from maps). EXPVARZ, IPQUEUESZ, RAFTZ, PROFILEZ, RELOAD, KICK,
  LDM, CLAIMS.UPDATE and NSUBS are not answered.

What was run, 2026-11-30:
- **A second system comparison** (Python, outside this tree): a system user sent 32 requests (every kind above,
  by PING and by server id, with options, a filter for another server, and a body that is not JSON) on both
  servers, and a refused login was watched for its auth error event. Compared strictly, 20 of 33 answers were the
  same; compared with the counts that include nats-server's own internal subscriptions set aside, lists sorted, and
  only the fields both write, **all but 4 were the same**, and those 4 are the kept differences (no match cache,
  the error text, and each server's own HTTP port in VARZ).
- **Bugs this comparison found and fixed:** the system client's messages were counted as client traffic; /accountz
  wrote `share: false` for the user info import; service imports were neither counted nor listed as subscriptions;
  answers to a system user had one space where nats-server writes two (and the reverse for its user info).
- **A mistake in the comparison:** the first version's direct `$SYS.REQ.SERVER.<id>` subjects named no server, so
  neither answered; it now takes the id from IDZ.
- **Heartbeats** watched for 35 s on both servers: statsz every +2, +4, +8, +10 s on both (the first ones a few
  hundred ms apart), and both accounts' conns updates at 30 s once the system account's was added.
- **The first system comparison** (15 messages) is still 15 of 15. **All eleven suites,** both monitor comparisons
  and **unit tests** (82) pass; `ceesafec test --sweep alloc` gave 0 failures in 3,531 runs.

**Step 8a, operator mode with the MEMORY resolver.** Accounts and users from JWTs, as nats-server's opts.go
(operator, resolver, resolver_preload), server.go (configureResolver) and auth.go (the JWT part of
processClientOrLeafAuthentication) trust them:
- **JWTs** (`jwt.cee`): header, claims and an Ed25519 signature over `header.payload`; typ JWT, alg ed25519-nkey or
  ed25519, `nats.version` 2; users issued by account keys (A), accounts and operators by operator keys (O).
- **Config:** `operator` (a JWT, or a file holding one), `resolver: MEMORY` and `resolver_preload`. Each preloaded
  account must be signed by the operator or one of its signing keys ("invalid account JWT"). nats-server's errors
  for users or accounts configured directly, and for a missing operator file. Accounts are named by their keys, with
  the JWT's name as name tag; `system_account` names one of them.
- **Logins:** every INFO has a nonce. A user sends its JWT and its signature of the nonce (none for a bearer token,
  unless the account disallows bearer). The JWT must be issued by its account or one of the account's signing keys
  (then naming it as `issuer_account`), be within its times and not revoked, and the account not expired.
  Permissions come from the JWT, else the account's default permissions; subs and payload are the lower of the
  user's and the account's limits.
- **Events:** the client object adds `jwt` and `issuer_key`; `name_tag`, statz `name` and user info's
  `account_name` use the account's name tag. A denied publish is counted as received, as nats-server counts it; a
  read error closes with "Read Error". Events are sent when the batch they come from is done, as nats-server's
  internalSendLoop sends them, so a system user's SUB in the same read as its CONNECT sees its own connect event.
- **Fails closed, for 8b:** account JWTs with imports or exports are refused when the config is read; users issued
  by a scoped signing key, or limited to source networks, times or connection types, are refused; only MEMORY.
- **Allocation failures fail closed:** a JWT's lists and the settings' copies of keys and revocations are all or an
  error, and a permissions copy that fails allows nothing (before, a failed copy could drop a deny entry).

What was run, 2026-11-30:
- **JWTs made by Go** (jwt/v2 v2.8.3, nkeys v0.4.17; the program stays outside this tree): an operator, accounts
  A, B and SYS, a signing key of A, and nine users (permissions, bearer, expired, not yet valid, limits, signed by
  the signing key, of B, of SYS). `tests/fixtures/` and `conformance/configs/` hold them.
- **Suite `operator`** (14 cases) against nats-server 4d4596372: the same. A Go probe (outside this tree) ran the
  same logins with a system user watching: its sessions are the same, and its 12 events are the same once ids,
  times and RTTs are set aside. **Bugs this found and fixed:** the settings copy left out the operator; the connect
  event came before a system user's SUB was in place; a denied publish was not counted; a reset was "Client Closed".
- **All twelve suites,** both system comparisons (15 of 15; all but the same 4 of 33) and **unit tests** (88,
  among them `jwt_tests` and `operator_tests`) pass; `ceesafec test --sweep alloc` gave 0 failures in 4,576 runs,
  after it found the parallel account lists going out of step when a push failed.
- **Not compared yet:** `$SYS.REQ.USER.INFO` for a JWT user.

**Step 8b, account JWT exports and imports.** As nats-server's accounts.go (updateAccountClaimsWithRefresh,
checkStreamExportApproved, checkServiceExportApproved, checkAuth, checkActivation) and jwt/v2's validation have them
(`account_links.cee`):
- **Invalid accounts:** an account JWT with a blocking issue (jwt's AccountClaims.Validate: bad or overlapping
  exports, bad imports or activation tokens, more imports or exports than its limits allow, wildcard exports it may
  not have, bad default permissions or signing keys), or that is not the preloaded key's, is unusable: its users are
  refused, and nothing imports from it, as nats-server's lookup fails. What does not decode (an unknown import or
  export type, a field of the wrong JSON kind) is the config's error, "invalid account JWT", as for resolver_preload.
- **Exports** are public, or name the importer's key at `account_token_position`, or need an activation token: a
  JWT the exporter (or a signing key naming it as issuer_account) issued to the importing account for the subject,
  within its times and not revoked by the export's `revocations`.
- **Imports:** a stream import maps to its `local_subject`, or takes its deprecated `to` as a prefix; a service
  import publishes on its `local_subject` (else its subject) and reaches the export's subject. One that is not
  authorized, or whose subjects do not map, is left out, as nats-server logs it and goes on.
- **Expiry:** an import from an activation token ends when the token expires. A client is disconnected when its
  user JWT expires (`User Authentication Expired`) or its account's does (`Account Authentication Expired`), closed
  as "Authentication Expired" (step 8a had left this out).
- **Refused, as not supported yet (the config fails):** subject mappings, external authorization, message tracing,
  latency tracking, and `$n` references in an import's local subject.
- **Differences kept:** imports are resolved when the config is read, where nats-server resolves an account's when it
  is first used (the same for a MEMORY resolver, but for time checks of an account that becomes valid later);
  imports are not chained (one hop, as in step 3); /accountz lists JWT exports without their token settings.

What was run, 2026-11-30:
- **An oracle for validation** (Go, outside this tree): 35 account `nats` objects through jwt/v2 v2.8.3's decoding
  and AccountClaims.Validate, and 12 subject pairs through IsContainedIn (`tests/fixtures/account_checks.txt`);
  `links_tests` gives the same verdict for all 47.
- **Suite `links`** (12 cases; JWTs from a Go program outside this tree: an exporter, two importers and an account
  made unusable by another account's activation token) against nats-server 4d4596372: the same. Before it could
  pass, the comparison taught two things about nats-server: an account with a blocking issue is refused whole, and
  Go's encoder sets an activation's `iat` to now, so a revocation must be dated later to revoke it.
- **Expiry, live** (JWTs made a few seconds before the run): a user JWT and an account JWT expiring; both servers
  sent the same error at the same second and closed.
- **All thirteen suites,** the operator probe (sessions and its 12 events), both system comparisons (15 of 15; all
  but the same 4 of 33) and **unit tests** (93) pass; `ceesafec test --sweep alloc` gave 0 failures in 5,029 runs,
  after it found the account lists one apart when the default `$G` could not be added. The `user` suite once
  differed in one case and was the same in three reruns (it checks bcrypt passwords; not investigated further).

**Step 8c, scoped signing keys.** An account's signing key with a `user_scope` template, as nats-server applies it
(auth.go: processClientOrLeafAuthentication, processUserPermissionsTemplate; jwt/v2's UserScope), in `scopes.cee`:
- **A scoped user** must set no permissions or limits of its own (ValidateScopedSigner, Go's DeepEqual with the
  zero value: a list that is there, even empty, counts), and gets the template's permissions, limits, bearer
  setting, connection types and proxy requirement.
- **Templates:** `{{name()}}`, `{{subject()}}`, `{{account-name()}}`, `{{account-subject()}}`, `{{tag(x)}}` and
  `{{account-tag(x)}}`, every combination of the tags' values (at most 4,096 subjects a list). An undefined
  operation refuses the user; so does a subject that is not valid, or a missing tag, in a deny list. In an allow
  list they are left out, and an allow list that is left empty adds `>` to the deny list.
- **A scope's key must be an account key** (UserScope.Validate), else the account is invalid; a signing key object
  of another kind does not decode ("invalid account JWT").
- **Also, for every JWT user:** `allowed_connection_types` now allows this server's clients when it lists STANDARD
  (step 8a refused any list), and `proxy_required` refuses the user, as this server has no trusted proxies (step 8a
  ignored it: it failed open). `src` and `times` are still refused.

What was run, 2026-11-30:
- **An oracle for templates:** nats-server 4d4596372's processUserPermissionsTemplate and IsValidSubject, copied
  into a Go program outside this tree, on 17 templates (`tests/fixtures/templates.txt`); `scopes_tests` gives the
  same lists, or the same refusal, for all 17. It showed that a `>` already in the deny list is not added twice.
- **Suite `scoped`** (12 cases: a templated user's publish and subscribe subjects, deny list, subscription and
  payload limits, a scoped user with permissions of its own, a bearer template, an undefined operation, missing
  tags in a deny and an allow list, a user that requires a proxy, verbose) against nats-server: the same.
- **All fourteen suites,** both system comparisons and **unit tests** (96) pass; `ceesafec test --sweep alloc`
  gave 0 failures in 5,285 runs. Seen while running them: the operator probe's disconnect reason for a user it
  leaves open differs one run in four (whether the server's first PING, 2 s plus jitter, arrives before the probe
  exits, which makes the close a reset), on either server.
- **Two faults in the `links` suite, not the server** (7 of 20 runs differed, found by running it in a loop): its
  longest case lasted about 2 s, so the server's first PING (2 s after CONNECT plus up to a fifth at random) fell
  in one server's transcript or the other's by chance; and nats-server delivers one message's two stream imports
  in either order (3 one way, 7 the other in 10 runs; this server always the same). The harness now leaves the
  server's PINGs out of transcripts (ping timing is compared on its own, in phase 1), the long case is split in
  two (13 cases), and the two imports deliver to different connections. 12 looped runs and two full runs: the
  same.

**Step 8d, the directory resolver, as read at start.** `resolver: { type: full, dir: ... }`, as opts.go parses it
and DirAccResolver and DirJWTStore keep it:
- **Config:** `type` FULL (or MEM/MEMORY), `dir`, `allow_delete`, `hard_delete`, `limit`, `interval`, `timeout`
  (`resolver`, `account_resolver` or `accounts_resolver`), with nats-server's errors: no dir, a dir that is not a
  directory, FULL with ttl, hard_delete without allow_delete, a bad duration, an unknown type or string, a value of
  the wrong type. CACHE and URL resolvers are refused as not supported yet.
- **Operator checks** (validateTrustedOperators), several of them missing until now: the operator JWT's
  `system_account` is used when the config names none, and the two must agree; a directory resolver needs a system
  account; `assert_server_version` is checked against this server's; `strict_signing_key_usage` stops the
  operator's own key from signing accounts (step 8a trusted it: it failed open).
- **The store:** the directory is made if missing; each preload is saved unless the JWT there was issued later (or
  in the same second and sorts after it), or a `.deleted` tombstone covers it (saveIfNewer). The accounts are then
  the `<key>.jwt` files, in name order. A file that does not decode, is not trusted, or uses what this server does not
  support makes no account, where a bad preload fails the config.
- **Requests** on the system account: `$SYS.REQ.ACCOUNT.<key>.CLAIMS.LOOKUP` answers with the file as stored (an
  empty message when there is none, nothing for a key that is not one), and `$SYS.REQ.CLAIMS.LIST` with the stored
  keys.
- **A user of an account with no JWT here** is refused only after the resolver's fetch `timeout` (1.9 s by
  default), as nats-server first asks other servers for the account.
- **Base64 in JWTs skips line breaks,** as Go's decoder does: a JWT file that ends with a newline decodes.
- **Not yet (8e):** CLAIMS.UPDATE and CLAIMS.DELETE, which change accounts while the server runs; the PACK sync
  between servers (no clustering). **Kept difference:** nats-server sends a system answer after the PONG of the read
  that asked for it, from its internal send loop; this server sends it before.

What was run, 2026-11-30:
- **The `links` suite from a directory** (`configs/dir.conf`, the same JWTs as files): the same as nats-server.
- **Comparisons with nats-server** (Go clients outside this tree): CLAIMS.LIST and CLAIMS.LOOKUP (stored, unknown,
  malformed key), the same once ordering and the `server` object are set aside; preloads into an empty directory and
  next to a newer JWT, the same files byte for byte, and the newer account in use; a login to an account with no
  JWT, refused at 1.9 s by both; and 10 config errors, the same messages.
- **Unit tests** (101, `resolver_tests` among them) pass; `ceesafec test --sweep alloc` gave 0 failures in 6,116
  runs. The sweep's first run left 671 temporary directories behind (a run it ends early never cleans up); the
  tests now use fixed directories under `out/`, emptied as they start.
- **The first system comparison** differed once in looped runs (12 of 15): within one step, nats-server sent an
  account's CONNS update and a client's DISCONNECT event in either order (they go out by different paths; six runs
  of each server alone showed one order each time, so the race is rare). The comparison (outside this tree) now
  sorts each step's messages; six looped runs: 15 of 15. The operator probe: six looped runs, the same.
- **Found on the way, in the harness:** step 8c's split case had put its suite number at the end of the list, so
  for one run of suites the last `links` case ran as a `scoped` one and the reverse. The harness now refuses a case
  whose name does not begin with its suite's.

**Step 8e, claims updates and deletes while the server runs.** The directory resolver's requests on the system
account (DirAccResolver.Start, handleDeleteRequest, updateAccountClaimsWithRefresh):
- **Updates:** `$SYS.REQ.ACCOUNT.<key>.CLAIMS.UPDATE`, the older `$SYS.ACCOUNT.<key>.CLAIMS.UPDATE`, and
  `$SYS.REQ.CLAIMS.UPDATE` (the key from the JWT). Checked as nats-server checks them (decodes, no blocking issue,
  the subject's key, a signing key when the operator is strict), then saved: a JWT that a tombstone covers is refused,
  the same one again changes nothing, a new account over `limit` is refused; any other is stored, older or not.
- **Deletes:** `$SYS.REQ.CLAIMS.DELETE`, the operator's self-signed request naming accounts: refused unless
  `allow_delete`, not self-signed, not by the operator (or its signing keys), a list that is not one, or the system
  account. Each account's JWT is removed, with a tombstone unless `hard_delete`; its clients end with `Account
  Authentication Expired`, and its users are refused from then on.
- **Answers:** ServerAPIClaimUpdateResponse, `data` (code 200, the message) or `error` (code 500, "message -
  reason"), as a system message to the reply subject, after the change is in force.
- **The accounts change in place:** the control task (which owns the options; it also handles the signals) builds the
  accounts again from the store, each where it was, new ones after them, a deleted one as an account no one can use;
  new connections get the new settings, and the router grows its per-account state, replaces the imports and makes
  every subscription's shadows again. Then each client of a changed account, oldest first, as nats-server treats it:
  over the account's connection limit, `maximum account active connections exceeded`; a bearer token the account now
  disallows, `Authorization Violation`; revoked, `User Authentication Revoked`; its signing key gone or its scope
  changed, closed without a word; the others get their permissions again (the account's default permissions, with
  the subscriptions they no longer allow ended).
- **Fails open, fixed:** an account JWT's connection limit (`conn`) was read in step 8a but never applied: a
  connection over it is now refused with `maximum account active connections exceeded`. Step 8d's tombstone check
  verified a signature, which tombstones do not have, so a real tombstone never counted.
- **Not done:** MEMORY resolver updates (nats-server applies them to accounts already looked up); a connected
  client's payload and subscription limits after an update (applyAccountLimits, with an INFO for a new max_payload);
  a changed account expiry for connected clients; /accountz and /varz learning of new accounts; the PACK sync between
  servers (no clustering). **Kept differences:** the reason of a JWT that does not decode, and the list of jwt's
  validation issues, are worded by Go's libraries, which this server does not copy (the harness sets them aside); a
  tombstone keeps only the account's key and the delete's time (nats-server keeps the deleted JWT's claims too).

What was run, 2026-11-30:
- **Suite `updates`** (14 cases, run in order on one store, each server starting from a fresh copy of
  `configs/updates_jwt`; JWTs from a Go program outside this tree): the connection limit, a revocation, a lower
  limit, bearer tokens disallowed, a signing key removed, a scope changed, default permissions, a new account, update
  errors, a lookup after updates, a delete and the user refused after it, an older JWT stored over a newer one, and
  four delete requests that fail. The same as nats-server in 15 looped runs (10 before the delete errors were added,
  5 after). The harness gained `<LEN:n>`, and sets aside each server's own `server` object in system answers.
- **Unit tests** (104, `claims_tests` among them: saves, limits, unsigned tombstones, deletes) pass;
  `ceesafec test --sweep alloc` gave 0 failures in 6,678 runs.

### Phase 2: where it stands (2026-11-30)

All eight steps are done: users lists with permissions, accounts, imports and exports, nkeys, TLS, the limits and
allow_responses, config reload and the system account with its events and requests, and operator mode (JWTs, the
MEMORY and directory resolvers, account links, scoped signing keys, claims updates and deletes).

**Done when** (set now, as for phase 1):
1. **An unchanged client uses each feature, and both servers answer it the same.** nats.go v1.55.0, through its own
   options (`UserInfo`, `Nkey`, `RootCAs` and `ClientCert`, `UserJWTAndSeed` and `UserJWT`, requests to the system
   account as `nsc push` and `nsc delete` make them), in 10 scenarios: users with permissions, imports between
   accounts, nkeys, TLS with client certificates, allow_responses and no_auth_user, max_connections and
   max_subscriptions, operator mode, account JWT links, scoped signing keys, and an account pushed then deleted
   while the server runs. All 10 gave the same lines from nats-server and nats-ceesafe (the program is outside this
   tree, as the comparison scripts are). The `nats` CLI and `nsc` were not tried; neither is installed here.
2. **The conformance suite gives the same transcripts against both servers:** 15 suites (core, user, token, perms,
   accounts, imports, nkeys, tls, tlsverify, limits, responses, operator, links, scoped, updates, and links again
   from a directory resolver), every case the same, in looped runs.
3. **The system account's messages compare with nats-server's:** 15 of 15 events; 33 answers, all but the 4 kept
   differences.

Still open from phase 2 (none of them blocks phase 3; the ones that matter to security fail closed):
- **Refused as not supported yet:** subject mappings (config and JWT), external authorization (auth callout),
  message tracing, latency tracking, `$n` references in import subjects, the CACHE and URL resolvers, and users with
  `src` or `times` restrictions.
- **Not followed:** chained imports (one hop only).
- **After a claims update:** a connected client's payload and subscription limits and a changed account expiry stay
  as they were; /accountz and /varz do not learn of new accounts; MEMORY resolver updates are not answered.
- **Kept differences:** the match cache; Go's error wording (JSON decoding, jwt's validation lists); statsz's memory
  and CPU; a system answer sent before the PONG of the read that asked for it, where nats-server's comes after.

## Phase 3: clustering

The plan, in dependency order. Each step is checked with **mixed clusters**: nats-ceesafe nodes joined to
nats-server 4d4596372 nodes, with clients on each node, compared with the same clients on an all-nats-server
cluster. The route protocol is shared, so a mixed cluster is the oracle: nats-server checks our side of every route.

| Step | State | Where |
|---|---|---|
| 1. Routes as a server before 2.10 speaks them: the `cluster` block (listen, name, seed routes, route authorization), INFO and CONNECT, RS+ and RS- with accounts and queue weights, RMSG and HMSG, one hop (a routed message is not routed again), duplicate routes, implicit routes from gossip, and the cluster's client URLs in INFO | **done** 2026-11-30 (1a, 1b) | 1a: `nats_core/src/route.cee` (protocol), `routes.cee` (connections), `router.cee` (interest, route targets), `options.cee`, `cli.cee`; suites `routes`, `routes_imports`. 1b: `routes.cee` (gossip, duplicates, pings), `server.cee` (ClusterState, async INFO); suite `gossip` |
| 2. Route pooling and per-account routes (`pool_size`, `accounts`), as 2.10 and later speak them | **done** 2026-11-30 | `route.cee` (pool fields in INFO, account routes' parsing), `routes.cee` (pool keys, the solicitor's extra connections), `router.cee` (`carries`, `routePoolIdx`), `options.cee`; config `pinned.conf` |
| 3. Route compression (s2), which needs an s2 codec in CeeSafe | **done** 2026-11-30 | `nats_core/src/s2.cee` (the codec), `route.cee` (modes, negotiation rules), `routes.cee` (the switch, `RouteIn`, `routeWriter`), `options.cee` (`compression`); tests `s2_tests`, `compression_tests` |
| 4. Route TLS and route permissions (import and export) | **done** 2026-11-30 | `secure.cee` (`RouteTls`), `routes.cee` (`RouteWire`, `routeTasks`, the TLS pump), `router.cee` (`canImport`, `canExport`), `options.cee`, `route.cee` (INFO); tests `cluster_tests`; suite `routes_perms`; certificates `conformance/configs/certs` |
| 5. The system account across the cluster: remote servers' events, statsz and requests answered by every server | **done** 2026-12-01 | `router.cee` (`remoteEvent`, `remoteCount`, `connsRequest`, `shutdownEvent`, `Cmd.Shutdown`), `server.cee` (`announceShutdown`), `system.cee` (`cluster` in the server object) |
| 6. Leaf nodes: the hub, the leaf, TLS, credentials, deny lists, and clusters on both sides | **done** 2026-12-01 (6a to 6d) | `leafs.cee` (options, both sides' connections), `router.cee` (smap, origins, `$LDS`), `route.cee` (LS+, LS-, LMSG), `nkeys.cee` (seeds); suites `leaf`, `leaf_accounts`, `leaf_cluster`, `leaf_deny`, `leaf_clusters` |
| 7. Gateways: both connections of a pair, interest-only mode, queue groups across clusters, `_GR_` replies, clusters behind gateways, implicit gateways and gossip, TLS | **done** 2026-12-01 (7a, 7b) | `gateways.cee` (options, hashes, both sides' connections), `router.cee` (`gatewayUp`, `gwInterest`, reply mapping), `options.cee`, `cli.cee` (`validateLinks`), `routes.cee` (gateway URLs and gossip over routes); suites `gateway`, `gateway_clusters` |

Step 1 relies on nats-server's compatibility with older servers: a peer whose INFO advertises no route pool size
and no compression gets one plain route, so a pre-2.10 route is the smallest route nats-server accepts.

**Step 1, what nats-server does on a route** (recorded 2026-11-30 by playing a pre-2.10 route by hand against
nats-server 4d4596372; the script stays outside this tree):
- **Handshake:** the accepting server sends its route INFO first (`cluster`, `connect_urls`, and for 2.10 peers
  `route_pool_size`, `compression`, `lnoc`, `lnocu`, `ln`). The soliciting server answers CONNECT (`name` is its
  server id, `cluster`, `headers`, credentials from the route URL), then its own INFO.
- **Interest:** once registered, each side sends RS+ for all its interest, the system account's internal
  subscriptions included (`RS+ $SYS $SYS.REQ.SERVER.PING`, ...). A subject is sent once however many local
  subscribers it has, and RS- when the last one leaves. A queue group's RS+ carries a weight, its local member count,
  sent again as it changes (`RS+ $G work q1 1`, then `RS+ $G work q1 2`).
- **Messages:** `RMSG <account> <subject> [reply] <size>`, and `HMSG <account> <subject> [reply] <header size>
  <size>`. When queue groups were chosen for that route, the reply is marked: `RMSG acc subject + reply q1 q2 size`,
  or `RMSG acc subject | q1 size` without a reply. A routed message reaches local plain subscriptions and members of
  the queue groups it names, and is not routed again.
- **Queue selection** (processMsgResults): a local publish picks one member at random among the group's local
  members and its route entries (a route entry weighs its queue weight); a route picked gets the message with the
  group named.
- **Clients:** their INFO gains `cluster` and `connect_urls` (every node's client URL).

Step 1 is split: **1a**, route connections, the handshake, interest and messages both ways; **1b**, gossip and
implicit routes, reconnects, duplicate routes, and the async INFO to clients when the cluster's URLs change.

**Step 1a, routes.** What a two-node cluster needs, as a server before 2.10 speaks it:
- **Config:** the `cluster` block's `name`, `listen` (or `host` and `port`), `routes`, `authorization` (one user and
  password, plain or bcrypt; users lists and tokens refused as nats-server refuses them), `no_advertise`; and the
  flags `--cluster`, `--routes` and `--cluster_name`. `pool_size` must be -1 and `compression` off; route `tls`,
  `permissions` and pinned `accounts` are refused as not supported yet; the other keys are accepted.
- **Connections** (`routes.cee`): accepted on the cluster port, or solicited to each configured route and again a
  second after one ends; the handshake as recorded above, CONNECT's credentials checked; a route to this server
  itself stops being solicited, a route to another cluster ends. PINGs are answered.
- **Interest** (`router.cee`): a count per account and subject (and queue), changed by clients' subscriptions,
  stream imports' shadows, the system account's internal subscriptions and an account's service reply prefix
  (`_R_.xxxxxx.>`, as nats-server's createRespWildcard), but not service imports' subjects (nats-server subscribes
  those with noForward). RS+ on a subject's first listener, RS- on its last, a queue group's RS+ again at each
  weight; every count to a route that registers. A route's RS+ and RS- become its subscriptions in the account.
- **Messages:** a publish sends one RMSG or HMSG to each route with interest, with the queue groups picked for it
  (weighted by the route's queue weight); a routed message goes through the same path (imports, system answers) but
  reaches only local subscribers and the queue groups it names. Clients' INFO gains `cluster`, `cluster_dynamic`
  when the name was made up, and `connect_urls` (this server's first, then the routes').

What was run, 2026-11-30:
- **Suites `routes`** (13 cases: messages, replies, headers, wildcards, one copy per subscriber, unsubscribes and
  maximums, request and reply, no responders, queue groups on both nodes and on one, plain and queue subscribers,
  echo) and **`routes_imports`** (4: accounts kept apart, a stream import, a service import with its responder or
  its requester on the other node), comparing a two-node nats-server cluster with a mixed one, three ways: nats-ceesafe
  soliciting the route, nats-ceesafe accepting it, and both nodes nats-ceesafe. The same, in 4 looped runs of each
  (24 runs). The harness takes each side's nodes as a port list, and `<NODE:k>` picks a connection's node.
- **Found by comparing:** advertising service imports' subjects made nats-server route the original request too, so
  the responder got it twice; nats-server does not advertise them.
- **Unit tests** (108, `route_tests` among them) pass; `ceesafec test --sweep alloc` gave 0 failures in 6,755 runs;
  all earlier suites, the updates suite, the nats.go checks and the system comparisons are unchanged.

**Step 1b, the cluster around the routes.**
- **Gossip:** a route that registers has its server's INFO forwarded to the other routes, with an `ip`
  (`nats-route://host:port/`) for reaching it (forwardNewRouteInfoToKnownServers); a forwarded INFO for a server
  this one has no route to, that is not a configured route and not itself, starts an implicit route, tried three
  times and not solicited again once it ends (processImplicitRoute).
- **Duplicates:** a second route to a server is closed before it registers (addRoute); a configured route is not
  dialed while a route to the server it reached last is up, so two servers that list each other settle on one.
- **Clients:** `connect_urls` appears once a route has added URLs (a single node's INFO has none), and every
  connected client of protocol 1 gets an async INFO when the list changes (sendAsyncInfoToClients); `cluster_dynamic`
  is a route's field only.
- **Names:** a made-up cluster name takes a named peer's, or a made-up one that sorts after it, from the peer's
  CONNECT or INFO; another cluster's is refused (`Rejecting connection, cluster name "X" does not match "Y"`).
- **Pings:** a route is pinged every two minutes, and ends with two PINGs unanswered.
- **Seen and kept:** nats-server asks a peer without pools for a dedicated `$SYS` route once, is refused, and does
  not ask again; this server closes that second connection as a duplicate.

What was run, 2026-11-30:
- **Suite `gossip`** (5 cases) on three-node clusters whose nodes 1 and 2 only know node 0, so their route is
  gossip's: nats-ceesafe as node 1, as node 0, and as every node; the same as nats-server's cluster.
- **The `routes` suite with nodes that list each other** (nats-ceesafe with nats-server, and two nats-ceesafe): the
  same, with no message delivered twice; over ten seconds nats-server's log showed three route connections and no
  churn.
- **Clients' INFO compared with nats-server's** (Python, outside this tree): a single node's INFO, the async INFO on
  a node joining and leaving, none for a protocol 0 client, a new client's; and a node without a cluster name
  joining a named cluster, which first differed (this server took names only from INFO; nats-server takes them from
  CONNECT, and adopts after one refused round) and now matches.
- **Unit tests** (110) pass; `ceesafec test --sweep alloc` gave 0 failures in 6,802 runs.

**Step 2, pools and account routes** (recorded 2026-11-30 by playing a pooled peer by hand against nats-server
4d4596372):
- **Pools:** a server with `route_pool_size` N > 0 in its INFO opens N connections to each peer, `route_pool_idx`
  0 to N-1; the soliciting server dials them all (solicitRoutes, startNewRoute). Each account's interest and
  messages go only over connection `fnv32a(name) % N` (computeRoutePoolIdx): with N = 3, A and B on 0, CC and `$G`
  on 2, none on 1. A peer without a pool still gets one route for every account; a peer with another size is not
  pooled with.
- **Account routes:** every account in `cluster { accounts: [...] }`, and the system account whenever there is a
  pool, gets a connection of its own (`route_account` in the soliciting side's INFO). On it RS+, RS-, RMSG and HMSG
  leave the account out (`RS+ $SYS.SERVER.*.SHUTDOWN`); the account is not on any pool connection. A server
  without a pool answers a request for one with `-ERR 'Not possible to have a dedicated route for account ...'`.
- **Gossip and URLs:** a forwarded INFO goes once to each other server, on its lowest pool connection, never an
  account route (forEachRemote); only the first connection's INFO is gossiped and counted for client URLs.
- **The handshake** stops parsing at the peer's INFO, since what follows it is read differently on an account route.
- **Config:** `pool_size` (0 means 3, below 0 none) and `accounts` (a duplicate is nats-server's error); our default
  is nats-server's, a pool of 3, so every route suite now runs pooled.

What was run, 2026-11-30:
- **nats-server's log** for a two-node mixed cluster, each side soliciting: four connections (three pooled, one
  `$SYS`), none closed before shutdown, no duplicates. First found: our accepting side read the `$SYS` route's RS+
  lines before its INFO said it was an account route, and our gossip went down account routes, so nats-server saw a
  route to itself; both fixed.
- **Suites** `routes` and `routes_imports`, in the five arrangements (mixed, solicit, both, mutual, mutualboth), and
  `routes_imports` again with account A pinned (`configs/pinned.conf`); `gossip` in its three arrangements: the
  same as nats-server's clusters.
- **Unit tests** (112: `poolIndexesAreNatsServers`, `accountRoutesLeaveTheAccountOut`) pass; `ceesafec test --sweep alloc` gave 0 failures in 6,821 runs; every earlier suite is unchanged.

**Step 3, compression** (recorded 2026-11-30 from nats-server 4d4596372's route.go, server.go and client.go, and
github.com/klauspost/compress/s2 v1.20.4, the version its go.mod names):
- **The codec** (`s2.cee`): S2 streams are Snappy's framing (a type byte, a 24-bit length, a body) with S2's blocks:
  a stream identifier (`S2sTwO`, or Snappy's `sNaPpY`), data chunks with the masked CRC-32C of their uncompressed
  bytes (std's `Crc32c`), skippable chunks 0x80 to 0xFE passed over, 0x02 to 0x7F refused. A block is a varint
  length and literals and copies; S2 adds the repeat (a one-byte copy with offset 0). The reader takes a stream in
  any pieces and checks every bound, the declared length and the checksum (4 MiB blocks at most, 64 KiB in a Snappy
  stream). The writer does as nats-server's on each flush (`Reset`, `Write`, `Close`): an identifier, then 1 MiB
  blocks, compressed by one greedy matcher (with repeats for long matches) where that saves a 32nd, else stored.
  nats-server's levels (fast, better, best) differ only in how hard s2 looks for matches; this writer has the one.
- **Negotiation** (negotiateRouteCompression, selectCompressionMode): each side's INFO names its mode
  (`compression`: off, accept, s2_auto, s2_fast, s2_better, s2_best; none from a server before 2.10). accept and
  accept, or off on either side, is no compression; accept takes the other's level (fast for s2_auto); otherwise each
  side writes at its own level. s2_auto picks a level by round trip (thresholds 10, 50, 100 and 250 ms: uncompressed,
  fast, better, best), first from the time since the connection began, then from each PING's PONG.
- **The switch:** the soliciting server answers the first INFO with CONNECT and an INFO naming the settled mode, the
  last plain bytes it sends; it then reads and writes S2, reads the other side's second INFO and sends its INFO again.
  The accepting server switches after that first INFO from the solicitor, answers with its INFO compressed, and goes
  by the solicitor's second INFO. The parser stops at each INFO during the handshake, so what follows one is handed to
  the decoder.
- **Config:** `compression` as a mode, a boolean (true is s2_fast) or `{mode, rtt_thresholds}`, normalised and
  refused with nats-server's messages; the default is accept, as nats-server's.

What was run, 2026-11-30:
- **The codec against s2 itself** (a Go program outside this tree): its streams of six inputs at its four levels
  (`tests/fixtures/s2_streams.txt`) decode here whole and seven bytes at a time; this codec's streams of the same
  inputs decode with s2's reader to the same bytes and CRC-32. Changed bytes, a missing identifier and a reserved
  chunk are refused; padding split across reads is skipped.
- **Negotiation in mixed pairs** (nats-server's `/routez`): nine pairs of modes (fast/accept, accept/fast,
  accept/accept, better/best, off/fast, fast/off, accept/auto, auto/accept, fast/not_supported), each with
  nats-server dialing and with this server dialing: the same mode on all four connections of the pool as nats-server
  reports for two nats-servers, and no connection closed before shutdown.
- **Suites** `routes` and `routes_imports` with node 0 and node 1 compressed (s2_fast/accept, accept/s2_best,
  s2_auto/s2_better, s2_better/s2_fast), mixed, soliciting and all nats-ceesafe: the same as nats-server's clusters
  with the same settings.
- **Large and bursty traffic** across a compressed mixed route both ways: a 3 MB random payload, a 3.5 MB repetitive
  one and 2,000 small messages in one write arrive intact.
- **Unit tests** (119: `s2_tests`, `compression_tests` among them) pass; `ceesafec test --sweep alloc` gave 0 failures in 7,785 runs; every earlier suite is unchanged.
- **Not run:** s2_auto's change of level on a PONG (route PINGs go every two minutes, and a local round trip stays
  at the first level).

**Step 4, route TLS and permissions** (recorded 2026-11-30 from nats-server 4d4596372's route.go, opts.go and
client.go, and from pairs of nats-servers with the same certificates):
- **TLS** (createRoute, doTLSHandshake, getTLSConfig): with `cluster { tls { ... } }` a route is TLS from its first
  byte, before INFO, both ways. The accepting server always requires and verifies the dialing server's certificate
  ("For clusters/gateways, we will force strict verification"), against the ca_file (else the system's roots); the
  dialing server presents the same certificate and checks the accepting server's chain and the route's host, unless
  `insecure`, which nats-server warns of at start. The handshake has the block's timeout (2 s). INFO says
  `tls_required` and `tls_verify`, CONNECT `tls_required`. A failed handshake is logged and the route ends.
- **TLS on the wire here:** a route is a `RouteWire`, TCP or a `TlsStream`; the handshake reads and writes it in turn;
  afterwards a TCP route keeps a reader and a writer on the socket, and a TLS route has one task owning the session
  (`tlsPump`, as client connections have), which the reader hears from and the writer, compressing as before, gives
  its bytes to.
- **Permissions** (setClusterPermissions, canImport, canExport): `import` (or publish) is what this server sends
  interest for, `export` (or subscribe) what interest it takes from routes; they filter RS+ only, both the running
  interest and the interest sent to a route that registers, and messages follow interest. A wildcard that passes
  the import check brings in messages a narrower denied subscription then also gets (as on nats-server). INFO names
  them (`import`, `export`, with Go's escaping of `>`). Errors as nats-server's: subjects checked without queues
  ("cluster export allow: ..."), no `allow_responses`.
- **The test certificates** (`conformance/configs/certs`, data made with OpenSSL 3 outside this tree): a CA; a route
  certificate for localhost and 127.0.0.1 usable as server and client; one from another CA; one for server use only;
  and one for another name.

What was run, 2026-11-30:
- **TLS pairs** (two nodes, each certificate case, with nats-server as either side and with two nats-ceesafe):
  routes form exactly where they form between two nats-servers (the route certificate both ways; a server-only
  certificate on the accepting side; another name with `insecure` on the dialing side) and are refused at the
  handshake in the other four cases (another CA either way, a server-only certificate dialing, another name
  checked). One wording differs: where nats-server's dialing side sends no certificate to an accepting server whose
  CA list does not name its issuer ("client didn't provide a certificate"), OpenSSL sends it and it is refused as
  signed by an unknown authority.
- **Suites** `routes` and `routes_imports` over TLS routes, plain and compressed (accept/accept, s2_fast/accept,
  s2_auto/s2_best), mixed, soliciting and all nats-ceesafe: the same as nats-server's clusters.
- **Suite `routes_perms`** (4 cases; node 0 does not import `secret.>` nor export `hidden.>`): the same, plain and
  over TLS with compression, in the three arrangements; nats-server's own transcripts show the filtered subjects not
  delivered.
- **Unit tests** (122: `cluster_tests` among them) pass; `ceesafec test --sweep alloc` gave 0 failures in 8,077 runs.
- **Found by the allocation sweep, and fixed (fail-open, older than this step):** the config lexer dropped what it
  could not allocate, a whole token included, so a deny list could come out empty with no error; and 18 config
  pushes ignored failure (users, routes, accounts, exports, imports, permission subjects). The lexer now reports a
  lost allocation and the config fails ("out of memory"), as do those pushes.

**Step 5, the system account across the cluster** (recorded 2026-12-01 from nats-server 4d4596372's events.go,
accounts.go and client.go, and from two-node clusters played by hand):
- **Already working once routes were:** every request nats-server's servers all answer (`$SYS.REQ.SERVER.PING` and
  its STATSZ, VARZ, CONNZ, ROUTEZ, SUBSZ, HEALTHZ, IDZ, ACCOUNTZ, JSZ; a server's own by id; an account's CONNZ) was
  answered by each node of a mixed cluster, and the events (statsz heartbeats, account CONNECT, DISCONNECT and
  CONNS) crossed the routes, the same as between two nats-servers.
- **The account connection limit across the cluster** (remoteConnsUpdate, Account.updateRemoteServer,
  MaxTotalConnectionsReached): each server keeps the other servers' counts per account from their
  `$SYS.SERVER.ACCOUNT.<acc>.CONNS` events and from the answers to its own `$SYS.REQ.ACCOUNT.<acc>.CONNS`
  (sent to `$SYS._INBOX_.<id>`). A connection is refused when the local and remote counts reach the account's
  limit; a remote update that takes the total over closes the newest local clients ("maximum account active
  connections exceeded"). A JWT account is registered, and its counts tracked and asked for, at its first client,
  as nats-server registers it at first use; until then other servers' counts for it are ignored ("no local interest
  in the account"). A CONNS request is answered only by a server with local connections to the account.
- **Servers coming and going:** other servers are noted from their statsz and CONNS events; a
  `$SYS.SERVER.<id>.SHUTDOWN` (or LAMEDUCK) from one of them drops its counts. On a signal this server sends its
  own SHUTDOWN (its server object) before it exits, and gives the routes a moment to carry it.
- **Events' server object** carries `cluster` when there is one, as nats-server's does.

What was run, 2026-12-01:
- **Who answers** (a system user on node 0, 16 requests): the same servers answer in a nats-server pair and a mixed
  pair. First found: an account's CONNS request was answered by a server without connections to it.
- **Events' fields** (every event and answer a system watcher on node 0 saw from node 1: statsz, CONNECT, DISCONNECT,
  CONNS both ways, the CONNS request, SHUTDOWN, PING and VARZ answers): the same keys and order with node 1
  nats-ceesafe as with node 1 nats-server, but for feature_flags (kept). First found: no `cluster`, and no SHUTDOWN.
- **Account limits** (an operator, a JWT account L with `conn: 2`, bearer users; Go generator outside this tree),
  four scenarios on fresh two-node clusters in all four arrangements: two clients on node 1 then a third on node 0
  (the third admitted, then node 0 hears node 1's 2 and closes it, while node 1, hearing node 0's 1, closes its
  newest); node 1 stopping (node 0 then admits two); node 0 joining after node 1's clients connected (its first
  client admitted, then closed when node 1's answer comes); all the same as two nats-servers. First found: node 0
  refused the third at once, having tracked L from the start. A race (two clients on each node at once) is timing
  dependent on nats-server too, which over-compensates by design: in six runs of each arrangement, between none and
  two survive, never more than the limit; nats-server pairs more often keep none.
- **Unit tests** (122) pass; `ceesafec test --sweep alloc` gave 0 failures in 8,075 runs; every earlier suite is unchanged.
- **Kept:** a cluster name a node adopts from its peers after start is not in its events' server object (the name
  configured or made up at start is); the single-server system comparisons are as they were (events 15 of 15; the
  request answers differ as phase 2 recorded: no cpu, mem or gomaxprocs, no sublist cache statistics, Go's JSON
  error text, account order, internal subscription counts).

**Step 6, leaf nodes: what nats-server does** (recorded 2026-12-01 by tracing a nats-server leaf and hub, and by
playing a leaf by hand against nats-server 4d4596372; leafnode.go):
- **Handshake (accepting side, the hub):** INFO first, always with `auth_required`, a `nonce`, `compression`
  (s2_auto by default), `info_on_connect`, `leafnode_urls`, `ip`, `client_id`. The leaf answers CONNECT:
  `version`, `server_id`, `name`, `headers`, `compress_mode` (its chosen level; none from a leaf that does not
  compress), `remote_account`, `protocol`, credentials, and `hub`, `cluster`, `deny_pub` when set. The hub replies
  with a second INFO (`connect_info`, `remote_account`), then LS+ for the account's interest.
- **Interest:** `LS+ subject` and `LS+ subject queue weight`, `LS- subject [queue]`, with no account: a leaf
  connection is bound to one account (the hub's authorized user's, else `$G`; the leaf's remote's `account`).
  The hub sends every subscription of the account (its clients', its routes', other leafs'), its service imports'
  subjects, and a loop detection subject `$LDS.<random>` per account; a leaf that receives its own `$LDS` back has a
  loop and the connection ends.
- **Messages:** `LMSG subject [reply] size`, `HMSG subject [reply] hsize size`, and for queue groups chosen across
  the connection `LMSG subject + reply group... size` (`|` without a reply), as RMSG marks them.
- **Routes:** a leaf's interest goes to the routes as RS+ (to a route without `lnoc`, which this server's do not
  advertise), and a hub's routes' interest to its leafs.
- **Compression:** leaf connections negotiate S2 like routes (default s2_auto on both sides); a nats-server leaf
  sends `compress_mode`, and everything after CONNECT is S2.

The plan:

| Part | What | State |
|---|---|---|
| 6a | The hub: `leafnodes { listen, port, host, authorization }`, accepting leafs, the handshake, LS+/LS-/LMSG/HMSG with queues, `$LDS` loops, the account binding, compression | **done** 2026-12-01: `nats_core/src/leafs.cee`, `router.cee` (`leafUp`, `leafInterest`, `linkInterest`, leaf targets), `route.cee` (leaf mode), `options.cee`; suites `leaf`, `leaf_accounts`, `leaf_cluster` |
| 6b | The leaf: `leafnodes { remotes: [...] }` (url or urls, account, credentials or user and password), soliciting and reconnecting | **done** 2026-12-01 (user and password in the URL; credentials move to 6c): `leafs.cee` (`solicitLeaf`, `leafSolicited`, `leafRun`), `router.cee` (spokes), `options.cee` |
| 6c | TLS on leaf connections, `deny_imports` and `deny_exports`, JWT credentials, `leafnode_urls` | **done** 2026-12-01 but `leafnode_urls` (not followed yet): `leafs.cee` (TLS, `leafIdentity`, `credsParts`, deny lists), `nkeys.cee` (`seedKey`, `signNonce`, `seedUserKey`), `secure.cee` (`leafClientTlsConfig`), `router.cee` (`leafAllows`); suite `leaf_deny` |
| 6d | Leafs with clusters on either side (origins, `lnoc`), isolated leafs | **done** 2026-12-01: `route.cee` (origins on routes, `lnoc`), `router.cee` (origins on subscriptions and interest, `isLeafEcho`, isolation), `leafs.cee` (clusters); suite `leaf_clusters` |

**Step 6a, the hub** (2026-12-01):
- **Connections** (`leafs.cee`): the leafnode port; INFO (always `auth_required`, a nonce, the compression offered,
  `info_on_connect`, `leafnode_urls` for a named host); a leaf's INFO when it compresses, then the switch as on routes
  (the same S2 codec, negotiation and writer); its CONNECT; the account: a leafnode user's (users each with an
  account, or one user), else the server's own users as a client's would be, else `$G` when there is no
  authorization at all; the INFO naming that account; then the route machinery (reader, writer, pinger, TLS-ready
  wire) with the parser in leaf mode (LS+, LS-, LMSG read for the bound account).
- **Interest** (`router.cee`): each leaf keeps what it was told (nats-server's smap), counted without its own
  subscriptions: at connect every subscription of its account (clients', routes', other leafs', stream import
  shadows), the service imports' subjects, the reply wildcard and the account's `$LDS.<random>`; afterwards each
  change, LS+ on a subject's first listener and LS- on its last, a queue's LS+ again at each weight. A leaf's own
  interest goes to the routes (as this server's) and to the other leafs; a route's to the leafs. A leaf that sends
  the account's `$LDS` back is closed ("Loop detected for leafnode account=...").
- **Messages:** to a leaf, LMSG (HMSG with headers) without the account, with the queue groups chosen for it; never
  back to the leaf it came from; from a route, also to leafs. A message from a leaf reaches local subscribers, routes
  and other leafs, and only the queue groups it names. A leaf's subscriptions are its account's: stream imports
  shadow them, and a shadowed message goes to the leaf on the subject the import maps it to.
- **Config:** `leafnodes { listen | host, port, authorization { user, password, account, users }, compression
  (s2_auto by default; on means s2_auto), no_advertise }`; remotes, tls, isolate and min_version are refused as not
  supported yet; the keys that tune what is not here (reconnect, advertise, ping) are accepted.

What was run, 2026-12-01 (always with nats-server 4d4596372 leafs, since this server does not solicit yet):
- **Traces:** this server as the hub of a nats-server leaf: the same lines both ways as between two nats-servers
  (LS+, `LS+ q.* grp 1`, `LMSG foo r 2`, `HMSG q.a | grp 12 14`, LS-), and the leaf's `/leafz` shows the same
  compression (s2_uncompressed at a local round trip). First found: LMSG carried the account.
- **Suite `leaf`** (the 13 route cases across hub and leaf), **`leaf_accounts`** (4: the leaf bound to A by its
  credentials, B apart, a stream B exports reaching a leaf subscriber, a leaf's request to B's service), the latter
  also with leafnode users: the same as a nats-server hub, three runs each. First found: no shadows for a leaf's
  subscriptions, so the imported stream did not reach the leaf.
- **Suite `leaf_cluster`** (4: a leaf hearing the hub's route peer, the peer hearing the leaf, a queue group on all
  three, a request from the leaf answered on the peer) with the hub, the peer or both nats-ceesafe: the same.
- **A refused leaf** (a wrong password): the same `Authorization Violation`. Kept: a hub listening on 0.0.0.0
  advertises no `leafnode_urls` (nats-server lists its interfaces' addresses, which leafs then also dial).
- **Unit tests** (124: `leaf_tests` among them) pass; `ceesafec test --sweep alloc` gave 0 failures in 8,301 runs; every earlier suite is unchanged.
- **Not run yet:** a loop (needs 6b), a leaf with more than one account.

**Step 6b, the leaf** (2026-12-01; nats-server's connectToRemoteLeafNode, processLeafnodeInfo, sendLeafConnect,
updateSmap, processLeafSub):
- **Soliciting** (`leafs.cee`): each remote in a task of its own, its URLs in turn, again after the reconnect delay
  (1 s; `reconnect`), or 30 s after the hub reported a loop. The hub's INFO (a leafnode port's: a client id or
  info_on_connect), compression negotiated as the hub does (this server's INFO, the switch, the hub's INFO again),
  CONNECT (`version`, the URL's user and password, `server_id`, `name`, `is_hub`, `cluster`, `headers`,
  `compress_mode`, `remote_account`, `protocol`), the hub's `connect_info` INFO or its -ERR; then the same run as an
  accepted leaf, the connection a spoke's unless the remote says `hub: true` (and an accepted leaf that says
  `is_hub` is a spoke here).
- **Spokes** (`router.cee`): a spoke connection is told only local interest (clients', the system's, and the leafs
  this server is the hub of), never the routes' or other spokes', but `$LDS` subjects always; what a hub sends over
  it goes to the other leafs but not to the routes; messages from routes do not go up it (but service replies);
  messages from it do not go out on routes.
- **Loops:** a leaf being closed reads nothing more, so a loop's interest is not passed on after the close.
- **Config:** `remotes: [ { url | urls, account (local), hub, compression, disabled } ]`, `reconnect`; credentials,
  nkeys, TLS, deny lists, websockets and proxies refused as not supported yet; a remote's unknown account and a URL
  without a scheme refused with nats-server's errors.

What was run, 2026-12-01:
- **Traces:** this server as the leaf of a nats-server hub: the same lines as two nats-servers.
- **Suites** `leaf`, `leaf_accounts` (hub with leaf credentials) and `leaf_cluster`, now with the leaf, the hub or
  both nats-ceesafe (and in the cluster also the route peer): the same as all nats-server. Also with the leaf's
  remote bound to a local account A (`no_auth_user` in A, `account: A`).
- **Loops:** two servers each with a leafnode port and a remote to the other: loops are detected and reported as
  nats-server reports them ("Loop detected for leafnode account=\"$G\". Delaying attempt to reconnect for 30s"), and
  the connection that made the loop is closed. First found: after a loop error the dialer came back in 1 s (not 30
  s), and a leaf closed for a loop still passed on its next LS+ (its own `$LDS`), which then closed the good
  connection too. Which connection survives is timing dependent on nats-server too (one traced nats-server pair lost
  both); in repeated runs messages crossed the surviving connection in 4 or 5 of 5 runs per arrangement, 5 of 5 for
  two nats-servers.
- **Unit tests** (125) pass; `ceesafec test --sweep alloc` gave 0 failures in 8,494 runs; every earlier suite is
  unchanged.

**Step 6c, leaf TLS, credentials and deny lists** (2026-12-01; createLeafNode, leafClientHandshakeIfNeeded,
sendLeafConnect, leafRemoteDenyPermissions, leafMsgAllowed):
- **TLS:** the hub's `leafnodes { tls {...} }`: INFO in the clear with `tls_required` (and `tls_verify` with verify),
  then the handshake; client certificates are verified only with verify (unlike routes). A remote starts TLS after
  the hub's INFO when the hub requires it, its `tls` block is there or its URL is tls://, trusting its ca_file (else
  the system's roots), presenting its certificate when it has one, checking the hub's chain and the URL's host
  unless insecure; everything after (compression included) runs over it.
- **Credentials:** a remote's `credentials` (a creds file: the user JWT and nkey seed between the -----BEGIN and
  ------END lines) or `nkey` (a user seed) signs the hub's nonce: CONNECT then has `jwt` or `nkey`, and `sig`. The
  seed's Ed25519 key is its PKCS #8 DER (a fixed prefix and the 32 bytes); signatures are base64.RawURLEncoding.
  The hub side was already able to take them (the server's users and JWTs, as a client's).
- **Deny lists:** a remote's `deny_imports` and `deny_exports` are the connection's permissions (subscribe and
  publish); `deny_imports` also goes in CONNECT as `deny_pub`, which the hub makes its publish deny on that
  connection. On a leaf connection publish is what is sent over it, subscribe what is taken from it and the interest
  it is told of; service replies pass both.

What was run, 2026-12-01:
- **Seeds against nkeys** (`tests/fixtures/nkey_seed.txt`, from github.com/nats-io/nkeys): the same public key and,
  Ed25519 being deterministic, the same signature of a nonce; a seed with a bad CRC is refused.
- **TLS:** the `leaf` suite over TLS, and with verify and client certificates, with the hub and the leaf each
  nats-server or nats-ceesafe: the same; a leaf without the CA, and a verifying hub's leaf without a certificate, are
  refused at the handshake in all four arrangements.
- **Credentials** (an operator, an account, a bearer client user and a leaf creds file, made by a Go program outside
  this tree) and **nkeys**: messages both ways through the leaf with every pairing; a creds leaf to an nkey hub is
  refused with `Authorization Violation` in all four.
- **Suite `leaf_deny`** (2 cases: a subject not imported, one not exported, each beside an allowed one): the same in
  all four arrangements; nats-server's own transcripts show only the allowed subjects delivered.
- **Kept:** a hub's `leafnode_urls` are not followed (a leaf reconnects to its configured URLs only).
- **Unit tests** (126) pass; `ceesafec test --sweep alloc` gave 0 failures in 8,506 runs; every earlier suite is
  unchanged.

**Step 6d, clusters on both sides** (2026-12-01; addRouteSubOrUnsubProtoToBuf, msgHeaderForRouteOrLeaf,
processRoutedOriginClusterMsgArgs, initLeafNodeSmapAndSendSubs, updateLeafNodesEx, isLeafEcho):
- **Origins:** a leaf connection knows its remote cluster (the leaf's CONNECT `cluster`, or the hub's INFO
  `cluster`); a leaf's subscriptions carry it as their origin, and so does a message from it. Route INFO now says
  `lnoc` and `lnocu`: to a route that reads them, a leaf's interest goes as `LS+ <origin> <account> <subject> [queue
  weight]` and `LS- <origin> ...`, and a message straight from a leaf as `LMSG <origin> <account> <subject> [reply or
  queues] <header size, 0 without> <size>` (the account left out on an account's route); the same are read from
  routes (an origin op before the operation). Interest is kept per origin.
- **No echo:** interest is never told to a leaf of its own origin cluster, and a message is never delivered to a leaf
  of the cluster it came from, so a leaf cluster whose servers dial different hubs gets each message once.
- **Isolation:** `leafnodes { isolate_leafnode_interest }`, a remote's `isolate` and `request_isolation` (CONNECT
  `isolate`): an isolated leaf connection is told no other leaf's interest.

What was run, 2026-12-01:
- **Suite `leaf_clusters`** (6 cases over a hub cluster H1, H2 and a leaf cluster L1, L2 with L1 dialing H1 and L2
  dialing H2: each direction, within the leaf cluster, both hubs hearing a leaf, a queue group on all four, a request
  across): the same as all nats-server with any one node nats-ceesafe, both hubs, both leafs, mixed pairs and all
  four. First found: with a nats-ceesafe hub, a message within the leaf cluster arrived twice (the hub passed the
  leaf's interest to its route without its origin, so the other hub told the other leaf of the cluster).
- **The wire:** a nats-server hub's trace shows `LS+ LC $G orig.x`, `LS- LC $G orig.x` and `LMSG LC $G fromleaf 0 2`
  from a nats-ceesafe hub.
- **Isolation:** a hub with two leafs, with and without isolation (the hub's, a leaf's request), with every pairing:
  the same deliveries as nats-server; in this arrangement nats-server delivers in all three too, so isolation is
  implemented as nats-server describes it but not shown here to change a delivery.
- **Unit tests** (126) pass; `ceesafec test --sweep alloc` gave 0 failures in 8,506 runs; every earlier suite is
  unchanged.

**Step 7, gateways: what nats-server does** (recorded 2026-12-01 by tracing two single-server nats-server clusters,
A and B, each dialing the other; gateway.go):
- **Two connections per pair:** each side dials (outbound) and is dialed (inbound). The inbound side sends INFO
  (`gateway`, `gateway_url`, `gateway_urls`, `gateway_nrp`, `gateway_iom`); the outbound reads it, checks its
  `gateway` is the name it was configured with, and answers CONNECT (`gateway`, `name`, `echo:false`) then its own
  INFO, on which the inbound registers it. Messages flow outbound only (RMSG and HMSG with the account).
- **Interest-only mode at once:** on registering, the inbound side sends its cluster's queue interest
  (`RS+ acc subj queue 1`), then per account INFO `gateway_cmd` 2 (the account in base64), the plain interest
  (`RS+ acc subj`) and `gateway_cmd` 3; afterwards the first and last subscriber of a subject (or group) in the cluster
  is sent as RS+ or RS-. `A+` and `A-` (optimistic mode) are not needed.
- **Delivery:** a message published here goes to each gateway with interest; a queue group goes to one gateway member
  (with its name) only when no member in the cluster took it. A message from a gateway goes to local subscribers,
  routes and leafs, never to a gateway. A spoke's (hub's) interest is not told to gateways.
- **Replies:** a reply that matches a subscription made in the last two seconds is sent as
  `_GR_.<cluster hash>.<server hash>.<reply>` (the first 6 bytes of sha256(name) in base62 digits); the other cluster
  delivers it without the prefix and remembers it for two seconds, so its client's answer goes back as the routed
  subject, straight to the gateway with that hash; the cluster it names delivers the subject after the prefix
  (handleGatewayReply), service imports' responses included.
- **Config errors** come from validateOptions, without the file's name: `gateway has no name`, `cluster name
  conflicts between cluster and gateway definitions`, `gateway in the list 0 has no name`, `gateway "B" has no URL`;
  `gateway name cannot contain spaces` is a parse error.

**Step 7a, two clusters of one server each** (2026-12-01): all of the above. A gateway connection runs on the route
tasks (`RouteIn.gateway` keeps its INFOs from being taken as route gossip). The leaf node and gateway checks moved
from `applyConfig` to `validateLinks`, run after the flags.

What was run, 2026-12-01:
- **Suite `gateway`** (the 13 route cases, node 0 in A and node 1 in B): the same as nats-server with A, B or both
  nats-ceesafe. First found: nats-server registers an inbound gateway only on the INFO after CONNECT.
- **`routes_imports` across the gateway** (configs/imports.conf on both): the same in all four arrangements. First
  found: a reply routed back was delivered after service imports' responses were looked up, so the response was lost.
- **A nats-server B's trace** with a nats-ceesafe A: interest-only switch, `HMSG A req.foo _GR_.<c>.<s>._R_...` and
  the answer `RMSG A _GR_...` both ways.
- **Config errors:** the five above give nats-server's text (`gatewayOptionsAndErrors`).
- **Unit tests** (127) pass; `ceesafec test --sweep alloc` gave 0 failures in 8,666 runs; every earlier suite is
  unchanged.

**Step 7b, clusters behind gateways** (2026-12-01; handleGatewayReply, getRouteByHash, processImplicitGateway,
forwardNewGatewayToLocalCluster, sendGatewayConfigsToRoute, gossipGatewaysToInboundGateway, addGatewayURL,
createGateway's TLS, validateCluster):
- **Replies for another server:** a `_GR_` reply arriving from a gateway for this cluster but another server goes to
  the route to that server (the one carrying the account) with its subject as it came; that server delivers it.
- **The super-cluster as a server knows it** (`GatewayState` in `Shared`): its cluster's gateway URLs (its own, then
  those its routes' INFOs give as `gateway_url`, which route INFO now carries) and every remote gateway, configured or
  implicit, with the URLs to dial it at. A gateway INFO's `gateway_urls` are the cluster's.
- **Implicit gateways:** an inbound gateway's INFO (after its CONNECT) names a gateway this server may not know; it is
  then dialed. A new inbound gateway is told to the routes (an INFO with `gateway`, `gateway_urls` and
  `gateway_cmd` 1, server_id `GW<id>`), a new route of the gateways this server has an outbound connection to, and a
  new inbound gateway of the other gateways known here (a full mesh). An implicit gateway none of whose URLs answers
  is forgotten; a lost connection is dialed again after up to 100ms (the configured delay too for an explicit one).
- **TLS:** `gateway { tls {...} }` as a cluster's: TLS at once, both ways, client certificates required; INFO says
  `tls_required` and `tls_verify`, CONNECT `tls_required`.
- **The cluster's name:** a cluster without a name takes the gateway's, which clients' INFO and events now carry
  without a cluster port too.

What was run, 2026-12-01:
- **Suite `gateway_clusters`** (7 cases over clusters A = A1, A2 and B = B1, B2, routed within each, every server with
  a gateway: each direction, both servers of a cluster hearing the other, a queue group kept in its cluster, a queue
  group only in the other, requests both ways): the same as all nats-server with any one node nats-ceesafe, a
  cluster, mixed pairs and all four; and with cluster A naming no remote gateway and B naming only A1 (implicit
  gateways; A2 learns of B through its route). The tests give gateways `host: 127.0.0.1`: from 0.0.0.0 nats-server
  advertises the machine's address, which here does not answer, so its implicit connections hung.
- **The wire:** a nats-server A2 behind a nats-ceesafe A1 receives `RMSG $G _GR_.<A>.<A2>.inbox.9` over the route.
- **A full mesh:** three one-server clusters, A and C naming only B: A and C reach each other (a gateway never relays
  to another) with each one nats-ceesafe, and all three.
- **TLS:** suite `gateway` over TLS (configs/certs) the same in all four arrangements (nats-server's debug log shows
  both handshakes with a nats-ceesafe peer); certificates from different CAs are refused at the handshake in all.
- **Unit tests** (127) pass; `ceesafec test --sweep alloc` gave 0 failures in 8,666 runs; every earlier suite is
  unchanged.

### Phase 3: where it stands (2026-12-01)

All seven steps are done: routes (with pooling, per-account routes, s2 compression, TLS and permissions), the system
account across the cluster, leaf nodes (hub and leaf, TLS, credentials, deny lists, clusters on both sides) and
gateways (clusters behind them, implicit gateways and gossip, TLS).

**Done when:**
1. **An unchanged client works across each topology, and both servers answer it the same.** nats.go v1.55.0 (the
   program is outside this tree), in three topologies, each run all nats-server and then with nats-ceesafe nodes:
   - **A three-server cluster** (every server naming all three seeds, itself included): discovery of the others'
     client URLs, a subject heard on two servers, a queue group over all three (30 messages, each once), a request
     across, and failover: the client's server is killed, the client reconnects to a server it discovered and keeps
     its subscription. Six mixes.
   - **A hub and a leaf:** requests both ways, messages both ways, a queue group on both kept on the publisher's
     side. Three mixes.
   - **Two two-server clusters behind gateways:** nats.go's requests (one wildcard inbox, so `_GR_` replies) both
     ways, a queue group in both clusters kept in the publisher's, a queue group only in the other cluster, and a
     queue service in both answered in the requester's. Six mixes.

   All fifteen gave the same lines as nats-server, twice over. The first runs found two faults:
   - **Queue groups over a leaf:** a leaf's member (over the leaf connection, or a route's with a leaf origin) was
     chosen like any other. nats-server keeps it as a fallback (processMsgResults' `rsub`), so a group with a member
     on each side stays on the publisher's side. Two `leaf` cases now check it.
   - **Route flapping:** two servers that dial each other at once can each close the other's route as the duplicate.
     Ours redialed after exactly one second, so the two could collide again and again. nats-server adds up to 100ms
     (reConnectToRoute), and ours now does too. Seen with two nats-ceesafe servers and a nats-server one, as a client
     on one of them whose INFOs dropped and re-added a server's URL.
2. **The conformance suites give the same transcripts against both servers:** the 15 phase 2 suites, and routes,
   routes_imports and gossip (in several solicit modes), compression and route TLS, routes_perms, leaf, leaf_accounts,
   leaf_cluster, leaf_deny, leaf_clusters, gateway (and over TLS) and gateway_clusters, in every mix tried.
3. **Checked while closing the phase:** `reject_unknown_cluster` was accepted and ignored, which let in a gateway it
   should refuse. It is now nats-server's: an inbound gateway not known here is refused (`-ERR 'Connection to gateway
   "B" rejected'`), and so is a gateway's gossip of one; route gossip is not checked, as in nats-server. With B set
   and naming no gateway, A dialing B: refused, with no message across, with either server on either side; with B
   naming A, accepted. Configured gateways are now dialed after a second, as nats-server does
   (gatewaySolicitDelay); before that, a refused A dialed once more than nats-server's in the same time.

Still open from phase 3 (none blocks phase 4):
- **Not followed:** a hub's `leafnode_urls`; gateway URLs advertised from a 0.0.0.0 listener are `0.0.0.0:port`
  (nats-server picks the machine's address).
- **Not done:** an inbound gateway's later INFO updates (sendAsyncGatewayInfo); a remote gateway's own `tls` block
  (refused as not supported yet); gateway `connect_retries`, `connect_backoff`, `advertise` and `write_deadline`
  (accepted, nats-server's defaults kept).
- **Kept differences:** routes' and gateways' log lines; race outcomes for account limits and loops, which differ
  between nats-server runs too.

## Phase 4: storage, Raft and JetStream

nats-server 4d4596372's JetStream is about 66,000 lines of Go (filestore 15,000, jetstream_cluster 15,000, stream
9,500, consumer 7,300, raft 6,400, jetstream_api 6,000, memstore 3,200, jetstream 3,100, store 700). The plan, in
dependency order. Each step has an oracle outside the code under test:
- **Stores** (no wire protocol): a copy of nats-server 4d4596372's `server` package in the scratchpad, with one file
  added that exposes its stores to a driver program. The driver runs scripted and random operation sequences, and
  its outputs become fixtures (`nats_core/tests/fixtures`) that the CeeSafe stores must reproduce exactly. The
  driver and the copy stay outside this tree.
- **The JetStream API** (`$JS.API.>` requests, PubAcks, consumer deliveries): the conformance suite against both
  servers, with created times, server ids and nonces normalised, as phase 2 did for the system account.
- **Files on disk:** the filestore's directory written by one server and read by the other, both ways.
- **Raft and clustered JetStream:** mixed clusters only, since the wire is observable but the internals are large.

| Step | State | Where |
|---|---|---|
| 1. The store interface and the memory store: store, load (by sequence, next, last, previous, with filters), remove, erase, purge (and by subject, keep, sequence), compact, truncate, skip; the limits (messages, bytes, per subject), discard old and new (and per subject, with rollups); config updates; state, filtered state, subjects state and totals, pending counts, last sequences (all and by filters), sequence from time | **done** 2026-12-01 | `nats_core/src/store.cee`; test `store_tests` on `tests/fixtures/store_mem.txt` |
| 2. JetStream on one server: the `jetstream` block and account limits, `$JS.API.INFO`, streams (create, info, update, delete, names, list, purge, message get and delete) on memory storage, publishing with PubAcks, de-duplication (`Nats-Msg-Id`) and the expected-sequence headers | **done** 2026-12-01 (2a: enable, INFO, create, info, names, delete, PubAcks, limits; 2b: update, list, purge, message get and delete, info's details, de-duplication, expected headers, rollups) | `jetstream.cee` (options, stream configurations), `jetstream_api.cee` (JetStream's task, the API), `router.cee` (its subscriptions); suite `js` |
| 3. Consumers: durable and ephemeral, push and pull (`MSG.NEXT` with batch, expires, no_wait), the ack policies and acks (`+ACK`, `-NAK`, `+WPI`, `+TERM`, `+NXT`), ack wait and redelivery, max deliver, deliver and replay policies, filter subjects, flow control and heartbeats, consumer info, names, list and delete; interest and work-queue retention | 3a **done** 2026-12-01 (the consumer API: create, update, info, names, list, delete, deliver policies, pending counts, inactive ephemerals); 3b **done** 2026-12-01 (pull requests and delivery, acks, redelivery, max deliver); 3c **done** 2026-12-01 (push delivery, interest, flow control, heartbeats); 3d **done** 2026-12-01 (interest and work-queue retention); step 3 done | `consumer.cee` (configurations), `consumer_api.cee` (the API, pending counts, deletion), `pull.cee` (pull requests, delivery, acks) |
| 4. The file store: block files, the index, recovery after a restart or a crash, compaction; then compression and encryption. A directory written by either server is read by the other | 4a **done** 2026-12-01 (HighwayHash, the file store's semantics, the directory written and recovered, read across the two servers); 4b **done** 2026-12-01 (erasure, blocks, compaction, recovery as history; index.db left to nats-server); 4c **done** 2026-12-01 (consumers on disk and recovered, read across the two servers); 4d **done** 2026-12-02 (S2 compression of blocks, read across the two servers; emptied blocks removed); 4e **done** 2026-12-02 (encryption at rest: XChaCha20-Poly1305 and AES-GCM in CeeSafe, key files, conversions, read across the two servers) | `highwayhash.cee`, `crypt.cee`, `store.cee` (file mode), `filestore.cee`, `consumerstore.cee` |
| 5. Stream features: direct get, rollups, per-subject discard, mirrors and sources, subject transforms, republish, message TTLs; the KV and object store uses through nats.go | Rollups and per-subject discard came with steps 1 and 2b. 5a **done** 2026-12-02 (direct get: by sequence, last and next by subject, batches, multi last, as of a time); 5b **done** 2026-12-02 (subject transforms with every mapping function, republish); 5c **done** 2026-12-02 (max_age, per-message TTLs, subject delete markers); 5d **done** 2026-12-02 (mirrors and sources on one server, memory and file); 5e **done** 2026-12-02 (KV and object store through nats.go, no server changes). Step 5 **done** | `direct.cee`, `transform.cee`, `republish.cee`, `ttl.cee`, `sourcing_cfg.cee`, `sourcing.cee` |
| 6. Raft: the wire protocol and its state (terms, votes, append entries, snapshots, catch-up), checked as a member of a nats-server group | 6a **done** 2026-12-02 (the encodings and state files against nats-server's own; clustered JetStream's groundwork); 6b **done** 2026-12-02 (a member of nats-server's meta group: follower, candidate and leader, catch-ups both ways, snapshots installed); 6c **done** 2026-12-02 (statsz's `jetstream` section, /jsz, /raftz and $SYS RAFTZ with the meta group; the meta layer's own snapshots move to step 7, which holds the state they carry) | `raft.cee`, `raft_node.cee`, `raft_run.cee`, `meta.cee`, `jsz.cee` |
| 7. Clustered JetStream: the meta group, replicated streams and consumers, leader moves, peer removal, in mixed clusters | 7a **done** 2026-12-03 (the meta layer's assignments and its snapshots, read and written as nats-server does); 7b **done** 2026-12-03 (R1 streams placed on this server: made, updated, deleted and answered from the assignments; server_tags and placement); 7c **done** 2026-12-03 (R1 consumers on them, inactivity through the meta leader, JetStream deliveries across routes); 7d **done** 2026-12-03 (JetStream's advisories, alone and clustered: API audits, stream and consumer actions, naks, terms, max deliveries, ack samples); 7e **done** 2026-12-03 (the API through the system account: each account's import, the requester in Nats-Request-Info, answers through `_R_.`; this server's clients reach a nats-server meta leader); 7f **done** 2026-12-03 (the meta leader's stream API: creates, updates and deletes proposed, peers placed from statsz, names, list, account info and the leaderless answers); 7g **done** 2026-12-03 (the meta leader's consumer API: creates, updates and deletes proposed, inactive consumers removed, names, list, info, the leaderless answers; the API decoder's JSON errors); 7h **done** 2026-12-03 (replicated streams: a member's Raft group, the log applied, the leader's proposals, answers and advisories); 7i **done** 2026-12-03 (STREAM.LEADER.STEPDOWN: the leadership handed to a preferred or picked peer); 7j **done** 2026-12-03 (a stream group's snapshots, as nats-server encodes them, and the `$JSC.SYNC` catch-up both ways); 7k **done** 2026-12-04 (replicated consumers: a member's group, deliveries, acks and pull requests replicated, snapshots, CONSUMER.LEADER.STEPDOWN, leaders handed over at shutdown); 7l **done** 2026-12-04 (a stream scaled up and down through the desired state, as meta leader, stream leader and member); 7m **done** 2026-12-04 (META.LEADER.STEPDOWN); 7n **done** 2026-12-04 (a scaled stream's consumers remapped and migrated); 7o **done** 2026-12-04 (STREAM.PEER.REMOVE and EVACUATE, a leaderless group's eviction, the removed leader's handoff); 7p **done** 2026-12-04 (CONSUMER.PEER.REMOVE and EVACUATE); 7q **done** 2026-12-04 (SERVER.REMOVE and SERVER.EVACUATE, the SERVER.REMOVED advisory, JetStream disabled on the removed server); 7r **done** 2026-12-05 (missing and stale peers reconciled by the meta leader, on a leader change and a joined peer's first statsz; ephemerals that lose all their peers deleted); 7s **done** 2026-12-05 (the removed server's meta state deleted); 7t **done** 2026-12-05 (META.RESCUE) | 7a: `meta_state.cee`, `meta.cee` (doSnapshot), `raft_run.cee` (`snapshotApplied`), `jetstream_api.cee` (the snapshot on stopping); 7b: `cluster_streams.cee`, `jetstream.cee` (placement), `options.cee` (server_tags), `router.cee` (processNewServer); 7c: `cluster_streams.cee` (consumers), `consumer_api.cee`, `router.cee` (`@` replies); 7d: `advisories.cee`, `router.cee` (`requestInfo`), `pull.cee`, `consumer_api.cee` (decStreamPending's terms); 7e: `router.cee` (`jsServiceRequest`, `withHeader`), `jetstream_api.cee` (`setJetStream`, `toJetStream`); 7f: `meta_api.cee`, `placement.cee`, `raft_run.cee` (`propose`), `router.cee` (statsz to JetStream); 7g: `meta_consumers.cee`, `consumer_api.cee` (`jsConsumerReqCheck`), `jetstream.cee` (`goJsonScan`); 7h: `stream_groups.cee`, `cluster_streams.cee` (`jsClusterReplica`), `raft_run.cee` (`campaignNow`, `close`), `jetstream_api.cee` (the clustered apply's checks); 7i: `stream_groups.cee` (`jsStreamStepdown`), `raft_run.cee` (`stepDownTo`); 7j: `stream_catchup.cee`, `stream_groups.cee` (`jsGroupApplyBatch`), `raft_run.cee` (`compactable`); 7k: `consumer_groups.cee`, `pull.cee` (proposals, held deliveries, `jsSignalPullConsumers`), `raft_run.cee` (`proposeMulti`), `stream_catchup.cee` (`jsStepdownAll`); 7l: `stream_scale.cee`, `meta_scale.cee`, `raft_run.cee` (managed groups, learners, scale up), `placement.cee` (existing peers), `cluster_streams.cee` (members of a scaled stream); 7m: `meta_scale.cee` (`jsMetaStepdown`), `jetstream_api.cee` (the request let through); 7n: `consumer_scale.cee`, `meta_scale.cee` (remaps in the reconcile), `stream_scale.cee` (hosted peers), `consumer_groups.cee` (members of a scaled consumer); 7o: `meta_peers.cee`, `raft_run.cee` (`evictPeers`, `snapshotInstalled`), `placement.cee` (skipped peers), `stream_scale.cee` (`jsCheckEvicted`), `cluster_streams.cee` (the handoff, drops without advisories); 7p: `meta_peers.cee` (`jsMetaConsumerPeer`, `jsRemapConsumerPeer`), `meta_api.cee` (the delete's group); 7q: `meta_peers.cee` (`jsMetaServerPeer`, `jsMetaPeerOff`, `jsMetaPeerRemoved`, exclusions in `jsReassignPeer`), `meta.cee` (removals applied), `jetstream_api.cee` (`jsMetaDirective`, JetStream disabled); 7r: `meta_peers.cee` (`jsReconcilePeers`, `jsReassignPeers`, `jsMetaPeerAdded`, `jsPeerStatsz`, `jsMetaLeaderChange`), `consumer_scale.cee` (deleted ephemerals, `mgConsumerReplicas`), `meta.cee` (added peers, leader changes), `placement.cee` (a selectable statsz); 7s: `meta.cee` (`metaDelete`); 7t: `meta_peers.cee` (`jsMetaRescue`), `raft_run.cee` (`rescueQuorum`, the rescued quorum and votes), `jsz.cee` (`rescue`) |
| 8. The rest: snapshots and restore, JetStream in operator mode (JWT limits), domains over leaf nodes | 8a **done** 2026-12-05 (STREAM.SNAPSHOT on one server: the V2 archive, S2 compressed, in acked chunks); 8b **done** 2026-12-05 (STREAM.RESTORE of a V2 snapshot on one server); 8c **done** 2026-12-05 (V1 snapshots, nats-server 2.12's tar); 8d **done** 2026-12-05 (clustered snapshots and restores); 8e **done** 2026-12-05 (an account's limits from the config, on one server); 8f **done** 2026-12-05 (the limits in a cluster); 8g **done** 2026-12-06 (JetStream in operator mode: the limits from account JWTs, tiers); 8h **done** 2026-12-06 (domains over leaf nodes); 8i **done** 2026-12-06 (replicated mirrors and sources, and what kvcheck found in clusters) | 8a: `snapshot.cee`, `s2.cee` (`s2StreamId`, `s2Chunk`), `pull.cee` (the deliver subject's interest); 8b: `restore.cee`, `jetstream_api.cee` (`jsMakeStream`, `jsActivateStream`); 8c: `restore.cee` (the tar, `restoreV1Disk`), `jetstream_api.cee` (`jsApplyCfg`, `jsRebuildDedupe`), `filestore.cee` (`splitStreamMeta`); 8d: `snapshot.cee` (`snapshotAsk`, `snapshotInfoReply`), `meta_api.cee` (`jsMetaStreamRestore`), `restore.cee` (`restoreAssigned`, `restoreOnLeader`, `restoreClustered`, `restoreAskConsumer`), `meta_consumers.cee` (`jsMetaConsumerAssignCreate`), `consumer_groups.cee` (the assigned state), `meta_state.cee` (`restore_state`, a consumer's `state`); 8e: `account_limits.cee`, `options.cee` (`accountJetStream`), `jetstream.cee` (`JsLimits`, `checkStreamCfgFor`), `consumer.cee` (the account's max_ack_pending), `jetstream_api.cee` (`jsAccountInfo`, `jsProcess`'s checks), `server.cee` (`checkAccountResources`); 8f: `account_limits.cee` (`jsClusteredLimits`, the usage exchange), `meta_api.cee`, `meta_scale.cee`, `meta_consumers.cee` (the counts), `stream_groups.cee` (`jsPropose`'s checks), `cluster_streams.cee` (the same create again); 8g: `account_limits.cee` (`jwtJsTiers`, `jsAccountSettings`, `jsConfigureAccount`, `jsAccountTiers`), `operator.cee` and `auth.cee` (the JWT's tiers), `account_links.cee` (a tier named ""), `router.cee` (`Cmd.JsBlocked`, the settings sent after claims updates), `server.cee`; 8h: `leafs.cee` (`leafJsRules`, `withLeafJs`, the domain in INFO and CONNECT), `router.cee` and `jetstream_api.cee` (`jsDomainMapped`, `jsDomainSources`, the mappings' interest to leafs), `options.cee` (`validateJetStreamDomain`), `server.cee` (INFO's `jetstream` and `domain`, `leafClusterName`); 8i: `sourcing.cee` (`jsSyncProposing`, `jsMirrorSkip`, `jsProposeMirrored`), `stream_groups.cee` (the sourced flag, `jsApplyDeleteRange`, syncs on the leader), `cluster_streams.cee` (direct consumers), `meta_state.cee` (`msMirrorNoDedupe`), `ttl.cee` (`jsProposeExpiry`, `jsSdmSettle`, `jsFollowerTtls`), `jetstream_api.cee` (the assignment's consumer count) |

**Done when:** nats.go's JetStream API (publishing, pull and push consumers, KV, object store) gives the same
results against both servers, on one server and in a mixed cluster; and a stream directory moves between them.

**Step 1, the memory store** (2026-12-01; store.go, memstore.go):
- **The store** keeps nats-server's structures where they show in results: the messages by sequence, each subject's
  count and first and last sequences, updated lazily after removals as nats-server does (firstNeedsUpdate,
  lastNeedsUpdate, recalculateForSubj), and the deleted sequences (dmap), which `State` lists only between the first
  and last sequences and prunes outside them. A message's size is its subject, header and body and 16
  (memStoreMsgSize). Filtered states count exactly; nats-server's shortcuts (excluding instead of counting, linear
  scan or subject tree) give the same numbers and are not copied. Subjects are matched by scanning; a subject tree
  can come when performance needs it.
- **Not yet:** age limits and message TTLs (timers; step 2 checks them through the server), scheduling, sources'
  state, the encoded stream state, deleted-block sync, the sublist forms of next and pending, and the consumer
  store (step 3).

What was run, 2026-12-01:
- **The oracle:** nats-server 4d4596372's `server` package copied to the scratchpad, with one file added
  (`OracleStoreRun`) that runs an operation script against `newMemStore` and prints each result; a Go program feeds
  it scripts from a seeded generator (both outside this tree). Ten limit and discard configurations, seven subjects
  over two levels, ten filters with `*` and `>`, headers with and without `Nats-Rollup`, and every operation above
  at random, with the times from the script's clock.
- **`store_tests`** replays `tests/fixtures/store_mem.txt` (seed 1: about 2,900 operations) and compares every
  result: all the same. Nineteen seeds in all (about 75,000 operations) were replayed the same way while writing
  the store: all the same, after one fix in the test's own formatting (the driver prints `skip=` on every load
  error).
- **Unit tests** (128) pass; `ceesafec test --sweep alloc` gave 0 failures in 8,866 runs.

**Step 2a, streams on one server** (2026-12-01; jetstream.go's enableJetStream, jetstream_api.go, stream.go's
checkStreamCfg and processInboundJetStreamMsg, jetstream_versioning.go):
- **JetStream is a task of its own**, as nats-server's API and streams run apart from client traffic: the router's
  internal subscriptions (`$JS.API.>` in every account but the system's, and each stream's subjects) hand what they
  take to it over a channel, and it answers and asks for its streams' subscriptions with command batches. A first
  version answered inside the router: every answer came before the PONG of the read that asked, where nats-server's
  come after it.
- **Config:** `jetstream` as true, "enabled" or a map (`store_dir`, the memory and file limits, `enabled`; other
  keys, `domain` among them, are refused as not supported yet), `-js` and `-sd`; an account's `jetstream` (true,
  "enabled"; its limits are refused). Without accounts, `$G` has JetStream; with them, the accounts that enable it.
- **The API:** `INFO` (usage, limits -1, API level 5, request and error counts), `STREAM.CREATE`, `INFO`, `DELETE`
  and `NAMES` (with a subject). Stream configurations are decoded as Go's strict decoder does (unknown fields,
  field names in any case, enum values, Go's messages for the common errors), take nats-server's defaults and
  checks (checkStreamCfg's limits, windows, subjects and their overlaps, discard-new rules), and are written back
  in StreamConfig's order with its omitempty rules and the `_nats.*` metadata. Errors are nats-server's codes and
  texts. A create of an existing stream gives it back when the configuration is the same.
- **Publishing:** a message on a stream's subjects is stored and, with a reply, acknowledged (`{"stream","seq"}`,
  or the error first and seq 0: discard new's limits, the maximum message size).
- **Not yet:** file storage (refused, "file storage is not supported yet"; nats-server's default is file, so
  clients must ask for memory), mirrors, sources, placement, transforms, republish and pedantic mode (refused),
  max age, the rest of the API (step 2b), consumers (step 3).

What was run, 2026-12-01:
- **Suite `js`** (7 cases: account info before and after, a stream's life, creating again, 17 refused requests,
  limits and discard on four streams, headers, metadata and names by subject), nats-server and nats-ceesafe each
  alone with `-js`: all the same, in repeated runs. Times, `_nats.ver` (nats-server says 2.16.0-dev) and the stream
  leader's id are set aside. nats-server answers requests in one read in parallel, in an order that changes from
  run to run, so each request waits for its answer, as clients do.
- **`jetstream_tests`** (9 configurations: their JSON as nats-server wrote it, or its error) pass. Its first alloc
  sweep found 6 panics: the metadata kept keys and values in two vectors that a failed insert left of different
  lengths. Metadata is now one vector of entries, and the copies of a configuration (and the token walks of the
  overlap checks, which could have let an overlapping stream through) fail as a whole instead of dropping a
  subject or a token. Then 0 failures in 9,034 runs.

**Step 2b, the rest of the streams' API** (2026-12-01; jetstream_api.go's update, list, purge, msg get and delete
and info requests; stream.go's configUpdateCheck, processJetStreamMsg and processJetStreamMsgWithRollup):
- **Update:** checkStreamCfg, then the name, then configUpdateCheck (no storage change, no workqueue change, no
  unsealing or cancelled denies, no counter or persist-mode change); a sealed stream takes discard new, the denies
  and no rollups. Subjects that come and go change the router's subscriptions; the store takes the new limits.
- **List** (limit 256, the static metadata only, `[]` when empty), **purge** (all; or by filter, below a sequence,
  keeping some; sealed and deny_purge refused), **message get** (by sequence, last or next of a subject, `no_hdr`;
  the other forms are refused as a bad request for now) and **message delete** (erasing or not; a missing sequence
  answered with an error that is not counted as one, as nats-server sends it), **info** with `deleted_details` and
  `subjects_filter` (paged, limit 100000).
- **The API's counts** follow nats-server's: a request counts when its answer goes out (sendAPIResponse), an error
  too when it is one (sendAPIErrResponse); a message get's answer counts neither.
- **Publishing**, in processJetStreamMsg's order: sealed, maximum size, a header over 64k, counters (refused),
  expected stream, TTLs (refused unless allowed), expected last subject sequence (and its subject), expected last
  sequence, schedules and source headers (refused), de-duplication (a duplicate acks the first sequence with
  `"duplicate": true`, as nats-server writes it), expected last message id, rollups (sub, all; refused unless
  allowed). A stored message sets the last message id, empty when it had none. Ids older than the duplicate window
  are forgotten when ids are checked.

What was run, 2026-12-01:
- **Suite `js`** (10 cases now: update with its refusals and sealing, list, purge, message get and delete, info's
  details, duplicates, the expected headers and rollups): all the same, in repeated runs.
- **Unit tests** (129) pass; `ceesafec test --sweep alloc` gave 0 failures in 9,032 runs.

**Step 3a, the consumer API** (2026-12-01; jetstream_api.go's jsConsumer*Request, consumer.go's
setConsumerConfigDefaults, checkConsumerCfg, addConsumerWithAssignment, selectStartingSeqNo, checkNewConsumerConfig,
updateInactiveThreshold, deleteNotActive, purge; stream.go's storeUpdates and purgeLocked):
- **Create** by the three subjects (an ephemeral by the older one, a name with an optional filter, DURABLE.CREATE),
  their name and filter checks in the handler's order, nats-server's defaults (max_waiting 512 for pull, ack_wait
  30s and max_ack_pending 1000 with acks, the stream's consumer limits) and checkConsumerCfg's refusals. An existing
  consumer with the same configuration is given back; another is refused with action `create`, else updated within
  checkNewConsumerConfig's rules. Work-queue streams' rules (explicit acks, deliver all, filters unique). Not yet:
  start times, pause, priority groups, flow-control acks (refused).
- **Start and pending:** the start sequence as selectStartingSeqNo chooses it for each deliver policy. The pending
  count is kept as nats-server keeps it, not counted afresh: counted when made and after removals in bulk, one up
  for each new matching message past what was counted, one down for each removal (the store now reports its
  removals: one by one with the subject, or in bulk), and clamped in info (checkNumPending). For a last-per-subject
  consumer this differs from a recount, and nats-server's numbers are its counter's.
- **Ephemerals** take a 5s inactive threshold in their own copy of the configuration (so creating one again with
  action `create` finds it different, as nats-server does); a generated name stays out of the configuration. An
  inactive pull consumer goes after its threshold and 100ms to 1s more; JetStream's task waits for the next such
  time. Push consumers are kept for now (the task does not yet see their deliver subject's interest).
- **Info, names, list, delete**; stream info's consumer count and account info's consumers.

What was run, 2026-12-01:
- **Suite `js`** (16 cases now; consumers: create forms and the rest of the API, 27 refused configurations, deliver
  policies and pending counts, updates, work queues, an inactive ephemeral going): all the same, in repeated runs.
  An ephemeral's deletion first showed as a difference in some runs only: nats-server deleted it when the case ran
  past 5s.

**Step 3b, pull consumers and acks** (2026-12-01; consumer.go's processNextMsgRequest, nextReqFromMsg,
processWaiting, nextWaiting, loopAndGatherMsgs, getNextMsg, deliverMsg, processAck, processAckMsg, processNak,
processTerm, checkPending, hasMaxDeliveries, deleteNotActive, purge; memstore.go's consumerMemStore; `pull.cee`):
- **Requests** on `$JS.API.CONSUMER.MSG.NEXT.<stream>.<consumer>`, taken by the consumer's own subscription as in
  nats-server (the API's `$JS.API.>` subscription passes them by, so one for a consumer not there gets no
  responders). A number or JSON (batch, expires, max_bytes, no_wait, idle_heartbeat), Go's errors for bad JSON (a
  JSON scanner with Go's error texts, now also for the API's requests), the consumer's limits (max batch, expires,
  bytes, waiting), no-wait's 404 and 408, push consumers' 409. Statuses go as header-only messages.
- **Delivery** to the request's reply, showing the stored subject (the router's new JsMsg command, c.pa.deliver),
  with nats-server's v2 ack reply `$JS.ACK.<domain>.<account hash>.<stream>.<consumer>.<delivered>.<stream seq>.
  <consumer seq>.<time>.<pending>`. Requests take turns; a request with bytes left gets 409 Batch Completed, one past
  them 409 Message Size Exceeds MaxBytes; expired requests 408 Request Timeout; heartbeats 100 Idle Heartbeat.
  Redeliveries first, max ack pending's stall, deliver last per subject's list, headers only.
- **Acks** on both ack subscriptions (`$JS.ACK.<stream>.<consumer>.*.*.*.*.*` and the v2 form; none for ack none):
  +ACK (and empty), +NXT, -NAK (with a delay as JSON or a duration), +WPI, +TERM; ack all and explicit; the reply
  to an ack as nats-server gives it (not for ack none, nor past what was delivered).
- **Redelivery** after ack wait (the pending check's timer), max deliver, backoff; the consumer's store kept apart
  from the consumer, as nats-server's info reads delivered and the ack floor from the store; last_active times.
- **Deletion:** waiting requests get 409 Consumer Deleted (after the API's answer for a consumer delete, before it
  for a stream delete); an inactive pull consumer is kept while requests wait or acks can still come.
- Not yet: interest in a request's reply is not checked (a request with no subscriber still takes messages), the
  advisories (nak, term, max deliveries), replay at the original rate, priority groups.

What was run, 2026-12-01:
- **Suite `js`** (23 cases now; seven new for pull consumers: batches, no wait, expiry and acks; nak, progress, term,
  redelivery and max deliver; a nak's delay; ack all, ack none, max ack pending and +NXT; refused requests, a push
  consumer, a deleted consumer and one not there; last per subject, headers only and max bytes; idle heartbeats and
  backoff): all the same in three runs in a row, and in the full regression with the alloc sweep (130 tests, 0
  failures in 9,192 sweep runs).
- **Go's JSON errors:** a unit test of the scanner against Go 1.27.3's json.Unmarshal on 38 documents (the toolchain
  of the nats-server binary used here).
- Three differences were nats-server's timing, not ours, and the cases were changed to avoid them. When a stream is
  deleted, the "409 Consumer Deleted" statuses of requests still waiting are queued on the stream's send queue as it
  stops, so how many get out varies between runs. A consumer delete's answer and its statuses arrive in either
  order. The cases now leave no request waiting when a stream is deleted, and the requests a consumer delete
  releases are on a second connection.

**Step 3c, push consumers** (2026-12-01; consumer.go's setLeader, updateDeliveryInterest, loopAndGatherMsgs,
sendIdleHeartbeat, needFlowControl, sendFlowControl, processFlowControl, deleteNotActive; sublist.go's
registerNotification):
- **Interest:** a push consumer delivers while a subscription is on exactly its deliver subject (in its deliver
  group, if it has one), as registerNotification sees it: a wildcard subscription does not count, nor does a remote
  gateway's. The router watches the deliver subjects JetStream gives it and, after each batch, tells it of changes
  (the JsInterest and JsUnwatch commands, interest work items). A push consumer's create first asks the router for
  its subject's interest and waits for the answer, so its create answer shows push_bound and delivery starts at once,
  as nats-server's does.
- **Delivery** to the deliver subject with the ack reply; push_bound in info; MSG.NEXT to a push consumer gets 409.
- **Idle heartbeats** on the deliver subject while it has interest, the timer starting again after each delivery;
  Nats-Consumer-Stalled while flow control waits.
- **Flow control:** the window (32 MB / 16), a request past half of it on the deliver subject with a
  `$JS.FC.<domain>.<account hash>.<stream>.<consumer>.<random>` reply, a stall past the window, and the window
  doubling when the latest request is answered.
- **Inactivity:** a push consumer's deletion timer runs only while its subject has no interest (its own threshold
  without jitter; an ephemeral's default with it).
- Not yet: rate limits, replay at the original rate, gateway interest for a deliver subject, a delivery lost to
  interest that went in the meantime (didNotDeliver).

What was run, 2026-12-01:
- **Suite `js`** (26 cases now; three new for push consumers: interest coming and going with acks and push_bound;
  a subscription made before the create, a queue group and a wildcard; idle heartbeats, flow control's
  configuration, and an inactive ephemeral going): all the same in three runs in a row, and in the full regression
  with the alloc sweep (130 tests, 0 failures in 9,194 sweep runs).
- **Flow control at volume**, by a probe outside the tree (scratchpad `js/hbprobe/fc.py`) against both servers: 15
  and 30 messages of 100 KB to a push consumer with flow control. Both sent the request after 11 messages, stalled
  after 21, and sent the other 9 once the request was answered.
- **Heartbeat timing**, by a probe against both servers: heartbeats every 500 ms from the create, the same times.
- Differences that were nats-server's timing, and the cases were changed to avoid them. Two consumers on one
  subject deliver a new message in either order, and a create's answer and a push consumer's first delivery arrive
  in either order (each push subscriber now has its own connection). A step of the harness lasts about 450 ms (a
  150 ms quiet time after each send and pause), so heartbeat counts are kept away from the ticks: a 2 s heartbeat,
  and a 1 s threshold for the inactive consumer.

**Step 3d, interest and work-queue retention** (2026-12-01; stream.go's processJetStreamMsg (the no-interest
skip), ackMsg, checkForInterestWithSubject; consumer.go's processAckMsgLocked (acks in place), needAck, deliverMsg
(ack none), cleanupNoInterestMessages):
- **No interest:** an interest stream skips a message no consumer's filter takes (SkipMsgNoInterest: the sequence
  goes by and the last time moves); the publisher's ack is as for a stored one, and a message id is remembered.
- **Acks remove:** on interest and work-queue streams an ack, a term or an ack-all takes its message (and an ack all's
  pending ones below it) out once no other consumer needs it (needAck: past its ack floor, pending or not yet
  delivered, or held at max deliver); the ack is answered by the caller, as nats-server's acks in place are. An
  ack-none consumer's delivery is its ack.
- **A consumer going** from an interest stream (deleted, or inactive): with none left the stream is purged, else
  the messages no consumer needs from its ack floor on go.
- Not yet: a filter update's cleanup, the periodic interest check (checkInterestState), acks that come before their
  message (pre-acks, a clustered matter).

What was run, 2026-12-01:
- **Suite `js`** (29 cases now; three new: interest retention with a skipped message, two consumers with filters,
  acks and terms, consumers deleted; interest retention with ack none and ack all; a work queue's acks, nak and term):
  all the same in three runs in a row, and in the full regression with the alloc sweep (130 tests, 0 failures in
  9,194 sweep runs).
- A probe against both servers printed the stream's state after each step of the first case: the same counts and
  sequences, with messages taken out as the case expects (4 stored, 2 after both acks, all gone with the last
  consumer).

**Step 4, the file store, in parts:** 4a the hash (HighwayHash-64), the file store's semantics over the memory
store's index, the record format, the stream directory (meta.inf, meta.sum, msgs/N.blk) written and read back, and
recovery from the blocks; 4b index.db, deletes as tombstones and erasure, more than one block, compaction; 4c the
consumers' state (obs/<name>/o.dat) and JetStream's recovery of streams and consumers at start; 4d compression and
encryption. Each with directories written by either server read by the other.

**Step 4a, part 1** (2026-12-01): `highwayhash.cee`, github.com/minio/highwayhash's 64-bit digest (the generic
implementation, writes in pieces); a unit test against the Go module's digests (201: 0 to 99 bytes under two keys,
and a record written in pieces). The memory store gained the file store's mode (`fileSized`): sizes are a record's
length (fileStoreMsgSize), and the file store's answers where they differ from the memory store's (a remove or load
outside the range is not found or EOF, a removed message in range is "deleted message" and a hole is not found,
a truncate with no block for its sequence empties the store, multi-last with a sequence outside the range is empty,
GetSeqFromTime's search over the block). The store oracle (scratchpad) gained `fcfg` (nats-server's fileStore in a
new directory) and `restart`; 15 random seeds (about 38,000 operations, without truncate) are the same, and seed 7
is the fixture `store_file.txt`.

**Step 4a, part 2: the directory written and recovered** (2026-12-01; filestore.go's writeMsgRecord,
writeTombstone, writeStreamMeta, rebuildStateFromBufLocked, recoverMsgs; jetstream.go's stream recovery; `filestore.cee`):
- **The directory** as nats-server's: <store_dir>/jetstream/<account>/streams/<name> (without store_dir,
  $TMPDIR/nats), meta.inf ({"Created":..., then the configuration without its dynamic metadata}) and meta.sum (its
  hash, hex), msgs/<n>.blk and obs. File streams are now accepted (they were refused).
- **Records** in nats-server's format with HighwayHash: a stored message, a skip (an empty record with the erase
  bit; an interest stream's message with no consumer), a tombstone for each removal (nats-server writes none for a
  removal by limits and relies on index.db, which comes in 4b; a tombstone says the same to its recovery). Removals
  in bulk (purge, compact) write the block again from the index, aside and renamed over the others; with no
  messages it keeps the last sequence as a skip (even 0, so a purged empty stream comes back with first 1, as
  nats-server's does).
- **Recovery** at JetStream's start: each stream directory's metadata (decoded and checked as a create's), its
  blocks read in order (records whose hash fails end a block), tombstones applied, the messages replayed into a
  store in the file store's mode (holes deleted, the last sequence kept; no records at all is a store never
  written). Not read yet: index.db (4b), the consumers (4c), the duplicate window's ids.
- **Not blocking the task:** CeeSafe does not let async code block its thread, so the JetStream task's handlers
  queue the changes as DiskOps with their bytes made, and the task runs them on a worker thread (Async.blocking)
  before it sends the work's answers (a message is on disk before its PubAck goes); recovery is read the same way.
- Not yet: erasing a deleted message's bytes in place (4b), more than one block (writes go to the last block;
  nats-server's blocks are read), sync to disk (nats-server's default does not sync each write either).

What was run, 2026-12-01:
- **Recovery against nats-server's:** the store oracle's scripts with `restart` (about one in 25 operations, the
  file store stopped and opened again), 30 random seeds, about 75,000 operations, all the same; seed 5 is the
  fixture `store_file.txt` (89 restarts). Differences on the way: an empty store comes back with first 1 or 0
  (after a purge or never written), and a purge or compact that removed nothing still moves the sequences, so it
  is written as a change.
- **Directories across the two servers:** a probe (scratchpad `fsprobe/rw.py`) writes two file streams (a
  per-subject limit, headers, a delete erased and one not, an interest stream's skip), stops the server, and
  reads them back after a start: stream info with its deleted details and subjects, message gets 1 to 11, and the
  next publish's sequence. nats-server reading its own directory, this server reading its own, each reading the
  other's: the four answers are the same.
- Suite `js` (29 cases) and the full regression with the alloc sweep (132 tests, 0 failures in 9,588 sweep runs):
  the same.

**Step 4b, erasure, blocks, compaction, and recovery as history** (2026-12-01; filestore.go's eraseMsg,
dynBlkSize, checkLastBlock, compact, recoverFullState's role):
- **Recovery replays the history.** nats-server writes no tombstone for a message its limits remove (it keeps
  that in index.db), so reading the blocks back and applying the limits to what is left came out a message off
  when a delete followed a limit's removal (found by the chained probe below). Recovery now replays the records in
  the order the blocks hold them, which is the order they were written (a tombstone is appended when its message
  goes): a message stored at its sequence, a skip's sequence used, a tombstone's message removed, and an erased
  record (longer than an empty one) as a message of its size until its tombstone. The store's limits then remove
  what they removed at the time. index.db is not read: this way does not need it.
- **index.db removed** when this server takes a directory: it keeps the blocks, not that file, and a nats-server
  started on the directory later would otherwise trust a state file that no longer matches them.
- **Erasure:** a message deleted with erase (the API's default) is overwritten where it is, as eraseMsg does: the
  record keeps its length, with the erase bit, no time, random bytes and their hash. The store knows where each
  message's record is (block, offset, length).
- **Blocks:** dynBlkSize's block size (from max_bytes: 32 kB, 8 MB, or 4 MB between, as nats-server rounds it;
  else 8 MB for limits retention, 4 MB for the others); a record that would take a block past it starts the next.
- **Compaction:** once tombstones pass 1,000 and outnumber the messages, the blocks are written again from the
  index (nats-server compacts block by block; the files differ, the contents read the same).
- Not yet: writing index.db (nats-server rebuilds without it), compaction of a single block in place.

What was run, 2026-12-01:
- **Chained directories:** the probe writes with one server, changes the directory with a second (more messages, a
  delete, a stream with max_bytes rolling over four blocks, a stream of 1,500 messages kept to 10, which compacts),
  and reads with a third: all seven chains of the two servers (nats-server three times, this server three times,
  and the mixes) give the same stream infos and message gets. Erased payloads are absent from the blocks of both.
- The store's restart seeds again, with 300-byte blocks in the test (several blocks per script): 30 seeds the same.
- Suite `js` (29 cases) and the full regression with the alloc sweep (132 tests, 0 failures in 9,588 sweep runs).

**Step 4c, consumers on disk and recovered** (2026-12-01; filestore.go's ConsumerStore, writeConsumerMeta,
consumerFileStore's state; store.go's encodeConsumerState and decodeConsumerState; jetstream.go's consumer recovery;
`consumerstore.cee`):
- **On disk** as nats-server keeps them, for the consumers of file streams (not those with mem_storage):
  obs/<name>/meta.inf ({"Created":..,"Name":.., then the configuration without dynamic metadata}), meta.sum (keyed
  by "<stream>/<consumer>"), o.dat (version 2: ack floor and delivered pairs, pending acks with second-resolution
  times below a base, redelivery counts, as varints). The meta is written at create and update; o.dat after each
  piece of work in which the consumer's store state changed (nats-server writes it from a flusher; the contents are
  the same); a deleted consumer's directory goes.
- **Recovery:** each stream's obs directories read back after its messages: the configuration as stored, the state
  from o.dat (delivered and ack floor, pending with their delivery sequences, redeliveries; a missing o.dat starts
  the consumer as a new one would), the pending check's timer started, the subscriptions made; a push consumer's
  deliver subject's interest is asked of the router as a create asks it. In-memory state is not kept, as in
  nats-server: a nak's queued redelivery and waiting requests are gone after a restart.

What was run, 2026-12-01:
- **Consumers across restarts and servers:** a probe (scratchpad `fsprobe/rwc.py`) makes four consumers on a file
  stream (an explicit-ack pull consumer with three delivered, one acked and one naked; a filtered ephemeral; a push
  consumer; an ack-all consumer with an ack), restarts, and reads names, the four infos, a fetch of four and the
  info after it. nats-server on its own directory, this server on its own, and each on the other's: the same.
- **o.dat:** a unit test decodes two files nats-server wrote, and writes them again with the same contents.
- Suite `js` (29 cases) and the full regression with the alloc sweep (133 tests, 0 failures in 9,631 sweep runs).

**Step 4d, compression** (2026-12-02; filestore.go's CompressionInfo, StoreCompression.Compress and Decompress,
recompressOnDiskIfNeeded, atomicOverwriteFile, mb.decode):
- A stream with "compression": "s2" has its finished blocks compressed as nats-server's: "cmp", the algorithm (1),
  the original length as a uvarint, the block but its last 8 bytes as an S2 stream (s2.cee's writer), and those 8
  bytes (the last record's hash) as they are. A block is compressed when writing moves on to the next, and a
  rewrite compresses all but its last. Blocks read back are decompressed whichever server compressed them.
- Erasing a message in a compressed block decompresses it, writes over the record, and compresses it again
  (written aside and renamed), as atomicOverwriteFile does.
- A finished block whose messages are all gone is removed (removeMsgBlock): the store counts each block's messages
  still there (recovery counts them from the records and tombstones).

What was run, 2026-12-02:
- **Chained directories with compression:** the probe gained a stream with S2 compression and max_bytes 100,000
  (blocks of 32 kB: six blocks over its life, three compressed at the end), 600 messages, and an erase in a
  compressed block. All seven chains of the two servers give the same stream infos and message gets; the blocks
  each server compressed are read by the other.
- The store's tests and restart seeds with compression on and 300-byte blocks.
- Suite `js` (29 cases) and the full regression with the alloc sweep (133 tests, 0 failures in 9,629 sweep runs).

**Step 4e, encryption at rest** (2026-12-02; filestore.go's genEncryptionKey, genEncryptionKeys,
genBlockEncryptionKey, recoverAEK, loadEncryptionForMsgBlock, convertCipher, convertToEncrypted, writeStreamMeta,
writeConsumerMeta, encryptState; jetstream.go's jsKeyGen and decryptMeta; opts.go's key, prev_key and cipher):
- `crypt.cee`: ChaCha20, HChaCha20 and Poly1305 (XChaCha20-Poly1305 and the XChaCha20 keystream), and AES-256 with
  GCM for any nonce length (nats-server uses 16 bytes) and CTR over the full 128-bit counter, all in CeeSafe: the
  library has AES-GCM with 12-byte nonces only, and neither ChaCha20 nor a bare AES block. ChaCha20 and Poly1305 run
  in constant time; this AES indexes its S-box with secret bytes (ChaCha is nats-server's default cipher).
- Keys as nats-server makes them: HMAC-SHA-256 under the `key` option over the account's name and a context (the
  stream's name, "<stream>:<block>", "<stream>.<consumer>") seals a random 32-byte seed. The seed is the AEAD key for
  meta.inf and a consumer's meta.inf and o.dat (a random nonce before each), and with the sealing nonce it gives the
  keystream that a block's bytes are XORed with at their offsets. Key files: meta.key, msgs/<n>.key, obs/<c>/meta.key.
  meta.sum is the hash of the sealed meta.inf.
- Blocks are compressed and then encrypted; erasing in a compressed or encrypted block decrypts, changes and encrypts
  it again. Encrypted streams' blocks are at most 2 MB (dynBlkSize).
- Opening a key tries the key with the cipher, then the other cipher, then prev_key with either; a consumer's key
  never tries prev_key (consumerFileStore.convertCipher), and a consumer that does not open is left out, as
  nats-server leaves it. A store without a key file under a key (plaintext), or opened with the other cipher or the
  previous key, is written again at start: a new stream key, meta.inf sealed, all blocks rewritten under new keys,
  consumers' metadata and state written under new keys. An encrypted store with no key configured is left out.
- Options: `key` (`ek`, `encryption_key`), `prev_key` (`prev_ek`, `prev_encryption_key`), `cipher` (chacha,
  chachapoly or aes; `Unknown cipher type: "x"` otherwise, without the file position nats-server adds, as with every
  option error here so far).
- **Not matched, on purpose:** after nats-server converts a directory it wrote itself (another cipher, a new key, or
  plaintext to encrypted), it cannot read its own index.db under the new key and rebuilds from the blocks. A message
  that max_bytes had already removed (and recorded only in index.db) then comes back: 301 messages instead of 300 in
  the probe. This server keeps the state as it was. Directories it writes or converts read the same in both servers.

What was run, 2026-12-02:
- **Ciphers against Go:** `tests/fixtures/store_ciphers.txt`, from golang.org/x/crypto v0.58.0 and Go 1.26's
  crypto/aes and crypto/cipher: sealed texts of 0 to 300 bytes for both AEADs (36), and 2,000 bytes of each keystream
  (6), checked whole and at offsets; changed bytes are refused.
- **The store's scripts encrypted:** seed 5's script with 89 restarts, run with ChaCha and with AES (compression on,
  300-byte blocks): every restart decrypts what was written.
- **Chained directories:** the stream probe (five streams, limits, an erase, S2 compression) under a key, with
  ChaCha and AES: all 12 cross chains of the two servers give the same answers as nats-server's chain.
- **Conversions:** plaintext to ChaCha, ChaCha to AES with one key, AES with a new key and prev_key, ChaCha to AES with
  a new key. In all 20 chains with this server as writer, converter or reader, both servers give the same answers
  (except for the nats-server conversion above). After a conversion, nats-server reads the directory under the new
  settings alone.
- **Consumers:** the consumer probe under each cipher, plaintext to encrypted, and the three conversions (12 chains):
  the same consumers, states and deliveries as nats-server's.

**Step 5a, direct get** (2026-12-02; stream.go's subscribeToDirect, processDirectGetRequest,
processDirectGetLastBySubjectRequest, getDirectRequest, getDirectMulti, genDirectGetHeader; client.go's checkJS;
jetstream_api.go's jsMsgGetRequest):
- A stream with allow_direct subscribes $JS.API.DIRECT.GET.<stream> and $JS.API.DIRECT.GET.<stream>.> in the _sys_
  queue group (made, ended with the stream or by an update that turns allow_direct on or off). The router now hands
  a queue group's member of the server's own to its handler, as it does a plain subscription. The `$JS.API.>`
  subscription leaves DIRECT.GET subjects to the stream, as it leaves MSG.NEXT to the consumer.
- The answer is a message, not an API response: the stored message's header with Nats-Stream, Nats-Subject,
  Nats-Sequence and Nats-Time-Stamp added (none at all with no_hdr), or a status: 404 Message Not Found, 404 No
  Results, 408 Empty Request, 408 Malformed Request, 408 Bad Request, 412 Required Api Level, 413 Too Many Results.
  The request decodes as json.Unmarshal does (unknown fields ignored, a wrong type malformed, null empty).
- Batches add Nats-Num-Pending and Nats-Last-Sequence and end with 204 EOB; multi_last gives each matching subject's
  last message up to up_to_seq or up_to_time (at most 1024), with Nats-UpTo-Sequence on the EOB; max_bytes defaults
  to the server's max_pending. start_time and up_to_time are RFC 3339 with Z or an offset; times past 2262 wrap as
  Go's UnixNano does.
- STREAM.MSG.GET now takes start_time too, and refuses only a batch or max_bytes above 0 (multi_last and up_to_*
  are ignored there, as nats-server ignores them).
- The conformance normaliser masks Nats-Time-Stamp, and so the sizes on its HMSG line.

What was run, 2026-12-02:
- Suite `js` gained four cases: direct gets by sequence, last and next by subject, no headers, the refusals, the
  API level, start times; batches, max bytes, multi last up to a sequence and a time; allow_direct off, on by an
  update, off again, a deleted stream, and the API's message get with start_time; a file stream, with a client's own
  subscription beside it. 33 cases, all the same, three runs.

**Step 5b, subject transforms and republish** (2026-12-02; subject_transform.go, sublist.go's ValidateMapping,
stream.go's checkStreamCfg, processJetStreamMsg and update):
- `transform.cee` is subject_transform.go: a destination's tokens are literal or mapping functions of the source's
  wildcards: $n and {{wildcard(n)}}, {{partition(n, ...)}} (FNV-1a), {{splitFromLeft}}, {{splitFromRight}},
  {{sliceFromLeft}}, {{sliceFromRight}}, {{left}}, {{right}}, {{split}}, {{random}}; the strict form imports use;
  the regexes' quirks (only a name's capitals and first letter take either case, a function found anywhere in a
  {{...}} token, greedy arguments); the account functions refused as nats-server refuses them in a transform; and
  the errors word for word. ValidateMapping too.
- A stream's subject_transform maps what it stores (a subject the source does not match is stored as published);
  republish publishes each stored message on its mapped subject after the rollup and before the PubAck, with
  Nats-Stream, Nats-Subject, Nats-Sequence, Nats-Time-Stamp and Nats-Last-Sequence (the subject's sequence before
  it), and Nats-Msg-Size and no payload with headers_only. An invalid or reserved subject ($JS.API, _R_, ...) is
  not republished. Updates change or remove either.
- The checks: the transform's source, its destination (stream transform: ...), republish's empty source as '>',
  the implicit '>' to '>' republish of a transformed single subject, a destination that forms a cycle, and one that
  makes no transform.

What was run, 2026-12-02:
- **Against nats-server's code:** `tests/fixtures/transforms.txt`, from nats-server's NewSubjectTransformWithStrict
  and Match (a Go program in the scratchpad): 90 transforms made or refused, strict and not, and 312 subjects
  mapped (random's left out).
- Suite `js` gained two cases: transforms stored as mapped, with functions, changed and removed by updates, and
  the refused ones; republish with headers, headers only, a transform's implicit republish, a filtered source, a
  suppressed $JS.API destination, refusals, and an update that ends it. 35 cases, all the same.

**Step 5c, message TTLs and age limits** (2026-12-02; stream.go's getMessageTTL, parseMessageTTL and
processJetStreamMsg; memstore.go's and filestore.go's expireMsgs, resetAgeChk, recoverTTLState and
handleRemovalOrSdm; filestore.go's expireMsgsOnRecover; sdm.go):
- **Nats-TTL** is parsed as nats-server parses it: "never" (any case) is -1, a Go duration of at least a second is
  its whole seconds (time.ParseDuration ported with its overflow rules), else a whole number (parseInt64, with its
  wrapping); anything else is invalid. A TTL on a stream without allow_msg_ttl is refused (10166) unless it parses
  as 0; an invalid one is refused (10165) after the interest check and republish state, as nats-server orders them.
  With subject delete markers, a shorter TTL is raised to theirs and the header rewritten (removeHeaderIfPresent,
  genHeader), but with max_msgs_per_subject 1.
- **Expiry:** each stream keeps its messages' TTLs (the hash wheel's entries) and the time of its next check, the
  earliest TTL or its oldest message that can age out; JetStream's task wakes for the earliest stream's. A check
  removes what max_age passed (but messages that never expire), then the TTLs due, by sequence. Removals go
  through the store's events, so consumers' pending counts and the disk follow.
- **Subject delete markers:** a subject's last message, when it expires and is not a marker itself, is replaced by
  a marker (`Nats-Marker-Reason: MaxAge`, `Nats-TTL` as Go prints the duration, `Nats-Rollup: sub`) stored through
  the stream as any message is, whose rollup removes it. Processing is synchronous here, so sdm.go's pending
  tracking always finds nothing pending and is not kept.
- **Recovery:** a file stream's TTLs are found again by scanning its messages, as nats-server does when it has no
  `thw.db` (that file is not written; nats-server scans without it, and a stale one only adds entries it drops).
  With max_age and no markers, what aged out while the server was down is removed at once, those that never
  expire too, as expireMsgsOnRecover does.
- **Timing:** checks run at the expiry times themselves; nats-server's timer runs at least 250 ms apart and may be
  later. Results are the same; when they are seen can differ by that much.

What was run, 2026-12-02:
- **Against nats-server's code:** `tests/fixtures/message_ttls.txt`, 72 inputs through nats-server's
  parseMessageTTL (a Go program in the scratchpad): all the same.
- Suite `js` gained a case: TTLs refused, invalid and accepted, expiry with a consumer's pending count, max_age with
  a message that never expires, markers by age and by TTL, and a TTL raised to the markers'. 36 cases, all the same.
- **File stores across a restart** (a scratchpad probe): four streams (TTLs, max_age with "never", markers,
  a long TTL) and a consumer written by one server, read 2.5 s after it stopped and 2.5 s later by the same or the
  other: all four pairings give the same.

**Step 5d, mirrors and sources** (2026-12-02; stream.go's checkStreamCfg mirror and source rules, configUpdateCheck,
setupMirrorConsumer, trySetupSourceConsumer, processInboundMirrorMsg, processInboundSourceMsg, genSourceHeader,
sourcesInfo and mirrorInfo, the stream update's and stop's sourcing parts; jetstream_api.go's consumer create for
direct and sourcing consumers; memstore.go's and filestore.go's sources state):
- **Configuration:** `mirror` and `sources` decoded strictly (name, opt_start_seq, filter_subject,
  subject_transforms, external), written back in StreamSource's order, and checked as checkStreamCfg does: a
  mirror's subjects, sources, first sequence, counters, batches, schedules, delete markers, filter with transforms,
  overlapping filters, name; sources' names, duplicates (by composeIName), filters and transforms; the origins'
  message sizes; external prefixes; the cycle check across the account's streams. A mirror inherits mirror_direct
  from its origin's allow_direct; its configuration can not change (removing it promotes the stream). Not yet: a
  source's or mirror's `opt_start_time` and durable `consumer` (refused as not supported yet).
- **Sync**, as nats-server does it, through the account: the stream asks the origin's JetStream
  (`$JS.API.CONSUMER.CREATE.<origin>[.<name>.<filter>]`, under an external API prefix, with
  `Nats-Required-Api-Level` and, for a source, the expected `Nats-Stream-Identity`) for a direct, sourcing push
  consumer named JS_MIRROR_/JS_SRC_ and the stream's hash, with flow control, 1 s heartbeats and a 10 s inactive
  threshold, and subscribes its `$JS.M`/`$JS.S` deliver subject once the answer comes (on `$JSC.R...`). A mirror
  stores at the origin's sequences and times (skipping the gaps the origin has, starting an empty mirror where the
  origin is); a source stores with `Nats-Stream-Source: <name> <seq> <filters> <destinations> <subject>
  <identity>`, the transforms' subjects, and the origin's own source and expected headers removed. Flow control
  is answered, a heartbeat that shows a missed delivery or a consumer silent for long (checked each 10 s) asks
  again, failures back off (2 s, then 10 s per failure up to 2 min, with 100 to 200 ms of jitter), errors show in
  the info. Updates start and stop sources; a removed source's, a promoted mirror's and a deleted stream's stable
  consumer names are asked to be deleted, as nats-server does (that request finds no consumer and counts as an
  API error there too).
- **The origin's side:** a consumer that is direct and sourcing takes its name with a random suffix, checks and
  answers the stream's identity (the hash of its creation time) in a header, is not in names or lists, the stream's
  consumer count or its directory, does not count against max_consumers or work-queue rules, and goes 10 s after its
  deliver subject loses interest. Not yet: an interest or work-queue origin (nats-server turns the consumer into a
  durable with flow-control acks there), and a mirror's direct gets for its origin (mirror_direct is kept in the
  configuration but the mirror does not answer).
- **Sources state:** each source's last sequence and identity, from the stored messages' headers (the store's
  SourcesState), shown as `seq` in the info and used to resume; a file stream finds it again by scanning back
  (nats-server's scan when it has no sources state file; that file is not written).
- **The router:** JetStream's own subscriptions now learn which of them took a message (a consumer's delivery shows
  its original subject).

What was run, 2026-12-02:
- Suite `js` gained two cases: 18 refused configurations, a cycle and a refused mirror update; and mirrors (whole,
  filtered, of a missing stream), sources (filtered, transformed, from a sequence, two origins), the sourced
  messages read through a pull consumer, duplicates, the refused source header, source changes, mirror promotion,
  and the API counts (internal requests included). The conformance tool sets aside a sync's `active` time and the
  origin identity in `Nats-Stream-Source`, and sorts stream info's `sources` (nats-server lists them from a map).
  38 cases, all the same. The order of messages from several sources depends on which setup runs first (random
  jitter in nats-server), so the case gives each subject one source.
- **File stores across a restart** (a scratchpad probe): two origins, a mirror and a stream with two sources
  written by one server and read by the same or the other, which then syncs more: all four pairings give the same
  messages, headers, states and source sequences (compared as sets, for the reason above).
- The full regression with the alloc sweep (137 tests, 0 failures in 10,405 sweep runs): every suite the same but
  two older `js` cases, which a router change had broken (it silenced "no responders" for pull requests and direct
  gets that nothing takes, which nats-server does answer); with it undone, suite `js` again: 38 cases, all the same.

**Step 5e, the KV and object stores through nats.go** (2026-12-02; nats.go v1.55.0's `jetstream` package, kv.go and
object.go): no server changes were needed. Both stores are streams with conventions the client keeps (`KV_<bucket>`
with `$KV.<bucket>.>`, per-subject history, rollups for purges and object metadata, direct gets; `OBJ_<bucket>` with
chunk and metadata subjects), so steps 1 to 5d already answer them. Not checked here: a KV mirror's reads through
`mirror_direct` (a plain mirror bucket reads its own prefix in nats.go, so both servers find nothing for it, and an
external mirror is not set up), and anything clustered (step 7).

What was run, 2026-12-02 (a Go checker in the scratchpad, the same program against each server, its lines compared):
- **The KV store** on memory and file: create (twice, a bad name), put, get, get by revision, create and update
  with the right and wrong revisions, delete, purge, history, keys and filtered keys, watch (all, a key with history,
  updates only), purge deletes, status with the stream's configuration and state, a bucket update and a value over
  its maximum; key TTLs, purge TTLs and limit markers (and one under 1 s refused); compression, the history limit,
  mirror and sourcing buckets, bucket names and statuses, deletes.
- **The object store** on memory and file: a 300 KB object in three chunks (read back intact, same digest), a
  small one in 5-byte chunks with headers and metadata, an empty one, replace, metadata update (rename), links to
  an object and to a bucket, delete and show deleted, list, watch, status, seal and a put refused after it, names,
  deletes.
- **Publishing and consuming:** message ids and duplicates, expected last sequence and stream, no stream, async
  publishing; a pull consumer's fetch, metadata, info, consume and next; an ordered consumer; a push consumer
  through the older JetStream context.
- 277 lines, the same in three runs in a row. One race in nats-server itself was taken out of the checker: a watch
  delta (pending count) for a put followed at once by another write was 1 or 0 on nats-server alone.
- **File stores across a restart:** a bucket (history, a delete, a purge) and an object store (a two-chunk object,
  a deleted one) written by one server and read by the same or the other, which then writes more: all four pairings
  give the same reads.

**Step 6a and 6b, Raft and the meta group** (2026-12-02; raft.go, raft_transport.go, jetstream_cluster.go's
setupMetaGroup and enableJetStreamClustering, events.go's server flags):
- **Encodings** (`raft.cee`): append entries (with the catch-up term after the entries), their responses (and the
  shorter snapshot request), vote requests and responses, the peer state, snapshots and the commit file (highwayhash
  64 keyed by the SHA-256 of the group's name), the term and vote file; decoding refuses what nats-server refuses.
- **Clustered JetStream's groundwork:** JetStream with a cluster port and routes configured is clustered, and needs
  `server_name` and `cluster.name` (nats-server's errors). Its route INFO says `jetstream`, and its events' server
  object `"jetstream":true,"flags":3` (JetStreamEnabled and BinaryStreamSnapshot; AccountNRG is not claimed, so
  groups with this server keep their traffic in the system account). JetStream is now told the system account's
  index (it had the router's, which is set later).
- **The node** (`raft_node.cee`, `raft_run.cee`) runs in JetStream's task: messages and timers in, commands, disk
  operations and committed entries out. Its log is a file store (the encoded append entries as messages with no
  subject) in nats-server's layout, with meta.inf as nats-server writes it for `_meta_`, peers.idx, tav.idx,
  commit.idx and snapshots/snap.<term>.<index>. Followers: processAppendEntry's checks, truncation, catch-ups
  (an inbox under $NRG.CR, a leader's snapshot installed as our own), commits. Votes: the term and vote written
  before the answer (the task runs the disk first). Candidates: the vote subject's interest asked of the router
  first (SufficientInterest). Leaders: the peer state as the first entry, heartbeats, responses and commits, peers
  added when they answer (an unmanaged group), lost quorum, forwarded proposals, and catch-ups of followers (entries
  re-encoded with our term, at most 2 MB in flight, answered on a progress inbox under $NRG.CP; the last snapshot
  first when the log no longer has what they need). The last snapshot is kept in memory, so the task never reads
  the disk.
- **The router:** a Raft group's messages go out as from nats-server's send queue, whose client has noIcb: to clients
  and other servers, never to this server's own internal subscriptions (a leader hearing its own append entry
  stepped down to itself). A new command counts a subject's plain subscriptions (NumInterest).
- **The meta group** (`meta.cee`): <store>/jetstream/<system account>/_js_/_meta_, bootstrapped like nats-server's
  (this server alone known, the expected size the configured routes and at least 2), campaigning early when new.
  What it commits is applied as nothing yet: step 7 applies the assignments.
- **Not yet:** snapshots of our own (the log is never compacted except by a leader's snapshot), leadership transfer
  when this server stops (it answers a transfer to it), observers, lame duck, quorum rescue, paused applies, managed
  groups (streams' and consumers' groups, step 7), the meta group in /jsz and /raftz, statsz's `jetstream` section
  (without it nats-server never places an asset on this server, which step 7 needs), server tags. In clustered mode
  the API is left to the meta leader: with this server leading, it goes unanswered until step 7.

What was run, 2026-12-02:
- `raft_tests.cee`: 3,000 lines of nats-server's own encodings (a scratchpad copy of its server package with an
  oracle file added; random inputs, seed 20261202), each encoded and decoded the same, damaged input decoded alike.
- **Three-server clusters, two nats-server and this one** (scratchpad scripts): streams created through a
  nats-server, placed on nats-server's nodes by tag, so that the meta group has entries; servers stopped and started;
  then every node's `_meta_` directory read with nats-server's own file store and decoders. Checked: an index two
  nodes both hold, up to the lower commit, is the same entry (log matching); the commits, terms and peer sets
  agree; checksums of commit files and snapshots are good. Scenarios, all agreeing:
  - follow: nats-server leads; this server joins later (added as a peer when it answers), follows, restarts and
    catches up;
  - lead: the nats-server leaders stop in turn; when they come back this server leads (term 4), and they follow and
    catch up from its log;
  - rolling: all three bootstrap together, then each stops and comes back; this server ends as leader;
  - snapshot: this server is down while the others create streams and compact (their shutdown snapshots); it comes
    back behind the leader's first entry, installs the leader's snapshot (a valid one to nats-server's reader),
    restarts from it and follows.

**Step 6c, JetStream's monitoring** (2026-12-02; events.go's sendStatsz and remoteServerUpdate, monitor.go's Jsz,
Raftz and HandleRaftz, jetstream_cluster.go's clusterInfo, raft.go's Peers and Size):
- **The report** (`jsz.cee`): JetStream's task sends the router a report every second (its config, usage, totals and
  the meta node's state); the router renders it with the servers it knows by node id (nodeToInfo: noted from route
  INFOs and other servers' statsz, offline after their shutdown or lame duck event, and this server itself).
- **statsz** carries `jetstream` (JetStreamVarz: config without the store directory, stats, the meta group, limits),
  the meta group as clusterInfo on its leader (the cluster's name, replicas sorted by name with current, active and
  lag) and the short form elsewhere (the group's name), which is what nats-server's leader reads into nodeToInfo
  (cfg and stats) and what step 7's placement needs.
- **/jsz** (no options yet: no account details) and **$SYS.REQ.SERVER.*.JSZ**, disabled as before without JetStream;
  **/raftz** (`acc` and `group`, three-space indentation as HandleRaftz, 404 without a Raft group) and
  **$SYS.REQ.SERVER.*.RAFTZ** (answered `{}` without one).
- **Limits:** max_memory is the configured one, else nats-server's fallback when it cannot read the system's memory
  (256 MB; CeeSafe's library has no call for the system's memory, so nats-server's 75% of it is not reproduced);
  max_storage the configured one, else 75% of the store volume's available space plus 75% of what the recovered file
  streams hold (diskAvailable, finalizeDynamicMaxStore). Usage splits memory and file streams; reservations are the
  streams' max_bytes.
- **The wire, checked again:** a $SYS ping's local answer is framed `MSG r 1  size` (two spaces; nats-server's
  internal reply is `[]byte("")`, not nil, and msgHeader writes any non-nil reply) and the routed answers
  `MSG r 1 size`, from both servers alike (raft/wire.py, a cs ns ns cluster). Treating an empty reply as none, tried
  first, broke 12 of the 14 updates cases and was taken out.
- **Not done, and why:** the meta layer's own snapshots need the state they carry (stream and consumer assignments),
  which step 7 holds; snapshotting now would drop the streams nats-server created. Leadership transfer happens only
  in lame duck mode in nats-server (transferRaftLeaders from runLameDuckMode; a plain shutdown stops the node as this
  server does), and lame duck mode is not implemented.

What was run, 2026-12-02:
- `jsz_tests.cee`: nats-server's /jsz and /raftz bytes from the leader of a three-server cluster, rendered the same
  from a report of the same state; /raftz's filters.
- Mixed clusters (`zcheck.py`, scratchpad): with nats-server leading and with this server leading, every server's
  /jsz meta_cluster, /raftz and statsz `jetstream` section have nats-server's shape and agree on leader, peers,
  current and lag; $SYS.REQ.SERVER.PING.RAFTZ is answered by all three. The scenarios (follow, lead, rolling,
  snapshot) agree as before (the scenario script now starts only nodes that are not running).

**Step 7a, the meta layer's state and snapshots** (2026-12-03; jetstream_cluster.go's applyMetaEntries,
processStreamAssignment, processUpdateStreamAssignment, processStreamRemoval, processConsumerAssignment,
processConsumerRemoval, metaSnapshot, decodeMetaSnapshot, applyMetaSnapshot and monitorCluster's doSnapshot; raft.go's
CreateSnapshotCheckpoint and InstallSnapshot):
- **The state** (`meta_state.cee`): the stream assignments by account (the client's service account, else its
  account), each with its consumers, kept as nats-server writes them: the client, created time, the configuration's raw
  JSON, the group, sync subject. Meta entries are an op byte and json.Encoder's JSON: assignStream (0) replaces a
  stream and keeps its consumers, updateStream (11) only an existing one, removeStream (2) drops it; assignConsumer (1)
  and assignCompressedConsumer (9, an S2 stream) need their stream; removeConsumer (3) only when the group's name
  matches, or the created time does and is not zero. A snapshot entry replaces the whole state.
- **Snapshots:** the data is the S2 block of the writeableStreamAssignment array (empty without streams), the
  configurations' raw JSON written back as they came, and Go's map order not fixed. Taken as doSnapshot: forced after
  recovery, after peer entries and after a leader's snapshot applied as a follower; otherwise on becoming leader, every
  60 seconds and on shutdown (JetStream's task snapshots before it stops; `Cmd.Shutdown` closes its queue). A
  checkpoint needs something applied, the applied entry still in the log, and no catch-up running unless forced.
- **Not done yet:** the assignments are only kept, not acted on: this server neither creates the streams and consumers
  it is assigned nor answers the API as meta leader (a create sent while it leads goes unanswered, as before); those
  are the next parts of step 7.

What was run, 2026-12-03:
- `meta_state_tests.cee`: a snapshot nats-server wrote (a three-server cluster with an R3 file stream and an R1 memory
  stream, a consumer on each) decodes to 2 streams and 2 consumers, and its JSON written again is byte for byte what
  nats-server's own s2.Decode gives (raftdump's new `snapshot-data` line, scratchpad); our S2 block decodes to the same.
  The entries' rules on synthetic entries.
- Mixed clusters (cs ns ns): follow, lead, rolling and snapshot agree across the three nodes; every snapshot this
  server wrote passes its checksum and decodes in nats-server's code with the streams created (6, 2, 1 and 7). A new
  scenario, `oursnap`: a nats-server follower stops, a stream is created without it, the nats-server leader stops,
  and the follower comes back to this server as the only possible leader, which compacts on becoming leader; the
  follower is caught up with our snapshot (its first append did not match, a snapshot and peer state followed) and
  ends with the stream it never received as an entry. A create sent before nats-server's first election ends gets no
  answer: two empty logs do not form a quorum (runAsCandidate), so the scenarios now wait for a leader first.

**Step 7b, R1 streams placed on this server** (2026-12-03; jetstream_cluster.go's processStreamAssignment,
processClusterCreateStream, processUpdateStreamAssignment, processClusterUpdateStream, processStreamRemoval,
processClusterDeleteStream, processStreamLeaderChange, createRaftGroup, selectPeerGroup, handleClusterStreamInfoRequest;
jetstream_api.go's sendAPIResponse; events.go's processNewServer; opts.go's server_tags). Recorded first by tracing a
three-server nats-server cluster with an R1 stream placed on n1 by a tag (raft/trace7b.py, scratchpad):
- **Who answers what:** the meta leader takes create, update and delete (its checks: overlaps, storage changes),
  names and list; the stream's only peer makes the stream from the assignment and answers the create (did_create, or
  the info alone for the same configuration again), the update and the delete, and answers info, message get and
  delete, and purge itself. An R1 stream has no Raft group (createRaftGroup returns for one peer). The list's entries
  come from the stream's server through `$JSC.SI.<account>.<stream>`, a StreamInfo without `type` and with the static
  metadata only. Answers to an assignment's request go to the reply the meta leader saw, in the system account
  (sendAPIResponse publishes with no account). In a cluster a stream's info carries `"cluster":{"name","leader"}`.
- **This server** (`cluster_streams.cee`): the meta state reports what each entry changed (with the request's
  subject and reply, which entries carry and snapshots do not); a stream placed here alone is made from the
  assignment's configuration with its created time, brought to a new one, or dropped (removed, or placed elsewhere);
  a snapshot reconciles them all, unanswered. Answers are counted only when sent (not while the log is replayed). Its
  `$JSC.SI` subscription is held while the stream is here. Streams recovered from disk at start keep their placement
  and messages, and the assignments find them there.
- **Placement needs:** `server_tags` (trimmed, lowercased, once each; in /varz and in every event's server object),
  `placement` in stream configurations (cluster, tags, preferred; written after duplicate_window; a standalone server
  still refuses it), and JetStream's report from the start: statsz went out without its `jetstream` section until
  JetStream's task first had work, and a server without it is not selectable (nodeInfo.selectable), so creates were
  refused as "peer offline". A server seen for the first time now gets this server's statsz at once
  (processNewServer).
- **Not done yet:** JetStream's advisories (stream actions and API audits; this server sends none, as before, alone or
  clustered); the account usage updates (`$JSC.ARU`, binary, every second); an assignment this server cannot carry out
  is not reported back (`$SYS.JSC.STREAM.ASSIGNMENT.RESULT`); consumers on these streams, streams with more replicas
  (their Raft groups) and the API as meta leader are the next parts.

What was run, 2026-12-03:
- trace7b.py (create, create again, publishes with a duplicate and a wrong expected sequence, info, names, list,
  message get, update, an update changing storage, message delete, info with subjects, purges, a missing stream, an
  overlapping create, delete, info and names after) on ns ns ns and cs ns ns, memory and file storage: the answers
  and the cluster's `$JSC`/`$SYS.JSC` traffic the same, but for `_nats.ver` (nats-server's is a -dev build) and the
  advisories. restart7b.py (an R1 file and an R1 memory stream across n1's restart; the file stream deleted while n1
  is down): the same (messages kept on file, a memory stream empty again, the deleted stream's directory gone when n1
  is back). Both start n1 with n2 and n3 and restart n1 when it wins the first election (a fresh cluster's first
  leader depends on which servers' votes count; this server does not answer the API as meta leader yet).
- `jetstream_tests.cee`'s `placementIsKept` (nats-server's assigned configuration written back byte for byte),
  `meta_state_tests.cee` (the changes and their replies).

**Step 7c, R1 consumers on those streams** (2026-12-03; jetstream_cluster.go's processConsumerAssignment,
processClusterCreateConsumer, processConsumerLeaderChangeWithAssignment, processConsumerRemoval,
processClusterDeleteConsumer, handleClusterConsumerInfoRequest, sendConsumerAssignmentDelete; consumer.go's
deleteNotActive; client.go's processMsgResults and jsAckDeliverIdx). Traced first (raft/trace7c.py: durable, the same
create again, an update by another filter, info, names, list, pulls and an ack, an ephemeral that expires, a push
consumer whose interest comes later, delete, a missing consumer, the stream deleted with its consumers):
- **Who answers what:** the meta leader takes create, delete, names and list (its entries come from the consumer's
  server through `$JSC.CI.<account>.<stream>.<consumer>`); the consumer's server makes it from the assignment (with
  the meta leader's name for an ephemeral and the assignment's created time) and answers the create (the consumer's
  info, also for the same configuration again and for an update), the delete, info, and the pulls on the consumer's
  own subject. A cluster's consumer info carries `"cluster":{"name","leader"}` after num_pending.
- **Inactivity:** an ephemeral (or any assigned consumer) gone inactive is not deleted where it is: its server asks the
  meta leader (`$SYS.JSC.CONSUMER.ASSIGNMENT.DELETE` with account, stream, consumer and created time), keeps it until
  the removal is applied, and asks again after 30 seconds (consumerNotActiveStartInterval). A mirror's or a source's
  own consumers are not assigned and go as before.
- **Deliveries across servers:** a delivery is routed by its deliver subject (pa.subject) and shown with the stream's
  subject (pa.deliver). On a route, leaf or gateway it goes by the deliver subject with the shown one after the ack
  reply's `@` (`$JS.ACK....@o1.b`); the receiving server matches on the routed subject and shows the one after the
  `@`, the reply without it. Both sides were missing here: messages pulled or pushed from this server reached a client
  of another server under the deliver subject (the inbox), and nats-server's deliveries to this server's clients would
  have shown the inbox too.
- **Push consumers made from an assignment:** their deliver subjects' interest is asked of the router and watched by
  JetStream's task after the work that made them (as for push consumers recovered at start).
- **Not done yet:** as in 7b, the advisories; a consumer assignment this server cannot carry out is not reported back
  (`$SYS.JSC.CONSUMER.ASSIGNMENT.RESULT`); consumers with more replicas.

What was run, 2026-12-03:
- trace7c.py on ns ns ns and cs ns ns, memory and file storage: the answers, deliveries and the cluster's
  `$JSC`/`$SYS.JSC` traffic the same, but for `_nats.ver`, the advisories and the ephemeral's random name; an
  ephemeral's delete is asked about 3.9 seconds after its create with a 3-second threshold on both. restart7b.py with
  a durable consumer on the file stream (two pulled, one acked): its delivered and ack floor positions and pending
  counts the same after this server's restart.
- `cluster_tests.cee`'s `jsAckRepliesCarryTheShownSubject` (jsAckDeliverIdx's rules).

**Step 7d, JetStream's advisories** (2026-12-03; jetstream_events.go, stream.go's sendCreateAdvisory,
sendUpdateAdvisoryLocked and sendDeleteAdvisoryLocked, consumer.go's sendCreateAdvisory, sendDeleteAdvisoryLocked,
processNak, processTerm, sampleAck, notifyDeliveryExceeded and decStreamPending, jetstream_api.go's sendAPIResponse and
sendJetStreamAPIAuditAdvisory, client.go's processServiceImport and getClientInfo). This server sent none before, alone
or clustered. Traced first on one nats-server (adv/trace7d.py: account info, stream create, the same again, an update,
a refused update, a missing stream, names, publishes, a durable with max_deliver 2 and sample_freq 100%, an update of
it, an ack, two naks to max deliver, terms with and without a reason, an ephemeral that expires, deletes, purge, a
stream that keeps `$JS.EVENT.ADVISORY.STREAM.>`, a push consumer on a stream deleted with it, a mirror, a pending
message removed by max_msgs, a message get):
- **API audits** (`$JS.EVENT.ADVISORY.API`, api_audit): one for each answer counted in the API's statistics
  (sendAPIResponse, sendAPIErrResponse, sendAPIHdrResponse), with this server's name (s.Name(): server_name, else its
  id), the requester, the subject, the request's payload (omitted when empty) and the answer. A message get and a pull
  have none. The requester is the Nats-Request-Info that nats-server's import of `$JS.API.>` (shared) adds: a client's
  start, host, cid, account, user, name, lang and version, rtt, this server and its cluster, kind Client and client
  type nats (a leaf's server is its CONNECT's name, kind Leafnode); JetStream's own requests (a mirror's or a source's
  consumer) are the stream's internal client (kind JetStream, no host) for a create and the account's (kind Account)
  for a delete. An assignment answered here (step 7b, 7c) is audited with its subject and the assignment's client.
- **Stream actions** (`$JS.EVENT.ADVISORY.STREAM.CREATED|UPDATED|DELETED.<stream>`, stream_action create, modify,
  delete): a create that makes a stream (not the same configuration again), an update that applies, a delete (after
  its consumers').
- **Consumer actions** (`$JS.EVENT.ADVISORY.CONSUMER.CREATED|DELETED.<stream>.<consumer>`): a consumer made (a
  mirror's too), deleted by the API, by inactivity or with its stream. Alone, an update or the same create again sends
  none; clustered, each assignment answered here sends a create (processConsumerLeaderChangeWithAssignment).
- **Deliveries:** a nak of a pending message (MSG_NAKED: consumer and stream sequences, deliveries), a +TERM
  (MSG_TERMINATED, the reason after it trimmed, omitted when empty; sent whether or not it was pending), a message at
  max deliver (MAX_DELIVERIES: stream sequence and deliveries, once, when the redelivery is looked at or its ack wait
  ends), an explicit ack of a pending message sampled by sample_freq (`$JS.EVENT.METRIC.CONSUMER.ACK`: ack_time, from
  delivery; `N%` or `N`, ParseInt's 32 bits, random below 100 when under 100).
- **A pending message removed from the stream** (max_msgs, a message delete): decStreamPending terminates it at once,
  scoped to that message, with "Unacknowledged message was deleted"; its ack floor moves as nats-server's does (this
  server left it pending until its redelivery before). The same reason goes with a redelivery that finds its message
  gone.
- nats-server encodes an advisory only when someone listens; this server publishes it regardless, which reaches the
  same subscribers (a stream that keeps advisories among them).
- **Not done yet:** a JWT user's name_tag and tags in the requester; the terms of checkStateForInterestStream ("Message
  deleted by stream limits"); pause, pinned and unpinned advisories (pause_until and priority groups are not
  implemented); leader elected and quorum lost (no replicated groups yet); restore and snapshot advisories (no
  snapshots of streams yet); the domain leader, server removed, out of storage and API limit advisories. Clustered: a
  request a client of another server sends arrives here in its account without the Nats-Request-Info header (nats-server
  sends it in the system account with the header, step 7e), so its audit's client is `{}`.

What was run, 2026-12-03:
- trace7d.py on nats-server and this server: the same events, keys in the same order, the same fields, but for the
  ephemeral's and the mirror consumer's random names, the event ids and times, and the stored stream's bytes (an
  RFC3339Nano time has no trailing zeros).
- raft/trace7c.py on ns ns ns and cs ns ns: the same `$JS.EVENT` traffic, but for which of n2 and n3 is the meta leader,
  the order of events within a step, and the audits of info requests a client of n2 sent n1 (the client `{}`, above).
- `jetstream_tests.cee`'s `sampleFrequencyIsParseIntOfThePercent` (Go's ParseInt values) and `termReasonsAreTrimmed`.
- raft/scenario.py follow lead rolling snapshot oursnap: RESULT same for each (the one "no answer", create A1 via n2,
  as in 7c); the full regression (imp/full.sh) as 7c but for the unit tests, 144 passed, 0 failed, 0 sweep failures.

**Step 7e, the API through the system account** (2026-12-03; jetstream.go's
enableAllJetStreamServiceImportsAndMappings and enableJetStreamInfoServiceImportOnly, jetstream_api.go's
setJetStreamExportSubs, apiDispatch, getRequestInfo and sendAPIResponse, client.go's processServiceImport and setHeader).
nats-server's API is one subscription on `$JS.API.>` in the system account (sysSubscribe, which routes carry); every
other account imports it (shared), and the import's own subscription is not sent to routes. Before, this server
subscribed in each account and sent that interest to the routes, so a request a client of nats-server made reached it
in its account without a requester (its audits had the client `{}`, 7d), and a request one of its own clients made
never reached a nats-server: a stream create sent here while a nats-server led the meta group had no answer. Now:
- **Each account's request** on `$JS.API.<...>` (not `$JS.API.CONSUMER.MSG.NEXT.` nor `$JS.API.DIRECT.GET`, which
  the consumer's and the stream's own subscriptions take, processServiceImport's checkJS) from a client, a leaf or
  JetStream itself (a mirror's or a source's consumer) goes into the system account under the same subject, with
  the requester's client info in `Nats-Request-Info` (getClientInfo(true), as 7d wrote it) and its reply mapped to a
  new `_R_.` subject there for one answer (two minutes; a `$JS.ACK.` reply is kept). The header is set as
  client.setHeader does: every earlier copy removed (a forged requester is replaced), the new one at the header's
  end, and a header left with only its line starts again from `NATS/1.0`. Requests from routes and gateways are not
  imported (they come in the system account).
- **The system account's subscription** takes this server's and the other servers' requests alike: the account is
  the header's `svc`, else its `acc` (an unknown account: no answer); META.LEADER.STEPDOWN, SERVER.REMOVE,
  SERVER.EVACUATE, META.RESCUE and `$JS.API.ACCOUNT.` are left to their own subscriptions. Without a header, only
  `$JS.API.INFO` is the system account's own (JetStream not enabled for it); anything else a client or a leaf here
  sent in the system account is refused with a `system_response` (503 10039), its audit (in the system account, not traced) with the
  client `null` as sendAPIErrResponse(nil, ...) writes it.
- **Every answer** goes in the system account (sendInternalAccountMsg(nil, ...)), the reply leading back.
- Without a system account each account keeps its own subscription, as before.
- The error answers of STREAM.NAMES and LIST and CONSUMER.NAMES and LIST end with `"streams":null` or
  `"consumers":null` (the lists' json tags have no omitempty); a non-JetStream account's names request showed it.
- **Not done yet:** the JetStream domain's API mappings (`$JS.<domain>.API.>`), and the leaf connections' deny of
  `$JS.API.>` in the accounts when JetStream is reached through the system account.

What was run, 2026-12-03:
- adv/trace7e.py on nats-server and this server alone (a system account client watching `$JS.API.>` and `_R_.>`,
  account info, a stream create, info with a forged requester and with another header, a non-JetStream account's info
  and names, the system account's own requests with and without a requester (an account, a service, an unknown
  account), a request without a reply, a pull and a direct get, a meta stepdown): the same, but for client ids, rtts
  and start times.
- adv/trace7d.py again: as in 7d (random names only).
- raft/trace7c.py on cs ns ns against ns ns ns: the same `$JS.EVENT` traffic but for random names and the order within
  a step; the info audits of a client of n2 that 7d left `{}` now name it. trace7e1.py (trace7c.py driven through n1,
  this server, while n2 or n3 leads the meta group): the same as nats-server's, the stream created through n1 included.
- imports_tests.cee: `requestInfoHeaderIsSetAtTheEnd` (client.setHeader's cases), `jetStreamImportLeavesPullsAndDirectGets`
  and `requestAccountPrefersTheService`.
- raft/scenario.py follow lead rolling snapshot oursnap: all the same; "create A1 via n2" and "create A2 via n2" got
  no answer, the known gap while this server leads the meta group (seen in 7a, 7b and 7d too). imp/full.sh: as in 7d
  but for the unit tests, 149 passed (3 new).

**Step 7f, the meta leader's stream API** (2026-12-03; jetstream_api.go's jsAccountInfoRequest,
jsStreamCreateRequest, jsStreamUpdateRequest, jsStreamDeleteRequest, jsStreamNamesRequest, jsStreamListRequest and
jsStreamInfoRequest in clustered mode; jetstream_cluster.go's jsClusteredStreamRequest,
jsClusteredStreamUpdateRequestLocked, jsClusteredStreamDeleteRequest, jsClusteredStreamListRequest, isLeaderless,
selectPeerGroup, createGroupForStream, groupNameForStream, setPreferredMember and the encode*StreamAssignment
functions; server.go's nodeInfo, events.go's remoteServerUpdate and remoteServerShutdown). Until now a request this
server took as meta leader went unanswered (the scenarios' "create A1 via n2: no answer"). Now (`meta_api.cee`):
- **Raft's Propose:** the leader appends one normal entry and sends it (`propose`); the node also says whether it
  knows no leader and when it was made (isLeaderless's grace of lostQuorumInterval, 10 s).
- **Which server answers:** INFO, STREAM.CREATE, UPDATE, DELETE, NAMES and LIST are the meta leader's; the others
  stay silent, unless the group has had no leader for 10 s, when every server answers 503 10008 ("JetStream system
  temporarily unavailable"). STREAM.INFO of a stream with no assignment: the meta leader says 404 10059, a leaderless
  server 503 10008 (nats-server delays that one by 500 ms; this server does not); an assigned stream's info stays its
  leader's (7b).
- **Create:** the configuration checked as a standalone create checks it (placement is allowed when clustered), an
  existing assignment with the same configuration proposed again with its group, sync subject and created time (a
  different one refused, 400 10058), the subjects checked against the account's other assignments (400 10065), and
  a new group placed: selectPeerGroup over the meta group's peers in a random order, keeping those in the request's
  cluster (or the placement's), heard from (a statsz with JetStream's config and stats; this server's own node is its
  report), without `!jetstream`, with the placement's tags (a `!` tag excludes) and room for max_bytes; online first,
  then the most room (max_memory or max_storage less the larger of used and reserved), then the fewest streams. No
  peers: 400 10005 with selectPeerError's text ("no suitable peers for placement, tags not matched ['nope']"). The
  group is `S-R<n><M|F>-` and 8 random characters, the one peer preferred (else a random online one); the sync
  subject `$JSC.SYNC.` and 8 random characters. The entry is the op byte and json.Encoder's object with its newline:
  the requester (Nats-Request-Info without jwt and issuer_key, forProposal), created, the configuration (static
  metadata only), group, sync, subject and reply. The members answer it once applied (7b), as with a nats-server
  leader.
- **Update:** not found 404 10059; the configuration checked against the assigned one (configUpdateCheck), the
  subjects against the others; the group kept without its preferred peer, sync and created kept, proposed as
  updateStreamOp (11). A move (a new placement), a change of replicas or of retention is not proposed yet: no answer.
- **Delete:** not found 404 10059; else the assignment's group, configuration and created time with an empty sync,
  proposed as removeStreamOp (2).
- **Names** from the assignments (a stream without subjects matches the filter by its name), in name order, 1024 a
  page. **List** asks each assigned stream's leader for its info (`$JSC.SI.<account>.<stream>`, the reply on
  `$SYS._INBOX.<this server's hash>.<8 random>`, which JetStream subscribes once), and answers when all have come or
  after 4 s, by name, the consumer counts the assigned ones, those not heard from as `missing`. A list's error answer
  has `"streams":[]` (jsStreamListRequest starts with an empty list; 7e wrote null for it, standalone too).
- **Account info** clustered: the streams and consumers the meta group assigned and what their max_bytes reserve
  (times the replicas); memory and storage are still this server's own.
- **The servers' view** (`placement.cee`): the router passes each `$SYS.SERVER.<id>.STATSZ` and `.SHUTDOWN` it
  hears to JetStream, which keeps each server's name, cluster, tags, JetStream config and usage, and whether it shut
  down (nodeToInfo); the server's own tags come from server_tags.
- **Not done yet:** consumers through the meta leader (CONSUMER.CREATE, DELETE, NAMES, LIST, and the consumer info of
  an unassigned stream); inflight proposals (a second create of the same stream before the first applies is checked
  against the assignments only); account limits (max_streams, reservations) before proposing; offline peers
  (allPeersOffline: a stream whose peers are all gone is listed as missing after 4 s rather than at once, and its
  update is not refused); R>1 groups are placed as nats-server places them but this server does not run them;
  `$JSC.ARU`, so the meta leader's account info counts only its own API calls and storage; the unique_tag,
  max_ha_assets and a peer's lag in placement; this server's max_memory is 256 MiB (it does not know the system's
  memory), against nats-server's three quarters of it, so memory streams without tags favour nats-server's nodes.

What was run, 2026-12-03:
- f7/entries.py (scratchpad): a sys client records the meta group's append entries while an APP client creates
  (placed by tag, again, overlapping, nowhere, anywhere), updates, asks for names, the info of a missing stream, lists
  (all, of nothing, from 1), account info and deletes; ns ns ns against cs ns ns with this server led into meta
  leadership (META.LEADER.STEPDOWN with a preferred peer). The entries and the answers are the same but for times,
  ids, random group and sync names; the stream placed by storage alone goes to the node with the most room, which
  differs from run to run (each node's max_storage is three quarters of the disk's space when it started); the
  account info's API total misses the calls other servers answered (`$JSC.ARU`).
- f7/alone.py: one node of three, before and after lostQuorumInterval: INFO, NAMES, LIST, CREATE, DELETE and
  STREAM.INFO the same as nats-server's (nothing at first, then 503 10008).
- raft/trace7c.py and trace7e1.py on cs ns ns: as in 7e (random consumer names only); adv/trace7d.py and trace7e.py:
  as in 7e.
- meta_api_tests.cee: `proposalClientDropsTheJwt`, `listInfosTakeTheAssignedConsumers`,
  `peerErrorsReadAsNatsServerWritesThem` and `peersSortByRoomThenStreams`.
- raft/scenario.py follow lead rolling snapshot oursnap: RESULT same for each; creates through n2 while this server
  leads are now answered (21 streams created).
- imp/full.sh: 153 unit tests pass, 0 sweep failures; every suite as in 7e but for one case of routes (mutualboth),
  which differed once and was the same in three runs after (timing; routes do not touch the meta group).

**Step 7g, the meta leader's consumer API** (2026-12-03; jetstream_api.go's jsConsumerCreateRequest,
jsConsumerDeleteRequest, jsConsumerNamesRequest, jsConsumerListRequest and jsConsumerInfoRequest in clustered mode;
jetstream_cluster.go's jsClusteredConsumerRequest, jsClusteredConsumerDeleteRequest, jsClusteredConsumerListRequest,
createGroupForConsumer, groupNameForConsumer, encodeAddConsumerAssignment, encodeDeleteConsumerAssignment and
processConsumerAssignmentDelete; jetstream_versioning.go's copyConsumerMetadata). Until now a consumer request this
server took as meta leader went unanswered. Now (`meta_consumers.cee`):
- **Which server answers:** CONSUMER.CREATE (and DURABLE.CREATE), DELETE, NAMES and LIST are the meta leader's; a
  leaderless group's servers answer 503 10008 (names and list with `"consumers":[]`). A create's body is read
  first, so every server answers one that is not JSON. A direct consumer is its stream leader's (not handled
  clustered yet), a direct sourcing one too when its stream is limits'; otherwise the meta leader's, made a durable
  with flow control (as jsClusteredConsumerRequest upgrades it).
- **Create:** the subject's checks as standalone (`jsConsumerReqCheck`, now shared), the stream's assignment (404
  10059), the defaults and checks against the assigned stream's configuration, the stream identity a sourcing
  request may expect, the stream's max_consumers against its assigned consumers that are not direct or sourcing
  (400 10026). An assigned consumer of that name: its metadata's required level copied (copyConsumerMetadata), create
  with another configuration refused (400 10148), an update checked (checkNewConsumerConfig), its group and created
  time kept; a change of replicas is not proposed yet (no answer). A new one: update refused (400 10149), a group of
  the stream's online peers (`C-R<n><M|F>-` and 8 random characters, the stream's cluster, the peer preferred; none:
  503 10023), an ephemeral named with 8 random characters unique among the assigned, a work queue's rules against
  the assigned consumers (10098, 10101, 10099, 10100). The entry is assignConsumerOp (1) and the assignment as
  json.Encoder writes it: client (forProposal), created, name, stream, consumer (static metadata only), group,
  subject, reply. The consumer's member answers once it applies (7c).
- **Delete:** stream 404 10059, consumer 404 10014; else the assignment's group, configuration and created time
  with this request's requester, subject and reply, as removeConsumerOp (3).
- **Inactive consumers:** every server subscribes to `$SYS.JSC.CONSUMER.ASSIGNMENT.DELETE`; the meta leader proposes
  the removal when the assignment's created time is the one asked about, with the assignment's own requester and
  subject (kept as the entry or snapshot carried them) and no reply.
- **Names** from the assignments, every consumer, by name, 1024 a page; **list** asks each consumer's leader
  (`$JSC.CI.<account>.<stream>.<consumer>`, the 7f gather and inbox) and answers when all have come or after 4 s; a
  stream with no assignment lists nothing (total 0), as jsClusteredConsumerListRequest does.
- **Info** of a consumer with no assignment: the meta leader says the stream (10059) or the consumer (10014) is not
  found, a leaderless server 503 10008 (nats-server delays it 500 ms; this server does not); an assigned consumer's
  info stays its leader's, and a leaderless server that does not hold it says 503.
- **Found on the way, standalone too:** names and list errors end in `"consumers":[]` (the response starts with an
  empty list), and an offset past the end is answered as the end. The API's JSON errors are unmarshalRequest's
  json.Decoder's: " at offset N" after a syntax error (nats-server adds it), what follows the first value read as
  another value ("invalid character 'x' looking for beginning of value at offset 14" rather than "after top-level
  value"), a body of white space empty. A pull request's (json.Unmarshal) keeps the old text.
- **Not done yet:** inflight proposals; account limits (max_consumers, max_ack_pending) and the server's default
  consumer limits; allPeersOffline (an update of a consumer whose peers are all gone is not refused, a listed one is
  missing after 4 s rather than at once); scale up and down; `$SYS.JSC.CONSUMER.ASSIGNMENT.RESULT` (a member's
  failure to create) and `.CREATE`; direct consumers in a cluster; the consumer list's `offline` map; several JSON
  values in one request (nats-server's decoder reads them all, later fields winning; this server refuses the second).

What was run, 2026-12-03:
- f7/centries.py (scratchpad): streams on n1 (one of them work queue, one with max_consumers 1), then durable
  creates (again, other configuration with create, update), an ephemeral, a legacy durable, a filtered one, on a
  missing stream, an update of a missing consumer, deliver last per subject unfiltered, work queue consumers, over
  the limit, names (from 2, of a missing stream), lists, infos, deletes, account info and a named ephemeral left
  inactive for 1 s; ns ns ns against cs ns ns with n1 led into meta leadership: the entries and answers the same
  but for times, ids, random group and ephemeral names. ns ns ns against ns cs ns with n2 leading (this server
  proposes, nats-server's n1 holds the consumers): the same but for the account info's API total (`$JSC.ARU`).
- f7/alone.py with the consumer requests added: the same as nats-server's, early and late.
- f7/sa.py, sa3.py: standalone names and list errors and offsets, and 21 bodies that are not JSON, the same as
  nats-server's (one, white space only, was not before).
- meta_consumers_tests.cee: `consumerReplicasFollowTheStream`, `metadataCopiedFromTheAssignment`,
  `consumerSubjectsSplit`, `decoderErrorsCarryTheirOffset`.
- Regression (f7/reg7g.sh): trace7c and trace7e1 (cs ns ns), adv trace7d and trace7e (cs), entries.py (cs ns ns, n1
  leading): the same as before but for times, random names and placement (the consumer advisory and the API audit
  come in either order, as they do from nats-server); scenario.py follow, lead, rolling, snapshot, oursnap: all the
  same; full.sh: 157 unit tests pass, every comparison the same (mutualboth's one difference in 7f did not recur).

**Step 7h, replicated streams** (2026-12-03; jetstream_cluster.go's createRaftGroup, processClusterCreateStream,
processClusterUpdateStream and processClusterDeleteStream for a group, monitorStream's applying,
applyStreamEntries, applyStreamMsgOp, processStreamLeaderChange, sendStreamLeaderElectAdvisory, clusterInfo,
replicas, processClusteredInboundMsg, encodeStreamMsgAllowCompress and decodeStreamMsg, jsClusteredMsgDeleteRequest
and jsClusteredStreamPurgeRequest; jetstream_batching.go's checkMsgHeadersPreClusteredProposal and commitSingleMsg;
stream.go's setLeader and processJetStreamMsg's clustered form; raft.go's CampaignImmediately and Peers). Until now
a stream placed on several servers was not run here. Now (`stream_groups.cee`):
- **The group:** a stream assignment with this server among several peers makes the stream here (no answer, no
  advisory, its subjects not subscribed) and queues its group; the task reads the group's directory
  (`<store>/jetstream/$SYS/_js_/<group>`) on a worker thread and starts the node, bootstrapped with the assignment's
  peers when the directory has no peer state; the preferred peer of a new group campaigns after 50 ms. The groups'
  messages, timers and campaign interest are driven as the meta group's are. A removal deletes the node (its
  subscriptions end, its directory goes) and the stream; the leader answers (every member when there is none) and
  only the leader sends the delete advisory.
- **Applying:** streamMsgOp (and compressedStreamMsgOp, S2) entries: skipped when the stream has the sequence
  already (the leader's sequence less clfs), a skip for an empty one, else processJetStreamMsg in its clustered form:
  the checks the leader made before proposing are not made again (sealed, sizes, the headers' expectations,
  deduplication, rollup permission); the expected last message id and the store's limits still are, and a failure
  counts in clfs. Flow control replies are the leader's. deleteMsgOp removes or erases; purgeStreamOp purges as
  requested, below the leader's last sequence when no sequence is named. Only the leader answers (the PubAck, the
  delete's and the purge's, audited with the entry's requester and subject, in the system account for an `_R_.`
  reply), and only outside the replay at start; republishing is the leader's.
- **Leadership:** the leader subscribes the stream's subjects (once; a stream recovered from disk at start gives
  them up as a follower), sends the leader elected advisory (in the stream's account and the system's with the
  account, the replicas as Peers() reports them: all peers, this one too), and the first leader answers the create
  (did_create) and sends the create advisory; a server that saw another leader first does not. Stepping down gives
  the subjects up and forgets what was in flight.
- **Proposing:** a publish to a stream this server leads is checked as checkMsgHeadersPreClusteredProposal checks
  it (sealed, size, header size, counters, expected stream, TTLs, message ids: duplicates answered with their
  sequence, ids in flight refused 409 10158; the stream source header, the expected last sequence against clseq and
  per subject against what is in flight, schedules, rollups; discard new's limits with what is in flight), then
  proposed with the untransformed subject after clseq (the last sequence plus clfs), and acknowledged once applied.
  A follower drops publishes. MSG.DELETE and PURGE on the leader propose streamMsgDelete and streamPurge (the
  requester, the API subject and reply, the last sequence and the request as json.Encoder writes them).
- **Answers:** info, message get, delete and purge of a replicated stream are its leader's; a follower is silent,
  $JSC.SI too. The info's cluster section is clusterInfo's: the cluster, raft_group, leader, leader_since,
  system_account, traffic_account and the replicas.
- **Not done yet:** snapshots of a group (doSnapshot and the stream state snapshot) and the catch-up of a lagging
  member past the leader's log (`$JSC.SYNC`, processSnapshot, runCatchup): the log only grows, and a member that
  needs a snapshot is not caught up; STREAM.LEADER.STEPDOWN on this server's leader; the lost quorum advisory;
  scaling a stream up or down, moves and peer removal; replicated consumers (an R>1 stream's consumers are not run
  here); interest and work queue retention on replicated streams; mirrors and sources replicated; inflight message
  counters and schedules; a memory stream's group log is a file log here (nats-server keeps it in memory);
  `$JSC.ARU`.

What was run, 2026-12-03:
- f8/sentries.py (scratchpad): a sys client records the stream groups' entries and an APP client its answers and
  advisories while an R3 stream is made, published to (with a message id, again), a message deleted and one
  removed, info, a purge by filter, a publish, a purge, a get and the delete; with STEPTO the leadership is moved to
  a server first (STREAM.LEADER.STEPDOWN) and info, a publish and a get follow. ns ns ns against ns ns cs and cs ns
  ns, memory and file, with this server leading and following, and taking over after a stepdown (f8/cmp8.py,
  section by section): the same but for the peers' order in the group's peer state entry (Go's map order, which
  varies between nats-server's own runs).
- f8/restart8.py: an R3 file stream, three messages, n1 stopped, two more and a delete, n1 started again, two more,
  the leadership moved to n1, its info and every message read back, a publish: ns ns ns against cs ns ns, the same
  but for the version string (`2.16.0` against the nats-server build's `2.16.0-dev`).
- stream_groups_tests.cee: `streamMsgEntryLayout`, `streamMsgEntryRoundTrip`, `largeStreamMsgsCompressed`.
- Regression (f8/reg7h.sh): the 7c and 7e1 raft traces, the 7d and 7e advisory traces, the 7f meta entries (cs ns
  ns, both) and the five raft scenarios (follow, lead, rolling, snapshot, oursnap: all `same`) as at 7g but for
  random names, placement and the API count that follows placement; the full suite as at 7g but for the three new
  tests (157 → 160 passed).

**Step 7i, a stream's leader steps down** (2026-12-03; jetstream_api.go's jsStreamLeaderStepDownRequest and
getStepDownPreferredPlacement, raft.go's StepDown and isFollowerCaughtUpLocked, jetstream_cluster.go's
isGroupLeaderless). `$JS.API.STREAM.LEADER.STEPDOWN.<name>`:
- **Who answers:** a standalone server says clustering is required (503 10010). Clustered, the meta group
  leaderless is unavailable everywhere (503 10008); a stream with no assignment is not found by the meta leader
  (404 10059) and unanswered elsewhere; then the API level (412 10185) and the account (503 10039); a stream on one
  server answers success; a replicated stream's group leaderless past the grace is unavailable (503 10008), and
  only its leader goes on.
- **The request:** a JSON object or array is decoded as unmarshalRequest decodes it (unknown fields and wrong kinds
  are 400 10025 with the decoder's text); anything else asks for nothing. A preferred server is its peer in the
  group (400 10005 `preferred server "x" is already leader` or `not known`); without one, a random online peer
  other than this one in the cluster and with the tags asked for (400 10005 `no replacement peer connected`).
- **Stepping down:** the leader sends a leader transfer entry to the preferred peer when it is live (heard from
  within three heartbeats and online), else to the first live peer that is caught up (not being caught up, and
  its last acknowledged index at least what it had to reach, `ci`, now kept per peer), else the first live one;
  then it is a follower with no leader known, answers success, and gives the stream up as 7h does.
- **Not done yet:** isGroupLeaderless's startup threshold for a group that had a leader (the grace is the group's
  age alone here); the consumer and meta stepdowns.

What was run, 2026-12-03:
- f8/stepdown8.py (scratchpad): an R3 stream, then the stepdown with the leader named, an unknown server, a number,
  an unknown placement field, an unknown field, bad JSON, another cluster, a missing stream (the leader unmoved),
  no body and this cluster (moved each time), and a publish: ns ns ns against cs cs cs, cs ns ns, ns cs ns and
  ns ns cs, the same but for which server led first.
- f8/sentries.py with STEPTO=n1: cs cs cs (this server leading, handing over to one of its own), ns cs ns and
  cs ns cs against ns ns ns: the same but for the peers' order in the peer state entry, the leader n1 after.
- A standalone server of each: the same 503 10010 answer.
- nats_core's tests: 160 passed.

**Step 7j, a stream group's snapshots and catch-up** (2026-12-03; jetstream_cluster.go's monitorStream doSnapshot
and its thresholds, stateSnapshot, processSnapshot, processSnapshotDeletes, calculateSyncRequest,
processCatchupMsg, handleClusterSyncRequest, runCatchup, encodeDeleteRange; store.go's EncodedStreamState and
DecodeStreamState; avl's SequenceSet Encode and Decode; raft.go's Applied/Processed counts). In `stream_catchup.cee`:
- **The snapshot:** the stream's state as EncodedStreamState writes it (magic 42, version 1: messages, bytes, first
  and last sequences, clfs, the number deleted, then the deleted sequences as one AVL sequence set, the memory
  store's form; the tree is built as inserting them in order builds it, so the bytes are nats-server's). Decoding
  takes both versions (the sources' state read past), sequence sets of either bucket size and run length blocks
  (the file store's form).
- **When:** as monitorStream does: after applying, when the log indices applied since the last snapshot reach
  65,536 or their share of the log's bytes passes 8 MB (Applied's counts, `compactable`), or clfs grew; on the
  timer (2 minutes and up to one more); on becoming leader with none yet; forced when the server stops. Not while
  the log is replayed or a catch-up runs. The raft layer's snapshotApplied compacts the log as before.
- **A follower given a snapshot** (from the leader's raft catch-up, or its own at start): the stream compacted to
  the snapshot's first sequence, the sequences it deleted removed, clfs taken from it; when the stream ends before
  the snapshot does, the later committed entries wait (PauseApply; a leader steps down first) while it asks the
  stream's sync subject (the assignment's `sync`) from a new `$JSC.R.` inbox for `{"peer","first_seq","last_seq",
  "delete_ranges":true,"min_applied"}`. Messages come stored at their sequence and time (stream message and
  compressed ops; a skip; a delete range's run), each acknowledged to its reply; an error is sent back as the
  reply's body and the request made again. The empty message ends it: done at the snapshot's last sequence, else
  asked again (two seconds after the request at least). Stalled (5 s to start, 10 s between messages): asked again.
  Then the waiting entries are applied.
- **A leader asked** (it listens on the sync subject while it leads): nothing when it has not applied the
  follower's snapshot index yet; a step down when asked past its stream's end; else one catch-up a peer: messages
  from the first sequence asked to the last, each with a `$JSC.ACK.<id>.<length>` reply, runs of missing sequences
  as one delete range (`{"First","Num"}` JSON, a single one as a skip message), sent while under 256K messages and
  64 MB in flight (8,192 a step here), more as acks come or every 500 ms; the empty message at the end (or past the
  stream's end). A follower's error stops it, as do 10 s without acks.
- **A difference kept:** nats-server stops a replicated stream (a critical write error on every member) when an
  applied message fails its expected last message id; this server counts it in clfs and goes on, as 7h does.
- **Not done yet:** the legacy JSON snapshot; giving up after three tries (the stream reset); a lagging peer's
  catch-up count in the info's lag; the sources' state in the snapshot; snapshots' failed-count forcing; a memory
  stream's group log is still a file log here.

What was run, 2026-12-03:
- stream_catchup_tests.cee: `seqSetsAsNatsServerEncodes` (lengths and FNV-1a hashes of nats-server's own
  encodings, made by a Go program in the scratchpad, one node to 21), `streamStatesRoundTrip`.
- **Snapshot and catch-up sessions** (a probe on three servers: an R3 stream given 1,500 messages of 8,000 random
  bytes with one follower stopped, so the leader snapshots past 8 MB, then the follower restarted; a system client
  watching `$JSC.>`; each member's stream state after): file storage with this server as the stopped follower
  (cs,ns,ns), as the leader's peers (ns,cs,cs) and alone (cs,cs,cs) gives the same sync request, the same
  messages and acks, the same empty end and the same final states as nats-server alone (ns,ns,ns); only the
  snapshot's index (1,070 against 1,075, the batching of proposals) and `min_applied` differ. Memory storage,
  cs,ns,ns and ns,cs,cs: the same final states; this server as the restarted follower asks twice (1 to 5, then 6
  to 1,075), since its memory stream's group log is a file and keeps the snapshot it took on stopping.
- **The earlier sessions again:** the raft scenarios (follow, lead, rolling, snapshot, oursnap: the same), the 7c
  and 7e traces, the advisory traces, the meta entries and the consumer entries (the same but for random names,
  round trip times and the order of one concurrent entry), 7h's entries (cs,ns,ns; cs,cs,cs with a step down to
  n1: the same but for peer order), 7h's restart and 7i's step downs (the same).
- `ceesafec test` in nats_core: 162 passed.

**Step 7k, replicated consumers** (2026-12-04; jetstream_cluster.go's processClusterCreateConsumer,
monitorConsumer, applyConsumerEntries, applyConsumerMsgOpLocked, processReplicatedAckLocked,
processConsumerLeaderChange, sendConsumerLeaderElectAdvisory, processClusterDeleteConsumer; consumer.go's setLeader,
readStoredState, updateDelivered, updateAcks, updateSkipped, addReplicatedQueuedMsg, sendPullStatus,
add/removeClusterPendingRequest, checkPendingRequests, stopWithFlags; jetstream_api.go's
jsConsumerLeaderStepDownRequest; jetstream.go's signalPullConsumers; raft.go's stepdownRaftNodes). In
`consumer_groups.cee`:
- **The group:** a consumer whose assignment has several peers, this server among them, is made here as a follower
  (no subscriptions, no deliveries, no timers; its store empty) and gets a Raft group as a stream does (the
  assignment's group, its preferred peer campaigning first); the groups are the streams' (JsGroup with the
  consumer's name). A consumer read back from disk that the meta layer says is replicated becomes a follower.
- **The leader** (setLeader): the store's state taken (readStoredState, the pending check within 500 ms to 1.5 s),
  or, when the store has none, its starting sequence chosen then and proposed (updateSkipped); its subscriptions,
  push setup and inactivity timer; the pull requests a former leader had (prm) told `409 Leadership Change`; the
  leader elected advisory (the consumer's account and the system's); the first leader answers the create and sends
  the create advisory. A follower forgets what only a leader keeps.
- **Proposals:** what changes the store is proposed instead of applied (delivered: uvarints and a varint time;
  acks: uvarints and a 1 for explicit; skip: little endian; pull requests added and removed, with their reply),
  queued while the work at hand runs and proposed together after it (ProposeMulti); every member, the leader too,
  applies them to its store as they commit. A delivery of a consumer that acks (without flow control) goes out once
  its delivered entry commits, and a pull status to the same reply after it; an ack's reply once the ack commits.
- **Snapshots:** the store's state as o.dat holds it, once 1,024 entries (with some bytes) or 64 KiB were applied
  since the last, not within 10 s of it unless forced; on the timer (2 minutes and up to one more); at shutdown. A
  follower's store takes a snapshot unless its own is newer.
- **Answers:** info is the leader's (its cluster section the group's); a delete is answered by the leader, which
  steps down first (a leader transfer), and sends the delete advisory; the group's directory goes.
- **CONSUMER.LEADER.STEPDOWN:** as the stream's (7i): the leader hands over to the placement's server or a live
  peer; a consumer the meta layer does not have is refused by every server (404 10014); an R1 consumer's server says
  success; standalone, 503 10010.
- **Shutdown, for every consumer and group:** the waiting pull requests of consumers not replicated by their own
  configuration hear `409 Server Shutdown` with what they still wanted (signalPullConsumers); the meta group and
  every group this server leads hand over to a live peer (stepdownRaftNodes), so a stream led here no longer waits
  for an election when this server stops (found by the snapshot probe: 1,200 of 1,500 publishes were lost while
  the others elected). 7j's own step downs (a leader given a snapshot past its stream, a stalled catch-up) now pick
  a live peer as well: they were given no online peers, so they stepped down without a transfer.
- **Not done yet:** interest and work queue retention for replicated consumers (processReplicatedAck's stream acks
  run on the leader at once); reset (resetSeqOp) and sourcing consumers; scaling a consumer up or down; the lost
  quorum advisory; replicated memory consumers' group logs are files here; a consumer's peer removal.
- **A difference found, not of this step:** a service import's response that reaches this server over a route goes
  only to this server's subscribers of the reply; nats-server forwards the mapped reply to the other servers'
  subscribers too (seen with several clients on the same inbox; unique inboxes are unaffected).

What was run, 2026-12-04:
- consumer_groups_tests.cee: `consumerEntriesAsNatsServerWrites` (the delivered, acks and skip entries against
  nats-server's own encoders, a Go program in the scratchpad).
- The consumer groups' raft traffic decoded (`$NRG.AE.C-*`) with a pull consumer's fetches, acks with and without a
  reply, a nak, info, a push consumer that acks all, and the deletes, against three nats-servers: the same entries,
  answers, deliveries and advisories for cs,ns,ns, ns,cs,ns and cs,cs,cs, file and memory storage; with the pull
  consumer's leadership moved to n1 midway, for cs,ns,ns, ns,cs,cs and cs,cs,cs.
- Failover: two fetched, one acked, a pull request left waiting, the consumer's leader stopped; the new leader's
  info, the redeliveries after the ack wait, the acks, the old leader back and one more message, in every
  arrangement with this server leading, following or stopped: the same as nats-server's but for placement (the
  peers' order and which server led).
- Snapshots: 1,500 messages fetched and acked one by one with a member stopped, which then needs the leader's
  snapshot, then leads: the same for cs,ns,ns, ns,cs,ns (a nats-server installed this server's consumer snapshot)
  and cs,cs,cs (but for a placement-dependent "already leader" answer).
- Earlier steps again: 7c and 7e1 traces, 7d and 7e advisories, the 7a scenarios (follow, lead, rolling, snapshot,
  oursnap: the same), the full suite (163 tests pass; nothing else changed), 7h entries cs,ns,ns (no section
  differing), 7i stepdown in cs,cs,cs (only the peer state's order of peers), restart and stepdown (the same), 7j
  snapshots cs,ns,ns (only `min_applied`, which varies from run to run: 110 and 115 in two runs of this server).

**Step 7l, a stream scaled up and down** (2026-12-04; jetstream_cluster.go's desired state: raftGroup.Desired,
withDesired, populateOrigin, jsClusteredStreamUpdateRequestLocked's replica change, reconcileDesiredStreamAssignment,
reconcileDesiredState, processUpdateStreamAssignment, processClusterUpdateStream, monitorStream's migration timer,
switchStreamWriteMode, switchStreamToReplicated/Local, runStreamMigration, removeEvictedPeers, extendPeerSet,
selectPeerToAdd, sortScaleDownPeers, selectScaleDownPeers, selectPeerToRemove, canRemovePeer, peerPositions,
processClusterStreamStateRequest, clusterInfo's DesiredClusterInfo, selectPeerGroup's existing peers; raft.go's managed
groups: observed learners, ScaleUp, ProposeAddPeer/RemovePeer, LearnerProgress, IsFollowerCaughtUp, SendSnapshot,
LogDrained). What nats-server 2.16 does, as a trace of three of them showed (R1 to R3 to R1, R3 to R2 to R3):
- **The meta leader** proposes a change of replicas as the assignment with a desired group: scaling up, the current
  peers and as many new as selected (selectPeerGroup with the existing ones first), a group of one renamed (not
  the Raft layer's yet) and its peer preferred; scaling down, all current peers marked scale_down; the origin (peers,
  cluster, replicas, placement) recorded once. The assignment's peers stay as they are.
- **The stream's leader** drives it, on a timer (50 ms after an event, 500 ms otherwise, 5 s while it waits on the
  meta leader), one step a time, each a request to the meta leader ($SYS.JSC.STREAM.ASSIGNMENT.RECONCILE: account,
  stream, id, term, scale_down_peers, meta_peers, members, match): record my leadership term; the assignment grown
  to the desired peers; the learners that caught up added (EntryAddPeer, the most caught up heard from last first),
  with the members' stores asked where they are ($JSC.SI.<account>.<stream> with {"state":true}, every member
  answers {"peer","state"}); the peers kept when scaling down (the leader, then online members by lag); the members
  not desired removed one at a time (EntryRemovePeer), each followed by the assignment's peers; and, peers matching,
  the assignment settled (desired state gone, preferred dropped, a group of one renamed again).
- **One replica to more:** the stream gets a Raft group of itself (writes stay local), which sends the store's
  state through the log (an EntrySnapshot) before writes go through it; the new peers join as learners (managed
  groups: a peer heard from is not added by the Raft layer) that observe (do not campaign) until added, and catch
  up from that snapshot ($JSC.SYNC). **More to one:** once the log is drained the writes become local again (a
  leader elected advisory), and the group goes when the assignment settles.
- **Answers and advisories:** the update is answered by the stream's leader as the first desired assignment is
  applied, its cluster info with the desired state (created, cluster, desired peers but not while scaling down, the
  origin's replicas and placement; for one scaling up from one replica: the new group, no leader); an update
  advisory for every assignment update the leader applies (also those that change nothing it holds).
- **Fixes on the way:** an update of a replicated stream through this server's meta leader was refused as
  standalone (10074); a new leader's snapshot waited for nothing, so it was taken later and larger (nats-server's
  is at its first applied entry, which a rejoining peer then replays from the log rather than a stream catch-up);
  JetStream's own sends do not reach its own subscriptions, so this server answers its own state request and, as
  meta leader, takes its own reconcile requests directly.
- **Not done yet:** streams with consumers (the meta leader's remapConsumerAssignments, consumers' own desired
  state and migration, a scale down held by a consumer); moves (a placement change, cancel move); retention
  changes; the migration status in the cluster info (rg.migration); evicted peers on followers
  (checkEvictedPeers); peer removal (STREAM.PEER.REMOVE, SERVER.REMOVE); META.LEADER.STEPDOWN on this server's
  meta leader; legacy moves.

What was run, 2026-12-04:
- meta_scale_tests.cee: `desiredGroupRoundTrips` (groups as nats-server's meta leader wrote them, desired state
  included, taken apart and written again byte for byte) and `reconcileSteps` (a term recorded, a scale down's
  peers taken, the assignment shrunk with its members, settled). 165 tests pass.
- The scaling traced (meta entries, the stream group's entries and membership changes, the reconcile requests, the
  state requests and answers, the catch-ups, answers and advisories), section by section against three
  nats-servers with the same placement steps, R1 to R3 to R1: with a nats-server meta leader, this server the
  stream's leader (ns,cs,ns) or an added and removed peer (ns,ns,cs); with this server's meta leader, cs,cs,cs,
  cs,ns,ns, ns,cs,ns; memory storage ns,cs,ns and cs,cs,cs. R3 to R2 to R3: ns,cs,ns and cs,cs,cs. What differs is
  placement and timing: which peer caught up or was removed first, the desired peers' order (nats-server's meta
  leader shuffles), whether both new peers had caught up when members were first reported, and whether the meta
  leader still held a preferred peer (nats-server's meta leader drops it once it follows the stream's elected
  leader; it keeps it when it leads the stream, as this one does).
- Earlier steps again: the 7a scenarios (the same), the full suite (only the count), 7h entries cs,ns,ns and 7i's
  stepdown in cs,cs,cs (the peer state's order, which a nats-server leader writes from a map and changes from run
  to run), restart and stepdown (the same), 7j snapshots (only `min_applied`), 7k's consumer entries cs,ns,ns (no
  section differing) and failover cs,ns,ns (placement only).

**Step 7m, the meta leader steps down** (2026-12-04; jetstream_api.go's jsLeaderStepDownRequest with
getStepDownPreferredPlacement). $JS.API.META.LEADER.STEPDOWN from the system account is answered by this server
when it is the meta leader (meta_leader_stepdown_response): the API level required, the placement's preferred
server (400 10005 "preferred server "n1" is already leader" or "not known"), else a random online peer in the
cluster and with the tags (400 10005 "no replacement peer connected"), bad JSON 400 10025; then the leadership handed
over (a leader transfer entry). A request from another account (through the system account's import, its requester
in the header) and one to a server that is not clustered get no answer. Until now the router dropped the request.

What was run, 2026-12-04: a trace of the requests above (empty, to itself, to another named server, to an unknown
one, by cluster, by a tag nobody has, to another cluster, bad JSON, from an application account), as the system
user, on ns,ns,ns, cs,cs,cs and cs,ns,cs: the same answers and transfers, but for which server the random picks made
leader. Standalone: no answer from either.

**Step 7n, a scaled stream's consumers** (2026-12-04; jetstream_cluster.go's remapConsumerAssignments,
reconcileDesiredConsumerAssignment, switchConsumerWriteMode, switchConsumerToReplicated/Local, runConsumerMigration,
processConsumerAssignment's nudgeStream, consumerHostedPeers and the stream migration's consumer checks;
consumer.go's checkAndSetPendingRequestsOk). What nats-server 2.16 does, as a trace of three of them showed (an R1
stream with a durable pull consumer scaled to R3 and back):
- **The meta leader**, on each request of the stream's leader while the stream has a desired state that is not a
  pending scale down, remaps every consumer whose peers do not fit the stream's target peers: the kept peers, then
  the stream's (its members first, shuffled) up to the consumer's replicas (the stream's when 0), as the consumer's
  desired group (a group of one renamed, its peer preferred; peers the stream no longer has dropped and recorded as
  removed); not until all desired peers are the stream's and a quorum of them are members. These go out after the
  stream's own proposal, and the stream's desired state is not done (does not settle) while any consumer still has
  one. Peers still hosting a consumer are kept in the stream's assignment.
- **The consumer's leader** drives its group as a stream's leader does, on $SYS.JSC.CONSUMER.ASSIGNMENT.RECONCILE
  (account, stream, consumer, ...): its term, the assignment grown (only with peers the stream already has),
  learners added, members (all its Raft members, sorted) reported, peers removed, settled; a consumer of one replica
  sends its state through the log (EntrySnapshot) before updates are replicated, and one scaled down to one takes
  them back once its log is drained (a leader elected advisory).
- **The stream's leader** keeps peers that still host a consumer, and does not remove a peer while a consumer is on
  one outside its desired peers (nudging the meta leader instead); a consumer that finished converging wakes it.
- **Pull requests** of a consumer that scaled up from one replica are not replicated (pendingRequestsOk is set only
  when a leader takes over its group); found by this trace.
- **Fixes on the way:** a consumer assignment re-proposed with its original request's reply was answered again (a
  create advisory and answer); a consumer now remembers the request it answered.
- **Not done yet:** ephemeral consumers losing all their peers (deleted by the remap); consumers with their own
  replicas (num_replicas set) remapped to fewer; retention changes, moves, peer removal.

What was run, 2026-12-04: the trace (a memory stream with a durable pull consumer, R1 to R3 and back) on ns,ns,ns
against cs,cs,cs, ns,cs,ns and ns,ns,cs: the same consumer remaps, reconcile requests, learners, members, snapshot
entries and settling, but for placement and one timing: nats-server's stream leader settles a positions round
later after its consumer converges. Regressions: 165 package tests; the 7c and 7e1 traces, the 7d and 7e traces,
entries and centries (cs,ns,ns), the follow, lead, rolling, snapshot and oursnap scenarios (same), the full suite
(unchanged), sentries (peer-state order only), restart and stepdown (version only), snap8 (min_applied only),
centries and cfail9 (no difference), the 7l scale traces on ns,cs,ns and cs,cs,cs and R3 to R2 to R3 on cs,cs,cs
(placement and when the third peer is counted a member only), and the meta stepdown trace on cs,cs,cs (which
server leads only).

**Step 7o, peer removal** (2026-12-04; jetstream_api.go's jsStreamRemapPeerRequest, jetstream_cluster.go's
removePeerFromStreamLocked, remapStreamAssignment, reassignStreamPeers, checkEvictedPeers and removeStream; raft.go's
EvictPeers). What nats-server 2.16 does, as a trace of three of them showed (an R2 stream, with and without a
durable consumer: a follower removed, then another evacuated, then R3, where a removal has no replacement; and the
leader removed):
- **The meta leader** answers $JS.API.STREAM.PEER.REMOVE.<stream> and STREAM.PEER.EVACUATE.<stream> (others say
  nothing): the leaderless and API level answers, 10039, an empty request or no peer 10003, bad JSON 10025, no
  stream 10059, a server name (its hash) or peer id that is not a peer of the group or its desired state 10040, and
  503 10075 when no replacement can be placed (all replicas are required). The new group is the old one with a
  desired state: the peers kept and a replacement placed around them, skipping the removed one (the largest group
  placement allows); a removal drops the peer at once from the peers, the desired peers and the members and records
  it in `removed`, an evacuation leaves the group to migrate off it. It goes out as an assignment (op 0, not an
  update), then the remapped consumers (a removal's only).
- **The stream's leader** drives it as a scaling: its term, the peer removed from the Raft group, its state sent
  through the log when it is left the group's only member (a scale up from one), the replacement added, members
  reported, settled.
- **The removed server** drops the stream without advisories (removeStream: its consumers' neither); a leader
  there first hands its group to the assignment's preferred peer (a leader transfer entry).
- **A member left without quorum** (the leader removed): while the group has a desired state with removed peers, a
  follower checks on the migration timer; leaderless, with a meta leader, it evicts the removed peers it still
  counts as voters when the others could not reach quorum without them (EvictPeers: an uncommitted change about
  them reverted), then elects itself and drives the rest.
- **Fixes on the way:** a periodic snapshot counted as the term's snapshot (only a direct install or a sent one
  does: a checkpoint's does not), so a group left with one member did not send its state through the log.
- **Not done yet:** CONSUMER.PEER.REMOVE and EVACUATE, SERVER.REMOVE, excluded peers; ephemeral consumers that lose
  all their peers.

What was run, 2026-12-04: the three traces (a follower removed then another evacuated, the same with a durable
consumer, the stream's leader removed) on ns,ns,ns against cs,cs,cs, cs,ns,ns, ns,cs,ns and ns,ns,cs: the same
answers, assignments, peer removals, snapshot entries, leader transfers, evictions and settling, but for placement,
terms (the probe's consumer stepdown) and one timing (consumer_count in the consumer trace's positions answers);
the standalone answer (10010) against nats-server alone. Regressions: 165 package tests; the 7c and 7e1 traces, the
7d and 7e traces, entries and centries (cs,ns,ns), the follow, lead, rolling, snapshot and oursnap scenarios (same),
the full suite (unchanged), sentries (peer-state order only), restart and stepdown (version only), snap8
(min_applied only), centries (no difference), cfail9 (the stopped peer's lag, 8 and 12 against 10 and 14, when this
server led the consumer first: the same since 7k, not looked into yet), the 7l scale traces and the consumer scale
trace (placement and settling only, as in 7n), and the meta stepdown trace (which server leads only).

**Step 7p, a consumer's peer removal** (2026-12-04; jetstream_api.go's jsConsumerRemapPeerRequest,
jetstream_cluster.go's remapPeerFromConsumerLocked and remapConsumerAssignment). What nats-server 2.16 does, as a
trace showed (an R3 stream with R1, R2 and R3 durables: the errors, an R1 consumer's only peer removed, then
evacuated, an R2 consumer's follower removed, and a removal with no replacement):
- **The meta leader** answers $JS.API.CONSUMER.PEER.REMOVE.<stream>.<consumer> and CONSUMER.PEER.EVACUATE (others
  say nothing): the stream answers' errors, then no consumer 10014, a peer not in the consumer's group or its
  desired state 10040, and 503 10075 when the stream has fewer than two target peers, nothing changes, or the
  consumer would be left short of its replicas (the stream's for interest and work queue retention). The new group
  is the consumer's with a desired state: the peers kept and one replacement, picked at random among the stream's
  target peers it is not on (an online one first); a removal drops the peer at once from the peers and desired
  peers, records it in `removed` and takes it out of the members; a group left with no peers jumps to the desired
  ones, which start as members. It goes out as the consumer's assignment (op 1); the stream's is not touched.
- **The consumer's leader** drives it as a scaling (7n and 7o: term, assignment grown, peers added, members
  reported, the old peer removed, settled, a group of one renamed). A server without clustering answers 10010.
- **Fixes on the way:** a stream delete proposed the stored group, not the one held in memory, so a meta leader
  following the stream's group kept a preferred peer nats-server has dropped (setStreamAssignmentRecovering); the
  directory move had left the tests' and the conformance suite's TLS fixture paths at ../../CeeSafeLibs.
- **Not done yet:** SERVER.REMOVE and SERVER.EVACUATE, excluded peers; ephemeral consumers that lose all their peers.

What was run, 2026-12-04: the trace (f10/cpeer.py) on ns,ns,ns against cs,cs,cs and, with this server leading the
meta group, cs,ns,ns, ns,cs,ns and ns,ns,cs: the same answers, assignments, peer changes and settling, but for
placement, the order of an answer and its assignment, and the delete's preferred peer when the meta leader also led
the stream (kept, as nats-server's stream leader keeps it); the standalone answers against nats-server alone.
Regressions: 165 package tests (alloc sweep: 0 failures in 12,019 runs); the 7c and 7e1 traces, the 7d and 7e
traces, entries and centries (cs,ns,ns), the follow, lead, rolling, snapshot and oursnap scenarios (same), the full
suite (unchanged, tls and tlsverify rerun after the fixture fix), sentries (peer-state order only), restart and
stepdown (no difference), snap8 (min_applied only), centries (no difference), cfail9 (the stopped peer's lag, as in
7o), the 7l scale traces and the consumer scale trace (as in 7o), the meta stepdown trace (which server leads only),
and the 7o peer traces (pr and prl the same; prc only the stream group's preferred peer, which server leads, as in
7o).

**Step 7q, a server removed or evacuated** (2026-12-04; jetstream_api.go's jsLeaderServerRemoveRequest and
jsLeaderServerEvacuateRequest, jetstream_cluster.go's processRemovePeer, applyMetaEntries' EntryRemovePeer,
removePeerFromStreamLocked's exclude and reassignStreamPeers' excluded peers). What nats-server 2.16 does, as a
trace of four servers showed (n1 leading the meta group; an R1 stream held to n4 by a placement tag, with a
durable; an R3 stream on n4; an R3 stream on the three servers with tag x, n2 to n4; n4 evacuated, then another R3
stream placed on n4, then n4 removed):
- **The meta leader** answers $JS.API.SERVER.REMOVE and SERVER.EVACUATE from the system account only (another
  account's request, its requester in the header, is not answered; nor without clustering): the API level 10185,
  an empty request 10003, bad JSON, an unknown field or a field not a string 10025 (the request's fields are
  `peer`, the server's name, and `peer_id`, which wins), no such meta peer 10044, a removal while another waits
  10202.
- **An evacuation** moves every stream on the server (or headed there) off it at once, as STREAM.PEER.EVACUATE does
  but without requiring all replicas, and answers success: a stream given a replacement migrates to it; one that
  gets none still migrates off, the server recorded in the group's `excluded` while it misses peers (kept out of
  its placement, dropped once the group is whole or the server has left the meta group); one with nowhere to go
  (a placement tag only the server has) is left alone.
- **A removal** is proposed to the meta group (a peer removal entry) and answered once it commits. Then the
  removed server publishes $JS.EVENT.ADVISORY.SERVER.REMOVED in the system account (server, server_id, cluster,
  domain) and disables JetStream (here: no JetStream work and no timers from then on; nothing it led answers, so a
  stream left on it is deleted without an answer), and the meta leader moves every stream on it off at once (a
  removal: dropped from the peers and recorded in `removed`, consumers remapped), its streams' leaders driving it
  as a scaling.
- **Not done yet:** reconcilePeerAssignments (the meta leader healing groups with missing or stale peers on a
  statsz or a leader change, which also clears exclusions), the removed server's stored assets, META.RESCUE;
  ephemeral consumers that lose all their peers.

What was run, 2026-12-04: the trace (f10/srv.py) on ns,ns,ns,ns against cs,cs,cs,cs, cs,ns,ns,ns and cs,ns,ns,cs
(this server leading the meta group) and ns,ns,ns,cs (this server removed): the same answers, assignments,
exclusions, removals, advisory and settling, but for placement and what follows from it. When the evacuated
server led the migrating stream, it hands leadership to a desired peer, whose positions request finds the new peer
caught up, so the new peer is reported a member before the old one is removed (nats-server's trace, its leader
elsewhere, removed first). nats-server's meta leader never placed the R3 stream on this server in ns,ns,ns,cs:
placement ranks the servers by available store, which differs by a few kilobytes and does not change between
attempts.
Regressions (f10/reg7q.sh): the 7c and 7e1 traces, the 7d and 7e traces, entries and centries (cs,ns,ns), the follow,
lead, rolling, snapshot and oursnap scenarios (same), the full suite (unchanged from 7g, js 38 cases and kvcheck
the same), sentries (peer-state order only), restart and stepdown (no difference), snap8 (min_applied only),
centries (no difference), cfail9 (as in 7o), the 7l scale traces and the consumer scale trace (which peers placed
and in what order, as in 7o), the meta stepdown trace (which server leads only), the 7o peer traces (pr and prl: the
created stream's replica order only; prc: that, and the stream group's preferred peer, as in 7p) and the 7p consumer
peer trace (10 sections, 11 in 7p, placement and order only).

**Step 7r, missing and stale peers reconciled** (2026-12-05; jetstream_cluster.go's reconcilePeerAssignments,
processAddPeer, processPeerStatsz, seedNewPeers, processLeaderChange's reconcile, reassignStreamPeers with
minReplicas and ignored peers, remapConsumerAssignments' deleted ephemerals, ConsumerConfig.replicas). What
nats-server 2.16 does, as a trace showed (f10/rec.py: n1 to n4, n1 leading the meta group; an R3 stream on the
three servers tagged x, n2 to n4, with an R1 ephemeral and an R1 durable on n4 and an ephemeral of no replicas; n4
removed; a meta stepdown; n5, tagged x, started):
- **The meta leader reconciles** every stream when it becomes leader, and, for a peer that joined the meta group,
  once that peer's first selectable statsz arrives (at once if it already had one; a new leader waits on the meta
  peers it has no selectable statsz from). Each stream with peers no longer in the meta group, or fewer target peers
  than its replicas, is given a group placed around the peers it keeps: those gone removed at once (recorded in
  `removed`), the group grown toward its replicas as far as placement allows (all or nothing, walking down), and,
  for a joined peer, only that peer placed on (the others kept out). It goes out as an assignment (op 0); then its
  consumers are remapped onto the group it now has, as after a removal.
- **An ephemeral that loses all its peers** to a removal is deleted (op 3, after the remapped consumers), here and
  in SERVER.REMOVE and STREAM.PEER.REMOVE; a durable jumps to its new peers. The stream's own reconcile does not
  count a peer as held by an ephemeral being deleted.
- **Fixes on the way:** a consumer's replicas (targetReplicas) were the stream's for an old-school ephemeral (no
  replicas on a limits stream), which nats-server keeps at one, so a removal grew such an ephemeral to the stream's
  replicas; a consumer asking for more replicas than the stream has gets the stream's.
- **Not done yet:** the removed server's stored assets (step 7s), META.RESCUE.

What was run, 2026-12-05: the trace on ns,ns,ns,ns,ns against cs,cs,cs,cs,cs, cs,ns,ns,ns,ns (this server leading
the meta group at the removal), ns,cs,ns,ns,ns (leading it when n5 joins) and ns,ns,ns,ns,cs (n5): the same
assignments, deletion, reconciles and settling, but for placement (which peer the durable and the ephemeral land on,
peer order), and, where n4 had led the stream, its preferred peer dropped and a later term.
Regressions (f10/reg7r.sh): as for 7q. The follow, lead, rolling, snapshot and oursnap scenarios (same), the full
suite (unchanged), sentries (peer-state order only), snap8 (min_applied only), the 7l scale traces (which peers
placed and led), the meta stepdown trace (which server leads only), the 7o peer traces (pr and prl: no difference;
prc: one section, the stream group's preferred peer), the 7p consumer peer trace (10 sections, as in 7q, placement
and order only) and the 7q server trace (as in 7q, but for E's leader: elected off the evacuated server this time,
so no leader move, as nats-server when it does not lead).

**Step 7s, the removed server's meta state deleted** (2026-12-05; jetstream.go's disableJetStream(true), raft.go's
Delete):
- **The removed server,** once it has applied its own removal (and published SERVER.REMOVED), closes its meta node
  and deletes the group's directory, `<store>/jetstream/$SYS/_js_/_meta_`, after what the node still had to write. A
  restart then starts a new meta node and does not rejoin the group it was removed from. Its streams' groups and
  stored messages stay, as nats-server's do (shutdownRaftNodes stops them without deleting).
- **Not as nats-server:** a removed meta leader does not first hand over its leadership (meta.StepDown and up to two
  seconds' wait); the others elect a leader once it stops answering.
- **Not done yet:** META.RESCUE (done in step 7t).

What was run, 2026-12-05: the 7q server trace (f10/srv.py) on ns,ns,ns,ns and cs,cs,cs,cs, each in a fixed run
directory: on both, n4's store ends without `_js_/_meta_` and with the one stream group it held; the trace as in 7r
(E's leader off n4 this run, so no leader move). The trace now records where B and K were placed (the 7q and 7r
runs' `(B on )`), which accounts for most of their 42 and 44 differing lines. Unit tests 165 passed, the alloc
sweep 0 failures in 12019 runs, fmt clean.

**Step 7t, META.RESCUE** (2026-12-05; jetstream_api.go's jsMetaRescueRequest, raft.go's RescueQuorum,
expireRescueLocked, recalcQuorum and the candidate's vote count):
- **The request,** `$JS.API.META.RESCUE` from the system account (another account's gets no answer), is a broadcast:
  every server with a meta group applies it to its own node and answers with its `server` and `server_id`, errors
  included (the API level's 10185, an empty or `{}` request's 10003, the decoder's 10025 with Go's messages, a
  number that is not an int quoted as written).
- **The rescue** (`rescueQuorum` in `raft_run.cee`): refused, as 10224 "JetStream system rescue not applied: ..."
  with raft.go's reason, on a closed node, a quorum outside 1 to the current one, a known leader, a node that is not
  a voting member, and an empty log. Otherwise the quorum is lowered for five minutes and the election timer reset
  to a campaign's; while it lasts a candidate counts empty voters' grants (its own log not empty), recalcQuorum
  keeps the lowered quorum unless the natural one is no larger (which ends the rescue), and at expiry the natural
  quorum is back. The answer has `prev_quorum` and `new_quorum`; the META_RESCUE advisory
  (`$JS.EVENT.ADVISORY.SERVER.META_RESCUE`) is published first.
- **Reported:** `rescue` (when true) in the meta group of /jsz and statsz's `jetstream` section (InRescue).

What was run, 2026-12-05: a new trace (f10/resc.py) on ns,ns,ns and cs,cs,cs: the request's refusals from all three
servers while a leader is known, an account's request, then n2 and n3 stopped and n1, leaderless, rescued to 2 and
to 1: its answers and advisories, its /jsz (leader n1, quorum_needed 1, rescue true), an R1 stream made, a second
rescue refused (leader known), and n2 and n3 back as followers with quorum 2. The traces agree except the first
leader, timestamps and the version. The 7q server trace on cs,cs,cs,cs is unchanged from 7s's (and nats-server's).
Unit tests 165 passed, the alloc sweep 0 failures in 12019 runs, fmt clean.

**Step 8a, stream snapshots** (2026-12-05; jetstream_api.go's jsStreamSnapshotRequest and streamSnapshot,
stream_backup.go's streamSnapshotV2, the archive package):
- **The request** (`$JS.API.STREAM.SNAPSHOT.<stream>`): the API level's 10185, an empty or `{}` request's 10003,
  the stream's 404, the decoder's 10025 (unknown fields, and Go's messages for a value of the wrong kind), an
  invalid or reserved deliver subject's 10015. The answer has the stream's configuration as stored (no dynamic
  metadata) and its state (FastState's: subjects and deletes counted, consumer_count the store's consumers); the
  snapshot_create advisory follows, and snapshot_complete at the end (with the error, if any).
- **The snapshot** is nats-server's V2 form (V1's tar of the file store's directory is no longer written there):
  the archive (`NATSARC1`) of state.json, each consumer's configuration and state (`consumers/<name>`: pending and
  redelivered as Go's maps marshal, keys sorted as text; bounded by the snapshot's last sequence), each message, and
  the all-zero entry that ends it; S2 compressed in blocks of 1 MiB as Go's writer cuts them. Memory streams have
  snapshots too. The archive is made from the store as the chunks need it.
- **The chunks** (streamSnapshot): chunk_size (default 128 KiB, 1 KiB to 1 MiB) and window_size (8 MiB, 1 KiB to 32
  MiB) clamped; each full chunk's reply is `$JS.SNAPSHOT.ACK.<stream>.<nuid>.<size>.<index>`, the shorter last one
  has none, and every chunk (the last too) takes one of window/chunk slots, an ack giving one back. The end is an
  empty message: `NATS/1.0 204` once a full chunk went, none otherwise; `408 No Flow Response` when no slot is free
  and five seconds pass without an ack; `408 No Interest` when the deliver subject's interest changes once sending
  began. Without interest at first, the server waits up to two seconds for it, then sends regardless.
- **Not done yet:** the clustered snapshot's consumers (nats-server asks each consumer's leader for its info and
  rolls back delivered to the ack floor when acks are pending; here the stream leader writes its own consumers'
  state); jsck's checks (V2 has none); restores (step 8b).

What was run, 2026-12-05: a new trace (f11/snap.py) on one server, ns and cs: the request's errors, a file stream
with headers, a deleted message in the middle and one at the end, a pull consumer with an ack floor and a pending
ack and a push consumer, snapshotted with and without consumers and checked; with no subscriber; a memory stream
after a purge; an empty stream; a 40-message stream in 1 KiB chunks with a 1 KiB window, acked, not acked, the
receiver a second late, and the receiver gone after the first chunk. Each snapshot is decoded by
`bin/snaptool` (klauspost/compress v1.20.4 and nats-server's archive package, in the probes directory). The traces
agree (replies and advisories sorted within a step, as nats-server's race). Unit tests 167 passed (two new: the
archive's bytes and the consumer state's JSON against Go's), the alloc sweep 0 failures in 12097 runs, fmt clean.

**Step 8b, stream restores** (2026-12-05; jetstream_api.go's jsStreamRestoreRequest and processStreamRestore,
stream_backup.go's RestoreStreamV2, the archive package's Reader):
- **The request** (`$JS.API.STREAM.RESTORE.<stream>`, one server): the API level's 10185, 10039, an empty request's
  10003, the decoder's 10025 (unknown fields; the configuration's errors named `JSApiStreamRestoreRequest.config.`),
  the name's 10056 (the subject's when the configuration has none) and 10128, checkStreamCfg's errors, and a
  stream (or a restore) of that name already there: 10130. Every error answer carries `"deliver_subject":""`. Then
  the restore_create advisory, and the answer names `$JS.SNAPSHOT.RESTORE.<stream>.<nuid>`.
- **The chunks** go there, each with a reply, acknowledged with an empty message (after a failure too); one without
  a reply stops the restore (the subscription goes, so the end meets no responders); the empty one ends it, and
  its reply gets a stream_create_response: the stream's info, or the error (`restore failed: ...`, 500 10062; the
  10130 as itself). Five seconds without a chunk stop it, with no answer. restore_complete carries the bytes taken.
- **The reading** follows the input: the S2 stream (klauspost's reader: the identifier first, checksums, skippable
  chunks; `s2: corrupt input` and its crc and unsupported forms), then the archive entry by entry with Go's errors
  (EOF where it stops between entries, `archive: invalid archive stream` inside one): state.json checked (Go's
  checks and messages), the stream made but not yet working (no subscriptions; `jsMakeStream` without
  `jsActivateStream`), compacted to its first sequence; the consumers (configuration and state as written; an
  ephemeral stays one); the messages, gaps skipped, a message whose TTL passed kept only as its sequence, the ids
  of those in the duplicate window remembered; at the end entry the sequences up to state.json's last skipped.
  When the archive ends or fails the stream and its consumers start working (completeRestore): what was stored
  stays, as in nats-server. The stream's configuration is the request's, checked, without `_nats.req.level`
  (setStaticStreamMetadata is not applied to a restore), and the consumers' as in the snapshot.
- **Found on the way:** nats-server's recovery does not apply setStaticStreamMetadata either (the port did, which
  showed after a restart of a restored stream); a consumer's first pending check after its state is read is 0.5
  to 1.5 s away, or the ack wait when shorter (applyState), at recovery as well as after a restore (the port used
  the ack wait).
- **Not done yet:** the older snapshot form (V1: step 8c), the clustered restore, the account's limits,
  max_payload's check.

What was run, 2026-12-05: f11/rest.py on one server, ns and cs: the request's errors; S (as snap.py makes it)
snapshotted, deleted and restored in 1000-byte chunks, its messages, consumers and info, a publish after it and
the pending ack redelivered; the snapshot restored as a memory stream T; a memory stream's; crafted archives (by
Go's writer: out of order, no end entry, TTLs and a message id with a later duplicate, an ephemeral consumer with
deletes at the end, no state.json, a bad state, bad JSON, a consumer without state, a message where a consumer was
expected, sequence 0, a sequence below the first, nothing at all); garbage, half a snapshot, chunks without
replies, a stall; then a restart, and the restored file streams again. The traces are identical, and each server
restores the other's snapshot alike. f11/eph.py: restored ephemeral consumers (with and without pending acks,
pull and push) are deleted at the same times (within the threshold's jitter). Unit tests 169 passed (two new:
the S2 stream read back, the archive's entries), the alloc sweep 0 failures in 12132 runs, fmt clean.
Regressions (f11/reg8b.sh, as f10/reg7r.sh): the follow, lead, rolling, snapshot and oursnap scenarios (same), the
full suite (unchanged), and the cluster traces differing only where they did in 7r, in placement, order and which
server leads (restart8's create answered by a nats-server meta leader, so its `_nats.ver`; snap8's min_applied).

**Step 8c, V1 restores** (2026-12-05; stream.go's RestoreStream, Go's archive/tar Reader): a snapshot that does not
start with the V2 archive's magic is the older form, nats-server 2.12's and before: an S2-compressed tar of the
stream's file store directory (meta.inf, meta.sum, msgs/, obs/<consumer>/{meta.inf, meta.sum, o.dat}).
- **The tar** is read whole at the input's end (`rsTarEntries`): USTAR headers with their checksum (unsigned or
  signed), PAX `path` and `size` records, GNU long names; `unexpected EOF` for an entry or its padding cut short,
  `archive/tar: invalid tar header` for a bad one. An entry that is not a regular file, or whose name leaves the
  directory once cleaned, fails with `unexpected content (account=<name>)`, entry by entry as Go checks them.
- **The disk work** runs on the JetStream task's worker thread (the task may not block): the files written under
  `<store>/jetstream/<account>/__snapshots__/snap-<n>`, meta.inf read (`open ...: no such file or directory`, its
  JSON's errors), its name checked (`stream names do not match`), a stream of that name refused (10130), the
  directory moved to the stream's place (an old one there removed first) and read back as at start; the snapshot
  directory is removed afterwards. The chunk that ends the input is answered once that work is done.
- **The stream** is adopted as stored (recovery's `jsAdoptStream`), then, when the request's configuration differs
  from the stored one (reflect.DeepEqual), updated to it as an API update would be (`jsApplyCfg`, split out of
  `jsApplyUpdate`): limits apply once to what was stored. Advisories as Go sends them: STREAM.CREATED, then
  STREAM.UPDATED when it changed, then CONSUMER.CREATED for each consumer. The consumers are read from their files
  (an ephemeral stays one). A memory stream gets no messages but its consumers (their state not kept), and its
  files are removed (left, they would come back as a file stream at the next start).
- **A consumer without its meta.inf or meta.sum** (in name order, as os.ReadDir): the stream and the consumers
  before it are made and announced, then the stream goes without advisories (mset.stop(true, false)) and the
  answer is `error restoring consumer ["X"]: stat <path>: no such file or directory`.
- **Found on the way:** rebuildDedupe was missing at start: a stream read back now remembers its last message's id
  and the ids stored within the duplicate window (`jsRebuildDedupe`, in `jsAdoptStream`), so a duplicate published
  right after a restart (or a V1 restore) is caught as nats-server catches it. Replaying the stored records with
  the request's limits applied record by record removed too much (before the deletes were applied), which is why
  the request's configuration is applied as an update after the read.
- **Not done:** a V1 snapshot into an encrypted store (refused: `snapshots of the older form are not taken by an
  encrypted store`); the clustered restore, the account's limits and max_payload's check, as for V2.

What was run, 2026-12-05: f11/v1.py: snapshots S (headers, deletes, a pull consumer with an ack floor and a pending
ack, a push consumer, an ephemeral), S without consumers and T (a TTL and a message id) made by nats-server
v2.12.9 (built from its tag), then on one server, ns and cs: S restored (messages, consumers and info, a publish
after it, the pending ack redelivered), S as X, S without consumers with another configuration (subjects,
max_msgs 3, a description), S as a memory stream, half of S's snapshot, T (then a duplicate of its message id), S
again, a restart and all of it again. f11/v1x.py: crafted tars (a link entry, a path out of the directory, no
meta.inf, meta.inf not JSON, a consumer without meta.sum, a tar cut inside an entry). f11/rest.py (V2) again. The
traces are identical. Unit tests 170 passed (one new: the tar read, its errors and the path check), the alloc
sweep 0 failures in 12155 runs, fmt clean. Regressions (f11/reg8c.sh, as 8b's, on this build, as the start
changed): the scenarios the same, the full suite unchanged, the cluster traces differing in placement, order and
leaders only (the step-to sentries trace once found n1 already leading, so its stepdown was refused and the terms
after it are one lower).

**Step 8d, clustered snapshots and restores** (2026-12-05; jetstream_api.go's jsStreamSnapshotRequest and
jsClusteredStreamRestoreRequest, jetstream_cluster.go's monitorStream, processStreamRestore's callers,
requestConsumerAssignment and processConsumerAssignmentCreate).
- **Snapshots** are the stream leader's (the request is routed there, as STREAM.INFO is). The consumers written are
  the meta layer's (the assignment's, in its order; state.json's consumer_count is their number), each one's
  configuration from its assignment and its state asked of its leader on `$JSC.CI.<account>.<stream>.<consumer>`,
  one at a time, 2 seconds each: `{delivered, ack_floor}`, delivered taken back to the ack floor while acks are
  pending. A consumer that does not answer ends the transfer with `NATS/1.0 500 failed to get consumer state for
  'S > D'`. The response and its advisory go at once; only the archive waits for the answers.
- **The restore request** is the meta leader's alone (the others stay silent): the one server's checks, then a
  stream assigned or proposed of that name refused (10130), the group placed as a create's (10005 when it cannot
  be) with a preferred member and `scale_up` (only the preferred campaigns), and the assignment proposed with
  `restore_state`, the request's state (a zero one when it has none). The meta snapshot leaves it out, as
  nats-server's writeable assignment does.
- **On the members:** a single replica's peer starts the restore as the assignment is applied (live, not on a
  replay): the restore_create advisory with the requester's client info, the chunks' subject answered to the
  assignment's reply. A replicated stream's members make it empty; its preferred member, once it leads, restores
  into its own copy; then a snapshot entry in the log (SendSnapshot) brings the followers to it through their
  catch-up, and the leader's work follows (LEADER_ELECTED, then CREATED: addStream announces only a single
  replica's). Each restored consumer is then asked of the meta leader (consumerAssignmentCreate on
  `$SYS.JSC.CONSUMER.ASSIGNMENT.CREATE`, published so that the meta leader hears its own server too), with its
  state for a replicated stream (S2-compressed after the byte 1).
- **The meta leader** assigns such a consumer when its stream is assigned and it is not (the request's fields
  only), placed as a create's among the stream's peers, proposed with the state (then compressed, op 9). Its
  members take the state (setStoreState), and its first leader announces it (CONSUMER.CREATED, as for any new
  assignment in nats-server); a single replica's consumer, already there, is announced as the assignment is applied.
- **A failed restore** (a stall, bad data): the restore_complete advisory and the error to the last chunk's reply,
  as on one server; a replicated stream's group goes on the restoring server, which keeps what it restored, while
  its other members elect without it later (nats-server does the same).
- **Found on the way:** followers answered `$JSC.CI` too (an R3 consumer's state could come from a follower that
  had not applied its acks): only the consumer's leader answers now. A JetStream system message sent with
  `Cmd.JsSend` is not delivered to this server's own internal subscriptions; requests that the meta leader may
  have to hear from itself are published (`Cmd.JsPublish`), as the inactive consumer's delete request was.
- **Not done:** the consumer assignment request is sent once (nats-server retries every 5 seconds until it sees
  the assignment); a failed restore is not reported to the meta leader (streamAssignmentResult), whose answer to
  the request's reply the traces never showed; the restoring leader losing its leadership mid-restore. The port's
  /jsz has no account details yet, so each server's view in the traces comes from nats-server's servers only.

What was run, 2026-12-05: f12/crest.py on three servers (ns,ns,ns as the reference; cs,cs,cs; cs,ns,ns;
ns,cs,cs): an R3 stream S with deletes, a pull consumer with an ack floor and a pending ack and a push consumer,
snapshotted (its entries compared), deleted and restored as R3: its info, messages and consumers, each server's
view, a publish after it and D's redeliveries; restored as T (R1); a restore over S (10130); a stalled U (the
archive whole in one chunk, no end); S deleted and restored again from n3. The traces are the same but for
placement (which server holds T, which consumer's leader shares the stream leader's server and so announces its
deletion). Unit tests 171 passed (one new: restore_state and a compressed consumer assignment's state), the alloc
sweep 0 failures in 12313 runs, fmt clean. Regressions (f11/reg8d.sh, as 8c's, plus f11's single-server probes
and f12/crest.py on cs,cs,cs and cs,ns,ns): the scenarios the same, the full suite unchanged (171 passed, sweep 0
failures in 12315 runs), the cluster traces differing in placement, order and leaders only; f11/snap.py,
rest.py and v1x.py identical to nats-server, v1.py identical to step 8c's trace once its snapshots were made again
(T's message has a TTL of an hour, and the snapshots kept from 8c were older than that, so it had expired: as
nats-server would).

**Step 8e, an account's limits from the config** (2026-12-05; opts.go's parseJetStreamForAccount, jetstream.go's
selectLimits, checkLimits, checkBytesLimits, wouldExceedLimits, sufficientResources and JetStreamUsage,
jetstream_api.go's jsNonClusteredStreamLimitsCheck and tieredReservation, stream.go's addStream and
configUpdateCheck, consumer.go's setConsumerConfigDefaults and checkConsumerCfg).
- **The config:** an account's `jetstream` block may be a map of limits (max_memory, max_store, max_streams,
  max_consumers, max_ack_pending, the max stream bytes of each storage and max_bytes_required, with nats-server's
  other names for them); `enabled` gives the dynamic limits (all -1). cluster_traffic is refused as not supported
  yet. Each account keeps its limits as tiers (`jsTiers`): the config gives the flat one (""); JWTs will give R1,
  R3 and so on (8g).
- **Usage** is counted when asked, from the streams' stores (their bytes by storage), not kept as nats-server's
  per-tier counters: a publish already looks at every stream for its subject, and the counts cannot drift.
- **Checks**, where nats-server makes them: a create first checks the request as given (the streams in the tier,
  max_consumers against the account's, the bytes only when the request says its storage, as an unset storage type
  matches nothing), then checkStreamCfg's max_bytes_required (10113) and max stream bytes (10122), then after the
  existing-stream check the account's and the server's bytes (10028, 10047). An update checks only what its
  max_bytes grows by. A consumer's default max_ack_pending is the lower of 1000 and the account's, a higher one is
  10121, and a stream without its own limit on consumers takes the account's (10026). A publish to a stream without
  a group checks the server's storage (10023, insufficient resources), then the account's (10002, the message's size
  times its replicas).
- **Starting:** a single server whose accounts' limits add up to more than its memory or store does not start
  (nats-server's "Can't start JetStream" is fatal); the store is not checked while its limit is still dynamic.
- **Account info** shows the account's limits, and its memory and storage apart (storage was 0 before), and the
  reservations as flat limits count them (max_bytes times the replicas).
- **Found on the way:** the limits on memory now bind, and this server's memory limit without max_mem is nats-server's
  fallback (256 MB) rather than three quarters of the system's memory (see step 6c): memory streams past it are
  refused, as nats-server refuses them where it cannot read the system's memory.
- **Not done yet:** the limits in a cluster (the meta leader's checks with the assignments' counts, and usage
  added up across the servers: 8f), tiers and the `tiers` of account info (8g), the server's `limits` block
  (max_ack_pending, max_request_batch, default_max_consumers), and the log lines (resource limits exceeded).

What was run, 2026-12-05: f13/lim.py on one server, ns and cs: accounts with store, memory, streams, consumers and
max_ack_pending limits, with max_bytes_required and max stream bytes, and with none; account info; creates over
each limit and at it, an update over and under, the same create again, publishes past the account's memory and past
the server's, consumers over the account's max_ack_pending and its count, a stream deleted to make room; and an
account with more memory than the server, which stops it. The traces are identical. f11's single-server probes
(snap, rest, v1, v1x) unchanged. Unit tests 173 passed (two new: the account's jetstream block, and the max bytes
checks with accountReservation), the alloc sweep 0 failures in 12525 runs, fmt clean. Regressions (f11/reg8e.sh, as 8d's,
with f13/lim.py added and v1.py's snapshots made again before it): the scenarios the same, the full suite
unchanged, the cluster traces differing in placement, order and leaders only (the consumer failover found the
consumer's leader on another server, so another one was the server stopped); the single-server probes identical.

**Step 8f, an account's limits in a cluster** (2026-12-05; jetstream_cluster.go's jsClusteredStreamLimitsCheck,
tieredStreamAndReservationCount, processClusterCreateStream (the same assignment again), jsClusteredConsumerRequest's
counts and processStreamMsg's limit checks; jetstream.go's sendClusterUsageUpdate, updateUsage, remoteUpdateUsage
and jsaUpdatesSubT).
- **The meta leader's checks:** a create (after the overlap check), a restore (before the name check) and a scale-up
  count the account's streams and reservations from the assignments (the stream's own left out), against the
  account's limits only; an update checks what its max_bytes grows by. A consumer counts the stream's consumers and
  the tier's from the assignments, with nats-server's default of 1000 per stream.
- **Usage across the servers:** each server sends its usage of each account on `$JSC.ARU.<account>.<server>` (the
  little-endian records nats-server sends: memory, store, the API's counts, then each tier) every 1.5 s and on a
  change once 250 ms have passed, and keeps what the others send (`jsRemote`), from servers in the meta group only.
  A stream's leader checks a publish against the cluster's usage (10002) and its server's limits (10023) before it
  proposes. Account info in a cluster shows the cluster's memory, storage and API counts.
- **Found on the way:** the same create again in a cluster went unanswered; each member holding the stream now
  answers it with its info, as nats-server's do, but only when the assignment is the one it replaces exactly (its
  configuration and group, so a peer's removal, which assigns the same group with new peers, is still applied:
  the first try answered that too, and the probe of a leader's removal caught it). A restore on one server skipped
  the account's checks (8e).
- **Not done yet:** a restore's checks of the bytes it brings (a V2 snapshot's state, each V1 entry), proposals in
  flight in the leader's count, the leader stepping down when its server is out of resources, a member's own
  addStream failing on limits, a removed peer's usage dropped, the server's `limits` block; tiers (8g).

What was run, 2026-12-06: f13/climit.py, a three-server cluster with an account's flat limits (memory 8000, store
30000, three streams, two consumers): creates over and at the store with R3 reservations, the stream count,
max_consumers, the same create again, an update over and under, publishes to an R3 memory stream past the
account's memory as the cluster uses it, each server's account info, consumers past the count, a delete. Identical
to nats-server's with ns,ns,ns, cs,cs,cs and cs,ns,ns. f13/lim.py unchanged (identical). Unit tests 174 passed (one
new: the usage update's encoding, as nats-server's), the alloc sweep 0 failures in 12541 runs, fmt clean.
Regressions (f11/reg8f.sh, as 8e's with climit added; its cluster part again after the fix, reg8f2.sh): the
scenarios the same, the full suite unchanged, the cluster traces differing in placement, order and leaders only;
the single-server probes identical.

**Step 8g, JetStream in operator mode** (2026-12-06; accounts.go's updateAccountClaimsWithRefresh (the JWT's limits)
and configJetStream, jwt's IsJSEnabled, loadAccount and OperatorLimits.Validate, jetstream.go's
UpdateJetStreamLimits, sufficientResources and JetStreamUsage (tiers), consumer.go's replicas).
- **The limits from the JWT:** an account's JWT gives it JetStream when a tier's memory or disk is set (the flat
  limits' when it has no tiers); flat limits are used when it has no tiers (jwt's decoding drops them beside tiers),
  else each tier (R1, R3 and so on). Streams and consumers not set are 0 (no limit); the max bytes of a stream and
  max_ack_pending not set are -1. A tier named "" makes the JWT invalid. $G has no JetStream in operator mode.
- **Starting:** the accounts are enabled in order while their limits fit the server's memory and store; one that
  does not fit is logged (configJetStream's "Error configuring jetstream for account [key/name]") and gets no API
  at all (its requests have no responders), and the server starts.
- **Claims updates:** an account whose JetStream settings changed is configured again: a new account added, limits
  replaced when they fit (else the old ones stay), an account enabled (its API counts from 0) or disabled (its
  requests answered 10039, its streams' subjects given up until it is enabled again, when they take them back).
- **Account info** of an account with tiers: the totals, no limits, the reservations as max_bytes, and `tiers`,
  each tier it has limits for or use of (streams, consumers by their replicas, usage here and in a cluster
  elsewhere), ordered by name.
- **Found on the way:** an API request of an account without JetStream was counted in its API stats.
- **Not done yet:** a disabled account's streams are not unloaded (nats-server stops them; here they only give up
  their subjects), nor are its streams on disk loaded when an account is enabled later; an account disabled in a
  cluster; JetStream log lines from the JetStream task.

What was run, 2026-12-06: f13/oplim.py (one server, operator mode with a MEMORY resolver: accounts with flat limits,
with R1 and R3 tiers, without JetStream, with more memory than the server, with tiers that enable nothing, with flat
limits and a tier; account info, creates, publishes and consumers against them), f13/oplimu.py (the directory
resolver: claims updates lowering an account's limits, enabling one, making one fit, changing tiers, adding an
account, disabling one and enabling it again, with a publish to its stream between) and f13/opclim.py (three
servers, the tiered account: creates in each tier and in none, an update, publishes past R3's store, consumers by
replicas, each server's account info). Identical to nats-server's, the cluster one with cs,cs,cs, cs,ns,ns and
ns,cs,ns. The probes' JWTs are made by f13/jsjwt (Go, jwt/v2). Unit tests 175 passed (one new: the JWT's limits),
the alloc sweep 0 failures in 12573 runs, fmt clean. Regressions (f11/reg8g.sh, as 8f's with the three added): the
scenarios the same, the full suite unchanged, the cluster traces differing in placement, order and leaders only;
the single-server probes and every limits probe identical.

**Step 8h, JetStream domains over leaf nodes** (2026-12-06; leafnode.go's addLeafNodeConnection, the INFO and
CONNECT's domain and initLeafNodeSmapAndSendSubs' mappings; jetstream_api.go's generateJSMappingTable and the deny
lists; jetstream.go's setupJetStreamExports and validateJetStreamOptions' domain checks; server.go's leafNoCluster;
stream.go's pub ack).
- **The domain:** `jetstream { domain: ... }`, checked as nats-server checks it (`$JS.<domain>.API.>` a subject; no
  `.`, `*`, `>`; ACK, FC, SNAPSHOT and EVENT reserved). Clients' and leafs' INFO say `jetstream` and the domain, a
  leaf's CONNECT its domain; pub acks and account info say it.
- **Each leaf connection** (both sides), by the two domains: between different domains (or without JetStream here
  and no domain) an account's leaf is denied `$JS.API.>`, `$KV.>` and `$OBJ.>` both ways, and the local domain's API
  outward, logged as nats-server's "JetStream using domains"; the system account's is denied JetStream's own
  subjects too ("JetStream not extended, domains differ"). Within one domain an account's leaf is still denied the
  client API (the shared system account carries it).
- **The mappings:** with a domain, the system account maps `$JS.<domain>.API.>` to `$JS.API.>`, and an account with
  a leaf maps that domain's INFO, STREAM, CONSUMER, DIRECT, META, SERVER, ACCOUNT, `$KV` and `$OBJ` to the API (from
  its clients and its leafs); the leafs are told the mappings' subjects, so requests for a domain cross to it.
- **Found on the way:** a server with leaf remotes and no cluster names itself as its cluster in a leaf CONNECT
  (leafNoCluster), as nats-server does.
- **Not done yet:** extending a JetStream over a leaf (the system account shared within one domain: the meta
  group's observer mode; only the log line is there), default_js_domain and extension_hint; INFO's api_lvl.

What was run, 2026-12-06: f14/dom.py (a hub and a spoke in domains, the spoke's leaf binding an account, and with
SYS=1 sharing the system account: the API from each side without a domain, with each domain and an unknown one; a
stream made on the spoke from the hub, a stream on the hub, publishes across, infos, names, a consumer across; the
leaf log lines), also with neither in a domain, the spoke without JetStream, and the hub without a domain: identical
to nats-server's with cs,cs, cs,ns and ns,cs. The domain's config errors are nats-server's. Unit tests 177 passed
(two new: the leaf rules, the domain's checks), the alloc sweep 0 failures in 12765 runs, fmt clean. Regressions
(f11/reg8h.sh, 8g's with the domain probes in three mixes): the scenarios the same; the full suite unchanged,
leaf, leaf_accounts, leaf_cluster and gateway suites included (its js suite once differed by timing, and was the
same when run again); the cluster traces differing in placement, order and leaders only; the single-server probes
and every limits and domain probe identical.

**Step 8i, replicated mirrors and sources** (2026-12-06; stream.go's processInboundMirrorMsg and
processInboundSourceMsg clustered, skipMsgs, setLeader, the store's removal and message callbacks;
jetstream_cluster.go's deleteRangeOp, decodeStreamAssignment's fixCfgMirrorWithDedupWindow; jetstream_api.go's
jsConsumerCreateRequest for direct consumers and jsStreamInfoRequest's clusterWideConsCount). Found by kvcheck with
R3 buckets (kvcheck/cluster.sh, KVREPLICAS) in mixed clusters.
- **Mirrors and sources, replicated:** they run on the stream's leader alone (started when it leads, stopped when it
  no longer does, the sources' sequences read back from the store). A mirror's message is proposed at the origin's
  sequence and time, flagged as sourced; the sequences an origin skipped are one deleteRangeOp; a source's message
  goes through the leader's proposal checks as sourced (no TTL, counter or source header refusals).
- **Direct consumers in a cluster:** a mirror's or source's consumer request, which the meta layer leaves, is made by
  the origin stream's leader. Before, no server answered it, so a cs-led origin fed nothing.
- **Expiries with subject delete markers, replicated:** the leader proposes each one (the marker, or the delete
  without erasing) once until applied, `last` counted past those pending; followers expire nothing and keep their
  TTLs for when they lead. Before, a cs leader made the marker in its own store only.
- **Stream info's consumer_count**, clustered: the assignment's consumers, those placed on other servers too.
- **A mirror's duplicate window** is dropped from every stream assignment, as nats-server does.
- **Found on the way** (committed apart): a message delete the store refused (past the end, already gone) stopped
  the server, alone and applied on a follower; it is now answered with JSStreamMsgDeleteFailed. A js conformance case
  covers it.

What was run, 2026-12-06: kvcheck (KV, object store, consumers) with R3 buckets and streams on three servers, client
on n1, as cs,ns,ns, ns,cs,ns, ns,ns,cs and cs,cs,cs: identical to nats-server's, twice each (nats-server's own
reference stable over three runs). f15/mir.py (an R3 origin, an R3 mirror and an R3 source, publishes, leader
stepdowns of the mirror and the source): the same counts and sequences as nats-server's. Unit tests 178 passed (the
sourced flag, the mirror's window), the alloc sweep 0 failures in 12779 runs, fmt clean. Regressions (f11/reg8i.sh):
the Raft scenarios the same; the full suite unchanged
(js now 39 cases, all the same); the cluster traces differing in placement, order and leaders only, by about as
many sections as 8h's; the snapshot, restore, limits, operator and domain probes identical.

**Found while closing the phase: route pools.** With R1 buckets on cs,ns,ns, a bucket made right after the cluster
started lost its first put about one run in three ("no response from stream"). The cause was the route pool: when
both servers dialed each other at once, the port took a solicited connection whose slot 0 was already filled as the
duplicate and closed it, while the other server had kept that one and dropped its own, so neither had the slot; a
second later it was dialed again, and only then were the pool's other connections dialed. Until then an account
whose pool connection was missing had no interest across. nats-server's addRoute never takes a solicited pool
connection as the duplicate while a slot is free: it takes the first free one and names it in its INFO. The port now
does the same. f15/routes.py (three servers started at once, routez over time): the pool between a cs and an ns
server complete in about 1.2 s (2.3 s before; nats-server's own often 0.1 s, as one side's first dial is refused);
f15/first.py and kvcheck R1 on cs,ns,ns: no first put lost in eight runs.
The full suite unchanged, the Raft scenarios the same (f11/regpool.sh).

### Phase 4: where it stands (2026-12-06)

All eight steps are done: the memory and file stores (compression, encryption, recovery), JetStream on one server
(streams, consumers, retention, direct get, transforms, republish, TTLs, mirrors and sources, KV and object store
through nats.go), Raft and the meta group as a member of nats-server's, clustered JetStream (replicated streams and
consumers, leader moves, scaling, peer and server removal, META.RESCUE), snapshots and restores (V1 and V2, alone and
clustered), account limits (config and JWT, tiers, clustered usage), domains over leaf nodes and replicated mirrors
and sources.

**Done when:**
1. **nats.go's JetStream API gives the same results against both servers, on one server and in a mixed cluster.**
   kvcheck (nats.go v1.55.0's `jetstream` package and its legacy JetStream context; the program is outside this
   tree): publishing with acks and de-duplication, pull consumers (fetch, consume, next, acks), an ordered consumer,
   a push subscription, the key-value store (puts, creates and updates by revision, deletes, purges, history,
   watchers, keys, per-key TTLs and limit markers, compression, mirrors and sourced buckets) and the object store
   (puts and gets of several sizes, chunks, digests, metadata, links, deletes, watches, lists, sealed stores), in
   memory and file storage:
   - **One server:** the same 277 lines as nats-server's.
   - **A three-server cluster**, the client on n1, every bucket and stream R3: identical on cs,ns,ns, ns,cs,ns,
     ns,ns,cs and cs,cs,cs, twice each; and with R1 buckets (placed anywhere), identical on the same mixes.
     (f11/regpool.sh, after the route pool fix below the steps: R3 and R1, all four mixes, identical.)
2. **A stream directory moves between them.** kvcheck's persistence pass (a file bucket and an object store written
   by one server, read after a restart by the other, all four pairings): the same reads. Step 4's directories,
   written by either server and read by the other, encrypted and compressed included, and step 8's snapshots,
   restored by either.
3. **The conformance suites** give the same transcripts against both servers: the js suite (39 cases: the API,
   consumers, acks, retention, TTLs, direct get, transforms, mirrors and sources, limits) with phase 2's and phase 3's
   suites; and the cluster traces (the meta and group entries, advisories, catch-ups, scaling, peer removal,
   snapshots, restores, limits, domains) differ from nats-server's only in placement, order and leaders.

Found while closing: replicated mirrors and sources did not run (8i); a message delete the store refused stopped the
server (c0e2f81); a cs leader's subject delete markers stayed in its own store; the clustered consumer_count; the
route pool's slots (above).

Still open from phase 4 (none blocks phase 5):
- **Not implemented:** consumer pause and priority groups (pinned, overflow) and their advisories; message
  scheduling; extending a JetStream over a leaf (the meta group's observer mode), default_js_domain and
  extension_hint, INFO's api_lvl.
- **Clustered, not done:** inflight proposals in the meta leader's checks; allPeersOffline (a stream or consumer
  whose peers are all gone shows as missing after 4 s, not at once) and the consumer list's offline map; moves (a
  placement change, cancel move), retention changes and the migration status; ephemeral consumers that lose all their
  peers; interest and work-queue retention for replicated consumers (their stream acks run on the leader at once);
  scaling a consumer on its own; a group reset after three failed catch-ups; the legacy JSON snapshot; a memory
  stream's or consumer's group log is a file here; a removed meta leader does not hand over its leadership first.
- **Snapshots and restores:** a clustered snapshot's consumers are the stream leader's own (nats-server asks each
  consumer's leader); a restore's byte checks against the account's limits; a failed clustered restore is not
  reported to the meta leader; the consumer assignment request is sent once (nats-server retries).
- **Limits and accounts:** the server's `limits` block (max_ack_pending, max_request_batch, default_max_consumers);
  a disabled account's streams are not unloaded; this server's max_memory default is 256 MiB (nats-server's is three
  quarters of the machine's).
- **Monitoring and logs:** /jsz's account details; the JetStream task's log lines; several advisories (quorum lost,
  out of storage, API limit, domain leader).

## Phase 5: MQTT and WebSocket

nats-server 4d4596372's websocket.go is 1,700 lines and mqtt.go 6,900. MQTT keeps its state in JetStream (each
account's `$MQTT_sess`, `$MQTT_msgs`, `$MQTT_rmsgs` and `$MQTT_out` streams and their consumers), so it builds on
phase 4. The `mqtt` module's 31 units (packet and header codecs, topic conversion, error texts) are reused where they
fit. The oracles:
- **WebSocket:** nats.go's own `ws://` and `wss://` connections (an unchanged client), and a raw probe of the HTTP
  upgrade and the frames (masks, fragments, control frames, closes, refusals) against both servers.
- **MQTT:** an MQTT client program (eclipse/paho.mqtt.golang, outside this tree) and raw packet transcripts, against
  both servers, then in mixed clusters, where the MQTT streams are replicated.

| Step | State | Where |
|---|---|---|
| 1. WebSocket clients: the `websocket` block (listen, TLS or `no_tls`), the HTTP upgrade and its refusals, frames both ways (masking, fragments, ping, pong, close), `no_masking`, `same_origin` and `allowed_origins`, the block's own auth (users, token, `no_auth_user`, `jwt_cookie`, the username, password and token cookies), /varz and /connz | **done** 2026-12-06 | `websocket.cee` (the block, the upgrade, frames, both transports), `server.cee` (the websocket listener, `Settings.ws`, the connection path), `monitor.cee`, `options.cee` |
| 2. WebSocket compression (permessage-deflate): DEFLATE in CeeSafe, both ways | **done** 2026-12-06 | `flate.cee` (inflate: stored, fixed and dynamic blocks; deflate: hash chains, fixed codes, stored when that is smaller), `websocket.cee` (the extension's negotiation, compressed messages both ways) |
| 3. Leaf nodes over WebSocket: accepted on the websocket port, and `ws://`/`wss://` remotes | **done** 2026-12-06 | `websocket.cee` (`WsWire`: frames, masking, S2 around the frames; the client side's upgrade; `wsLeafPump`), `leafs.cee` (`leafWsConnection`, the solicited upgrade, `dialHost`), `routes.cee` (`RouteWire.Ws`), `options.cee` (`ws_compression`, `ws_no_masking`, the mixed-URL error) |
| 4. MQTT: the `mqtt` block, CONNECT and CONNACK, QoS 0 publish and subscribe (topics to subjects and back), keep-alive, wills, clean and persistent sessions in `$MQTT_sess` | **done** 2026-12-06 | `mqtt.cee` (the block, packets, topics, the session, the connection), `router.cee` (`Cmd.MqttRequest`, `MqttClaim`, `MqttRelease`), `server.cee` (the MQTT listener, the reader's MQTT settings), `jetstream_api.cee` (Nats-Request-Info not stored), `monitor.cee` |
| 5. MQTT QoS 1 and 2 (`$MQTT_msgs`, a consumer per subscription, PUBACK, PUBREC, PUBREL, PUBCOMP, redelivery, max_ack_pending) and retained messages (`$MQTT_rmsgs`) | 5a **done** 2026-12-06 (QoS 1 and 2); 5b **done** 2026-12-06 (retained messages). Step 5 **done** | `mqtt.cee` |
| 6. MQTT in a cluster (replicated MQTT streams, a session taken over on another server) and over WebSocket | 6a **done** 2026-12-06 (over WebSocket); 6b **done** 2026-12-07 (in a cluster). Step 6 done | `mqtt.cee`, `websocket.cee` |

**Step 1 (WebSocket clients).** The upgrade follows nats-server and net/http to the byte: refusals in http.Error's
form on a connection kept open, the requests net/http cannot read refused with `Connection: close`, the checks in Go's
order. Clients are framed as nats-server frames them (a batch to a frame, a browser's in messages of at most 4 KiB),
control frames are answered, and closes carry the status and text of the close reason. The block's authorization
replaces the server's for its clients, cookies fill the CONNECT, and `/varz` has the `websocket` object. A reload
that changes the block (but its TLS files) is refused, as diffOptions does; the old and new values in the message are
in our own form, not Go's `%v` of the struct. Results:
- the raw transcripts (`ws/raw.py`: 97 cases over eight configs, wss and `jwt_cookie` included) are the same for both
  servers, apart from the 1002 closes for broken framing, whose timing is racy in nats-server;
- kvcheck over `ws://` gives the same 277 lines as nats-server, which over WebSocket gives what it gives over TCP;
- `/varz` is the same; `/connz` differs only where it already did for TCP clients (no `authorized_user`);
- the config errors are nats-server's, apart from Go's line:col positions.

Not done: cluster gossip of `ws_connect_urls`, `X-Forwarded-For`, the slow consumer's close status, and leaf nodes on the websocket port (step 3: the
upgrade is accepted, then closed).

**Step 2 (permessage-deflate).** `compression: true` offers the extension: a client that asks for it gets
`server_no_context_takeover; client_no_context_takeover`, as from nats-server. Messages it sends with RSV1 are gathered
and inflated whole (up to max_payload; compressed, up to eight times that, at most 64 MiB); one too large or not
DEFLATE ends the connection as a read error, without a close frame, as markConnAsClosed skips the flush. What it is
sent is compressed past 64 bytes, INFO included; a browser's compressed messages go in 4 KiB frames, Safari's whole.
DEFLATE is our own (`flate.cee`), tested against zlib's streams. Results: the compression transcripts
(`ws/comp.py`: negotiation, fragments, RSV1 misuse, bad input, the limits, browsers) are the same for both servers, and
kvcheck over `ws://` with nats.go's `Compression(true)` gives the same 277 lines.

**Step 3 (leaf nodes over WebSocket).** A `/leafnode` upgrade on the websocket port becomes a leaf (its TLS is the
port's, so the INFO goes framed), and a remote with `ws://` or `wss://` URLs connects as leafNodeSolicitWSConnection
does: TLS first for `wss://` or a `tls` block, `GET /leafnode` after the URL's own path, permessage-deflate when the
remote has `ws_compression` and Nats-No-Masking when it has `ws_no_masking`, the reply checked as Go checks it. Frames
are unmasked by the connection's rule, as nats-server's; this side masks what it sends when it made the connection, unless the hub agreed
not to. When the two settle on S2 and the websocket does not compress, the S2 streams go around the frames, as
nats-server's readLoop and flushOutbound put them; when it does compress, S2 is off. A leaf remote's host is now dialed
at each of its addresses in turn (`localhost`'s ::1 and then 127.0.0.1), for TCP remotes too. Results: `ws/leafws.py`
(plain, a URL path, compressed, compression offered but not agreed, no masking, wss, wss compressed: messages both
ways, a 30 KB message, a request across) gives the same in all four pairings of nats-server and nats-ceesafe as hub and
leaf; nats-server's `/leafz` and logs see the same of a nats-ceesafe peer as of its own; the mixed-URL config error is
nats-server's.

Not done: a close frame when a websocket leaf ends (the connection just closes), and `ws_connect_urls` from a hub's
INFO. `/leafz` and the leaf connection log lines are missing for all leaf nodes, not only websocket ones.

**Step 4 (MQTT, QoS 0 and sessions).** An MQTT connection is a client of the router like any other: its packets
become client protocol lines (CONNECT, SUB, UNSUB, HPUB with the `Nmqtt-Pub` header) fed to the same reader, and what
the router sends back (MSG, HMSG, PONG, -ERR) becomes PUBLISH packets, acks and CONNACK codes. So permissions,
accounts, imports and the slow-consumer rules are the clients' own. The session is nats-server's: on an account's first
CONNECT its five streams are made (`$MQTT_sess`, `$MQTT_msgs`, `$MQTT_qos2in`, `$MQTT_out`, `$MQTT_rmsgs`, the same
configs), and the session record is stored in `$MQTT_sess` under `$MQTT.sess.<hash>`, byte for byte as Go's
json.Marshal writes it, through the JetStream API on `$MQTT.JSA.<node>.…` replies. A client ID taken again closes the
old connection ("Duplicate Client ID"); the will goes out on an abrupt close or a keep-alive timeout (1.5 times the
keep-alive, in whole seconds), not after DISCONNECT nor for a connection replaced. Streams now drop the
`Nats-Request-Info` header before storing a message, as processJetStreamMsg does, for all clients. `/varz` has the
`mqtt` object, `/connz` the `mqtt` type and `mqtt_client`, and a reload that changes the block (but the six fields
a reload takes) is refused with Go's `%v` of both blocks. Results:
- the raw transcripts (`mqtt/raw.py`: CONNECT and its refusals, topics and wildcards, `$` subjects, sessions and
  their records read back raw, wills, takeover, malformed packets, the block's own authorization) are the same for
  both servers;
- `/varz` and `/connz` for an MQTT client are the same; the reload refusals are the same text;
- paho.mqtt.golang v1.5.2 (`mqtt/paho`: QoS 0 with wildcards and empty levels, a QoS 1 publish, NATS clients
  publishing to MQTT and subscribing to it, unsubscribe, persistent and clean sessions, takeover, wills not sent
  after DISCONNECT or a takeover, refused client IDs) gives the same output against both servers, in five runs out of five;
- the existing websocket transcripts, compression and leaf probes are unchanged.

Step 5a replaced the interim QoS handling (subscriptions granted QoS 0, a QoS 1 publish acknowledged at once, a QoS 2
one closing the connection); 5b keeps retained messages. Not done: `js_domain`, the flappers' jail, the "Replacing old client" warning, and Go's own sids (ours carry the
subject but differ in form). In the reload message a TLS config prints as `<tls>`, where Go prints a pointer, and
`consumer_replicas` as 0.

**Step 5a (MQTT QoS 1 and 2).** As in nats-server 4d4596372, JetStream holds the state:
- **Publishing.** A QoS 1 PUBLISH is delivered, stored under `$MQTT.msgs.<subject>` in `$MQTT_msgs`, then
  acknowledged with PUBACK. A QoS 2 one is stored in `$MQTT_qos2in` under `$MQTT.qos2.in.<client ID>.<pi>` (its
  header carries the flags and the subject), a copy is kept for the PUBREL, and PUBREC goes back. A retransmission
  gets PUBREC alone; the stream's per-subject limit dedupes one from an earlier connection. PUBREL delivers the
  message (from the copy, or loaded from the stream), stores it with `Nats-Msg-Id: q2-<held seq>`, deletes the held
  copy, and answers PUBCOMP. A PUBREL for nothing held gets PUBCOMP.
- **Permissions.** Publish permissions are checked as for any client: the publication goes to the reader between two
  PINGs, so the `-ERR` for it can be told apart. A refused one is not stored but still acknowledged, as Go does.
- **Subscribing.** A QoS 1 or 2 subscription gets a durable consumer on `$MQTT_msgs` (filter `$MQTT.msgs.<subject>`,
  deliver `$MQTT.sub.<nuid>`, the block's ack_wait, max_ack_pending, memory storage and inactive threshold). A `.>`
  filter gets a second consumer for the level above. QoS 2 also gets the session's PUBREL consumer on `$MQTT_out`.
  The session record carries `cons` and `pubrel` as Go marshals them, and a persistent session reconnects to its
  consumers. A downgrade to QoS 0 deletes the consumer; a clean session deletes them all.
- **Delivering.** Deliveries go at the lower of the message's and the subscription's QoS, with a packet identifier
  kept per stream sequence. A redelivery keeps its identifier and sets DUP. Past max_ack_pending a delivery waits for
  JetStream to send it again. PUBACK acks it. PUBREC stores `Nmqtt-PubRel:<pi>` in `$MQTT_out` and acks it, so
  PUBREL is sent again until PUBCOMP.
- **Wills.** A QoS 1 or 2 will is stored too.
- **Allow lists.** An MQTT client's subscriptions to `$MQTT.sub.` and `$MQTT.deliver.pubrel.` skip its allow list
  (only the deny list applies), as client.go does.

Our packet handling is synchronous where Go pipelines the JetStream acks; the order of the answers is the same.

Results:
- `mqtt/qos.py` (the publish flows and retransmits, delivery at each QoS, redelivery with DUP, PUBREL redelivery,
  PUBREC for an unknown identifier, persistent sessions and their records, downgrades, clean sessions,
  max_ack_pending) gives the same 76 lines against both servers. Consumer names are listed sorted, and the identifiers
  of two consumers delivering at once are masked, because which one gets 1 is a race in Go too.
- paho.mqtt.golang's QoS 1 and 2 sections (delivery at each QoS, a downgrade, messages kept for a persistent session,
  a QoS 1 will) are the same.
- The step 4 transcripts are unchanged.

Not done: a subscription's deny list is not applied to its consumer's deliveries (Go acks and skips those), and
Sparkplug B.

**Step 5b (MQTT retained messages).**
- **Storing.** A PUBLISH with RETAIN that its permissions let through is stored in `$MQTT_rmsgs` under
  `$MQTT.rmsgs.<subject>`, encoded as mqttEncodeRetainedMessage does: `Nmqtt-RTopic`, `Nmqtt-RFlags` (the flags in
  hex), `Nmqtt-ROrigin` (the node) and `Nmqtt-RSource` (CONNECT's user, when there is one). This covers QoS 0, a QoS 1
  PUBLISH, a QoS 2 one at its PUBREL (the flags travel in the held copy's header), and a retained will. Live
  subscribers get it with RETAIN 0.
- **Removing.** An empty payload removes what was retained. It is stored with a `-` before the flags, then deleted,
  as the server it came from does in processRetainedMsg.
- **New subscriptions.** After SUBACK, each new subscription (and the level above a `#` filter) gets the retained
  messages its subject matches, with RETAIN 1, at the lower of the two QoS. Those at QoS 1 and 2 take packet
  identifiers of their own (trackPublishRetained) and are acknowledged with no JetStream ack. Subscribing again sends
  them again; a restored session's subscriptions get none. As in Go, `#` and `+` match retained `$` topics.
- **Our design.** Where Go keeps an account-wide in-memory index fed by a consumer on `$MQTT_rmsgs`, ours asks the
  stream at SUBSCRIBE time: STREAM.INFO with `subjects_filter`, then the last message for each subject. So there is no
  shared state, and nothing to propagate between servers.

Results:
- `mqtt/retain.py` (each QoS, the records, delivery at each QoS and acks, removal, `$` topics and the level above,
  retained wills and the user, resubscribing, restored sessions) is the same against both servers. Go sends retained
  messages in map order, so the probe sorts those after the SUBACK.
- paho.mqtt.golang's retained section is the same.
- `mqtt/qos.py`, the raw transcripts and `/varz` are unchanged.

Not done: Go's per-server ephemeral consumer on `$MQTT_rmsgs` (visible as that stream's consumer count), the retained
messages' check against a reloaded publish permission (mqttCheckPubRetainedPerms), and a subscription's deny list
applied to retained messages.

**Step 6a (MQTT over WebSocket).**
- **Upgrade.** A request on the websocket port whose path ends in `/mqtt` becomes an MQTT client, when the server
  has an MQTT port; otherwise it gets 404, as before. The 101 reply adds `Sec-Websocket-Protocol: mqtt`, and browser
  detection and cookies are a client's.
- **Connection.** The connection runs the same MQTT tasks, with the websocket client's frame pumps (plain and TLS) in
  place of the socket reader and writer. It counts against max_connections and shows in `/connz` as type `mqtt`.
- **Close frames.** Probing nats-server shows it sends no close frame when an MQTT-over-ws connection ends for its
  packets (a protocol violation, a payload too big), so ours sends none either. A DISCONNECT gets "Client Closed".
- **Server-initiated closes.** The router now leaves its reason for closing a connection where the connection's
  tasks keep theirs (`ConnHandle.endReason`). So a close frame names it: "Duplicate Client ID" (1011) for a takeover,
  "Authentication Failure" (1008) for bad credentials, the slow-consumer reasons for any websocket client. Before,
  these said "Client Closed".

Results:
- paho.mqtt.golang over `ws://…/mqtt` (`mqtt/pahows.sh`, the whole program) gives the same output against both
  servers, and for nats-server the same as over TCP apart from how a refused CONNECT's socket ends.
- `mqtt/wsclose.py` (the upgrade reply, then a refused client ID, a takeover, bad credentials, a payload too big, a
  second CONNECT, DISCONNECT and a malformed PUBACK, each with its close frame or none) is the same byte for byte.
- The TCP probes (`qos.py`, `retain.py`, `raw.py`, `mon.py`, paho) are unchanged.

**Step 6b (MQTT in a cluster).**
- **Replicas.** With clustered JetStream, the MQTT streams get one replica per configured route, at most 3
  (mqttDetermineReplicas), unless `stream_replicas` is set. Go counts the addresses a route's host name resolves to;
  here each route counts once.
- **Takeover on another server.** When an account first has MQTT, the router subscribes to every server's session-save
  replies, `$MQTT.JSA.*.SP.*.*` (processSessionPersist). A pub ack from another node for a client ID held here closes
  the connection here (Duplicate Client ID), unless its record is newer than the ack's sequence. The connection keeps
  its record's sequence in the router after each save (Cmd.MqttSeq). The closed connection no longer holds the ID, so
  it neither cleans up the session nor sends its will.
- **Not done.** Go's flapper list (a client ID that keeps moving between servers is made to wait before its CONNECT)
  and JetStream domains for MQTT (an ack from another domain is ignored, as Go does, but `mqtt { js_domain }` is not
  supported).

Results: `mqtt/cluster.py` runs a three-server cluster and checks the following. It gives the same output for
ns,ns,ns, cs,ns,ns, ns,cs,ns, ns,ns,cs and cs,cs,cs.
- the streams' replicas;
- a persistent session taken over on another server, and back;
- QoS 1 and 2 published on one server and delivered on another;
- a retained message stored on one server and delivered on another;
- messages kept while the client is away;
- a clean session clearing the record.

**Found while closing: a consumer deleted twice at once (clustered JetStream).** paho against an all-nats-ceesafe
cluster lost its connection when it reconnected a clean session straight after a QoS 1 or 2 subscriber disconnected.
The new CONNECT's CONNACK came after 5 s, past paho's connect timeout. The old connection's cleanup and the new
CONNECT both delete the same consumer. Our meta leader proposed both deletes and never answered the second, so the
MQTT request timed out.

nats-server's jsClusteredConsumerDeleteRequest finds the first delete in flight (consumerAssignmentOrInflight) and
answers "consumer not found" at once. Ours now marks the assignment when its removal is proposed, and a second
delete gets that answer. The marks clear when the meta leadership changes, as Go's inflight proposals do.

Not fixed: when two requests share one reply subject on different servers, the answers of our clustered API reach
only the asking connection, while nats-server publishes each to every subscriber. Clients use a unique inbox per
request, so only a probe sees this.

**Done when:** nats.go over WebSocket (publish, subscribe, request, JetStream) and the MQTT client (QoS 0, 1 and 2,
retained messages, persistent sessions, wills) give the same results against both servers, alone and in a mixed
cluster; and the raw WebSocket and MQTT transcripts are the same.

### Phase 5: where it stands (2026-12-07)

All six steps are done:
- WebSocket clients: the upgrade and its refusals, frames, TLS, cookies and browser detection, and permessage-deflate;
- leaf nodes over WebSocket, both ways;
- MQTT 3.1.1: QoS 0, 1 and 2, clean and persistent sessions, wills, retained messages and permissions, kept in
  JetStream as nats-server keeps them;
- MQTT over WebSocket;
- MQTT in a cluster.

**Done when:**
1. **nats.go over WebSocket.** kvcheck over `ws://` gives nats-server's 277 lines, plain and with compression, alone
   (the regression's ws suite). It gives the same in a three-server cluster with the client on n2 over ws
   (`kvcheck/clusterws.sh`), identical on ns,ns,ns, cs,ns,ns, ns,cs,ns, ns,ns,cs and cs,cs,cs. nats-server's ws
   output is the same as its TCP output, alone and clustered. The leaf-over-ws probes give the same result in all
   three pairings.
2. **The MQTT client.** paho.mqtt.golang's program (`mqtt/paho`: QoS 0, wildcards, QoS 1 and 2, a persistent
   session, wills at QoS 0 and 1, takeovers, retained messages, refused client IDs) gives the same output against
   both servers in each setup:
   - alone (`paho.sh`);
   - over WebSocket (`pahows.sh`);
   - in a three-server cluster with the MQTT streams R3 (`pahocl.sh`), over TCP on n1 and over ws on n2, identical
     on all four mixes against the all-nats-server output.
3. **The raw transcripts.** These are the same against both servers:
   - the WebSocket upgrade and frames;
   - MQTT packets (`raw.py`);
   - QoS (`qos.py`);
   - retained messages (`retain.py`);
   - monitoring (`mon.py`);
   - the ws close frames (`wsclose.py`);
   - MQTT in a cluster (`cluster.py`, all five mixes).

Found while closing: a consumer deleted twice at once got no second answer in clustered JetStream (above).

Still open from phase 5:
- **WebSocket:** gossip of `ws_connect_urls`, `X-Forwarded-For`, the slow consumer's close status, a close frame when
  a websocket leaf ends.
- **MQTT:**
  - `js_domain`, the flappers' jail, the "Replacing old client" warning, and Go's sid forms;
  - a subscription's deny list applied to its deliveries and to retained messages;
  - the retained messages' recheck after a permission reload;
  - Go's per-server ephemeral consumer on `$MQTT_rmsgs`;
  - Sparkplug B;
  - replicas counting a route host's resolved addresses;
  - MQTT connection log lines.

## Phase 6: toward 1.0

0.3.0 holds phases 1 to 5. 1.0 adds nothing to the protocol: RELEASE.md's 1.0 gates are what a production user
needs, and proof that it holds up. The production items come first, then the gates that test robustness.

| Step | State | Where |
|---|---|---|
| 1. Logging: nats-server's line format (`[pid] date time [LVL]`), `logtime` and `logtime_utc`, `debug` and `trace` (and `-D`, `-V`, `-DV`), `log_file` with `log_size_limit` and `log_max_num`, `pid_file`, `ports_file_dir`; `syslog` and `remote_syslog` refused | Done for clients (1a, 1b) | `server.cee`, `options.cee`, `cli.cee` |
| 2. The real memory limit: JetStream's `max_memory` default as nats-server's (75% of the system's memory) | Done on Linux | `jetstream.cee` |
| 3. Signals and lame-duck mode: `lame_duck_duration`, `lame_duck_grace_period`, closing clients over the duration, the LDM INFO, and SIGUSR1 (reopen the log) and SIGUSR2 (lame duck) | Done | `server.cee`, `routes.cee`, `logging.cee` |
| 4. Fuzzing: the client protocol parser, the config lexer and parser, JSON API requests, and the Raft, route and MQTT decoders, fed random and mutated input; no crash, no hang | Done | `tests/fuzz_tests.cee`, CI |
| 5. Crash recovery: the file store killed mid-write many times over; every restart recovers what was acknowledged | Done | `filestore.cee`, `tests/crash_tests.cee`; a kill loop outside the tree |
| 6. Soak: a mixed three-server cluster under steady JetStream load for 24 hours, servers killed and restarted on a schedule, every stream checked at the end | Done | `stream_catchup.cee`, `stream_groups.cee`, `jetstream_cluster.cee`; a soak probe outside the tree |
| 7. Performance: phase 0's throughput comparison on the release build, one core and several, load from another machine | 7a–7c done; the remaining gap recorded for 1.0 (RELEASE.md, Known limits) | outside the tree |
| 8. The every-release gates in full: each conformance suite looped 10 times, the `nats` CLI and `nsc` smoke runs | 8a smoke runs **done** 2026-12-10 (five faults fixed); 8b the 10-pass loops **done** 2026-12-10 (dd3e135, macOS and Linux, no failures); 8c gates 4 to 6 **done** 2026-12-10 (`max_payload` checked against `max_pending`, `-t` refused); 8d the gates on Linux **done** 2026-12-10 (a refused client's close); **1.0.0 released** 2026-12-10 (tag `v1.0.0`) | 8a: `consumer.cee` (`pauseZero`), `jetstream.cee` (`decodePlacement`), `server.cee` (`copyAuth`'s imports), `operator.cee` (`conn`'s default), `router.cee` (`claimsPack`, `user_name`), `auth.cee`; conformance cases in `js` and `updates` |

**Step 1a (the logger).** `logging.cee` follows nats-server's logger package and ConfigureLogger.
- **Lines.** Every line is `[pid] YYYY/MM/DD hh:mm:ss.uuuuuu [LVL] text`. The time is local, UTC with
  `logtime_utc`, and left out with `logtime: false` or `-T=false`. Labels are coloured only when standard error is a
  terminal. [DBG] and [TRC] lines pass only with `debug` and `trace` (`-D`, `-V`, `-VV`, `-DV`, `-DVV`).
- **The log file.** `log_file` (or `-l`) is appended with mode 0640, and a file that cannot be opened ends the
  server ("error opening file: …"). Past `log_size_limit` it is renamed `<file>.YYYY.MM.DD.hh.mm.ss.nnnnnnnnn` and
  started again with a "Rotated log, backup saved as" line (CR LF, as Go's). Past `log_max_num`, the oldest
  backups are purged. Lines are written one at a time, so a rotation falls between two lines as in Go.
- **Other files.** `pid_file` (or `-P`) gets the pid, and a write failure is fatal. `ports_file_dir` gets
  `<program>_<pid>.ports` with the listeners' URLs (nats, monitoring, cluster, websocket), which is removed at
  shutdown.
- **Refused.** `syslog: true`, `remote_syslog`, `-s` and `-r` are refused at startup.
- **Messages.** The startup banner, "Starting http monitor on", "Listening for client connections on", "Server is
  ready", the JetStream banner with its limits and "Took … to start JetStream", and the shutdown lines ("Trapped
  … signal", "Initiating Shutdown...", the JetStream shutdown lines) are nats-server's. Config warnings now go
  through the logger as [WRN] lines.

Results:
- Side by side with nats-server, the startup and shutdown logs differ only in the banner's name and version (ours
  is "Starting nats-ceesafe", `0.3.0 (NATS server 2.16.0)`, and has no Git line).
- Three restarts with a 400-byte limit and `log_max_num: 3` leave the same files, with the same lines in each.
- The pid file and the ports file are the same.
- `tests/logging_tests.cee` checks the config keys and the flags.

Differences kept:
- No `(sha256:…)` config digest after "Using configuration file". Go's is SHA-256 over its JSON encoding of the
  parsed config.
- The JetStream banner comes from the JetStream task once its limits are known, so it can follow "Server is ready".
- A listener on 0.0.0.0 shows as 0.0.0.0 in the ports file. The runtime cannot list interfaces, which Go does.
- "error opening file" has no date in front, where Go's log.Fatalf adds one.
- `jetstream { strict: false }` is still accepted and ignored. Found here; strict mode is always on.

**Step 1b (client debug and trace lines).** `trace.cee` follows client.go's.
- **Labels.** Every line names its connection: `<ip>:<port> - cid:<n>` (`wid` for websocket, `mid` and `mid_ws`
  for MQTT). After the first CONNECT, Go's `"v<version>:<lang>:<name>"` and `"<account>/<user label>"` follow,
  each quoted.
- **Debug.** "Client connection created", and "Client connection closed: <reason>" with the reason connz gives.
- **Trace in.** `<<- [OP args]` for each operation the client sends, then `<<- MSG_PAYLOAD: [%q]`. A PUB, HPUB,
  SUB or UNSUB that is refused is traced before its error, as Go does.
- **Trace out.** `->> [MSG …]`, `[HMSG …]`, `[PONG]`, `[PING]`, `[OK]` and `[-ERR text]`, then the payload. When
  trace is on, a relay task sits between the connection's queue and its writer and traces what passes. With trace
  off, the writer reads the queue directly as before.
- **DELSUB.** `<-> [DELSUB sid]` is written for an UNSUB of a live subscription, and at close for the subscriptions
  left.
- **Errors.** Parse errors are logged with Go's texts. An unknown operation gets "Client parser ERROR, state=…,
  i=…: proto='…'..." with Go's state numbers and its 32-byte snippet. The others are "processPub Parse Error: %q",
  "maximum payload exceeded: n vs max", "maximum control line exceeded" and "message headers not supported".
- **Quoting.** `goQuoteFull` is strconv.Quote, which Go's %q uses.

Results: `nats-ceesafe-probes/trace/session.py` runs nine client sessions with `-DV` against each server. Per
connection, the lines are the same as nats-server's.

Differences kept:
- The `->>` lines come from the relay, so they can sit a line or two away from where Go writes them, relative to
  the `<<-` lines.
- An UNSUB with a maximum gets no DELSUB when the maximum is reached. The reader cannot see deliveries.
- Client ids start at 1. In nats-server the internal clients take the first ids.
- MQTT packets are not traced, and routes, gateways and leaf connections have no debug or trace lines yet.

**Step 2 (the memory limit).** With no `max_memory`, JetStream's limit is 75% of the machine's memory, as
dynJetStreamConfig sets it. On Linux that is `/proc/meminfo`'s MemTotal, the same figure as Go's sysinfo, and it is
read on a worker thread at startup. Where there is no /proc/meminfo (macOS), the limit stays at 256 MiB. A
configured `max_memory: 0` now stays 0, as in Go, where before it fell back to the default. Go also lowers the
figure to GOMEMLIMIT, which has no counterpart here. `memTotal` is unit-tested; the Linux figure is checked by CI.

**Step 4 (fuzzing).** `tests/fuzz_tests.cee` holds one test per group of decoders. Each decoder gets its seeds,
then mutations of them: bit flips, byte changes, inserts, cuts, repeats, splices from other seeds, and words such as
`\r\n`, `-1`, huge numbers and JSON punctuation. A decoder may refuse an input, but it may not panic, crash, leak,
or take over two seconds on one input. The groups:
- the client parser, fed in random chunks with random limits;
- the route parser, as a route, as a leaf, and in its handshake;
- the config parser, with `applyConfig` on what it accepts;
- CONNECT's JSON;
- the JetStream requests: stream configs, consumer requests, pull and direct-get requests, the meta snapshot, and
  account usage;
- Raft's eight decoders;
- MQTT's packet framing, CONNECT, SUBSCRIBE and UNSUBSCRIBE, and topics;
- the websocket upgrade request and the frame decoder, masked and compressed;
- S2 streams and blocks, DEFLATE, and file-store blocks;
- JWTs;
- the stream message and consumer state records.

Seeds come from the fixtures (Raft and S2 vectors from Go, the config corpus, meta snapshots, JWTs) and from the
encoders. The runs are deterministic:
- With no settings, a test takes four seeds and eight mutations, which keeps `--sweep alloc` short.
- `NATS_FUZZ_ROUNDS` takes every seed and that many mutations.
- `NATS_FUZZ_SEED` changes the mutations.
- `NATS_FUZZ_SHOW=1` prints each input before it is decoded.

CI runs 5000 rounds with the run number as the seed. Two runs of 20000 rounds each (seeds 0 and 7) are clean.
The fuzzing found two bugs, both Go arithmetic that wraps where CeeSafe's panics on overflow:
- **Consumer state records.** `decodeConsumerState` added sequence floors and scaled times with plain arithmetic.
  It now wraps, as Go's int64 and uint64 do.
- **Pull requests.** A pull request with a huge `idle_heartbeat` or `expires` overflowed the deadline. A remote
  client could send one, so it could end the server. The heartbeat check now wraps as Go's `hb*2` does. Deadlines
  stop at the end of i64 time, since Go's `time.Time.Add` cannot overflow there.

**Step 3 (signals and lame duck mode).** ceesafec 0.95.66 (ADR 0326) added SIGUSR1 and SIGUSR2 to
`ProcessSignal`; CI, the Docker workflow and the Dockerfile now pin it. Every signal is logged as nats-server logs
it (`Trapped "user defined signal 2" signal`).
- **SIGUSR1** reopens `log_file` at its path, for log rotation tools. Without a log file the server logs
  `File log re-open ignored, not a file logger`.
- **SIGUSR2** starts lame duck mode, as `enterLameDuckMode` and `runLameDuckMode` do:
  - The client, websocket, MQTT and leaf listeners close, and `$SYS.SERVER.<id>.LAMEDUCK` is published.
  - JetStream's leaders step down, and every Raft node becomes an observer that never campaigns (nodes made later
    too). The server then waits a second for new leaders. Go waits only when a leader handed over.
  - With no clients or leaf connections the server shuts down at once. Otherwise the routes get an INFO with
    `"ldm":true` and the clients one that lists only the other servers' URLs.
  - After `lame_duck_grace_period` (default 10s) the clients close (`Server Shutdown`, websocket status 1001) one
    at a time in random order. The intervals spread them over `lame_duck_duration` (default 2m) less the grace
    period, at most a second apart. Intervals are counted in milliseconds, where Go's are in nanoseconds.
  - Then the normal shutdown runs.
  - During lame duck mode SIGTERM is ignored and SIGINT ends the server at once; SIGHUP still reloads.
- A route's server sending `"ldm":true` has its client URLs removed from this server's INFO, and the clients are
  told, as `processRouteInfo` does.
- The options take a duration or a number of seconds. A duration under 30 seconds, or a grace period not shorter
  than the duration, is refused with nats-server's messages. A reload that changes either is refused.

Unit tests are in `tests/lameduck_tests.cee`. Probes ran real signals against built servers:
- one server with a log file that was moved away;
- two routed servers, where B's client lost A's URL while A was still up;
- a three-node JetStream cluster, where the R3 stream's leadership left the lame duck server within half a second.

**Step 5 (crash recovery).** A kill loop (`crash/killloop.py` in the probes) runs one server on a file store over
and over.
- **Each round:**
  1. Start the server; 15% of the time it is killed again within 0.3 s of starting.
  2. Check what came back:
     - every acknowledged message that was not deleted is there, with its payload, which carries a CRC32;
     - `last_seq` is at least the highest acknowledged sequence;
     - deleted messages stay deleted;
     - the durable consumer's ack floor is at least its last AckSync'd sequence.
  3. Work for 0.05 to 1.5 s:
     - 85% pipelined publishes, up to 64 in flight, of up to 200 KB;
     - 7% message deletes, erased or not;
     - 8% a pull and an AckSync.
  4. SIGKILL the server.
- **Streams:** three on file storage: plain, S2-compressed, and one with `max_msgs: 300`. The `key` runs encrypt the
  store.
- **Where it ran:** macOS locally, and a Linux box (Debian 13, 8 cores).

The first Linux run lost acknowledged messages, which macOS never showed. A SIGKILL in the middle of a block append
left a record cut short at the block's end. Recovery stopped reading the block there, but the next appends went after
the garbage, so every later start lost them too. A tombstone among them also brought a deleted message back. The
fixes, in `filestore.cee`, tested in `tests/crash_tests.cee`:
- A block is cut at a record cut short, as nats-server truncates, so the next append follows the last whole record.
- A whole record whose hash does not check is taken as erased: it is an erase in place that was cut short. The
  records after it are still read.
- A recovered last block that is compressed is not appended to: the next record starts a new block.
- A rewrite (bulk removals, compaction, a Raft WAL compacted or truncated) is crash-safe:
  1. the new blocks and keys are written aside;
  2. a marker, `msgs/rewrite.cnt`, is written;
  3. the new files are renamed into place.

  The next start finishes a rewrite cut short after the marker and undoes one cut short before it. Before, a kill
  between removing the old blocks and renaming the new ones left the stream empty.

Results (0 failures means every check above held, every round):

| Server | Store | Rounds | Acknowledged messages | Failures |
|---|---|---|---|---|
| nats-ceesafe, macOS | plain | 250 | 144,306 | 0 |
| nats-ceesafe, macOS | encrypted | 150 | about 85,000 | 0 |
| nats-ceesafe before the fix, Linux | plain | 459 | about 195,000 | about 290 messages lost (rounds 238–241), 1 delete undone |
| nats-ceesafe before the fix, Linux | encrypted | 350 | 190,164 | 0 |
| nats-ceesafe with the fix, Linux | plain | 500 | 248,936 | 0 in the rounds; the final check cut short (below) |
| nats-ceesafe with the fix, Linux | encrypted | 400 (the box was rebooted) | 237,147 | 0 |
| nats-ceesafe with the faster replay, Linux | plain | 500 | over 236,000 | 0 in the rounds; the final check cut short (below) |
| nats-ceesafe with the faster replay, Linux | encrypted | 500 | 315,356 | 0 in the rounds; the final check cut short (below) |
| nats-ceesafe, all fixes, Linux | plain | 300 | 153,660 | 0, the final check included |
| nats-ceesafe, all fixes, Linux | encrypted | 300 | 172,566 | 0, the final check included |
| nats-server 4d4596372, Linux, the same probe | plain | 297 | 159,958 | 167 consumer ack floors; JetStream's start took 30.1 s at round 297, past the probe's wait, so no final check |
| nats-server 4d4596372, macOS | plain | 275 | about 155,000 | 190 consumer ack floors |
| nats-server 4d4596372, Linux | plain | 265 | about 120,000 | 151 consumer ack floors |

- **nats-server loses consumer acks.** It loses AckSync'd acks on SIGKILL: its consumer state is written by a flush
  loop after the reply. This server writes it before the reply. Neither lost an acknowledged message or a delete.
- **Start time.** Every start after a kill rebuilds from the blocks, on both servers.
  - nats-server's took 31.8 s at round 265, past the probe's 30 s wait, which ended that run.
  - Ours grew faster than the store, to 93 s at 723 MB. `replayInto` took each record from the front of a vector,
    which is quadratic. Taking them in order made a 439 MB store start JetStream in 1.7 s, down from 18.1 s;
    nats-server takes 16–20 s at that size.
- **The final check cut short.** The final check of every acknowledged message got no answers after about 7,000
  (55,990 to 68,977 "gone: None" lines), and the probe's connection broke. That is not data loss.
  - The probe sent the whole check's requests at once, up to 80,000 per stream, with replies up to 200 KB. The
    replies passed `max_pending` (64 MB), so the server cut the probe off as a slow consumer, as nats-server does.
    The probe now keeps 256 requests in flight.
  - It also showed that this server cut slow consumers off silently. It now logs nats-server's [INF] line,
    `Slow Consumer Detected: MaxPending of <n> Exceeded`. The reader's read error after the cut-off no longer
    replaces the reason: the first close reason stands, as in `markConnAsClosed`.
  - A publisher feeding a slow subscriber waited up to 2 s per batch. nats-server's `stalledWait` allows 10 ms in
    all between two reads, and this server now does the same.
- **Clients during recovery.** The client listener accepted connections while JetStream was still recovering, so a
  client's API requests waited behind it. nats-server enables JetStream before it accepts clients. Now the client,
  websocket, MQTT and leaf listeners wait for a gate the JetStream task closes once its streams are back. The
  "Listening for client connections" and "Server is ready" lines still come before JetStream's, where nats-server
  prints them after.
- **What this covers.** Neither server syncs a block on each write, so this is a process crash, not a power loss.

Gaps found on the way, for later:
- Config parse errors print `<file>: parse error:` with no text. nats-server prints `Parse error on line N: '...'`;
  `conf_lex.cee`'s `emitErr` pushes an empty value.
- `-t`, which tests a config and exits, is missing.
- `copyText` (`router.cee`) gives an empty string when its allocation fails. The allocation sweep showed what that
  did in the file store, where the stream's name keys the record hashes: records hashed under the wrong key. The file
  store now copies with `fsCopyText`, which fails instead. About 390 other uses remain, to be checked one by one.

**Step 6 (soak).** A probe (`soak/soak.py` in the probes) runs a three-server cluster for hours.
- **Streams,** all R3:
  - P, on file, with a durable AckAll consumer D;
  - Z, on file with S2;
  - M, in memory, at most 50,000 messages;
  - L, on file, at most 300 messages;
  - the KV bucket K.
- **Load:** 100 publishes a second across the streams, with message deletes and KV updates mixed in, and AckSyncs on
  D. Every payload carries its key and a CRC32.
- **Kills:** every 6 to 14 minutes one server is killed, with SIGKILL or SIGTERM, and restarted 15 to 85 s later.
- **Checks:** every hour, under each leader in turn (by stepping the leaders down):
  - the last 1,000 and 2,000 random acknowledged sequences of each stream, with their payloads;
  - deleted messages stay deleted;
  - each KV key's last acknowledged revision;
  - D's ack floor.

  At the end, every acknowledged sequence is read, then samples again under five more leader changes. A server that
  exits when not killed, or does not come back, is a failure too.

Short runs on macOS found two bugs in clustered streams, both fixed:
- **A restarted member wrote alone** (89efde8). A server restarting while it held a replicated stream that had no
  group yet took it for a single replica being scaled up, and wrote to it outside Raft. Its copy then diverged.
  Only a stream whose config has one replica is now taken that way.
- **Delete ranges read as empty** (2dc28ff). Go encodes a catch-up's run of deleted messages as
  `{"First":…,"Num":…}`, and decodes JSON keys without regard to case. Our lookups need lowercase keys, so every
  range read as empty. A follower catching up past two or more consecutive deleted messages refused the range and
  never caught up. Since a catching-up node never campaigns, a memory stream could be left without a leader.

The probe had bugs of its own: connections shared reply subjects (fixed with a per-connection inbox), and a delete
answered with an error but applied anyway was taken as not done. nats-server does the same: such deletes are
applied, so the probe now counts a delete answered with anything but success or "not found" as uncertain.

The 24-hour runs, on the Linux box (Debian 13, 8 cores), at 2dc28ff:

| Cluster | Kills | Publishes | Deletes | KV updates | Failures |
|---|---|---|---|---|---|
| nats-ceesafe ×3 | 143 | 8,318,608 | 256,696 | 848,243 | 0 |
| nats-ceesafe, nats-server, nats-ceesafe | 144 | 8,292,531 | 255,563 | 849,918 | 9, all deletes the probe did not count (below) |

- **The mixed run's 9.** The probe there predated its delete fix. Its failures were 7 Z sequences and 1 M sequence
  "acknowledged but gone", one Z of them seen under two leaders. Five of the Z sequences fall within 50 s of a kill of
  Z's leader. The cluster was then restarted from its stores, and Z's leadership moved to each server in turn. Every
  replica, nats-server's included, had the same state (400,000 messages, first 1657294, last 2074464, 17,171
  deleted), and all seven Z sequences were gone on each. So these were deletes applied by every replica, not a
  divergence or a loss. M is in memory, so its one sequence could not be read again.
- **Memory.** At the end each nats-ceesafe held about 1.4 GB resident, against 609 MB for nats-server in the same
  cluster. That is for step 7.

The release checks after the soak found two more bugs, both fixed before 0.4.0:
- **Variables were refused as fields** (ab7e7de). A key used only as a variable (`$PERMS`) is not an unknown field
  in nats-server. We refused it.
- **WebSocket 1009** (fd246a2). A compressed message inflating past max_payload has to close with 1009, as
  nats-server does. Since 0.3.0 the read error had won over the parser's reason. The parser's reason now replaces a
  read error, because the frame reader hands over its data before it fails.

**Step 7a, JetStream publishes** (2026-12-09). A probe (`perf/jsfill` in the probes) fills a file stream with
pipelined acknowledged publishes (256 in flight, 128 bytes) and reports the rate; `perf/r3.sh` does the same on a
three-server cluster with an R3 stream, for any mix of servers. On the Mac at 0.4.0, one server took 7–15k
messages a second where nats-server took 163k, and an R3 cluster of ours 1.9k where nats-server's took 136k.
- **One message per turn.** The JetStream task handled one piece of work per turn of its loop, and each turn ended
  with a hop to a worker thread for the disk and a batch to the router. Messages already waiting are now handled
  in the same turn, up to 256. Other work (an API request, interest changes, lame duck, settings) ends the batch
  and keeps a turn of its own, as does work that leaves something for the steps after it (a push consumer's
  watch, a restore, a group to open, a campaign's interest). A message is still on disk before its PubAck goes.
- **One open per append.** Each message's append opened, wrote and closed its block. Appends to one block that
  follow each other are now one write.
- **One append entry per proposal.** A stream group's leader sent each message to its followers as an append entry
  of its own. The turn's messages are now queued on the node (`proposeLater`) and sent together at the end of the
  turn, in append entries of at most 256 KB (maxBatch). Any other proposal, or a leader transfer, on the node sends
  the queue first, so the order holds; a node that stopped leading drops it.

Results on the Mac (busy, so the two servers were run side by side):

| | 0.4.0 | now | nats-server |
|---|---|---|---|
| One server, file stream | 7–15k/s | 162–175k/s (idle), 70k/s (loaded) | 163k/s (idle), 67k/s (loaded) |
| R3, three of ours | 1.9k/s | 45k/s | 136k/s |
| R3, our leader with nats-server followers | | 59k/s | |

The conformance suites and kvcheck on cs,cs,cs, ns,cs,ns and cs,ns,ns give the same results as before. Still open:
R3 at a third of nats-server's rate, the figures on the Linux box with load from another machine, and memory: a
file stream keeps every message in memory as well as on disk (the file store is built on the memory store's
index), and a restart reads every record before it replays them, which about doubles the peak.

**Step 7b, on the Linux box** (2026-12-09; Debian 13, 8 cores, idle; client and servers on the box; probes
`perf/memb.sh`, `perf/r3b.sh`, `perf/core.sh`, `perf/r3prof.sh`, and `perf record` with DWARF call graphs).
Profiles showed nearly all the work on one thread: the router, the JetStream task and every connection share the
executor (`--workers 1` by default), and the second thread is the disk pool. With `--workers 4` an R3 cluster went
from 45k to 63k messages a second; one server did not change. So the work per message is what counts. Fixed:
- **HighwayHash** loaded each 64-bit word a checked byte at a time (about 30 instructions a word). One checked
  8-byte window lets the compiler drop the checks. R3: 42–51k to 49–66k a second.
- **A block's path** was built again for every record, and every record was built in a buffer of its own and then
  copied into the batch. The path is kept per block and the record is written into the batch's bytes.
- **The router** looked a subscriber's connection up three times to learn its kind (gateway, leaf, route); once now.
- **A route read's operations** were taken from the front of a vector (quadratic in a read); taken in order now.

JetStream publishes, 128 bytes, 256 in flight (messages a second):

| | 0.4.0 | 7a | now | nats-server |
|---|---|---|---|---|
| One server, file stream | 21.8k | 117k | 135–137k | 159–160k |
| R3, three of ours | 4.2k | 38–45k | 49–66k | 95–104k |

R3 runs vary with where the stream's leader lands. Memory on Linux: 200,000 messages filled one server to 79 MB
resident (nats-server 43 MB), and a restart came back at 79 MB: the doubling seen on macOS is its allocator's.

Phase 0's core comparison (`perf/core.sh`: natsbench, 128 bytes, millions of deliveries a second; the slowest
process's time in brackets):

| | nats-server | nats-ceesafe, 1 worker | nats-ceesafe, 4 workers |
|---|---|---|---|
| 1 process, 1 subscriber, 1M messages | 1.41 | 0.53 | 0.53 |
| 1 process, 10 subscribers × 100k | 1.91 | 1.68 | 1.65 |
| 2 processes | 2.69 (744 ms) | 1.89 (1,206 ms) | 1.95 (1,029 ms) |
| 4 processes | 3.74 (1,099 ms) | 1.63 (2,468 ms) | 1.93 (2,095 ms) |
| 6 processes | 4.05 (1,536 ms) | 1.61 (3,738 ms) | 2.36 (2,410 ms) |

This reverses phase 0's Mac result, where one CeeSafe thread kept up with nats-server: on this box nats-server
uses its cores and the single router task does not. One subscriber gets 0.53M against 1.41M. What is left
(profiles): subject matching and its cache (SipHash, about 10%), buffers grown a push at a time (about 12%), the
store's copies of each message, and above all one router task for all traffic. Sharding the router, or matching
in the readers against a read-mostly copy of the subscriptions (phase 0's two options), is the remaining large
step. With 4 workers, 25 rounds of six processes delivered everything.
Checks: the unit tests, every conformance suite, kvcheck on cs,cs,cs, ns,cs,ns and cs,ns,ns (the same as
nats-server's), and the kill loop for 150 rounds plain and 150 encrypted on the box, 0 failures.

**Step 7c, SipHash off the hot maps** (2026-12-09). The owner's decisions (2026-12-09): cut the work per message
without changing the architecture, then record the gap for 1.0 (no router split before 1.0); document that file
streams are held in memory and shrink their overhead where cheap (a disk-backed file store after 1.0).
- **U64Map** (`u64map.cee`): lib/std's HashMap for u64 keys with splitmix64's finalizer in place of keyed SipHash,
  the same layout and insertion order (`tests/u64map_tests.cee` runs 20,000 random operations on both and compares
  them). It holds the router's connections, the sublist's index (whose keys are already a keyed hash of the token,
  so SipHash ran twice), and the stores' sequence maps (messages and their block locations). Its keys are not
  chosen by clients: connection ids and sequences are the server's, and the index's keys are keyed hashes.
- **Results on the box:**

| Core (millions of deliveries a second) | 7b | 7c | nats-server |
|---|---|---|---|
| 1 process, 1 subscriber | 0.54 | 0.71 | 1.41 |
| 1 process, 10 subscribers | 1.68 | 2.65 | 1.91 |
| 2 processes | 1.66 | 3.00 | 2.69 |
| 4 processes | 1.60 | 2.73 | 3.74 |
| 6 processes | 1.68 | 2.56 | 4.05 |

  One JetStream server: 136k to 149k messages a second (nats-server 159k). Server CPU for the core rows: 9 s to 6 s
  (nats-server 14 s).
- **What is left** on the one-subscriber path: the router, reader and parser themselves, and subject matching
  (13%, mostly the keyed hash of each token, which has to stay: clients choose subjects). nats-server's subject
  cache would take most of the matching; past that, the single router task is the limit.
- **Memory per message** (about 360 bytes for 128-byte messages): the payload's allocation (about 144), the
  message's entries in the store's two maps (about 150) and the subject's allocation (about 32). None of it shrinks
  without restructuring the stored message, which is not cheap; it waits for the disk-backed file store. README and
  RELEASE.md (Known limits for 1.0) say so.
- **Checks:** the unit tests, every conformance suite, kvcheck R3 on cs,cs,cs, ns,cs,ns and cs,ns,ns and R1 on cs,cs,cs
  (the same as nats-server's), and the kill loop for 150 rounds plain and 150 encrypted on the box, 0 failures.

**Step 8a, the `nats` CLI and `nsc` smoke runs** (2026-12-10). Both installed (natscli v0.5.2, nsc from
`nats-io/nsc/v2@latest`) into the probes' `bin`; `smoke/natscli.sh` and `smoke/nsc.sh` run the same commands against
both servers and compare the lines, times and ids set aside. natscli: pub/sub, request/reply, a file stream,
`stream get`, a pull consumer and `consumer next`, KV (put, get, history, delete, ls), the object store (put and get
of 300 KB, compared), purge and delete, `account info`, `bench pub`, `server ping` and `server list`. nsc: an
operator with a full (nats) resolver as `nsc generate config` writes it, `push -A`, `pull -A`, `push -D`, creds,
JetStream limits from the JWT, an account's limits changed and pushed while it runs, and `push -R`. Found and fixed:
- **The CLI's consumers were refused:** it sends `"pause_until":"0001-01-01T00:00:00Z"`, Go's zero time, which was
  taken as a pause. Now it is no pause and is echoed back, as nats-server does (`ConsumerCfg.pauseZero`).
- **The CLI's object stores were refused:** it sends `"placement":{"cluster":""}`, refused on one server as
  placement. A placement naming no cluster, tag or preferred server is now dropped, as nats-server drops it.
- **A claims update ended every import** (since phase 2 step 8e): `copyAuth` copied everything but the imports, so
  the router took an empty list after any `nsc push`: every account lost its system imports (`$SYS.REQ.USER.INFO`
  and the rest gave no responders) and its JWT imports, until a restart. The case "updates: a new account" now
  asks USER.INFO as the new account's user, which 318c6fa fails.
- **`--conns 0` let clients in:** nsc writes a zero limit by leaving `conn` out, which nats-server reads as Go's 0;
  a missing `conn` in an account's limits is now 0, not unlimited.
- **`nsc pull` timed out:** `$SYS.REQ.CLAIMS.PACK` had no answer. It now answers as DirAccResolver does: an empty
  message when the asker's hash is the store's (each JWT's SHA-256, xored), else each JWT as `<key>|<jwt>` in
  key order, one a message, then an empty one. (This server still sends no PACK requests of its own.)
- **USER.INFO's `user_name`:** a JWT user's name is now carried to its connection and given, as nats-server does.

**Step 8b, the 10-pass conformance loops** (2026-12-10, on dd3e135). Every suite of `conf/run.sh` (the full
conformance run against nats-server, each case's lines compared) looped 10 times in a row on macOS arm64 and on the
Linux x86-64 box: `loop: 10 passes, 0 failed` on both, about 1,130 s a pass on each. No case differed in any pass,
so no flaky case is left to set aside.

**Step 8c, the other every-release gates** (2026-12-10, macOS). RELEASE.md's gates 4 to 6 on the release candidate:
- **Gate 4, the probe regression** (`f11/regmq.sh`, `release/mqtt040.sh`): the same as 0.4.0's run, and the WebSocket
  compression probe (`comp`), which differed then, is now the same. The Raft `lead` scenario's first create once had
  no answer within the probe's 6 s (it creates before a meta leader is sure: `snapshot` and `oursnap` wait for one);
  the result was the same, and three runs of it alone answered every create.
- **Gate 5, directories across servers** (`release/xdir.sh`, new): fsprobe's `rw.py` streams (a per-subject limit,
  headers, deletes erased and not, interest retention, max_bytes and max_msgs, an S2 compressed stream) and `rwc.py`'s
  four consumers, written by one server and read after a restart by the other, plain, ChaCha20 and AES: all 9
  pairings give nats-server's own reading, once a MSG line's size is set aside (Go trims a time's trailing zeros).
- **Gate 6, refused options** (`release/refuse.sh`, new): 20 cases, from 0.4.0's "does not do" list. Found and fixed:
  - **`max_payload` above `max_pending` ran:** nats-server's validateOptions refuses it ("max_payload (104857600)
    cannot be higher than max_pending (67108864)"); now so does this server, and a `max_payload` above 64 MiB with
    `max_pending` raised is refused as not supported yet, as the notes have said since 0.1.
  - **`-t` printed the usage:** now refused with "-t (testing the configuration) is not supported yet".

**Step 8d, the gates on Linux** (2026-12-10, the box: Debian 13, x86-64, 8 cores; 90fd43f; nats-server 4d45963 built
there). The box has no zsh, so the gate probes run there as bash copies (`probes/lx` on the box, made from the
probes with their paths moved; `xdir.sh` and `refuse.sh` are bash now, and `smoke/*.sh` take `PROBES`); the Go
programs are cross-built on the Mac. The kvcheck reference is nats-server's own run on the box.
- **Gate 1:** `nats_core` 223 passed, 0 sweep failures in 16,992 sweep runs. The ported units in `modules/` and
  `app/` pass their tests; under the sweep their smoke tests fail 32 times (collections' thw, gsl and stree, and
  server's host_path_util: a vector whose growth failed is indexed), the same on macOS. They are not linked into the
  server, and CI runs them without the sweep; recorded, not fixed for 1.0.
- **Gate 3:** clientcheck's ten programs and kvcheck the same as nats-server's but for `limits` (below); natscli
  and nsc the same once the version (`2.16.0` against `2.16.0-dev`), server ids and client ids are set aside, except
  natscli's `server list` row: statsz's memory and CPU and its subscription total (56 against 77), the kept
  differences recorded in phase 2 (the same on macOS).
- **Gate 4:** kvcheck R3 and R1 on cs,ns,ns, ns,cs,ns, ns,ns,cs and cs,cs,cs: 0 lines differ from ns,ns,ns.
- **Gate 5:** kvcheck's persistence pass and `release/xdir.sh`: every pairing the same.
- **Gate 6:** the 20 cases refused.
- **Found and fixed: a refused client missed its error on Linux.** Over `max_connections`, the server wrote INFO
  and `-ERR 'maximum connections exceeded'` and closed with the client's CONNECT unread; Linux then sends a reset,
  and the client's system drops the `-ERR` it had not read. nats.go saw `broken pipe` 5 times in 5 (nats-server's
  close has the same race, and lost it 2 times in 5). The server now shuts its write side, reads and drops what
  the client sent for up to 250 ms or until it closes, then closes (`closeGently`): 10 in 10 on the box got the
  error. After the fix: the unit tests, and one pass of every conformance suite on macOS, the same.

**Limits of the CeeSafe runtime (2026-12-07).**
- **System memory.** There is no call for the machine's memory size. On Linux, nats-server's figure (sysinfo's total
  RAM) is `/proc/meminfo`'s MemTotal, which plain file reads give. Linux is what the Docker image runs. macOS
  (`sysctl hw.memsize`) needs a runtime call, or keeps today's 256 MiB default.

## After 1.0: the documentation's gaps (2026-12-10)

Writing the documentation site listed what 1.0 accepts and does not carry out, or does without saying. These are
fixed in order: the small ones, then configuration reload, then monitoring.

**Step 1: the small ones.**
- **`$JS.API.CONSUMER.PAUSE`** is answered (`consumer pause is not supported yet`, 500/10012, as `pause_until`
  is), alone and clustered (by the meta leader); `nats consumer pause` timed out.
- **Settings kept but not carried out are refused** at create and update, as other unsupported settings are:
  a stream's `allow_atomic`, `allow_batched`, `allow_msg_counter` and `allow_msg_schedules`; a push consumer's
  `rate_limit_bps` (a pull consumer keeps nats-server's own error), and `replay_policy: original`. Only requests:
  a stream or consumer read back from a store (written by nats-server) still loads. `persist_mode: async` stays
  accepted: storing before the acknowledgement is the stronger guarantee.
- **A stream left out at start is logged**: `[WRN]   stream "K" of account "$G" left out: <why>`, for a metafile
  the key cannot open, a configuration that no longer checks, files that cannot be read. It was dropped quietly.
- **Refused clients are logged** in nats-server's words: `authentication error - User "bob"` (Nkey, JWT User,
  Token "[REDACTED]"), `Publish Violation - Subject "..."`, `Subscription Violation - Subject "...", [Queue: "...",]
  SID n`. The connection's label (`"<version>:<lang>:<name>" - "<account>/user:<name>"`) is now built at every
  level, not only with debug or trace, so the lines are nats-server's but for the cid. Not done: a publish refused
  by `allow_responses` (the router decides it, and has no logger).
- Checked: the unit tests (3 new, in `refusals_tests.cee`), one pass of every conformance suite, and the probe
  `release/gaps.sh` (11 checks).

**Step 2: configuration reload.** A reload took settings it could not apply and carried on with the old ones.
Now it refuses them, as it refuses what nats-server refuses: `config reload not supported yet for <key>`, the old
configuration kept. The keys: logging (`debug`, `trace`, `log_file`, ...; the logger is fixed at start),
`cluster`, `gateway`, `leafnodes`, `jetstream`, `server_tags`, `operator`, `resolver`, `resolver_preload`,
`system_account`, `no_system_account`, `websocket`, `mqtt`. Each one's value as parsed (after includes and
variables) is kept in `ServerOptions.pinned` when the file is read, and a reload compares the two reads; the same
block written again is not a change. Files the config names (an operator JWT) are not compared. Applying the
logging changes (a logger that can change while running) is the natural next piece, and the others after it.
Checked: the unit tests (`reloadRefusesWhatItCannotApply`), `release/gaps.sh` (13 checks), one conformance pass.

**Step 3a: /connz's query options.** `/connz` read only `subs`, and always listed every connection with
`limit: 1024`. It now reads nats-server's options: `sort` (each of its keys; the reversed sorts reverse the cid
tie-break too, as `sort.Reverse` does), `offset`, `limit`, `cid` (limit 1), `acc` (an unknown account: no
connections, `connections: null`), `user`, `mqtt_client`, `auth` (`authorized_user`, `account` but `$G`,
`issuer_key`) and `subs=detail` (`subscriptions_list_detail`, without the account, as newClientSubDetail).
Bad values get nats-server's 400 texts. Closed connections are not kept, so `state=closed` and `state=any` are
refused (400), and `sort=stop` and `sort=reason` get nats-server's "only valid on closed connections". Not given
with `auth`: `jwt`, `name_tag`, `tags`. The snapshot's connections now carry their account, raw auth user and
issuer. Checked: 2 unit tests, the probe `release/connz.sh` (15 queries, the same answers as nats-server's).

**Step 3b: /jsz's options.** `/jsz` read none of its options. It now reads HandleJsz's: `accounts`, `streams`,
`consumers`, `config`, `offset`, `limit`, `leader-only` (400 "filtered response: not leader" off the meta
leader), `raft` (`streams_leader`, `consumers_leader`), `stream-leader-only` and `acc`, with Jsz's defaults
(consumers implies streams, streams without acc implies accounts; a negative limit turns paging off). The
account details come from JetStream's task: the router forwards the options as work (JS_JSZ) with a token, the
task answers with the account_details JSON and the leader counts (Cmd.JszDetail), and the router renders the
report with them. Accounts are listed in name order (nats-server's are only sorted when paged). Not done:
`direct-consumers`, and the options on the system JSZ request. In a cluster, `raft` gives `stream_raft_group` and
`consumer_raft_groups` from the meta assignments, R1 streams and consumers included (nats-server gives every
clustered asset a group). Checked: a unit test, the probe `release/jsz.sh` (17 queries, the same answers as
nats-server's, the stream and consumer configs included), and a 3-node cluster of each server (the same keys,
consumer groups and leader counts).

**Step 4: /routez, /leafz, /gatewayz.** They were not served, and the system ROUTEZ, GATEWAYZ and LEAFZ requests
answered with empty lists. Now the router writes all three (linkz.cee), for the endpoints and the system requests
alike, with nats-server's options (`subs`, `acc`, `gw_name`, `accs`, `acc_name`; the requests' JSON options, and an
account's LEAFZ for the subject's account). What they needed that the router did not keep:
- Routes: whether this server dialed the route and whether it is a configured one, and the compression mode the two
  settled on. nats-server's flags also move between connections: a duplicate that closes passes them to the route
  that stays (handleDuplicateRoute), and a pool's connections are all solicited once one is
  (upgradeRouteToSolicited). The route tasks tell the router (Cmd.RouteDuplicate), also for a place this server
  would have dialed but finds taken, and for the accounts' own routes when its first connection loses; the router
  keeps flags for a route not yet up.
- Leafs: the remote server's name, the compression mode, websocket (Cmd.LeafAbout).
- Gateways: the remote cluster, its server's id, configured or implicit, and the gateway's host and port.
Fixed on the way: a configured gateway with the cluster's own name (a configuration shared by every cluster) was
dialed, so each server had a gateway to itself; it is skipped now, as newGateway does. Checked: probes against
nats-server (`release/routez.sh`, a 3-node cluster, 14 queries with the dialed and configured flags of the links that
do not hang on gossip timing; `release/leafz.sh`, as hub and as leaf, 17; `release/gatewayz.sh`, two clusters, 19),
the same answers apart from per-run values and the system account's own subscriptions.

**Step 5: the system JSZ requests.** `$SYS.REQ.SERVER.PING.JSZ` read none of its options, and
`$SYS.REQ.ACCOUNT.<acc>.JSZ` always answered "jetstream not enabled". The server's request now reads JSzOptions as
Jsz does (`account`, `accounts`, `streams`, `consumer`, `config`, `leader_only`, `offset`, `limit`, `raft`,
`stream_leader_only`, with its defaults); off the meta leader, `leader_only` gets no answer (errSkipZreq). The
account's is JszAccount: that account's detail, or nats-server's errors (`account "X" not found`, `account "X" not
jetstream enabled`). Both wait for JetStream's task as /jsz does: a waiting report goes to /jsz's channel or to the
request's reply (JszTo). Checked: the probe `release/sysjsz.sh` (13 requests, the same answers as nats-server's), and
a 3-node cluster of each server (one answer to a `leader_only` PING, three without).

**Step 6: logging levels on reload.** A reload refused any change to the logging options. Now `debug`, `trace`,
`trace_verbose`, `logtime` and `logtime_utc` are applied: the logger keeps them in an atomic (setLevels), and the
reload notes each change as nats-server's options do (`Reloaded: debug = true`, in diffOptions' order), with the
`authorization users` and `accounts` notices nats-server gives on every reload. A connection takes its debug and
trace setting when it opens (a traced one has a relay for what it is sent), so connections already open keep
theirs; nats-server's reloadClientTraceLevel switches them. Still refused: `log_file`, `log_size_limit`,
`log_max_num` (the sink is made once). Not given: the configuration digest on `Reloaded server configuration`.
Also checked here: `/raftz` without JetStream answers as nats-server does (404 `No Raft nodes registered`), so it
was not a gap. Checked: the probe `release/reloadlog.sh` (the notices, and the time and levels of the lines after the
reload, the same as nats-server's), and the reload unit test.

**Step 7: the allow_responses violation line.** A publish a user with `allow_responses` may not send got its
`-ERR` from the router, which alone knows the replies the connection was given, but no `[ERR] Publish Violation`
line. The router now leaves the refused subject in the connection's PermitSlot, and the reader writes
pubPermissionViolation's line after its batch is answered. Checked: the probe `release/respviolation.sh`.

**Step 8: closed connections in /connz.** The router keeps nats-server's closedRingBuffer: each client or leaf
connection as it was when it closed (saveClosedClient: counters, subscriptions with their details, the user, a refused
login's user included, the stop time and the reason), the last `max_closed_clients` of them (10,000; the option is
now known, and a reload refuses changing it). `/connz` reads `state` (`closed`, `any`/`all`), sorts by `stop` and
`reason`, and gives a closed connection's uptime and idle time as they were when it closed. On the way: `/connz`,
`/varz` `connections` and the system CONNZ listed and counted route and gateway connections as clients; they now
leave them out, and give a leaf connection kind `Leafnode` without a `type`, as nats-server does. Checked: the
probes `release/connzclosed.sh` (14 queries) and `release/connzkinds.sh`, and the connz unit tests.

**Step 9: the account JWT's leaf limit.** The account JWT's `limits.leaf` is read (0 when the limits leave it out, as
Go's zero value; -1 for none). A leaf node logging in to an account at its limit is refused before the server sends it
the account's INFO, as registerWithAccount refuses it in nats-server's JWT login (reportErrRegisterAccount):
`-ERR 'maximum account active connections exceeded'` and that line logged as an error. The leaf's task asks the
router how many leafs the account has (Cmd.LeafCount). As on nats-server, lowering the limit by a JWT update closes
no leaf already connected (updateAccountClaims checks the `conn` limit only). Not done: the other servers' leafs
(nats-server's nrleafs, from their CONNS events). The user `data` limit stays unread, as nats-server leaves it.
Checked: the probe `release/leaflimit.sh` at limits 1 and 2 (nsc, two spokes, then the limit pushed down to 0).

**Step 10: /jsz's direct consumers.** `/jsz` reads `direct-consumers` and the system JSZ request `direct_consumer`:
with `consumers`, each stream's direct consumers (the ones its mirrors and sources sync through) come as
`direct_consumer_detail`, as accountDetail lists getDirectConsumers. On the way: the `consumers` total of `/jsz`
(and of what shares its report) counted the direct consumers; like nats-server's, it now leaves them out. Checked:
the probe `release/jszdirect.sh` (6 queries, a stream with a mirror, a source and a consumer of its own).

**Step 11: the link lines.** Routes, gateways and leaf nodes write nats-server's info lines as they open and close
(createRoute, createGateway, createLeafNode, closeConnection's Noticef): "Route connection created [(url)]",
"Creating outbound gateway connection", "Outbound/Inbound gateway connection ... registered", "Processing inbound
gateway connection", "Leafnode connection created[ for account: A (url)] ", and "<Kind> connection closed: <reason> -
Remote: <name>[, Host: <url>]" with "Duplicate Route" for a duplicate. The failed dials are errors too
("Error trying to connect to route", "Connecting to"/"Error connecting to explicit gateway", "Error trying to connect
as leafnode"), reported as shouldReportConnectErr reports them. A route that is not dialed takes on the URL of a
solicited duplicate (handleDuplicateRoute's upgradeRouteToSolicited), for its closing line's Host. Checked: the
probe `release/linklog.sh` (a hub with a route, a gateway and a leaf, the others stopped one by one; the lines
compared as a set) and the soliciting leaf's lines by hand. Left: after losing its hub, a leaf dials its configured
URLs, not those the hub advertised.

**Step 12: a leaf's redial follows its hub.** Each leaf remote keeps a dial list (leafNodeCfg's urls and curURL):
its configured URLs, shuffled unless `no_randomize` (`dont_randomize`); a hub's INFO, the first and later ones, puts
its `leafnode_urls` (`ws_connect_urls` for a websocket remote) in front of them, leaving out those configured
already, unless `ignore_discovered_servers` (updateLeafNodeURLs). pickNextURL takes the first, once the one just
dialed has gone to the end. A bare URL from a hub takes the configured user and password, and TLS checks it against
the configured host name (saveUserPassword, saveTLSHostname). A failed dial waits the reconnect delay and up to as
long again, as connectToRemoteLeafNode does. The two options were accepted and ignored before. Checked: the probe
`release/leafredial.sh` (a nats-server hub on 0.0.0.0, the spoke dialing its advertised address, then the configured
one; and with ignore_discovered_servers), five runs the same; by hand, both spokes reconnecting through the
advertised bare address to a hub with leaf credentials. Left: a hub of ours on 0.0.0.0 still advertises no
`leafnode_urls` (no way to list the machine's addresses yet), and leafnodes `advertise` is not used.

**Step 13: host names.** A listener's `host` may be a name, as in nats-server: the client, route, gateway, leaf,
monitoring, websocket and MQTT listeners resolve it (`bindHost`, net.Listen's choice: the first IPv4 address, else
the first), the client port's before the workers start (`Async.run`). Before, `host: localhost` stopped the server.
Route and gateway URLs with names are dialed too (`dialHost`, as leafs did): before, only leafs resolved names, so
`routes: ["nats://peer:6222"]` never connected. A gateway resolves first and dials one address at random
(getRandomIP), naming it in its "Connecting to" line; a name with no address gives nats-server's errors ("Error
getting IP for explicit gateway", `lookup for host "x": lookup x: no such host`). Checked: each listener on
`localhost` against nats-server (the same address bound, the same start lines), a route and a gateway dialed through
`localhost` URLs (4 routes and 1 gateway, as nats-server; the previous build made none), the errors for an unknown
name (the same three lines), a unit test (`bindHostResolvesNames`). Left: the client port's start error is a plain
message, not nats-server's `[FTL]` line.

**Step 14: the client port's fatal error.** A client port that cannot be opened no longer stops the server before
anything is logged, with a message of its own. As in nats-server's Start, the banner and the listeners before the
client accept loop come first, then `[FTL] Error listening on port: <host>:<port>, "<Go's error>"` and exit status 1:
`listen tcp 0.0.0.0:4222: bind: address already in use`, `listen tcp: lookup x: no such host`, `permission denied`,
and (in Linux's words) `cannot assign requested address`. `main.cee` binds as before and hands `serve` the result.
Checked: a busy port and an unknown name against nats-server, the whole output the same but for the documented
lines (the server's name, the configuration digest); a unit test (`listenErrorText`).
Also fixed: step 13 looked up an IPv6 URL host with its brackets (`[2001:db8::1]`), which fails, so a leaf, route or
gateway URL with an IPv6 address did not connect; the brackets are taken off first (url.Hostname). Found by the
leafredial and linklog probes once the test machine had a global IPv6 address that the hub advertised.

**Step 15: IPv6 addresses as Go writes them.** An IPv6 address is no longer written in full (`0:0:0:0:0:0:0:1`):
as net.IP.String, the longest run of two or more zero groups is `::` (`::1`, `2001:db8:0:1::1`), and an IPv4-mapped
address is written as IPv4. This is the text of a client's address in INFO (`client_ip`), `/connz`, `/routez` and
the log lines. The start lines of the client, monitoring, route, leaf and gateway listeners join host and port as
net.JoinHostPort does (`[::]:4222`, was `:::4222`); websocket's and MQTT's stay `ws://:::8080`, as nats-server's.
Checked: a unit test against Go's text for ten addresses (`ipv6Text`), a client over `::1` (its log line,
`client_ip` and `/connz` `ip` the same as nats-server's), and every listener on `::` (the seven lines the same).
Found, not changed here: the listeners' start lines come in another order than nats-server's (monitor, gateway,
websocket, leaf, MQTT, client, route).

**Step 16: start lines in nats-server's order.** The listeners' lines come in Start's order: monitor, gateway,
websocket (and its TLS warning), leafnode, MQTT, client, route (StartRouting waits for the client port). Before:
websocket, MQTT, monitor, route, leafnode, gateway, client. The ports are bound where they were; only their lines
moved. And the banner has checkAuthforWarnings' `[WRN] Plaintext passwords detected, use nkeys or bcrypt` after the
`ID:` line, when the single user's or a listed user's password is not a bcrypt hash (nkey users have none).
Checked: every listener on `::`, with and without clustered JetStream (the lines the same, in order); the warning
against nats-server for a plaintext user, a bcrypt one, an nkey user, an account's user, no users, and `--pass`.
Left: clustered JetStream's `Waiting for routing to be established...`.

**Step 17: the machine's addresses for 0.0.0.0 and ::.** A port on all interfaces is advertised at the machine's
addresses, as getNonLocalIPsIfHostIsIPAny does (`NetworkInterfaces.addresses`, the global unicast ones, by
interface in index order). The client port's own `connect_urls` are all of them: a cluster's clients were told
`0.0.0.0:4222`, which reaches no other machine. The gateway is advertised at the first (its INFO's `host` and
`gateway_url`, `/gatewayz`'s `host`), with nats-server's `Address for gateway "g" is ...` line; a leafnode hub's INFO
`host` and `leafnode_urls` too (a hub on 0.0.0.0 advertised none). The `[DBG] Get non local IPs` lines, and the
`[ERR]` lines when the machine has no such address, as nats-server's. The ports file lists every address of every
interface for such a listener (resolveHostPorts). `ClusterState` counts its own URLs, which were one.
Checked against nats-server on this Mac (11 global addresses on 5 interfaces): a server with client, leaf and
gateway ports on 0.0.0.0 and debug on (31 lines: INFO hosts and URLs, /gatewayz, the address lines, the same); a
two-server cluster's connect_urls (22, the same; the previous build gave 0.0.0.0 twice); the ports file with
listeners on 0.0.0.0 and [::] (27 URLs each, the same); a unit test (`nonLocalAddressesForIpAny`).

**Step 18: clustered JetStream's start and meta leader lines.** Step 16 left `Waiting for routing to be
established...`; a closer look found the rest of clustered JetStream's lines missing too. Now written as
nats-server writes them:
- After JetStream's banner and before `Took ...`: `Starting JetStream cluster`, `Creating JetStream metadata
  controller`, then `JetStream cluster bootstrapping` (no peer state on disk) or `JetStream cluster recovering
  state`. The meta group now starts there, before the clients are let in, as setupMetaGroup does.
- raft run's wait for routing: the meta group looks every 100 ms for a route, leaf or gateway connection, asked of
  the router (`Cmd.JsRouting`). Each look logs `[WRN] Waiting for routing to be established...` under
  RateLimitWarnf's limit (again once the one-second expiry ticker found the line a second old), the first 100 ms
  after the start. When routing is there, monitorCluster's health check: `[WRN] JetStream has not established
  contact with a meta leader` when no leader is known.
- processLeaderChange: `Self is new JetStream cluster metadata leader`; `JetStream cluster new metadata leader:
  n2/c` when a follower or candidate hears from a new leader, named from statsz or, as route registration fills
  nodeToInfo, from the routes' servers (`new remote metadata leader` when unknown); `JetStream cluster no metadata
  leader` when this server stops leading with no leader known (its shutdown, for one).
- StartRouting's `Cluster name is c`, with `[WRN] Cluster name was dynamically generated, consider setting one`;
  and the banner's `Cluster:` line has a made-up name too, as nats-server's (it did not).
Checked against nats-server: three servers started 3 s apart (each server's lines the same, the timing aside, and
the second wait line 1.9 s after the first on both); the same three restarted together (`recovering state`, the
same lines); a cluster with no name and a server with no cluster; unit tests (`routingWaitRateLimit`,
`metaLeaderLines`). Not done: the rest of the health check (a restarted server that already knows its leader gets
nats-server's stream and consumer checks there, which can log `JetStream stream ... is not current`), and the
lost-quorum signal a candidate repeats every 20 s.

**Step 19: the advertise options.** For servers behind NAT or a container's port mapping:
- `client_advertise` (and `--client_advertise`): clients are told it (setInfoHostPort: their INFO's `host` and
  `port`, `/varz`'s, statsz's `host`), and it is this server's only URL in `connect_urls`, here and on the other
  servers (getConnectURLs; no address lines then). Was refused.
- `cluster { advertise }` (`cluster_advertise`, `--cluster_advertise`): the route INFO's `host`, `port` and `ip`
  (`nats-route://host:port/`, setRouteInfoHostPortAndIP); a route forwarding another's INFO keeps that `ip` rather
  than the address it saw. Was accepted with no effect.
- `gateway { advertise }` (`gateway_advertise`): the gateway INFO's `host`, `port` and `gateway_url`, `/gatewayz`'s,
  with `Advertise address for gateway "g" is set to ...` in place of the `Address for gateway` line.
- `leafnodes { advertise }` (`leafnode_advertise`): the leafnode INFO's `host`, `port` and `leafnode_urls`, with
  `Advertise address for leafnode is set to ...`.
A value is read as parseHostPort does (net.SplitHostPort, the listener's port when it has none or has 0 or -1;
`parseHostPort`), and one Go cannot parse is fatal where nats-server's is, with its text (`[FTL] Error setting
route INFO with Cluster.Advertise value of a:b:c, err=address a:b:c: too many colons in address`), after the port's
own line. A reload refuses to change `client_advertise` (nats-server applies it).
Checked against nats-server: one server with all four (each port's INFO, `/varz`'s host and port, `/gatewayz`,
the log lines: the same); nine bad values for `client_advertise` and one for each block (the fatal lines the same);
a mixed cluster (nats-server n1 and n3 record our n2 at its advertised address, as they do a nats-server's); a unit
test (`advertiseHostPort`). Found, not changed here: the route INFO has no `leafnode_urls` (nats-server gossips each
server's leafnode URL through its routes), the leafnode INFO has no `cluster` or `ip`, and `/varz` has no `cluster`,
`gateway` or `leaf` objects.

**Step 20: `/varz`'s `cluster`, `gateway` and `leaf`.** The three objects nats-server's createVarz writes after
`max_pending`, each field omitted when empty (so `{}` without the block):
- `cluster`: `name` (s.info.Cluster: the configured name, the gateway's, or the one made up for a cluster port),
  `addr`, `cluster_port`, `auth_timeout`, `urls` (each route's host:port, without its user), `tls_timeout`,
  `tls_required`, `tls_verify`, `pool_size`.
- `gateway`: `name`, `host`, `port`, `auth_timeout`, `tls_timeout`, `tls_required`, `tls_verify`, `advertise`,
  `connect_retries`, `gateways` (each configured remote's name and URLs; this cluster's own entry as configured,
  duplicates and all), `reject_unknown`.
- `leaf`: `host`, `port`, `auth_timeout`, `tls_timeout`, `tls_required`, `tls_verify` (with `verify` only),
  `remotes` (`local_account`, `$G` when not set; `tls_timeout` with a tls block; `urls`; `deny`).
The defaults are setBaselineOptions': with a port, host `0.0.0.0`, TLS timeout 2 s, auth timeout 2 s (the TLS
timeout and a second with TLS), pool size 3. The cluster, gateway and leafnode `authorization { timeout }` and the
gateway's `connect_retries` are now kept (seconds, a float or a duration), for this only. A leafnode remote's URL
without a port gets 7422, as setBaselineOptions gives it (`tls://h` was refused as a bad URL).
Checked against nats-server: ten configs (none of the blocks; a cluster port only; all three with remotes, deny
lists and advertise; auth timeouts; TLS on all three; a gateway whose own entry repeats a URL; leaf remotes without
ports, with a user, an IPv6 host and a path; a named cluster with no port): the three objects and their place the
same, but for the made-up name. Not done: `tls_cert_not_after` (not in `/varz` anywhere here yet), a remote
gateway's URLs learned from its INFO (nats-server adds them, in a Go map's order), and a made-up cluster name
adopted from a peer (`/varz` keeps the one made at start; nats-server's shows the name at its first `/varz`). Unit
test: `varzClusterGatewayLeaf`.

**Step 21: leafnode URLs over routes, and the leafnode INFO's `ip` and `cluster`.** Before, a hub told its leafs only
its own leafnode URL, so a leaf that dialed one server of a hub cluster could not move to another when it went:
- The route INFO has `leafnode_urls`: this server's leafnode URL (with a leafnode port and not `no_advertise`).
- A route's URL (its INFO's `leafnode_urls` when that has one) is added to the ones this server tells its leafs
  (addLeafNodeURL), counted per route; when its route goes the count drops, and at 0 the URL goes
  (removeLeafNodeURL). Each change sends every leaf connection the leafnode INFO again (sendAsyncLeafNodeInfo: no
  `client_id`, `nonce` or `compression`).
- The leafnode INFO has `ip` (host:port) and `cluster` (cachedClusterName: the configured name or the gateway's;
  none for a made-up one), and the one sent after CONNECT (`connect_info`) has no `compression`, as nats-server's.
- An accepted leaf's INFO is not taken as a route's gossip (it was: an implicit route to the leaf's leafnode port).
Checked against nats-server: a two-server hub cluster with a raw leaf connection watching the INFOs as the second
server joins and leaves (the INFOs the same, mixed both ways too); a leaf (nats-server's and ours) on a hub cluster
(nats-server's, ours) reconnecting to the second hub server when its first stops; a unit test (in
`clusterPermissionsAreImportAndExport`). Not done: a leaf's `ws_connect_urls` (websocket URLs are not gossiped over
routes yet); the URLs' order (own first, then in the order routes came; nats-server's is a Go map's).

**Step 22: `TLS required for client connections`.** With client TLS, the line nats-server logs after `Listening for
client connections on ...`, before the address lines. `allow_non_tls` (its `TLS available` case) is still refused.

**Step 23: websocket URLs over routes.** A websocket client was never told the cluster's other servers, and when the
cluster's client URLs changed it got the TCP clients' INFO (the client port, the TCP URLs), which it cannot use:
- The route INFO has `ws_connect_urls`: this server's websocket URLs (getConnectURLs: `advertise`'s, else the
  port's addresses; their debug lines and `Unable to get websocket connect URLs` where nats-server logs them).
- A route's websocket URLs are added (and taken away when it goes, or goes into lame duck mode) as its client URLs
  are, and the clients told by kind (sendAsyncInfoToClients): TCP clients the client INFO when the client URLs
  change, websocket clients theirs (the websocket port, `connect_urls` the websocket URLs) when those change. Lame
  duck mode's INFO is a websocket client's own too.
- The leafnode INFO has `ws_connect_urls` (the other servers', s.websocket.connectURLsMap), so a leaf on a `ws://`
  remote can move to another hub server; its lines end `} \r\n` as nats-server's.
- A leaf connection over websocket is `lid_ws` in the log lines (formatClientID), on both sides.
Checked against nats-server: a raw websocket client and a raw leaf watching their INFOs as a second server joins and
leaves (the same, mixed both ways); TCP and websocket leafs of either server failing over between two hub servers of
either (all eight the same); the leaf log lines over websocket. Unit test: in `clusterPermissionsAreImportAndExport`.
Found: on shutdown nats-server logs each route's and leaf's `... connection closed: Server Shutdown`, ours none of
them (done in step 24).

**Step 24: shutdown's closing lines, and what checking them turned up.**
- Shutdown (Server.Shutdown) now closes the clients first, each logging `Client connection closed: Server Shutdown`
  at debug level, before `Initiating Shutdown...`; then, after the shutdown event, the accept loops' `[DBG] <kind>
  accept loop exiting..` lines and the routes', gateways' and leaf connections' closing lines (`Server Shutdown`),
  waited for (a second at most), and the system account's `[DBG] SYSTEM - System connection closed: Client Closed`
  (sendq's internalLoop). No link is made while the server stops.
- An accepted route's closing line names the INFO's host and port (processRouteInfo's made-up URL) when no solicited
  duplicate gave it one.
- A leafnode port and a gateway with no `system_account` named are refused (validateLeafNode's last check).
- configureAccounts' made-up user: with `system_account` the only account defined, no `authorization` block and no
  `no_auth_user`, clients without credentials become `nats-<8 base62>` in `$G` (sysAccOnlyNoAuthUser), kept across
  reloads; the first INFO still says `auth_required`, the plaintext warning leaves it out.
- A no_auth_user client's log label names it (`"A/user:a"`), as c.opts.Username does in nats-server.
- A route INFO about a gateway, on a server without gateways, is an error line and nothing more; it used to dial the
  gateway again and again. Gateway gossip and the lame duck INFO go once to each other server (forEachRemote), not
  on every pool connection.
Checked against nats-server: probes/release/shutdownlog.sh (a client, routes, a leaf, a gateway, and the other
servers' lines); the gateway gossip error in all four mixes; the made-up user's INFOs, label, /connz and a reload;
the validation errors. Unit tests: `systemAccountOnlyMakesAGlobalUser`, `leafPortAndGatewayNeedTheSystemAccount`.
Found, not done: `system_account: "$SYS"` with no `$SYS` account is accepted (nats-server: `error resolving system
account: account missing`), kept for configs that run today; a config variable that cannot be found is reported as
`<file>: variable reference can not be found: 'X'` where nats-server says `variable reference for 'X' on line N can
not be found`; system events sent over routes (STATSZ, SHUTDOWN) are not traced.

**Step 25: the config file's own errors, as nats-server gives them.** A file that did not parse said only `<file>:
parse error:`; its variables' errors named no line.
- The lexer's errors are lex.go's errorf messages, each with the line the lexer was on (`Parse error on line N:
  '...'`), the offending character as escapeSpecial writes it (a newline as `\n`, the end as Go's NUL eof rune).
- A lone `/` is taken as lex.go's fallthroughs take it: whitespace after a value, a terminator in an array or a
  map, an error at the top or a block's start, dropped before a map key.
- `variable reference for 'X' on line N can not be found` (and `could not be parsed: ...` for a cycle).
- A key with no value at the end: `config is invalid (<file>:<line>:<col>)`; a JSON-like file's last `}` is fine.
- No file name before these (ProcessConfigFile returns them as they are); a file that cannot be read gives the
  system's error (`open <path>: no such file or directory`, `read <path>: is a directory`).
Checked against nats-server: 68 broken files, one for each of lex.go's errors and more (the same first line but for
the next item). Unit test: `parseErrorsAsNatsServerGivesThem`.
Found by the probes: shutdown now closes every listener (client, websocket, MQTT, leaf, route, gateway) before the
links' closing lines, as Shutdown does; a peer's redial in that window was accepted and then dropped (a rare
`shutdownlog` difference).
Not done: an option's error has no `<file>:<line>:<col>:` before it as nats-server's has; the values parsed carry no
positions yet.

**Step 26: `verify` with no `ca_file`.** nats-server sets ClientCAs only from a ca_file; with none, Go checks a
client's certificate against the system's roots. Ours trusted no roots there, so a client certificate from a public
authority was refused (and with ceetls, which refuses every client when no root is trusted, all would be). The client,
websocket, MQTT and leaf listeners now trust the system's roots in that case, as the route and gateway ones already
did. Checked against nats-server: a client with no certificate and one from a private authority are refused by both.
Found, for step 28: a client's failed TLS handshake is not logged (nats-server: `[ERR] <addr> - cid:N - TLS handshake
error: <reason>`, `[DBG]` for a probe that hung up, with the subjects of certificates that failed verification).

**Step 27: TLS from ceetls.** `tls` and `pkey` (CeeSafeLibs, over OpenSSL 3) give way to ceetls's `ceetls_tls` and
`ceetls_pkey` (ADR 0007 there), which keep their APIs: the manifests name ceetls by git at one revision (f57159e),
and the imports change; nothing else in the code does. Nothing links OpenSSL now, so CI and the Docker build stage no
longer install it; the Docker build stage installs git, for ceesafec fetch. ceetls asks for ceesafec v0.95.77, so the
pin moves from v0.95.66. Checked before the switch, on ceetls's branches and then its main: the unit tests under
the alloc sweep, the 16 suites and the 20 release probes, all as before. One difference turned up and was fixed in
ceetls: a plaintext first record (`CONNECT {}` on a TLS port) got a TLS alert where nats-server writes nothing.
TLS error reasons (after nats-server's message and colon) are ceetls's words now.

**Step 28: a failed TLS handshake's lines.** Step 26 found that a client's failed handshake was not logged. Checking
every TLS listener against nats-server found more:
- **The lines were missing on every listener**, and a leaf's lacked its prefix and were always errors.
- **They are now doTLSHandshake's:** `Starting TLS client connection handshake` (`... leafnode server handshake`),
  then on failure `<addr> - cid:N - TLS handshake error: <reason>` (`TLS leafnode handshake error` for a leaf, with
  its `lid`). A timeout or a plaintext first record (isClientProbeTLSHandshakeError) is logged at debug, and anything
  else as an error. A timeout adds tlsTimeout's `TLS handshake timeout`. Then come closeConnection's
  `Client connection closed: TLS Handshake Failure` (debug) or `Leafnode connection closed: TLS Handshake Failure`
  (info). On success, `TLS handshake complete` and `TLS version 1.3, cipher suite TLS_AES_128_GCM_SHA256`.
- **The reason** is Go's words where nats-server's are Go's: `EOF`, `read tcp <local>-><remote>: i/o timeout`, and
  `tls: first record does not look like a TLS handshake`. Otherwise it is ceetls's words. A client certificate that
  failed verification is named after it (` (CN=... SHA-256: <hex>)`).
- **MQTT and leafs:** an MQTT client's `Client connection created`, and an accepted leaf's
  `Leafnode connection created`, now come before the handshake, as in nats-server.
- **Websocket:** the websocket port logs Go's http.Server line, `[ERR] websocket: TLS handshake error from <addr>:
  <reason>`.
- **/connz:** a client, MQTT client or leaf whose handshake failed is in the closed ring as `TLS Handshake
  Failure`, as saveClosedClient keeps it (`Cmd.Unregistered`).

**The ceetls change behind it** (ceetls PR #38, merged as 1a3a3fc, which the manifests now name; ADR 0007's amendment of 2026-12-11):
- **The extended master secret.** ceetls's TLS 1.2 server required it, so step 27 had refused every client that
  cannot send it. That includes LibreSSL before 3.6 (macOS's own Python and curl), which nats-server and 1.0.0 take.
  `ceetls_tls` servers no longer require it, as OpenSSL and Go do not.
- **What a server can report:** it gives the cipher suite (`TlsStream.cipherSuite`, `TlsCipherSuites.name`) and a
  refused client's certificates (`acceptWithinReporting`, `TlsCertificates.subject`).

**Checked:**
- The probe `release/tlshs.py` (BIN, OUT; run with an OpenSSL Python) sends seven handshakes to the client port
  with `verify` (hang up, plaintext, silent, a client refusing the server, no certificate, a certificate from
  another CA, a good client), and the first four to the MQTT, websocket and leafnode ports. It then lists
  `/connz?state=closed`.
- Against nats-server, every line and record is the same, apart from three expected differences:
  - nats-server's own order of the close and timeout lines varies;
  - reasons are ceetls's words where they are not Go's;
  - leafs' cids come from the route id range (known).
- macOS's LibreSSL 2.8.3 Python connects over TLS 1.2 again. Unit tests: `handshake_tests.cee`.

**Not done:**
- Solicited leafs', routes' and gateways' handshake error lines had no `<addr> - lid:N` prefix: done in step 29.
- A plain HTTP request on the websocket TLS port does not get Go's `400 Bad Request` answer.

**Step 29: routes', gateways' and dialing leafs' TLS handshakes.** They still wrote an unprefixed
`[ERR] TLS route handshake error: ...` (with a made-up ` (dialing)` for a dialed route), closed as `Client Closed`,
and a route's `Route connection created` came before its handshake. They now write doTLSHandshake's lines:
- **Before:** `Starting TLS route client handshake` when this server dialed, `... server handshake` when it accepted
  (`gateway`, and `leafnode` for a dialing leaf), at debug, with the link's `<addr> - rid:N` prefix.
- **On failure:** `TLS route handshake error: <reason>`, as an error for routes and gateways whatever the reason; a
  leaf's timeout is at debug. A timeout adds `TLS handshake timeout` (an error for routes and gateways). The reason
  names the certificates verification refused, now on the dialing side too. The close line says
  `TLS Handshake Failure`.
- **On success:** `TLS handshake complete` and `TLS version ..., cipher suite ...` for routes and gateways (nats-server
  writes neither for a leaf). `Route connection created` now comes after them, as createRoute writes it.

**The ceetls change behind it:** ceetls PR #40 adds `TlsStream.connectWithinReporting`, the dialing side of
`acceptWithinReporting`: the certificates a refused server presented. ceetls is pinned at its merge commit,
68386a6.

**Checked:**
- The probe `release/tlslinks.sh` (a hub with TLS on its cluster, gateway and a leaf remote; nats-server peers with a
  certificate from another CA, one good route peer; then a hang-up, plaintext and silent connection on the route
  and gateway ports) gives nats-server's lines, apart from two expected differences:
  - reasons are ceetls's words where they are not Go's;
  - a Go peer that dials with a certificate from another CA sends it here and is refused by verification. Against
    nats-server it sends none (`tls: client didn't provide a certificate`), because Go's server lists the CAs it
    trusts in its certificate request, and ceetls's lists none.
- `linklog.sh` and `tlshs.py` as before; unit tests plain and under the alloc sweep.

**Step 30: `tls { min_version }`.** It was refused as not supported yet. nats-server's parseTLSVersion takes `"1.2"`
and `"1.3"` and refuses the rest. `TlsOptions.minVersion` holds it, and every TLS configuration built from a block
applies it with ceetls's `TlsConfig.minVersion`. That covers the server side of client, route, gateway, leaf node,
WebSocket and MQTT connections, and the client side of routes, gateways and leaf remotes, as Go's `config.MinVersion`
does. The errors are nats-server's: `error parsing tls config: unsupported TLS version: TLS 1.0` (and 1.1),
`unknown version: <text>`, and `'min_version' wrong type: <value>`, with the value as fmt's `%v` writes an integer,
a float or a bool. A map's `%v` is Go pointers, so it can't be matched; ours prints its type. `min_version` in the
`leafnodes` block itself, the lowest nats-server version a leaf may run, is a different option and stays refused.

**Checked:**
- Every error, printed by nats-server's `-t` on 2026-12-12, in `conf_tests.cee`'s `tlsInConfig`, with
  `minimum_version` an unknown field in a `tls` block, as in Go.
- The probe `release/tlsminver.py`: each server with `min_version: "1.3"`, then clients capped at TLS 1.2 (refused
  with a protocol_version alert), at 1.3 and uncapped (PONG); then `"1.2"` with the 1.2 client. The masked lines
  match except the refused handshake's reason, which is ceetls's wording (`alert sent: protocol_version` against
  Go's `client offered only unsupported versions: [303 302 301]`), as `differences.md` says of handshake reasons.
- check, fmt, and the unit tests, plain and under the alloc sweep.

**ceetls PR #41: the CAs in a certificate request.** Step 29's second expected difference is gone. ceetls's
certificate request now names the subjects of the roots it trusts, as Go's does, so a nats-server peer holding a
certificate from another CA sends none and the handshake fails with `certificate_required`, the same line as
nats-server's `tls: client didn't provide a certificate` up to the wording. ceetls's client also sends no
certificate when the server's list names none of its issuers, as Go's does. ceetls is pinned at the merge commit,
b68a2c6. Checked: `tlslinks.sh` differs from nats-server in reasons' wording only; `tlshs.py` and `tlsminver.py`
give the same lines as before; check, fmt, and the unit tests, plain and under the alloc sweep.

**Step 31: `tls { handshake_first }` for client connections.** It was refused in every `tls` block. parseTLS takes
`handshake_first` (or `first`, `immediate`) as a bool, `"true"`/`"on"`, `"false"`/`"off"`, `"auto"`/`"auto_fallback"`
(TLS first with a 50 ms fallback) or a duration (the fallback delay; a negative one is no fallback). For clients,
createClient then holds the INFO back: the TLS handshake comes first and the INFO goes over it. With a fallback, the
server waits that long for any byte from the client; a client that sends nothing gets the plain INFO and shakes
hands as usual. nats-server reads up to four bytes under a deadline and replays them into the handshake. Here
`firstBytesWithin` peeks (since ceesafec v0.95.82, `AsyncTcpStream.peek` under `Async.timeout`, which parks until
bytes arrive; before it, `peekNow` every 2 ms; the wait's end is told by `AsyncError.TimedOut`, not by the time
taken, as the timer may fire a little early), so nothing is taken and ceetls's
`acceptWithinReporting` reads the client's hello itself. Without a fallback, startup warns `Clients that are not
using "TLS Handshake First" option will fail to connect`. A reload notes the two settings when they change, as
nats-server's tlsHandshakeFirst options do. In the cluster, gateway, websocket and MQTT blocks, nats-server parses the
key and does nothing with it; so does this server. In the `leafnodes` block and leaf remotes it is still refused:
nats-server honours it there, and the leaf flow is not done.

**Checked:**
- The errors (`field "handshake_first"'s value "x" is invalid`, `field "immediate" should be a boolean or a string,
  got int64`) and the accepted values with their fallback delays, printed by nats-server's `-t` on 2026-12-12, in
  `conf_tests.cee`'s `tlsInConfig`.
- A new conformance suite `tlsfirst` (`configs/tlsfirst.conf`, `handshake_first: "auto"`; added to CI): a client
  that starts TLS at once and reads the INFO over it; two such connections; a client that waits for the plain INFO
  after the fallback; a plaintext CONNECT after it, dropped. 4 cases, differing 0. `tls` and `tlsverify` still 0.
- The probe `release/tlsfirst.py` (true, `"auto"`, `"300ms"`; a TLS-first client and a classic one): the same
  outcomes and lines as nats-server's. With `true` the classic client is closed at the TLS timeout without an INFO.
  The only difference is whether `TLS handshake timeout` comes before or after the closed line. nats-server writes
  the two from different goroutines, and its own order varies between runs.
- Reload from `false` to `"auto"` to `"300ms"`: the same `Reloaded:` lines as nats-server's.
- check, fmt, and the unit tests, plain and under the alloc sweep.

**Step 32: leaf nodes' `handshake_first`, and a remote's `first_info_timeout`.** Step 31 left both leaf sides
refused. They are now done, as createLeafNode does them:
- **The hub (the `leafnodes` block's `tls`):** the INFO waits for the TLS handshake and goes over it. With a
  fallback delay, a leaf that sends nothing by then gets the plain INFO first (`firstBytesWithin`, as for clients).
- **A remote (its `tls`):** it shakes hands as soon as it has dialed, before reading the hub's INFO
  (leafClientHandshakeIfNeeded). The TLS that otherwise follows a `tls_required` INFO is skipped. There is no
  fallback on this side, and `ws://`/`wss://` remotes ignore the option, as in nats-server.
- **`first_info_timeout`** was accepted and ignored, so a remote could wait forever for a hub that never sends an
  INFO. A remote now gives up after it (default 1 s; 0 means the default), as nats-server's read deadline does, and
  closes as a `Read Error`. Async.timeout cancels the pending read, which then ends as a peer's close would, so the
  time taken tells a deadline from a hang-up.
- **ceetls PR #42:** a ceetls client now fails with `NotTls`/`Handshake(0)` when the server's first record isn't
  TLS, as Go's does ("first record does not look like a TLS handshake", logged at debug for a leaf). Before it, a
  TLS-first remote dialing a classic hub logged `alert sent: decode_error` at [ERR]. ceetls is pinned at its merge
  commit, 8023f8a.

**Checked:**
- The probe `release/leaftlsfirst.py`: hub and remote in mixed pairs with nats-server (both TLS first; hub `"auto"`
  with a classic remote; hub `"300ms"` with a TLS-first remote; and the two mismatches), with the side under test
  either way: whether the link forms, and that side's lines, up to the attempt the shutdown cuts off. At ceetls
  8023f8a: 10 cases, differing 0, on each of three runs. The `tls`, `tlsverify` and `tlsfirst` suites stay at 0.
  Three debug lines nats-ceesafe didn't write on any leaf link (`Trying to connect as leafnode to remote server on
  ...`, `Remote leafnode connect msg sent`, `Leafnode Ping Timer`) were left out of the comparison; step 33 adds
  them, and the probe now compares every line.
- A remote against a listener that never sends anything: `Leafnode connection closed: Read Error` after 1 s, as
  nats-server.
- `first_info_timeout` and the leaf `handshake_first` values in `leaf_tests.cee` and `conf_tests.cee`.
- check, fmt, and the unit tests, plain and under the alloc sweep.

**Step 33: ping timers on routes, gateways and leaf nodes.** Links pinged every two minutes and ended after two
unanswered PINGs, whatever their configuration; `ping_interval` and `ping_max` were ignored in `cluster` and
`leafnodes` and unknown fields in `gateway`. Now, as client.go's setFirstPingTimer, setPingTimer, processPingTimer
and adjustPingInterval do (`linkPinger` in routes.cee):
- **The schedule:** the first PING after the shorter of the interval and 1 s (firstPingInterval), plus up to a fifth
  more at random; then one each interval. The interval is the block's `ping_interval`, else the server's; routes'
  is capped at 30 s and gateways' at 15 s, so by default a route pings every 30 s and a gateway every 15 s. A
  config over the cap gets nats-server's warning (`Cluster 'ping_interval' will reset to 30s which is the max for
  routes`, and the gateway's).
- **Who pings:** routes, gateways and spoke leaf connections always do. A hub's leaf connection skips a PING while
  the leaf was active within the interval (messages, interest or a PING) and a round trip was measured within the
  hour, with `Delaying PING due to remote client data or ping <d> ago`. "Measured" means a PONG came back
  (`c.rtt != 0`); the client pinger had taken it as "a PING was sent", and now takes it as nats-server does.
- **Stale links:** with `ping_max` PINGs unanswered (the block's, else the server's), the link is sent
  `-ERR 'Stale Connection'` and closes as `Stale Connection`; `routeTasks` reports it to the caller that writes the
  closing line.
- **Debug lines:** `<Kind> Ping Timer` (Router, Gateway, Leafnode, Client) at each firing and `Stale Client
  Connection - Closing`, for links and clients, not MQTT connections, which have no ping timer in nats-server.
  `Trying to connect to route on <host:port> (<ip:port>)` and `Route connect msg sent` for routes, `Trying to
  connect as leafnode to remote server on "<host:port>"` (with the address a name resolved to) and `Remote
  leafnode connect msg sent` for remotes. A remote with a host name now dials one of its addresses at random, as
  getRandomIP does.
- **IPv6 peers** in link lines are written in brackets (`[::1]:7422 - lid:3`), as client lines already were.

**Checked:**
- The probe `release/linkping.py`, the side under test against nats-server, and the same with nats-server on both
  sides: a route and a gateway at `ping_interval: "2s"`, a leaf hub and a spoke (dialing `localhost`), a fake leaf
  that never answers (`ping_max: 2`: PING, PING, `-ERR 'Stale Connection'`, closed as `Stale Connection`),
  clients at 1 s (one answering, one publishing, so `Delaying PING`), and the two cap warnings. 8 cases, differing
  0 on three runs; counts of timer and dial lines may differ by one at the window's edges.
- `release/leaftlsfirst.py` with nothing left out: 10 cases, differing 0.
- Every conformance suite CI runs, differing 0.
- `linkPingOptions` in `leaf_tests.cee`; check, fmt, and the unit tests, plain and under the alloc sweep.

**Kept differences:** configuration warnings are logged as `[WRN]` lines naming the file, where nats-server prints
them to standard error with the line and column (now in `differences.md`).

**Step 34: subject mappings.** `mappings` (and `maps`) at the top level and in accounts were refused. They now
work as accounts.go's AddWeightedMappings and selectMappedSubject and opts.go's parseAccountMappings have them
(`mappings.cee`, on the subject transforms JetStream already had):
- **Config:** a source subject maps to a destination, a list of weighted destinations or one as a map (`dest` /
  `destination`, `weight` as a number or `"40%"`, `cluster`). nats-server's errors, word for word: a missing or
  invalid weight, an unknown field, a source that is not a subject, and AddWeightedMappings' duplicate entries,
  weights over 100 and invalid destinations (`Error adding mapping for "foo.*" to "bar.{{wildcard(2)}}" : ...`).
  `{{account-hash()}}` is the account's name hash; the import and leaf-remote variants have no value here.
- **Weights:** the source itself takes what the weights leave, unless it is listed (then the rest is lost);
  destinations are sorted by weight and summed, and a random draw out of 100 picks one. A cluster's own
  destinations apply on its servers.
- **Where it applies:** a client's publish (NATS, WebSocket, and MQTT, whose publishes go through the same reader)
  is mapped in the connection's reader before its permission is checked, so permissions name the mapped subject,
  and traced as `<<- [MAPPING from -> to]`. A leaf node's message is mapped in the router. A service import's
  request is mapped by the exporting account. Leaf nodes are told of the sources as interest
  (initLeafNodeSmapAndSendSubs). A message whose mapping left no destination is counted and dropped.
- **/accountz** lists an account's mappings (ExtMap: sources sorted, each destination's summed weight).
- **A reload** that changes a mapping is refused with the accounts' message. Subject mappings in account JWTs are
  still refused.

**Checked:**
- The probe `release/mappings.py` against nats-server: plain, wildcard, partition and split destinations, 100%,
  50/50, lossy and kept-remainder weights over 200 messages, cluster-scoped destinations with and without the
  cluster, a permission that names only the mapped subject, `{{account-hash()}}`, a service import mapped by its
  exporter, /accountz's mappings, the trace lines, 12 config errors, and a nats-server leaf publishing through a
  hub with mappings: 17 cases, differing 0.
- `mapping_tests.cee`; every conformance suite CI runs; check, fmt, and the unit tests, plain and under the alloc
  sweep.

**Step 35: subject mappings in account JWTs.** An account JWT with `mappings` was refused (MEMORY) or unusable
(directory). Now it is read as updateAccountClaims reads it, onto step 34's mappings:
- **Validation:** jwt's Mapping.Validate (a source or destination that is not a subject, a weight over 100, weights
  over 100 in all, per cluster and for the rest) makes the account invalid, as verifyAccountClaims' blocking issues
  do. A weight that does not decode (not a uint8) makes the JWT not decode. A weight left out is 100
  (WeightedMapping.GetWeight).
- **A claims update** checks each mapping as AddWeightedMappings would add it (claimValidate's
  validateAccountClaimMappings): one that does not compile is answered `jwt validation failed` with
  `mapping "bad.*" -> "bad.{{nope(1)}}": invalid mapping destination: ...` (or `mapping "a": duplicate entry for
  "b"`), and the account keeps its mappings. An update that is taken replaces the account's mappings, for new
  connections' settings and the router.
- **At startup** (a MEMORY preload, or a stored JWT), a mapping that does not compile is logged,
  `[ERR] Error adding subject mapping "bad.*" for account [<key>/<name>]: ...`, and left out.
- **Claims answers are logged** as respondToUpdate logs them: `[ERR] <message> - <account> - <error>`, or at debug
  `<message> - <account>`.
- `{{account-hash()}}` hashes the account's public key.


**Checked:**
- The probe `release/jwtmappings.sh` against nats-server, with nsc: plain, 50/50, 40%-and-the-rest, wildcard,
  account-hash and cluster destinations; with the full resolver, a push that removes one mapping and adds another,
  and a push with a destination that does not compile (refused, logged, the old mappings kept); with RESOLVER=mem,
  the preloaded JWT with that destination (logged, left out) and /accountz's mappings; with CLUSTER=1, the cluster's
  destination. Same in each mode, but for /accountz after a push (step 36).
- `mapping_tests.cee` (jwtMappingsValidate, jwtMappingErrors); every conformance suite CI runs; check, fmt, and the
  unit tests, plain and under the alloc sweep.

**Step 36: /accountz after a claims update.** /accountz's accounts, imports and exports, mappings and system
account were the ones at startup (MonitorInfo was made once), so with a full resolver an account pushed later was
reported as not existing, and the system account's `$SYS.REQ.ACCOUNT.<acc>.INFO` described it as it was. Now the
monitoring information sits in a cell (`MonitorCell`) on the server's shared state; a claims update that changes the
accounts makes it again from the new settings (`monitorInfoWithAccounts`: the accounts' part new, the rest copied),
each monitoring request reads the one in force, and the router takes the new one with the accounts update for the
system account's requests.

**Checked:**
- `release/jwtmappings.sh` with the full resolver now also the same for /accountz's mappings after each push, its
  account list, and `$SYS.REQ.ACCOUNT.<acc>.INFO`'s mappings; with RESOLVER=mem and with CLUSTER=1, still the same.
- Every conformance suite CI runs; check, fmt, and the unit tests, plain and under the alloc sweep.

**Step 37: mapping functions in import subjects.** `$n` and `{{...}}` in an import's subjects were refused, in a
configuration file and in an account JWT, and so was a literal subject imported onto one with wildcards. Now an
import is installed as nats-server installs it (addMappedStreamImportWithClaim, addServiceImportWithClaim):
- **When the import's subject has wildcards** and the other subject differs, nats-server's strict transform is made
  from the subject to the other with its `*` numbered (transformTokenize); its complaint is the import's error,
  `failed to create mapping transform for stream import subject from "foo.*.*" to "bar.$1": invalid mapping
  destination: not using all of the token wildcard(s) in bar.$1` (a service import names the local subject first).
  The other subject is kept with its placeholders as `*` (transformUntokenize), and their order with it
  (`StreamImport.order`, `ServiceImport.order`): the k-th `*` of the target takes the source wildcard the k-th
  placeholder names (`importPlaceholders`, `mapSubject`). A shadow subscription maps back with the same order, as
  nats-server's `subjectTransform.reverse` does (which is not always the inverse).
- **When it has none**, `$1` and the rest are plain text, and a literal subject may be imported onto a subject with
  wildcards: the stream import delivers under its `to` as written, the service import sends to its subject.
- **In an account JWT**, a local subject's `$n` references count as wildcards in the claim's validation
  (RenamingSubject.Validate: a reference past the subject's wildcards is a blocking error); `{{wildcard(n)}}` does not
  count, so such a claim is invalid, as in jwt.
- `{{account-hash()}}` and the other account scoped functions, which nats-server resolves when the import is
  installed, are refused: `account scoped mapping functions are not supported yet`.

**Checked:**
- The probe `release/importmaps.py` against nats-server: 15 configurations with `$n`, `{{wildcard(n)}}`, `*` mixed
  with `$1`, too few or out-of-range references, `partition()`, `>` before a reference, `$` in a literal subject,
  for stream and service imports; the startup errors and the subjects received. Same in all.
- `release/jwtimports.sh` with nsc: nine accounts importing from one with local subjects using `$n` (those nsc takes),
  with the full resolver and with RESOLVER=mem. Same.
- `tests/fixtures/account_checks.txt` regenerated with jwt v2.8.3 and seven new local subject cases;
  `imports_tests.cee` (importPlaceholdersMap, importMappingComplaints); every conformance suite CI runs; check, fmt,
  and the unit tests, plain and under the alloc sweep.

With this, the gaps this section set out to fix are done. What `site/reference/not-supported.md` still lists as
not done (the subject match cache, stream moves, MQTT log lines and the rest) is larger work, not taken up here.

## After 1.0: the refused list (2026-12-12)

The items of `site/reference/not-supported.md` that are refused today, taken one at a time, smallest first.

**Step 38: `-t` and `--test_reload`.** `-t` was refused. Now it does what nats-server's does (ConfigureOptions with
CheckConfig, main.go):
- The file and the flags are read and checked as at start (`optionsFromArguments`: the config, the operator, the
  system account, the links, the TLS files), then `nats-ceesafe: configuration file <file> is valid (<digest>)` goes
  to standard error, status 0. No port, log file or store is opened.
- **The digest** is conf.ParseFileWithChecksDigest's: `sha256:` and the SHA-256 of encoding/json's Encoder output for
  the parsed map (`configDigest` in conf.cee: keys sorted, `<`, `>`, `&`, U+2028 and U+2029 escaped, floats in
  strconv's shortest form, `f` from 1e-6 to 1e21 and `e` outside it, a newline at the end). It is kept in
  `ServerOptions.configDigest`.
- With `-t`, the file's warnings fail the check (status 1), as ProcessConfigFile's processConfigErr does there; `-t`
  without `-c` gives `must specify [-c, --config] option to check configuration file syntax`.
- `--test_reload <file>` (only with `-t`, else `--test_reload can only be used together with -t`): the same flags over
  that file (prepareReloadOptions), then the reload's own refusal (`reloadRefusal`); a refusal is printed with status
  3, nats-server's ErrConfigReloadNotSupported, as `CliError.NeedsRestart`. The file's warnings do not fail it.
- Found on the way: nats-server's configWarningErr writes `invalid use of field "<key>": ` before its reason; ours did
  not. The duration and MQTT `consumer_replicas` warnings now do (`fieldWarning`); the two `ping_interval will reset`
  warnings are plain configErrs in Go too.

**Checked:**
- `tests/fixtures/conf_digest_go.txt`: nats-server's digest of each of the 49 texts of the parser's corpus, and
  `conf_digest_more_go.txt` of 14 more (floats in both forms, a negative zero, HTML characters, U+2028, a control
  character), written by tools' `confdigest` (ParseFileWithChecksDigest); `digestsAsNatsServerGivesThem` matches
  all of them. `checkingTheConfiguration` in reload_tests.cee.
- The probe `release/checkconfig.sh`, 19 command lines against nats-server 2.16: the digests (with variables, an
  include, HTML characters, U+2028), missing and broken files, warnings, a TLS file that is not there, and reloads
  that are allowed, refused, or allowed because a flag overrides the file. Same stderr and status in 15. The other 4
  are the known difference of option errors: no `<file>:<line>:<col>:`, and no blank line after them.
- Found on the way too: a TLS certificate, key or CA file that could not be read said `cannot read`; it now gives the
  system's reason as Go does (`open <file>: no such file or directory`).

- The refusal gate `release/refuse.sh` without `-t`, and with the mapping entries that steps 34 to 37 made work
  replaced by `{{account-hash()}}` in an import, still refused: 17 refused of 17.

Not done: /varz `config_digest` and `config_load_time` (the monitoring information is not rebuilt on a reload yet).

**Step 39: /varz after a reload.** /varz had no `config_load_time` or `config_digest`, and kept the limits of the
start after a reload changed them. Now, as updateVarzConfigReloadableFields does:
- `config_load_time` (s.configTime: the start, then each reload, in UTC) and `config_digest` (step 38's digest; empty
  without a file) follow `subscriptions` (MonitorInfo.configLoadNs, .configDigest). `http_req_stats`, which comes
  between them in nats-server's Varz, is still left out.
- A reload that succeeds rebuilds the monitoring information (`refreshMonitorInfo`): `ping_interval`, `ping_max`,
  `auth_timeout`, `max_control_line` and `max_payload` from the new settings, the time of the reload, the new
  file's digest. The accounts are the new settings' (a reload refuses any change to them).

**Checked:**
- The probe `release/varzreload.py` against nats-server 2.16: /varz at start and after a SIGHUP that changes the
  five limits and a password. The values, the load time moving past the start, each digest being the one `-t` gives
  for the file, and the two fields' place: same in 15 of 15 (the build before this step: 9 different).
- `varzConfigLoadTimeAndDigest` in monitor_tests.cee; check, fmt, and the unit tests, plain and under the alloc
  sweep.

**Step 40: /varz `http_req_stats`.** The last field step 39 left out between `subscriptions` and `config_load_time`.
`HttpReqStats` (monitor.cee) holds one atomic count per endpoint nats-server counts and this server serves
(`/accountz`, `/connz`, `/gatewayz`, `/healthz`, `/jsz`, `/leafz`, `/routez`, `/subsz`, `/varz`), in an `Arc` that
every copy of the MonitorInfo shares, so a reload or a claims update keeps the counts and the system account's VARZ
gives them too. As in nats-server's handlers: a GET counts before its reply, so a /varz counts itself; /connz and
/routez count only once their query is read (a bad `state` or `subs` is a 400 not counted), the others first of all,
a bad query too; `/subscriptionsz` counts as `/subsz`; `/raftz` and unknown paths are not counted. Only the endpoints
asked for are listed, in byte order (Go's map keys); `{}` before any.

**Checked:**
- The probe `release/httpreqstats.py` against nats-server 2.16: 16 requests (each endpoint, bad queries for /connz,
  /routez and /leafz, the alias, an unknown path, a /varz with a query), then /varz and `$SYS.REQ.SERVER.PING.VARZ`.
  The statuses, and http_req_stats in both: same.
- `varzConfigLoadTimeAndDigest` extended (`{}`, then counts in order, an uncounted path); check, fmt, and the unit
  tests, plain and under the alloc sweep.

**Step 41: /varz's settings.** /varz left out the fields that come from the configuration. Now, in Varz's order:
`auth_required`, `tls_required` and `tls_verify` (omitempty, as INFO has them) after `port`; `max_connections` and
`max_subscriptions` (omitempty) before `ping_interval`; `http_base_path` ("") and `https_port` (0) after `http_port`,
both refused options here; `tls_timeout` (the client TLS timeout, 2 s by default with TLS or not) and
`write_deadline` (10 s, also refused) before `start`; `system_account` (the configured one or `$SYS`) at the end.
A reload refreshes the ones updateVarzConfigReloadableFields refreshes: auth_required, tls_required, tls_verify,
max_connections, tls_timeout.

**Checked:**
- The new probe `release/varzfields.py` against nats-server 2.16, four configurations (plain; accounts with a system
  account, limits and tags; client TLS with verify and a timeout; JetStream): the keys, their order and the values
  that do not vary by run. Same but for the fields listed as missing in `differences.md`, and `subscriptions` (the
  `$SYS` internal subscriptions, a known difference).
- `release/varzreload.py` with max_connections and auth_required: 19 of 19. Check, fmt, the unit tests, plain and
  under the alloc sweep.

Not done: `tls_cert_not_after` needs a certificate's expiry from ceetls_tls (`TlsCertificates` gives the DER and the
subject only); the counters are step 42.

**Step 42: /varz's counters.** In Varz's order: `routes` (every route connection, pooled ones too), `remotes` (the
servers routed to) and `leafnodes` after `total_connections`; `in_client_msgs`, `in_client_bytes`,
`out_client_msgs` and `out_client_bytes` beside the totals; `stale_connections` and `stalled_clients` after
`slow_consumers`; `slow_consumer_stats` and `stale_connection_stats` (clients, routes, gateways, leafs) at the end.
- The router counts the clients' share where it counts the totals (`isClientConn`: a plain, websocket or MQTT
  client, not a route, gateway or leaf node), and slow consumers by kind (`connKind`). statsz's `sent_to_clients`
  and `received_from_clients` now use the clients' share too; they gave the totals.
- Stale connections and stalls are seen by the connections' own tasks, so they count into `ConnCounters`, an `Arc`
  shared by Shared, each client Session and every MonitorInfo: a client's pinger, and the route, gateway and leaf
  tasks when a link ends stale; a stall when a publisher starts waiting for a slow consumer.

**Checked:**
- The probe `release/varzcounts.py` against nats-server 2.16: servers A and B in a cluster, a leaf node L of A;
  subscribers on each, publishers on A and L. The counts above on all three servers, 52 values: same. With the
  system account on, the client counts, links and per-kind stats still agree; the totals differ by the system
  messages, whose sizes are a known difference.
- `release/varzstale.py`: a client that never answers PING; stale_connections and its stats: same.
- `release/varzfields.py`: the keys, order and values of four configurations; now different only in the fields
  `differences.md` lists. `varzreload.py`, `httpreqstats.py`: same. Check, fmt, the unit tests, plain and under the
  alloc sweep.

**Step 43: /varz's `jetstream` and `cores`.** `jetstream` (between `websocket` and `tls_timeout`) is JetStreamVarz,
written by the router with statsz's `writeJetStreamVarz`, now with the store directory for /varz (`withDir`), and `{}`
without JetStream; it rides in the Snapshot as JSON. `cores` (Thread.cpuCount, as statsz has it) follows `uptime`.

**Checked:** /varz of a JetStream server against nats-server 2.16: the `jetstream` object the same but for
`max_memory` (256 MiB on macOS, a known difference) and `max_storage` (the disk's free space); the fields' places and
`cores`. `varzfields.py`: now different only in `go`, `mem`, `gomaxprocs`, `cpu`, `feature_flags`,
`disk_io_wait_stats` and `tls_cert_not_after`. `varzcounts.py`: 52 of 52. Check, fmt, the unit tests, plain and under
the alloc sweep.

**Step 44: /varz's `tls_cert_not_after`.** The expiry of each TLS block's certificate, in RFC 3339 UTC and left out
without TLS, as nats-server's tlsCertNotAfter gives it: last in Varz, and last in its `cluster`, `gateway`, `leaf`,
`mqtt` and `websocket` objects. ceetls_tls had no way to read a certificate's dates; the ceetls session added
`TlsCertificates.notAfter` (ceetls PR #46), and the pin moves to its merge, 4c40e11, which also brings #43 to
#45 (the TLS 1.2 client's extended master secret optional, CA-signed certificates in ceetls_pkey).
- `certNotAfter` (secure.cee) reads the first certificate of a block's cert_file; `certNotAfters` gives the six, in
  the options, read with them by `optionsFromArguments`: at start, and in a reload's blocking task (async code may
  not read files), so a reload that changes a certificate changes the date.

**Checked:**
- The probe `release/varzcert.py` against nats-server 2.16: six self-signed certificates of different lifetimes, one
  for each block, then a reload that gives the server another: the twelve dates, same.
- The unit test `varzTlsCertNotAfter`: otherroute.pem's date as openssl gives it, none without TLS or for a file
  that is not a certificate, and the field's place. `varzfields.py`: now different only in `go`, `mem`,
  `gomaxprocs`, `cpu`, `feature_flags` and `disk_io_wait_stats`. `varzcounts.py`, `varzreload.py`: same. Check, fmt,
  the unit tests, plain and under the alloc sweep. The TLS probes (`tlsfirst.py`, `tlshs.py`, `tlsminver.py`,
  `tlslinks.sh`, `leaftlsfirst.py`): the same output with the old pin and the new.

**Step 45: clustered JetStream without routes.** nats-server takes a server with a cluster or a gateway port as
clustered (standAloneMode); with no routes it stops after JetStream's banner: `Starting JetStream cluster`, `Took`,
then `[FTL] Can't start JetStream: JetStream cluster requires configured routes or solicited leafnode for the system
account`, exit 1. This server ran on, standalone. Found by the step 44 probe, whose first config had a cluster port
and JetStream.
- The same lines and exit, from JetStream's task (`setNoRoutes`).
- canExtendOtherDomain (a leaf node remote in the system account whose deny_imports leave `$NRG.>` alone) is the
  exception: nats-server then clusters over the leaf node, which is not done here, so with no routes that is refused
  with the options (`jetstream cluster over a leaf node in the system account is not supported yet`). A standalone
  server with such a remote logs nats-server's two notices that it does not extend the domain (`setNoExtend`).

**Checked:**
- The probe `release/jsnoroutes.py` against nats-server 2.16, six configs: a cluster port, a gateway port, routes, a
  system leaf node with and without `$NRG.>` denied, and a standalone server with one. The lines and exit status:
  same, but for the refused one.
- The unit test `jetStreamClusterOverALeafIsRefused`. Check, fmt, the unit tests, plain and under the alloc sweep.

**Step 46: `$SYS.REQ.SERVER.<id>.KICK`, `.LDM` and `.RELOAD`.** The three requests that act on one server, answered
as zReq answers: `{"server":{...}}`, or with `"error":{"code":500,"description":...}`.
- KICK (DisconnectClientByID) closes a client or leaf node with the new reason `Kicked` (`/connz` closed, the
  `Client connection closed: Kicked` line); `no such client or leafnode id` otherwise. LDM (LDMClientByID) sends one
  client lame duck mode's INFO, made by the control task as for SIGUSR2's and sent by the router
  (`Cmd.LdmClient`), with the `[DBG] ... - Sending Lame Duck Mode info to client` line, from the client's own
  ConnLog, which the router now holds; `no such client id`, or the protocol-0 refusal, otherwise. A KICK or LDM body
  that does not decode is not answered: `[ERR] SYSTEM - Error unmarshalling kick client request: ...`.
- RELOAD runs SIGHUP's reload in the control task and answers with its error rather than logging it: `reload` now
  returns why it failed. The router hands it, LDM's INFO and the lines it cannot log (`SYS_LOG`) to the control task
  through the claims queue.
- A reload's notices are now all of nats-server's for what it can reload, in Options' order: `max_connections`,
  the users and accounts, the single user's name, password and token, `ping_interval`, `ping_max`, the auth timeout
  (as in force: a TLS timeout and a second when not set), `max_control_line`, `max_payload`, `tls timeout`, `tls`.
  The last line names the config digest, as does "Using configuration file" at start, which lacked it.

**Checked:**
- The probe `release/sysreqctl.py` against nats-server 2.16: KICK and LDM of a client, of an unknown cid, with no
  body and a truncated one, with another server's name, of a protocol-0 client; RELOAD that works, is refused and
  cannot parse; the replies, the clients' view, `/connz`'s closed reasons and the log lines: 18 of 18 the same.
- `release/reloadlines.py`: twelve SIGHUP reloads, each changing something (limits, pings, a single user, a token,
  TLS on, unchanged, its timeout, off): the `Reloaded:` lines, 12 of 12 the same.
- The unit tests `reloadSecondsAsGoWritesThem` and `kickRequestCid`. `varzreload.py`, `httpreqstats.py`,
  `varzcert.py`: same. Check, fmt, the unit tests, plain and under the alloc sweep.

**Step 47: `$SYS.DEBUG.SUBSCRIBERS` and `$SYS.REQ.ACCOUNT.NSUBS`.** debugSubscribers and nsubsRequest: a subject's
subscriber count, `<subject>[ <queue>]`, for the requester's account or the one a Nats-Request-Info header names
(svc, else acc). Clients' and accepted leaf nodes' subscriptions are counted, a leaf's queue member by its weight:
for a literal subject what matches it (with a queue, that group's members only), for a wildcard each subscription
it covers. With other servers holding connections to the account (`remoteConns`, nats-server's strack), the
router asks them on `$SYS.REQ.ACCOUNT.NSUBS`, replies to `$SYS._INBOX_.<id>.NSUBS.<n>`, adds their counts as they
come, and answers when all have, or at the tick after half a second. `$SYS.DEBUG.SUBSCRIBERS` is subscribed but
not told to routes, as sysSubscribeInternal's; it is not imported anywhere, as in nats-server, whose export comes
too late for a config import. The not-supported row named `$SYS.REQ.ACCOUNT.<acc>.NSUBS`; the subject has no
account token.

**Checked:** the probe `release/nsubs.py` against nats-server 2.16: on one server, nine questions for an account
(literal, queue groups, wildcards, nothing, an empty body, an unknown group), svc over acc, an unknown account, a
header that is not JSON, the system account's own, from a non-system account; NSUBS asked directly; then a
cluster of two, and the same cluster mixed each way (nats-ceesafe asking nats-server and the reverse): 45 of 45
the same. Check, fmt, the unit tests, plain and under the alloc sweep.

**Step 48: `http_base_path`, the index page, and clean paths.** `http_base_path` is read and no longer refused. The
endpoints are served under normalizeBasePath of it (rooted, path.Clean'ed, empty meaning `/`), as path.Join(base,
endpoint) registers them: the base itself is the index page, a path outside the base or `<base>/` is 404, and
`/varz`'s `http_base_path` is the value as written. A reload that changes it fails as nats-server's does, "config
reload not supported for HTTPBasePath: old=…, new=…". The index page (HandleRoot) is served at the base, counted
as `/` in `http_req_stats`: the same links, relative to the base, to the endpoints nats-ceesafe serves, with its
own name and source in place of nats-server's NATS logo and link (a difference in differences.md). A path that
is not clean gets Go's ServeMux 307 to cleanPath of it, the query kept, with http.Redirect's body for GET.

**Checked:** the probe `release/basepath.py` against nats-server 2.16: six base paths (`mon`, `/mon/`, `/a/../mon`,
`/a/b`, empty, `/`), seventeen request paths each (the root, endpoints in and out of the base, trailing slashes,
`//`, `..`, case), status, content type, Location and the kind of body, then `/varz`'s `http_base_path` and
`http_req_stats`: 108 of 108 the same. A reload changing the base: the same error line. httpreqstats 3/3,
varzreload 19/19. Unit tests `cleanPathAsNetHttp` and `basePathNormalized`. Check, fmt, the unit tests, plain and
under the alloc sweep.

**Step 49: `no_header_support`.** Read, and no longer refused: supportsHeaders is false. The client INFO, the route
INFO and CONNECT, the leaf INFO and CONNECT and the gateway INFO say `headers: false`; a client's CONNECT headers
are taken as false, so HPUB closes it and `no_responders` gets "no responders requires headers support". Each link
now has nats-server's c.headers: supportsHeaders and the other side's own (a route's INFO, a leaf's CONNECT or the
hub's INFO, an outbound gateway's INFO), and a message with headers to a link without them goes without them,
as deliverMsg strips c.pa.hdr (an RMSG or LMSG, or an LMSG with a 0 header size when it carries an origin). A
reload that changes it fails: "config reload not supported for NoHeaderSupport: old=false, new=true".

**Checked:** the probe `release/noheaders.py` against nats-server 2.16, on one server (INFO, HPUB with and without
CONNECT headers, `no_responders`), over a route (each direction, subscribers with and without headers) and a
leaf, then a control set with headers on: a route, a leaf each way and a gateway, HMSG all the way. Run all
nats-server, all nats-ceesafe, and mixed both ways (the server without headers being each in turn): 39 of 39 the
same. The reload line, the same. Unit test `monitorAndHeaderOptionsParseAndPinReload`. Check, fmt, the unit
tests, plain and under the alloc sweep.

**Step 50: `connect_error_reports` and `reconnect_error_reports`.** Read, and no longer refused. They are in the live
settings (0 meaning nats-server's defaults, 3600 and 1), and shouldReportConnectErr reads them: a failed route,
leaf or gateway dial is an error at the first attempt and each multiple of the value for a link never up
(connect_error_reports) or one that was (reconnect_error_reports), else a debug line, where before the defaults
were fixed and the other attempts not logged at all. The gateway's "Connecting to ..." line is a notice or a
debug line the same way, and its "Error getting IP for" is always an error, as in nats-server. A reload applies
them, with nats-server's notices ("Reloaded: connect_error_reports = 5", after the client TLS lines).

**Checked:** the probe `release/errreports.py` against nats-server 2.16: a route, a leaf remote and a gateway that
never answer, for six seconds, with the defaults, `connect_error_reports: 2` and `-1`, with and without `-D`; then
each link up, its peer stopped, and the redials with `reconnect_error_reports: 3`; and four reloads: 24 of 24 the
same (the first four attempts compared: the leaf's random delay varies the rest). Seen and kept: nats-server dials
the system account's route from the start too, so each failed route attempt is in its log twice (differences.md).
Unit test `errorReportsParseAndReload`. Check, fmt, the unit tests, plain and under the alloc sweep.

**Step 51: `max_traced_msg_len`.** Read, from the file and from `--max_traced_msg_len`, and no longer refused. The
logger keeps it beside its levels, so a reload changes it (setLevels). A MSG_PAYLOAD trace line, in or out, whose
payload is longer cuts it as traceMsgInternal does: the first max bytes, quoted, with `...` inside the quotes; 0 or
less shows it all. The flag is applied after the file, as nats-server parses its flags again after the file; a
reload takes the file's value (maxTracedInFile), since MergeOptions with FlagSnapshot leaves it out. A change
logs nats-server's notice, "Reloaded: max_traced_msg_len = 6", after the client TLS lines and before the error
report values (the Options fields' order).

**Checked:** the probe `release/tracedlen.py` against nats-server 2.16, with `-V`: five payloads (plain, exactly
the limit, quotes and control characters, bytes that are not UTF-8, a character cut in two) and a message with
headers, for no limit, 5, 10, 1, 0 and -3; the flag without and with a file; a reload from none to 6, to 6
again and to -1; and the flag then a reload of the same file: 10 of 10 the same (the in and out lines compared
apart, their interleaving being a kept difference). Unit tests `tracedPayloadCut` and `maxTracedMsgLenOption`.
Check, fmt, the unit tests, plain and under the alloc sweep.

**Syslog (`syslog`, `remote_syslog`, `-s`, `-r`): waiting on CeeSafe, then step 54.** Go's log/syslog needs a Unix
datagram socket and the host name, which lib/std did not have. Both were sent to the CeeSafe session on 2026-12-13
(ADR 0347), released in ceesafec v0.95.87 (pins moved in 875e9ea), and used in step 54.

**Step 52: monitoring over HTTPS (`https_port`, `https`, `-ms`, `--https_port`).** Read, and no longer refused.
StartMonitoring's checks: HTTP and HTTPS ports together are fatal ("can't specify both HTTP (a) and HTTPs (b)
ports"), as is HTTPS without the server's tls ("TLS cert and key required for HTTPS"), each logged as "[FTL] Can't
start monitoring: ...". A bind failure is now the same fatal line, "can't listen to the monitor port: ...", where
before it ended the server with no line. The listener serves over the top-level tls block's configuration, with no
client certificate asked for (getMonitoringTLSConfig), and logs "Starting https monitor on". Each connection's
handshake runs in its own task, bounded by the 5-second ReadHeaderTimeout. A plain HTTP request gets net/http's
"400 Bad Request ... Client sent an HTTP request to an HTTPS server.", and a failed handshake logs the http.Server
line through captureHTTPServerLog: "[ERR] monitoring: TLS handshake error from <addr>: <reason>". /varz reports
https_port, and the ports file reports an https:// monitoring URL. A reload refuses a change of HTTPSPort.

**Checked:** the probe `release/httpsmon.py` against nats-server 2.16. It covers https_port with tls (/varz and
/connz over TLS, a client certificate offered and not asked for, a plain HTTP request, a broken handshake), https
"host:port", -ms, https_port without tls, and both ports: 5 of 5 the same. Six runs in a row matched; a broken
handshake's reason is the TLS library's own (differences.md). basepath 108/108, varzreload 19/19 and httpreqstats
3/3 still pass. A monitor port already taken on 127.0.0.1 gives the same fatal line from both servers.
Unit test `httpsMonitoringParsesAndPinsReload`. Check, fmt, the unit tests, plain and under the
alloc sweep.

**Step 53: `write_deadline` and `write_timeout` on client connections.** Read, and no longer refused (the top-level
write_timeout was an unknown field). Every client write (plain, TLS, WebSocket and MQTT, through writer, tlsPump,
wsWritePlain and wsTlsPump) runs under a WriteGuard, raced against the deadline: 10 s by default, as
setBaselineOptions sets it, where before a write waited forever. When the deadline passes, handleWriteTimeout's
notice is logged ("Slow Consumer Detected: WriteDeadline of 1s exceeded with N chunks of M total bytes.", then
"State"), and the router counts the slow consumer (Cmd.SlowWrite: the total, by kind, by account). With close (the
clients' default) the connection ends as "Slow Consumer (Write Deadline)" (CLOSED_SLOW_CONSUMER_WRITE). With retry
it is kept while bytes move, and closed when nothing was written. Progress is counted with writeVectored over
everything sent since the queue was last empty, as nats-server's flush takes all that is pending. Its recovery logs
"Slow Consumer Recovered: Flush took 1.523s with ...". /varz reports write_deadline and, when set, write_timeout.
A reload changes the deadline for new connections, with "Reloaded: write_deadline = 2.5s", and refuses a change of
WriteTimeout ("old=, new=retry"). Links (routes, gateways, leaf nodes) get no deadline yet: a later step.

**Checked:** the probe `release/writedeadline.py` against nats-server 2.16. A subscriber with a 4 KiB receive buffer
stops reading under a 16 MB flood, with write_deadline "1s": closed by default, with close, and over TLS. With
retry it is closed after Detected and State, and a reader that stalls 1.5 s then drains gets Detected then
Recovered. It also covers /varz's fields and counts, /connz's closed reason, an integer value (the warning), a
reload of each option, and a bad policy: 10 of 10 the same, twice (chunk and byte counts masked:
differences.md). Unit test `writeDeadlineParsesAndReloads`. Check, fmt, the unit tests, plain and under the alloc
sweep.

**Step 54: `syslog` and `remote_syslog` (`-s`, `-r`).** Read, and no longer refused (syslog.cee). As ConfigureLogger
does, log_file comes first, then remote_syslog, then syslog. openSyslog dials at start, and failure is fatal with
log.Fatalf's text (no date: differences.md). NewSysLogger is unixSyslog: a datagram socket, then a stream socket, at
/dev/log, /var/run/syslog and /var/run/log, with the daemon facility and `<PRI>Jan _2 15:04:05 tag[pid]: text`.
NewRemoteSysLogger takes the URL apart as getNetworkAndAddr with url.Parse does, giving "error invalid network
type", "first path segment in URL cannot contain colon" and "missing port in address". It dials udp, tcp or unix
(a stream socket) with facility 0 and `<PRI>RFC3339 hostname tag[pid]: text` (unix without the host name, with
the short time). The tag is the program's base name, and the host name is Environment.hostName (ADR 0347). Each
line goes as one message: [INF] and [TRC] Notice, [WRN] Warning, [ERR] Err, [FTL] Crit, [DBG] Debug, with debug and
trace gating as before. A failed write dials once more and writes again (writeAndRetry). A reload that changes
either key is refused with the other logging keys ("config reload not supported yet for syslog").

**Checked:** the probe `release/syslog.py` against nats-server 2.16 runs UDP, TCP and Unix-stream listeners, the
file key and -r, with -DV and debug, by name and by address. It checks that log_file wins, and the fatal cases: a
bad network, a colon in the first segment, a missing port, a refused dial, a missing socket. Each message's
priority, time form, host name, pid and text were compared: 11 of 11 the same, three runs. The banner, the
system-account debug and trace lines and trace order differ on standard error too: masked. On Linux,
`release/syslog_local.py` compares journald's entries (facility 3, priority, identifier, pid, message) for
`syslog: true`, plain and with debug: 2 of 2 the same, twice. On macOS both servers start with -s and print
nothing. Unit tests `syslogFlagsAndKeys` and `syslogTargets`. Check, fmt, the unit tests, plain and under the alloc
sweep.

Seen while checking, not syslog's: nats-server writes `"pass":"[REDACTED]"` in a traced CONNECT
(removeSecretsFromTrace), where this server writes the password; it also has a debug line `Created system account:
"$SYS"` and traces its system account's own publications (`ACCOUNT - <<- [PUB ...]`). The first two: step 55.

**Step 55: a traced CONNECT's secrets, and the system account's debug line.** traceIn passes a CONNECT through
removeSecretsFromTrace (trace.cee). It replaces client.go's two patterns, applied in turn, each value becoming
`[REDACTED]`. prefixAuthPat: `auth_token` or `pass` and the fewest non-space bytes after them (so `password` and
`passport` too). exactAuthPat: `proxy_sig`, `nkey` or `sig` at the start or after a byte that is not a word's.
Each is followed by `"?\s*[:=]\s*"?`, the value running to `"`, `,`, CR, LF or `}`. A hand-written matcher, as
lib/std has no regular expressions. SetDefaultSystemAccount's `[DBG] Created system account: "$SYS"` is logged
after the banner when $SYS is made at start: no system_account, no account by that name, no no_system_account
(ServerOptions.systemAccountCreated, set by setUpSystemAccount). Not done: nats-server traces the system account's
own publications (`ACCOUNT - <<- [PUB $SYS...]`); this server does not (differences.md).

**Checked:** unit test `redactsAsNatsServer` holds the 44 cases of nats-server's own TestRemovePassFromTrace,
TestRemoveAuthTokenFromTrace and TestRemoveNKeyFromTrace (log_test.go, v2.15.3), each with its expected output, all
passing. The probe `release/redact.py` against nats-server 2.16 runs eight CONNECTs with -DV: user and password,
spaces around the colon, token, `password` and `passport`, nkey and sig, names that contain the keys, empty values,
no secrets: 8 of 8 the same. The system account's line from both servers with no accounts (logged), and not with
system_account "$SYS", an account named $SYS, no_system_account or system_account naming another account; with
JetStream, after the banner in both. logging.md describes the redaction. Check, fmt, the unit tests, plain and under
the alloc sweep.

**Step 56: write deadlines on links.** `cluster`, `gateway` and `leafnodes` read `write_deadline` and
`write_timeout` (no longer refused in cluster, nor ignored in gateway and leafnodes). As client.go's initClient does,
a link's deadline is its block's, else the top-level one; its policy is its block's, where the default is retry
(linkWriteDeadline). routeTasks (routes, gateways, plain and TLS leaf nodes) and leafWsTasks (WebSocket leaf nodes)
build step 53's WriteGuard with the link's prefix (linkGuard). Its writes go through guardedTcpWrite, or, over TLS
and WebSocket, the pump's writes do, counting what the writer hands the pump. A deadline missed is handleWriteTimeout
as for clients: the notices, `slow_consumer_stats` (a route once per episode), and the closing line's `Slow Consumer
(Write Deadline)`. In Go, a gateway has no account, so its slow consumer is not counted on one: the router now
follows that. Also from crypto/tls: a write that timed out leaves the tls.Conn unusable, so with retry the next flush
fails at once. Over TLS (clients and links), a connection kept after a missed deadline is therefore closed at once,
with a "State" notice. A reload that changes these keys is refused with the rest of their blocks, as before.

**Checked:** the probe `release/linkdeadline.py` against nats-server 2.16. Server A (the one tested) links to B (always
nats-server); B is stopped while a client on A publishes to B's subscriber. Twelve cases, comparing A's slow
consumer and closing lines and /varz's slow_consumer_stats: a route stuck with the top-level deadline, with the
cluster's, and with `write_timeout: close`; a route slow for 1.5 s (Detected, Recovered); a gateway stuck, and with
close; a leaf node stuck and slow; a route over TLS stuck and slow (closed, as in Go); a WebSocket leaf stuck and
slow. 12 of 12 the same, twice. `release/writedeadline.py` gained a TLS client with retry and a slow reader (State,
closed): 11 of 11 the same, twice. Conformance core 36/0, links 13/0, tls 8/0, tlsfirst 4/0; varzcounts 52/52.
Unit test `linkWriteDeadlinesParse`. Docs: routes, gateways, leaf nodes, messages, configuration and not-supported
(three rows gone). Check, fmt, the unit tests, plain and under the alloc sweep.

**Step 57: `proxy_protocol`.** Read (no longer refused); proxyproto.cee is client_proxyproto.go. With it, the start
logs `PROXY protocol enabled for client connections` after the client port's line, and a client's first INFO has no
`client_ip`. After that INFO (or, with TLS first, before the handshake), readProxyHeader reads a version 1 or
version 2 header. Unlike Go, it does not read and replay: the first six bytes are peeked, and a header, once
recognised, is read to its last byte (version 1 a byte at a time to its CRLF, version 2 by its lengths). So what is
not a header, or follows one, reaches the TLS handshake or the parser untouched.
- **Waits:** as createClient's and readProxyProtoHeader's. Up to 5 s for six bytes. When none came, `EOF` (tlsMixConn's
  empty buffer). With only part of a signature, 5 s more, then `read tcp L->R: i/o timeout`.
- **Results:** the header's source address is c.host and c.port, for /connz, events, the closed ring and later INFOs.
  The log prefix keeps the balancer's, as Go's ncs does. LOCAL, UNKNOWN and UNSPEC are no address.
- **Errors:** each of Go's texts. A failed header is logged as `[WRN] Error reading PROXY protocol header from <addr>: <err>`
  and closed as a protocol violation (closedBeforeRegistering, which handshakeClosed now uses). Before that, as much
  is read as Go had read, so the peer sees an orderly close or a reset as with nats-server.
- **parseGoIp:** net.ParseIP, written out (lib/std has no address parser); proxyPort is strconv.ParseUint(s, 10, 16).
- **Reload:** refused as reload.go's default case refuses it (`ProxyProtocol`).
- **Not covered:** websocket and MQTT clients, as in nats-server.
- **Kept difference** (differences.md): a connection that sends part of a signature and then closes cannot be told
  from a stalled one by peeking, so it gets the timeout after 10 s rather than `unexpected EOF`.

**Checked:** the probe `release/proxyproto.py` against nats-server 2.16, 41 cases. Each compares the first INFO's
client_ip, what the client gets (including whether the close is a reset), the server's lines, and /connz open and
closed:
- v1 TCP4, TCP6 and an IPv4-mapped TCP6; UNKNOWN with and without addresses; a header in its own write.
- v2 IPv4, IPv6, with TLVs, LOCAL with and without addresses, PROXY with UNSPEC.
- No header, including a first write shorter than six bytes.
- Each v1 error: address, family mismatches, protocol, fields, ports, length, empty. Each v2 error: signature,
  version, command, UDP, unix, short addresses.
- Ends of stream inside v1 and v2; a silent client (5 s) and a partly silent one (10 s).
- TLS after v1 and v2 headers, without one and with a bad one; TLS first with and without a header (INFO then
  carries the header's client_ip).
- A reload turning it on.

41 of 41 the same, twice. Unit tests: `proxyAddressesAsGo` (net.ParseIP and strconv.ParseUint's answers from Go
1.27 for 50 texts) and `proxyProtocolParsesAndPinsReload`. Docs: production ("Behind a load balancer"),
configuration, signals (the reload refusals, with the earlier steps' missing rows), not-supported, differences, and
the refusal examples, which now name `tls 'cipher_suites'`. Check, fmt, the unit tests, plain and under the alloc
sweep.

**Step 58: `trusted` / `trusted_keys`, and operator mode's start and reload lines.** The keys are read (no longer
refused) as opts.go reads them: a string or a list, each a public operator nkey. Its errors are `trust key "<k>"
required to be a valid public operator nkey` and `error parsing trusted: unsupported type [in array] <T>`. Without
an operator JWT, setUpTrustedKeys makes the same OperatorTrust an operator gives: the first key and the others as
signing keys, not strict. So accounts are trusted when any key issued them, and every client needs a user JWT. As in
nats-server, no validateTrustedOperators runs: users in the config are allowed but never checked (and give no
plaintext warning), and no system account is required. With an operator, they are refused (`conflicting options for
'TrustedKeys' and 'TrustedOperators'`).

What the probe found about operator mode, fixed here for both:
- **No system account unless one is named.** SetDefaultSystemAccount registers $SYS, but setSystemAccount refuses it
  (no trusted issuer) and the error is dropped. So $SYS is an ordinary account and /varz has no system_account.
  Before this step we made $SYS the system account.
- **Start lines:**
  - The operator's `Trusted Operators` block (audience, name, issued, expires) after the config file's line, and
    `[WRN] Trusted Operators should utilize a System Account` without one. Times are time.Time.String in the local
    zone. The zone's name is written as tzdata writes zones without a lettered name (`+03`), until lib/std gives
    the name: Clock.localZoneName was asked of the CeeSafe session on 2026-12-14 (kept difference meanwhile).
  - `Managing all jwt in exclusive directory <abs>` for a directory resolver (DirAccResolver.Start), with the path
    as filepath.Abs gives it.
  - A directory resolver with trusted_keys only: `[FTL] Could not start resolver: no operator key found`.
- **Untrusted preloads.** A MEMORY preload that the keys did not sign is kept as a placeholder, as nats-server's
  resolver stores it unchecked: its users are refused. As the system account it stops the start with `error
  resolving system account: account validation failed`. Before, any untrusted preload stopped the start.
- **Reload:**
  - TrustedKeys is refused as reload.go's default case refuses it, the lists sorted (imposeOrder): a new order is
    no change. It is skipped when an operator is configured (skipTKeys).
  - With a resolver, `Reloaded: accounts` comes a second time, after max_traced_msg_len (accountsOption for
    AccountResolver, which DeepEqual never finds equal).
  - With a MEMORY resolver and no system account, the first reload deletes $SYS: `[WRN] Account fetch failed: will
    only fetch valid account keys` and `Reloaded: deleting account [removed]: "$SYS"` (reloadAuthorization).
- **A refused JWT login** logs plain `authentication error`: getRawAuthUser gives c.pubKey, which is set only once
  the JWT is accepted. The JWT user's name was shown since step 1.

Also found: nats-server's lexer refuses an integer just before `]` (`[5]`) for any key; we read it (differences.md).

**Checked:** the probe `release/trusted.py` against nats-server 2.16, 25 cases, 25 the same. Each compares the
first INFO (auth_required, nonce), what a creds user, a user/password and no credentials get, /varz's auth_required
and system_account, and the lines:
- A list, a string, the second key as signer, without system_account, users in the config, no resolver, an
  untrusted account, a directory resolver.
- Each start error: the system account missing or untrusted, a bad key, an account key, with an operator, a bool,
  a map, an operator with an untrusted system account.
- An operator with untrusted preloads.
- Reloads: adding, reordering and dropping keys; twice without a system account; operator reloads with and without
  a system account, and with a directory resolver.

Conformance operator 14/0, links 13/0 (MEMORY and directory), scoped 12/0, accounts 8/0. jwtmappings (full and
mem), jwtimports and leaflimit the same. Unit tests `trustedKeysParse`, `trustedKeysPinnedForReload`,
`trustedKeysWithoutSystemAccount`, `absolutePathsCleanedAsGo` and `refusedJwtNamesNoOne`. Docs: operator mode
("Trusted keys", the start lines, no system account), configuration, monitoring, authentication, not-supported,
differences. Check, fmt, the unit tests, plain and under the alloc sweep.

**Step 59: more than one operator, and strict signing for users.** `operator` takes a list, as opts.go reads it.
It also answers to `root_operators`, `root_operator`, `roots` and `root`. The errors are `error parsing operators:
unsupported type <T>` for the value and `... *conf.token where string is expected` for an entry. An operator file's
error now names the config file first, as a configErr does.

setUpOperator reads each JWT, then validateTrustedOperators:
- Users lists are refused. A single user, password or token is allowed but never checked (as in nats-server).
- With one operator, its system_account fills the config's. A named one must be an operator's when any operator
  names one.
- Each operator's assert_server_version is checked.

OperatorTrust now carries:
- `trusted`: Go's TrustedKeys. Each operator's own key unless it is strict, and its signing keys; trusted_keys too.
  Accounts are trusted by these.
- `strictKeys`: the strict operators' signing keys (strictSigningKeyUsage). An account issued by one has
  `ownKeySigns` false, so its own key signs no user. This was a gap for one operator too: such users were accepted.
- `key`, `signingKeys` and `strict` stay the first operator's, which the directory resolver's claims requests check
  (getOperatorKeys).

The start lists every operator.

Reload:
- `operator` is no longer pinned. It is compared as diffOptions compares TrustedOperators: sorted by issuer, each
  printed as its claims' MarshalIndent (the JWT payload re-indented, goIndentJson).
- Adding operators to a server without them is the TrustedKeys refusal, with the keys they bring.
- A reload's system account error now comes after the changes the reload refuses (optionsForReload), as nats-server
  resolves the account only when it applies the reload.
- Multi-line reload errors are one log entry: the logger's LOG_CONTINUE byte keeps a newline inside its entry.

Kept difference: several operators with a directory resolver and no system account. nats-server checks only the first
operator and then crashes in DirAccResolver.Start. We refuse the config with the single-operator message.

**Checked:** the probe `release/operators.py` against nats-server 2.16, 24 cases, 24 the same. The fixtures are
operators O and O2 with accounts A and B, and O3, whose signing key issues C. C's own key signs W and its signing key
W2; `release/strictop` re-signs O3 as strict. Each case compares what U, V, W and W2 get, /varz's system_account and
the lines:
- Two and three operators, inline and as files, `root_operators`, a list of one, O3 alone, strict and not.
- The system account: the second operator's, none, neither operator's.
- A directory resolver.
- With trusted_keys, a single user, a users list, a bool, a bool in the list, a missing file, no resolver.
- Reloads: the same operators, one added, removed, reordered.

trusted.py 25/25; conformance operator 14/0, links 13/0 (MEMORY and directory), scoped 12/0, accounts 8/0, core
36/0; jwtmappings (full, mem), jwtimports, leaflimit the same. Unit tests `operatorListsParse` and
`claimsIndentedAsGo`. Docs: operator mode, configuration, not-supported, differences. Check, fmt, the unit tests,
plain and under the alloc sweep.

**Step 60: auth_callout.** The authorization block's `auth_callout` (or `auth_hook`), in config mode, as
auth_callout.go does it:
- The block is read as parseAuthCallout reads it: issuer, account (`acc`), auth_users (`users`), xkey (`key`),
  allowed_accounts, with Go's errors. An allowed account that is not configured stops the server.
- Users who are not auth users go to the callout, also those the configuration would accept. The account's internal
  client publishes the request JWT on `$SYS.REQ.USER.AUTH`, with a `$SYS._INBOX.<hash>.<random>` reply. The request
  is signed by the server's nkey, and its jti is the claims' SHA-512/256. The PUB, its payload and the reply's
  DELSUB are traced as `ACCOUNT`.
- The reply is checked as processReply checks it: Validate's issues, the user key, the audience, the issuer, the
  service's error, the user JWT and its account, allowed_accounts, connection types. Go's messages are title-cased.
  The user JWT's permissions, limits and name apply; the callout account's clients get the deny lists
  (denyAuthCalloutSubjects).
- The auth timer stops while the callout runs. Without a reply in the auth timeout the client is refused, with
  the DBG line.
- xkey: the server has a curve key, `xkey` in INFO. A callout with an xkey seals each request ("xkv1", nonce, box)
  with a `Nats-Server-Xkey` header. A reply that is not a JWT is opened; an opened reply's signer is not checked.
- A failed login with a system account publishes `$SYS.ACCOUNT.CLIENT.AUTH.ERR` in the client's account. This was
  a gap without a callout too. The event is held until the connection's closing line is written (Cmd.Finished).
- Reload: a changed `auth_callout` is refused (AuthCallout). The callout's clients are not checked against the
  configuration, and are closed when calloutInputsChanged or their account is gone. Clients a reload closes now end
  "Client Closed" (CLOSED_BY_SERVER) before "Reloaded server configuration", which the router logs once they are
  gone. A reload logs configureAuthorization's "Authorization callout account/user ... not valid" errors.
- Also: the server id is a real server nkey. SUB is traced with its raw argument, as nats-server traces it. A
  connection's closing line comes before the router forgets it (MQTT too).
- Fixed on the way: since step 57 the LDM INFO and the async INFO were built from an INFO without `client_ip`, so
  their split failed and the line came out malformed. infoParts now uses a placeholder IP.

Pins: ceetls 31d4955 (CryptoBox, PR #47; Sha512_256, PR #48), with the root `ceetls` package for SHA-512/256.

Refused: an auth callout with trusted operators (`auth_callout with trusted operators is not supported yet`); a
user JWT from the callout with `src` or `times`.

**Checked:** the probe `release/callout.py` against nats-server 2.16 with a Go callout service (`release/callout`),
24 cases. Each compares the clients' results, the requests the service saw (with Go's jti recomputed and compared)
and the lines, at debug and trace:
- The global account, a callout account, allowed_accounts, auth_hook, a single user, an account or auth user that is
  not there, nine config errors.
- xkey: sealed requests and replies, a plain reply, a bad box, a key the service does not hold.
- Reloads: the same config, an xkey added (refused), a user added, the callout changed, an auth user removed, the
  callout's user dropped.
23 the same. "reload drops the callout user" differs by timing on nats-server's side: the order in which it closes
the two clients is Go's map order, and its callout timeout line at shutdown depends on whether a reconnecting
client's callout is in flight.

sysreqctl 18/0 (with the LDM fix), reloadlines 12/0, redact 8/0, tracedlen 10/0, trusted 25/0, operators 24/0,
nsubs 45/0, proxyproto 41/0, writedeadline 11/0. Every conformance suite CI runs, differing 0. Unit tests
`callout_tests.cee` (calloutBlockParses, calloutTitleCase, calloutDenyLists, calloutClaimsHash,
curveKeysSealAndOpen). Docs: authentication (an auth callout section), configuration, not-supported, differences,
compatibility, security concepts. Check, fmt, the unit tests, plain and under the alloc sweep.

**Step 61: no `nkeys` list.** nats-server has no `nkeys` key in `authorization`, in an account, or in cluster and
gateway authorization: parseAuthorization and parseAccounts know only `users`, and anything else is an unknown field.
`authorization { nkeys }` was refused as "not supported yet"; it is now `unknown field "nkeys"`, as on nats-server.
On the way, the unknown-field messages now have nats-server's wording, `unknown field "x"`:
- In `authorization` (was `... in authorization`), in an account (was `Unknown field "x" parsing accounts`) and in
  a user entry (was `... parsing users`).
- In cluster and gateway authorization, a key parseAuthorization does not know. `nkeys` is no longer taken as
  `users`. The keys it knows and the link does not take yet (`permissions`, `default_permissions`, `auth_callout`)
  stay refused: they are item 7 of the list.

**Checked:** `release/conferr.py`, 73 cases, 0 differing (new: the nkeys list in authorization, an account, cluster
authorization; unknown fields in an account, a user and gateway authorization). Unit test `usedVariablesAreNotFields`
gains the nkeys case. Every conformance suite CI runs, differing 0. Docs: authentication, configuration,
not-supported. Check, fmt, the unit tests, plain and under the alloc sweep.

**Step 62: allowed_connection_types.** A user's `allowed_connection_types` (or `connection_types`, `clients`) is
taken as nats-server takes it: one string or a list, upper-cased, `STANDARD`, `WEBSOCKET`, `MQTT`, `MQTT_WS`,
`LEAFNODE`, `LEAFNODE_WS` and `IN_PROCESS`. A type it does not know is `invalid connection types ["FOO"]`, and a
value that is not a string is `error parsing allowed connection types: unsupported type ...`.
- The check (connectionTypeAllowed) follows identify, for a client (the reader knows NATS, WebSocket, MQTT and MQTT
  over WebSocket apart), a leaf logging in as a configured user, and a reload. A refusal is an authorization
  violation. Leaf users in `leafnodes { authorization }` are not checked, as in nats-server.
- The reload compares the types when it decides whether the auth callout's inputs changed.
- With `no_auth_user`, a client may start without a CONNECT (parser.go): its first operation logs it in as that user,
  with the default options, when the user is a named one whose types allow the connection. It was refused before.
  The implicit CONNECT sends no `+OK` and adds nothing to the log prefix.
- A refusal by no_auth_user names that user in its error line and event (nats-server copies the name into the
  client's options).

Older differences the probe showed, fixed on the way:
- A reload that refuses a connected client logs nats-server's `[ERR] ... authentication error - User "a"` before its
  `-ERR`. The client closes as `Authentication Failure` (was `Read Error`), and the reload's last line follows the
  close and its events. ConnLog gains an `early` line, logged before what is sent next or the closing line.
- A WebSocket client refused at login logs `read error: authentication error` after its closing line
  (wsReadAndParse's error in readLoop).
- A client refused before any CONNECT gets no `$SYS.ACCOUNT.CLIENT.AUTH.ERR` event: nats-server sends that one only
  from processClientOrLeafAuthentication. A connected client's event goes to its own account (was `$G`).

**Checked:** `release/conntypes.py` (new) against nats-server, 16 cases: types over NATS, WebSocket, MQTT and leaf
logins, the aliases, no_auth_user with and without a CONNECT, an account's user, the three config errors, three
reloads. Two cases change from run to run on both servers (the order of an event's trace beside a closing or read
error line); each matched on a rerun. MQTT's connection log lines are left out (not done, not-supported.md).
`callout.py` 23/24 (the known map-order case), `reloadlines.py` 12/0, `conferr.py` 73/0. Unit tests
`connectionTypesParse` and `connectionTypesDecideLogins`. Every conformance suite CI runs, differing 0. Docs:
authentication (connection types, no_auth_user without CONNECT), configuration, not-supported. Check, fmt, the unit
tests, plain and under the alloc sweep.

**Step 63: trusted proxies and proxy_required.** `proxies { trusted: [ {key | public_key: <public nkey>} ] }` and
`proxy_required` are taken as nats-server takes them (they were refused, and the leaf `proxy_required` ignored).
- proxyCheck runs first for every client and leaf: a `proxy_sig` (RawURL base64 of the nonce's signature) that no
  trusted key made is refused before any lookup, with `proxy is not trusted` (and `Proxy signature not valid base64`)
  at debug level, closed as `Proxy Not Trusted`, and no account auth error event. With trusted proxies every INFO
  carries a nonce.
- `proxy_required` on users, nkey users, the single user or token, leaf users and the leaf block, and user JWTs
  (before the other JWT checks): without a trusted proxy, `proxy connection required` at debug level, the usual
  `[ERR]` and `-ERR`, closed as `Proxy Required`. An auth callout refuses with `Proxy connection required` when the
  configured user needed a proxy or its answer's user JWT requires one. A no_auth_user that needs one is refused.
- `/connz` shows a proxied client's `proxy: {key}`; `/varz` has `proxies` (its `trusted` keys) with a proxies block.
- A reload may change the keys: the clients of a removed key are closed as `Proxy Not Trusted` (no event), then
  `Reloaded: proxies trusted keys [...] were removed` / `were added`, before the reload's last line.
- Config errors in nats-server's words, and `proxy trusted key "" is invalid` from validateOptions without a file.

Older differences the probe showed, fixed on the way:
- A leaf refused at login logs nats-server's `[ERR] ... authentication error - User "a"` and closes as
  `Authentication Failure` (was a silent `Client Closed`).

**Checked:** `release/proxies.py` (new; `release/proxyclient`, a raw client that signs the nonce as a proxy) against
nats-server, 26 cases: users, nkey users, single user, token, no auth, no_auth_user, an empty block, leaf users and
the leaf block (a nats-server spoke), ten config errors, four reloads. `callout.py` 25 cases (new: proxies) with only
the known timing case different; `conntypes.py` (its two run-to-run cases matched on rerun), `reloadlines.py`,
`conferr.py` 83/0. Unit tests `proxiesParse` and `proxiesDecideLogins`. Every conformance suite CI runs, differing 0.
Docs: authentication (Trusted proxies), configuration, operator mode, leaf nodes, not-supported. Check, fmt, the unit
tests, plain and under the alloc sweep.

**Step 64: verify_and_map.** `tls { verify_and_map: true }` in the client block makes the client's certificate its
user, as nats-server's checkClientTLSCertSubject finds it (the key is still refused in the leafnodes, cluster,
gateway, websocket and mqtt blocks).
- ceetls (PR #49) gives the certificate's subject attributes and subjectAltNames, and TlsStream the peer certificate
  and chain length. `src/certmap.cee` does Go's part: go-ldap's DN (ParseDN, Equal, RDNsMatch, FromRawCertSubject),
  pkix's `Subject.ToRDNSequence().String()` (the parsed Name rebuilt in pkix's order, with its escaping), the
  domain components, and the lookup order (emails, DNS names, URIs, the DN, the text with DCs, the text), with each
  debug line.
- The mapped user's password is still compared; a certificate that names no user is refused, with no fallback to the
  CONNECT's user or no_auth_user. The CONNECT's user gives way to the mapped one (log prefix, /connz, error lines),
  with the `found in connect proto, but user required from cert` warning. Mapping is skipped for nkey logins.
- canTLSMap: a password-less user the client listener can map is refused elsewhere (`User "x" requires a client
  certificate`) and is left out of the plaintext password warning.
- A reload maps each client's certificate again (a kept client logs the lookup again, through the control task).

Older differences the probe showed, fixed on the way:
- A reload with client TLS and a `ca_file` logs `Reloaded: tls = enabled` every time, as nats-server's DeepEqual of
  the two tls.Configs never passes with a CA pool (also when the files or verify change).

**Checked:** `release/certmap.py` (new; certificates made with openssl, clients with python ssl) against nats-server,
13 cases: email, DNS and URI names, DNs equal and reordered, the subject text (an emailAddress attribute, a
multi-valued RDN, an escaped comma), DCs, CONNECT users and passwords, connection types and permissions, no_auth_user,
verify_and_map off, nkey users beside, an account's user, a config error, two reloads. Unit tests (certmap_tests.cee,
the expected values from `release/dncheck`, a Go program over a copy of nats-server's internal/ldap and Go's pkix).
`proxies.py`, `conntypes.py` (their run-to-run cases matched on rerun), `reloadlines.py`, `conferr.py` 83/0. Every
conformance suite CI runs, differing 0. Docs: authentication (Certificate users), TLS, security concepts,
configuration, not-supported, differences. Check, fmt, the unit tests, plain and under the alloc sweep.

**Step 65: leafnodes authorization nkey.** `leafnodes { authorization { nkey: U..., account: A } }` lets a leaf node log
in with one user nkey, as isLeafNodeAuthorized's nkey branch does: a user in the block takes precedence; then
proxy_required (an untrusted proxy is a plain refusal here), the CONNECT's nkey, and its signature of the nonce, with
`Signature missing`, `Signature not valid base64` and `Signature not verified` at debug level; the leaf is bound to
the block's account.
- parseLeafAuthorization: `Not a valid public nkey for leafnode authorization`. validateLeafNodeAuthOptions, which
  was missing: `can not have a single user/pass and a users array`, `can not have a single nkey and a users array`,
  `duplicate user "x" detected in leafnode authorization`.
- validateLeafNode's account check, which covered only remotes: the block's and its users' accounts too
  (`cannot find local account "X" specified in leafnode authorization`), and `$SYS` is known unless the system
  account is named otherwise or turned off (for remotes too).
- A reload does not change the leafnode authorization, on both servers (a spoke with the new nkey is refused).

**Checked:** `release/leafnkey.py` (new) against nats-server, 15 cases: the right seed, another, none, a user and
password; an account, an unknown one, `$SYS` with and without the system account; timeout; user and nkey together;
proxy_required; raw CONNECTs (no sig, bad base64, standard and raw URL base64 of junk, another nkey); config errors.
Unit test leafAuthorizationNkey. `proxies.py`, `conferr.py`; every conformance suite CI runs, differing 0. Docs: leaf
nodes, configuration, authentication, not-supported. Check, fmt, the unit tests, plain and under the alloc sweep.

**Step 66: cluster and gateway authorization keys.** The `authorization` blocks of `cluster` and `gateway` are read as
parseAuthorization reads any (every key it knows), then refused as parseCluster and parseGateway refuse them: users,
then a token, then a callout (`... authorization does not support callouts`, after the callout block's own checks).
- cluster: `permissions` / `default_permissions` set the route permissions (checkClusterPermissionSubjects; responses
  ignored), with the warning `invalid use of field "authorization": setting "permissions" within cluster
  authorization block is deprecated`; the cluster block's own `permissions` win, before or after it.
- gateway: `permissions` and `proxy_required` are read and not used, as in nats-server; `proxy_required` has no
  effect on routes either.
- A configuration error now writes the warnings found before it first, as processErr does (`nats-ceesafe: x.conf:
  <warning>` then `x.conf: <error>`).

**Checked:** `release/linkauth.py` (new): two-server clusters of each kind, messages each way on foo, bar and baz
under import/export, publish/subscribe deny, allow_responses, default_permissions, the block's own permissions after,
proxy_required, the errors; gateway pairs with permissions, proxy_required and the errors. 14 of 15 the same; the
other is a bad subject in the block's permissions, where nats-server writes the deprecation warning before the error
(kept, in differences.md). Unit test linkAuthorizationKeys. `conferr.py`; every conformance suite CI runs, differing
0. Docs: routes, gateways, configuration, authentication, not-supported, differences. Check, fmt, the unit tests,
plain and under the alloc sweep.

**Step 67: ceesafec v0.95.91, and the operator's zone names.** The compiler pin moves to v0.95.91 (ci.yml,
docker.yml, the Dockerfile, building.md). Its lib/std has `Clock.localZoneName` (ADR 0351), so the operator's
`Issued` and `Expires` lines end with the zone's name as Go's time.String writes it (`EST`, `CEST`, `+03`), where they
had the offset as a name; the difference is gone from differences.md. (`ceesafec run --interp` answers `UTC` for
every zone, as ADR 0351 records: the interpreter has no time-zone data. Builds, which the server always is, are right.)

**Checked:** `release/operators.py` under TZ America/New_York, Asia/Kolkata, Asia/Riyadh and UTC, 24 of 24 each, the
Issued lines compared (`-0500 EST`). Every package's check and fmt at v0.95.91, the history units' check and tests,
the unit tests plain and under the alloc sweep, every conformance suite CI runs, differing 0.

**Step 68: account limits.** An account's `limits { max_connections (max_conn), max_subscriptions (max_subs),
max_payload (max_pay), max_leafnodes (max_leafs) }` (parseAccountLimits) are applied as nats-server's
applyAccountLimits and registerWithAccount apply an account's: the connection limit through the router's account
count (with the other servers' connections, as for JWT accounts), the subscription and payload limits under the
user's (a JWT's or a callout's) and over the server's, the leaf limit beside a JWT's.
- applyAccountLimits' notices: `Max Payload set to N from server overrides account or user config`, and `Max
  Subscriptions set to N ...`, for every login kind.
- Fixed on the way, for JWT accounts too: a connection over its account's limit logs `[ERR] ... - maximum account
  active connections exceeded`, its closing line and the parse error's second `[ERR]`, without the client's
  name, since processConnect names the client only once registerWithAccount took it; and `[ERR] ... - maximum
  subscriptions exceeded` is logged, at most every 2 s an account (shouldLogMaxSubErr).
- Errors: `Unknown field "x" parsing account limits`, `Expected account limits to be a map/struct, got 5`.

**Checked:** `release/acclimits.py` (new) against nats-server, 14 cases: connections (2, 1 by its alias, 0, a
no_auth_user's), subscriptions (2, 0, over and under the server's), payload (8, over the server's), all four, leaf
nodes (two spokes, one allowed), the errors. Unit test accountLimitsParse. `operators.py`, `trusted.py`,
`callout.py`, `certmap.py`, `proxies.py`, `conntypes.py`, `reloadlines.py`, `leafnkey.py`, `linkauth.py`;
`conferr.py`; every conformance suite CI runs, differing 0. Docs: accounts (Account limits), configuration,
not-supported. Check, fmt, the unit tests, plain and under the alloc sweep.

**Step 69: account default_permissions.** An account's `default_permissions` (only that name, as nats-server reads
it) go to the account's users without permissions of their own, after the whole block is read
(applyDefaultPermissions).
- Fixed on the way: the top-level `authorization { default_permissions }` applied to every user, account users too;
  nats-server applies it to the authorization block's users only. Defaults are now applied when the config is read,
  per block, and a user's permissions are its own or its block's (permissionsOf has no fallback any more). The
  authorization guide said the old behaviour and is corrected.
- Errors as nats-server writes them: `Expected permissions to be a map/struct, got 5`, and an invalid subject in
  permissions as a plain error, without the file's name (ConfError's noFile); with warnings before it, the error's
  line has no file name either. A cluster authorization block's bad permissions now give the deprecation warning
  before the error, as in nats-server (linkauth.py's last case).

**Checked:** `release/defperms.py` (new) against nats-server, 11 cases: account defaults with users with and without
their own, defaults after the users, top-level defaults not reaching account users, both levels, allow_responses,
`permissions: {}`, a no_auth_user, the errors (not a map, a bad subject, `default_permission` and `permissions` as
unknown fields). `linkauth.py` 15 of 15, `conferr.py`; every conformance suite CI runs, differing 0. Unit test
defaultPermissionsPerBlock. Docs: accounts, authorization, configuration, not-supported, differences. Check, fmt,
the unit tests, plain and under the alloc sweep.

**Step 70: account nkey.** An account's `nkey` is taken when it is a valid public account key
(nkeys.IsValidPublicAccountKey), and nats-server uses it for nothing else, so neither does nats-ceesafe. Anything else
is refused with nats-server's `Not a valid public nkey for an account: ` and fmt's `%q` of the value: a string quoted
(strconv.Quote), an integer as a quoted rune (`'\x05'`, `'A'`, `'�'` for one that is not a rune), `%!q(float64=1)`,
`%!q(bool=true)`, a time as its String, `[]`. A map or a non-empty list, written by nats-server as the parser's
pointers, is `map[...]` or `[...]` (differences.md).
- Fixed on the way: goQuoteFull took U+00A0 as printable; unicode.IsPrint does not.

**Checked:** `release/accnkey.py` (new) against nats-server, 24 cases: valid keys (bare and quoted, a client of the
account publishing to itself), a user key, a bad checksum, lower case, strings with escapes, integers (control,
letters, quote, apostrophe, backslash, 128, 160, 300, -1, 70000), floats, a bool, a time, an empty list, a size.
`conferr.py`; every conformance suite CI runs, differing 0. Unit test accountNkey. Docs: accounts, configuration,
not-supported, differences. Check, fmt, the unit tests, plain and under the alloc sweep.

**Item 11, message tracing, in steps.** The account's `msg_trace` is the last piece of nats-server's message tracing
(msgtrace.go), which nats-ceesafe did not have: a `Nats-Trace-Dest` header was carried, and nothing traced. The feature
comes in steps: 71a on one server; 71b the hops through routes, gateways and leaf nodes; 71c JetStream's `js` event;
71d the account's `msg_trace` (a sampled `traceparent`); the export and import `allow_trace` (item 14) with it.

**Step 71a: message tracing on one server.** A client's message with `Nats-Trace-Dest` is traced as nats-server
traces it, and the MsgTraceEvent published to that subject in the client's account, from the account's internal
client after the batch (sendInternalAccountSysMsg's queue).
- The connection reads the headers (genHeaderMapIfTraceHeadersPresent: the first Nats-Trace-Dest, "trace disabled",
  a sampled traceparent, the header as a sorted map) and does initMsgTrace's checks: Nats-Trace-Only (1, true, on),
  dropped without a destination; Nats-Trace-Origin-Account refused with its [ERR] line, the header set to "trace
  disabled" when delivered; an invalid destination's [ERR] line; a destination the client may not publish to, or a
  routed one ($GR., _GR_.), refused with pubPermissionViolation and the message dropped. It hands the router the
  ingress (Cmd.TraceNext), with the mapping's `sm` event, and a refusal's ingress error (Cmd.TraceRefused): a publish
  permission violation, also through allow_responses, and the maximum payload (sendMsgTraceIngressErrEvent, from the
  header bytes the read has).
- The router adds the events as it delivers (processMsgResults and deliverMsg): `eg` for each client subscription,
  with its account when not the publisher's, its subject and queue, and the errors for no echo, a subscription that
  denies the subject and a closed connection; trace-only delivers nothing and counts as delivered. `se` for a stream
  export and `si` for a service import (JetStream's API import too); without allow_trace, trace-only stops there,
  and a delivery goes on untraced with Nats-Trace-Dest set to "trace disabled" after the Nats-Request-Info header.
  The server's own subscriptions get no event.
- Event times are local (time.Time's JSON); formatLocalTime.

**Checked:** `release/msgtrace.py` (new) against nats-server, 22 cases: subscribers with wildcards and the
publisher's own, no echo, trace-only and its values, trace-only without a destination, a mapping, a stream export
and a service import (delivered and trace-only), a queue group, a subscription that denies, a destination not allowed,
a publish not allowed, invalid and routed destinations, the origin account header, "trace disabled", a traceparent
alone, the header map (order, repeats, empty values, HTML escapes), no responders, allow_responses, the maximum
payload, verbose. The feature_flags of the server object stay a known difference; a PONG's place against the event is
timing (nats-server sends from its own queue). Docs: a message tracing page, not-supported.

**Step 71b: message tracing across routes, gateways and leaf nodes, and compressed events.** A traced message
that leaves by a route, gateway or leaf is traced on every server it reaches, as nats-server traces it.
- Routes, gateways and leafs announce proto 3 (MsgTraceProto) in their INFO, and a leaf's CONNECT protocol 3; the
  peer's (a route's or gateway's INFO proto, a leaf's CONNECT protocol or its hub's INFO proto) is kept as the
  link's msgTraceSupport. A gateway keeps its remote's server name (c.gw.remoteName), for the events.
- sendRouteTargets does setHopHeader for each route, gateway and leaf: the count in `hops`, `Nats-Trace-Hop` set to
  it (after the hop the message came by and a dot), and an `eg` event with the link's kind, its server's name, the
  hop and, for a leaf, its account when not the ingress's. A link without trace support gets no trace-only message
  ("Not delivered because remote does not support message tracing") and others with the "Message delivered but..."
  error. A trace-only message still goes over the links.
- A routed message (Cmd.RoutedMsg) does initMsgTrace: the ingress has the link's kind and server name, the RMSG's
  account and the hop from the header; a destination that is routed, $NRG. outside the system account, or (a leaf)
  not allowed, skips the message; an invalid one, the origin account header and a traceparent alone trace nothing.
  A leaf's mapping gives the `sm` event. The event is sent once the message is done, as a client's.
- Accept-Encoding (getCompressionType): gzip, snappy or s2 compress the event, with Content-Encoding; anything
  else sends it with "identity". gzip wraps deflateMessage; snappy is s2's writer in Snappy mode (sNaPpY stream,
  64 KiB chunks, copies without repeat codes).
- The server object of a leaf server without a cluster port has its cluster (leafNoCluster: server_name).

**Checked:** `release/msgtrace_links.py` (new) against nats-server: clusters of two and three servers (a subscriber
on the other server, on both, a queue subscriber, the destination on the other server, trace-only), gateways
(delivered, trace-only), leafs (hub to leaf, leaf to hub, two leafs, trace-only), and a leaf behind a cluster (route
then leaf, hop `1.1`; leaf then route; trace-only); each with every server nats-ceesafe and with each server
nats-ceesafe among nats-servers. `release/msgtrace.py` gains gzip, snappy and s2, other encodings and their key's
case, and an event of 150 egresses, compressed: 26 cases the same.

**Step 71c: message tracing into JetStream streams.** A traced message a stream takes gets nats-server's `js`
event (MsgTraceJetStream), and a trace-only one is checked but not stored.
- The router, handing a traced message to a stream's subscription (processInboundJetStreamMsg), numbers the trace's
  `js` event and its place among the events, and sets a delivered message's Nats-Trace-Dest to "trace disabled" in
  place (the package's setHeader), so that consumers' deliveries are not traced. The trace event waits (sendEvent's
  ready count) until JetStream's task answers with Cmd.TraceJs; the server object is made then.
- JetStream fills the event: the stream (addJetStreamEvent), the subject after the stream's transform and no
  interest at updateJetStreamEvent's place in processJetStreamMsg, or the error a check returns: ApiError's
  "description (code)", or the Go error where nats-server returns one ("maximum payload exceeded", "expected stream
  does not match", "message TTL disabled", "last sequence mismatch: N vs M", "last sequence by subject mismatch",
  "msgid is duplicate", and the clustered size check's "JetStream message size exceeds limits for 'A > S'").
- Trace-only: the checks run and their failures are answered, but the message is not stored nor acknowledged; a
  replicated stream's leader checks it without proposing it. A follower gives no `js` event (only the leader
  subscribes on nats-server). A replicated stream's event is sent once proposed (nats-server: applied): a kept
  difference.

**Checked:** `release/msgtrace.py` gains ten JetStream cases (stored and read back with its header, trace-only,
without a reply and with a subscriber, a subject transform, interest retention, expected stream and sequences,
duplicates, maximum size and TTL, sealed, compressed): 36 the same. `release/msgtrace_links.py` gains an R3 stream
on three servers (delivered, trace-only, and each kind of failed check, from each server; compared by `js` events
and acks, as the leader is elected): the same in five runs, and the same trace events as nats-server for a publish.

**Step 71d: the accounts' msg_trace, and allow_trace (items 11 and 14).** The last of message tracing: a message
with a sampled `traceparent` and no Nats-Trace-Dest, and traces that go on through exports and imports.
- An account's `msg_trace` (or `trace_dest`) is a destination, or `{ dest, sampling }` with the sampling a number or
  a percentage, read as parseAccountMsgTrace does, with its errors and its warning for a sampling without a
  destination. An account JWT's `trace` is the same (Account.Validate's checks, then updateAccountClaims'), and was
  refused before. A claims update changes it for the clients and the router. A reload that changes it is refused
  with the accounts.
- initMsgTrace's external case: a client's message is sampled (`rand <= sampling`), and one not picked has its
  Nats-Trace-Dest set to "trace disabled"; a message from a route, gateway or leaf takes the destination of the
  account it is in, unsampled. Nats-Trace-Only is ignored.
- A stream import's `allow_trace` (or its claim) traces the delivery to the importing account's subscription, after
  the `se` event. A service export's `allow_trace`, which its imports take: the trace goes on in the exporting
  account. setupResponseServiceImport makes a `_R_.` mapping there back to the trace's destination, which is the
  Nats-Trace-Dest the request carries, so that other servers' events come back. It goes at once when the request
  went to no other server, else when handleRespServiceImport's tree (by Nats-Trace-Hop and `hops`) has every event,
  or at the response threshold. Before this, a JWT's `allow_trace` was read and ignored.

**Checked:** `release/msgtrace.py` gains five cases, `release/msgtrace_links.py` six (with nats-server on either
side), and the new `release/msgtracecfg.py` (41 config cases) and `release/jwtmsgtrace.py` (five cases with nsc's
JWTs) compare the config's errors and the JWTs' claims, and `release/jwttraceupdate.py` a claims update that sets,
changes and removes the trace: all the same. `conferr.py`, the unit tests (302), plain and under the alloc sweep,
check and fmt. Conformance: 16 suites differing 0; `user` differed in some runs and not in others, with either server
the late one, on a machine at a load of 380 (its logins are bcrypt's). A late publish to a finished trace's `_R_.`
subject reaches no one on either server, on one server and across a route.

**Step 72: export latency (item 12).** A service export's `latency` was refused in a config, and in an account JWT
it was ignored without a word: the refusal looked for `latency`, but the claim is `service_latency`.
- `latency.cee`: shouldSample (a percentage, or the Uber, B3 and traceparent headers), the ServiceLatency JSON, and
  the merge of two servers' halves. The config is read as parseServiceLatency does, the claim is checked as
  ServiceLatency.Validate does, and both as TrackServiceExportWithSampling. /accountz shows it on exports and imports.
- A sampled request's `_R_.` reply ends in the requester's server and `.T`. The requester's server measures the
  first response (M1); when the responder is on another server, that one sends its half on
  `$SYS.LATENCY.M2.<node>`. Failures: 400 without a reply, 408 when the reply's interest goes, 503 undelivered, 504
  at the threshold, from one timer per export. A response's own reply is tracked too, but times out without a word.

Found on the way, and now as nats-server:
- **Times:** connection times (`start`, `stop`, `last_activity`) are in the local zone, but for leaf nodes' and
  websocket clients' `start` and the `last_activity` a CONNECT sets. They were all UTC. `last_activity` also moves
  with deliveries, and no longer with a PONG.
- **Reserved replies:** a client's publish with a reply in `_R_.`, `$JS.`, `_GR_.` or `$GR.` gets `Permissions
  Violation for Publish with Reply of "..."` and is dropped. A response, or a leaf's message without a reply, no
  longer makes a JetStream request through an import under another name (isJSAliasRequestOnBehalf).
- **Service imports** are not applied to what a route or gateway brings: the publisher's server has done it. A
  second server with the same import answered the request again.
- **Leaf nodes:** a Nats-Request-Info a leaf sends names the account the leaf is bound to, a request's own header of
  that name is replaced, and links have a round trip (from the PONG, and for s2_auto leaf nodes from the start), in
  /routez, /leafz and /gatewayz too. CONNZ over the system account lists leaf nodes, and MQTT and websocket types.

Not done: /accountz's `responses` map. Measurements sampled below 100% are random and are not compared.

**Checked** against nats-server, all the same: `release/latency.py` (18 cases on one server; 7 across a route, a
gateway and a leaf node, also with nats-server on either side), `release/latencycfg.py` (43 configs),
`release/jwtlatency.py` (5 cases with nsc's JWTs), `release/reserved.py` (26 cases) and `release/timezones.py` (the
zone of every time in the monitoring endpoints and events). The
message tracing probes, `routez.sh`, `leafz.sh`, `gatewayz.sh`, `conferr.py`, the unit tests (308), plain and under
the alloc sweep, check and fmt. Conformance: all 17 suite runs differing 0, `user` too, which had differed at times in
step 71d. One case varies: in `msgtrace_links.py`'s "gateway: allow_trace service import", two nats-servers gave the
second server's trace event in 2 of 5 repeats; two nats-ceesafe servers gave it in all 5.

**Step 73: account_token_position (item 13).** A config export's `account_token_position` was refused (a JWT
export's was honoured). It is read as parseExportStreamOrService reads it, checked as setExportAuth does (the token
must be there and be a `*`, else `sublist: invalid subject`), and approves an import as checkAuth does: by the
importing account's name at that token, before `accounts`, and never an import of the export's own subject. A reload
that changes it is refused with the accounts. At a negative position nats-server's check reads outside the token
list; here it is an invalid subject.

**Checked:** the new `release/tokenpos.py`, 29 configs and two sessions through the imports, against nats-server: the
same (the first error of each; nats-server goes on and gives those that follow). `conferr.py`, the unit tests (309),
plain and under the alloc sweep, check and fmt; the conformance suites accounts, imports, operator and links differing
0.

**Step 74: an import's share (item 15).** `share: true` was refused in a config; a JWT's was read, shown by /accountz
and used in latency measurements only. Now:

- A config import's `share` is read as parseImportStreamOrService reads it: a boolean, before or after `service`, and
  read but not used on a stream import. A reload that changes it is refused with the accounts.
- A request through a shared import carries the whole of getClientInfo(true) in `Nats-Request-Info`, for configs and
  JWTs. An import from the system account that is not shared gets the server and its clusters too
  (addServerAndClusterInfo).
- An accepted leaf node keeps what its CONNECT says (user, name, version, and a JWT with its issuer, name and tags).
  The request info, a measurement's requestor, the client of a JetStream API audit, /connz and $SYS's CONNZ left
  these out for a leaf.

Not done: /connz's `name_tag`, for any connection (known before this step).

**Checked:** against nats-server, the same: the new `release/share.py` (17 sessions on one server, a cluster, gateways
and a leaf node, also with nats-server on either side, and 12 configs), `release/jwtshare.py` (nsc's JWTs, with tags)
and `release/leafaudit.py` (the audit of a leaf's requests). The latency and message tracing probes, `connz.sh`,
`connzkinds.sh`, `leafz.sh`, `conferr.py`, the unit tests (310), plain and under the alloc sweep, check and fmt.
Conformance: all 17 suite runs differing 0. `release/timezones.py` varies: the zone of a route's or gateway's
`last_activity` differed in 2 of 4 runs, for a route once with UTC from nats-server only and once from nats-ceesafe
only; the other 2 runs were the same.

**Step 75: account scoped mapping functions (item 16).** `{{account-hash()}}`, `{{account-hash-import()}}` and
`{{account-hash-leaf-remote()}}` were replaced in account mappings only, and refused in imports. Now
(`expandSubject` in mappings.cee, as expandSubjectPlaceholders):

- **Config exports and imports:** resolved where resolveLinks installs them, with nats-server's errors. nats-server
  then looks a service export's threshold, latency and allow_trace up by the subject as written, so a config export with
  a function and one of these is refused, here too. (Not followed: nats-server takes it when another export of the
  account has a wildcard that covers the subject as written.)
- **Account JWTs:** an export or import whose function has no value is logged
  (`[ERR] Error adding stream import "..." for account [<key>/<name>]: ...`) and left out.
- **Leaf remotes' `deny_imports` and `deny_exports`:** the dialing side resolves them once the hub's INFO names its
  account; the hub resolves the `deny_pub` it is sent from the leaf's side. Errors that the configuration can show are
  given at startup.
- Found on the way, as nats-server: a remote given twice is refused (`duplicate remote urls=[...], account="..."`), and
  a remote's `nkey` must be a user seed.
- A connection reset during a TLS handshake is logged in Go's words (`read tcp <local>-><remote>: read: connection
  reset by peer`), no longer as `socket error`.

**Checked:** against nats-server, the same: the new `release/accounthash.py` (69: configs, live traffic, account JWTs
and leaf nodes with nats-server on either side), `release/leafnkey.py` (15), `conferr.py` (83 cases) and a forced
reset on the client and leaf node ports. The unit tests (311), plain and under the alloc sweep, check and fmt.
Conformance: all 17 suite runs differing 0.

29 probes in `release/` defaulted to `server/out/nats-ceesafe`, a build of 2026-12-12; the build writes
`nats_ceesafe`. Runs since then without the binary named tested the old one, step 74's `connz.sh`, `connzkinds.sh` and
`leafz.sh` among them. The default is corrected and 25 of them were run again on this step's build: the same, but for
`checkconfig.sh` (4 of 19: the line and column in a config error), `tlsfirst.py` (the TLS 1.2 cipher suite),
`tlsminver.py` and `tlslinks.sh` (ceetls's reasons), all known, and `leaftlsfirst.py`, which varies: a hub whose
peer gives up logs EOF or a reset, from either server. `tlslinks.sh` gave one `TLS handshake timeout` more from
nats-ceesafe in 1 of 4 runs; the cause was not found. Not run again: `gaps.sh`, `mqtt040.sh`, `refuse.sh`, `xdir.sh`.

**Step 76: reload of accounts (item 17).** A reload that added, removed or changed accounts, exports, imports or
mappings was refused. Now (the new account_reload.cee, as reloadAuthorization and configureAccounts):

- **Places:** everything in the server is keyed by an account's index. `placeAccounts` gives the new file's accounts
  the places they have, whatever the file's order. A removed account leaves an empty name in its place, and gets the
  place back when a later reload adds it again; new accounts go after the others. A removed account is not found by
  name any more.
- **Clients:** those of a removed account, or of users now in another one, are closed. The account's new limits apply
  to connected clients: over `max_connections` or `max_subscriptions` they are closed, with nats-server's errors.
- **Interest:** the import subscriptions are made again, and leaf nodes hear of changed service imports and of $G's
  mappings.
- **JetStream:** an account's limits change and JetStream is enabled or disabled with the file. A removed account's
  streams stay, in /jsz too, and are there when it is back. $G keeps JetStream once it has it.
- **nats-server's own oddity, kept:** a file without top-level `mappings` leaves $G's old ones in force;
  `mappings: {}` removes them.
- **Operator mode:** a reload reads a resolver's directory again, for new accounts and for changed files of accounts
  not used yet. An account in use, or imported from by one, keeps its JWT, as nats-server's reload makes a new
  resolver that tells no one of the files that changed.
- Found on the way: `"$G"` in `accounts` is refused (`"$G" is a Reserved Account`); $G has no JetStream when there
  are other accounts, though none of them names JetStream (globalAccountOnly); the debug line
  `Creating import subscription on ... from account ...`.

A kept difference: a stream import added or removed applies to a connected leaf node's subscriptions at once, where
nats-server's follow when the leaf subscribes again (differences.md).

**Checked:** against nats-server: the new `release/accreload.py` (28 sessions on one server: the same) and
`release/accreload_links.py` (a cluster, leaf nodes, and a resolver's directory, with nats-server on either side: 9 the
same, and the 2 with the leaf node difference above). The same: `reloadlines.py`, `varzreload.py`, `acclimits.py`,
`defperms.py`, `accnkey.py`, `jwttraceupdate.py`, `share.py`, `jwtshare.py`, `tokenpos.py`, `mappings.py`,
`importmaps.py`, `latency.py`, `msgtrace.py`, `jwtmsgtrace.py`, `accounthash.py`, `certmap.py`, `operators.py`,
`trusted.py`, `leafnkey.py` and `conferr.py`. `checkconfig.sh`: the known 4 of 19. `proxies.py` and `conntypes.py` vary
between runs in the order of two log lines. The unit tests (313), plain and under the alloc sweep, check and fmt.
Conformance: all 16 suite runs differing 0.

Open, found here and not from this step (step 75's build does the same): `callout.py`'s `reload drops the callout
user` differs each time. The closed client is back before the first callout's timeout, where with nats-server it comes
back after it. `refuse.sh` still lists options that later steps made work, so it fails until it is brought up to date.

`tools/conf/run.sh` defaulted to `server/out/nats-ceesafe`, the build of 2026-12-12 that step 75 found the probes
using. Conformance results since then are of that build wherever the binary was not named; this step's are of its own
build.

**Step 77: the permissions of a leaf node's user (security).** Found while reading for the user JWT entries, and not on
the list: the hub ignored the permissions of the user a leaf node logs in as (`authorization`, `accounts`, or a user
JWT, with a scoped key's template or the account's default permissions). 1.0.0 does too: such a leaf node could publish
and subscribe to everything in the user's account. Now, as in nats-server:

- The hub reverses the user's permissions on the link (`hubLeafPermissions`), under `deny_pub` and the JetStream denies
  it already had. It sends only what the user may subscribe to, and tells the leaf only of interest the user may publish
  to; a wildcard that takes in an allowed subject is told (`canHear`).
- Its INFO after CONNECT has `import` and `export`. A leaf of ours applies them with its own denies
  (`leafInfoPermissions`, `underHub`), so it neither sends nor takes what a hub would refuse.
- A leaf that sends a denied message, or interest in one denied subject, gets the `-ERR`, the hub logs the violation, and
  the link closes as `Protocol Violation`. `allow_responses` lets a leaf answer what it was sent.

Two more differences found by the probes and fixed: an empty `publish` or `subscribe` list in the configuration, which
limits nothing in nats-server, denied everything here, for clients too; and a hub did not answer a PING that came in the
same read as the leaf's CONNECT.

**The auth callout and leaf nodes.** nats-server asks the callout for a leaf node that logs in as a server user; here
the configuration alone decided, so a leaf went round the callout. Until the callout is asked for leaf nodes, such a
leaf is refused unless its user is one of the `auth_users`, with a warning line.

**Checked:** against nats-server: the new `release/leafperms.py` (each server on either side of the link, 96 runs: the
same; one reference run had the messages in another order, and was the same when run again), `leafpermsraw.py` (a leaf
that does not keep to its permissions, 15 sessions: the same) and `leafpermsjwt.py` (JWT users, a scoped key, account
defaults, 8: the same). The same: `leafaudit.py`, `leafnkey.py`, `leaftlsfirst.py`, `leafz.sh`, `leafredial.sh`,
`linklog.sh`, `linkauth.py`, `share.py`, `accounthash.py`, `msgtrace_links.py`, `jwtshare.py`, `defperms.py`,
`accnkey.py` and `certmap.py` (`leafnkey.py` with 3 cases and `linkauth.py` with 1 differed in one run and in none of
the two after it; what differed was not kept). `accreload_links.py`: step 76's 2. `callout.py`: the open reload case.
The unit tests (316), plain and under the alloc sweep, check and fmt. Conformance: all 16 suite runs differing 0.

Kept: a PING behind a denied message in one read is answered before the `-ERR`, as the reader answers it and the router
judges the message; and messages behind the denied one are dropped, where nats-server still delivers what it had read.

**Step 78 (2026-12-16): the limits of user JWTs, and the auth callout for leaf nodes.**

**User JWTs.** `src`, `times` with `times_location`, and the allowed connection types by kind (STANDARD, WEBSOCKET, MQTT,
MQTT_WS, LEAFNODE, LEAFNODE_WS) are checked for clients, MQTT, WebSocket and leaf nodes, in operator mode and for the
user JWT a callout answers with (`userlimits.cee`). The end of the window a user connected in ends the connection, as
`exp` does. Time zones are read from the system's files (`zoneinfo.cee`); its offsets were compared with Go's for every
zone of this machine (30,864 lines, none differing). An MQTT password that is a user JWT is the login's JWT.

**Leaf nodes and the callout.** A leaf node that logs in as a server user goes to the callout unless it is an auth user;
`allowed_accounts` does not count, as in nats-server. Its login timer (`leafnodes { authorization { timeout } }`) runs on
meanwhile, and now also ends a leaf that sends no CONNECT, which could stay for ever. The JWT's expiry and the payload and
subscription limits (the user's, the account's, the server's) hold for leaf nodes, which had none. A refused leaf node is
in `/connz?state=closed`. A CONNECT's JWT is no longer in a callout request: nats-server discards it outside operator mode.

**Found on the way: a link the server ends was never forgotten.** When the router ended a route, gateway or leaf (a
permission violation, a loop), its writer ended first and cancelled the reader, whose word to the router (`Cmd.Gone`) was
then not sent: the link and its interest stayed in the router. The link's scope now says it after its tasks
(`linkGone`). 1.0.0 and 1.0.1 have the same code.

Checked against nats-server: new probes `leafcallout.py` (46 sessions), `jwtlimits.py` (97) and `leafgone.py` (2).
`leafcallout.py`: 35 the same; the others are the PING order, the dropped callout subjects, and two log lines
(a late callout timeout, a websocket read error). `jwtlimits.py`: 89 the same; the other 8 are nats-server's second
error line for a refused MQTT client. `leafgone.py`: the same. The same as before: `leafperms.py` (96), `leafpermsjwt.py`
(8), `leafpermsraw.py` (15), `leafnkey.py` (15), `linkauth.py` (15), `proxies.py` (25), `acclimits.py` (14);
`conntypes.py` (3 of 16 differ in the order of log lines), `leaftlsfirst.py` (1 of 10, the server ID line),
`accreload_links.py` (step 76's 2), `callout.py` (2 of 25: the open reload case, and its first case, where the probe's
service was late on nats-server's side). The unit tests (322), plain and under the alloc sweep, check and fmt.
Conformance: all 16 suite runs differing 0.

Kept: a leaf node in the callout's account may not publish the callout's subjects; nats-server means to deny it and does
not (differences.md). The order of a PING's answer and an `-ERR` from the router (step 77). Open: the `AUTH.ERR` events of
a refused leaf node; a system account JWT with JetStream limits, which nats-server refuses at startup.

**1.0.1 (2026-12-16).** Step 77's leaf node permissions alone, on 1.0.0 (branch `release-1.0.1`, 45a2384, ceesafec
v0.95.66). An empty permission list still denies everything there, so that a security release loosens nothing; the
violation is logged by the leaf's own task, since 1.0.0's router has no log. Checked on macOS: 225 unit tests, plain and
under the alloc sweep; conformance, 16 suite runs differing 0; `leafperms.py`, 88 of 96 the same, the other 8 the empty
lists; `leafpermsraw.py` and `leafpermsjwt.py`, which differ in the empty lists, in the PING read with the CONNECT and in
log lines 1.0.0 does not have. CI passed on Linux and macOS.

**1.0.2 (2026-12-16).** Step 78's fix for links the server ends (`linkGone`) alone, on 1.0.1 (branch `release-1.0.2`,
d1442c3, ceesafec v0.95.66). `leafgone_many.py`: 20 violations leave 20 subscriptions on 1.0.1, none on 1.0.2 and
nats-server. Checked on macOS: 225 unit tests, plain and under the alloc sweep; the leaf node permission probes, output
identical to 1.0.1's; conformance, 15 of 16 suite runs differing 0, one `tlsverify` case differing once and in none of 12
repeats. CI passed on Linux and macOS. The published linux/amd64 image, run on Linux: none left, 20 with the 1.0.1 image.

**Step 79 (2026-12-16): the events of refused logins, and JetStream on the system account.**

**`AUTH.ERR` events.** A refused leaf node sends `$SYS.SERVER.<id>.CLIENT.AUTH.ERR`, and with an auth callout
`$SYS.ACCOUNT.CLIENT.AUTH.ERR` in the callout's account (`Cmd.LeafRefused`); one that timed out sends no server event.
After a callout the account event's reason is the callout's own text, empty when no answer came. `client_type` is
`websocket` or `mqtt` for those clients (it was always `nats`), and MQTT has its `client_id` and no `rtt`, here and in the
callout's request.

**JetStream on the system account** stops the start, from an account block, an account JWT, or with `$G` as the system
account, with nats-server's lines.

**Found on the way: an auth user's failed login could go to the callout.** A client that named one of the callout's
`auth_users`, with a wrong password and a token, was sent to the service, which then decided; nats-server refuses it
itself. An MQTT client's password is a token too, so every such MQTT login was. The check read the client's token where
nats-server reads the server's configured one.

**The open reload case of `callout.py`** was the probe's: it did not wait for its service, and nats-server's own order of
lines differs from run to run (2 of 4). It now waits, and compares that case's lines without their order.

Checked against nats-server: new probes `autherr.py` (12 the same; the server event of a leaf node the service does not
answer varies on nats-server and is left out) and `sysjs.py` (11 the same). `callout.py`: all 25 the
same. As before: `leafcallout.py` (35 of 46), `jwtlimits.py` (89 of 97), `leafperms.py` (96), `conntypes.py` (15 of 16).
`proxies.py` (1 or 2 of 25) and `leafnkey.py` (3 of 15) differ in the order of two log lines, which step 78's build does
too, and in the spokes' dials to the machine's IPv6 address (below). The unit tests (322), plain and under the alloc
sweep, check and fmt. Conformance: all 16 suite runs differing 0.

Kept: one event where nats-server sends two for an MQTT client the callout refuses (differences.md).

Open: listeners on 0.0.0.0 take IPv4 only, and the machine's IPv6 address is advertised (step 80).

**Step 80 (2026-12-16): listeners on 0.0.0.0 take IPv6 too.** Go's listener on 0.0.0.0 is dual stack, so nats-server's
are; ours took IPv4 only, yet advertised the machine's IPv6 address when it has a public one, as nats-server does. The
other side of a gateway was then dialed at an address that refuses it, and messages crossed one way only. `bindHost`,
which every listener uses, now listens on `::` for 0.0.0.0, and on 0.0.0.0 where the system has no IPv6 (this way back
was not run). An IPv4 client is still reported with its IPv4 address. 1.0.2 has the
IPv4-only listeners as well, but advertises no leaf node URLs.

Checked against nats-server: new probe `dualstack.py`, the seven listeners over both families for five hosts, the
addresses in `/connz` and a port in use: 8 the same (4 before). `linkauth.py` and `leafnkey.py`, which step 79 left
differing for this: 15 and 15 the same.
322 unit tests, plain and with the alloc sweep (0 failures in 27,300 runs), check and fmt; conformance: all 16 suite runs
differing 0. `autherr.py` 12, `callout.py` 25 and `leafperms.py` 96 the same; `leafcallout.py` 35 and 11, `jwtlimits.py` 89
and 8, as in step 79. `proxies.py` differs in 1 of 25. `conntypes.py` differs in 0 to 3 of 16 from run to run, in the order
of log lines and the number of times the client reconnects; the build of step 78 does so too, in 2 to 4.

**Step 81 (2026-12-16): auth callout in operator mode.** An account JWT's `authorization` (`auth_users`,
`allowed_accounts`, `xkey`) hands the logins of the account's users to its service, for clients, WebSocket, MQTT and leaf
nodes. The client gives a sentinel user JWT, or `default_sentinel` stands in for it. The answer is signed by the
account or a signing key of it, and the user in it by the account it goes into, with scoped keys' roles; the connection
ends at the earlier of the two expiries. A sentinel whose login fails waits for the authorization time, as in nats-server;
a leaf node is refused at once. `auth_callout` with `trusted_keys` and no operator is still refused at startup.

**Found on the way.**
- **A leaf node stayed connected when a claims update revoked its user**, removed its signing key, deleted its account or
  lowered the account's connection limit: updates went over the clients only. **1.0.2 has this too** (new probe
  `leafrevoke.py`, against a build of the tag: the client is closed, the leaf node is not). They now go over both.
- An account's connection limit did not hold for clients a callout let in, with a configured callout as well: the
  login's batch used the client's own id, and a later wait took its answer for another's. Not in a release, since 1.0.x
  refuses `auth_callout`.
- A reload dropped the auth users' denies on the callout's subjects.

Checked against nats-server: new probes `opcallout.py` (34 of 43 the same) and `opcallout_updates.py` (12 of 17: claims
updates, reloads, monitoring). What differs in the first: the trace lines of a leaf node's CONNECT and refusal and of
internal `DELSUB`s; the account's connection limit, below; a `DELSUB` trace line after a refused subscription; and the
late "response not received" line for a leaf node the service does not answer. In the second: which client the
once-per-account revocation line names, when a socket is seen closed, and the gaps below. `callout.py` 25, `autherr.py` 12
and `leafperms.py` 96 the same; `leafcallout.py` 35 and 11, `jwtlimits.py` 89 and 8, `proxies.py` 24 and 1, as in step 80.
`conntypes.py` differed in 4 of 16 and, run again, in 2; those two are the order of log lines. 325 unit
tests, plain and with the alloc sweep (0 failures in 28,024 runs), check and fmt; conformance: all 16 suite runs
differing 0.

Kept (differences.md): a reload with a `default_sentinel` leaves the callout's clients as they are; a client refused for
its account's connection limit has one log line and no event, and the service is not asked when the sentinel's account is
full.

Open (not-supported.md): `jwt`, `decoded_jwt` and `name_tag` in `/connz` and `/accountz`; a claims update's payload and
subscription limits for connected clients.

**Step 82 (2026-12-16): the JWT fields of `/connz` and `/accountz`.** `/connz` with `auth` gives `jwt` (not a bearer
token's), `name_tag` and `tags`; a closed connection has its `jwt`, its user's name and its tags without `auth` too.
`/accountz` gives an account's `jwt`, `issuer_key`, `name_tag` (the JWT's name), `tags`, `decoded_jwt`,
`validation_result_jwt` and `revoked_user`, and an export's `token_req` and `revoked_activations`. `decoded_jwt` is written
as Go's jwt library and encoder write it, by `claims_json.cee`: its fields in its order, what is absent left out or with
Go's zero value.

**Found on the way**, all in `/accountz` and in 1.0.2 as well: `jetstream_enabled` was always false and
`leafnode_connections` always 0, the leaf nodes (and the system account's routes) counted as clients; a `Stream` response
type is `Streamed` there; `expired` was always false.

Checked against nats-server: new probe `jwtmon.py`, the replies compared value by value in the order written, for open,
closed, refused and expired connections, two accounts with every claim, an expiry and a claims update, over HTTP and
`$SYS`: 20 of 23 the same. The other three are the two kept differences below. New unit tests, one on claims and what
nats-server made of them (`fixtures/account_claims.txt`): 328, plain and with the alloc sweep (0 failures in 28,423 runs).
Conformance: all 16 suite runs differing 0. `autherr.py` 12 and `leafperms.py` 96 the same; `leafcallout.py` 35 and 11,
`opcallout.py` 34 and 9, `jwtlimits.py` 89 and 8, as in step 81. `callout.py` 25, after one run of four with 24 whose
difference was not kept. `opcallout_updates.py` 11 to 14 of 17 from run to run: when a socket is seen closed and which
client the revocation line names, as in step 81; its `/connz` case now differs only in the order of the connections. It
showed that a leaf node an auth callout let in had no `issuer_key` or tags there, fixed here.

Kept (differences.md): accounts no one has used yet are listed; the system account's own exports, its import of
`$SYS.REQ.USER.INFO` and the accounts' imports of `$JS.API.>` are not.

**1.0.3 (2026-12-17).** The leaf node part of steps 78 (the end of its JWT) and 81 (claims updates) alone, on 1.0.2 (branch
`release-1.0.3`, 6bfac34, ceesafec v0.95.66). New probe `leafrevoke_more.py`, against nats-server: five kinds of claims
update and both expiries, and a real nats-server leaf node over TCP and WebSocket. 1.0.2 keeps the leaf node in all of
them; 1.0.3 and this tree close it. 225 unit tests, plain and with the alloc sweep, and the conformance suites, differing
0, on macOS and Linux (CI). The published linux/amd64 image passes `leafrevoke_image.py`. Advisory GHSA-mv4q-98r2-74ph.

**Step 83 (2026-12-17): a later CONNECT on the same connection.** nats-server reads it over the options the connection
has, drops the connection's subscriptions and logs it in again, perhaps into another account. Here the first CONNECT's
login stood: the second changed the options only, with Go's defaults for what it left out, its credentials were not looked
at and the subscriptions stayed. Now (`Cmd.LoginAgain`) the subscriptions, permissions, limits and account of the first
are dropped before the second logs in, its JWT's expiry replaces the first's, and a refusal closes the connection.

**Found on the way**, on a first CONNECT too: the `[ERR]` line of a CONNECT that cannot be read, of a bad `protocol` and of
`no_responders` without headers was missing; `/connz` gave a closed connection no user when its token was refused, and
neither account nor user when the account was full.

Checked against nats-server: new probe `reconnect.py`, what each client is told, the log lines, `/connz`, `/accountz` and
`/varz`, with users, tokens, nkeys, user JWTs, their expiry and an auth callout: 58 of 61 the same. The other three are the
two kept differences below. New unit tests (330, plain and with the alloc sweep, 0 failures in 28,449 runs) and six new
conformance cases: all 17 suite runs differing 0. `jwtlimits.py` 89 and 8, `jwtmon.py` 20 and 3, `opcallout.py` 34 and 9
and `autherr.py` 12, as in step 82. `callout.py` 25 in six runs, after one with 24: the same rare difference as in step 82,
not captured then (found since, below). Idle memory per connection is unchanged, and 480,000 CONNECTs on one connection
leak nothing (macOS).

**The rare difference of `callout.py`** (steps 82 and 83), captured since by repeating the probe: every one caught was the
probe's or the order of nats-server's own log lines, none a fault of nats-ceesafe. nats-server sends the auth error event
from a loop of its own, so its lines fall anywhere among the refused client's (before its closing line about 1 time in 88);
the probe stopped the server while it was still seeing the service leave; and it dropped any line with PING in it, also
in a random id. It now compares the events apart from the other lines, waits, and drops only PING and PONG lines. Where
a reload drops the callout user, the number of logins varies with the clients' jitter, so it checks one event for each
refused login, which it did not before. Its case of an xkey the service does not hold had an invalid key, so neither
server started; it has a valid one now, and the two agree. 25 runs: all 25 cases the same in each.

**The refusal gate brought up to date.** `release/refuse.sh` (now `refuse.py`) still listed options that steps 54 to 74
made work, and covered few of the others. It now has 56 cases, every option not-supported.md says is refused at startup,
and starts nats-server on each config too: 56 of 56 refused with an error that names the option, and nats-server runs
with all but five (two limits both have, a resolver that does not answer, TPM and `cert_store` on macOS). It showed one
refusal not-supported.md did not list, `accounts` in the configuration with `trusted_keys`; it does now.

Kept (differences.md): the trace of a 503 status, and `/connz`'s name of a CONNECT with a field of the wrong type.

**Step 84 (2026-12-17): limits and expiry of connected clients after a claims update.** An account's new JWT changed
the payload and subscription limits and the expiry only for later logins; connected clients and leaf nodes kept what
they had. Now, as in nats-server, the router works out each one's limits again (its user's, its account's and the
server's: `limitsAgain`), sends a client whose payload limit changed a new INFO, and closes one with more subscriptions
than allowed with `maximum subscriptions exceeded`. An account's expiry is one timer for the account in the router, no
longer part of each login, so a later JWT can move it or take it away; as in nats-server, an update whose expiry is
already past closes nobody who is connected.

**Found on the way:** INFO gave the server's `max_payload`, not the client's own lower one; an auth callout could not
raise a payload limit that the sentinel's login had lowered; a reload that changes `max_payload` sent clients no new INFO;
CI never ran the `updates` conformance suite (it does now); and operator-mode.md still listed `/connz` JWT fields as
missing, which step 82 added.

Checked against nats-server: new probe `updlimits.py`, 28 cases with clients, a leaf node, a WebSocket client and an auth
callout: 25 the same in three runs, 3 on the build before. The other three are the two kept differences below. 332 unit
tests (plain and with the alloc sweep, 0 failures in 28,827 runs). Two new `updates` cases, which differ on the build
before; all conformance suites differing 0. The earlier probes are as they were (`opcallout_updates.py` 14 and 3).
`reconnect.py` had 57 of 61 once, then 58 in three runs: whether "subscriptions dropped" ends with `Client Closed` or
`Read Error` varies on both servers as the probe closes its sockets (4 of 40 runs differ on the build before, 5 of 40 now).

Kept (differences.md): the expiry line at debug for each user JWT of one account that expires in the same second, which
nats-server prints once; and the second log line of a WebSocket client over its `max_payload`.

**The `user` conformance suite on a slow machine** (2026-12-18). Step 84's first CI run failed on macOS in "connect and
sub in one write": nats-ceesafe's answer was missing. The suite took 150 ms of silence for the end of an answer, and a
bcrypt check takes about 80 ms on an idle machine. With the machine loaded, all of 300 logins took longer on
nats-ceesafe and 293 on nats-server, none was lost, and the suite failed 5 runs of 5, in that case too. It now waits
1.5 s after a step that sends a password (this suite only): 5 runs of 5 clean under the same load, and all suites
differing 0.

**A connected leaf node's default permissions after a claims update** (2026-12-18), listed in not-supported.md as not
done: it is what nats-server does too. Its `updateDefaultPermissions` leaves leaf nodes out ("a leafnode's perms are set
up at connect, like on config reload"), so both servers give a connected client the account's new default permissions
and a connected leaf node keeps those it logged in with. Three cases added to `updlimits.py` (narrowed, opened, a user
with permissions of its own; with a client, a leaf node, a WebSocket client and a callout's client, each subscribed so a
message that still passes shows): the same on both. The row is gone; nothing in the server changed.

**Step 85 (2026-12-18): claims updates with the MEMORY resolver.** not-supported.md listed claims requests with
`resolver: MEMORY` as not served. nats-server's memory resolver listens on `$SYS.REQ.ACCOUNT.*.CLAIMS.UPDATE` and the
older `$SYS.ACCOUNT.*.CLAIMS.UPDATE` only, and applies an update to an account it has loaded; it loads accounts lazily,
so for any other it answers `jwt update skipped`. nats-ceesafe now does the same: the loaded set is the system account,
every account a client or leaf node logged in to, and the accounts those import from (`memoryLoaded`). An update is
checked as nats-server checks it (empty body, decode error, `not account claim`, subject mismatch, trust and validity:
`account validation failed`), the same JWT answers `jwt updated` after the `same claims detected` debug line, and a new
one replaces the preload until the next reload, which puts the preloads back as nats-server's does. LIST, DELETE and the
other claims requests are answered by neither server.

**Found on the way** (full resolver too): an update without a reply subject was dropped, where nats-server applies it
and only leaves out the answer; an account JWT signed by an account key did not decode (jwt v2 accepts an account or
operator issuer for account claims), and now the directory resolver saves it, logs
`DirResolver - Update for account "X" resulted in error account validation failed` and keeps the account's old claims,
as nats-server does; the answer's log line came before the update's own lines; LIST had no
`list request responded with N account ids` debug line; and a claim of another kind answered with other words than
`not account claim`.

Checked against nats-server: new probe `memupd.py`, 24 cases, with MEMORY 20 the same (3 on the build before) and with
the full resolver (`RESOLVER=full`) 21 the same (15 before). 333 unit tests, one new (`memoryResolverUpdates`), plain
and with the alloc sweep (0 failures in 29,021 runs); all conformance suites and `updates` differing 0; `updlimits.py`
28 and 3; the earlier probes as they were. `opcallout_updates.py` had a fourth difference once ("revoked by its account":
which of two revoked users' lines comes first), then 14 and 3 in two runs.

Kept (differences.md): a refused JWT login has no debug line with its reason; an account's exports and imports are not
logged as it loads (`Adding stream export`); with MEMORY, an account a client only tried to log in to is not loaded,
where nats-server loads it before checking the signature, so a later update to it is skipped; and a reload with MEMORY
gives no `same claims detected` lines.

**Step 86 (2026-12-18): dial timeouts.** `leafnodes { dial_timeout }` and a remote's `dial_timeout` were accepted
with no effect, listed in not-supported.md. Looking at them showed more: no dial of ours had a timeout at all, so a
route, gateway or leaf remote whose address does not answer waited for the system's own timeout (75 s on macOS) before
it was tried again, where nats-server gives up after 1 s (`DEFAULT_ROUTE_DIAL`, natsDialTimeout). Now a route's and a
gateway's dial take at most 1 s, and a leaf remote's its own `dial_timeout`, else the block's, else 1 s
(connectToRemoteLeafNode, setLeafNodeNonExportedOptions); a dial that takes longer fails with
`dial tcp <host>:<port>: i/o timeout` and is tried again as before (`dialAddressWithin`, `dialHostWithin`).

Checked against nats-server: new probe `dialtimeout.py`, 8 cases dialing 192.0.2.1 (TEST-NET-1, never answers): a
leaf remote by default, with the block's and the remote's `dial_timeout`, the remote's over the block's, `0s`, a short
reconnect; a route (with `pool_size: -1`, without the system account's own route, a kept difference) and a gateway.
The first two attempts' lines and how long each dial took: 8 the same (none on the build before, which logged the first
attempt only). The delay between attempts is random on both (the reconnect delay and up to as long again), so it is
left out. `leafRemoteOptions` covers the parsing. 333 unit tests, plain and with
the alloc sweep (0 failures in 29,023 runs); all conformance suites differing 0; the earlier probes as they were but
`opcallout_updates.py`, 12 to 13 the same in four runs, not 14: one or two of its revocation cases end differently from
run to run (whether a leaf connection is seen closed within the probe's read, in either direction), as they do on the
step 85 build in the same hour (12 the same), so it is the machine's load, not this change.

**Step 87 (2026-12-18): connect_retries and connect_backoff.** Both were accepted with no effect in the `cluster` and
`gateway` blocks. Now, as connectToRoute and solicitGateway do:
- **connect_backoff:** the delay after a failed dial (a route's, or a gateway's round of URLs) is 1 s, then twice the
  last, up to 30 s; back to 1 s once a connection was made. Without it, 1 s each time; a failed dial of a configured
  route no longer adds reConnectToRoute's random 100 ms, which only follows a connection that ended.
- **connect_retries** (routes): an implicit route, learned from another server's gossip, is dialed again after a
  failed dial that many times (0: not again; it was three times here, with one line). Once a route it made ends, it
  is dialed again at once (retryImplicit; it was not here), unless the server it reached has another route.
- **connect_retries** (gateways): an implicit gateway is forgotten after 1 + connect_retries rounds that reached none
  of its URLs, unless a connection from it is up (hasInbound; the inbound connections are now kept by name).

**Found on the way:** a route this server dialed that ended had no `Attempting reconnect for solicited route "<url>"`
line (the URL as configured, or the gossiped one for an implicit route, the password as xxxxx), nor, without a pool,
`Not attempting reconnect for solicited route, already connected to "<id>"`; routes.md listed `ping_interval` and
`ping_max` as having no effect, which step 33 gave them.

Checked against nats-server: new probe `connretry.py`, 11 cases: a configured route and gateway dialing 192.0.2.1
with and without backoff; an implicit route and an implicit gateway, learned through a helper nats-server, after the
server they lead to stops, with connect_retries 0, 2, and 3 with backoff; a configured route without a pool whose
server stops. The lines and the time between them: 11 the same (1 on the build before). Unit test
`linkRetryOptions`. Checked: `ceesafec check` and `ceesafec fmt --check` clean in the three packages; 334 unit tests;
the allocation sweep, 0 failures in 29,100 runs; every conformance suite and `updates`, 0 differing (`links` among them);
`dialtimeout.py` 8 the same; `memupd.py` 20 and 4 (memory), 21 and 3 (full); `updlimits.py` 28 and 3; the earlier
probes as they were (`jwtlimits` 89/8, `jwtmon` 20/3, `opcallout` 34/9, `leafcallout` 35/11, `reconnect` 58/3, the
rest 0 different, `refuse` 56 of 56). `opcallout_updates.py` was 10 the same once, then 12 on a rerun: the same
revocation cases that vary with load (step 86); it runs a single server, without routes or gateways.

Kept (differences.md): with a pool, when a configured route's server goes away nats-server dials each pooled
connection and each account's route again on its own, each with its own lines; nats-ceesafe dials the route once and
the others once it connects (the same design as the account routes at start, already listed).

After the push, two more runs of `opcallout_updates.py` on the step 85 build gave 11 the same each, with "both signing
keys are gone" and "a reload" among the differences: its range under load is 10 to 14 on either build.

**Step 88 (2026-12-18): the auth timer of accepted routes and gateways.** `cluster { authorization { timeout } }` was
accepted with no effect, and an accepted gateway had no timer at all (not listed): a connection to either port that
sent nothing after the INFO stayed open. Now, as createRoute and createGateway do (setAuthTimer):
- **Routes:** when the cluster asks for a user, an accepted route has the authorization timeout to send its CONNECT;
  without a user there is no timer.
- **Gateways:** an accepted gateway always has it, with or without a user, counted from before the TLS handshake.
- The timeout is `authorization { timeout }`, else getDefaultAuthTimeout's: the TLS timeout and a second with TLS,
  else 2 s. When it runs out: `-ERR 'Authentication Timeout'`, `[DBG] <addr> - rid:N - Authentication Timeout`
  (`gid` for a gateway), and the close line's reason is `Authentication Timeout`.

**Found on the way:** configuration.md called the leafnodes block's `authorization { timeout }` ignored; it times an
accepted leaf node's login (leafAuthLeft), and the row now says so. And an inbound gateway's ping timer starts at its CONNECT
on nats-server, at its INFO here: a real gateway sends the two together, so nothing shows (left as it is).

Checked against nats-server: new probe `authtimer.py`, 11 cases: a silent connection to the cluster port with a user
and timeout 1, 0.5, 3 and the default, without a user (with and without a timeout), and with a CONNECT in time; to
the gateway port without a user (the default, timeout 1), with one, and with a CONNECT in time. What it is sent, when
it is closed and the server's lines: 11 the same (3 before). Checked: `ceesafec check` and
`ceesafec fmt --check` clean in the three packages; 334 unit tests; the allocation sweep, 0 failures in 29,100 runs;
every conformance suite and `updates`, 0 differing; `dialtimeout.py` 8 and `connretry.py` 11 the same; `memupd.py`
20/4 and 21/3; `updlimits.py` 28/3; the earlier probes as they were (`opcallout_updates` 13/4, `refuse` 56 of 56).

**Step 89 (2026-12-18): a gateway's later INFOs.** When a route's server joined or left the cluster, its gateway URL
joined this cluster's list (and never left it), and nothing was sent; the other side of a gateway did nothing with a
later INFO. Now, as nats-server does:
- **Sending (sendAsyncGatewayInfo):** when the first route to a server brings a gateway URL new to the cluster
  (addGatewayURL), or the last route to it goes (removeGatewayURL, not while stopping), the gateway INFO, with the
  cluster's gateway URLs as they are now, goes to every inbound gateway connection (router command `GatewayInfo`).
- **Receiving (updateURLs):** on an outbound gateway connection, a later INFO with `gateway_urls` (and no
  `gateway_cmd`) makes the gateway's URLs the configured ones and the INFO's; the ones learned before are dropped, so
  a server that left is no longer dialed.

**Found on the way:** `/varz`'s `gateway.gateways` listed only each remote's configured URLs; nats-server lists those
it knows now (rgw.urls), learned ones too. The gateway state is now shared with the monitor (an Arc), and `/varz`
reads it. The difference entry for it now says only that the learned URLs' order is the order they came.

Checked against nats-server: new probe `gwinfo.py`, 4 cases: a raw connection to a gateway port, as gateway b, records
the INFOs' gateway_urls as a second server joins the cluster and stops; and B1's `/varz` URLs for gateway a after the
same, for cluster a and B1 of each kind (compared with all nats-server). 4 the same (0 on the build before: no INFO
sent, a stopped server's URL kept, and nats-ceesafe's `/varz` without the learned URL). Checked: `ceesafec check` and `ceesafec
fmt --check` clean in the three packages; 334 unit tests; the allocation sweep, 0 failures in 29,104 runs; every
conformance suite and `updates`, 0 differing; `dialtimeout.py` 8, `authtimer.py` 11 the same; `memupd.py` 20/4 and
21/3; `updlimits.py` 28/3; the earlier probes as they were (`reconnect` 57/4 this time, `opcallout_updates` 9/8, both
within what load gives; `refuse` 56 of 56). `connretry.py` was 10 and 1 once: an implicit route's 4th dial to a
stopped server ended with another error than `connection refused` (printed `connect: connection failed`), under
load; the same case three more times was the same each time. The route dial is as step 86 left it.

**Step 90 (2026-12-19): a leaf remote's proxy.** `proxy` in a leaf remote was refused. Now, as nats-server's
connectToRemoteLeafNode and establishHTTPProxyTunnel do:
- **Options:** `url` (http or https), `username` and `password` (Basic), `timeout` (the dial and the CONNECT
  exchange; else the dial timeout), `tls` (only proxyTLSSupportedKeys; another key: `"<key>" is not supported for proxy
  TLS`). validateLeafNodeProxyOptions's errors, word for word: no URL with other options, the scheme, no host, TLS
  with an http URL, a username without a password, a wss:// URL without TLS; `Expected proxy to be a map, got <T>`.
- **The tunnel:** the proxy dialed (its URL's port, else 80 or 443), TLS to an https one (system roots without a
  `tls` map), `CONNECT host:port HTTP/1.1` with Go's Host and User-Agent headers and Proxy-Authorization, the answer
  read up to its blank line; bytes past it are the hub's first ones (fed to the parser). Errors as the attempt's:
  `failed to connect to proxy: dial tcp ...`, `proxy TLS handshake failed: ...`, `failed to read proxy response:
  unexpected EOF` or `read tcp L->R: i/o timeout`, `proxy CONNECT failed: <status>`.
- **TLS mismatch:** through a proxy, a hub that requires TLS from a remote without TLS closes the connection with
  `TLS configuration mismatch: Hub requires TLS but leafnode remote is not configured for TLS. ...` (TLS Handshake
  Failure), where without a proxy TLS starts with the defaults.
- ws:// remotes go through the tunnel too, over an https proxy's TLS as well.
- **Not yet:** TLS to the hub inside TLS to an https proxy, which ceetls's TlsStream (over a TCP stream only) cannot
  do: refused at startup (`remote leafnode proxy over https with TLS to the remote is not supported yet`). The ceetls
  session opened PR #52 (connectThroughWithin), not merged yet; once it is, repin and lift the refusal.
- `jetstream_cluster_migrate` stays refused.

Checked against nats-server: new probe `leafproxy.py`, 22 cases. A nats-server hub, the server under test as the leaf,
a CONNECT proxy in the probe: http, with Basic auth, auth asked and not given, a wrong password, the proxy's port
closed, the 200 and the hub's INFO in one write, a proxy that never answers (timeout 500ms) or hangs up, a hub that
requires TLS with and without TLS on the remote, an https proxy with its CA and with an unknown one (the reason after
the colon is ceetls's, as differences.md says), a ws:// hub; and 9 configuration errors (without the file position).
The proxy's request, the leaf's lines and whether the hub sees it: 22 the same. Unit test `leafProxyOptions`. Checked: `ceesafec check` and `ceesafec fmt --check` clean
in the three packages; 335 unit tests; the allocation sweep, 0 failures in 29,297 runs; every conformance suite and
`updates`, 0 differing; `dialtimeout.py` 8, `connretry.py` 11, `authtimer.py` 11, `gwinfo.py` 4 the same; the earlier
probes as they were (`opcallout_updates` 9/8 under load). `callout.py` was 24 and 1 once (a silent service: the
client's read timed out before the timeout's Authorization Violation, under load); that case four more times was the
same each time. `refuse.py` lost its leaf proxy case, which is no longer refused: 55 of 55.

**Step 91 (2026-12-19): TLS to the hub through an https proxy; ceetls 4e89471.** ceetls PR #52 (merged by the ceetls
session's owner) runs a client TLS session inside another (TlsStream.connectThroughWithin and ...Reporting, whose
presented certificates are the inner server's). nats_core and conformance now pin ceetls at
4e894716343e3c106aa2b057d8b7ac9471b76996 (which also brings PRs #50 and #51, additions to the core); the locks of the
three packages follow. leafDialTls takes the wire: over TCP as before, or inside an https proxy's TLS; the remote's
TLS, a tls:// or wss:// URL and handshake_first all go through it, and step 90's refusal is gone. With TLS first, bytes
that came after the proxy's answer fail the connection (a server sends nothing before the ClientHello).

Checked against nats-server: `leafproxy.py` has 4 more cases, 26 in all: an https proxy with TLS to a hub that requires
it, with a tls:// URL, with handshake_first, and with the hub's certificate not trusted (TLS Handshake Failure): 26 the
same; the hub sees the leaf in the three that connect. `leafProxyOptions` now checks that the combination is accepted.
Checked: `ceesafec check` and `ceesafec fmt --check` clean in the three packages; 335 unit tests; the
allocation sweep, 0 failures in 29,297 runs; every conformance suite (`tls`, `tlsverify` and `tlsfirst` among them)
and `updates`, 0 differing; the step 86 to 90 probes the same in every case; the earlier probes as they were
(`refuse` 55 of 55). For the repin, the other TLS probes on this build and on step 90's (ceetls ab2dcf2), the same
on both: `leaftlsfirst` 10 the same, `certmap` 13, `httpsmon` 5, `linkdeadline` 12, `varzcert` 12, `writedeadline` 10
and 1 (as before), `tlslinks.sh` identical; `tlsfirst.py`'s two lines at a TLS timeout come in either order on both.

**Step 92 (2026-12-21): opt_start_time, for consumers, mirrors and sources.** `deliver_policy: by_start_time` was
refused, and so was `opt_start_time` in a mirror or a source. Now, as nats-server does:
- The time is kept as Go writes it back (`goTimeText` in direct.cee): its own offset, at most nine digits of the second
  without trailing zeros, `Z` for a zero offset. Go's decoder also takes an hour of one digit and a comma before the
  fraction, so both are read. The direct and message gets' `start_time` go through the same check; they took a month 13
  or a lower-case `z` before.
- checkConsumerCfg's errors for a time beside another policy, a missing time, and a time with a start sequence
  (nats-server's own `optional start start sequence` included); an update may give the same instant in another offset,
  and no other time.
- selectStartingSeqNo: the first message at or after the time, moved on to a filter's first message when that comes
  later. A replicated consumer's leader chooses it, as for the other policies.
- setupMirrorConsumer: an empty mirror starts at its `opt_start_time`, unless it has an `opt_start_seq`.
  trySetupSourceConsumer: a source starts at its time, or at the stream's last message's time when that is later; and
  a source without a start, in a stream that has been purged, starts at that last message's time (it started from the
  origin's first message before this step).

Differences kept (differences.md): an offset of 24 hours or 60 minutes is refused as not a time; nats-server's answer
to the first update of a consumer after a restart shows the configuration from before it (the update itself is
applied). Found on the way, and now in not-supported.md: `$JS.API.CONSUMER.RESET` and `.UNPIN` get no reply.

Checked against nats-server: new probe `starttime.py`, 61 cases, the same in all. A memory and a file stream with a
deleted message: 18 start times each (a message's own time, one nanosecond after it, before the first, after the last,
offsets, filters, Go's zero time), what each consumer delivers, a push consumer, updates, purged and empty streams; the
policies' errors, 15 bad times (without Go's words for them) and 6 good ones; 7 mirrors and sources, what they copy and
the consumers they make; a restart; and R3 and R1 consumers on three nats-ceesafe servers and on two nats-servers with
one nats-ceesafe. The `js` conformance suite has a new case, and jetstream_tests.cee two tests
(`startTimesAreWrittenBackAsGoDoes`, `consumersThatStartAtATime`). The nats CLI's `consumer add --deliver 1s` starts
where it should.
Checked: `ceesafec check` and `ceesafec fmt --check` clean in the three packages; 337 unit tests; the allocation sweep,
0 failures in 29,531 runs; the conformance suites of tools' `conf/run.sh` (`js` among them), 0 differing; kvcheck at R3
on cs,cs,cs and ns,cs,ns, 0 differing; `f15/mir.py` (R3 mirror and source, with stepdowns) as before; `refuse.py` 55 of
55.

**Step 93 (2026-12-21): CONSUMER.RESET.** `$JS.API.CONSUMER.RESET.<stream>.<consumer>` (`nats consumer reset`) got no
reply. Now, as nats-server does (reset.cee):
- The consumer takes the request on a subscription of its own, beside its pull requests' one (processResetReq): an
  empty message, or `{"seq":0}`, goes back to its ack floor; a sequence is allowed for `all`, and for
  `by_start_sequence` and `by_start_time` when not below their start; else error 10204, with nats-server's words.
- Its pending acks, redeliveries and counts are forgotten, `last_per_subject`'s list is made again without what is below
  the sequence, and an interest stream drops what only this consumer still held.
- The answer is the consumer's info with `reset_seq`. It is sent as nats-server's consumers send theirs: with an empty
  reply (two spaces in its MSG line), not counted among the API's requests, and with the stream's identity when the
  request has that header.
- A replicated consumer's leader proposes the reset (resetSeqOp, 18), delivers nothing until it is committed, and
  answers then. In a mixed cluster before this step, a nats-ceesafe member ignored a nats-server leader's reset.

Found on the way, in replicated consumers, and fixed (confirmed in 1.0.3 with tools' `release/leadermove.py`, 14 cases;
1.0.4 has only the first two):
- A consumer that starts at sequence 1 (on an empty stream) leaves its store at zero, so a new leader chose its start
  again: with `deliver_policy: new`, the messages published before that leader change were never delivered. `last` and
  `last_per_subject` skipped all but the last ones, and a restart of the whole cluster did the same.
- A new leader of a `last_per_subject` consumer went through the list of each subject's last messages from its beginning,
  and delivered acknowledged messages again.
- A no-wait pull that takes the last messages of a consumer that acks ends with `408 Request Timeout` and what was still
  asked for, not `404 No Messages`.

Checked against nats-server: new probe `creset.py`, 75 cases, the same in all: a memory and a file stream, the ack
policies, holes, redeliveries, the deliver policies, a push consumer, a waiting pull, 22 request bodies and 6 headers,
interest and work-queue streams, a restart; and R3 and R1 consumers on three nats-ceesafe servers and on two
nats-servers with one nats-ceesafe, with leader changes after the resets. The step 92 build differs in the leader-change
cases above. The `js` conformance suite has a new case, and consumer_groups_tests.cee a test and the entry's bytes. The
nats CLI's `consumer reset`, with and without `--sequence`, works.
Checked: `ceesafec check` and `ceesafec fmt --check` clean in the three packages; 338 unit tests; the allocation sweep,
0 failures in 29,568 runs; the conformance suites of tools' `conf/run.sh`, which now has CI's `tlsfirst` and `updates` too,
0 differing; `starttime.py` 61 of 61; kvcheck at R3 on cs,cs,cs and ns,cs,ns, 0 differing; `f15/mir.py`; `refuse.py` 55 of 55.

CI's conformance jobs failed on step 92's commit: its new case had no entry in the suite's `caseModes`, so the last
`tlsfirst` case read past the list's end. Fixed in a commit of its own, and the program now checks that its four lists
agree in length.

**1.0.4 (2026-12-21).** Step 93's two leader-change fixes alone, on 1.0.3 (branch `release-1.0.4`, a8c7ab8, ceesafec
v0.95.66). New probe `leadermove.py`, against nats-server: 14 cases of leader changes and a cluster restart, on three
servers of one kind and on one with two nats-servers. Three 1.0.3 servers differ in 10; 1.0.4 and this tree in none. 225
unit tests, plain and with the alloc sweep, and the conformance suites, differing 0, on macOS and Linux (CI); kvcheck R3,
277 lines, differing 0, on macOS. The
published linux/amd64 image differs in none, six runs; the 1.0.3 image in 10. A no-wait pull right after a publish can be
empty when the consumer's leader is not the stream's, in nats-server too (`pullrace.py`: 30 of 8,100 pulls there; the next
pull always had the message). Seen once each, not explained and not seen in ten more runs: an empty pull
after a restart (this tree, with two nats-servers), and a consumer create without an answer (a run of 1.0.4; which
cluster was not recorded).

**Step 94 (2026-12-21): consumer pause.** `pause_until` in a consumer's configuration and
`$JS.API.CONSUMER.PAUSE.<stream>.<consumer>` (`nats consumer pause`, `resume`) were refused. Now, as nats-server does
(pause.cee):
- A paused consumer delivers nothing until the time given and then goes on by itself; pull requests wait, acks count and
  a push consumer's heartbeats go on. Its info has `paused` and `pause_remaining`.
- An empty message, Go's zero time or a time past resumes it. The answer has `paused`, `pause_until` (in UTC) and
  `pause_remaining`; a clustered one is sent when the change is proposed, before the consumer has it.
- Only PAUSE changes a pause: a create or update of an existing consumer keeps the one it has.
- `CONSUMER.PAUSE` advisories for a pause, a resume, one that runs out, and a consumer created paused. A new leader takes
  the timer over without one, and a pause that ends while the server is down sends none.
- The meta leader changes the configuration it last proposed, not the last one applied (inflightConsumerInfo): an update
  right after a pause, or after another update, lost what came before it.

Found on the way and fixed: a replicated consumer's (or stream's) create sometimes took 4 s, or got no answer within a
client's shorter timeout. The preferred member of a new group campaigns after 50 ms; when the others had not made their
node yet it waited 4 s to try again. nats-server's retries after 100 ms and re-sends its vote request (maybeLeader), and
now ours does. New probe `createtime.py`, creates on new clusters: 2 of 80 took 4 s before, 0 of 320 after (slowest
0.23 s); nats-server 0 of 80 and 0 of 160. Releases to 1.0.4 have the same code. It may be the create without an answer
noted under 1.0.4, which was not reproduced.

Checked against nats-server: new probe `cpause.py`, 97 cases, the same in all, three runs: a memory and a file stream,
restarts, 17 request bodies, headers, times with offsets, zero, past and far; R3 consumers with leader changes while
paused and R1 ones, on three nats-ceesafe servers and on two nats-servers with one nats-ceesafe. It leaves out two things
that vary in nats-server: `push_bound` in a clustered create's answer (1 of 48 of its creates had it), and Go's words for
a time that is a number. The nats CLI's `consumer pause` and `resume` work. The `js` conformance suite has a new case, and
pause_tests.cee three tests.
Checked: `ceesafec check` and `ceesafec fmt --check` clean in the three packages; 340 unit tests; the allocation sweep,
0 failures in 29,709 runs; the conformance suites, 0 differing; `creset.py` 75 of 75, `starttime.py` 61 of 61,
`leadermove.py` 0 different, `refuse.py` 55 of 55; kvcheck at R3 on cs,cs,cs and ns,cs,ns, 0 differing.

**1.0.5 (2026-12-21).** Step 94's election fix alone, on 1.0.4 (branch `release-1.0.5`, 47122ab, ceesafec v0.95.66).
`createtime.py` on macOS, 25 new clusters: 1.0.4 took over 4 s for 4 of 200 consumers and 2 of 200 streams, 1.0.5 for none
(slowest 0.42 s), nats-server for none. Two 1.0.5 servers with a 1.0.4 one: 2 of 96 consumers; with a nats-server: none.
225 unit tests, plain and with the alloc sweep, and the conformance suites, differing 0, on macOS and Linux (CI); kvcheck
R3, 277 lines, differing 0, and `leadermove.py` 0 different, on macOS. The published linux/amd64 image: `leadermove.py` 0
different; 480 creates, slowest 0.08 s. The delay was not reproduced on the Linux box, with 1.0.4's image either (480
creates, half of them with its CPUs busy), so the fix itself is shown on macOS only. The arm64 image was not run.

### Step 95: priority groups (2026-12-21)

`priority_groups`, `priority_policy` (`overflow`, `pinned_client`, `prioritized`) and `priority_timeout` in consumer
configurations, `group`, `min_pending`, `min_ack_pending`, `id` and `priority` in pull requests, and
`$JS.API.CONSUMER.UNPIN` (`nats consumer unpin`). They were refused. `priority.cee`; the queue itself is in `pull.cee`
(`jsNextWaiting`).

- **overflow:** a request with a minimum is passed over until as many messages are pending, or unacknowledged.
- **prioritized:** the waiting requests are kept in the order of their priority, first come first within one; a request
  that says nothing of it (an empty body, a number) comes last.
- **pinned_client:** the first request served gets a pin, sent as `Nats-Pin-Id` with each message. Requests without it
  wait; one with another is answered 423. The pin ends after `priority_timeout` without a request that carries it, by
  UNPIN, or with the leader. A request closed by max bytes just as it got the pin gives it up.
- As in nats-server a consumer has one pin whatever its groups, the info lists the first group only, and a pin outlives a
  change of policy until its timer runs out.
- UNPIN in a cluster: every server answers for a stream or consumer that is not assigned, else the consumer's leader.
- `CONSUMER.PINNED` and `UNPINNED` advisories (`admin`, `timeout`); none when the leader changes.

**A gap this showed, in every release so far, not fixed here:** a waiting pull request whose client has gone keeps taking
messages until its batch is full or it expires. nats-server drops it (HasInterest in nextWaiting and processWaiting). New
probe `pullgone.py`: a client with a request for 10 disconnects, three messages come, another client pulls. From
nats-server it gets all three; from nats-ceesafe none. With an ack policy they come again after `ack_wait`, with
`ack_policy: none` they are lost to the consumer. Phase 4's step 3b noted the check as missing, but the user docs did not
say so; `not-supported.md` does now. It is the next step.

Checked against nats-server: new probe `prio.py`, 70 cases: a memory and a file stream, a restart, 39 configurations,
100 pull requests, 22 UNPIN requests, R3 (with a leader change) and R1 consumers on three nats-ceesafe servers and on two
nats-servers with one nats-ceesafe. 62 are the same; the other 8 are the pinned client that leaves (the gap above) and its
advisories. It leaves out Go's words for a JSON value of the wrong type. The nats CLI's `consumer add`, `info` and `unpin`
print the same with both. The `js` conformance suite has a new case, and priority_tests.cee three tests.
Checked: `ceesafec check` and `ceesafec fmt --check` clean in the three packages; 343 unit tests; the allocation sweep,
0 failures in 29,949 runs; the conformance suites of `tools/conf/run.sh`, 0 differing; `cpause.py` 97 of 97, `creset.py`
75 of 75, `starttime.py` 61 of 61, `leadermove.py` 0 different, `refuse.py` 55 of 55; kvcheck at R3 on cs,cs,cs and
ns,cs,ns, 0 differing.

### Step 96: pull requests nobody listens for (2026-12-21)

A waiting pull request whose client has gone, or has unsubscribed from its reply subject, takes no more messages
(waitingRequest.interest and HasInterest in nextWaiting and processWaiting). It was the gap step 95 found, in every
release so far. `pull_interest.cee`.

- nats-server's consumers look in the account's sublist. Here the router has it: it says with each pull request whether
  its reply has a listener, watches the replies of the requests that stay waiting (`Cmd.JsAwait`, `JsForget`), and tells
  JetStream when a subscription ends that leaves one without, before anything published afterwards. The request goes
  without a status, and `num_waiting` with it.
- A request through a service import is followed to the requester's own reply subject (trackDownAccountAndInterest).
- With leaf nodes or gateways a request is served for its first 2 s regardless, as its listener's interest may be on its
  way (defaultGatewayRecentSubExpiration); it is asked about again then.
- Without the memory to look, the request counts as heard. The allocation sweep found this wanting at first: a subject
  copied in part panicked, and could have dropped a live request.

**Differences kept:** nats-server gives the 2 s when leaf nodes are configured, nats-ceesafe when one is connected. For an
import made on another server nats-server finds the requester from `Nats-Request-Info`; here the request waits until it
expires. nats-server's 408 `Interest Expired` is not sent.

**Found on the way, in 1.0.0 to 1.0.5, not on main:** a JetStream cluster whose `gateway` block lists the cluster itself
among its `gateways` (one configuration shared by every cluster) cannot create a stream: each server dials itself as a
gateway. Step 4 fixed the dialing, without this consequence being known. Seen with 1.0.5: three servers, remotes A and B
or A alone, no answer to STREAM.CREATE; with B alone, or no remotes, it works.

Checked against nats-server: `pullgone.py`, 101 cases, the same: one server, imports between accounts, three servers (all
nats-ceesafe, and with one nats-server), a leaf node, and a gateway; clients that close, unsubscribe or stay, wildcard and
literal subjects, heartbeats, `no_wait`, `+NXT`, R1 and R3. With 1.0.5, 15 of the 17 single-server cases differ.
`prio.py` 70 of 70 (62 before). The `js` conformance suite has a new case, and pull_interest_tests.cee three tests.
Checked: `ceesafec check` and `ceesafec fmt --check` clean in the three packages; 346 unit tests; the allocation sweep, 0
failures in 30,094 runs; the conformance suites of `tools/conf/run.sh`, 0 differing; `cpause.py` 97 of 97, `leadermove.py`
0 different, `refuse.py` 55 of 55; kvcheck at R3 on cs,cs,cs and ns,cs,ns, 0 differing. `creset.py` 75 of 75, but for one
run of five on a loaded machine, where the info of a push consumer (R3, mixed servers) differed in a field the probe cut
off; not explained.
Pull throughput is as before within the noise (`nats bench js fetch`, batches of 1 and 100, and a request that waits for
each message).

**1.0.6 (2026-12-21).** Step 96's fix and step 4's (a server does not dial its own cluster as a gateway), alone, on 1.0.5
(branch `release-1.0.6`, 95d85e2, ceesafec v0.95.66). `pullgone.py`: 95 of its 96 cases that 1.0.x can run, on macOS, and
94 with the published linux/amd64 image's binary; the rest is 404 for 408 at the end of a no-wait request (step 93). Its
import cases do not run, as 1.0.x refuses the configuration. Three servers that list their own cluster among the gateways
create streams, on macOS and as three containers of the image; 1.0.4 and 1.0.5 do not. 228 unit tests, plain and with the
alloc sweep, and the conformance suites, differing 0, on macOS and Linux (CI); kvcheck R3, 277 lines, differing 0, on
macOS; `leadermove.py` 0 different on both. In a cluster of 1.0.6 with a 1.0.5 server, a consumer that one leads still
has the first problem. The arm64 image was not run.

### Step 97: a consumer's rate limit and original replay (2026-12-21)

`rate_limit_bps` and `replay_policy: original`, which were refused. `pacing.cee`.

- nats-server's delivery loop (loopAndGatherMsgs) sleeps with the message it has taken. Here one task serves every
  consumer, so the message is held on the consumer until its time, one more of the consumer's timers. Until then the
  consumer delivers nothing else, sends no idle heartbeat and ends no pull request. A new leader, a restart or a delete
  drops it.
- **rate limit:** golang.org/x/time/rate's token bucket, bits a second over 8. The burst is the stream's
  `max_msg_size`, else the account's `max_payload`, else the server's; a larger message is sent and its debt paid before
  the next. An update of the limit or of `max_msg_size` keeps the bucket. A reload of `max_payload` counts for consumers
  made after it.
- **replay:** the wait between two messages is the one between their times, when over 1 ms, up to the stream's last
  message as the consumer began to deliver here.

**Fixed on the way, in every release so far:** a push consumer whose `deliver_subject` is updated while nobody listens
on the old one got nothing of what waited until the next message (a single server) or nothing at all (a cluster, where
the new subject's interest was not asked for). New probe `pushmove.py`, 18 cases on one server and three: as
nats-server, 1.0.6 in none. What was not acknowledged on the old subject now comes again on the new one at once
(forceExpirePending); 0e0d25b did not do that yet. A request with `pedantic` before `config` had it ignored; it is
refused. `rate_limit_bps` and `opt_start_seq` take all of a uint64, and refuse a negative number.

**Found, not fixed, in the docs now:** other updates of a consumer (`updates_seen.py`): a new filter leaves `num_pending`
as it was, `deliver_group` and `num_replicas` cannot be changed, and a deliver subject somebody listens on can. The next
step.

Checked against nats-server: new probe `pace.py`, 117 cases, contents, infos and times (within 90 ms) the same: a memory
and a file stream, a restart, a reload, three servers (all nats-ceesafe, and with two nats-servers), with leader changes,
resets, pauses, deletes and updates during a wait. Its cluster part runs four consumers at a time: with 25 made at once
on three nats-ceesafe servers on one Mac, deliveries came up to a second late, which was not looked into.
The `js` conformance suite has a new case, and pacing_tests.cee three tests.
Checked: `ceesafec check` and `ceesafec fmt --check` clean in the three packages; 349 unit tests; the allocation sweep, 0
failures in 30,166 runs; the conformance suites of `tools/conf/run.sh`, 0 differing; `cpause.py` 97 of 97, `creset.py`
75 of 75, `starttime.py` 61 of 61, `prio.py` 70 of 70, `pullgone.py` 101 of 101, `leadermove.py` 0 different,
`refuse.py` 55 of 55; kvcheck at R3 on cs,cs,cs, 0 differing. Throughput (`nats bench js`: sync publishes, an ordered
consumer, fetches of 100) is as before within the noise.

**1.0.7 (2026-12-21).** Step 97's fix of an updated deliver subject, alone, on 1.0.6 (branch `release-1.0.7`, 00ab053,
ceesafec v0.95.66). `pushmove.py`: its 18 cases as nats-server, on macOS and with the published linux/amd64 image, as
containers and as the binary in it; 1.0.6 in none. `pullgone.py`: 95 of the 96 cases that 1.0.x can run with the image's
binary, 94 on macOS; the rest is 404 for 408 at the end of a no-wait request. `leadermove.py` 0 different on both. 228 unit
tests, plain and with the alloc sweep, on macOS and Linux (CI); kvcheck R3, 277 lines, differing 0, on macOS. The
conformance suites differ in 0, but `user: good credentials, verbose` differed in the first of two CI runs on macOS:
nats-server's `+OK` after a bcrypt password came later than the suite waits (1f7108f, which waits longer, is on main
only). The arm64 image was not run.

**1.0.8 (2026-12-22).** Step 98's filters part, alone, on 1.0.7 (branch `release-1.0.8`, 5339b6d, ceesafec v0.95.66): the
count of pending messages, an interest stream's cleanup and a work queue's overlap after an update of a consumer's
filters. A change of the deliver group or of the replicas stays refused there, cleanly (10012), and a deliver subject
someone listens on can still be left. `updates.py`, its filter and retention cases: 12 on one server and 25 in each
cluster (all nats-ceesafe, and mixed both ways) as nats-server, on macOS and with the published linux/amd64 image's
binary, and as containers for one server and the unmixed cluster; 1.0.7 differs in 21 of the 37. Its other cases differ
where they did in 1.0.7 (one server, unmixed cluster). `pushmove.py` as 1.0.7, `leadermove.py` 0 different, `pullgone.py`
94 same with 404 for 408 left, on both systems. 229 unit tests, plain and with the alloc sweep, and the conformance
suites with 0 differing, on macOS and Linux (CI); kvcheck R3, 277 lines, differing 0, on macOS. The probes are run two at
a time at most: five jobs at once made the replicated filter cases fail (repeated publishes after slow answers). The
arm64 image was not run.

### Step 98: updates of a consumer (2026-12-21)

What an update of a consumer did differently from nats-server (`updateConfig`, `checkNewConsumerConfig`), listed in
`not-supported.md` after step 97. `consumer_update.cee`.

- **Filters.** After a change of its filters a consumer's `num_pending` is counted again (it kept the old filters'
  count until the consumer had read to the stream's end), and an interest stream drops the messages no consumer wants
  any more. On a work queue, an update to filters that another consumer's overlap is refused (10100) on a single server;
  like nats-server, a cluster does not check that, and no filters at all are taken.
- **`deliver_group`** is taken (it was refused). As in nats-server, the consumer goes on watching the interest of the
  group it was started with (the notification is registered once, with the group of that time): `watchGroup`, which
  follows the configuration when the deliver subject moves, at a restart and when another server takes the lead.
- **A deliver subject someone listens on** is not left: `consumer name already in use` (10013). nats-server asks the
  account's sublist (`HasInterest`: wildcards and queue groups count). Here the task asks the router before it handles
  the request (`Cmd.JsHeard`), as it does for a new push consumer's interest; the meta leader asks its own router, as
  nats-server's meta leader asks its own sublist.
- **`num_replicas`.** An update that changes a consumer's replicas is proposed with a desired group (`withDesired`:
  the stream's peers shuffled and added, or all kept with `scale_down`), which the consumer's leader then moves to as it
  does after a stream is scaled (step 7n). It was not answered. On a single server the same number, or 0 for 1, is taken.
- A reserved deliver subject (`$JS.API.>`, `$JS.FC.>`, a service's or a gateway's reply) is refused (10112); only
  `$JS.ACK.`, `$JSC.` and `$NRG.` were.

Checked against nats-server: new probe `updates.py`, a single server with a restart and three servers at R1 and R3 (all
nats-ceesafe, and mixed both ways) with leader changes: 341 comparisons (44 and 297), all the same. With 72 servers
running at once on this Mac, two of about 75 runs of its filter cases in a mixed cluster differed in one `num_pending`
each (an update answered 0 where the info after it said 3; an info right after a publish one short). Neither was
reproduced in 24 more such runs, so which server answered is not known; the probe now prints it for a difference. A
count taken from a stream replica that is still catching up would explain the first, in either server.
The `js` conformance suite has a new case, and consumer_update_tests.cee four tests.
Checked: `ceesafec check` and `ceesafec fmt --check` clean in the three packages; 353 unit tests; the allocation sweep, 0
failures in 30,213 runs; the conformance suites of `tools/conf/run.sh`, 0 differing (`js` 47 cases); `cpause.py` 97 of
97, `creset.py` 75 of 75, `starttime.py` 61 of 61, `prio.py` 70 of 70, `pushmove.py` as nats-server, `leadermove.py` 0
different, `refuse.py` 55 of 55; kvcheck at R3 on cs,cs,cs, 0 differing. `pullgone.py` 101 of 101 twice on a quiet
machine; while the sweep and the `js` suite ran, three of six runs differed in one case of its mixed cluster (`auto
unsubscribe`, `same reply twice`), and none of 15 runs after they ended, nor of 10 with the build before this step.
This step does not touch pull requests; the cases wait 0.3 s for a subscription to cross a route.

### Step 99: pedantic requests (2026-12-22)

`pedantic` in a stream's create and update request and in a consumer's create request was refused (`stream pedantic is
not supported yet`). It is taken now, as nats-server's `checkStreamCfg` and `setConsumerConfigDefaults` take it: where
the server would set or change a value, the request is refused instead (`pedantic mode: ...`, 400, 10157).

- **Streams** (`checkStreamCfgFor`, `checkSourcing`): a limit below -1 (`max_msgs`, `max_msgs_per_subject`, `max_bytes`,
  `max_msg_size`, `max_consumers`), a `max_age` below the default duplicates window with none given, a subject delete
  marker without message TTLs or roll-ups and message scheduling without roll-ups (these three with nats-server's
  10052), a republish without a source or one implied by the subject transform, and a mirror whose `mirror_direct` is
  not its origin's `allow_direct`. `StreamCfg.pedantic` is the request's and is not kept. The server-wide duplicates
  limit is not here (`jetstream { limits }` is refused).
- **Consumers** (`setConsumerDefaults`, which now returns the error): negative `max_deliver` (below -1), `max_waiting`,
  `max_ack_pending` (below -1), `max_batch`, `max_expires`, `max_bytes`, `idle_heartbeat`, `inactive_threshold` and
  `priority_timeout`, a backoff whose first value is not `ack_wait`, and no `max_ack_pending` or `inactive_threshold`
  where the stream's `consumer_limits` set one. `ConsumerRequest.pedantic`.
- **A mirror's origin in a cluster.** `checkStreamCfg` looked for it among the server's own streams, so a mirror asked
  of a server that does not hold the origin (an R1 origin elsewhere) did not inherit `mirror_direct`, and was not checked
  against the origin's `max_msg_size`. Like nats-server's `getStream`, a cluster now reads the assignments
  (`jsAssignedCfgs`). This is a difference of the released 1.0.x too.
- A wrong type for `pedantic` or `stream_name` in a consumer request names `CreateConsumerRequest`, not its `config`.

Checked: `tools/release/pedantic.py`, the same requests to both servers on one server and in clusters of three (all
nats-ceesafe, and mixed both ways, R1 and R3): 53 and 318 comparisons, all the same. `updates.py` 341 of 341; `starttime.py`
61, `cpause.py` 97, `prio.py` 70, `creset.py` 75, `pullgone.py` 101, all the same; `leadermove.py` 0 different; `refuse.py`
55 of 55; kvcheck R3 differing 0. 355 unit tests (`pedantic_tests.cee`), the alloc sweep with 0 failures in 30,480 runs;
the conformance suites differing 0, with the new case "js: pedantic stream and consumer requests" (48 js cases). On
macOS; the probes two at a time at most.

### Step 100: the server-wide JetStream limits (2026-12-22)

`jetstream { limits { ... } }` (JSLimitOpts, `parseJetStreamLimits`) was refused. Four of its limits are taken now, in
`JsServerLimits` (`options.jetstream.server`, `JetStream.srvLimits`):

- **`max_ack_pending`**: the default of a consumer's when below 1000, and its ceiling (10121), in
  `setConsumerDefaults` and `checkConsumerCfgWith`.
- **`max_request_batch`**: a pull consumer's `max_batch` when none is given, and its ceiling (10125). Step 99's
  pedantic check for it is here too.
- **`default_max_consumers`**: a stream's maximum when neither it nor the account's tier sets one (it was the constant
  1000); 0 or none is 1000 (setBaselineOptions), below 0 no limit.
- **`duplicate_window`**: the default duplicates window when below two minutes, and its ceiling (`duplicates window can
  not be larger then server limit of 30s`), with step 99's pedantic check (`checkStreamCfgFor`'s `maxDuplicates`).
- `/jsz` and `/varz` (and the system requests that answer with them) show the block as `limits`, with only the fields
  set and `default_max_consumers`.
- **Reload.** nats-server takes a changed block (`Reloaded: JetStream limits`); assets keep what they were made with.
  The jetstream block is compared without its `limits` for the reload's refusal (`jetstreamPinnedText`), the line is
  logged in the Options' order (before `write_deadline`), and the router sends the new limits to the JetStream task
  (`JS_SERVER_LIMITS`).
- **Still refused, by name:** `max_ha_assets` (the meta leader's count of replicated assets per peer in placement) and
  `batch` (atomic batch publishing is not done).
- Kept difference: a number for `duplicate_window`, or a string for one of the numbers, is Go's type-assertion panic
  text in nats-server (`interface conversion: interface {} is int64, not string`); here it is a message that names the
  setting. Both refuse to start.

Checked: `tools/release/srvlimits.py`, the same configurations and requests on both servers, with /jsz, /varz, three
reloads and the `-t` refusals, on one server and in clusters of three (all nats-ceesafe, and mixed both ways, R1 and
R3): 257 comparisons, all the same. `pedantic.py` 371 and `updates.py` 341, all the same;
`starttime.py` 61, `cpause.py` 97, `prio.py` 70, `creset.py` 75, `pullgone.py` 101, all the same; `leadermove.py` 0
different; `refuse.py` 56 of 56 (the block's two refused limits in place of the block); kvcheck R3 differing 0. 360 unit
tests (`server_limits_tests.cee`), the alloc sweep with 0 failures in 30,976 runs; the conformance suites differing 0. No
conformance case: the suites' servers start without the block. On macOS.

### Step 101: unique_tag (2026-12-22)

`jetstream { unique_tag }` (JetStreamUniqueTag, selectPeerGroup's `checkUniqueTag`) was refused. It is taken now, trimmed
and in lower case: the meta leader gives a group no two peers whose server tags with that prefix are the same, and no
peer without such a tag (`plUnique` in `jsSelectPeersSkipping`). The peers a group has keep their tags and are not
asked to have one; a placement tag that begins with the prefix, excluded or not, turns the rule off for that stream. What
cannot be placed is refused with `server tag not unique` among the reasons (after `insufficient storage`). `/jsz`'s
`config` shows `unique_tag`.

`max_ha_assets`, planned with it, is not in this step: nats-server's meta leader keeps a count of replicated assets per
peer, with what is proposed and not yet applied, and checks it at a stream's create and scaling and at a consumer's
create and update. It stays refused by name, as a step of its own.

Checked: `tools/release/uniquetag.py`, clusters of five (zones a, a, b, c and a server without one), all nats-ceesafe
and mixed both ways, against five nats-servers: the zones of streams of 1 to 5 replicas, placement tags, scaling up and
down, consumers, /jsz, and the same without the setting; 15 comparisons in each of the three, all the same, three runs.
`updates.py` 341, `pedantic.py` 371 and `srvlimits.py` 257, all the same; `starttime.py` 61, `cpause.py` 97, `prio.py`
70, `creset.py` 75, `pullgone.py` 101, all the same; `leadermove.py` 0 different; `refuse.py` 55 of 55; kvcheck R3
differing 0. 361 unit tests, the alloc sweep with 0 failures in 31,047 runs; the conformance suites differing 0. No
conformance case: the suites run one server. On macOS.

### Step 102: max_ha_assets (2026-12-22)

`jetstream { limits { max_ha_assets } }` (JSLimitOpts.MaxHAAssets) was refused by name. It is taken now: the replicated
streams and consumers (more than one replica) a server may hold, counted by the meta leader per peer as nats-server's
`peerAssets` are.

- **The counts (`ha_assets.cee`).** nats-server adjusts a map at every proposal (trackStreamAssets,
  trackConsumerAssets) and rebuilds it when it becomes leader. Here `haCount` counts from the assignments when a request
  needs the numbers, which gives the same ones: a stream on its target peers (its desired ones unless scaling down), a
  replicated stream as one asset, and each consumer whose target replicas are above one as one asset on its group's
  target peers, or on its stream's for interest and work queue retention (consumerHAPeers).
- **What is proposed and not applied.** The meta leader now remembers each stream and consumer assignment as it last
  proposed it (`metaInflight`: `haTrack` in the two proposal functions, `haSettled` when an entry is applied, cleared with
  the leadership), and counts that in place of the applied one. Six streams asked for at once, with room for three, give
  three, as on nats-server.
- **Where it is checked.** Peer selection discards a peer that `haCost` more assets would take past the limit
  (`miscellaneous issue`); the cost is 1 for a new replicated stream and, for a scale up, the stream and each consumer
  that would be replicated (streamHACost); a repair's placement does not check. A stream scaled up from one replica needs
  that room on its own peer, a new consumer on the peers it counts on, and a consumer scaled up on the peers that did
  not count it: `insufficient resources` (503, 10023) otherwise.
- **The order of candidates.** For a replicated stream, peers with the fewest replicated assets now come first, before
  the most room (selectPeerGroup's second sort), with or without the limit. A peer's streams are counted on target
  peers, with what is proposed.
- **Log lines.** The four warnings of the limit, and `Peer selection: discard ... (Max Bytes: n) exceeds available ...
  storage of n bytes`, which was missing.
- **Reported and reloaded** with the rest of the block: `limits.max_ha_assets` in `/jsz` and `/varz`.

Not done, as before: a stream's move (a changed placement) and a change of retention in a cluster, where nats-server
has two more checks of the limit. Found on the way and left for a step of its own: nats-server refuses a body on
requests that take none (`expected an empty request payload`, 10038: STREAM.DELETE, CONSUMER.INFO and CONSUMER.DELETE); this server ignores
the body.

Checked: `tools/release/haassets.py`, against nats-server, all nats-ceesafe and mixed both ways: a cluster of three with
a limit of 4 (streams, consumers, both scaled up and down, an interest stream, deletes, a reload of the limit, /jsz and
the warnings in the logs), a cluster of five with a limit of 3 (five streams of three replicas fit only when balanced),
and requests sent at once; 27 comparisons in each layout, 81 in all, the same.
`uniquetag.py` 45, `updates.py` 341, `pedantic.py` 371 and `srvlimits.py` 257, all the same; `starttime.py` 61,
`cpause.py` 97, `prio.py` 70, `creset.py` 75, `pullgone.py` 101, all the same; `leadermove.py` 0 different; `refuse.py`
54 of 54; kvcheck R3 differing 0. 367 unit tests (`ha_assets_tests.cee`: the counts, proposals, target peers, costs),
the alloc sweep with 0 failures in 31,813 runs; the conformance suites differing 0. No conformance case: the suites run
one server. On macOS.

### Step 103: requests that take no body (2026-12-22)

Found in step 102: nats-server refuses a body on `STREAM.DELETE`, `CONSUMER.INFO` and `CONSUMER.DELETE`
(`!isEmptyRequest(msg)`: 400, 10038 `expected an empty request payload`); this server ignored the body and carried the
request out. The released 1.0.x does the same.

- **The three requests** now refuse a body, single server and cluster, where nats-server checks it: a consumer info
  before anything else (before the account's JetStream, the stream and the consumer; in a cluster by whichever server
  the request reaches, not only a leader), the two deletes after `JetStream not enabled for account` and before the
  stream is looked up. A refused delete deletes nothing.
- **`jsEmptyRequest`** is now isEmptyRequest exactly: no bytes, or a JSON object without members (`{}`, ` { } `). White
  space alone is a body, which it was not; so are `null`, `[]`, other JSON and what does not parse. The requests that
  need a body (peer removal, message get and delete, snapshot, restore) use the same test.

Checked: `tools/release/emptybody.py`, against nats-server, a single server and clusters of three (all nats-ceesafe and
mixed both ways): 14 bodies on the three requests, for what exists and what does not, deletes that must and must not
happen, an account without JetStream, and how many answers a cluster gives; 47 comparisons in each, 188 in all, the
same (the build before this step: 64 of 94 different).
`haassets.py` 81, `uniquetag.py` 45, `updates.py` 341, `pedantic.py` 371 and `srvlimits.py` 257, all the same;
`starttime.py` 61, `cpause.py` 97, `prio.py` 70, `creset.py` 75, `pullgone.py` 101, all the same; `leadermove.py` 0
different; `refuse.py` 54 of 54; kvcheck R3 differing 0. 368 unit tests, the alloc sweep with 0 failures in 31,823
runs; the conformance suites differing 0, with a new case, "js: requests that take no body" (49 cases in js). On macOS.

### Step 104: atomic batch publish and its limits (2026-12-22)

The refused list had `jetstream { limits { batch { ... } } }`. The block bounds atomic batch publish, a stream's
`allow_atomic`, which was refused too, so the limits meant nothing alone. This step does both, for streams of one
replica (a single server, or such a stream in a cluster).

- **Batches** (`atomic_batch.cee`; processJetStreamAtomicBatchMsg). A message with `Nats-Batch-Id` goes to the batch
  handler, whatever the stream allows. Its first checks are nats-server's, in its order: a sealed stream, the server's
  and the account's limits, the message size, `atomic publish is disabled` (10174), an id above 64 bytes (10179), a
  missing or unreadable `Nats-Batch-Sequence` (10175). A batch starts at sequence 1 and is held on the stream; each
  message that is not the last is answered with an empty message. `Nats-Batch-Commit` is `1` (this message is the
  last) or `eob` (it only ends the batch); anything else is 10200. A gap, a repeated sequence or an `eob` at sequence 1
  gives the batch up (10176), and so does one message too many (10199).
- **The commit** checks every message as the stream will be once the ones before it are stored
  (checkMsgHeadersPreClusteredProposal with its batchStagedDiff): an id twice in the batch or one the stream has
  (10201), `Nats-Expected-Last-Sequence` only on the first message, an expected subject sequence only for a subject
  the batch has not written to, a rollup of a subject only on its first message and of the stream only on the batch's
  first, `Nats-Expected-Last-Msg-Id` refused (10177), the account's limits for the whole batch, and `discard: new`
  with what the batch adds. One failure refuses the batch and nothing is stored. Otherwise all are stored in one turn
  of JetStream, with their batch headers; the last one's PubAck carries `"batch"` and `"count"`, and an `eob` commit
  puts `Nats-Batch-Commit: 1` on the last stored message.
- **The limits** (`limits { batch { max_msgs, max_inflight_per_stream, max_inflight_total, timeout } }`): nats-server's
  defaults without them (1000, 50, 1000, 10 s), a reload applies them to the messages that come after it, and `/jsz`
  and `/varz` show them (`max_batch_size`, `max_batch_inflight_per_stream`, `max_batch_inflight_total`,
  `max_batch_timeout`). A batch whose next message does not come within the timeout is given up; each message gives
  it the whole time again.
- **The advisory** `$JS.EVENT.ADVISORY.STREAM.BATCH_ABANDONED.<stream>` (`timeout`, `large`, `incomplete`,
  `unsupported`), in the stream's account and, with the account's name, in the system account.
- **A stream** takes `allow_atomic` with one replica. Turning it off drops the batches being held; deleting the stream
  does too.
- **Message tracing.** A traced message that a batch holds gives no trace event at all, as on nats-server (its event
  waits for a JetStream part that never comes); the commit's event has the last stored subject; a refusal is the `js`
  event's error; a trace-only batch message is refused in its event (`batch publish does not support trace-only
  messages`) and nothing is held.
- **Wrong types in the `limits` block** now give nats-server's text (`interface conversion: interface {} is string,
  not int64`), for the batch limits and the block's older ones.

Found on the way, and fixed:

- **A fast batch message** (`allow_batched`, still refused: a publish whose reply subject ends in `.$FI`) was stored
  as a plain message. nats-server answers `batch publish is disabled` (10205) on a stream without the setting, after
  the sealed, server limit and message size checks; so does this server now.
- **`Nats-Incr`** with a value that is not a number is `message counter increment is invalid` (10171), and an empty
  one is no increment; both were `message counters is disabled`.

Not done, and said so:

- **Replicated streams.** nats-server proposes a batch's entries together and its followers apply all or none
  (batchMsgOp, batchCommitMsgOp, batchApply). Not ported: `allow_atomic` with more than one replica is refused at
  create and update (`stream allow_atomic with replicas is not supported yet`), and a replicated stream that has the
  setting from a nats-server store answers a batch message with 10174.
- **Staging on disk.** nats-server stages a file stream's batch in a store of its own, and at a restart writes the rest
  of a batch whose commit a stop cut short. Here a batch is held in memory and its messages are written together (one
  write for each block file). If a stop still cuts that short, the stream read back at start ends in a batch's message
  that has no commit: those messages are removed (`Removed a partial batch write for stream ...`), only when that
  message is the stream's very last sequence, so that a commit stored and later deleted does not take its batch with
  it. `site/reference/differences.md` says so.
- **A traced batch message in a cluster** (`Nats-Trace-Dest`): compared on a single server only.
- **A fast batch through an import**, whose reply subject is in `Nats-Request-Info`, is not recognised.

Seen while probing, not of this step:

- **A stream made in the first seconds of a mixed cluster** (two nats-ceesafe, one nats-server) twice in about a
  dozen runs of the probe took publishes from another server only after about two seconds (`503` no responders until
  then), with two clusters starting at once on the machine. Thirty runs of a script for this alone did not show it;
  not explained.
- **`/jsz` and `/varz` in the first moments after start** can answer without the JetStream configuration and limits:
  monitoring listens before JetStream is up. (Step 113 corrects what stood here: nats-server's monitoring listens
  first too, but shows JetStream's configuration from its first answer.)

The probe waits for a new cluster to settle because of these two.

Checked: `tools/release/atomicbatch.py`, against nats-server, a single server and clusters of three (all nats-ceesafe
and mixed both ways), memory and file streams: staging and both commits with what is stored, two batches at once, a
plain publish between, every refusal and its place among the others, gaps and repeats with their advisories in both
accounts, the API level header, no-ack, interest, transformed, sealed and updated streams, 30 batches refused or taken
at the commit with what is left of them, discard new three ways, the limits with their timeouts, a reload, the
defaults (a thousand messages, fifty batches, ten seconds), `/jsz` and `/varz`, message tracing, fast batch replies and
14 configurations; 692 comparisons, the same, twice. `tools/release/batchtorn.py` (this server alone): a stream file
cut inside a committed batch's last message, the server started again: the batch's two other messages are removed
with the log line, the batch whose commit was deleted stays, and publishes go on; 8 of 8.
`emptybody.py` 188, `haassets.py` 81, `uniquetag.py` 45, `srvlimits.py` 257, `updates.py` 341 and `pedantic.py` 371,
all the same; `starttime.py` 61, `cpause.py` 97, `prio.py` 70, `creset.py` 75, `pullgone.py` 101, all the same;
`leadermove.py` 0 different; `refuse.py` 53 of 53 (the `batch` case left it); kvcheck R3 differing 0. 378 unit tests
(10 new, in `atomic_batch_tests.cee`), the alloc sweep with 0 failures in 32,386 runs; the conformance suites differing
0, with a new case, "js: atomic batch publish (allow_atomic)" (50 cases in js). On macOS.

### Step 105: older account JWTs in claims updates (2026-12-22)

ROADMAP.md, R1.1. A fix nats-server made after the commit this port follows (`cd876be`, `e9da75b`; the trusted issuer in
`5385374`), and a security fix here: a client of the system account could put an old JWT of an account back.

- **A JWT issued before the stored one** is refused by the full resolver's update requests, on all three subjects:
  `jwt is older than the stored jwt, it must be re-issued` (saveUpdate, in `saveClaim`). One issued in the same second is
  taken, as there is no order between the two. An older one is also taken when the stored JWT does not stand any more
  (`claimStands`: it does not decode, no trusted key signed it, or it has blocking issues; its times do not count, so an
  expired JWT still keeps an older one out).
- **A JWT no trusted operator key signed** is refused before it is stored: `account JWT issuer is not trusted`. Without
  this, the first rule could be passed by: such a JWT, stored first, does not stand, and the old JWT then replaces it. The
  account is `n/a` in the answer on the subjects that name the account, as in nats-server.
- **The MEMORY resolver** refuses an older JWT with the same text, once its other checks have passed.
- **Not taken over:** the rest of `e9da75b` orders updates of one account that overlap; here they are applied one at a
  time. The MEMORY resolver's text for another issuer stays the followed commit's (`account validation failed`), where
  nats-server's `main` now says `jwt: unknown issuer: jwt: issuer public key required`.
- The conformance case "updates: an older JWT replaces a newer one" had two JWTs of the same second; it is now called
  "updates: another JWT issued in the same second".

Checked: `tools/release/claimsage.py`, 24 cases, each on a server of its own: revocations, a removed signing key and
another issuer's JWT, each followed by the JWT before it, on the three subjects and after a restart; the same second, an
expired JWT, an operator's signing key, a delete, connected clients; and five cases with the MEMORY resolver. Against
nats-server's `main` of 2026-12-22 (`06bd4ba`): one case differs, the MEMORY resolver's text above. The followed commit
differs from that `main` in 19 and 1.0.8 in 21, letting the revoked user log in again. `memupd.py`: the same but for the
differences known from step 85, and with the full resolver the refused issuer.
`leafrevoke.py`: client and leaf node closed. 380 unit tests (2 new), the alloc sweep with 0 failures in 32,768 runs, the
conformance suites differing 0. On macOS.

**1.0.9 (2026-12-22).** This step without its MEMORY part (1.0.x answers no claims updates with that resolver), alone, on
1.0.8 (branch `release-1.0.9`, fc7c4d2, ceesafec v0.95.66); advisory GHSA-3xxh-jvj7-q2jh. `claimsage.py`, its 19 cases with the
full resolver: as nats-server's `main`, on macOS and with the published linux/amd64 image; 1.0.8 differs in 16 of them on
both. `leafrevoke.py` and `leafrevoke_image.py`: closed as in 1.0.3. 231 unit tests, plain and with the alloc sweep, and
the conformance suites with 0 differing, on macOS and Linux (CI), the updates suite on macOS only, as 1.0.x's CI does not
run it. In CI on macOS `user: wrong password` differed once, nats-server's answer coming after the suite's wait (1f7108f
is not in 1.0.x); the job run again had 0 differing. The arm64 image was not run.

### Step 106: `sync: always` is refused until it is done (2026-12-22)

ROADMAP.md, R1.2, its first part. `jetstream { sync: always }` was accepted and did nothing: a client was answered before
the message was on the disk. It is refused at start until step 107 carries it out. An interval is still accepted without
effect, and the documents say so; docker.md no longer says that a stop syncs the store.

Checked: `syncAlwaysIsRefused`; `refuse.py`, 54 of 54 with the new case.

### Step 107: `sync` and `sync_interval` (2026-12-22)

ROADMAP.md, R1.2. Nothing here synced a file. Now (`filesync.cee`, `runDiskOps`):

- **`sync: always`** (SyncAlways): what a turn of JetStream's task wrote is synced before anything it sends, so no PubAck
  goes before its message is on the disk. A batch costs one sync per file. New directories and blocks have their
  directory synced too.
- **Else** the files written are synced every `sync_interval` (2 minutes by default, the first time after half to all of
  it) by a task beside JetStream's, which does not wait for it (syncBlocks). As in nats-server, a consumer's state is
  synced only with `always`, and a stop syncs nothing.
- **Always, whatever the setting** (writeFileWithSync): a raft group's vote, peers and snapshots. Without it a server
  could forget a vote in a power cut and vote twice in the term. Also a rewrite's blocks and marker, a compressed block and
  a restored stream, which take the place of bytes synced long ago.
- **Files are replaced whole** (written aside, renamed): votes, peers, snapshots, consumer states, keys and metadata were
  written over in place. meta.inf and meta.sum go in the order recoverStagedMeta expects.
- `/jsz`, `/varz`: `sync_interval`, `sync_always`. A reload that changes them is refused with nats-server's line. A negative
  interval is refused at start; nats-server starts, and its timer panics.
- Queued answers no longer leave before the disk work queued with them when a consumer's interest is asked
  (`jsWatchQueue`).
- **Kept difference:** a replicated stream's own files are synced at each batch with `always`; nats-server relies on the
  raft log and syncs them before a snapshot (SyncOnFlush).

### Step 108: a store that cannot be written (2026-12-23)

Found with step 107: a failed write was passed over, and the message acknowledged. The published 1.0.9, its store on a full
8 MB disk, acknowledged 700 messages, kept 510, logged nothing and stayed healthy. Now the first failed write or sync
stops JetStream (handleOutOfSpace, handleWritePermissionError): what was to be sent is dropped, an `[ERR]` line says why,
`/jsz` shows it disabled, and `/healthz` and `$SYS.REQ.SERVER.<id>.HEALTHZ` answer 503. Core messaging goes on. nats-server
stops only the stream when it is on one server; here it is JetStream as a whole (differences.md).

Checked for 107 and 108, on Linux (ext4) unless said:

- `syncprobe.py`, from strace: with `always`, no write with PubAcks before the sync of its block; with `2s`, every block
  synced within 1.6 s; before, no sync at all. `synccluster.py`: votes, peers and snapshots of three servers, 40 of 40
  synced before their rename and their directory after; before, 0 of 26. nats-server the same way: 49 of 49.
- `diskfull.py`: 510 acknowledged, 510 there after a restart with room, as nats-server; the same with `always`.
- `killloop.py`, 12 kills each with the default and with `always`: 0 failures.
- `syncopt.py` (macOS), `/jsz`, `/varz`, reloads and refused values: 12 of 12 as nats-server. The same setting written
  another way is no change (`sync` is no longer part of the block's text a reload compares).
- `syncperf.py`, against step 106: the default unchanged within the noise (145k and 146k messages a second on one server,
  83k and 95k with three replicas; one at a time with three replicas 2.6k and 2.3k). With `always`, one server: 113k with
  1000 in flight (nats-server 2.5k), 1.5k one at a time (1.9k); three replicas: 52k (75k) and 0.7k (1.2k).
- 385 unit tests (5 new), the alloc sweep with 0 failures in 33,233 runs, and on macOS the conformance
  suites with 0 differing and `creset.py`, 75 of 75.

**1.0.10 (2026-12-23).** The parts of steps 106 to 108 that 1.0.x needs, alone, on 1.0.9 (branch `release-1.0.10`, e9a5395,
ceesafec v0.95.66): JetStream stops when its store cannot be written, a raft group's vote, peers and snapshots are synced and
replaced whole (`DiskOp.ReplaceFile`), and `sync: always` is refused. Messages are not synced there, at an interval or
otherwise. On Linux, with the published linux/amd64 image or its binary: `diskfull.py` 510 acknowledged and 510 there (1.0.9:
700 and 510), the same fill in the container (`diskfull_image.py`), `synccluster.py` 40 of 40 (1.0.9: 0 of 26). New,
`diskfullcluster.py`, the disk of a stream's leader full in a cluster of three: another member takes over, 700 of 700
acknowledged, one sent again after 5.3 s (nats-server 2.1 s), and the full member catches up after a restart with room.
`killloop.py`, 12 kills: 0 failures. `syncperf.py` against 1.0.9: one server with 1000 in flight 3 and 5 % slower in two runs,
the rest not slower. 234 unit tests, plain and with the alloc sweep, and the conformance suites with 0 differing, on macOS
and Linux (CI), the updates suite on macOS only. The arm64 image was not run.

### Step 109: the command line and other names of settings (2026-12-23, ROADMAP.md R1.3)

The flags are now read as Go's `flag` package reads them (`readFlags`, cli.cee): one dash or two, `=value`, switches with
`=false`, the last of a repeated flag, nats-server's error texts. New: `--logtime_utc`, `--no_advertise`, `--connect_retries`,
`-h`, `--help_tls`, the words `version` and `help`. `--signal`, `--profile` and `--tlsverify=optional` are refused by name.
In files, `logfile_size_limit`, `logfile_max_num`, `pidfile`, a top-level `store_dir` and a user's `authorization` are taken.
Found with it, all three in the released 1.0.x too:

- **`--tlscert` and `--tlskey` without `--tls` left the client port in plaintext** (checked with 1.0.10). Any TLS flag now
  turns TLS on, and both files are needed (overrideTLS).
- `--routes` was added to the file's routes, and `--cluster`'s user and password were not used; both now replace the file's.
- A storage directory that is a file, or cannot be made or written to, did not stop the start; now it does, with
  nats-server's texts (`fsStoreDirFault`).

Checked: `flagsem.py`, 80 command lines on both servers (exit, texts, INFO, `/varz`, the route's INFO), 0 differing but for
the exit status of a wrong flag (differences.md); 388 unit tests (3 new).

**1.0.11 (2026-12-23).** The two security fixes of step 109, alone, on 1.0.10 (branch `release-1.0.11`, 11d9098, ceesafec
v0.95.66; advisory GHSA-rpv6-gpq8-p6c5): `--cluster`'s user and password are asked of routes, and any TLS certificate flag
turns TLS on. Every release since 0.1.0 had both gaps. Unlike `main`, a `--cluster` without a user keeps the file's
`authorization`. `flagsec.py`, with the published image's binary on Linux: a route without credentials read a client's
message and published one with 1.0.10, and is refused by 1.0.11 and nats-server. 1.0.10 and 1.0.11 form a cluster both ways
when `--routes` has the credentials; without them 1.0.11 refuses 1.0.10. 236 unit tests, plain and with the alloc sweep, and
the conformance suites, on macOS and Linux (CI). The arm64 image was not run.

### Step 110: five options (2026-12-23, ROADMAP.md R1.3)

- `trace_headers`: a trace line shows a message's header block (`tracedPart`, trace.cee), on both directions.
- `max_subscription_tokens` (`max_sub_tokens`): checked after the permissions (maxTokensViolation).
- `server_metadata`: in `/varz` and the system events' server object. A reload that changes it is refused, as for
  `server_tags`; nats-server applies it.
- `no_fast_producer_stall`: a client's message is left out for a connection with more than three quarters of `max_pending`
  waiting (`skipsSlow`, router.cee), and a message trace says so. Routed messages are not left out: such a link is only cut
  off at `max_pending`.
- `allow_non_tls`, on the client and MQTT ports: the first byte tells TLS from plaintext, again after a PROXY header.
- Found with it and left for later: `/connz` has no `tls_version`, `tls_cipher_suite`, `tls_peer_certs` or `tls_first`.

What R1.3 does not carry out is in `not-supported.md`. `--signal` waits for a call in CeeSafe to signal another process.

Checked on Linux: `newopts.py`, each option's session, INFO, log lines, `/varz` and reloads on both servers, 0 differing;
`flagsem.py`, 80 of 80; 390 unit tests (2 new), the alloc sweep with 0 failures in
33,728 runs, and CI's 18 conformance suites with 0 differing, all for steps 109 and 110 together. Not run on macOS.

### Step 111: subscribe deny lists on deliveries (2026-12-23, ROADMAP.md R1.4)

R1.4 named MQTT. Its probe was first run with NATS clients, and found that their denies had gaps too, in every release so
far (0.1.0 to 1.0.11). A message on a denied subject was delivered when:

- **The deny entry and the subscription only overlap:** neither takes in the other (deny `foo.*.bar`, subscribe
  `foo.a.>`). The filter was made only for an entry inside the subscription (`needsDenyFilter`); now for any that collides
  (loadMsgDenyFilterIfNeeded). Ours alone: nats-server always asked whether they collide.
- **The entry names a queue** (deny `foo.bar q1`, subscribe `foo.*` in `q1`): the filter took the entry as a subject.
  nats-server enforces these on deliveries since 2.15.0 (its commit 2a45fb2e1).
- **A plain entry and one with a queue match together** (deny `foo.bar` and `foo.bar q1`, subscribe in `q2`): the
  subscription was allowed.
- **The entry's queue is a wildcard** (`foo.bar v1.*`): never matched. In an allow list it refused what it should allow.
- **A reload or a claims update brings the entry:** a subscription that stays was no longer filtered until the client's
  next wildcard SUB. The router now makes the filter with the new permissions, and drops a late one of the old.
- **MQTT:** QoS 1 and 2 deliveries and retained messages. The router tells the client's writer the list (`DENY` lines),
  which acknowledges a denied delivery to JetStream and leaves out a denied retained message.
- **Leaf nodes:** an entry with a queue, on the hub.

Also fixed: an MQTT filter whose consumer the permissions refuse (SUBACK 128) still got QoS 0 messages.

All of this is also in 1.0.12, which is 1.0.11 with nothing else (branch `release-1.0.12`): `denysub.py`, `denyreload.py`
and `mqttdeny.py` 0 differing, while 1.0.11 differed in 15 of 35, 6 of 21 and 23 of 47.

Kept difference: when the leaf node picked for a queue group is denied the message, another leaf node's member gets it;
nats-server drops it.

Checked on Linux against nats-server: `denysub.py` (35 subscriptions), `denyreload.py` (21: before and after a reload,
and leaf nodes), `mqttdeny.py` (47: each QoS, live, retained, reloaded and restored), 0 differing; 23 of the 47 differed
before. `retain.py` and `qos.py` unchanged. 391 unit tests (1 new), the alloc sweep
with 0 failures in 33,789 runs, and CI's 18 conformance suites with 0 differing. Not run on macOS.

### Step 112: interest and work-queue streams of several replicas (2026-12-23, ROADMAP.md R1.5)

The gap was larger than its note said ("stream acks run on the leader at once"). An ack took its message out of the
**consumer leader's own copy** of the stream and out of no other, and nothing was proposed to the stream's group.
Measured on 1.0.12 with an R3 work queue, 10 messages, all acked: the stream has 0 or 10 messages, depending on which
server leads it, and a consumer deleted and made again gets all 10 a second time; from nats-server it gets none.

- **An ack counts once it is committed** (processReplicatedAck): every member of the consumer's group acks the stream
  after its store took the ack, an ack of all with what was pending below it. The leader no longer acks in place; an ack
  none consumer's deliveries are proposed as acks (`pull.cee`, `consumer_groups.cee`).
- **The stream's leader proposes the delete** (`interest.cee`, ackMsg), queued with the turn's other proposals; a
  follower takes nothing out by itself, but for an interest stream's first message. A follower of the consumer goes by its
  store in needAck, not by what it kept from when it led.
- **Pre-acks:** an ack that comes before its message is kept until the message is stored.
- **The interest check** (checkInterestState): when a stream's or consumer's leader changes, after a consumer's snapshot, 5
  to 10 s after a group starts, 5 to 15 s after a catch-up, then every 2 to 2.5 minutes. It also removes what 1.0.x left
  behind: a 1.0.12 cluster's directories started with this give three equal copies, the same as with nats-server.
- **A new leader leads once its log is applied** (raft.go's aflr), found on the way: ours acted as leader when elected. A
  consumer's new leader read its state before the last committed acks were applied and kept those messages pending. This
  holds for every group, the meta group included.
- **A stream updated to interest retention** drops what its consumers acked, or everything when it has none (one server; in
  a cluster the update still gets no answer, R3.3, now listed in not-supported.md).

Kept difference: after CONSUMER.RESET to an earlier sequence the check starts from there. nats-server keeps its check
floor, so by its code a later check may drop messages the consumer has yet to get (read, not reproduced).

Checked on Linux against nats-server: `ackretain.py` (each server's own copy after acks, leader changes, consumer
deletes, a follower down and a leader killed right after acks; three of ours, mixed both ways): 0 of 231 differing, 77 of
174 before in its first form. After a leader kill the last acked message goes once a new leader is elected: at most 9.4
seconds later in 480 more timed kills, and on nats-server alone as well. In 96 of them each ack's confirmation was checked,
and none was missing. (The probe first looked after about 7.5 seconds, less than an election can take, so it differed now
and then; it waits 12 now.)
96 fresh clusters each of this build, 1.0.12 and nats-server all took a first stream at once, so waiting for the log
before leading holds nothing up.
`creset.py` 75, `updates.py` 341, `pullgone.py` 101 and `leadermove.py`: 0 differing; `haassets.py` 81, its two
differences gone when run alone. Draining an R3 work queue of 20,000 messages took 1.9 s (1.2 s on 1.0.12, 0.4 s on
nats-server; one run each, with the tests running beside it). 394 unit tests (3 new), the alloc sweep with 0 failures in
34,042 runs, and CI's 18 conformance suites with 0 differing; CI ran the tests and the suites on macOS too.

1.0.13 is 1.0.12 with this step but for its change of retention, and nothing else (branch `release-1.0.13`, 3a3a41b,
ceesafec v0.95.66). `ackretain.py` with `COUNT=1` (the count of messages, as 1.0.x's `/jsz` lists no streams): 0 of 222
differing, where 1.0.12 differs in 45 of 74; a 1.0.12 cluster's directories end with equal copies; `leadermove.py` 0
differing; `pullgone.py` and `updates.py` as 1.0.12. 240 unit tests, the sweep with 0 failures in 18,292 runs, CI on macOS
and Linux. The same with the published image, but for one case in its second run (and once more in a later run of the
binary): a new consumer's first pull got nothing, and its leader said 0 pending with 10 messages in the stream. 23 more full
runs did not show it (14 of 1.0.13, 9 of 1.0.12). `ackretain_freeze.py` makes the same picture on 1.0.12, this build and
nats-server by stopping the consumer's leader for three seconds, so probably the busy machine did that (not seen happen).

### After 1.0, step 113: the start window, and a young cluster's late first answers (R1.6)

**Monitoring while the server starts.** nats-server opens its monitoring port before anything else and JetStream after it.
Until it accepts clients, `/healthz` is a 500: `{"status":"error","error":"failed to be ready for connections after 1ms:
server"}`, and `/varz` and `/jsz` show JetStream's configuration and limits from the first answer. Ours said
`{"status":"ok"}` while the streams were still being read back, and JetStream as disabled.

- `/healthz` answers that 500 until clients are accepted, with the leaf node, websocket and MQTT listeners named when
  there are any, as they wait too. It reads `details` and `js-server-only`; a boolean that is none is nats-server's 400.
  The system request `HEALTHZ` says the same.
- JetStream's task reports its configuration and limits before it reads the streams (`JsReport.loading`). Statsz carries
  JetStream only after that, since other servers place streams by it.
- Not done: the checks `/healthz` makes in a cluster (the meta leader, streams and consumers that are current), its
  `account`, `stream` and `consumer`, and `leaf-remotes-connected`.

Checked with `startwindow.py` (600,000 messages in 8 streams, the index files removed) against nats-server: the same answers
before and after. The unit test is `healthWhileStarting`.

**A new stream that answers 503 at first.** Not a fault of ours: `young503.py` publishes to a new stream from every
server of a young cluster. Of 48 clusters each, the first acknowledgement came late (0.3 to 0.9 s) in 4 of nats-ceesafe
with nats-server, 1 of nats-ceesafe alone and 1 of nats-server alone. In all of them it came when the last connection of
a route's pool was made, about 1.0 to 1.2 s after the start: a server that dials before the other listens is refused and
tries again after a second, and the account's interest goes over a pool connection that is not there yet. Two such
rounds make the two seconds seen in step 104.

### After 1.0, step 114: nothing JetStream is sent is lost without a word

**The bug, in every 1.0.x.** The router hands work to JetStream's task through a channel of 4,096 entries, and dropped
what it had no room for, with no log line and no answer: published messages, acknowledgements, API requests, account
settings after a claims update, and by the code Raft's messages between servers. Found while preparing step 113's probe:
of 80,000 messages of 200 bytes published to a file stream without waiting for their acknowledgements, 1.0.13 and `main`
stored about 6,700, nats-server all. A publisher that waits for its acknowledgements never got there.

**Now** (`js_queue.cee`) the router keeps, in order, what the channel does not take, and JetStream's task says when it has
taken some (`Cmd.JsRoom`; the router never waits for it, since that task waits for the router at times). The limits are
nats-server's:

- A stream's messages (queueInbound): 100,000 or 128 MB not handled yet. Over that, the warning
  `Dropping messages due to excessive stream ingest rate on ...`, and with a reply subject the 429 answer (10167).
- API requests (apiDispatch): 10,000, the information requests counted apart; the one that reaches it has all that
  wait dropped, with the warning and the `API.LIMIT_REACHED` advisory.
- Acknowledgements, pull requests, settings and Raft's messages are never dropped. Raft's go before the rest that waits.

**A turn for the others.** The server's tasks share a thread, and JetStream's task did not give way while its channel
had work: with 4,000 slow requests (`STREAM.INFO` with a subject filter over 60,000 subjects) from a client, its PING was
answered after 6.4 s. After ten milliseconds of work the other tasks now have a turn (`giveTurn`): 0.3 s. A turn after each
millisecond let quick requests in faster than JetStream answers them, so that 60,000 at once reached the limit, which they
do not on nats-server.

Not done: `max_buffered_msgs`, `max_buffered_size`, `request_queue_limit` and `info_queue_limit` stay refused (R3.6).

Checked on Linux, against nats-server:

- `queuefull.py`: 80,000 messages at once (file and memory, one stream and eight, with and without replies) and 4,000 of
  60,000 bytes are all stored, as on nats-server. Of 600,000 at once, both store a part, refuse the rest with the same 429
  and write the same warning; nats-server stores about 400,000 and this server 105,000, as it is slower.
- `queuefull_cluster.py`: 160,000 at once into eight streams of three replicas, on clusters of nats-server, of this server
  and mixed: all stored, the copies the same, no leader lost.
- 14,000 slow `STREAM.INFO` requests at once: 4,000 answers on both, with the same warning. The advisory was not
  compared.
- One publisher with 1,000 or 3,000 messages in flight: about 4% fewer messages a second than step 113's build. Seen on the
  way: `main` is about 30% slower than 1.0.13 there (1,000 in flight: 193,000 against 265,000 a second); step 115.
- `ackretain.py` 0 differing, `updates.py` 341 of 341, `leadermove.py` 0 differing, `pullgone.py` 101 of 101 in three runs (one
  case differed once before, a 404 for a 408, with other probes running).
- 400 unit tests with the allocation sweep: 34,428 runs, 0 failures. The 18 conformance suites: 0 differing.

1.0.14 is 1.0.13 with this step and nothing else (branch `release-1.0.14`, 9106540, ceesafec v0.95.66); the router has no log
there, so JetStream's task writes its warnings. The turns belong to the fix: without them the longer queue kept every
other client waiting for 20 s behind 14,000 slow requests. `queuefull.py`, `queuefull_cluster.py` (CCC, CNN, NCC), `apilim.py`,
`ackretain.py` (`COUNT=1`) and `leadermove.py` as `main`, with the published image too; `pullgone.py` as 1.0.13, but for one case
that differed once and not in 8 more runs. One publisher with 1,000 in flight: 256,000 messages a second, 1.0.13 280,000. 245
unit tests, the sweep with 0 failures in 18,492 runs, CI on macOS and Linux.

### After 1.0, step 115: the time `main` lost for each message since 1.0

`main` published about 30% slower than 1.0.x. The compiler is not the cause: 1.0.14's source built with v0.95.91 is about 5%
slower than with v0.95.66. Profiles of both servers showed the time spread over the router's loop, and its cause: `Cmd`, what the
readers, the router and JetStream send each other, had grown from 568 to 912 bytes with the steps since 1.0. A message needs 96
to 144 of them, but each push, swap, pop and match moves the size of the largest variant.

- **`Cmd` is 152 bytes:** the large and rare parts (a CONNECT's options, reports, reloads, links' and closed connections'
  details) are in a `Box`.
- **No trace, no work:** `traceBegin` and `traceEnd` looked up and moved a `RouterTrace` for each message; they now return at
  once when none is pending. `withoutRequestInfo` copied each stored message's header; it now copies only one that has the line.
- **An ordinary publish does not go through `handle`** (`plainPublish`): a call of that async function clears its whole frame, which
  had grown from 2,872 to 12,736 bytes. A publish that needs an answer, a check of its subject (`pedantic`) or a refusal still
  does.

The server's CPU time for each message (`cpumsg.py`, Linux, medians of five runs; clients with `pedantic: false`):

| | 1.0.14 | step 114 | step 115 |
|---|---|---|---|
| JetStream, 1,000 in flight, memory | 3.45 µs | 5.10 µs | 3.40 µs |
| the same with a header | 4.10 µs | 6.00 µs | 4.10 µs |
| core NATS, one publisher and one subscriber | 1.15 µs | 1.65 µs | 0.85 µs |

Checked on Linux: 400 unit tests with the allocation sweep (34,411 runs, 0 failures) and the 18 conformance suites with 0
differing. For what the change touches, against nats-server: tracing (`msgtrace.py` 41, `msgtrace_links.py` 70), `latency.py`
39, account reloads (`accreload.py` 28), refused logins and leaf nodes (`autherr.py` 12, `leafperms.py` 96, `leafgone.py`),
`mappings.py` 17, `denysub.py` 35, `varzreload.py` 19, `ackretain.py`, and step 114's floods and clusters: 0 differing.
`sysreqctl.py` differs as before this step: that nats-server's INFO has a `git_commit`.

### After 1.0, step 116: a consumer's checks, and `/healthz`'s parameters (2026-12-25)

A search for what is left against `4d45963` found three checks of a consumer's configuration that this server left out, and more
beside them:

- **Refused as nats-server refuses them:** 10153 (an inactive threshold above the server's limit), 10095, 10108, 10132 and 10135.
  Consumers that an older version accepted are kept over an upgrade.
- **`/healthz` and `$SYS.REQ.SERVER.*.HEALTHZ`** take `js-enabled-only`, `js-server-only`, `js-meta-only`, `account`, `stream`,
  `consumer` and `details`, and answer 404 and 503 as nats-server does (`health.cee`). **In a cluster without a meta leader
  `/healthz` now answers 503**, where it answered 200. What it does not do yet: R3.7.

`healthparams.py`: 585 cases in a cluster, 0 differing. `consumerchecks.py`: 213 cases, 0 differing.

### After 1.0, step 117: nats-server's commits since the pin, and its advisories (2026-12-25, ROADMAP.md R7.1)

Read: the 205 commits of `4d45963..164418744` and the 30 advisories published since 2026-09-01. Most commits are tests, CI,
dependencies and releases. The others, by what they mean here (first the area, then the commits):

| | applies | faster only | waits for something not supported here |
|---|---|---|---|
| Routes, leaf nodes, gateways | `40e1db89b` `c72706016` `be12462d5` `cbea9a159` `52aafab52` `b21ad241c` | `b3390ef94` `9e7d031c7` `7c237eb0e` `4a1d9a82e` `bfffcc8ba` `7c96e2168` | `d1092aa03` `fc4fe38c9` `e7eb9e64c` |
| JetStream and Raft | `3663b6b55` `09192f93d` `0aefde134` `30c8ee3ec` `24b64feca` `0ad52e1f5` `1829a6b7d` `3d5c24fb7` `f9fc00c88` `fec259bfd` `d672918c8` `66b81d87a` `e41b1118d` `4586b5476` `0fee07f9f` `5aa7fa4ef` `70f23706e` `db1a59601` | `77fdfca94` `77e919d61` `fc093c090` `674356a09` `18d7d1c76` `8e09df6c4` `dfa654563` | `6175cbaba` `a3f2120aa` `053ba5e0f` (message schedules) |
| Accounts and logins | `538537448` `83c4e4110` `49777e3bd` `5779f53ed` `e0888c0d4` `33c953cf0` `54a16494c` `4ac7748c7` `223bb853f` `dbd73bd3b` `140f68511` | `0a9c84f47` | `e4b398436` `c0850727a` (post-quantum keys, R7.4) `5255d2b61` `d438580c9` `1bd5cea1b` `09828bdef` `79d889626` `1987f17fa` `5117a0ba4` `f792da531` `14e8294e4` `84ee26564` `4e8bc9622` `c66905461` `a4eeaa9e6` |

These do not apply, since the fault is not in this server: `e0b8409dd` `893d4578e` `b7423c08f` `fe4df977b` `f6654b628` `941347097`
`cfa472d31` `2829f94bf` `d568002fe` `b15e29e83` `646d848e9` `c9092a7d9` `b8746b10e` `2f74b65a2` `6c48cade1` `0ec3ef3a0` `5688336fe`
`deb5959ce` `6ffafd319` `c5ca79acc`, and the rest of the accounts' commits.

**Advisories:** GHSA-h9r4 applies (step 118). GHSA-mf72 (`pinned_certs`), GHSA-8xmc and GHSA-65q4 (OCSP) wait with options that are
refused here. The other 26 do not apply.

### After 1.0, step 118: security faults, and one that lost a stream (2026-12-25)

Found with step 117, each shown on `main` and on **the released 1.0.14**:

- **A leaf node's login could stop the server.** A subject that is not valid (`a..b`, `a.>.b`, `.a`) in a leaf user's JWT permissions
  or, without any JWT, in the `deny_pub` of a leaf's CONNECT ended the router with `out of memory`. Any leaf login was enough, and
  none where the leaf node port has no authentication. An account's `default_permissions` with `a.>.b` did the same. nats-server
  survives all of these. Now such a user's login is refused with the jwt library's text, and an entry that is no subject is left out of a
  list without taking the others with it. `badperms.py`: 1.0.14 stops in 25 of 117 cases, now in none.
- **A leaf's cluster name was written into the routes' protocol as it came**, so a name with line ends wrote lines of its own there.
  Names with white space and the name `_` are refused, on both sides of the connection (`52aafab52`).
- **A message refused to a leaf node left its origin behind**, and later messages published here did not reach that leaf's cluster.
- **A stream or a consumer deleted and made again was lost** when the servers of a cluster were killed and started: the log's old
  removal, read again, removed the new one with its messages. It takes a stream of one replica. A removal is now ignored when what it
  finds was made after it (`3663b6b55`). `recreated.py`: 1.0.14 has 0 of 7 messages after the restart, nats-server and this server 7.

1.0.15 is 1.0.14 with these fixes and nothing else (branch `release-1.0.15`, 8c34d7f, ceesafec v0.95.66), released on 2026-12-25. Not in
it: `SUB foo.>` past `allow: ["foo.*"]` (step 119) and the stream imports (step 120). With 1.0.14, a cluster name with an `RMSG` line in
it delivered a message to another account's client on another server (`injmsg.py`); 1.0.15 refuses it. `leaflogin_image.py` shows both
faults on the published 1.0.14 image and neither on 1.0.15's. 248 unit tests, the sweep with 0 failures in 18,688 runs, CI on macOS and
Linux.

### After 1.0, step 119: nats-server's other fixes since the pin (2026-12-25, ROADMAP.md R7.2)

nats-server at the pin has most of these faults too, so here this server follows its `main`:

- **Permissions:** `SUB foo.>` no longer passes `allow: ["foo.*"]`, and with `deny: ["foo.*"]` it is let in and filtered (`0aefde134`).
- **Links:** a queue message whose member has left goes on to another server's member, marked `-` or `/` for servers of route protocol
  4 (`b21ad241c`); an isolated leaf node hears no other leaf node (`be12462d5`); `leafnode_urls: []` with `no_advertise`, without which
  a leaf of nats-server before 2.15 does not connect (`40e1db89b`); a route's late write counts once (`cbea9a159`).
- **Consumers:** `last_per_subject` passes over messages that are gone; a NAK counts from now, with `backoff` too; many NAKs no longer
  put off redeliveries; a purge keeps the redeliveries of what stays; a filter taken away beside another consumer of a work queue is
  refused (10099); making the same consumer twice is no error; a delivery that reached nobody is made again; stale pending
  messages go from every replica.
- **Streams and Raft:** a purge with `keep` is replayed after a crash; a restore is not called stalled while it stores; a term
  older than the snapshot's is raised; the `$JSC.R` reply names this server's domain.
- **Logins:** an encrypted auth callout answer's signer is checked, and a signing key with a role does not sign answers (`83c4e4110`); a
  JWT that fails is refused at once, where a callout is configured too (`49777e3bd`); any operator's key deletes accounts, and operators may
  share a system account but not name different ones (`538537448`); `-t` writes nothing into the resolver's directory (`5779f53ed`); control characters in
  names that clients give are escaped in log lines.

Left out: `c72706016`, `33c953cf0`'s quotes around every name, `dbd73bd3b` and `140f68511` change only texts, and come when the pin
moves (R7.5). An operator's expiry (`54a16494c`, `4ac7748c7`, `223bb853f`) is R7.6.

`upstream1.py` and `upstream2.py` run each case on the pin, on nats-server's `main` and here. All but one are as on `main`: a push
consumer with `ack_policy: none` whose subscriber leaves in the write that publishes loses that message here each time; on
nats-server it depends on which of its tasks is first.

The conformance suite runs against the pin, so its case of an ephemeral consumer made again with the action `create`, which
`fec259bfd` lets through, now asks for another configuration: both servers answer 10148. The same request again is a unit test
(`anEphemeralConsumersDefaultsAreCompared`).

### After 1.0, step 120: streams take what their account imports (2026-12-25)

A stream whose subjects are those of its account's stream import stored nothing of what came over the import, without a word;
nats-server gives JetStream's own subscriptions the shadows a client's have. Now so does this server, over a reload of the imports
too. In every 1.0.x. `impstream.py`: 15 cases (prefixes, mappings, narrower and wider subjects, clusters, reloads), 0 differing.
### 1.1.0: the release gates

The release build (ceesafec v0.95.91) on the Linux box (x86-64) and macOS (arm64), against nats-server at the port's commit.
RELEASE.md's gates, on both platforms unless a line says otherwise:

| Gate | Result |
|---|---|
| Unit tests with the allocation sweep | 413 tests; 35,273 runs (Linux) and 35,260 (macOS), 0 failures; one test since, 93 runs, 0 failures (macOS) |
| Conformance | 18 suites, 0 differing: ten passes on Linux, one on macOS (`js` with step 119's corrected case) |
| Clients | the nats.go programs, kvcheck (277 lines) and `nsc` (258 lines) the same; the `nats` CLI (298 lines) differs in `nats server list` only |
| Clustered JetStream | kvcheck R3 and R1 in all four mixes: 0 lines differ, but for one publish on macOS (below) |
| Raft, routes, leaf nodes, gateways, MQTT, WebSocket (macOS) | five Raft scenarios with the same logs on all three servers; every mixed layout and probe the same |
| Data across servers | plaintext, ChaCha20 and AES, every writer and reader: the same |
| Refused options | 53 of 53 |
| Crash recovery | 150 kills in plaintext and 150 encrypted on each platform, 0 failures |
| Fuzzing | 40,000 rounds for each decoder, 12 tests, no crash and no hang (before steps 116 to 120, not repeated) |
| Upgrade from 1.0.14, one server | 21 streams and consumers, 3,949 messages, plaintext and both ciphers; up, back and restarted: nothing changed |
| Upgrade from 1.0.14, a cluster under load | each server replaced in turn, back, and again: 0 of about 82,700 acknowledged messages missing |
| Configuration | 2,532 files with every block setting: 70 settings newly taken; 26 values that 1.0.14 took and 1.1.0 refuses, as nats-server does |
| Soak, 24 hours (Linux) | on the final build (2026-12-25 17:41 to 2026-12-26 17:41, box time): two clusters of three, 100 messages a second to R3 streams: 140 kills with a nats-server as the second, 145 with nats-ceesafe alone; about 850,000 messages and keys checked at the end of each, and a sample of 9,300 each hour and after each of five leader changes: 0 failures. Memory stayed at about 1.4 GB a nats-ceesafe server from hour 5, when the streams had reached their limits. The run before steps 116 to 120 had 149 and 144 kills, 0 failures |
| Performance (`perf110.sh`, `r3lead.sh`) | core NATS as 1.0.14 or slightly faster; JetStream publishes 5 to 11% slower: file 142,000 a second (1.0.14 156,000, nats-server 160,000), memory 200,000 (212,000; 267,000), R3 76,000 with the client's server leading the stream (82,000; 107,000) and 59,000 with another (66,000; 98,000). Steps 116 to 120 cost 3 to 6% of it, spread over many functions (`memprof.sh`). Accepted for 1.1.0 |

The gates ran again on 2026-12-25 after steps 116 to 120, but for the fuzzing; the soak ran again on the final build from 2026-12-25 to 2026-12-26. In one kvcheck run of eight on macOS (R1,
`ns,ns,cs`) the first publish to a store just made got "no responders". It is a race that nats-server has too: `createpub.py` makes
a stream of one replica and publishes at once, 2,500 times. With nats-server alone 23 found nobody listening, with this server
holding the stream 7, with this server alone none.

Load from another machine, which the performance gate asks for, was not run: there is no second machine fit for it.

What went wrong in the checking, not in the server: gate scripts that name a binary by its path ran an old build until their
paths were rewritten, and a probe that crashed was compared with the output of an earlier run and passed. The scripts now stop
on a path that is not the build's, clear old outputs first and report a crash. Every result above is from the release build with
fresh output.

### After 1.1.0, step 121: atomic batches on replicated streams (2026-12-27, ROADMAP.md R2.1)

R2 starts with R7.1 again: nats-server had no commit on `main` and no advisory since step 117 read them up to `1644187`.

A stream of several replicas now takes `allow_atomic` (it was refused at create and update, and a replicated stream stored
with it by nats-server answered a batch with 10174). As on nats-server (processJetStreamAtomicBatchMsg, applyStreamEntries,
batchApply):

- **The leader** stages the batch as before, and at the commit checks every message after what it has proposed and not yet
  applied: the expected last sequence counts from `clseq - clfs`, an expected subject sequence is refused for a subject in
  flight, a message id proposed but not applied is `duplicate message id is in process` (10158), and `discard: new` and
  `discard_new_per_subject` count what is in flight. Then all of the batch goes in one append entry (ProposeMulti): each
  message as nats-server's encodeStreamMsgAllowCompressAndBatch writes it, op 16 (batchMsgOp) or 17 for the last
  (batchCommitMsgOp), the id with its length, the place as a uvarint, then the message with its own op (compressed past
  8 KiB). Only the last carries the reply. What the batch adds is in flight until it is applied.
- **Every member** holds a batch's entries as the log gives them, also across append entries, and applies them in order when
  the commit entry comes; the PubAck names the batch and its count. A gap, a batch started again, another entry or an
  empty one in between gives the held batch up and counts its entries as failed (clfs), so sequences stay in step. While a
  batch is held, the applied index stays before its first entry (Processed), so a restart applies it again from the log; a
  replay that starts inside a batch the stream has already skips it (skipBatchIfRecovering).
- **A leader change** drops the batches being staged, without an advisory (unsubscribeToStream's deleteAtomicBatches);
  found by the probe, and true of nats-server's own clusters.

**A fault of the released 1.1.0, found on the way.** Its follower dropped a nats-server leader's batch entries without a word,
and then every later message of the stream failed on its copy, which stopped where the first batch began. It takes a stream of
several replicas with `allow_atomic` that nats-server made, as in a move from nats-server to this server one server at a time
(1.1.0 refuses to make one, also as a peer of a nats-server meta leader). Made leader, 1.1.0 then served the short copy and
gave new messages sequences the other replicas had already used, and the copies stayed apart. `batchloss110.py`: three
nats-servers make the stream and take a batch, s1 is replaced on the same store, two batches and a message more: 1.1.0's copy
has 2 messages of 8, and as leader it stores the next one as sequence 3; on `main` all three have 8, then 9. 1.0.15 does not
load such a stream at all (no copy on that server, the others go on).

1.1.1 is 1.1.0 with this step alone (branch `release-1.1.1`, 83243c1, ceesafec v0.95.91), released on 2026-12-27. Checked: unit
tests and the sweep on macOS and Linux, the 18 suites on Linux and in CI on both, `atomicbatch.py` (`replicas` 120 the same; R1 805,
and 7 that differ only by when one timeout advisory comes), `batchloss110.py` with `REPAIR` (a copy that 1.1.0 left behind, removed
and copied again from the leader, memory and file streams), and the published image's binary on Linux.

Checked: `atomicbatch.py`'s new part `replicas` (an R3 stream with its leader on each server in turn, batches of each kind,
refused ones, every server's own copy from `/jsz`, a follower stopped during a batch, a leader moved while one is staged):
120 cases the same as nats-server's own cluster in clusters of nats-ceesafe alone and mixed both ways. With `REPLICAS=3`
the other parts on R3 streams: basics 204, checks 246, limits 48, all the same; on R1 808 the same, and 4 that differ by
when one timeout advisory comes (ten seconds after its batch, it falls in the step before or after; both servers send
it). `batchkill.py`: an R3 file stream under batches of 1 to 20 messages, a server killed with SIGKILL every 3 to 9
seconds, then every server's copy read as leader: 64 kills in clusters of nats-ceesafe alone and mixed both ways, about
9,000 acknowledged batches, none missing and none broken. A killed leader gives 503 (no responders) until a new one is
elected, on both servers alike (37 and 57 batches here, 105 and 18 on nats-server, with the leader placed the same way).
Unit tests: the batch entry's layout and round trip; 416 on Linux, and the allocation sweep with 0 failures in 35,414 runs.

### After 1.1.0, step 122: fast batch publish (2026-12-27, ROADMAP.md R2.2)

**Step 122: `allow_batched` (fast_batch.cee; stream.go's getFastBatch and processJetStreamFastBatchMsg,
jetstream_batching.go's fastBatch).** No longer refused at create and update. A message whose reply subject is
`<prefix>.<id>.<flow>.<gap mode>.<batch seq>.<operation>.$FI` (or, through a service import, whose Nats-Request-Info
`reply` is) goes through processJetStreamFastBatchMsg's checks in its order (trace-only, sealed, server limits, max
message size, disabled 10205, pattern 10206, id over 64 bytes 10207, unknown batch 10208, 429 10211 past
`max_inflight_per_stream`/`max_inflight_total` with the fast defaults 1000 and 50,000, Nats-Required-Api-Level 10185 and
its header removed), then a ping, the gap check (forward and backward; `ok` goes on past a forward gap), the commit (2)
and the end of batch (3), the first message's flow answer, and the message stored (R1: jsProcess) or proposed (R>1:
jsPropose) as an ordinary message with the batch's reply. jsPubAck and jsPubFail hand a fast batch's outcome back
instead of answering (jsFast, jsFastResult): stored, it is registered (fastBatchRegisterSequences: flow control by
checkFlowControl, the commit's PubAck with the batch and its count once the last message is stored, also after
skipped duplicates); refused, fastBatchMsgFailed (the first message without gaps answered as a publish is; else
{"type":"err"} and the batch goes on or commits). A message id in process (10158) is errMsgIdDuplicate there, a
duplicate, skipped without an answer. Every member of a replicated stream registers what it applies (the reply says
it is a batch's); a new leader resets each batch and sends the publisher a flow message (setLeader's fastBatchReset).
A batch goes without a word after `timeout` with no message (default 10 s), when the stream stops taking fast
batches, and with its stream. jsProcess now removes Nats-Request-Info itself (the fast batch's header arrives as
published, with it).

That also fixes a fault of every released 1.x in mixed clusters: a nats-server leader proposes a message that came
through a service import with `share` with its Nats-Request-Info, and nats-server removes it when it stores the
message; nats-ceesafe stored it. Its copy of such a message differed from the others in bytes (and so, under
`max_bytes`, in what the limits remove), and kept the requester's client information. `reqinfo.py`: an R3 stream
capturing an imported service, a request with each server leading, each copy read as leader: 1.1.1 keeps the header on
nats-ceesafe's copies of the messages a nats-server led (5 differences in nsc and csc), the new build 22 the same.
1.1.2 is 1.1.1 with this fix alone (branch `release-1.1.2`, eacad73), released on 2026-12-27: unit tests, the sweep and the
18 suites on Linux, CI on both, `reqinfo.py` 22 the same, and the published image's binary.

Checked: `fastbatch.py` (new) against nats-server: on one server 91 cases the same; in clusters of nats-ceesafe alone
and mixed both ways, R1 streams 255 and R3 streams 258 the same, `replicas` (an R3 stream with its leader on each
server in turn, gaps, errors, duplicates, pings, every copy, the leader moved during a batch) 90 the same, `limits`
(two batches per stream at most, a 3 s timeout) 20 the same. On the way the probe needed: a moment after creating a
no-ack stream in a cluster (nats-server's leader listened later), the new leader's flow messages sorted (nats-server
sends them in a Go map's order), and pauses where a replicated store races the next message (both orders happen on
both servers). `atomicbatch.py` again: R1 808 the same, 4 by the timeout advisory's timing as before; `replicas` 120
the same. Unit tests: the reply's parsing (taken apart, off the pattern, other replies, an import's), 419 on macOS.

### After 1.1.0, step 123: message counters (2026-12-27, ROADMAP.md R2.3)

**Step 123: `allow_msg_counter` (counter.cee; stream.go's getMessageIncr, CounterValue and CounterSources,
processJetStreamMsg's counter part, jetstream_batching.go's checkMsgHeadersPreClusteredProposal).** No longer refused
at create and update (the configuration rules were there: discard new, TTLs, schedules, limits retention, mirrors, no
change by an update). A Nats-Incr is checked where nats-server checks it (invalid 10171 before disabled 10168, a body
10170, a roll-up or an expected header 10171; a sourced message is not checked but for being a number), a missing one
10169 after the other header checks, and the increment is added to the subject's last value: big.Int arithmetic on
decimal text (bigScan keeps what leads a text that is no number, as SetString leaves it), the body `{"val":"N"}`,
encoding/json's reading of the stored value ("val" in any case, null) and of Nats-Counter-Sources, written back as a
Go map (keys in order). A sourced message adds its origin's value less the one last seen from that origin's subject
(the fifth field of Nats-Stream-Source), its Nats-Incr set to that difference (setHeader: in place, or at the end).
The new value is checked against `max_msg_size` and the server's `max_payload` (10054). On one server in jsProcess;
on a replicated stream's leader in jsPropose (split at the step: jsProposeChecked), with the totals it has proposed
and not yet applied (clusteredCounterTotal: one per subject, settled as applied, forgotten at a leader change); in an
atomic batch in jsBatchCheck, on the batch's staged totals, the messages stored or proposed as the step made them.
A counter stream's PubAck carries "val" (not a batch's, not a duplicate's).

That also fixes a fault of every released version: a replicated stream's leader kept what it had in flight under the
subject the stream stores (after its `subject_transform`) and settled it under the published subject, so with a
transform it was never settled. With nats-ceesafe leading, every publish with Nats-Expected-Last-Subject-Sequence after
the first was refused (10164), and `discard: new` limits were reached early. `inflightmap.py` (new): an R3 stream with
a transform, the leader on each server: 1.1.2 18 differences in csc and nsc, the new build 45 the same.
1.1.3 is 1.1.2 with this fix alone (branch `release-1.1.3`, 90396b3), released on 2026-12-28: unit tests, the sweep and
the 18 suites on Linux, CI on both, `inflightmap.py` 45 the same, and the published image's binary.

Checked: `counter.py` (new) against nats-server: one server 61 the same; clusters of nats-ceesafe alone and mixed both
ways, R1 streams 202 + 101 and R3 streams (also `replicas`: the leader on each server, 22 increments in flight, a
batch, every copy) 303 the same. The probe leaves out the token that ends Nats-Stream-Source (random), and sorts what
two sources bring (they interleave as they come, on both servers). Unit tests: the increment checks, the arithmetic,
the value's and the sources' JSON, setHeader.

### After 1.1.0, step 124: message schedules (ROADMAP.md R2.4)

In parts: 124a Go's time as schedules use it, 124b schedules on one server, 124c on replicated streams.

**Step 124a: Go's time (gotime.cee; 2026-12-28).** time.Parse with RFC3339/RFC3339Nano as Go's general parser takes
them (an hour of one digit, a comma before the fraction, offsets up to 24:60, the day checked against the month,
UnixNano wrapping outside its years), Format with RFC3339Nano, a wall clock time in a zone (Date's normalization and
its choice in a gap or an overlap, with zoneinfo.cee's zones), and nats-server's cron.go (getField, getRange with
names, steps and the star bit, dayMatches, the five-year limit) and parseMsgSchedule (@at, @every of a second at
least, the predefined names, zones refused for @at and @every, a repeating schedule that would have fired already
fires once from now). Not used yet.

Checked: unit tests, and 12,225 vectors that nats-server's own cron.go and Go's time computed (`tools/release/gotime`:
61 patterns, ten zones among them New York, London, Lord Howe and Chatham, timestamps at their changes, two `now`s; and
25 RFC 3339 texts): all the same (the test reads the file NATS_GOTIME_VECTORS names). The vectors print a one-off
@at's time with the offset it was given, which nats-server never writes (its Nats-Schedule-Next is "purge"); only its
time is compared.

**Steps 124b and 124c: schedules on one server and on replicated streams (schedules.cee; 2026-12-28).** The
publish checks of processJetStreamMsg and checkMsgHeadersPreClusteredProposal, shared by the single, clustered and
atomic batch paths (in their order: disabled 10188, pattern 10189, zone 10223, TTL 10191, rollups 10192, TTL disabled
10166, target 10190, source 10203, scheduler 10212 with what is in flight; a schedule stored with Nats-Rollup: sub);
the stores' trackMsgSchedule on every store path (publish, replicated apply, catch-up, restore); recovery that
applies every message of a file stream (6175cba), a memory stream turning schedules on taking those it holds; the
timer of resetTimer (a quarter of a second at least, an earlier deadline kept); getScheduledMessages with main's
fixes (the subject's last message holds the schedule, any other message replaces it: a3f2120; a load error keeps it:
053ba5e); the fired message's headers; the purge of a one-off; a replicated stream's leader proposes, its followers
keep the schedule in flight until the message is applied, a leader change clears that. Time zones: the JetStream task
may not read files, so the system's zones are read once with Async.blocking, the first time a stream has schedules
(a kept difference in site/reference/differences.md). Two older differences fixed on the way: Nats-Rollup is
lowercased (getRollup: `SUB` rolls up), and a sourced or replicated message's rollup purges only where the stream
allows roll-ups and purges (allowRollupPurge).

Checked: unit tests (schedule_tests.cee), and `tools/release/schedule.py` against nats-server's main branch
(tools/bin/nats-server-main, built from origin/main 164418744, which has the three fixes): config, every check on
memory and file streams with and without the setting, firing (@at past and future, @every with a TTL and a rollup,
cron in Asia/Kolkata, sources, a missing source, replaced, deleted and purged schedules, a schedule replaced by
another's message), a restart of a file stream with @every, @at and a zoned cron, atomic batches: 1456 same on a
single server and in clusters of three (all ours, and mixed both ways), 1092 with REPLICAS=3. Against the pinned
nats-server the replaced-by-another case differs, as a3f2120 says. In a cluster a stream takes messages a moment
after it is made, on both servers; the probe waits for that (ready()). On the Linux box, with the pinned compiler's
build: 1472 same, 0 differ, then 1466 and 6 differ, then the firing part 5 times, one with 2 differ. Every difference
was nats-server's, never ours: under load, its memory stream's `@every 1s` with a TTL and a rollup sometimes fires
nothing within 3.6 s, also in a cluster of nats-server alone (cs).

### After 1.1.0, step 125: roll-ups that come from a source (2026-12-28, 1.1.4)

A replicated stream's leader refused a sourced message's `Nats-Rollup` with `rollup not permitted` (10111) when the
stream does not allow roll-ups, so the source stopped at that message; nats-server checks the permission only for
messages that are not sourced (checkMsgHeadersPreClusteredProposal), and the stream then stores the message without
purging (allowRollupPurge, step 124). A stream of one replica was already right. 1.1.4 is 1.1.3 with this fix and
step 124's two roll-up fixes (`Nats-Rollup` in any case, roll-ups purge only where allowed).

Checked: `tools/release/rollup114.py` (every case of the value, in a publish and in atomic batches; a source into
streams with and without `allow_rollup_hdrs`, memory and file): 232 same on a single server and in clusters of three,
174 with REPLICAS=3. 1.1.3: 115 and 80 differ.
1.1.4 (branch `release-1.1.4`, c34c074) was released on 2026-12-28: unit tests, the sweep and the 18 suites on Linux,
CI on both, `rollup114.py` and `atomicbatch.py` the same, and the published image's binary (232 and 174 the same).

## Later phases

2. **Security and operations:** accounts with imports and exports, JWT, nkeys, TLS, the full monitoring endpoints,
   config reload, system events. These reuse the `accounts`, `auth`, `tls`, `events`, `monitor` and
   `config/reload` units.
3. **Clustering:** routes, then leaf nodes, then gateways, reusing the `routes`, `leafnodes` and `gateways` units.
   They are checked with mixed clusters, a nats-ceesafe node joined to nats-server nodes, since the route protocol
   is shared.
4. **Storage, Raft and JetStream:** memstore, filestore (block files, indexes, compaction, encryption), Raft, then
   streams and consumers, then the JetStream API and clustering. This is about 60% of nats-server. Mixed clusters
   are the only safe way to check Raft and JetStream clustering, because the JetStream wire behaviour is
   observable but its internals are large.
5. **MQTT and WebSocket**, reusing the 43 `mqtt` and `websocket` units.

Dates are estimated after phase 0 and again after phase 1, from the measured pace.

## Layout (as it grows)

```text
modules/            the 404 units as ported (reference, regression tests)
nats_core/          library package: the server (config, parser, sublist, client, server, auth, monitor)
nats-ceesafe/       executable package: CLI flags, signals, runs nats_core
conformance/        executable package: raw-protocol differential suite and the start of a client library
spikes/             phase-0 experiments, deleted or folded in once answered
```
