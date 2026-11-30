# nats-server CeeSafe port: what is ported, what remains

Measured on 2026-11-30 against `~/dev/nats-server`. The tree measured is the working tree: commit `dc94e4217` (wave
BX) plus wave BY, which is in progress and not committed (6 units). Upstream is `4d4596372`, the last upstream
commit before the port began. This measures the cgo port that was stopped on 2026-11-30; it is kept as the record of what the units cover.

## Summary

| | Go lines (non-test) | Share |
|---|---:|---:|
| Upstream nats-server | 155,335 | 100% |
| **Ported** | **12,332** | **7.9%** |
| **Remaining** | **143,003** | **92.1%** |
| of which core server code | 135,068 | 87.0% |
| of which generated (`jetstream_errors_generated.go`, `errors_gen.go`) | 3,756 | 2.4% |
| of which platform-specific (Windows cert store, `pse`, `sysmem`, `tpm`, ...) | 3,228 | 2.1% |
| of which test support (`test/`, `internal/testhelper`, `antithesis`) | 951 | 0.6% |

The **ported** count has two parts:
- **8,288 lines** were deleted from the Go sources since upstream: the Go code a cutover replaced with a call into
  CeeSafe.
- **4,044 lines** are files ported whole, whose Go is still the version in use: `conf/lex.go`, `server/gsl/gsl.go`,
  `server/stree/stree.go`, `server/avl/seqset.go`, `server/thw/thw.go`, `internal/ldap/dn.go` and `server/cron.go`.

The cutovers also added 2,804 lines of glue to the Go sources (calls and comments). Those don't count as ported.

| Port measure | Count |
|---|---:|
| Units (`ceesafe/<unit>/` with metadata) | 404 (398 committed + 6 in wave BY) |
| CeeSafe lines in the ports | ~59,000 |
| Live cgo cutover files (`server/*_ceesafe_cgo.go`) | 387 |
| Upstream functions wholly replaced (body moved to a fallback, or now delegating to CeeSafe) | 269 of 4,502 (6.0%) |

### Correction to the first version of this file

The first version said about 18% of Go functions were cut over, and that `opts.go` was "79 of 89 functions" done.
That was wrong. Those counts were the functions in the `*_go_fallback.go` files, and most of them are new helpers
the cutovers carved out of fragments of large Go functions, not upstream functions. Measured against upstream:
- 269 of 4,502 functions (6.0%) are wholly replaced.
- Of `opts.go`, 688 of 6,863 lines are replaced (10%). Its 61 fallback files hold 1,733 lines, mostly small
  fragments wrapped in new functions.

## Remaining, by Go file (core files with at least 200 lines left)

