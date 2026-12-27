# Installation

This page covers two ways to get nats-ceesafe: the Docker image, and building it from source. The
[releases page](https://github.com/CeeSafe/nats-ceesafe/releases) lists what each release carries.

## Docker image

Each release is published to Docker Hub as `vkuttyp/nats-ceesafe`, for `linux/amd64` and `linux/arm64`.

```sh
docker run -p 4222:4222 -p 8222:8222 -v nats-data:/data vkuttyp/nats-ceesafe:1.1.1
```

### Tags

A release `vX.Y.Z` is pushed under three tags:

| Tag | Example | Meaning |
|---|---|---|
| `X.Y.Z` | `1.1.1` | that exact release |
| `X.Y` | `1.0` | the latest patch release of that minor version |
| `latest` | `latest` | the latest release (never a pre-release such as `1.2.0-rc.1`) |

Pin `X.Y.Z` in production so that a restart never changes the version under you.

### What the image does by default

| Setting | Default |
|---|---|
| Entry point | `/usr/local/bin/nats-ceesafe` |
| Arguments | `-js -sd /data/jetstream -m 8222` |
| JetStream | on, with its file store under the `/data` volume |
| Monitoring | HTTP on port 8222 |
| Exposed ports | 4222 (clients), 6222 (routes), 8222 (monitoring) |
| User | `nonroot` (uid 65532), on a distroless base image |
| Licence files | `/usr/share/doc/nats-ceesafe/LICENSE` and `NOTICE` |

The base image is `gcr.io/distroless/base-debian12:nonroot`: it holds glibc and no shell. (The 1.0.x images link
the OpenSSL 3 the base image holds; 1.1.x uses ceetls and links no OpenSSL.) Any
arguments you put after the image name replace the default arguments entirely. To run with a configuration file,
mount it and pass `-c`:

```sh
docker run -p 4222:4222 -v nats-data:/data \
  -v "$PWD/nats.conf:/etc/nats/nats.conf:ro" \
  vkuttyp/nats-ceesafe:1.1.1 -c /etc/nats/nats.conf
```

When you replace the arguments, JetStream and monitoring are only on if your flags or file turn them on. See
[Docker](/guide/operations/docker) for volumes, Compose and a worked example.

## Building from source

You need:

- **ceesafec**, the CeeSafe compiler. CI pins the version it builds with in
  [.github/workflows/ci.yml](https://github.com/CeeSafe/nats-ceesafe/blob/main/.github/workflows/ci.yml); 1.1.0 and 1.1.1 were built
  with v0.95.91, and 1.0.0 to 1.0.15 were built with v0.95.66. Releases are at [github.com/CeeSafe/CeeSafe](https://github.com/CeeSafe/CeeSafe/releases).
- **git**: `ceesafec fetch` takes the TLS library, [ceetls](https://github.com/CeeSafe/ceetls), from GitHub at the
  commit the manifests name.
- **[CeeSafeLibs](https://github.com/CeeSafe/CeeSafeLibs)**, checked out beside the directory that holds this
  repository. The packages refer to it by the relative path `../../../CeeSafeLibs`.

The layout that satisfies those paths:

```sh
mkdir nats && cd nats
git clone https://github.com/CeeSafe/CeeSafeLibs.git
git -C CeeSafeLibs checkout 02964bcd891cc9314694df24bcb07eb40f5fb599   # the commit 1.0.x and 1.1.x were built with
mkdir apps && cd apps
git clone https://github.com/CeeSafe/nats-ceesafe.git
cd nats-ceesafe
git checkout v1.1.1
cd server
ceesafec build -o out/nats-ceesafe
```

The executable is `server/out/nats-ceesafe`. Without `-o`, `ceesafec build` names it after the package,
`out/nats_ceesafe`.

[Building from source](/reference/building) in the reference covers tests, the conformance suite and building the
Docker image yourself.

## Checking the install

`--version` (or `-v`) prints nats-ceesafe's own version and the nats-server protocol version it advertises:

```sh
nats-ceesafe --version
```

```text
nats-ceesafe: v1.1.1 (NATS server 2.16.0)
```

With Docker:

```sh
docker run --rm vkuttyp/nats-ceesafe:1.1.1 --version
```

Then start it and look for the ready line:

```sh
nats-ceesafe -p 4222
```

```text
[INF] Starting nats-ceesafe
[INF]   Version:  1.1.1 (NATS server 2.16.0)
...
[INF] Listening for client connections on 0.0.0.0:4222
[INF] Server is ready
```

Next: the [quick start](/guide/quick-start).
