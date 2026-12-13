# Subjects and messaging

Core NATS moves messages from publishers to subscribers through the server, matched by subject. It keeps nothing:
a message with no interested subscriber is dropped. Persistence is JetStream's job (see
[JetStream](/guide/concepts/jetstream)). The examples use the `nats` CLI against a server on the default port.

## Subjects and tokens

A subject is a string of *tokens* separated by dots: `orders.eu.created` has three tokens. Subjects are
case-sensitive. A token must not be empty, so `orders..created`, `.orders` and `orders.` are not valid, and tokens
must not contain spaces.

Designing subjects is designing your address space. Put the broad part first and the specific part last
(`sensor.<site>.<device>.temperature`), so wildcards can select by prefix.

Subjects beginning with `$` are used by the server itself: `$SYS` for the system account, `$JS` for the JetStream
API, `$KV` and `$O` for key-value and object stores. `_INBOX.` is the usual prefix for reply subjects.

## Wildcards

A subscription may use two wildcards. Publishers may not: a publish to a subject with a wildcard is refused with
`-ERR 'Invalid Publish Subject'`.

| Wildcard | Matches | Example | Matches | Does not match |
|---|---|---|---|---|
| `*` | exactly one token, in any position | `orders.*.created` | `orders.eu.created` | `orders.created`, `orders.eu.fr.created` |
| `>` | one or more tokens, last position only | `orders.>` | `orders.eu`, `orders.eu.created` | `orders` |

Wildcards can be combined: `sensor.*.*.>` matches anything with at least four tokens under `sensor`.

```sh
nats sub 'orders.*.created'
nats sub 'orders.>'
```

## Publish and subscribe

Publishing is fire-and-forget. The server delivers a copy of each message to every subscription whose subject
matches, and the publisher learns nothing about who received it.

```sh
nats sub 'greet.*'                # terminal 1
nats pub greet.joe 'hello joe'    # terminal 2
```

Order is kept per publisher: messages one connection publishes arrive at each subscriber in the order they were
sent. There is no order between different publishers.

## Queue groups

Subscriptions that give the same queue group name share the work. Each message goes to one member of the group,
chosen at random, instead of to all of them. Plain subscriptions on the same subject still get their own copy.

```sh
nats sub orders.new --queue workers   # run this two or three times
nats pub orders.new 'order {{Count}}' --count 6
```

Members can join and leave at any time, which makes a queue group the simplest way to scale a service sideways.
No configuration is needed on the server.

## Request and reply

Request and reply is built from publish and subscribe. The requester subscribes to a unique reply subject, usually
under `_INBOX.`, and publishes its request with that subject attached as the *reply-to*. A responder sends its
answer to the reply-to subject.

```sh
nats reply help.please 'OK, I can help'    # the responder
nats request help.please 'I need help'      # the requester
```

Responders are often members of a queue group, so that each request is answered once and the load is shared.

### No responders

When a client that supports headers sends a request and no subscription matches the subject, the server replies at
once with a status message (code 503) instead of letting the request time out. Clients report this as "no
responders":

```sh
nats request nobody.home 'x'
```

```text
No responders are available
```

## Headers

A message may carry headers: name and value pairs in a format like HTTP's, sent before the payload. A client must
say it supports them in its `CONNECT`; the server's `INFO` line has `"headers":true`.

```sh
nats pub greet.sue 'hello sue' -H 'X-Tag:1'
```

JetStream uses headers of its own, such as `Nats-Msg-Id` for de-duplication.

## Message size: max_payload

Each server has a largest payload it accepts, announced to clients as `max_payload` in `INFO`. The default is
1 MB (1,048,576 bytes). Set it in the configuration file:

```text
max_payload: 8MB
```

A client normally checks the limit before sending. A message over it that reaches the server is refused with
`-ERR 'Maximum Payload Violation'` and the connection is closed.

Two rules apply in nats-ceesafe:

- `max_payload` may not be larger than `max_pending` (below). The server refuses to start, as nats-server does:
  `max_payload (104857600) cannot be higher than max_pending (67108864)`.
- A `max_payload` above 64 MiB is not supported yet and is refused at startup.

Large payloads are rarely a good idea in any case. Split big objects, or use an [object store](/guide/jetstream/kv-and-object-store).

## Slow consumers and max_pending

The server buffers outgoing data for each connection. If a subscriber reads more slowly than messages arrive, the
buffer grows. When it passes `max_pending` (default 64 MB, 67,108,864 bytes), the server treats the client as a
*slow consumer*: it logs the event, counts it, and closes the connection, so one stuck client cannot take the
server's memory.

```text
[INF] 127.0.0.1:53891 - cid:1 - Slow Consumer Detected: MaxPending of 1048576 Exceeded
```

A client that stops reading is also caught by the write deadline, `write_deadline` (default 10 s). A write
that takes longer makes it a slow consumer too, and by default (`write_timeout: close`) closes it:

```text
[INF] 127.0.0.1:53891 - cid:1 - Slow Consumer Detected: WriteDeadline of 10s exceeded with 3 chunks of 196608 total bytes.
```

With `write_timeout: retry` the connection is kept while the write moves, and logs
`Slow Consumer Recovered: ...` once it completes. It is closed when nothing was written within a deadline. Over TLS,
as in nats-server, a connection whose write missed the deadline is closed even with `retry`, with a second
`Slow Consumer State: ...` notice. Routes, gateways and leaf nodes have their own `write_deadline` and
`write_timeout`, with `retry` as their default.

The count is in `/varz` as `slow_consumers`. The cures are on the client side: process messages faster, spread
them over a queue group, or subscribe to less.

```text
max_pending: 128MB
```

## Where to go next

- [Security model](/guide/concepts/security): who may publish and subscribe to what.
- [Authorization](/guide/security/authorization): permissions per subject.
- [Monitoring and the system account](/guide/running/monitoring): watching connections and subscriptions.
