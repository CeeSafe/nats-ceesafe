# Streams and consumers

This page lists the stream and consumer settings that nats-ceesafe accepts, what each does, and what is refused. The field names are those of the JSON API, which the client libraries and the `nats` CLI use. The examples were run with the `nats` CLI against nats-ceesafe 1.0.

Settings this server does not implement are refused with an error that names them, such as `stream placement is not supported yet` (error code 10052). They are never silently dropped.

## A first stream and consumer

```sh
# A file stream that stores every message published on orders.>
nats stream add ORDERS --subjects 'orders.>' --storage file --defaults

nats pub orders.new 'order 1'

# A durable pull consumer with explicit acks
nats consumer add ORDERS PROCESSOR --pull --ack explicit --defaults

# Fetch two messages and acknowledge them
nats consumer next ORDERS PROCESSOR --count 2
```

```text
[09:09:36] subj: orders.new / tries: 1 / cons seq: 1 / str seq: 1 / pending: 2

order 1

Acknowledged message
```

`nats stream info ORDERS` and `nats consumer info ORDERS PROCESSOR` show the configuration and state. Add `-j` to see the JSON the server returns.

## Stream configuration

### Identity and subjects

| Field | Notes |
|---|---|
| `name` | Required. Up to 255 characters, without `.`, `*`, `>`, `\` or `/`. |
| `description` | Up to 4096 characters. |
| `subjects` | The subjects stored. Wildcards are allowed. Subjects may not overlap each other or another stream's. When empty (and the stream is not a mirror or has no sources), the stream's name is used. Capturing `>` requires `no_ack`. Subjects that overlap `$JS.>`, `$JSC.>`, `$NRG.>` or `$SYS.>` require `no_ack`. |
| `metadata` | Free key-value pairs, up to 128 KiB in total. The server adds its own `_nats.*` keys (version and API level). |
| `no_ack` | Do not send a `PubAck` for published messages. |

### Storage and retention

| Field | Values and notes |
|---|---|
| `storage` | `file` (default) or `memory`. |
| `retention` | `limits` (default), `interest` (kept while some consumer has not acknowledged it) or `workqueue` (removed once acknowledged; its consumers need explicit acks, must deliver all, and may not overlap in what they filter). |
| `num_replicas` | 1 to 5. Above 1 needs a cluster: a single server answers `replicas > 1 not supported in non-clustered mode` (10074). |
| `compression` | `none` (default) or `s2`. Compresses the file store's message blocks. |
| `first_seq` | The sequence of the first message. Not allowed on mirrors. |
| `persist_mode` | `default` or `async`. `async` is accepted for file streams with one replica, but in 1.0 it behaves the same as `default`. It cannot be changed by an update. |
| `placement` | Refused on a single server (`stream placement is not supported yet`). In a cluster, it is used to place the stream. See [clustered JetStream](/guide/jetstream/clustered). |

### Limits

| Field | Notes |
|---|---|
| `max_msgs` | Most messages kept. `-1` or `0` for no limit. |
| `max_bytes` | Most bytes kept. Some accounts require it; see [limits](/guide/jetstream/limits). |
| `max_age` | Oldest message kept, in nanoseconds. At least 100 ms when set. |
| `max_msgs_per_subject` | Most messages kept for each subject. |
| `max_msg_size` | Largest message accepted. |
| `max_consumers` | Most consumers on the stream. |
| `discard` | `old` (default: drop the oldest message to make room) or `new` (refuse the new message). |
| `discard_new_per_subject` | With `discard: new` and `max_msgs_per_subject` above 0, refuse a new message only for a subject that is full. |
| `duplicate_window` | How long `Nats-Msg-Id` values are remembered to drop duplicates. Defaults to 2 minutes, or `max_age` if shorter. At least 100 ms, and not more than `max_age`. |
| `consumer_limits` | Defaults for the stream's consumers: `inactive_threshold` and `max_ack_pending`. |

### Behaviour flags

| Field | Notes |
|---|---|
| `deny_delete` | Refuse message deletes. |
| `deny_purge` | Refuse purges. Cannot be combined with `allow_rollup_hdrs`. |
| `allow_rollup_hdrs` | Accept the `Nats-Rollup` header (`sub` or `all`), which replaces earlier messages. |
| `allow_direct` | Answer direct gets (below). |
| `mirror_direct` | On a mirror, answer direct gets for the origin stream. |
| `sealed` | Set by an update. A sealed stream takes no more messages, deletes or purges, and cannot be unsealed. |
| `allow_atomic` | Accept atomic batches ([below](#atomic-batch-publish)). |
| `allow_msg_ttl` | Accept the `Nats-TTL` header, a per-message time to live. Once on, it cannot be turned off. |
| `subject_delete_marker_ttl` | When `max_age` removes the last message of a subject, store a delete marker for it that lives this long. At least 1 second. Turns on `allow_msg_ttl` and `allow_rollup_hdrs`. |

### Transforms and republish

`subject_transform` (`src`, `dest`) rewrites the subject of each message as it is stored. `republish` (`src`, `dest`, `headers_only`) publishes a copy of each stored message on another subject. The republish destination may not overlap the stream's own subjects.

Transform destinations use the same mapping functions as nats-server: `$1`-style references, `{{wildcard(1)}}`, `{{partition(3,1)}}`, and the `split`, `splitFromLeft`, `splitFromRight`, `sliceFromLeft`, `sliceFromRight`, `left`, `right` and `random` functions.

```sh
nats stream add AUDIT --subjects 'in.>' \
  --transform-source 'in.>' --transform-destination 'stored.>' \
  --republish-source 'stored.>' --republish-destination 'copy.>' --defaults
