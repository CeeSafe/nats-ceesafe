# nats-ceesafe

A NATS server written in pure CeeSafe. It is not called from Go. Go programs keep using nats-server, CeeSafe
programs use nats-ceesafe, and the two are compatible over the NATS wire protocol.

The starting point is 404 pure-logic units: parsers, codecs, scanners, formatters and validators. They were first
ported from nats-server's Go (`~/dev/nats-server/ceesafe`, up to wave BY, 2026-11-30) and are grouped here into
modules that follow nats-server's subsystems. The server itself is built in phases (see [PLAN.md](PLAN.md)). How
much of nats-server the units cover is in [PORT_STATUS.md](PORT_STATUS.md).

## Layout

```text
nats_core/                  library package: the server (sublist, parser, router, CONNECT, auth, accounts and imports, config, monitoring); tests/
server/                     the nats-ceesafe executable (flags, then nats_core's Server.serve)
conformance/                raw-protocol sessions against two servers, compared (PLAN.md, step 4)
spikes/                     phase-0 experiments (PLAN.md)
modules/<module>/
  ceesafe.toml              library package "nats_<module>"
  src/[<area>/]<unit>.cee   one unit; its struct is named after the unit (`gsl`, `net_host_port`, ...)
app/                        unit benchmark CLI (package units_bench); compiles every module's src into one package
modules.json                each unit's module, path and the nats-server Go file(s) it came from
```

Only `.cee` sources and manifests are kept here. The C-ABI bridges, C headers, Go-recorded cases and the scripts
that built this tree remain in `~/dev/nats-server/ceesafe`, which is not changed.

## Modules

| Module | Units | CeeSafe lines | Areas in `src/` |
|---|---:|---:|---|
| `accounts` | 11 | 1184 | - |
| `auth` | 16 | 2181 | - |
| `client` | 33 | 5732 | proxyproto |
| `collections` | 4 | 1890 | - |
| `config` | 70 | 7198 | lexer, options, reload |
| `events` | 11 | 1384 | - |
| `gateways` | 7 | 869 | - |
| `jetstream` | 71 | 11049 | api, batching, cluster, consumer, core, stream |
| `leafnodes` | 9 | 1186 | - |
| `monitor` | 8 | 1458 | - |
| `mqtt` | 31 | 4968 | - |
| `msgtrace` | 9 | 1127 | - |
| `raft` | 13 | 1996 | - |
| `routes` | 11 | 1494 | - |
| `server` | 26 | 3781 | - |
| `store` | 36 | 5789 | archive, common, dirstore, filestore, memstore, scheduler |
| `subjects` | 18 | 3156 | - |
| `tls` | 8 | 814 | - |
| `websocket` | 12 | 1843 | - |
| **Total** | **404** | **59099** | |

Units come from the Go file they were ported from, so `config` holds `conf/lex.go`, `server/opts.go` and
`server/reload.go`; `collections` holds `gsl`, `stree`, `seqset` (AVL) and `thw` (timing wheel); and so on.

## Commands

These were run with ceesafec 0.95.30 on 2026-11-30:

```sh
cd modules/<module> && ceesafec check && ceesafec test   # 19 modules: no errors; 408 tests in total pass
cd app && ceesafec check && ceesafec test                # no errors; 408 passed, 0 failed
ceesafec fmt --check                                     # in app/ and in each module: no file listed
```

The modules don't depend on one another. `app/src/main.cee` reads non-public fields of some units, so instead of
depending on the modules as packages it lists every module's `src` in `sources`.
