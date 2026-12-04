# The ported units

The server's starting point was 404 pure-logic units: parsers, codecs, scanners, formatters and validators, ported
one by one from nats-server's Go and grouped here into modules that follow nats-server's subsystems. Each unit was
checked against cases recorded from the Go code it came from. How much of nats-server they cover is in
[PORT_STATUS.md](../PORT_STATUS.md). The server in `nats_core/` was then written from nats-server directly, in phases
([PLAN.md](../PLAN.md)), taking these units in where they fit.

## Layout

```text
modules/<module>/
  ceesafe.toml              library package "nats_<module>"
  src/[<area>/]<unit>.cee   one unit; its struct is named after the unit (`gsl`, `net_host_port`, ...)
app/                        unit benchmark CLI (package units_bench); compiles every module's src into one package
modules.json                each unit's module, path and the nats-server Go file(s) it came from
```

Only the `.cee` sources and manifests are kept. The C-ABI bridges, C headers, Go-recorded cases and the scripts that
built this tree stayed in the porting tree, which is not published.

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

```sh
cd modules/<module> && ceesafec check && ceesafec test   # 19 modules
cd app && ceesafec check && ceesafec test                # 408 tests
ceesafec fmt --check                                     # in app/ and in each module: no file listed
```

The modules don't depend on one another. `app/src/main.cee` reads non-public fields of some units, so instead of
depending on the modules as packages it lists every module's `src` in `sources`.
