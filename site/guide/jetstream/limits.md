# Limits

JetStream resources are limited at two levels: the server, which has a memory and a disk budget for all streams, and the account, which can be given its own share of those and limits on streams and consumers. Limits are checked when a stream or consumer is created or updated, and when a message is stored.

## Server limits

| Option | Meaning | Default |
|---|---|---|
| `max_memory_store` | Total bytes for memory streams | 75% of memory on Linux; 256 MiB on macOS |
| `max_file_store` | Total bytes for file streams | 75% of the store volume's free space |

Both are set in the `jetstream` block. See [enabling JetStream](/guide/jetstream/enabling#default-limits) for how the defaults are found.

When a stream is created or updated with a `max_bytes`, that amount is reserved against the server's limit for its storage type. A stream whose `max_bytes` does not fit in what is left is refused:

| Storage | Error |
|---|---|
| Memory | `insufficient memory resources available` (500, 10028) |
| File | `insufficient storage resources available` (500, 10047) |

### Server-wide limits for streams and consumers

The `limits` sub-block of `jetstream` sets limits that apply to every account, as in nats-server:

```
jetstream {
  store_dir: /data
  limits {
    max_ack_pending: 5000
    max_request_batch: 500
    default_max_consumers: 2000
    duplicate_window: "1m"
    max_ha_assets: 200
    batch {
      max_msgs: 500
      max_inflight_per_stream: 20
      max_inflight_total: 400
      timeout: "5s"
    }
  }
}
```

| Setting | Effect |
|---|---|
| `max_ack_pending` | The highest `max_ack_pending` a consumer may have, and the default when it is below 1000. A higher one is refused: `consumer max ack pending exceeds system limit of 5000` (400, 10121). |
| `max_request_batch` | The highest `max_batch` a pull consumer may have, and its default. A higher one is refused: `consumer max request batch exceeds server limit of 500` (400, 10125). |
| `default_max_consumers` | How many consumers a stream may have when neither the stream nor the account sets a maximum. The default is 1000; `-1` is no limit. |
| `duplicate_window` | The longest `duplicate_window` a stream may have, and the default when it is below two minutes. A longer one is refused: `duplicates window can not be larger then server limit of 1m0s` (500, 10052). |
| `max_ha_assets` | In a cluster, how many replicated streams and consumers (more than one replica) each server may hold. Streams and consumers of one replica are not counted. See below. |

Streams and consumers keep the values they were created with. A configuration reload may change the block (`Reloaded: JetStream limits`); the new limits apply to what is created or updated afterwards. `/jsz` and `/varz` show the block as `limits`.

### Atomic batches

The `batch` block bounds [atomic batch publish](/guide/jetstream/streams-and-consumers#atomic-batch-publish) and
[fast batch publish](/guide/jetstream/streams-and-consumers#fast-batch-publish), as in nats-server. A setting left out,
or not above zero, keeps its default; the two kinds of batch have their own defaults, and a setting applies to both.

| Setting | Default | Effect |
|---|---|---|
| `max_msgs` | 1000 | The messages one atomic batch may have. A longer one is given up: `atomic publish batch is too large: 500` (400, 10199). A fast batch has no such limit. |
| `max_inflight_per_stream` | 50 atomic, 1000 fast | The batches one stream holds at a time. One more is refused: `atomic publish too many inflight` (429, 10210), or `batch publish too many inflight` (429, 10211). |
| `max_inflight_total` | 1000 atomic, 50000 fast | The same for all the streams of the server together. |
| `timeout` | `10s` | How long a batch waits for its next message. After that it is given up: an atomic batch with an advisory, a fast batch without one. |

A reload may change them; the new values hold for the messages that come afterwards. `/jsz` and `/varz` show them as
`max_batch_size`, `max_batch_inflight_per_stream`, `max_batch_inflight_total` and `max_batch_timeout` (nanoseconds).

### max_ha_assets

Each replicated stream and each replicated consumer runs a Raft group on every server that holds it. `max_ha_assets`
bounds how many of them a server takes, as in nats-server. The meta leader keeps the count for every server, and it is
the meta leader's setting that counts, so give every server the same one.

- A new replicated stream is placed only on servers with room for it. When too few have room, the request fails:
  `no suitable peers for placement, miscellaneous issue` (400, 10005).
- A new replicated consumer needs room on each of its servers, and so does a consumer scaled up, on the servers it is
  added to. Without room the request fails: `insufficient resources` (503, 10023).
- A stream scaled up from one replica needs room, on the server it is on, for itself and for each of its consumers that
  would become replicated; the servers it is added to need the same. Without room: `insufficient resources`, or the
  placement error above.
- A consumer of an interest or work queue stream always has its stream's replicas, and counts on the stream's servers.

A refused request leaves a warning in the meta leader's log, such as `s2 (HA Asset Count: 200) exceeds max ha asset
limit for consumer orders placement on stream ORDERS`. A deleted stream or consumer, or one scaled down to one replica,
frees its place at once. Lowering the limit does not move what is already placed.

Replicated streams are placed on the servers with the fewest replicated assets first, with or without the limit.

Remember that file streams are also held in memory in nats-ceesafe 1.0. `max_file_store` does not protect the server's memory. See [memory use of file streams](/guide/jetstream/enabling#memory-use-of-file-streams).

## Which accounts have JetStream

- With no `accounts` block, or when no account has a `jetstream` entry, the default account (`$G`) has JetStream, limited only by the server.
- When at least one account has a `jetstream` entry, only those accounts have it. Other accounts get `JetStream not enabled for account` (503, 10039) for every JetStream request.
- In operator mode, an account has JetStream when its JWT gives it memory or disk storage (below).

## Account limits in the configuration file

An account's `jetstream` entry is `true`, `"enabled"`, `false`, `"disabled"`, or a map of limits. `true` and `"enabled"` give the account JetStream with no limits of its own.

```text
accounts {
  TEAM {
    jetstream {
      max_memory: 1MB
      max_file: 100MB
      max_streams: 2
      max_consumers: 1
      max_ack_pending: 100
      max_bytes_required: true
      store_max_stream_bytes: 50MB
    }
    users [ { user: team, password: pw } ]
  }
}
```

| Key | Aliases | Meaning |
|---|---|---|
| `max_memory` | `max_mem`, `mem`, `memory` | Bytes of memory storage for the account's streams. |
| `max_file` | `max_store`, `max_disk`, `store`, `disk` | Bytes of file storage. |
| `max_streams` | `streams` | Most streams. |
| `max_consumers` | `consumers` | Most consumers per stream. |
| `max_ack_pending` | | The highest `max_ack_pending` a consumer may set. |
| `max_bytes_required` | `max_stream_bytes`, `max_bytes` | `true` or `false`: whether every stream must set `max_bytes`. |
| `mem_max_stream_bytes` | `memory_max_stream_bytes` | Largest `max_bytes` for one memory stream. |
| `disk_max_stream_bytes` | `store_max_stream_bytes` | Largest `max_bytes` for one file stream. |

A key that is not set means no limit. `cluster_traffic` is refused as not supported yet, and any other key as `unknown field`.

On a server that is not clustered, the accounts' memory and file limits, added up, must fit within the server's at start-up. If they do not, JetStream does not start:

```text
[FTL] Can't start JetStream: Error enabling jetstream on configured accounts: insufficient memory resources available (10028)
```

`nats account info` shows an account's usage against its limits:

```text
      Configuration Requirements:

        Stream Requires Max Bytes Set: true
         Consumer Maximum Ack Pending: 100

      Stream Resource Usage Limits:

                               Memory: 0 B of 1.0 MiB
                    Memory Per Stream: Unlimited
                              Storage: 0 B of 100 MiB (20 MiB reserved)
                   Storage Per Stream: 50 MiB
                              Streams: 2 of 2
                            Consumers: Maximum 1 per stream
```

## Account limits from JWTs

In [operator mode](/guide/security/operator-mode), an account's JetStream limits come from its JWT, as nats-server reads them. The JWT's `jetstream` limits have the fields `mem_storage`, `disk_storage`, `streams`, `consumer`, `max_ack_pending`, `mem_max_stream_bytes`, `disk_max_stream_bytes` and `max_bytes_required`. JetStream is enabled for the account when memory or disk storage is not 0.

With `nsc`:

```sh
nsc edit account TEAM --js-mem-storage 1G --js-disk-storage 10G --js-streams 10 --js-consumer 100
```

### Tiered limits

Limits can instead be given per replica count, as tiers named `R1`, `R3` and so on. A stream counts against the tier for its number of replicas, and its consumers too. A JWT with tiers has no flat limits (`nsc` refuses to add a tier to an account that has them).

```sh
nsc edit account TEAM --js-tier 1 --js-mem-storage 1G --js-disk-storage 10G
nsc edit account TEAM --js-tier 3 --js-mem-storage 512M --js-disk-storage 5G
```

A stream whose replica count has no tier, in an account that has only tiered limits, is refused with `no JetStream default or applicable tiered limit present` (400, 10120).

With flat limits, a replicated stream reserves its `max_bytes` once per replica: an R3 stream with `max_bytes` of 1 GB counts 3 GB against the account. Within a tier, the tier's limit already accounts for the replicas.

When an account's JWT is updated, the server applies the new limits to the account.

## When a limit is reached

| Situation | Error |
|---|---|
| A stream's `max_bytes` does not fit in the account's (or the server's) memory | `insufficient memory resources available` (500, 10028) |
| The same for file storage | `insufficient storage resources available` (500, 10047) |
| The account has `max_bytes_required` and the stream has no `max_bytes` | `account requires a stream config to have max bytes set` (400, 10113) |
| `max_bytes` above the per-stream maximum | `stream max bytes exceeds account limit max stream bytes` (400, 10122) |
| One stream too many | `maximum number of streams reached` (400, 10027) |
| One consumer too many on a stream | `maximum consumers limit reached` (400, 10026) |
| A consumer's `max_ack_pending` above the account's | `consumer max ack pending exceeds system limit of <n>` (400, 10121) |
| A published message would take the account past its storage | `resource limits exceeded for account` (400, 10002), sent in the `PubAck` |
| A tiered account without a tier for the replica count | `no JetStream default or applicable tiered limit present` (400, 10120) |

For example:

```text
$ nats stream add A3 --subjects a3 --max-bytes 10MB --defaults
nats: error: could not create Stream: maximum number of streams reached (10027)
```

A stream's own limits (`max_msgs`, `max_bytes`, `max_age` and so on) are different: reaching them discards old messages, or refuses new ones with `discard: new`. See [streams and consumers](/guide/jetstream/streams-and-consumers#limits).

## When more arrives than JetStream handles

What JetStream has not handled yet waits in memory, up to nats-server's default limits:

- **A stream's messages:** 100,000, or 128 MB. A message over that is not stored. The server logs
  `Dropping messages due to excessive stream ingest rate on '<account>' > '<stream>': IPQ len limit reached` (or
  `IPQ size limit reached`), and a publisher that asked for an acknowledgement gets status 429 with the error
  `too many requests` (429, 10167). Clients that wait for their acknowledgements never get there.
- **API requests:** 10,000, with the information requests (`INFO`, `NAMES`, `LIST`) counted apart from the others. The
  request that reaches the limit has all that wait dropped, unanswered. The server logs
  `JetStream API queue limit reached, dropping 10000 requests` and publishes an advisory on
  `$JS.EVENT.ADVISORY.API.LIMIT_REACHED` in the system account.

These limits cannot be configured yet. Acknowledgements and the servers' own messages have no limit.

## In a cluster

In a cluster, the account's limits are checked by the meta leader when it assigns a stream, against the streams already assigned to the account across the cluster, tier by tier. The servers tell each other what each account uses on them, so a publish is checked against the account's use on every server.

The check that the accounts' limits fit within the server's own (at start-up, and when an account's limits change) is made only on a server that is not clustered. A clustered server skips it, because no single member knows the cluster's total.

See [clustered JetStream](/guide/jetstream/clustered).
