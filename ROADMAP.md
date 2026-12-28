# Roadmap: what is left for parity with nats-server

Written 2026-12-22, after step 104 of [PLAN.md](PLAN.md) (`main` at 2bce754; the last release was 1.0.8). It orders
the remaining work. PLAN.md stays the record of each step and what was run to check it;
[not-supported.md](site/reference/not-supported.md) stays the user's list of gaps.

## How the list was made

- The gaps in `not-supported.md`, `differences.md`, RELEASE.md and PLAN.md's "still open" and "not done" notes.
- Each of the 422 configuration keys that nats-server's main block parsers in `opts.go` take, given to both servers with
  `-t`, and most of the command-line flags the same way. This found gaps no document names (R1.3).
- nats-server's JetStream error codes, message types, headers, monitoring paths and `/varz` fields, searched for in the
  sources here. A text search shows that something is missing, not that what is there behaves the same.
- The commits on nats-server's `main` since the one this port follows.

**Parity with what.** The port follows nats-server commit `4d45963` (2026-11-26), a development version of 2.16.0.
No 2.16.0 has been released: the newest releases are 2.15.4 and 2.14.11. On 2026-12-25 `main` was 205 commits further
on. So there are two targets: the gaps against the pinned commit (R1 to R6), and the moving `main` (R7).

**Sizes** are in PLAN.md steps, and are judgements, not measurements: S is one step, M two or three, L four or more.

## Order

| Milestone | Holds | Release |
|---|---|---|
| R1 | Safety, and options that are accepted but do nothing | 1.0.9 (R1.1), 1.0.10 (parts of R1.2), then 1.1.0 from `main` (released 2026-12-27) |
| R2 | The JetStream features that are still refused | 1.2.0 |
| R3 | Clustered JetStream: the rest | 1.3.0 |
| R4 | Security: resolvers, TLS, OCSP | 1.4.0 |
| R5 | Operations: reload, monitoring, logs, MQTT, WebSocket | with 1.2.0 to 1.4.0, as steps between larger ones |
| R6 | Storage and routing: the disk-backed file store, more than one router task | 2.0.0 |
| R7 | Following nats-server to 2.16.0 | R7.1 and R7.2 done before 1.1.0; the rest before parity with 2.16.0 is claimed |

1.0.x has had fixes only, so steps 38 to 104 have not been in a release. 1.1.0 needs nothing from R2: it is `main`
with R1 done and the release gates passed.

## R1: safety first

Done when no accepted option is without its effect unless the start says so, and the documents list every gap known.

