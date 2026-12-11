# Building from source

nats-ceesafe is built with `ceesafec`, which translates CeeSafe to C and then calls the system's C compiler. This
page gives the exact versions a release is built with, the build and test commands, and the repository layout. For
a short version, see [Installation](/guide/installation#building-from-source).

## Toolchain and dependencies

| What | Version on main | Where it is pinned |
|---|---|---|
| ceesafec | v0.95.79 | `CEESAFE_VERSION` in [ci.yml](https://github.com/CeeSafe/nats-ceesafe/blob/main/.github/workflows/ci.yml), [docker.yml](https://github.com/CeeSafe/nats-ceesafe/blob/main/.github/workflows/docker.yml) and the [Dockerfile](https://github.com/CeeSafe/nats-ceesafe/blob/main/Dockerfile) |
| CeeSafeLibs | commit `02964bcd891cc9314694df24bcb07eb40f5fb599` | `CEESAFELIBS_COMMIT` in ci.yml and docker.yml |
| ceetls (`ceetls_tls`, `ceetls_pkey`) | commit `f57159ebc9455c6987b282c85ad783fcd837d2ff` | `rev` in nats_core's and conformance's `ceesafe.toml` (and their `ceesafe.lock`) |
| A C compiler | the system's | `build-essential` on Debian |

1.0.0 itself was built with ceesafec v0.95.66, and with CeeSafeLibs' `tls` and `pkey` over OpenSSL 3 (see
[Releases](/reference/releases)).

The README asks for ceesafec 0.95.64 or later; the CI pin is the version the current tree was last built, tested
and formatted with, so use that one.

### ceesafec

Download it from the [CeeSafe releases](https://github.com/CeeSafe/CeeSafe/releases). The archives are named
`ceesafec-<os>-<arch>.tar.gz`: `osx-arm64`, `osx-x64`, `linux-x64` and `linux-arm64`. Each release has a
`SHA256SUMS` file. CI installs it like this:

```sh
mkdir -p "$HOME/.ceesafe/bin"
curl -fsSL https://github.com/CeeSafe/CeeSafe/releases/download/v0.95.79/ceesafec-linux-x64.tar.gz \
  | tar xz -C "$HOME/.ceesafe/bin"
export PATH="$HOME/.ceesafe/bin:$PATH"
ceesafec --version
```

### ceetls

TLS and the Ed25519 signatures of nkeys and JWTs come from [ceetls](https://github.com/CeeSafe/ceetls), written in
CeeSafe; nothing links OpenSSL. `ceesafec fetch` (or the first build) clones it at the pinned commit with git.

### CeeSafeLibs

The packages name CeeSafeLibs by a relative path, `../../../CeeSafeLibs`, from each package directory (for example
`server/`). So CeeSafeLibs must sit beside the directory that holds the checkout:

```text
nats/
  CeeSafeLibs/
  apps/
    nats-ceesafe/
      server/        ../../../CeeSafeLibs resolves to nats/CeeSafeLibs
```

```sh
mkdir nats && cd nats
git clone https://github.com/CeeSafe/CeeSafeLibs.git
git -C CeeSafeLibs checkout 02964bcd891cc9314694df24bcb07eb40f5fb599
mkdir apps && cd apps
git clone https://github.com/CeeSafe/nats-ceesafe.git
cd nats-ceesafe
```

## Building the server

```sh
cd server
ceesafec build -o out/nats-ceesafe
out/nats-ceesafe --version
```

```text
nats-ceesafe: v1.0.0 (NATS server 2.16.0)
```

The package is called `nats_ceesafe`, so without `-o` the executable is `out/nats_ceesafe`. The released name is
`nats-ceesafe`. The Docker image is built with `--cflag -O2`, which passes `-O2` to the C compiler:

```sh
ceesafec build -o out/nats-ceesafe --cflag -O2
```

The version printed comes from `server/src/main.cee`; CI checks that it matches `version` in
`server/ceesafe.toml`.

## Running the tests

From the repository root:

```sh
# Type check and formatting, for each package
for p in nats_core server conformance; do (cd "$p" && ceesafec check && ceesafec fmt --check); done

# The server's unit tests, then again under the allocation sweep
(cd nats_core && ceesafec test)
(cd nats_core && ceesafec test --sweep alloc)

# Fuzzing: 5000 rounds, as CI runs it
(cd nats_core && NATS_FUZZ_ROUNDS=5000 NATS_FUZZ_SEED=1 ceesafec test --filter fuzz --timeout 1200)

# The ported units (history/, not part of the server)
for p in history/modules/*/ history/app; do (cd "$p" && ceesafec check && ceesafec test); done
```

## Building and running the conformance suite

The suite compares two running servers. It needs a nats-server binary built from the commit the port follows,
`4d459637232a0d157265aaf4d3ccddaa7fb0b98c`; CI builds it with Go 1.27.3, because some JSON error wording comes from
Go's standard library and changes between Go releases.

```sh
(cd conformance && ceesafec build)

nats-server -p 14222 -a 127.0.0.1 &
server/out/nats-ceesafe -p 14223 -a 127.0.0.1 &
cd conformance && ./out/conformance 14222 14223 core
```

The last line of the output is `cases N, differing 0` when the two servers agree. Other suites need both servers
started with the same configuration, from `conformance/configs/`; the list of suites and their flags is in the
conformance job of [ci.yml](https://github.com/CeeSafe/nats-ceesafe/blob/main/.github/workflows/ci.yml).

## Building the Docker image

The Dockerfile builds in `debian:bookworm-slim` and runs on `gcr.io/distroless/base-debian12:nonroot`. It downloads
ceesafec for the target architecture and checks it against the release's `SHA256SUMS`. CeeSafeLibs is given as a
named build context, so the commit is your choice:

```sh
docker buildx build \
  --build-context ceesafelibs=https://github.com/CeeSafe/CeeSafeLibs.git#02964bcd891cc9314694df24bcb07eb40f5fb599 \
  -t nats-ceesafe .
```

The compiler version is the build argument `CEESAFE_VERSION` (default `v0.95.79`). The build stage runs
`out/nats-ceesafe --version`, so a binary that does not start fails the build.

## Repository layout

```text
nats_core/      the server, as a library package: protocol, routing, authentication, configuration,
                monitoring, clustering, JetStream, Raft; tests/ and tests/fixtures/
server/         the nats-ceesafe executable (src/main.cee) and its manifest
conformance/    the conformance suites, with their configs and certificates
docs/examples/  deployment examples
site/           this documentation site
history/        not part of the server: the 404 pure-logic units the port started from (modules/, app/,
                modules.json) and phase 0's experiments (spikes/); history/README.md
```

The project's notes are at the top level: [README.md](https://github.com/CeeSafe/nats-ceesafe/blob/main/README.md),
[RELEASE.md](https://github.com/CeeSafe/nats-ceesafe/blob/main/RELEASE.md) (the release plan and gates) and
[PLAN.md](https://github.com/CeeSafe/nats-ceesafe/blob/main/PLAN.md) (the port, step by step).
