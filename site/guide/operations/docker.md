# Docker

The image `vkuttyp/nats-ceesafe` is the simplest way to run nats-ceesafe. This page covers running it, its volume
and ports, passing a configuration, Compose, and a worked example from the repository. For tags and defaults, see
[Installation](/guide/installation#docker-image).

## Running the image

```sh
docker run -d --name nats \
  -p 4222:4222 -p 8222:8222 \
  -v nats-data:/data \
  vkuttyp/nats-ceesafe:1.0.10
```

With no arguments the image runs `nats-ceesafe -js -sd /data/jetstream -m 8222`: JetStream on, its store in the
volume, and monitoring on port 8222. Check it from the host:

```sh
curl -s http://127.0.0.1:8222/healthz
docker logs nats
```

The image is built on distroless and has no shell, so `docker exec nats sh` does not work. Use the monitoring port,
the logs, or the `nats` CLI from outside.

## Volumes

JetStream keeps its files under `/data`. The image runs as uid 65532 (`nonroot`), and the image's `/data` is owned
by that user, so a new named volume starts with the right owner.

If you bind-mount a host directory instead, it must be writable by uid 65532:

```sh
mkdir -p /srv/nats/data && sudo chown -R 65532:65532 /srv/nats/data
docker run -v /srv/nats/data:/data ... vkuttyp/nats-ceesafe:1.0.10
```

The image declares `/data` as a volume. Without `-v`, Docker creates an anonymous volume for it, which is easy to
lose track of and is removed by `docker run --rm`. Name the volume.

## Ports

| Port | Use | Publish it? |
|---|---|---|
| 4222 | clients | yes, to whoever needs to connect |
| 8222 | HTTP monitoring | usually only on the host's loopback: `-p 127.0.0.1:8222:8222` |
| 6222 | routes between cluster members | only if you run a cluster |

The image exposes these three ports. Others you configure (leaf nodes, gateways, WebSocket, MQTT) must be published
with `-p` as well.

## Passing a configuration

Anything after the image name replaces the default arguments, so a config file is given with `-c`:

```sh
docker run -d --name nats \
  -p 4222:4222 -p 127.0.0.1:8222:8222 \
  -v nats-data:/data \
  -v "$PWD/nats.conf:/etc/nats/nats.conf:ro" \
  vkuttyp/nats-ceesafe:1.0.10 -c /etc/nats/nats.conf
```

The defaults no longer apply, so the file must turn on JetStream and monitoring itself:

```text
http_port: 8222
jetstream {
  store_dir: "/data/jetstream"
}
```

Start the container once after any change to the file and read the log: an unsupported option stops the server
with an error naming it.

## Signals

| Command | Effect |
|---|---|
| `docker stop nats` | SIGTERM: the server stops cleanly: what is pending is written to the file store |
| `docker kill -s HUP nats` | reload the configuration file |
| `docker kill -s USR2 nats` | lame duck mode: stop accepting clients, close the connected ones over `lame_duck_duration`, then exit |
| `docker kill -s USR1 nats` | reopen the log file, when logging to a file |

Give `docker stop` enough time (`-t 30`, or `stop_grace_period` in Compose) for the store to be written.

## Compose

A minimal `compose.yaml`:

```text
services:
  nats:
    image: vkuttyp/nats-ceesafe:1.0.10
    ports:
      - "4222:4222"
      - "127.0.0.1:8222:8222"
    volumes:
      - nats-data:/data
    restart: unless-stopped
    stop_grace_period: 30s

volumes:
  nats-data:
```

## Worked example: a small alert bus

[docs/examples/alerts](https://github.com/CeeSafe/nats-ceesafe/tree/main/docs/examples/alerts) is a complete
deployment for a modest job: a few machines publish state changes, a stream keeps the history, a KV bucket keeps the
latest state, and a notifier reads both. It is one server with TLS, a user for each machine, and a hardened
container. The configuration was checked with nats.go v1.55 against nats-ceesafe and nats-server, which answer it
the same.

### nats.conf

[nats.conf](https://github.com/CeeSafe/nats-ceesafe/blob/main/docs/examples/alerts/nats.conf) shows several
production habits:

- **Explicit limits.** `max_payload: 64KB` and `max_connections: 64` fit the job rather than the defaults.
- **Lame duck.** `lame_duck_duration: 30s` spreads client disconnects over 30 seconds on SIGUSR2.
- **TLS** from a certificate and key mounted at `/etc/nats/tls`.
- **Explicit JetStream limits.** `max_memory_store: 64MB` and `max_file_store: 2GB`. Without them, the memory limit
  on Linux defaults to 75% of the *host's* memory, not the container's limit.
- **No secrets in the file.** Each password is a variable (`$ADMIN_PASS` and so on) filled from the environment,
  and holds a bcrypt hash rather than the password.
- **Least privilege.** Four kinds of user: `admin` sets up streams; `notifier` may only read the stream and the
  bucket; each machine (`binfadel`, `hanan`, `kinan`) may publish only under its own subjects and write only its
  own KV keys. A shared permission block is defined once as a variable, `NOTIFIER_PERMS`, and referred to.
- **Private inboxes.** Each user may subscribe only to `_INBOX.<user>.>`, so no machine can read another's replies.
  Clients must set a custom inbox prefix to match (`nats.CustomInboxPrefix("_INBOX.hanan")` in nats.go). Without it
  their reply subscriptions are refused with a permissions violation, and every JetStream publish then times out.

### compose.yaml

[compose.yaml](https://github.com/CeeSafe/nats-ceesafe/blob/main/docs/examples/alerts/compose.yaml) runs the
server with `-c /etc/nats/nats.conf` and locks the container down:

| Setting | Why |
|---|---|
| `env_file: .env` | the bcrypt hashes, in a file with mode 600 |
| `"127.0.0.1:8222:8222"` | monitoring reachable from the host only (or an SSH tunnel) |
| `read_only: true` | nothing outside the volume can be written |
| `cap_drop: [ALL]`, `no-new-privileges` | the server needs no Linux capabilities |
| `mem_limit: 512m`, `pids_limit: 256` | bounds on what a runaway process can take |
| `stop_grace_period: 30s` | time for a clean stop and the store's last writes |
| `logging` with `max-size` and `max-file` | Docker rotates the log |

The example's file pins an image tag (`1.0.10`); change it to the release you run.

### Setting it up

The example's [README](https://github.com/CeeSafe/nats-ceesafe/blob/main/docs/examples/alerts/README.md) gives the
steps in full. In outline:

1. Put `server.crt` and `server.key` in `tls/`. The key must be readable by uid 65532.
2. Make a bcrypt hash for each user with `nats server passwd` and put them in `.env`, single-quoted so Compose does
   not expand the `$` signs.
3. `docker compose up -d`, then `curl -s 127.0.0.1:8222/healthz` on the host.
4. As `admin`, create the `ALERTS` stream and the `STATE` bucket with the `nats` CLI.
5. Open port 4222 to the publishing machines only.

The README also describes a publisher that loses nothing: it writes each change to a local file first, publishes
with JetStream, and records its position only after the server acknowledges. A `Nats-Msg-Id` built from the file
and offset makes a resend after a lost acknowledgement a duplicate the stream drops.
