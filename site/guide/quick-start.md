# Quick start

This page runs one server with JetStream and uses the `nats` command-line tool to try the main features. Every
command below was run against nats-ceesafe 1.0.0 with natscli v0.5.2. Output is trimmed to the useful part.

## 1. Run the server

With a binary built from source:

```sh
nats-ceesafe -js -sd ./nats-data -m 8222
```

Or with Docker, whose default arguments are the same flags:

```sh
docker run -p 4222:4222 -p 8222:8222 -v nats-data:/data vkuttyp/nats-ceesafe:1.0.15
```

The flags mean:

| Flag | Meaning |
|---|---|
| `-js` | turn JetStream on |
| `-sd ./nats-data` | JetStream's store directory; the server keeps its files in `./nats-data/jetstream` |
| `-m 8222` | serve HTTP monitoring on port 8222 |

Clients connect on port 4222, the default. The log ends with lines like these:

```text
[INF] Starting http monitor on 0.0.0.0:8222
[INF] Listening for client connections on 0.0.0.0:4222
[INF] Server is ready
[INF] Starting JetStream
...
[INF]   Store Directory: "/home/me/nats-data/jetstream"
```

Check that it answers:

```sh
curl -s http://127.0.0.1:8222/healthz
```

```json
{"status":"ok"}
```

## 2. Install the nats CLI

The `nats` tool is a separate project: see [github.com/nats-io/natscli](https://github.com/nats-io/natscli) for
packages and install instructions. It talks to nats-ceesafe exactly as it would to nats-server. It connects to
`nats://127.0.0.1:4222` unless you pass `-s` or set `NATS_URL`.

## 3. Publish and subscribe

In one terminal, subscribe to every subject with two tokens that starts with `greet`:

```sh
nats sub 'greet.*'
```

In a second terminal, publish two messages, the second with a header:

```sh
nats pub greet.joe 'hello joe'
nats pub greet.sue 'hello sue' -H 'X-Tag:1'
```

The subscriber prints:

```text
Subscribing on greet.*
[#1] Received on "greet.joe"
hello joe

[#2] Received on "greet.sue"
X-Tag: 1

hello sue
```

A message published to a subject with no subscriber is simply dropped. Core NATS keeps nothing.

## 4. Request and reply

Start a responder that answers every request on `help.please`:

```sh
nats reply help.please 'OK, I can help'
```

Then send a request:

```sh
nats request help.please 'I need help'
```

```text
Sending request on "help.please"
Received with rtt 1.161459ms
OK, I can help
```

If nothing is listening, the server tells the requester at once instead of letting it wait for a timeout:

```sh
nats request nobody.home 'x'
```

```text
Sending request on "nobody.home"
No responders are available
```

## 5. Queue groups

Subscribers that join the same queue group share the messages: each message goes to one member of the group. Start
two members, each in its own terminal:

```sh
nats sub orders.new --queue workers
nats sub orders.new --queue workers
```

Publish six messages:

```sh
nats pub orders.new 'order {{Count}}' --count 6
```

Each message reaches exactly one of the two subscribers. In one run the split was two and four; the server picks a
member at random for each message.

Stop the subscribers before going on.

## 6. A stream

Create a stream that records every subject under `orders.`, on disk. `--defaults` accepts the CLI's defaults for
everything not given:

```sh
nats stream add ORDERS --subjects 'orders.>' --storage file --defaults
```

```text
Stream ORDERS was created

Information for Stream ORDERS created 2026-12-10 09:08:01

                     Subjects: orders.>
                     Replicas: 1
                      Storage: File
...
```

Publish three messages and wait for the server to acknowledge each one:

```sh
nats pub orders.new 'order {{Count}}' --count 3 --jetstream
```

```text
Published 7 bytes to "orders.new"
Stored in Stream: ORDERS Sequence: 3
```

`nats stream info ORDERS` now reports `Messages: 3`.

## 7. A consumer

A consumer is a cursor over a stream. Create a durable pull consumer that starts at the first message and expects
each message to be acknowledged:

```sh
nats consumer add ORDERS PROCESSOR --pull --ack explicit --deliver all --defaults
```

Fetch two messages. The CLI acknowledges each as it prints it:

```sh
nats consumer next ORDERS PROCESSOR --count 2
```

```text
[09:08:08] subj: orders.new / tries: 1 / cons seq: 1 / str seq: 1 / pending: 2

order 1

Acknowledged message

[09:08:08] subj: orders.new / tries: 1 / cons seq: 2 / str seq: 2 / pending: 1

order 2

Acknowledged message
```

The consumer remembers its position. `nats consumer info ORDERS PROCESSOR` shows one message still unprocessed, and
the next fetch returns `order 3`.

## 8. A key-value bucket

A key-value bucket is a stream used as a map. Create one that keeps the last five values of each key:

```sh
nats kv add CONFIG --history 5
nats kv put CONFIG app.colour blue
nats kv put CONFIG app.colour green
nats kv get CONFIG app.colour
```

```text
CONFIG > app.colour revision: 2 created @ 2026-12-10 09:08:12

green
```

The earlier value is still there:

```sh
nats kv history CONFIG app.colour
```

```text
│ Key        │ Revision │ Op  │ Created             │ Length │ Value │
│ app.colour │        1 │ PUT │ 2026-12-10 09:08:12 │ 4      │ blue  │
│ app.colour │        2 │ PUT │ 2026-12-10 09:08:12 │ 5      │ green │
```

## 9. Look at the server

The monitoring port serves JSON about the running server:

```sh
curl -s http://127.0.0.1:8222/varz     # server settings and counters
curl -s http://127.0.0.1:8222/connz    # connected clients
curl -s http://127.0.0.1:8222/jsz      # JetStream usage
```

Stop the server with Ctrl-C. Restart it with the same `-sd` and the stream, the consumer and the bucket are all
still there.

## Next steps

- [Subjects and messaging](/guide/concepts/messaging) explains what you just used.
- [JetStream](/guide/concepts/jetstream) and [Streams and consumers](/guide/jetstream/streams-and-consumers) go
  further with persistence.
- [Configuration files](/guide/running/configuration) moves these flags into a file.
- [Monitoring and the system account](/guide/running/monitoring) covers the endpoints.
