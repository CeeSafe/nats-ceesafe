# Enabling JetStream

JetStream is off by default. Turn it on with a command-line flag or with a `jetstream` block in the configuration file.

## From the command line

| Flag | Meaning |
|---|---|
| `-js`, `--jetstream` | Enable JetStream |
| `-sd <dir>`, `--store_dir <dir>` | The store directory |

```sh
nats-ceesafe -js -sd /var/lib/nats
```

`-sd` sets the directory but does not enable JetStream on its own. Without a store directory, the server uses `$TMPDIR/nats` (or `/tmp/nats` when `TMPDIR` is not set). That location may be cleared by the operating system, so set one in production.

At start-up the server logs a JetStream banner with the limits it chose:

```text
[INF] ---------------- JETSTREAM ----------------
[INF]   Strict:          true
[INF]   Max Memory:      256.00 MB
[INF]   Max Storage:     45.73 GB
[INF]   Store Directory: "/var/lib/nats/jetstream"
[INF]   API Level:       5
[INF] -------------------------------------------
```

## The `jetstream` block

The block can be `true`, `false`, the string `"enabled"` or `"disabled"`, or a map. A map enables JetStream unless it contains `enabled: false`.

```text
jetstream {
  store_dir: "/var/lib/nats"
  max_memory_store: 1GB
  max_file_store: 100GB
  domain: hub
}
```

