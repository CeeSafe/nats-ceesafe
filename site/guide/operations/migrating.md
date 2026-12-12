# Moving from nats-server

nats-ceesafe reads nats-server's configuration files, opens its JetStream store directories and joins its clusters.
Moving is therefore a swap of executables rather than a migration of data. This page gives the order of work and
what to check.

## 1. Check the configuration

Check your existing file with `-t`, which reads it as the server does at start and exits without opening a port. It
reads the same keys as nats-server, and refuses any it does not support yet, naming the option:

```sh
nats-ceesafe -t -c /etc/nats/nats.conf
```

```text
nats-ceesafe: /etc/nats/nats.conf: 'https_port' is not supported yet
```

A file that passes prints `configuration file /etc/nats/nats.conf is valid (sha256:...)`, with the digest nats-server
prints for it. To see the server run with it too, start it once on spare ports if the real ones are in use:

```sh
nats-ceesafe -c /etc/nats/nats.conf -p 14222 -m 18222
```

When it logs `Server is ready`, stop it with Ctrl-C.

Flags override the file here as they do for nats-server, so the trial ports above do not change the file. If the
file enables JetStream, point the trial at a scratch `store_dir`, or leave JetStream off for it, so that it does not
open the live store while nats-server is running.

Common reasons for a refusal, and what to do:

| Refused | What to do |
|---|---|
| `syslog`, `remote_syslog` | log to a file (`log_file`) or to standard error |
| `https`, `https_port`, `http_base_path` | serve monitoring over plain `http_port`, bound to loopback or a private network |

[Not supported yet](/reference/not-supported) has the full list. [Differences from nats-server](/reference/differences)
lists the small behaviours that differ on purpose.

## 2. One server: swap on the same store directory

The JetStream store layout is the same, so nats-ceesafe opens what nats-server wrote, plain, compressed or
encrypted:

1. Stop nats-server cleanly (SIGTERM, or SIGUSR2 for lame duck mode first). Make sure it has exited.
2. Back up the store directory.
3. Start nats-ceesafe with the same configuration file, so the same `store_dir` and encryption key.
4. Check (below).

`store_dir` means the same thing to both: with `store_dir: "/data/jetstream"` each keeps its files in
`/data/jetstream/jetstream`. If you pass `-sd` on the command line instead, give the same value.

Never run both servers on one store directory at the same time.

### Going back

The same steps in reverse: stop nats-ceesafe, start nats-server on the same directory. Store directories written by
nats-ceesafe are read by nats-server; this is checked for every release, plain, ChaCha20 and AES, with compressed
streams in each.

## 3. A cluster: one node at a time

nats-ceesafe and nats-server nodes can run in one cluster, so a cluster moves over without downtime:

1. Pick a node. Put it in lame duck mode (SIGUSR2) so its clients move to the other nodes, and let it exit.
2. Start nats-ceesafe on that node with the same configuration and store directory.
3. Wait until it has rejoined: it shows in `nats server list`, and its streams have caught up (`nats stream report`
   shows every replica current).
4. Repeat with the next node.

Clustered JetStream in nats-ceesafe is marked experimental. It has been checked in mixed clusters, with
nats-ceesafe as each one of three servers and as all three, through leader changes, rolling restarts and a 24-hour
soak with servers killed on a schedule. Still, run the roll in staging first, and keep a node's previous executable
at hand until the cluster has been stable for a while.

The same holds for gateways and leaf nodes: either end of a link can be either server.

## 4. Clients

Nothing changes for clients. They see the same protocol, the same `INFO` (it advertises version 2.16.0), the same
errors and the same JetStream API. Connection URLs, credentials, TLS settings and inbox prefixes stay as they are.

## What to check afterwards

| Check | How |
|---|---|
| The server started with no refusal and the expected listeners | the startup log |
| Clients reconnected | `/connz`, or `nats server request connections` with a system user |
| Streams and consumers are all there, with the same message counts | `nats stream ls`, `nats stream report`, `nats consumer report <stream>` |
| KV buckets and object stores read back | `nats kv ls`, `nats kv get`; `nats object ls` |
| JetStream limits as expected | `/jsz`, under `config` |
| Memory use fits the host | the process's resident size once streams are loaded |

The last check matters: nats-ceesafe holds every message of a file stream in memory, where nats-server keeps an
index and a cache. A server that ran comfortably on nats-server may need more memory. Work out the figure before
the move with the [production checklist](/guide/operations/production).
