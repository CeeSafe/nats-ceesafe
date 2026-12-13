# Production checklist

Points to settle before nats-ceesafe carries traffic that matters. Most apply to any NATS server; the first two are
particular to nats-ceesafe 1.0.

## 1. Size memory for file streams

In nats-ceesafe a file-backed stream is written to disk **and** kept whole in memory. nats-server keeps only an
index and a cache. So a file stream needs memory as a memory stream does.

The cost is about **360 bytes per message for 128-byte messages**: the payload's allocation, the message's entries
in the store's maps, and the subject. Measured on Linux, 200,000 such messages held one server at 79 MB resident,
where nats-server needed 43 MB. Larger payloads cost roughly their size plus the same overhead.

To size a server:

1. For each stream, take its limit: `max_msgs`, `max_bytes` or `max_age` times the publish rate.
2. Add up messages × (payload + about 230 bytes) across all streams on the server, file and memory alike.
3. Add room for connections, buffers and peaks (a restart reads the store back).

Put limits on every stream. A file stream without `max_bytes` or `max_msgs` grows until the server runs out of
memory. A disk-backed file store is planned after 1.0.

## 2. Know the throughput limit

All core message routing runs in one task. A single connection gets about half of nats-server's rate (0.71 against
1.41 million deliveries a second on the test machine), and the whole server tops out at about 2.5 to 3 million
deliveries a second however many cores it has. Below that, it keeps pace with nats-server, and with a wide fan-out
it can beat it. See [Performance](/guide/operations/performance).

`--workers n` sets the number of executor threads (default 1). The router stays one task, but connections and
JetStream share the executor, so more workers can help where those are busy: during the 1.0 performance work, four
workers lifted an R3 JetStream cluster's publish rate and the many-publisher core runs, and changed nothing for
one server's JetStream. Measure with your own load before settling on a number.

## 3. Set the JetStream memory limit yourself

Without `max_memory_store`, JetStream's memory limit is:

- on Linux, 75% of the machine's memory, read from `/proc/meminfo`, as nats-server computes it;
- on macOS, 256 MiB, because the server cannot read the machine's memory there.

In a container, `/proc/meminfo` shows the **host's** memory, not the container's limit. Set both limits explicitly:

```text
jetstream {
  store_dir: "/data/jetstream"
  max_memory_store: 64MB
  max_file_store: 2GB
}
```

`/jsz` shows the limits in force under `config`. Remember that `max_memory_store` limits memory streams only;
file streams also use memory (point 1) but count against `max_file_store`.

## 4. Turn on TLS

Clients send passwords and tokens in `CONNECT`. Without TLS they cross the network in clear. Configure a `tls`
block, and for machine identity consider verified client certificates. See [TLS](/guide/security/tls).

## 5. Give every client its own identity and permissions

- One user (or nkey, or JWT) per application or machine, never a shared one.
- Store bcrypt hashes in the configuration, not plain passwords; `nats server passwd` makes them.
- Allow each user only the subjects it needs, to publish and to subscribe. Remember reply inboxes and the
  `$JS.API` subjects for JetStream clients.
- Use accounts to separate tenants or applications completely.

See [Authentication](/guide/security/authentication), [Authorization](/guide/security/authorization) and
[Accounts](/guide/security/accounts).

## 6. Watch the server

- Turn on monitoring (`http_port`), bound to loopback or a private network.
- Probe `/healthz` from your orchestrator or load balancer.
- Collect `/varz` and `/jsz` regularly: connections, `slow_consumers`, message rates, JetStream storage against its
  limits, and JetStream API errors.
- Give operators a system account user, so `nats server list` and `nats server ping` work.

See [Monitoring and the system account](/guide/running/monitoring).

### Behind a load balancer

With `proxy_protocol: true`, a client connection may start with a PROXY protocol header (version 1, the text one,
or version 2, the binary one), which a TCP load balancer such as HAProxy or an AWS NLB sends ahead of the client's
bytes. As in nats-server:

- The start says `PROXY protocol enabled for client connections`.
- The client's address from the header is what `/connz`, the system events and later INFOs (`client_ip`) show. The
  first INFO has no `client_ip`, as it would be the balancer's. Log lines keep the balancer's address.
- A connection without a header is taken as it is, and so is one whose header is `LOCAL` or `UNKNOWN` (a health
  check). The header comes before TLS, which then follows as usual, `handshake_first` too.
- A header that cannot be read closes the connection as a protocol violation, with a warning such as
  `Error reading PROXY protocol header from 10.0.0.5:41234: invalid PROXY protocol header: invalid address`.
- The header is waited for up to 5 seconds, then 5 more when only part of it came.

It applies to the client port only, not to websocket or MQTT clients. A reload cannot turn it on or off.

## 7. Keep the logs

Log to a file with `log_file` (or `-l`). Either let the server rotate it with `log_size_limit` (and `log_max_num` to
keep a bounded number of old files), or rotate it externally and send SIGUSR1 so the server reopens the file. Under
Docker, the container's log driver can rotate instead. See [Logging](/guide/running/logging).

## 8. Restart gently: lame duck mode

Before stopping a server for an upgrade, send SIGUSR2. The server stops accepting new clients, closes the
connected ones gradually over `lame_duck_duration`, then exits. Clients reconnect to other servers in the cluster
instead of all at once. See [Signals, reload and lame duck mode](/guide/running/signals).

Changes to users and permissions do not need a restart: send SIGHUP to reload the configuration.

## 9. Back up streams

Snapshots save a stream's messages and consumers to a file you can restore later, on this server or another:

```sh
nats stream backup ORDERS ./backups/ORDERS
nats stream restore ./backups/ORDERS
```

For a whole server, stop it and copy the store directory. See [Snapshots and restore](/guide/jetstream/snapshots).

## 10. Keep the data directory portable

nats-ceesafe and nats-server read each other's store directories: plain, compressed and encrypted. That is your
way back if you need one. Keep it:

- Move between servers by stopping one and starting the other on the same directory, never both at once.
- Keep encryption keys (`key` in the `jetstream` block) safe; without them the store cannot be read by either server.
- Test the move once in staging. See [Moving from nats-server](/guide/operations/migrating).

## Before you go live

- [ ] Start the server once with the production configuration: an unsupported option stops it at startup.
- [ ] Every stream has a size limit, and the total fits the server's memory.
- [ ] `max_memory_store` and `max_file_store` are set.
- [ ] TLS on; no shared users; permissions narrowed.
- [ ] `/healthz` probed, `/varz` and `/jsz` collected.
- [ ] Logs rotated.
- [ ] A backup restored at least once.
