# Gateways

Gateways join clusters into a super-cluster. Each server opens one gateway connection to each other cluster, and
messages cross only where the other cluster has interest. For when to choose gateways over a larger cluster, see
[Clusters, gateways and leaf nodes](/guide/concepts/topologies).

## Two clusters joined

This example joins cluster `east` (servers e1 and e2) and cluster `west` (servers w1 and w2). Only e1 is shown; the
other servers follow the same pattern.

```text
# e1.conf
server_name: e1
listen: 0.0.0.0:4222

cluster {
  name: east
  listen: 0.0.0.0:6222
  routes: [ nats://e1.example.net:6222, nats://e2.example.net:6222 ]
}

gateway {
  name: east
  listen: 0.0.0.0:7222
  gateways: [
    { name: east, urls: [ "nats://e1.example.net:7222", "nats://e2.example.net:7222" ] }
    { name: west, urls: [ "nats://w1.example.net:7222", "nats://w2.example.net:7222" ] }
  ]
}
```

The west servers name `west` in both blocks and list the same two gateways. Listing a cluster's own gateway is
allowed; it lets the same `gateways` list be copied to every server.

A cluster of one server needs no `cluster` block. The gateway name then serves as the cluster name.

Once the servers are up, a request sent on a server in `east` is answered by a responder in `west`, and the reply
finds its way back without further configuration.

## The `gateway` block

| Key | Meaning |
|---|---|
| `name` | The name of this server's cluster in the super-cluster. Required whenever the block sets a port. It may not contain spaces, and it must equal `cluster.name` when the server has a cluster name. |
| `listen` | `host:port` to accept gateway connections on. |
| `host`, `net` | The host part on its own. |
| `port` | The port on its own. |
| `authorization` | The user and password other clusters' servers must present (see below). |
| `gateways` | The remote gateways to dial: a list of `{ name, url }` or `{ name, urls }` entries. |
| `tls` | TLS for all gateway connections of this server (see below). |
| `advertise` / `gateway_advertise` | The `host:port` other clusters are told to reach this gateway at, instead of the listener's address. The start line then says `Advertise address for gateway "<name>" is set to <host:port>`. |
| `reject_unknown_cluster` | `true` refuses an inbound gateway from a cluster not known here, and ignores other clusters' gossip about unknown ones. `reject_unknown` is the same key. |

Any key not listed on this page is refused with `unknown field`.

The configuration is checked at startup:

- `gateway has no name` when a port is set without a name;
- `cluster name conflicts between cluster and gateway definitions` when the two names differ;
- `gateway "X" has no URL`, or `gateway in the list N has no name`, for an incomplete entry in `gateways`.

### Remote gateways

Each entry in `gateways` names a cluster and gives one or more URLs of its gateway ports. URLs need a port, and may
carry a user and password: `nats://gw:secret@w1.example.net:7222`. The server tries the URLs in turn, and tries
again after a connection ends.

Configured gateways are first dialled about a second after the server starts.

An entry accepts only `name`, `url` and `urls`. A `tls` block inside an entry is refused: `gateway tls is not
supported yet`. Put TLS in the `gateway` block itself instead.

### Implicit gateways

A server does not need to list every cluster. When it connects to a gateway, the remote side tells it which other
gateways it knows, with their URLs. The server then dials those clusters as well, and passes what it learns to the
other servers of its own cluster over the routes. These learned gateways are called implicit. An implicit gateway
none of whose URLs answers is forgotten.

With `reject_unknown_cluster: true`, a server accepts only the clusters in its own `gateways` list.

### Authorization

```text
gateway {
  name: east
  listen: 0.0.0.0:7222
  authorization {
    user: gw
    password: secret
  }
  gateways: [
    { name: west, url: "nats://gw:secret@w1.example.net:7222" }
  ]
}
```

A gateway accepts a single `user` (or `username`) and `password` (or `pass`). `timeout` is the seconds an accepted
gateway has to send its `CONNECT` (2 by default, the TLS timeout plus one with TLS), with or without a user, as in
nats-server; one that does not gets `-ERR 'Authentication Timeout'` and is closed. A list of
`users`, `nkeys` or a `token` is refused, as in nats-server: `Gateway authorization does not allow multiple users`
and `Gateway authorization does not support tokens`, and an `auth_callout` gives `Gateway authorization does not
support callouts`. `permissions`, `default_permissions` and `proxy_required` are read and have no effect on gateways,
as in nats-server.

### TLS

A `tls` block in `gateway` makes every gateway connection, inbound and outbound, start TLS at once. Both sides present
certificates, as with routes.

```text
gateway {
  name: east
  listen: 0.0.0.0:7222
  tls {
    cert_file: "/etc/nats/gw-cert.pem"
    key_file:  "/etc/nats/gw-key.pem"
    ca_file:   "/etc/nats/ca.pem"
  }
  gateways: [ { name: west, url: "nats://w1.example.net:7222" } ]
}
```

The certificates are loaded at startup, so a bad file is a configuration error. See [TLS](/guide/security/tls) for the
keys.

### Dialling again

A gateway none of whose URLs answers is dialled again after a second, or with `connect_backoff: true` after twice
the last delay, up to 30 seconds. An implicit gateway is given up after `connect_retries` more rounds (0 unless set;
shown in `/varz`), unless a connection from it is up.

### Write deadline

A link whose peer stops reading is caught by the write deadline as a client is (see
[Messages](/guide/concepts/messaging)): the block's `write_deadline`, else the top-level one (default 10 s), and the
block's `write_timeout`, whose default for links is `retry`: the link is kept while the write moves, and closed
(`Slow Consumer (Write Deadline)`) when nothing was written within a deadline.

## How messages cross

- **Interest only.** A server tells the other clusters which subjects its own cluster has subscribers for, and they
  send it only matching messages. This server puts each account in interest-only mode as soon as a gateway
  connection is up, rather than starting in nats-server's optimistic mode and switching later. A nats-server on the
  other side understands both.
- **One hop.** A message published in a cluster goes to each other cluster with interest once. A message that came
  in over a gateway goes no further than the receiving cluster.
- **Replies.** A reply subject is rewritten with a `_GR_.` prefix that names the requester's cluster and server, so
  the answer goes straight back to the right cluster.
- **Queue groups.** A queue group with members in the publisher's cluster is served there. Only when it has no member
  there does a message go to another cluster's members.

## Mixed super-clusters

Gateways work between nats-ceesafe and nats-server in any arrangement: clusters of either kind, or clusters that are
themselves mixed. This is checked by running the same client programs against all-nats-server and mixed
super-clusters.

## Things to know

- A server with a gateway and a leafnode port must name its system account (`system_account`).
- A server without a `gateway` block that hears of another cluster's gateway over a route logs `Received
  information about gateway "<name>" from <server id>, but gateway is not configured` and ignores it. Give every
  server of a cluster the same `gateway` block.

- When the gateway listens on `0.0.0.0`, the URL it gives other clusters is `0.0.0.0:port`. nats-server picks one of
  the machine's addresses instead. Set `host` (or `listen` with a real address), or list every cluster in every
  server's `gateways`, so that gossip does not hand out an address nobody can reach.
- When a server joins this cluster or leaves it, the cluster's gateway URLs change, and each server sends its INFO
  again on its inbound gateway connections, as nats-server does. The other cluster's servers then know the URLs as
  they are now: a server that left is no longer among those they dial, nor in their `/varz`.
- `/gatewayz` shows the gateway connections. Its `host` is the listen host as configured, `0.0.0.0` when none.
- The log lines for gateways differ from nats-server's.