```

### Mirrors and sources

`mirror` makes the stream a read-only copy of another stream. `sources` merges messages from one or more streams into this one. Each source takes `name`, `opt_start_seq` or `opt_start_time`, `filter_subject`, `subject_transforms` and `external` (`api`, `deliver`) for a stream in another account or domain.

A mirror may not have subjects, sources, `first_seq`, message counters, schedules or atomic or batch publishing. `consumer` on a mirror or source is refused as not supported yet.

```sh
nats stream add ORDERS_COPY --mirror ORDERS --defaults
```

### Accepted, but not fully implemented

| Field | What happens |
|---|---|
| `pedantic` (in a stream or consumer request) | Taken, as in nats-server: a value the server would set or change for you is refused with `pedantic mode: ...` (error code 10157), such as `max_msgs: -2`, a `max_age` below the default duplicate window with no `duplicate_window`, or a consumer without `max_ack_pending` on a stream whose `consumer_limits` set one. |

### Publishing headers

A published message can carry these headers, checked in the same order as nats-server:

| Header | Effect |
|---|---|
| `Nats-Msg-Id` | Duplicate detection within the duplicate window. A duplicate is acknowledged with `"duplicate": true` and not stored again. |
| `Nats-Expected-Stream` | Refuse the message if it would go to another stream. |
| `Nats-Expected-Last-Sequence` | Refuse it unless the stream's last sequence is this one. |
| `Nats-Expected-Last-Subject-Sequence` | The same for the last message on the subject (or on `Nats-Expected-Last-Subject-Sequence-Subject`). |
| `Nats-Expected-Last-Msg-Id` | Refuse it unless the last message's id is this one. |
| `Nats-Rollup` | `sub` or `all`, with `allow_rollup_hdrs`. |
| `Nats-TTL` | The message's time to live, with `allow_msg_ttl` (for example `30s`, or `never`). |

### Atomic batch publish

A stream with `allow_atomic` takes a batch of messages and stores all of them or none, as nats-server does. Each
message of a batch carries two headers, and the last one a third:

| Header | Value |
|---|---|
| `Nats-Batch-Id` | The batch's name, at most 64 bytes. |
| `Nats-Batch-Sequence` | The message's place in the batch: 1, 2, 3 and so on, without a gap. |
| `Nats-Batch-Commit` | On the last message only. `1`: this message is the batch's last one. `eob`: this message only ends the batch and is not stored. |

Publish each message as a request. A message that is not the last is held, and answered with an empty message. The
commit stores the batch and answers with a PubAck that names it: `{"stream":"ORDERS","seq":7,"batch":"b1","count":3}`,
where `seq` is the last message's sequence. The messages are stored with their batch headers, in order, with nothing
between them; the last one carries `Nats-Batch-Commit: 1`.

At the commit every message is checked as if the ones before it were already stored. One failure refuses the whole
batch, and nothing of it is stored:

- `Nats-Msg-Id`: an id the stream has, or one used twice in the batch, is refused (`atomic publish batch contains duplicate message id`, 10201).
- `Nats-Expected-Last-Sequence` is allowed on the first message only. `Nats-Expected-Last-Subject-Sequence` is refused for a subject the batch has already written to.
- `Nats-Rollup: sub` is allowed on a subject's first message in the batch, and `all` on the batch's first message.
- `Nats-Expected-Last-Msg-Id` is not allowed in a batch (`atomic publish unsupported header used`, 10177).
- A stream with `discard: new` takes the batch only when all of it fits.

A batch is given up when a sequence is missing or repeated (`atomic publish batch is incomplete`, 10176), when it has
more messages than the server allows (`atomic publish batch is too large: 1000`, 10199), or when its next message does
not come in time. The server then publishes an advisory on `$JS.EVENT.ADVISORY.STREAM.BATCH_ABANDONED.<stream>` with
the batch and a reason (`timeout`, `large`, `incomplete` or `unsupported`). A stream without `allow_atomic` answers a
batch message with `atomic publish is disabled` (10174). The server's limits for batches are in
[limits](/guide/jetstream/limits#atomic-batches).

### Fast batch publish

A stream with `allow_batched` takes a batch of messages as fast as the publisher sends them, and stores each as it
comes, as nats-server does. Unlike an atomic batch, a fast batch is not all or nothing: what was stored before a
failure stays. The batch is described by each message's reply subject, not by headers:

```
<prefix>.<batch id>.<flow>.<gap mode>.<batch sequence>.<operation>.$FI
```

| Part | Value |
|---|---|
| `<prefix>` | Any subject the publisher listens on, such as an inbox. The answers come on each message's reply subject. |
| `<batch id>` | The batch's name, at most 64 bytes. |
| `<flow>` | How often the publisher wants flow control: every this many messages, at most 65535 (10 when it is not a number above 0). The server starts at no more than 500, and at 1 when the stream has other batches in flight, then doubles or halves it as the batches come and go. |
| `<gap mode>` | `fail`: a missing message ends the batch. `ok`: the batch goes on past it. |
| `<batch sequence>` | 1, 2, 3 and so on. |
| `<operation>` | `0` starts the batch (sequence 1), `1` adds a message, `2` adds the last message, `3` ends the batch without a message, `4` is a ping. |

The stream answers on the reply subject:

| Answer | When |
|---|---|
| `{"type":"ack","seq":0,"msgs":10}` | To the first message: the flow the batch starts with. Then each time the stored messages pass a flow's worth: `seq` is the last stored one, `msgs` the flow from now on. A ping is answered with the last of these again. |
| `{"type":"gap","last_seq":3,"seq":5}` | A message did not come in order. With `fail`, the batch ends there. |
| `{"type":"err","seq":4,"error":{...}}` | A message was not stored, with the reason a publish would get (a wrong expected sequence, `discard: new`, and so on). With `fail`, the batch ends there. A duplicate `Nats-Msg-Id` is skipped without an answer. |
| a PubAck with `"batch"` and `"count"` | The commit, once all the batch's messages are stored: `{"stream":"ORDERS","seq":41,"batch":"b1","count":20}`. A batch that ends at a gap or an error is answered this way too, with what it stored. |

The batch's first message is answered as a publish would be when it fails with `fail`, and its PubAck names the batch.
A stream without `allow_batched` answers `batch publish is disabled` (10205); a reply subject off the pattern is
answered `batch publish pattern is invalid` (10206), a longer id `batch publish ID is invalid` (10207), and a
message of a batch the stream does not know (one not started with sequence 1, or one that has ended or timed out)
`batch publish ID unknown` (10208). A batch whose next message does not come within the timeout is dropped without
an advisory. A stream of several replicas keeps the batch on each server, so that a new leader tells the publisher
where the batch stands, with a flow control message, and the batch goes on. The server's limits for batches are in
[limits](/guide/jetstream/limits#atomic-batches).

A batch being held is kept in memory, and is lost when the server stops.

On a stream of several replicas, the stream's leader holds the batch and checks it at the commit, with what it has
sent to the replicas and they have not yet stored. Then it sends the whole batch to the replicas at once, and each
replica stores all of it or none of it. A batch being held is dropped when the stream's leader changes, without an
advisory, as on nats-server. The next message of that batch is answered with `atomic publish batch is incomplete`,
and the publisher sends the batch again.

### Message counters

A stream with `allow_msg_counter` keeps a counter for each subject, as nats-server does. A publish carries the
amount to add in a `Nats-Incr` header and has no body. The amount can be negative, and the counter can be any size
(it is not limited to 64 bits). The stream stores the message with the new total as its body, `{"val":"42"}`, and
the PubAck gives the total too: `{"stream":"HITS","seq":7,"val":"42"}`. The last message of a subject is its
counter: read it with a direct get or `last_by_subj`.

| Publish | Answer |
|---|---|
| no `Nats-Incr` (or an empty one) | `message counter increment is missing` (10169) |
| a `Nats-Incr` that is not a whole number | `message counter increment is invalid` (10171) |
| a body | `message counter has payload` (10170) |
| `Nats-Incr` with `Nats-Rollup` or a `Nats-Expected-…` header | `message counter increment is invalid` (10171) |
| a new total that makes the message larger than `max_msg_size` or `max_payload` | `message size exceeds maximum allowed` (10054) |
| `Nats-Incr` on a stream without `allow_msg_counter` | `message counters is disabled` (10168) |

A counter stream cannot use `discard: new`, message TTLs, schedules or a retention other than `limits`, cannot be a
mirror, and the setting cannot be changed by an update. Counters work in atomic and fast batches, where each
message adds to the total the batch has reached.

A counter stream that sources other counter streams adds them up. For each message a source brings, it adds the
difference between the origin's value and the one it last saw from that origin's subject, and it keeps every
origin's value in a `Nats-Counter-Sources` header, such as `{"ORDERS":{"orders.eu":"12"}}`. A stream without counters
that sources a counter stream stores its messages as they are.

On a stream of several replicas, the leader adds each increment to the total of what it has sent to the replicas and
they have not yet stored, so increments published quickly one after another all count.

### Message schedules

A stream with `allow_msg_schedules` sends messages at set times, as nats-server does. A schedule is a message with a
`Nats-Schedule` header, published to a subject of its own; it says when, and `Nats-Schedule-Target` says the subject of
the stream the messages go to. The last message of the subject is its schedule: another message there replaces it
(also one that another schedule sends), and deleting it, or purging its subject, ends it.

| `Nats-Schedule` | Fires |
|---|---|
| `@at 2027-01-01T09:00:00Z` | once, at that time (at once when it has passed) |
| `@every 30s` | every so long, a second at least (a Go duration) |
| `0 30 9 * * MON-FRI` | at the times a cron pattern of six fields matches: second, minute, hour, day of the month, month, day of the week (names, ranges, lists, steps, `*` and `?`) |
| `@yearly`, `@monthly`, `@weekly`, `@daily`, `@hourly` | as the cron patterns for them |

More headers shape what is sent:

| Header | |
|---|---|
| `Nats-Schedule-Time-Zone` | the zone a cron pattern is read in, such as `Europe/Paris` (not for `@at` or `@every`) |
| `Nats-Schedule-Source` | send the last message of this subject instead of the schedule's own body and headers |
| `Nats-Schedule-TTL` | the TTL of the messages sent (needs `allow_msg_ttl`) |
| `Nats-Schedule-Rollup: sub` | each message sent rolls up the target subject |

A message sent has the schedule's body and headers (or the source's) without the `Nats-Schedule…` headers,
`Nats-Expected-…` headers, `Nats-Msg-Id`, `Nats-TTL` and `Nats-Rollup`, and with `Nats-Scheduler` (the schedule's
subject) and `Nats-Schedule-Next`: the next time it fires, or `purge` for an `@at`. A one-off schedule is purged once
its message is stored. A client can purge a schedule the same way, publishing `Nats-Schedule-Next: purge` with
`Nats-Scheduler` naming it.

| Publish | Answer |
|---|---|
| a pattern that is not one of these | `message schedules pattern is invalid` (10189) |
| a zone that is empty or unknown | `message schedules time zone is invalid` (10223) |
| a zone with `@at` or `@every` | `message schedules pattern is invalid` (10189) |
| no target, the schedule's own subject, a wildcard, or a subject outside the stream | `message schedules target is invalid` (10190) |
| a source that is the target, the schedule's subject, a wildcard or outside the stream | `message schedules source is invalid` (10203) |
| a `Nats-Schedule-TTL` that is not a TTL | `message schedules invalid per-message TTL` (10191) |
| a `Nats-Schedule-Rollup` other than `sub`, or a `Nats-Rollup` other than `sub` | `message schedules invalid rollup` (10192) |
| `Nats-Schedule-Next` other than `purge`, or `Nats-Scheduler` without it, or naming a subject whose last message is not a schedule | `message schedules invalid scheduler` (10212) |
| any of these on a stream without `allow_msg_schedules` | `message schedules is disabled` (10188) |

A schedule is stored with `Nats-Rollup: sub`, so it replaces the subject's earlier messages. A stream with schedules
cannot use `discard: new`, be a mirror or source other streams, or turn the setting off; it allows roll-ups (unless
`pedantic`). On a stream of several replicas the leader sends the messages. A file stream that restarts goes on with
its schedules.

## Consumer configuration

### Identity and mode

| Field | Notes |
|---|---|
| `durable_name`, `name` | A durable consumer has a name and stays until deleted. Without `durable_name`, the consumer is ephemeral. |
| `description`, `metadata` | Free text, and key-value pairs. |
| `deliver_subject` | Makes it a push consumer. Without it, the consumer is a pull consumer. |
| `deliver_group` | For a push consumer, the queue group that shares the deliveries. |
| `num_replicas`, `mem_storage` | The consumer's replicas (not more than the stream's) and whether its state is kept in memory. |
| `inactive_threshold` | How long an unused consumer is kept. Ephemerals default to 5 seconds. |
| `direct` | A push, ephemeral consumer without state, as used by mirrors and sources. |

### Where to start

`deliver_policy` is one of:

| Policy | Starts at |
|---|---|
| `all` | The first message (default). |
| `last` | The last message. |
| `new` | The next message published. |
| `by_start_sequence` | `opt_start_seq`. |
| `last_per_subject` | The last message of each subject. Needs a filter. |
| `by_start_time` | The first message stored at or after `opt_start_time`, an RFC 3339 time such as `2026-12-21T09:00:00Z`. |

`filter_subject` or `filter_subjects` restrict the consumer to some of the stream's subjects. The filters may not overlap.

### Acknowledgements

| Field | Notes |
|---|---|
| `ack_policy` | `none`, `all` (acking a message acks every one before it) or `explicit` (each message). `flow_control` is refused as not supported yet. A pull consumer on a work-queue stream needs `explicit`. |
| `ack_wait` | How long a delivered message waits for its ack before redelivery. |
| `max_deliver` | Most deliveries of one message. `-1` for no limit. |
| `backoff` | A list of redelivery delays, used in place of `ack_wait`. `max_deliver` must be larger than the list. |
| `max_ack_pending` | Most messages delivered and not yet acknowledged. |
| `sample_freq` | Percentage of acks for which an ack advisory is sent. |

### Push consumers

| Field | Notes |
|---|---|
| `idle_heartbeat` | Send a heartbeat status after this long without messages. At least 100 ms. |
| `flow_control` | Send flow-control messages that the client must answer. |
| `headers_only` | Deliver the headers and a `Nats-Msg-Size` header, without the payload. |
| `rate_limit_bps` | Push consumers only: the most bits a second it delivers. See [pace](#rate-limits-and-original-replay). |
| `replay_policy` | `instant` (default), or `original`: with the time between messages that was between them when they came. |

A push consumer's `deliver_subject` can be updated only while no client listens on the old one; otherwise the update is
refused with `consumer name already in use`. An update of only its `deliver_group` is taken, but as in nats-server the
consumer goes on starting and stopping with the clients of the old group, until its server restarts, another server
leads it or its `deliver_subject` is updated. To move clients to another group at once, update both.

```sh
nats consumer add ORDERS MONITOR --target monitor.orders --deliver new \
  --ack none --heartbeat 5s --flow-control --defaults
