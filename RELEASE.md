# Release plan

Written 2026-12-04, during phase 4 step 7 (clustered JetStream is done through 7q). 0.1.0 was released on
2026-12-05 (tag `v0.1.0`, image `vkuttyp/nats-ceesafe:0.1.0`), 0.3.0, holding phases 4 and 5, on 2026-12-07 (tag
`v0.3.0`, image `vkuttyp/nats-ceesafe:0.3.0`; there is no 0.2.0), and 0.4.0, holding phase 6's steps 1 to 6, on
2026-12-09 (tag `v0.4.0`, image `vkuttyp/nats-ceesafe:0.4.0`), and 1.0.0, holding phase 6's steps 7 and 8, on
2026-12-10 (tag `v1.0.0`, image `vkuttyp/nats-ceesafe:1.0.0`). 1.0.1, a security fix made from 1.0.0 on the
branch `release-1.0.1`, was released on 2026-12-16 (tag `v1.0.1`, image `vkuttyp/nats-ceesafe:1.0.1`), and
1.0.2, one fix on top of it (branch `release-1.0.2`), the same day (tag `v1.0.2`, image `vkuttyp/nats-ceesafe:1.0.2`),
and 1.0.3, a security fix on top of that (branch `release-1.0.3`), on 2026-12-17 (tag `v1.0.3`, image
`vkuttyp/nats-ceesafe:1.0.3`), and 1.0.4, a fix for replicated consumers on top of that (branch `release-1.0.4`), on
2026-12-21 (tag `v1.0.4`, image `vkuttyp/nats-ceesafe:1.0.4`), and 1.0.5, a fix for the creation of replicated streams
and consumers (branch `release-1.0.5`), the same day (tag `v1.0.5`, image `vkuttyp/nats-ceesafe:1.0.5`), 1.0.6, a fix
for pull requests whose client has gone and for JetStream clusters with gateways (branch `release-1.0.6`), the same day
(tag `v1.0.6`, image `vkuttyp/nats-ceesafe:1.0.6`), 1.0.7, a fix for push consumers whose deliver subject is updated
(branch `release-1.0.7`), the same day (tag `v1.0.7`, image `vkuttyp/nats-ceesafe:1.0.7`), 1.0.8, a fix for consumers
whose filters are updated (branch `release-1.0.8`), on 2026-12-22 (tag `v1.0.8`, image `vkuttyp/nats-ceesafe:1.0.8`),
1.0.9, a security fix for claims updates (branch `release-1.0.9`), the same day (tag `v1.0.9`, image
`vkuttyp/nats-ceesafe:1.0.9`), 1.0.10, a fix for a store that cannot be written (branch `release-1.0.10`), on
2026-12-23 (tag `v1.0.10`, image `vkuttyp/nats-ceesafe:1.0.10`), 1.0.11, a
security fix for the `--cluster` and TLS flags (branch `release-1.0.11`), the same day (tag `v1.0.11`, image
`vkuttyp/nats-ceesafe:1.0.11`), 1.0.12, a security fix for `subscribe` deny lists (branch `release-1.0.12`), the same
day (tag `v1.0.12`, image `vkuttyp/nats-ceesafe:1.0.12`), 1.0.13, a fix for acknowledged messages on replicated
interest and work-queue streams (branch `release-1.0.13`), the same day (tag `v1.0.13`, image
`vkuttyp/nats-ceesafe:1.0.13`), 1.0.14, a fix for messages lost when more arrives than JetStream handles (branch
`release-1.0.14`), the same day (tag `v1.0.14`, image `vkuttyp/nats-ceesafe:1.0.14`), 1.0.15, a
security fix for the logins of leaf nodes (branch `release-1.0.15`), on 2026-12-25 (tag `v1.0.15`, image
`vkuttyp/nats-ceesafe:1.0.15`), and 1.1.0, `main` with steps 1 to 120
after 1.0, on 2026-12-27 (tag `v1.1.0`, image `vkuttyp/nats-ceesafe:1.1.0`), and 1.1.1, a fix for atomic batches on replicated
streams in clusters with nats-server (branch `release-1.1.1`), the same day (tag `v1.1.1`, image `vkuttyp/nats-ceesafe:1.1.1`), and 1.1.2, an import's client information no
longer kept on replicated streams in clusters with nats-server (branch `release-1.1.2`), the same day (tag `v1.1.2`, image
`vkuttyp/nats-ceesafe:1.1.2`), and 1.1.3, replicated streams with a subject transform (branch `release-1.1.3`), on 2026-12-28
(tag `v1.1.3`, image `vkuttyp/nats-ceesafe:1.1.3`), and 1.1.4, roll-ups (branch `release-1.1.4`), the same day (tag `v1.1.4`,
image `vkuttyp/nats-ceesafe:1.1.4`). This plan says what each release holds, what has to change in the
repository before the first one, and what must pass before any release is cut. The decisions it needs from the
owner are listed at the end.