| Key | Aliases | Meaning |
|---|---|---|
| `store_dir` | `store`, `storedir` | The store directory. Given twice in the block, it is an error. The `-sd` flag overrides it. |
| `max_memory_store` | `max_mem_store`, `max_mem` | The most memory all memory streams may use, in bytes (size suffixes allowed). |
| `max_file_store` | `max_file` | The most disk all file streams may use. |
| `domain` | | The JetStream domain. See [domains](/guide/jetstream/domains). |
| `enabled` | `enable` | `true` or `false`. |
| `key` | `ek`, `encryption_key` | The key for encryption at rest. |
| `prev_key` | `prev_ek`, `prev_encryption_key` | The previous key, while rotating keys. |
| `cipher` | | `chacha` (or `chachapoly`, the default) or `aes`. |
| `sync` | `sync_interval` | How often written messages are synced to the disk: a duration (`2m` by default) or `always`. See [syncing to the disk](#syncing-to-the-disk). |
| `strict` | | Accepted; strict checking is always on. |

The server refuses to start when the block contains one of these keys, with the error `jetstream '<key>' is not supported yet`:

`extension_hint`, `tpm`, `max_outstanding_catchup`, `max_buffered_size`, `max_buffered_msgs`, `request_queue_limit`, `info_queue_limit`, `meta_compact`, `meta_compact_size`, `meta_compact_sync`, `max_concurrent_io`.

Any other key is refused as `unknown field`. An unknown `cipher` is refused as `Unknown cipher type`.

A domain must be usable in a subject: it may not contain `.`, `*`, `>` or white space, and it may not be one of the names JetStream uses for its own subjects.

## Syncing to the disk

A message is written to its stream's file before the server acknowledges it. The operating system keeps such a write in memory for a while, so a crash of the server loses nothing, but a power cut or a crash of the machine can. `sync` says when the server makes the system put the writes on the disk:

| `sync` | A power cut can lose |
|---|---|
| not set | what was written in the last 2 minutes |
| a duration, such as `10s` | what was written in that time |
| `always` | nothing that was acknowledged |

With `always`, a publisher waits for the disk. Messages that arrive together share one sync, so many publishers, or one that does not wait for each acknowledgement, lose the least speed.

```
jetstream {
  store_dir: "/data"
  sync: always
}
```

In a cluster, a replicated stream has its messages on more than one server, which protects them when one machine fails. `always` protects them when all fail at once.

::: warning Not in the 1.0.x releases
`sync` works on `main`, not in 1.0.x: those releases leave all syncing of messages to the operating system. 1.0.10 refuses `sync: always` at startup, earlier ones accept it without effect.
:::

The votes, members and snapshots of replicated streams and of the cluster itself are always synced, whatever `sync` says. A reload cannot change `sync`.

The full list of server options is in the [configuration reference](/reference/configuration).

## Default limits

| Limit | When not configured |
|---|---|
| `max_memory_store` | 75% of the machine's memory on Linux (read from `/proc/meminfo`). 256 MiB on macOS and other systems, where the server does not read the memory size. |
| `max_file_store` | 75% of the space available on the store directory's volume, plus 75% of what the recovered file streams already use. 1 TiB when the available space cannot be found. |

nats-server takes 75% of the system's memory on every platform, so on macOS the two servers start with different memory limits. Set `max_memory_store` to make them agree.

The limits are checked when a stream is created or updated: a stream's `max_bytes`, when it has one, must fit in what the server has not already reserved for other streams. See [limits](/guide/jetstream/limits).

## The store directory

The server writes under `<store_dir>/jetstream/`, in the same layout as nats-server:

```text
<store_dir>/jetstream/
  $G/                      one directory per account
    streams/
      ORDERS/
        meta.inf           the stream's configuration
        meta.sum           its checksum
        msgs/1.blk         message blocks
        obs/PROCESSOR/     one directory per consumer
```

The message blocks, the checksums (HighwayHash), the consumer state and the key files are written as nats-server writes them. A store directory written by nats-ceesafe can be read by nats-server, and one written by nats-server can be read by nats-ceesafe. This holds for plain, compressed and encrypted stores, and it is checked before every release by writing a directory with each server and reading it with the other.

This means you can move between the two servers by stopping one and starting the other on the same directory. See [migrating](/guide/operations/migrating).

## Encryption at rest

With a `key`, the file store encrypts what it writes: message blocks, stream metadata and consumer state.

```text
jetstream {
  store_dir: "/var/lib/nats"
  cipher: chacha
  key: "a long random secret"
}
```

Two ciphers are available, as in nats-server:

| `cipher` | Banner | Notes |
|---|---|---|
| `chacha` (default) | `ChaCha20-Poly1305` | XChaCha20-Poly1305 seals the keys and metadata, XChaCha20 encrypts the blocks. Runs in constant time. |
| `aes` | `AES-GCM` | AES-256-GCM seals the keys and metadata, AES-256-CTR encrypts the blocks. |

Each stream and consumer has its own random key, stored sealed under a key derived from your `key`. Memory streams are not encrypted.

The AES code in nats-ceesafe uses table lookups indexed by secret bytes. A local attacker who shares the machine's CPU caches could in principle time them. Prefer the default ChaCha cipher where that matters.

### Rotating the key

To change the key, start the server with the new `key` and the old one as `prev_key`:

```text
jetstream {
  key: "new-key"
  prev_key: "old-key"
}
```

A key file that the new key cannot open is tried with the previous key. When that works, the file is written again under the new key. Once every stream has been loaded, `prev_key` can be removed. A key file written with the other cipher is also opened, and converted to the configured one.

A stream whose key files neither key can open is not loaded. Keep the old key until the rotation is complete.

## Compression

Compression is set per stream, with `compression: "s2"` in the stream's configuration (`nats stream add --compression s2`). The file store then compresses its message blocks with S2, as nats-server does. A compressed store directory can be read by either server.

## Memory use of file streams

This is the main limit of nats-ceesafe 1.0. **A file stream is held in memory as well as on disk.** The file store is built on the memory store's index: every message of a file stream stays in memory while it is in the stream. nats-server keeps only an index and a cache in memory.

The cost is about 360 bytes of memory per message for 128-byte messages. For example, 200,000 messages of 128 bytes use about 79 MB of resident memory, against 43 MB for nats-server.

Size file streams so that everything they hold fits in the server's memory:

- set `max_bytes` or `max_msgs` on every file stream;
- count file streams as well as memory streams when you size the machine;
- set the process's memory limit (for example the container's) with that total in mind.

A restart reads every record before replaying it into memory, which roughly doubles the peak memory during recovery.

A file store that keeps messages on disk is planned for a later release.

## Next

- [Streams and consumers](/guide/jetstream/streams-and-consumers)
- [Limits](/guide/jetstream/limits)
- [Clustered JetStream](/guide/jetstream/clustered)
- [Production checklist](/guide/operations/production)

## When the store cannot be written

When a write to the store fails, because the disk is full or the server may not write there, JetStream stops on that server. The message that could not be written is not acknowledged, the log has an `[ERR]` line (`JetStream out of resources, will be DISABLED` for a full disk), and `/healthz` answers with status 503. Core messaging goes on.

Make room or correct the permissions, then restart the server. Every message it acknowledged is still there.

Releases before 1.0.10 go on acknowledging on a full disk, and lose those messages at the next restart.