| # | Work | Why now | Size |
|---|---|---|---|
| R1.1 | **Done** (step 105, and 1.0.9): claims updates follow nats-server's later rules (`cd876be`, `e9da75b`, `5385374`) for the full and MEMORY resolvers | A fix nats-server made after the pinned commit | S |
| R1.2 | **Done** (steps 106 to 108; the stop, the Raft files and a refusal of `sync: always` also in 1.0.10): `sync` and `sync_interval`, Raft votes, peers and snapshots always synced, and JetStream stops when its store cannot be written instead of acknowledging what is lost | nats-server syncs in the background by default | M |
| R1.3 | **Done** (steps 109 and 110; its two security fixes also in 1.0.11), but for `--signal`: the gaps no document named (below) | The documents are what users decide by | S |
| R1.4 | **Done** (step 111), with the gaps of NATS clients' and leaf nodes' deny lists found on the way: MQTT: a user's `subscribe` deny list applied to deliveries and to retained messages | A permission that is not enforced | S |
| R1.5 | **Done** (step 112): interest and work-queue retention for replicated consumers (processReplicatedAck): a message goes from every replica once the ack is committed, not at once from the consumer leader's copy alone | The replicas differed after every ack, and a new consumer could get finished work again | M |
| R1.6 | **Done (step 113).** The two observations of step 104: a new stream in a young mixed cluster that answers 503 for about two seconds (nats-server's own clusters do it too), and `/healthz`, `/varz` and `/jsz` while the server starts. The checks `/healthz` makes in a cluster are still missing | | S |
| R1.7 | **Done (step 114).** Found on the way: JetStream's work dropped without a word when more than 4,096 pieces waited, in every 1.0.x; now nats-server's limits, warnings and 429 answers | | S |
| R1.8 | **Done (step 115).** `main` was about 30% slower than 1.0.x with each message: a command type and an async frame that had grown; now as 1.0.14, and faster for core NATS | | S |

**R1.3, found by the probe.** The first two groups are done, except `--signal`, which needs a call in CeeSafe to signal
another process. The last two are listed as not supported. Found on the way: `/connz` leaves out a client's TLS fields
(`tls_version`, `tls_cipher_suite`, `tls_peer_certs`, `tls_first`); they go with R4.2.

- **Other names of options that work:** `logfile_size_limit`, `logfile_max_num`, `pidfile`, top-level `store_dir` and
  `storedir`, `authorization` for a user's `permissions`; one dash before a long flag (`-port`, `-addr`, `-user`).
- **Options to carry out:** `max_subscription_tokens` (`max_sub_tokens`), `no_fast_producer_stall`,
  `server_metadata`, `trace_headers`, `allow_non_tls`; the flags `--signal` (`-sl`), `--logtime_utc`,
  `--no_advertise`, `--connect_retries`, `-h` and `--help_tls`.
- **Belonging to later work:** `default_js_domain` (R3), `resolver_tls`, `resolver_pinned_accounts` and `ocsp_cache`
  (R4), `disable_sublist_cache` (R6), `feature_flags` (R7).
- **Proposed to stay out:** `prof_port`, `prof_block_rate`, `--profile` (see the end).

## R2: the JetStream features still refused

Done when nats.go's calls for each feature give the same results against both servers, on one server and in mixed
clusters of three. In this order, because the later ones use the earlier:

| # | Work | Needs | Size |
|---|---|---|---|
| R2.1 | **Done (step 121).** `allow_atomic` with replicas: a batch's Raft entries, applied whole or not at all (batchMsgOp, batchCommitMsgOp) | step 104 | M |
| R2.2 | **Done (step 122).** `allow_batched`: fast batch publish, its flow control replies and errors | R2.1 | M |
| R2.3 | **Done (step 123).** `allow_msg_counter`: counters, and their totals through sources (`Nats-Counter-Sources`) | | M |
| R2.4 | **Done (step 124).** `allow_msg_schedules`: `@at`, `@every` and cron, time zones, targets, sources, rollups, recovery | the zone names of step 67 (`zoneinfo.cee`) | L |
| R2.5 | The `flow_control` ack policy | | M |
| R2.6 | `consumer` in a stream's sources and mirror | R2.5: nats-server requires that ack policy there | M |
| R2.7 | `api_lvl` in INFO, and the advisories for the API limit, out of storage and the domain's leader | | S |

R2.4 includes nats-server's schedule fixes made after the pinned commit (`a3f2120`, `053ba5e`, `6175cba`).

## R3: clustered JetStream, the rest

Done when a stream can be moved between clusters while it is written to, with the same steps and errors as on
nats-server, and mixed clusters pass the 24-hour soak with moves in it.

| # | Work | Size |
|---|---|---|
| R3.1 | Quorum lost advisories; streams and consumers whose peers are all gone shown as offline at once | S |
| R3.2 | Proposals in flight counted in all the meta leader's checks; a consumer's assignment sent again until it is seen; a failed clustered restore reported | M |
| R3.3 | Stream moves (a changed placement), `CANCEL_MOVE`, the account's move requests, and a change of retention | L |
| R3.4 | A group reset after three failed catch-ups; ephemeral consumers that lose every peer; a removed meta leader hands over first | M |
| R3.5 | JetStream over a leaf node: observer mode, `extension_hint`, `default_js_domain`, `jetstream_cluster_migrate` | L |
| R3.6 | The limits and tuning: `max_outstanding_catchup`, `max_buffered_size`, `max_buffered_msgs`, `request_queue_limit`, `info_queue_limit`, `meta_compact*`, `cluster_traffic` | M |
| R3.7 | `/healthz`'s checks of each stream and consumer: read back at the start, and current with its leader (the parameters are done, step 116) | S |
| R3.8 | `$JS.API.ACCOUNT.PURGE.<account>`, found on 2026-12-25; `CANCEL_MOVE`'s answer on a single server | S |

## R4: security

Done when each option below is carried out or on the list at the end, and an `nsc` deployment made for nats-server with
a URL or cache resolver starts here unchanged. ceetls has none of the parts marked **ceetls** as far as a search of its
sources shows; they go to the ceetls session first.

| # | Work | Needs | Size |
|---|---|---|---|
| R4.1 | Resolvers: fetch an unknown account from other servers, exchange JWTs at `interval`, `type: cache` and `ttl`, `URL(...)` with `resolver_tls`, `resolver_pinned_accounts` | | L |
| R4.2 | TLS on the listeners: `pinned_certs`, `verify: optional`, `insecure`, `connection_rate_limit`; `verify_and_map` for leaf nodes, routes, gateways, WebSocket and MQTT; `tls` for one remote gateway; the leaf nodes' `min_version` | | M |
| R4.3 | `cipher_suites`, `curve_preferences`, several `certs` | ceetls, for choosing by configuration | M |
| R4.4 | Service imports chained beyond one hop; `/accountz`'s `responses`; the `leaf` limit counted across a cluster | | M |
| R4.5 | `trusted_keys` with accounts or `auth_callout` in the configuration | | S |
| R4.6 | OCSP: stapling, `ocsp_peer`, `ocsp_cache`, their events, `verify_cert_and_check_known_urls` | **ceetls** | L |

## R5: operations

Independent of each other; good steps between the large ones.

| # | Work | Size |
|---|---|---|
| R5.1 | Reload of `cluster`, `gateway`, `leafnodes`, `jetstream` and the rest, where nats-server's reload takes the change; `debug` and `trace` for open connections | L |
| R5.2 | `/accstatz`, and the options of `CONNZ` requests in the system account | S |
| R5.3 | The process's memory and CPU in `/varz` and statsz; the memory size on macOS. A search of std found nothing for them: ask the CeeSafe session | S |
| R5.4 | Debug and trace lines for routes, gateways and leaf nodes; the reason for a refused JWT login | M |
| R5.5 | MQTT: connection lines and packet tracing, the flappers' jail, `js_domain`, Sparkplug B | M |
| R5.6 | WebSocket: `X-Forwarded-For`, close frames for slow consumers and leaf nodes | S |
| R5.7 | `max_payload` above 64 MiB | S |

## R6: storage and routing

These change the architecture and were put after 1.0 by the owner (2026-12-09). They add no protocol behaviour, but
decide how large a deployment can be.

| # | Work | Today | Size |
|---|---|---|---|
| R6.1 | A file store that reads from disk, with a bounded cache. `max_concurrent_io` and `persist_mode: async` come with it | Every message of a file stream is also in memory: 79 MB for 200,000 messages of 128 bytes, against 43 MB | L |
| R6.2 | The subject match cache, with `disable_sublist_cache` and `/subsz`'s figures | One publisher to one subscriber: 0.71M deliveries a second against 1.41M | M |
| R6.3 | More than one router task, or matching in the readers | Six client processes: 2.56M deliveries a second against 4.05M | L |

R6.2 comes before R6.3, whose measurements it changes. The figures are the 1.0 measurements; take them again before
starting.

## R7: following nats-server

| # | Work | Size |
|---|---|---|
| R7.1 | **Read the commits since `4d45963`** and sort them: applies here, does not apply, or waits. Read nats-server's security advisories with them. **Done up to `1644187`** on 2026-12-25 (PLAN.md step 117); at the start of R2, on 2026-12-27, nats-server had no commit or advisory since | S |
| R7.2 | The fixes that apply, each with a case that shows it. **Done** for that list (PLAN.md steps 118 and 119), but for R7.6 and changes of texts only | M |
| R7.3 | `feature_flags` (`js_ack_fc_v2`, `js_api_reply_v2`, `js_snapshot_sources`), which matter when servers of different versions share a cluster | M |
| R7.4 | Post-quantum authentication (ML-DSA and X-Wing nkeys and JWTs, `allowed_algorithms`), new after the pinned commit. ceetls has neither ML-DSA nor ML-KEM | L |
| R7.5 | Move the pin to 2.16.0 when it is released; run every gate against it. With it the changed texts: `c72706016`, the quotes of `33c953cf0`, `dbd73bd3b`, `140f68511` | M |
| R7.6 | An operator JWT's expiry: at the start, on a reload (`54a16494c`, `4ac7748c7`), and `/healthz`'s check of the operators (`223bb853f`) | S |

Repeat R7.1 at the start of each milestone, so the distance does not grow unseen.

## Proposed to stay out

Refused at start and documented, unless the owner decides otherwise:

- **Go's own tools:** `/stacksz`, `/debug/vars`, `PROFILEZ`, `EXPVARZ`, `IPQUEUESZ` and `/ipqueuesz`, `prof_port`,
  `prof_block_rate`, `--profile`. They describe a Go process.
- **Windows:** `cert_store`, `cert_match` and the options with them. nats-ceesafe is not built for Windows.
- **`jetstream { tpm }`:** no gap for the platforms shipped has been reported.
- **The kept differences** in `differences.md`: wording from Go's libraries, list orders that Go varies, line timing.

## Every milestone's gate

RELEASE.md's gates, and for each step: a probe that runs the same session against both servers, the unit tests with
the alloc sweep, the conformance suites, `refuse.py` with the finished option taken out, and `not-supported.md` changed
in the same commit. The key probe behind this roadmap should become a gate too: it would have found R1.3 earlier.

## Decisions for the owner

1. **1.1.0 soon**, after R1, rather than holding `main` until R2 is done. Decided: 1.1.0 was released on 2026-12-27.
2. **R6.1 earlier?** If users have large file streams, it should come before R3.
3. **R7.4, post-quantum authentication:** follow it for 2.16.0, or list it as not supported.
4. **The list of what stays out.**
