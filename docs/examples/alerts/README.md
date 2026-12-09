# Example: a small alert bus

One nats-ceesafe server that a few machines publish state changes to, with a stream for history, a KV bucket for the
latest state, and a notifier that reads both. Tens of messages an hour; nothing here needs a cluster.

- [`nats.conf`](nats.conf): TLS, explicit JetStream limits, and four kinds of user: `admin` (sets up streams),
  `notifier` (reads only), and one user per box (here `binfadel`, `hanan`, `kinan`) that may publish only under
  `zatca.<box>.>` and `cosmostore.<box>.>` and write only its own KV keys.
- [`compose.yaml`](compose.yaml): the server in a container, read-only, with no capabilities, and monitoring on the
  host's loopback only.

The config was checked with nats.go v1.55 against nats-ceesafe and nats-server 2.16, which answer it the same.

## Setting up

1. **Certificates.** Put `server.crt` and `server.key` in `tls/` beside `compose.yaml`; the name the boxes connect to
   must be in the certificate's subject alternative names. The key must be readable by uid 65532, the image's
   `nonroot` user: `chown 65532 tls/server.key; chmod 400 tls/server.key`.
2. **Passwords.** Make a bcrypt hash for each user with `nats server passwd` (a `$2a$` hash) and put them in
   `.env`, single-quoted so that Compose does not expand the `$` in them, then `chmod 600 .env`:
   ```
   ADMIN_PASS='$2a$11$...'
   NOTIFIER_PASS='$2a$11$...'
   BINFADEL_PASS='$2a$11$...'
   HANAN_PASS='$2a$11$...'
   KINAN_PASS='$2a$11$...'
   ```
   The clients use the plain passwords; the server only ever sees the hashes.
3. **Start it:** `docker compose up -d`, then `curl -s 127.0.0.1:8222/healthz` on the host.
4. **The stream and the bucket,** once, as `admin` (with the `nats` CLI; `--tlsca` if the CA is your own):
   ```
   nats -s tls://<host>:4222 --user admin --password '...' stream add ALERTS \
     --subjects 'zatca.>,cosmostore.>' --storage file --replicas 1 --retention limits --discard old \
     --max-age 90d --max-bytes 256MiB --dupe-window 2h --max-msg-size 64KiB --defaults
   nats -s tls://<host>:4222 --user admin --password '...' kv add STATE --history 1 --storage file
   ```
5. **Open port 4222** to the boxes only. Port 8222 is not published beyond the host; read `/varz`, `/connz` and
   `/jsz` there or through an SSH tunnel.

## Clients

- **The inbox prefix.** Each user may receive replies only on `_INBOX.<user>.>`, so no box reads another's replies.
  Set the client's custom inbox prefix to `_INBOX.<user>`: `nats.CustomInboxPrefix("_INBOX.hanan")` in nats.go,
  `inbox_prefix=b"_INBOX.hanan"` in nats-py, `Options.CustomInboxPrefix` in NATS.Client for .NET. Without it, the
  client's subscription to its reply inbox is refused when it is made: the server answers the SUB with
  `-ERR 'Permissions Violation for Subscription to "_INBOX...."'`. Clients report that as an asynchronous error
  (nats.go's error handler, nats-py's `error_cb`), and each JetStream publish then times out waiting for its
  acknowledgement. Watch for that error rather than the timeouts.
- **A publisher that loses nothing.** Write each state change as a line to a local file first. A publisher reads the
  file from its saved offset, publishes each line with JetStream (so the server acknowledges it), and saves the
  offset after the acknowledgement. Give each message a `Nats-Msg-Id` made from the line (the box, the file and the
  offset), so a line sent again after a lost acknowledgement is dropped as a duplicate within the stream's two-hour
  duplicate window. After an outage the publisher simply carries on from the offset.
- **The latest state.** The publisher also puts the state in the KV bucket under the same name as the subject
  (`zatca.hanan.gateway`), which it may do only for its own box.
- **The notifier** reads `ALERTS` with a consumer and watches `STATE`. One server is a single point of failure for
  the alerts, so the notifier must also say so by another channel (mail) when it cannot reach the server, and when a
  box has published nothing (no heartbeat) for longer than expected.

## Operating it

- `docker compose stop` sends SIGTERM: the server stops cleanly and the file store is synced on the way out. After a
  crash the file store recovers what was acknowledged.
- `docker compose kill -s USR2 nats` puts the server in lame-duck mode: it stops accepting clients, closes the
  connected ones over `lame_duck_duration`, and exits.
- `docker compose kill -s HUP nats` reloads `nats.conf` without a restart, for changes to users and permissions.
- The limits in `jetstream {}` are set explicitly because the default memory limit is 75% of the machine's memory,
  not of the container's `mem_limit`.
- The store is in the `jetstream` volume; nats-ceesafe and nats-server read each other's store directory, so the
  image can be swapped for `nats` (with the same config) and back.