| Go file | Lines | Ported | Remaining | Left |
|---|---:|---:|---:|---:|
| `server/jetstream_cluster.go` | 15,257 | 329 | 14,928 | 98% |
| `server/filestore.go` | 15,378 | 540 | 14,838 | 96% |
| `server/stream.go` | 9,882 | 541 | 9,341 | 95% |
| `server/consumer.go` | 7,524 | 368 | 7,156 | 95% |
| `server/client.go` | 7,401 | 779 | 6,622 | 89% |
| `server/raft.go` | 6,689 | 363 | 6,326 | 95% |
| `server/opts.go` | 6,863 | 688 | 6,175 | 90% |
| `server/mqtt.go` | 6,916 | 853 | 6,063 | 88% |
| `server/jetstream_api.go` | 6,052 | 96 | 5,956 | 98% |
| `server/accounts.go` | 5,055 | 142 | 4,913 | 97% |
| `server/server.go` | 4,903 | 191 | 4,712 | 96% |
| `server/monitor.go` | 4,457 | 229 | 4,228 | 95% |
| `server/leafnode.go` | 4,008 | 356 | 3,652 | 91% |
| `server/events.go` | 3,423 | 129 | 3,294 | 96% |
| `server/gateway.go` | 3,416 | 148 | 3,268 | 96% |
| `server/memstore.go` | 3,177 | 33 | 3,144 | 99% |
| `server/reload.go` | 3,133 | 15 | 3,118 | 100% |
| `server/jetstream.go` | 3,108 | 119 | 2,989 | 96% |
| `server/route.go` | 3,390 | 428 | 2,962 | 87% |
| `server/auth.go` | 1,863 | 98 | 1,765 | 95% |
| `server/sublist.go` | 1,830 | 188 | 1,642 | 90% |
| `server/websocket.go` | 1,687 | 305 | 1,382 | 82% |
| `server/parser.go` | 1,342 | 4 | 1,338 | 100% |
| `server/jetstream_batching.go` | 1,156 | 28 | 1,128 | 98% |
| `server/ocsp.go` | 999 | 32 | 967 | 97% |
| `server/msgtrace.go` | 903 | 62 | 841 | 93% |
| `server/dirstore.go` | 857 | 32 | 825 | 96% |
| `server/subject_transform.go` | 911 | 192 | 719 | 79% |
| `server/ocsp_responsecache.go` | 636 | 17 | 619 | 97% |
| `server/store.go` | 919 | 302 | 617 | 67% |
| `server/stream_backup.go` | 595 | 14 | 581 | 98% |
| `server/auth_callout.go` | 565 | 29 | 536 | 95% |
| `conf/parse.go` | 514 | 0 | 514 | 100% |
| `server/errors.go` | 420 | 7 | 413 | 98% |
| `logger/log.go` | 405 | 0 | 405 | 100% |
| `server/jetstream_events.go` | 383 | 0 | 383 | 100% |
| `server/ocsp_peer.go` | 405 | 22 | 383 | 95% |
| `server/client_proxyproto.go` | 415 | 48 | 367 | 88% |
| `server/archive/archive.go` | 356 | 0 | 356 | 100% |
| `server/ipqueue.go` | 334 | 0 | 334 | 100% |
| `server/scheduler.go` | 383 | 52 | 331 | 86% |
| `server/certidp/certidp.go` | 312 | 0 | 312 | 100% |
| `server/log.go` | 298 | 0 | 298 | 100% |
| `server/jetstream_versioning.go` | 310 | 20 | 290 | 94% |
| `internal/ocsp/ocsp.go` | 276 | 0 | 276 | 100% |
| `server/const.go` | 251 | 0 | 251 | 100% |
| `server/jwt.go` | 275 | 36 | 239 | 87% |
| `server/util.go` | 416 | 203 | 213 | 51% |
| `server/monitor_sort_opts.go` | 217 | 9 | 208 | 96% |

The most advanced files are `util.go` (51% left), `store.go` (67%), `subject_transform.go` (79%) and
`websocket.go` (82%). In the eight largest files, which hold 79,000 lines, more than 88% is left.

## What the remaining code is

The port works leaf-first. Each unit is a pure piece of logic (a parser, codec, scanner, formatter or validator)
carved out of a Go function and replaced there by a call through cgo. What remains is almost all of the server's
behaviour:
- **The connection runtime**: listeners, accept loops, the client read and write loops, `sendq` and `ipqueue`, and
  the goroutines and locks around them.
- **Sublist and accounts**: the subscription trie and its cache; account state and the wiring of imports and exports.
- **JetStream**: the stream and consumer engines and the API handlers. Clustering is 98% left.
- **Storage**: filestore and memstore I/O, indexes and compaction.
- **Raft**: the state machine and transport.
- **Cluster connections**: route, gateway and leaf node connection lifecycles.
- **The rest**: monitoring HTTP, system events, TLS and OCSP, hot reload, the config parser (`conf/parse.go`),
  logging and `main.go`.

Since `ceesafe/app` is a benchmark and differential CLI, there is no CeeSafe server that can run yet.

## Changes since this tree was organized

- **Wave BX** (`dc94e4217`) was committed. Its units were already in the working tree when this tree was copied, so
  they are here.
- **Wave BY** is in progress and not committed. It adds `auth_dc_join` and `auth_dns_split` (`server/auth.go`),
  `opts_sig_split` (`server/opts.go`), `subj_info_scan` and `subj_untok_scan` (`server/subject_transform.go`), and
  `util_info_frame` (`server/util.go`). These six are included here.