## Releases

Each release is a phase boundary from [PLAN.md](PLAN.md), so its contents are already defined and checked by that
phase's "done when". The version is nats-ceesafe's own. The INFO line keeps advertising `2.16.0`
(`PROTOCOL_VERSION`), because clients turn features on by the server version they see.

| Release | Holds | Cut when |
|---|---|---|
| **0.1.0, preview** | Phases 1 to 3 (core NATS, security and operations, routes, leaf nodes, gateways) and JetStream on one server (phase 4 steps 1 to 5: memory and file stores, compression, encryption, streams, consumers, direct get, transforms, TTLs, mirrors and sources, KV and object store). Clustered JetStream ships **marked experimental**. | The repository work below is done and the gates pass. Recommended: right after step 7q. |
| **0.2.0** | Clustered JetStream complete: the rest of step 7 (reconcilePeerAssignments, the removed server's assets, ephemerals that lose all their peers, META.RESCUE) and step 8 (snapshots and restore, JetStream in operator mode, domains over leaf nodes). | Phase 4's done-when holds: nats.go's JetStream API gives the same results against both servers on one server and in a mixed cluster, and a stream directory moves between them. |
| **0.3.0** | MQTT and WebSocket (phase 5). | Phase 5's done-when. |
| **0.4.0** | Phase 6's operational steps (logging, signals and lame duck mode, the memory limit) and the fixes from its fuzzing, crash and soak gates. | Phase 6 step 6 done. Decided 2026-12-09, for a first deployment that needs those fixes. |
| **1.0.0** | Nothing new: the open items of phases 1 and 2 that a production user needs, performance, and time in service. | The 1.0 gates below pass. |
| **1.0.1** | The permissions of a leaf node's user (PLAN.md, after 1.0, step 77), alone. | Unit tests and the alloc sweep, the single-server conformance suites once, on macOS and Linux, and the leaf node probes on macOS. The other gates were not repeated. |
| **1.0.2** | A link the server closed is forgotten (PLAN.md, after 1.0, step 78), alone. | As for 1.0.1. |
| **1.0.3** | Leaf nodes are closed when their JWT is revoked or expires (PLAN.md, after 1.0, steps 78 and 81), alone. | As for 1.0.1. |
| **1.0.4** | Replicated consumers keep their place when their leader changes (PLAN.md, after 1.0, step 93), alone. | Unit tests, the alloc sweep and the conformance suites on macOS and Linux; the leader-change cases and a replicated key-value session on macOS; the published image. The other gates were not repeated. |
| **1.0.5** | Replicated streams and consumers are created without a four-second delay (PLAN.md, after 1.0, step 94), alone. | As for 1.0.4, with the time of 400 creates on new clusters. |
| **1.0.6** | Pull requests nobody listens for take no more messages (PLAN.md, after 1.0, step 96), and a server does not dial its own cluster as a gateway (step 4), alone. | As for 1.0.4, with the pull request and gateway cases, on macOS and with the published image. |
| **1.0.7** | A push consumer goes on delivering when its deliver subject is updated (PLAN.md, after 1.0, step 97), alone. | As for 1.0.4, with the deliver subject cases, on macOS and with the published image. |
| **1.0.8** | An update of a consumer's filters: pending messages counted again, an interest stream's unwanted messages dropped, a work queue's overlap refused (PLAN.md, after 1.0, step 98, its filters part), alone. | As for 1.0.7, with the filter cases, on macOS and with the published image. |
| **1.0.9** | A claims update with an older JWT, or with one no trusted operator key signed, is refused (PLAN.md, after 1.0, step 105), alone. | As for 1.0.4, with the claims update cases, on macOS and with the published image. |
| **1.0.10** | JetStream stops when its store cannot be written, Raft votes, peers and snapshots are synced, and `sync: always` is refused (PLAN.md, after 1.0, steps 106 to 108, those parts), alone. | As for 1.0.4, with the full disk, the synced Raft files and the kill loop on Linux, and the full disk with the published image. |
| **1.0.11** | `--cluster`'s user and password are asked of routes, and TLS certificate flags turn TLS on (PLAN.md, after 1.0, step 109, those parts), alone. | As for 1.0.4, with `flagsec.py` and a rolling upgrade from 1.0.10, on macOS and with the published image. |
| **1.0.12** | `subscribe` deny lists hold for every delivery (PLAN.md, after 1.0, step 111), alone. | As for 1.0.4, with the deny list probes and a cluster mixed with 1.0.11, on Linux and with the published image. |
| **1.0.13** | Acknowledged messages go from every replica of an interest or work-queue stream, and a new Raft leader leads once its log is applied (PLAN.md, after 1.0, step 112, without its change of retention), alone. | As for 1.0.4, with `ackretain.py` and an upgrade of a 1.0.12 cluster's directories, on Linux and with the published image. |
| **1.0.14** | Work for JetStream waits, up to nats-server's limits, instead of being dropped without a word past 4,096 pieces, and other clients are served meanwhile (PLAN.md, after 1.0, step 114), alone. | As for 1.0.4, with `queuefull.py`, `queuefull_cluster.py`, `apilim.py` and `ackretain.py`, on Linux and with the published image. |
| **1.0.15** | A leaf node's login cannot stop the server or write lines into the routes; a stream deleted and made again is kept when a cluster is stopped hard; a refused message leaves no origin behind (PLAN.md, after 1.0, step 118), alone. | As for 1.0.4, with `badperms.py`, `upstream1.py` and `recreated.py`, on macOS, and `leaflogin_image.py` with the published image. |
| **1.1.0** | `main` after 1.0, steps 1 to 120 (PLAN.md; ROADMAP.md, R1): new features, and every fix of 1.0.1 to 1.0.15. | The every-release gates and those added for 1.0, with an upgrade in place from 1.0.14 and back, on one server and in a cluster (`upgrade110.py`, `upgradekeys.py`). |
| **1.1.1** | Atomic batches on replicated streams (PLAN.md, after 1.1.0, step 121), alone. | Unit tests and the alloc sweep on macOS and Linux, the conformance suites on Linux and in CI on both; the batch probes (`atomicbatch.py`, `batchloss110.py` with the repair of a 1.1.0 copy) on macOS; the published image. |
| **1.1.2** | Nats-Request-Info removed from applied messages (PLAN.md, after 1.1.0, step 122's fix), alone. | Unit tests and the alloc sweep and the conformance suites on Linux, CI on both; `reqinfo.py` on macOS; the published image. |
| **1.1.3** | What a replicated stream's leader has in flight settled under the stored subject (PLAN.md, after 1.1.0, step 123's fix), alone. | Unit tests and the alloc sweep and the conformance suites on Linux, CI on both; `inflightmap.py` on macOS; the published image. |
| **1.1.4** | `Nats-Rollup` in any case and roll-ups purging only where allowed (PLAN.md, after 1.1.0, step 124's fixes), and sourced roll-ups on replicated streams (step 125), alone. | Unit tests and the alloc sweep and the conformance suites on Linux, CI on both; `rollup114.py` and `atomicbatch.py` on macOS and Linux; the published image. |

**Where it stands (2026-12-07):** phase 4's done-when held on 2026-12-06 and phase 5's on 2026-12-07 (PLAN.md,
"where it stands" for each). 0.2.0 was not cut in between, so `main` now holds both. The gates below have been run on
macOS arm64 through the probe regression (`f11/regmq.sh`), and CI runs the unit tests and the single-server suites on
macOS and Linux. One 0.3.0 holds both (decision 7).

**Why ship 0.1 with clustered JetStream inside, marked experimental,** rather than turning it off: it is checked
step by step against nats-server in mixed clusters (7a to 7q), and the users who most want to try it are the ones
running mixed clusters. What it lacks is known and listed below. It has not been soaked or crash-tested, which is
what "experimental" says. If the owner prefers it off, it can be refused at startup as phase 2 refuses unsupported
options; see the decisions.

## What 0.1 does not do

The release notes carry this list, taken from PLAN.md's "still open" sections. Anything a user can configure that
is not supported must be **refused at startup**, never silently ignored. Phase 2's items already are; the gate
checks the rest.
- **Core:** lame-duck mode and signals (reload, stop); logging options; the match cache; `max_payload` above 64 MiB.
- **Security:** subject mappings (config and JWT), auth callout, message tracing, latency tracking, `$n` references
  in import subjects, the CACHE and URL resolvers; chained imports (one
  hop only); after a claims update, a connected client's payload and subscription limits and a changed expiry stay
  as they were.
- **JetStream:** `max_memory` defaults to 256 MiB, because the server does not read the system's memory size
  (nats-server takes 75% of it); stream snapshots and restore; JetStream limits from account JWTs; domains;
  clustered JetStream as listed under 0.2.
- **Not at all yet:** MQTT, WebSocket.
- **Kept differences:** Go's error wording in a few JSON and JWT errors, statsz's memory and CPU figures, and the
  order of a system answer against the PONG of the same read.

## Repository work before 0.1

These are the things that stand between this tree and something another person can build and use.

1. **License and notices.** Decided 2026-12-04: the Apache License 2.0, as nats-server. `LICENSE` and `NOTICE`
   (crediting nats-server and The NATS Authors, naming the commit ported from) are in the root. Still to do:
   Apache-2.0 section 4 asks that modified files carry a notice of the change; a header line in each `.cee` file
   that names its Go source is the simplest way (`history/modules.json` already maps every unit to its Go file). TLS came from
   CeeSafeLibs' `tls` and `pkey` over OpenSSL 3 (Apache-2.0) up to 1.0.0; since then it comes from ceetls, licensed
   Apache-2.0 or MIT, with no NOTICE file to carry.
2. **The name.** NATS is a CNCF project and its name is a trademark. Check the CNCF and NATS trademark guidance
   before publishing "nats-ceesafe"; a name like "ceesafe-msg, compatible with NATS" may be needed. Asked
   2026-12-05: Veeran Puthumkara (Murshisoft LLP) wrote to trademarks@linuxfoundation.org asking whether
   "nats-ceesafe" is acceptable for the repository, the binary and the Docker image, and if not, whether a name of
   our own described as "compatible with NATS" is. Decided 2026-12-07: the Linux Foundation has not replied, and
   the trademark registration has not completed, so the name stays nats-ceesafe without waiting for an answer.
   The README and release notes keep saying it is not affiliated with or endorsed by the NATS project.
3. **Dependencies that build anywhere.** Every manifest points at `../../../CeeSafeLibs` by path, pinned only by
   `CEESAFELIBS_COMMIT` in CI; a release would rather have git dependencies on tagged CeeSafeLibs commits (or a
   vendored copy) recorded in `ceesafe.lock`. ceetls is already named by git at one commit and locked. Nothing links
   OpenSSL any more, so there is no system library to find per platform.
4. **The toolchain.** Pin the `ceesafec` version a release is built with (v0.95.84 now, pinned in CI, docker.yml and the Dockerfile)
   in the README and the release notes.
5. **The executable.** The package is named `nats_ceesafe`, so a plain `ceesafec build` writes `out/nats_ceesafe`;
   CI and the README build with `-o out/nats-ceesafe`, the released name. `-v` and `--version` print
   `nats-ceesafe: v0.1.0 (NATS server 2.16.0)` (done 2026-12-04; CI checks the version against
   `server/ceesafe.toml`). Still to do: the same in `/varz`.
6. **Platforms.** Everything so far ran on macOS (arm64). Build and run the gates on Linux x86-64 and arm64; for
   0.1, ship the platforms that pass.
7. **The README for users.** Done 2026-12-04: what nats-ceesafe is, its state by area, building, running and how
   it is checked; the unit tables moved to `modules/README.md` (now `history/README.md`). CI (`.github/workflows/ci.yml`, macOS and Linux)
   runs the unit tests, the alloc sweep, the ported units and the single-server conformance suites against
   nats-server built from the commit the port follows.
8. **A remote and tags.** The repository is github.com/CeeSafe/nats-ceesafe (public, made 2026-12-04). `v0.1.0`
   was tagged on 2026-12-05, with release notes on its GitHub release.

## Known limits for 1.0

Decided 2026-12-09 (PLAN.md, phase 6 step 7); the 1.0 release notes carry them with the performance figures.
- **File streams are held in memory too.** The file store is built on the memory store's index, so every message
  of a file stream is in memory as well as on disk: about 360 bytes per 128-byte message, against nats-server's
  index and cache. Documented in the README; a disk-backed file store comes after 1.0.
- **One router task.** All core message routing runs in one task, so past one busy core nats-server delivers more
  (on 8 cores, about 4M deliveries a second against 2.6M for many clients). Sharding the router comes after 1.0.

## Gates

**Every release.** Each runs on every platform shipped, with the binary built from the tagged commit.
1. **Unit tests:** `ceesafec test --sweep alloc` in `nats_core`, no failures; `ceesafec test` in each module and in
   `app` under `history/` (their smoke tests have known sweep failures, PLAN.md phase 6 step 8d; they are not in the server).
   `ceesafec fmt --check` lists no file.
2. **Conformance:** every suite (`imp/full.sh`: core, auth, accounts, operator mode, TLS, limits, routes, leaf
   nodes, gateways, JetStream), every case the same as nats-server's, **looped 10 times** (single passes have hidden
   timing faults and nats-server's random delivery order before).
3. **Clients:** the nats.go programs from each phase's done-when (core, the 10 security scenarios, the 15
   topologies, the JetStream and KV and object store programs) give the same lines against both servers; so do the
   `nats` CLI and `nsc` smoke runs (`smoke/natscli.sh`, `smoke/nsc.sh`, from phase 6 step 8a).
4. **Clustered JetStream:** the probe regression (`f11/regmq.sh` with `release/mqtt040.sh`: the Raft scenarios
   in mixed clusters, kvcheck R3 and R1 on every mix, WebSocket and MQTT), with no difference beyond those recorded
   in PLAN.md.
5. **Data across servers:** a file store directory (plain, compressed, encrypted) written by each server is read
   by the other (`release/xdir.sh`: plain, ChaCha20 and AES, every writer and reader).
6. **Refused, not ignored:** each unsupported option in the release notes' "does not do" list is refused at
   startup with a clear error (`release/refuse.sh`, one config or flag a case).

**Added for 1.0.**
- **Performance:** phase 0's throughput comparison repeated on the release build, one core and several, with load
  from another machine; the numbers recorded in the release notes against nats-server's on the same hardware.
- **Soak:** a mixed three-server cluster under steady JetStream load for 24 hours, with servers killed and
  restarted on a schedule, and every stream's contents checked at the end.
- **Crash recovery:** the file store killed mid-write many times over; every restart recovers what was
  acknowledged.
- **Fuzzing:** the protocol parser, the config lexer, the JSON request decoding and the Raft and route decoders,
  fed random and mutated input; no crash and no hang. CeeSafe rules out memory errors, not logic faults.
- **Phase 1 and 2 open items** a production user needs: lame-duck mode and signals, logging options, the real
  memory limit.

The probe and comparison scripts the gates run are not in the repository, because this tree is pure CeeSafe: they
sit in `tools/` in the maintainer's checkout, which `.gitignore` and `.dockerignore` leave out. For anyone else to re-run the gates,
they need a home of their own: a separate repository published next to this one.

## Cutting a release

1. Freeze: no new steps on the release branch; fixes only.
2. Run every gate on every platform; record the results in the release notes (as PLAN.md's "What was run").
3. Write the release notes: what it holds, the "does not do" list, the kept differences, the toolchain and the
   dependency versions, and how it was checked.
4. Set `server/ceesafe.toml`'s version (the `docker` workflow refuses a tag that disagrees), then tag `vX.Y.Z`.
   The tag builds and pushes the Docker image, `vkuttyp/nats-ceesafe` for linux/amd64 and linux/arm64, tagged
   `X.Y.Z`, `X.Y` and (not for a pre-release such as `v0.1.0-rc.1`) `latest`; Docker Hub's credentials are the
   repository secrets `DOCKER_USERNAME` and `DOCKER_PASSWORD`. Build the binaries from the tag and publish them with
   SHA-256 checksums.
5. After the release, the next phase continues on `main`.

## Decisions for the owner

1. **Clustered JetStream in 0.1:** shipped as experimental (recommended), or refused at startup until 0.2.
2. **The name.** Decided 2026-12-07: nats-ceesafe stays (no reply from the Linux Foundation; the trademark
   registration has not completed).
3. **The license headers:** a header in every file, or the NOTICE alone (it points at `history/modules.json`).
4. **Whether the probe scripts get a repository of their own.**
5. **Platforms for 0.1:** macOS arm64 only, or Linux as well.
6. **Binaries as well as the Docker image** for the preview releases, or the image only.
7. **The next release.** Decided 2026-12-07: one 0.3.0 holding phases 4 and 5. There is no 0.2.0: its contents
   were never shipped alone, and the regression checks them together.
