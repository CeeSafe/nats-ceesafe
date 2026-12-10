# Clusters, gateways and leaf nodes

One server is enough for many systems. When it is not, NATS servers can be linked in three ways. Each link type
solves a different problem, and they can be combined. nats-ceesafe speaks all three with the same wire protocols as
nats-server, so a topology may mix servers of both kinds.

## The three kinds of link

| Link | Joins | Configured in | Typical use |
|---|---|---|---|
| Route | Servers into one cluster | `cluster` | Availability and capacity in one place |
| Gateway | Clusters into a super-cluster | `gateway` | Several regions or data centres |
| Leaf node | One server or cluster to another, as a client-like spoke | `leafnodes` | Edge sites, separate security domains |

### Routes: a cluster

A cluster is a group of servers that behave as one. Every server keeps a route to every other server, so the routes
form a full mesh. A client may connect to any member, and a message published on one server reaches subscribers on
all of them.

You do not have to list every member in every configuration. Each server needs at least one *seed* route; the
servers then tell each other about the rest (this is called gossip), and the mesh fills itself in. Clients also learn
the other members' client addresses, so they can reconnect elsewhere when their server stops.

Routes carry all interest within the cluster. A route adds one hop at most: a message that arrives over a route is
never forwarded over another route. This is why the mesh must be complete.

Use a cluster when you want the service to survive the loss of a server, or when one server cannot carry the load.
Clustered JetStream, with replicated streams, also runs on a cluster.

See [Clusters (routes)](/guide/clustering/routes).

### Gateways: a super-cluster

A full mesh grows quickly: ten servers need forty-five routes. It also assumes the servers are close to each other.
Gateways join whole clusters instead. Each server opens one gateway connection to each other cluster, and a message
crosses to another cluster only if that cluster has said it has interest in the subject. The joined clusters are
called a super-cluster.

Each cluster in a super-cluster has a name, and the gateway name and the cluster name are the same thing. A server
learns about clusters it was not configured with from the clusters it reaches (implicit gateways), so every cluster
does not have to list every other.

Use gateways to connect clusters in different regions or data centres, where you want each cluster to keep its own
traffic local and pass on only what the other side has asked for.

See [Gateways](/guide/clustering/gateways).

### Leaf nodes: extending a server or cluster

A leaf node is a server that connects out to another server, the hub, much as a client does. The leaf keeps its own
clients, users and accounts. The link binds one account on each side: messages flow between the account the leaf
connection authenticated as on the hub and the local account the leaf names.

Because the leaf authenticates like a client, the hub's operators need not trust or manage the leaf's users. The leaf
may be a single server or a whole cluster, and the hub may be a cluster too. A leaf can dial the hub over plain TCP,
TLS or WebSocket, which helps when only HTTPS ports are open on the way out.

Use leaf nodes for edge sites, for networks you do not control, and when you want local traffic to stay local even
if the link to the hub is down. JetStream can run on both sides of a leaf link, each side in its own
[domain](/guide/jetstream/domains).

See [Leaf nodes](/guide/clustering/leaf-nodes).

## Choosing between them

- **One site, more availability or capacity:** a cluster of three or more servers.
- **Several sites, each with its own cluster:** a super-cluster joined by gateways.
- **A remote site, an edge device, or a separate security domain:** a leaf node connected to a hub.
- **All of the above:** leaf nodes may connect to any server of a super-cluster, and each cluster in it may have any
  number of servers.

## Mixed topologies with nats-server

nats-ceesafe uses the route, gateway and leaf node protocols as nats-server 2.16 speaks them. Its servers can be
members of a cluster that also holds nats-server servers, and its clusters can be joined by gateways to nats-server
clusters, or act as hub or leaf for a nats-server. These mixes are part of how the server is checked: the same
client programs are run in all-nats-server and mixed topologies and their results compared (see
[How it is checked](/reference/how-it-is-checked)).

A mixed cluster can also run clustered JetStream, with nats-ceesafe servers taking part in the same meta group and
stream groups as nats-server. See [Clustered JetStream](/guide/jetstream/clustered).

## What is not there yet

- The monitoring endpoints `/routez`, `/gatewayz` and `/leafz` are not served. See
  [Monitoring and the system account](/guide/running/monitoring).
- Some tuning keys in the `cluster`, `gateway` and `leafnodes` blocks are accepted but not acted on; nats-server's
  defaults apply. Each page in this section lists them.
- The log lines for routes and gateways differ from nats-server's.
