# JetStream

Core NATS delivers a message to the subscribers that are connected when it is published, and then forgets it. JetStream is the persistence layer built into the server. It stores messages, keeps them for as long as you configure, and lets applications read them later, at their own pace, with acknowledgements.

nats-ceesafe implements JetStream with the same API, the same subjects and the same JSON as nats-server. Clients written for nats-server's JetStream, such as nats.go and the `nats` CLI, work against it unchanged.

## What JetStream adds

### Streams

A stream is a named store of messages. It is configured with a list of subjects. Every message published on one of those subjects is stored in the stream and given a sequence number. The publisher can ask for an acknowledgement (a `PubAck`), which the server sends once the message is stored.

A stream has limits: a number of messages, a number of bytes, an age, a number of messages per subject. When a limit is reached, the stream either discards its oldest messages or refuses new ones. A stream is kept in memory or in files.

### Consumers

A consumer is a view of a stream that tracks what has been delivered and what has been acknowledged. Several consumers can read the same stream independently.

- A **pull** consumer gives messages to clients that ask for them, in batches.
- A **push** consumer sends messages to a deliver subject as they arrive.
- A **durable** consumer has a name and stays until it is deleted. An **ephemeral** consumer is removed after a period without activity.

### Acknowledgements and redelivery

With an ack policy other than `none`, the consumer waits for each delivered message to be acknowledged. A message that is not acknowledged within the ack wait is delivered again, up to a maximum number of deliveries. A client can also reject a message (`-NAK`), ask for more time (`+WPI`) or stop its redelivery (`+TERM`).

### Replay

Because messages are stored, a new consumer can start anywhere in the stream: from the first message, from the last, from a given sequence, from the last message of each subject, or only with messages published from now on.

### Key-value and object stores

The key-value store and the object store are conventions built on streams. A bucket is a stream (`KV_<bucket>` or `OBJ_<bucket>`), and keys and objects are subjects in it. The server needs no special support for them beyond the stream features they use. See [key-value and object stores](/guide/jetstream/kv-and-object-store).

## The JetStream API

JetStream is managed with requests on subjects under `$JS.API.>`. Each request is a JSON document (or empty), and each answer is a JSON document. Errors carry an HTTP-like `code`, a numeric `err_code` and a `description`, as in nats-server.

| Subject | Purpose |
|---|---|
| `$JS.API.INFO` | The account's JetStream usage and limits |
| `$JS.API.STREAM.CREATE.<stream>`, `.UPDATE.<stream>`, `.DELETE.<stream>`, `.INFO.<stream>` | Manage a stream |
| `$JS.API.STREAM.NAMES`, `$JS.API.STREAM.LIST` | List streams |
| `$JS.API.STREAM.PURGE.<stream>` | Remove messages, all or by subject or sequence |
| `$JS.API.STREAM.MSG.GET.<stream>`, `$JS.API.STREAM.MSG.DELETE.<stream>` | Read or delete one message |
| `$JS.API.DIRECT.GET.<stream>` | Read messages directly, without the API's JSON wrapper |
| `$JS.API.STREAM.SNAPSHOT.<stream>`, `$JS.API.STREAM.RESTORE.<stream>` | Back up and restore a stream |
| `$JS.API.CONSUMER.CREATE.<stream>...`, `$JS.API.CONSUMER.DURABLE.CREATE.<stream>.<consumer>` | Create a consumer |
| `$JS.API.CONSUMER.INFO.<stream>.<consumer>`, `.DELETE.<stream>.<consumer>` | Inspect or delete a consumer |
| `$JS.API.CONSUMER.NAMES.<stream>`, `$JS.API.CONSUMER.LIST.<stream>` | List consumers |
| `$JS.API.CONSUMER.MSG.NEXT.<stream>.<consumer>` | Fetch messages from a pull consumer |
| `$JS.API.STREAM.LEADER.STEPDOWN.<stream>`, `$JS.API.CONSUMER.LEADER.STEPDOWN.<stream>.<consumer>`, `$JS.API.META.LEADER.STEPDOWN`, `$JS.API.STREAM.PEER.REMOVE.<stream>`, `$JS.API.SERVER.REMOVE` and related | Cluster operations (see [clustered JetStream](/guide/jetstream/clustered)) |

With a JetStream domain configured, the same API is also reachable as `$JS.<domain>.API.>`. See [domains](/guide/jetstream/domains).

Acknowledgements travel on `$JS.ACK.>` reply subjects that the server sets on each delivered message. Clients do not need to build them.

You rarely send these requests by hand. The `nats` CLI and the client libraries wrap them. To see one, run any `nats stream` command with `--trace`.

## What this server supports

On a single server, nats-ceesafe 1.0 supports:

- memory and file streams, with S2 compression and encryption at rest for file streams;
- every retention policy (limits, interest, work queue) and every discard policy;
- push and pull consumers, durable and ephemeral, with the `none`, `all` and `explicit` ack policies;
- direct get, purge, message delete, subject transforms, republish, sealed streams, rollups;
- per-message TTLs and subject delete markers;
- mirrors and sources, including sources in other domains;
- the key-value and object stores;
- stream snapshots and restores, compatible with nats-server's;
- JetStream limits per account, from the configuration file or from account JWTs, including tiered limits.

Clustered JetStream (replicated streams and consumers, in clusters of nats-ceesafe servers or mixed with nats-server) is also supported and marked experimental. See [clustered JetStream](/guide/jetstream/clustered).

Some features are refused with an error that names them, rather than silently ignored. The main ones are consumer pause, priority groups, the `flow_control` ack policy, `opt_start_time`, stream placement on a single server, the `pedantic` flag, a consumer's rate limit and original replay, and a stream's message counters, schedules, atomic and batch publishing. [Streams and consumers](/guide/jetstream/streams-and-consumers) has the details, and [not supported](/reference/not-supported) has the full list.

One limit matters for sizing: a file stream is held in memory as well as on disk. See [enabling JetStream](/guide/jetstream/enabling#memory-use-of-file-streams).

## Where to go next

- [Enabling JetStream](/guide/jetstream/enabling): flags, the `jetstream` block, the store directory, encryption.
- [Streams and consumers](/guide/jetstream/streams-and-consumers): every configuration field, with `nats` CLI examples.
- [Key-value and object stores](/guide/jetstream/kv-and-object-store).
- [Limits](/guide/jetstream/limits): server and account limits, and the errors when they are reached.
- [Snapshots and restore](/guide/jetstream/snapshots).
- [Clustered JetStream](/guide/jetstream/clustered) and [domains](/guide/jetstream/domains).