```

### Pull consumers

| Field | Notes |
|---|---|
| `max_waiting` | Most pull requests waiting at once. Default 512. |
| `max_batch`, `max_expires`, `max_bytes` | Upper bounds on what one pull request may ask for. |

A pull request (`$JS.API.CONSUMER.MSG.NEXT.<stream>.<consumer>`) takes `batch`, `expires`, `max_bytes`, `no_wait` and `idle_heartbeat`. A consumer with [priority groups](#priority-groups) also takes `group`, `min_pending`, `min_ack_pending`, `id` and `priority`.

### Resetting a consumer

`nats consumer reset ORDERS P1` (`$JS.API.CONSUMER.RESET.<stream>.<consumer>`) makes a consumer deliver again from its ack floor: whatever it has delivered and not had acknowledged comes again. With `--sequence` (`{"seq": 42}`) it goes on from that stream sequence instead, back or forward. Pending acks and redelivery counts are forgotten, and its delivered count starts again at zero.

- A sequence is allowed for deliver policy `all`, and for `by_start_sequence` and `by_start_time` when it is not below the configured start. Another policy takes only the reset to the ack floor (`invalid reset: not allowed`, error code 10204).
- On an `interest` stream, messages the reset skips count as acknowledged by this consumer, and are removed when no other consumer needs them.
- A replicated consumer is reset, and the request answered, once its group has agreed.

### Pause a consumer

`$JS.API.CONSUMER.PAUSE.<stream>.<consumer>` (`nats consumer pause`) with `{"pause_until": "<time>"}` stops delivery until that time. The consumer then goes on by itself. An empty body, or a time already past (`nats consumer resume`), resumes it at once. A consumer can also be created paused, with `pause_until` in its configuration.

- While paused, pull requests wait, acknowledgements count, and a push consumer still sends its idle heartbeats. Nothing is delivered or redelivered.
- The consumer's info has `paused` and `pause_remaining` (nanoseconds).
- Only this request changes a pause: `pause_until` in an update of an existing consumer is ignored.
- An advisory on `$JS.EVENT.ADVISORY.CONSUMER.PAUSE.<stream>.<consumer>` tells of each pause and resume. A pause that ends while the server is down sends none.
- The pause is part of the configuration, so it outlives a restart and a change of leader.

### Priority groups

A pull consumer with a `priority_policy` chooses which of the waiting pull requests gets the next message. It needs at least one name in `priority_groups` (1 to 16 of `A-Z a-z 0-9 - _ / =`), and each request names one of them in `group`.

| `priority_policy` | Which request is served |
|---|---|
| `overflow` | A request with `min_pending` or `min_ack_pending` waits until the consumer has that many messages pending, or that many unacknowledged. The others are served in turn. |
| `prioritized` | The request with the lowest `priority` (0 to 9, default 0), and in turn among equals. |
| `pinned_client` | One client gets every message. The others wait until it is unpinned. |

With `pinned_client`, the first request served is pinned, and its messages carry the header `Nats-Pin-Id`. The client sends that value as `id` in its next requests. A request with another `id` is answered with status 423. The client stays pinned until:

- it sends no request with its `id` for `priority_timeout` (default 2 minutes);
- `$JS.API.CONSUMER.UNPIN.<stream>.<consumer>` (`nats consumer unpin`) with `{"group": "<name>"}` unpins it;
- the consumer's leader changes, or the server restarts.

The consumer's info shows the pinned client in `priority_groups`. Advisories on `$JS.EVENT.ADVISORY.CONSUMER.PINNED.<stream>.<consumer>` and `UNPINNED` tell of the changes, except of a pin lost with the leader. As in nats-server, a consumer has one pinned client, however many groups it has.

### Rate limits and original replay

`rate_limit_bps` limits a push consumer to that many bits a second, counting each message's subject, ack reply, headers and payload. The stream's `max_msg_size` may go at once (without one, the account's or the server's `max_payload`). An update changes the limit from the next message on.

With `replay_policy: original`, a push or pull consumer waits between two messages as long as was between them when they were stored. That holds for the messages in the stream when the consumer starts to deliver; later ones go at once. A restart or a new leader starts the replay from the next message to deliver, without a wait before it. A pull request can expire while the next message waits for its time; the consumer answers it when that message has gone.

Both waits hold up everything else the consumer delivers, idle heartbeats included, as in nats-server.

## Reading messages directly

`nats stream get ORDERS 1` reads one message through `$JS.API.STREAM.MSG.GET.<stream>`. That request takes `seq`, `last_by_subj`, `next_by_subj`, `start_time` and `no_hdr`. A `batch` or `max_bytes` above 0 is answered with `bad request`.

With `allow_direct: true`, the stream also answers **direct gets** on `$JS.API.DIRECT.GET.<stream>` and `$JS.API.DIRECT.GET.<stream>.<subject>`. The answer is the stored message itself, with `Nats-Stream`, `Nats-Subject`, `Nats-Sequence` and `Nats-Time-Stamp` headers added, or a status message. Direct gets accept batches (`batch`, `max_bytes`) and `multi_last`. The key-value store reads through direct gets.

```sh
nats req '$JS.API.DIRECT.GET.ORDERS' '{"seq":1}'
```

## Deleting and purging

```sh
# Delete one message
nats stream rmm ORDERS 3 -f

# Remove every message on one subject
nats stream purge ORDERS --subject orders.new -f

# Remove everything
nats stream purge ORDERS -f
```

A purge request takes `filter`, `seq` (remove messages before it) and `keep` (keep the last n). A message delete takes `seq` and `no_erase`. `deny_delete` and `deny_purge` refuse them, and so does a sealed stream.

## Updating

`nats stream edit` and `nats consumer edit` send an update. The server refuses the changes nats-server refuses, among them: changing the storage type, changing the retention to or from `workqueue`, unsealing, cancelling `deny_delete` or `deny_purge`, changing a mirror's configuration, `allow_msg_counter` or `persist_mode`, and turning off `allow_msg_ttl` or `allow_msg_schedules`. Sealing a stream sets `discard: new`, `deny_delete` and `deny_purge`.

## Related pages

- [Key-value and object stores](/guide/jetstream/kv-and-object-store)
- [Limits](/guide/jetstream/limits)
- [Not supported](/reference/not-supported)
