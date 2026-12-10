# Key-value and object stores

The key-value store and the object store are client-side conventions on top of streams. The server stores the messages and answers the stream requests. The client library turns them into keys, values, revisions and objects. Because nats-ceesafe implements the stream features these conventions rely on, the key-value and object stores of nats.go and the `nats` CLI work against it as they do against nats-server.

The examples on this page were run with the `nats` CLI against nats-ceesafe 1.0.

## Key-value store

### How a bucket is stored

A bucket named `CONFIG` is a stream named `KV_CONFIG`. Each key is a subject under `$KV.CONFIG.`, and each value is a message on it. The stream that `nats kv add CONFIG --history 5 --ttl 1h --compress` creates has, among others:

| Stream field | Value | Why |
|---|---|---|
| `subjects` | `$KV.CONFIG.>` | One subject per key. |
| `max_msgs_per_subject` | `5` | The history kept per key. |
| `max_age` | 1 hour | The bucket's TTL. |
| `discard` | `new` | |
| `allow_rollup_hdrs` | `true` | A purge rolls a key up to a single marker. |
| `deny_delete` | `true` | Values are removed with delete and purge markers, not by deleting messages. |
| `allow_direct` | `true` | Reads use direct gets. |
| `compression` | `s2` | From `--compress`. |

A key's revision is the stream sequence of its latest value.

### Working with keys

```sh
nats kv add CONFIG --history 5
nats kv put CONFIG app.colour blue
nats kv put CONFIG app.colour green
nats kv get CONFIG app.colour
```

```text
CONFIG > app.colour revision: 2 created @ 2026-12-10 09:10:17

green
```

| Operation | Command | How it maps onto the stream |
|---|---|---|
| Put | `nats kv put CONFIG k v` | Publish on `$KV.CONFIG.k`. |
| Get | `nats kv get CONFIG k` | Direct get of the last message on the subject. |
| Create | `nats kv create CONFIG k v` | Publish with an expected last subject sequence of 0. Fails if the key exists. |
| Update | `nats kv update CONFIG k v <revision>` | Publish with the expected last subject sequence set to the revision. |
| Delete | `nats kv del CONFIG k` | Publish a delete marker. History is kept. |
| Purge | `nats kv purge CONFIG k` | Publish a purge marker with a rollup, removing the key's history. |
| History | `nats kv history CONFIG k` | Read every message on the subject. |
| Keys | `nats kv ls CONFIG` | Read the last message of each subject. |
| Watch | `nats kv watch CONFIG` | An ordered push consumer on the bucket's subjects. |

A create on a key that exists fails with the expected-sequence error:

```text
$ nats kv create CONFIG app.colour red
nats: error: nats: nats: API error: code=400 err_code=10071 description=wrong last sequence: 2: key exists
```

An update with the right revision succeeds, and `nats kv history` then shows every revision:

```text
│ app.colour │        1 │ PUT │ 2026-12-10 09:10:17 │ 4      │ blue  │
│ app.colour │        2 │ PUT │ 2026-12-10 09:10:17 │ 5      │ green │
│ app.colour │        4 │ PUT │ 2026-12-10 09:10:17 │ 3      │ red   │
```

A watcher prints each change as it happens, deletes and purges included:

```text
[2026-12-10 09:10:17] DELETE CONFIG > app.size
[2026-12-10 09:10:17] PURGE CONFIG > app.colour
[2026-12-10 09:10:19] PUT CONFIG > app.mode: dark
```

### TTLs and limit markers

A bucket's `--ttl` sets the stream's `max_age`: values older than that are removed.

A bucket can also allow a TTL per key, and leave a marker when a key expires. `--marker-ttl` sets the stream's `subject_delete_marker_ttl`, which also turns on per-message TTLs (`allow_msg_ttl`). When `max_age` removes the last value of a key, the server stores a delete marker for that key, so that watchers see the key go. The marker itself lives for the marker TTL.

```sh
nats kv add CACHE --ttl 10m --marker-ttl 1m
nats kv create CACHE session.1 abc --ttl 30s
```

A per-key TTL is sent in the `Nats-TTL` header. It is refused on a bucket that does not allow it, with `per-message TTL is disabled` (10166).

### Mirrors and sources of buckets

A bucket can mirror another, or take its keys from other buckets, through the stream's `mirror` and `sources`:

```sh
# A read-only copy of CONFIG
nats kv add CONFIG_COPY --mirror CONFIG

# A bucket that collects the keys of CONFIG
nats kv add ALLCFG --source CONFIG
nats kv get ALLCFG app.mode
```

The mirror's stream (`KV_CONFIG_COPY`) holds the origin's subjects (`$KV.CONFIG.>`) and has `mirror_direct` set, so it can answer direct gets for the origin bucket. With the `nats` CLI version used here, `nats kv get` and `nats kv ls` on the mirror bucket itself report no keys. nats-server gives the same result, so this is the client's behaviour, not a difference between the servers.

## Object store

### How a bucket is stored

An object store bucket named `FILES` is a stream named `OBJ_FILES`, with two subject spaces:

| Subjects | Holds |
|---|---|
| `$O.FILES.C.>` | The chunks of each object's data. |
| `$O.FILES.M.>` | One metadata message per object: its name, size, chunk count, SHA-256 digest, headers and links. |

The client splits a large object into chunks (128 KiB by default) and publishes them, then publishes the metadata. Reading an object fetches the metadata and then the chunks, and checks the digest.

### Working with objects

```sh
nats object add FILES
nats object put FILES ./report.bin --name reports/report.bin
nats object ls FILES
nats object info FILES reports/report.bin
nats object get FILES reports/report.bin -O ./copy.bin
```

```text
               Size: 293 KiB
  Modification Time: 2026-12-10 09:10:26
             Chunks: 3
             Digest: SHA-256 8b77de0a22aa5be8ba38dd8bffde9c27399204783d8a6b98f78daf476b95c719
```

Other operations:

| Command | Effect |
|---|---|
| `nats object watch FILES` | Prints each object as it is added, changed or deleted. |
| `nats object del FILES <name>` | Deletes an object: its chunks are purged and its metadata marked deleted. |
| `nats object seal FILES` | Seals the bucket's stream. Later writes fail with `invalid operation on sealed stream` (10109). |

Links between objects and buckets are metadata written by the client. The server stores them like any other metadata message.

## Limits apply

Buckets are streams, so the account's JetStream limits apply to them: each bucket counts as a stream, and its bytes count against the account's memory or file storage. An account that requires `max_bytes` on every stream needs a bucket size (`--max-bucket-size`). See [limits](/guide/jetstream/limits).

## Related pages

- [Streams and consumers](/guide/jetstream/streams-and-consumers)
- [Snapshots and restore](/guide/jetstream/snapshots): buckets are backed up as their streams, `KV_<bucket>` and `OBJ_<bucket>`.
