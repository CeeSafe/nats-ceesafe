# Clusters (routes)

A cluster is a set of servers joined by routes into a full mesh. This page describes the `cluster` block, the
command-line flags that set the same things, and what this server does and does not do with them. For the idea
behind clusters, see [Clusters, gateways and leaf nodes](/guide/concepts/topologies).

## A three-server cluster

Each server gets its own client port, its own route port and the same list of seed routes. Listing every member,
itself included, is the simplest pattern: a server recognises a route that leads back to itself and stops dialling
it.

```text
# n1.conf
server_name: n1
listen: 0.0.0.0:4222

cluster {
  name: c1
  listen: 0.0.0.0:6222
  routes: [
    nats://n1.example.net:6222
    nats://n2.example.net:6222
    nats://n3.example.net:6222
  ]
}
```

`n2.conf` and `n3.conf` are the same except for `server_name`. Start each server with its file:

```sh
nats-ceesafe -c n1.conf
```

A client can then connect to any of the three. Clients are told the other members' client addresses, so a client
that loses its server reconnects to another.

Each server needs only one reachable seed. When it connects, the servers exchange what they know about the others
and complete the mesh between themselves.

## The `cluster` block

| Key | Meaning |
|---|---|
| `name` | The cluster's name. It may not contain spaces or new lines. Every member must use the same name; a route from a server with another name is refused. If no name is set, the server makes one up and adopts the name of the first peer that has one. |
| `listen` | `host:port` to accept routes on. |
| `host`, `net` | The host part on its own. |
| `port` | The port on its own. |
| `routes` | A list of seed route URLs to dial, such as `nats://host:6222`. A port is required. A URL may carry credentials: `nats://user:password@host:6222`. |
| `authorization` | The user and password other servers must present on their routes (see below). |
| `no_advertise` | `true` stops the cluster's client URLs from being sent to clients. |
| `advertise` / `cluster_advertise` | The `host:port` the other servers are told to reach this one at, when it is not the address they see (NAT, containers). |
| `pool_size` | How many route connections to keep to each other server. See [Route pooling](#route-pooling). |
| `accounts` | Accounts that each get a route of their own to every server. Duplicates are refused. |
| `compression` | S2 compression of route traffic. See [Compression](#compression). |
| `tls` | TLS for routes. See [Route TLS](#route-tls). |
| `permissions` | Which subjects this server sends and accepts interest for. See [Route permissions](#route-permissions). |

Any key that is not listed on this page is refused with `unknown field`.

### Authorization

```text
cluster {
  name: c1
  listen: 0.0.0.0:6222
  authorization {
    user: route
    password: s3cret
  }
  routes: [
    nats://route:s3cret@n1.example.net:6222
    nats://route:s3cret@n2.example.net:6222
    nats://route:s3cret@n3.example.net:6222
  ]
}
```

Routes accept a single user and password (`user` or `username`, `password` or `pass`). A list of `users`, `nkeys` or
a `token` is refused, as nats-server refuses them: `Cluster authorization does not allow multiple users` and
`Cluster authorization does not support tokens`; an `auth_callout` gives `Cluster authorization does not support
callouts`. `timeout` is the seconds an accepted route has to send its `CONNECT` (2 by default, the TLS timeout plus one
with TLS); a route that does not gets `-ERR 'Authentication Timeout'` and is closed with that reason. Without a user
there is no timer, as in nats-server. `proxy_required` is accepted and has no effect on routes, as in nats-server.

`permissions` (or `default_permissions`) in this block sets the route permissions, as the cluster block's own
`permissions` does (`import` or `publish`, `export` or `subscribe`), with nats-server's warning `setting
"permissions" within cluster authorization block is deprecated`. The cluster block's `permissions`, if it has them,
win.

### Route pooling

Since nats-server 2.10, two servers may keep several route connections between them and spread accounts over them.
`pool_size` sets how many:

| Value | Effect |
|---|---|
| not set | 3 connections to each server (the default). |
| `0` | The default, 3. |
| a positive number | That many connections to each server. |
| a negative number | One route to each server, as servers before 2.10 did. |

The accounts listed in `accounts` are *pinned*: each gets a dedicated route to every server, outside the pool. When
there is a pool, the system account gets a dedicated route as well.

All servers in a cluster should use the same pool size.

### Compression

Route traffic can be compressed with S2. The `compression` key takes a string, a boolean or a block:

```text
cluster {
  compression: s2_fast
}

cluster {
  compression: {
    mode: s2_auto
    rtt_thresholds: [10ms, 50ms, 100ms, 250ms]
  }
}
```

| Mode | Meaning |
|---|---|
| `accept` | The default. Do not ask for compression, but use it if the other server asks. |
| `off`, `disabled`, `false` | Never compress. |
| `s2_fast`, `fast`, `on`, `enabled`, `true` | S2 at its fastest level. |
| `s2_better`, `better` | S2 at a better ratio. |
| `s2_best`, `best` | S2 at its best ratio. |
| `s2_auto`, `auto` | The level is picked from the route's round-trip time. |

For `s2_auto`, `rtt_thresholds` (also `thresholds`, `rtts` or `rtt`) lists up to four ascending durations. The
default is `10ms`, `50ms`, `100ms`, `250ms`. A list that is not ascending, has more than four values, or has no
non-zero value is refused.

### Route TLS

A `tls` block inside `cluster` makes every route start TLS at once, in both directions. Both sides present a
certificate, so each server's certificate must be valid as a client certificate and a server certificate.

```text
cluster {
  name: c1
  listen: 0.0.0.0:6222
  tls {
    cert_file: "/etc/nats/route-cert.pem"
    key_file:  "/etc/nats/route-key.pem"
    ca_file:   "/etc/nats/ca.pem"
  }
  routes: [ nats://n1.example.net:6222, nats://n2.example.net:6222, nats://n3.example.net:6222 ]
}
```

The certificates are loaded at startup, so a bad file is a configuration error. `insecure: true` turns off the
dialling side's check of the peer's host name. The other TLS keys are described on the [TLS](/guide/security/tls)
page.

### Route permissions

`permissions` limits which interest crosses the routes from this server:

- `import` is what this server sends interest for, so what it receives from other servers;
- `export` is what interest it takes from other servers, so what it sends to them.

Each has `allow` and `deny` lists.

```text
cluster {
  permissions {
    import: { deny: ["secret.>"] }
    export: { deny: ["hidden.>"] }
  }
}
```

Subjects must be valid and may not name a queue group. Dynamic response permissions (`allow_responses`) are refused:
`Cluster permissions do not support dynamic responses`.

### Dialling again

A route that ends is dialled again about a second later, with a small random delay so that two servers dialling
each other do not keep colliding (`Attempting reconnect for solicited route` at debug). A dial that fails is tried
again after a second, or with `connect_backoff: true` after twice the last delay, up to 30 seconds.

A route learned from another server (an implicit route) is dialled again after a failed dial only `connect_retries`
times (0 unless set), then given up until a server tells of it again. One that ends is dialled again at once,
unless the server it led to has another route here.

`ping_interval` (at most 30 seconds) and `ping_max` set the routes' pings, as for clients.

### Write deadline

A link whose peer stops reading is caught by the write deadline as a client is (see
[Messages](/guide/concepts/messaging)): the block's `write_deadline`, else the top-level one (default 10 s), and the
block's `write_timeout`, whose default for links is `retry`: the link is kept while the write moves, and closed
(`Slow Consumer (Write Deadline)`) when nothing was written within a deadline.

## Command-line flags

The same settings can be given on the command line, as with nats-server:

| Flag | Meaning |
|---|---|
| `--cluster nats://user:pass@host:port` | Where to accept routes, and the user and password they must present (none when left out). `--cluster_listen` is the same flag. |
| `--routes url,url,...` | Seed routes, comma-separated, each with that user and password if there is one. |
| `--cluster_name name` | The cluster's name. |
| `-n`, `--name`, `--server_name` | The server's name. |

```sh
nats-ceesafe -p 4222 -n n1 --cluster nats://0.0.0.0:6222 --cluster_name c1 \
  --routes nats://n2.example.net:6222,nats://n3.example.net:6222
```

::: danger
Releases before 1.0.11 ignore the user and password in `--cluster` and accept every route. Upgrade, or use the file's
`authorization`.
:::

Flags are applied after the configuration file. See [Command line](/reference/command-line) for every flag.

## Mixed clusters with nats-server

A cluster may hold nats-ceesafe and nats-server servers in any mix. They use the same route protocol, including
pooling, pinned accounts, compression, TLS and permissions, and clients see a single cluster. The mixed case is part
of the regular checks: client programs are run against all-nats-server clusters and mixed ones, and their output
compared.

Keep the cluster-wide settings the same on every member, whatever its implementation: the cluster name, the pool
size, the pinned accounts and the route credentials.

## Things to know

- The system account works across the cluster: its requests and events reach every server. See
  [Monitoring and the system account](/guide/running/monitoring).
- `/routez` shows the route connections, one entry for each pooled connection and each account's own route.
- The log lines for routes differ from nats-server's.
- To run JetStream in the cluster, every server also needs `server_name` and the cluster a `name`. See
  [Clustered JetStream](/guide/jetstream/clustered).
