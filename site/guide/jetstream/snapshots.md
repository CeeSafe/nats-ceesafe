# Snapshots and restore

A stream can be copied out of a running server as a snapshot, and loaded back into the same server or another one with a restore. A snapshot holds the stream's configuration and state, its messages, and (unless left out) its consumers with their delivery and ack state.

nats-ceesafe makes and reads snapshots in the same format as nats-server. A snapshot taken from one server can be restored on the other.

## With the nats CLI

```sh
# Write ORDERS to the directory ./backups/orders
nats stream backup ORDERS ./backups/orders
```

```text
Received 931 B compressed data in 1 chunks for stream "ORDERS" in 1ms, 1.6 KiB uncompressed
```

The directory holds two files: `backup.json`, the stream's configuration as the CLI saved it, and `stream.arc.s2`, the snapshot itself.

```sh
# Load it back
nats stream restore ./backups/orders
```

A restore makes the stream: a stream of that name must not exist. If it does, the CLI stops with `Stream "ORDERS" already exist`, and a direct API request is refused with `stream name already in use, cannot restore` (400, 10130).

Useful options:

| Command | Option | Effect |
|---|---|---|
| `nats stream backup` | `--no-consumers` | Leave the consumers out. |
| `nats stream backup` | `--chunk-size`, `--window-size` | How the server sends the snapshot (below). |
| `nats stream backup` | `--check` | Ask for a health check first. Accepted by this server. |
| `nats stream restore` | `--config` | Restore with a different stream configuration. |
| `nats stream restore` | `--replicas`, `--cluster`, `--tag` | Place the restored stream in a cluster. |

Key-value and object store buckets are streams, so they are backed up and restored as `KV_<bucket>` and `OBJ_<bucket>`.

## The API

### Snapshot

A request on `$JS.API.STREAM.SNAPSHOT.<stream>` starts a snapshot. Its fields:

| Field | Meaning |
|---|---|
| `deliver_subject` | Required. Where the chunks are sent. |
| `no_consumers` | Leave the consumers out. |
| `chunk_size` | Bytes per chunk. Default 128 KiB. |
| `window_size` | Most bytes of chunks sent and not yet acknowledged. Default 8 MiB. |
| `jsck` | Accepted. |

The server answers the request with the stream's configuration and state, then sends the snapshot to the deliver subject in chunks. Each full chunk has a reply subject under `$JS.SNAPSHOT.ACK.`; the receiver answers it to free room in the window. The last, shorter chunk has no reply. An empty message then ends the snapshot: with a `204` status once at least one full chunk went, or with `408` if the acknowledgements stop for 5 seconds or the receiver goes away.

The server builds the snapshot as it sends it, reading from the store. It does not stage a copy on disk first.

### Restore

A request on `$JS.API.STREAM.RESTORE.<stream>` carries the stream's configuration. The answer names a subject (`$JS.SNAPSHOT.RESTORE.<stream>.<id>`) to which the client sends the snapshot in chunks. Each chunk has a reply subject, which the server answers with an empty message. An empty message ends the upload, and its reply receives the outcome: the restored stream's information, or an error.

The server reads the snapshot as the chunks arrive. The stream is created as soon as the stream's state has been read, and starts working (subscribed, with its consumers) when the snapshot ends. If no chunk arrives for 5 seconds, the restore stops.

The stream name in the subject must match the configuration's (`stream name in subject does not match request`, 10056), and may not contain path separators (10128). The account's JetStream limits apply as for a stream create. See [limits](/guide/jetstream/limits).

## Snapshot format

The current format, which both servers write, is an archive with the magic bytes `NATSARC1`. It holds:

1. `state.json`, the stream's state;
2. one entry per consumer (`consumers/<name>`), with its configuration and state;
3. one entry per message: its subject, time, sequence, headers and payload;
4. an empty entry that ends the archive.

The archive is compressed with S2 (the framed stream format, in blocks of 1 MiB) before it is sent, which is why the CLI's file is named `stream.arc.s2`.

### Older snapshots

nats-server 2.12 produced snapshots in an older form: a tar archive of the stream's file store directory, compressed with S2. nats-ceesafe accepts those on restore as well. After decompressing, it tells the two forms apart by the `NATSARC1` magic bytes; an older snapshot is read whole, written out as the stream's directory and loaded from it. It does not produce snapshots in the older form.

## In a cluster

Snapshots and restores work in a cluster, including a cluster that mixes nats-ceesafe and nats-server.

- A snapshot of a replicated stream is made by its leader. The consumers' states are asked of their own leaders, which may be on other servers.
- A restore goes through the meta leader, which assigns the stream to its peers. The stream's first leader fills its copy from the snapshot, and the requester gets its answer when the restore is complete.

Use `nats stream restore --replicas 3` to restore a stream as R3, whatever its replica count when it was backed up. See [clustered JetStream](/guide/jetstream/clustered).

## Compatibility

Snapshots are exchangeable with nats-server in both directions. For example, a `nats stream backup` taken from nats-ceesafe restores on nats-server, and one taken from nats-server restores on nats-ceesafe, with the same messages.

This makes backup and restore a way to move single streams between the two servers. To move a whole server, you can also stop it and start the other server on the same store directory. See [enabling JetStream](/guide/jetstream/enabling#the-store-directory) and [migrating](/guide/operations/migrating).
