# Clustered JetStream

In a cluster, JetStream can keep several copies of a stream on different servers, so that the stream survives the
loss of a server. nats-ceesafe implements clustered JetStream as nats-server 2.16 does, with the same Raft groups and
the same API, and its servers can share a JetStream cluster with nats-server servers.

::: warning Experimental
Clustered JetStream is marked **experimental** in 1.0.0. It is checked step by step against nats-server in mixed
clusters, and is part of every release's gates, but some parts are not implemented yet (listed at the end of this
page). Test it with your own workload before relying on it.
:::

## Enabling it

Enable JetStream on every server of a [cluster](/guide/clustering/routes). Two more settings are required, and the
server refuses to start without them:

- `server_name`, unique for each server; without it: ``jetstream cluster requires `server_name` to be set``;
- `cluster.name`; without it: ``jetstream cluster requires `cluster.name` to be set``.

```text
# n1.conf
server_name: n1
listen: 0.0.0.0:4222

jetstream {
  store_dir: "/var/lib/nats"
}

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

`n2.conf` and `n3.conf` differ only in `server_name`. Three servers is the usual minimum: a replicated group needs a
majority of its members to make progress, so three servers survive the loss of one.

The rest of the `jetstream` block works as on one server; see [Enabling JetStream](/guide/jetstream/enabling).

## The meta group

All JetStream servers of a cluster form one Raft group, the *meta group*. Its leader, the *meta leader*, decides where
each stream and consumer is placed and records those decisions, called assignments, in the meta group's log. Every
server reads the log and creates the streams and consumers assigned to it.

Most JetStream API requests that create, change or delete something are answered by the meta leader. If there is no
meta leader, for example while a majority of the servers is down, those requests are not answered until one is
elected.

## Replicated streams

A stream's `num_replicas` (the `nats` CLI's `--replicas`) sets how many servers hold it. A stream with more than one
replica has its own Raft group; the group's leader takes the publishes, proposes each message to the group, and acks
the publisher once a majority has stored it.

```sh
nats stream add ORDERS --subjects 'orders.>' --replicas 3 --storage file --defaults
nats stream info ORDERS
```

`nats stream info` then shows the group, its leader and the state of each replica.

A stream with one replica (R1) has no Raft group; it lives on a single server chosen by the meta leader.

## Replicated consumers

A consumer of a replicated stream is replicated as well, with its own Raft group, so that its delivery and
acknowledgement state survives a server's loss. By default a consumer has as many replicas as its stream. It may ask
for fewer; a larger number is treated as the stream's. An ephemeral consumer created the old way on a limits stream has one replica.

On an `interest` or `workqueue` stream, an acknowledged message is removed once the consumer's group has stored the
acknowledgement and no other consumer needs the message. The stream's leader then removes it from every replica. Up to
1.0.12 only the consumer's leader removed it from its own copy, so the replicas differed: the stream's message count
changed with its leader, and a new consumer could get finished messages again. Servers upgraded from there remove what was
left behind when they start.

## Placement

A stream's `placement` limits which servers may hold it:

- `cluster`: the cluster to place it in;
- `tags`: tags that every chosen server must have.

A server's tags come from the top-level `server_tags` option, a string or a list of strings. Tags are compared in
lower case.

```text
server_name: n1
server_tags: [ "az:1", "ssd" ]
```

```sh
nats stream add ORDERS --subjects 'orders.>' --replicas 3 --tag ssd --defaults
```

A server tagged `!jetstream` takes no streams or consumers.

`jetstream { unique_tag: "az:" }` spreads each group over servers whose tags with that prefix differ, as in nats-server:
with servers tagged `az:1`, `az:1`, `az:2` and `az:3`, a stream of three replicas gets one server of each zone. A server
with no tag of the prefix is not chosen, and a stream that needs more distinct tags than there are is refused: `no
suitable peers for placement, server tag not unique`. A stream's placement tag that begins with the prefix turns the rule
off for that stream. It is the meta leader's setting that counts, so give every server the same one.

When placement cannot be satisfied (not enough servers online, with the tags, or with room), the request fails with
nats-server's error.

## Leaders and stepdowns

Each group, the meta group included, elects its leader. A leader can be asked to step down, and a new leader is
elected among the others:

| Request | Subject | `nats` CLI |
|---|---|---|
| A stream's leader | `$JS.API.STREAM.LEADER.STEPDOWN.<stream>` | `nats stream cluster step-down <stream>` |
| A consumer's leader | `$JS.API.CONSUMER.LEADER.STEPDOWN.<stream>.<consumer>` | `nats consumer cluster step-down <stream> <consumer>` |
| The meta leader | `$JS.API.META.LEADER.STEPDOWN` | `nats server cluster step-down` |

The meta leader's stepdown must come from the system account. It may name a preferred server, or a cluster and tags
to pick from; otherwise a random online peer is chosen.

## Scaling a stream

Changing a stream's `num_replicas` with a stream update scales it up or down:

```sh
nats stream edit ORDERS --replicas 1
```

The meta leader records where the group is to go, and the stream's leader moves it there one peer at a time: new
peers are added once they have caught up, and old ones removed. The stream's consumers follow once the stream has
settled.

## Removing a peer

A server can be taken out of one stream's or consumer's group, and the meta leader places a replacement where it can:

| Request | Subject |
|---|---|
| Remove a peer from a stream | `$JS.API.STREAM.PEER.REMOVE.<stream>` |
| Move a stream off a peer | `$JS.API.STREAM.PEER.EVACUATE.<stream>` |
| Remove a peer from a consumer | `$JS.API.CONSUMER.PEER.REMOVE.<stream>.<consumer>` |
| Move a consumer off a peer | `$JS.API.CONSUMER.PEER.EVACUATE.<stream>.<consumer>` |

A removal fails with an error when no replacement can be placed.

## Removing or evacuating a server

Before taking a server out of service for good, move its JetStream assets elsewhere or remove it from the meta group.
Both requests come from the system account, and name the server by `peer` (its name) or `peer_id`:

| Request | Subject | `nats` CLI |
|---|---|---|
| Move every stream off the server | `$JS.API.SERVER.EVACUATE` | `nats server cluster evacuate` |
| Remove the server from the meta group | `$JS.API.SERVER.REMOVE` | `nats server cluster peer-remove` |

An evacuation moves each stream on the server to another server where placement allows. A stream that can go
nowhere else, such as one held there by a tag only that server has, is left in place.

A removal is answered once the meta group has committed it. The removed server publishes
`$JS.EVENT.ADVISORY.SERVER.REMOVED` and stops its JetStream, and the meta leader moves its streams elsewhere.

## Rescuing a meta group without a quorum

If a cluster has lost a majority of its servers for good, the meta group cannot elect a leader. The system account's
`$JS.API.META.RESCUE` request lowers the quorum on each server that receives it, for five minutes, so that the
survivors can elect a leader. The lost servers can then be removed as described above. The request carries
`quorum_needed`. Every server with a meta group answers with its previous and new quorum, or with the reason it
refused. It is refused while a leader is known, among other cases. The `META_RESCUE` advisory is published first, and
`/jsz` shows `rescue` while it lasts.

This is a last resort: lowering the quorum can lose data that only the missing servers held.

## Monitoring

`/jsz` reports the meta group, its leader and its members, and `/raftz` the Raft groups on a server. See
[Monitoring endpoints](/reference/monitoring).

## Mixed clusters with nats-server

A JetStream cluster may mix nats-ceesafe and nats-server servers in any proportion. They share one meta group, and
streams and consumers may be placed on, and led by, either kind. The meta group's and the stream groups' log entries,
snapshots and catch-ups are those of nats-server. Key-value and object store programs give the same results on every
mix that has been tried, with R1 and R3 buckets.

A store directory written by one server can also be read by the other.

## What is not done yet

- **Moving a stream:** a placement change of an existing stream, and cancelling a move.
- **Changing a stream's retention** policy after it is created: in a cluster the update gets no answer.
- **Ephemeral consumers that lose all their peers** are not cleaned up as nats-server does.
- **All peers offline:** a stream or consumer whose servers are all gone shows as missing after about 4 seconds,
  rather than at once, and the consumer list does not report it as offline.
- **Recovery:** a group is not reset after three failed catch-ups; the legacy JSON snapshot is not read.
- **Removed meta leader:** a meta leader that is removed does not hand its leadership over first.
- **Memory storage:** the Raft log of a memory stream's or consumer's group is kept in a file.
- **Advisories:** quorum lost, out of storage, API limit and domain leader advisories are not sent.
- **Snapshots in a cluster:** a clustered snapshot holds the stream leader's view of its consumers, not each
  consumer leader's. See [Snapshots and restore](/guide/jetstream/snapshots).

[Not supported yet](/reference/not-supported) lists everything the server refuses.
