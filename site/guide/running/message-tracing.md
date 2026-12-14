# Message tracing

A message published with a `Nats-Trace-Dest` header is traced: the server publishes what happened to it, as a JSON
event, to the subject that header names, in the publisher's account. This is nats-server's message tracing, with the
same headers, events and errors; the `nats trace` command of the NATS CLI uses it.

```text
HPUB orders.new 33 40
NATS/1.0
Nats-Trace-Dest: my.trace

payload
```

A subscriber to `my.trace` gets one event for the message:

```json
{"server":{"name":"s1","host":"0.0.0.0","id":"N...","ver":"2.16.0","jetstream":false,"flags":0,"seq":12,"time":"..."},
 "request":{"header":{"Nats-Trace-Dest":["my.trace"]},"msgsize":40},
 "events":[
  {"type":"in","ts":"...","kind":0,"cid":5,"name":"orders-app","acc":"APP","subj":"orders.new"},
  {"type":"eg","ts":"...","kind":0,"cid":7,"name":"worker","sub":"orders.*","queue":"q"}]}
```

## Headers

| Header | Effect |
|---|---|
| `Nats-Trace-Dest` | Where the event goes. It must be a valid subject without wildcards that the publisher may publish to; `trace disabled` turns tracing off. |
| `Nats-Trace-Only` | `1`, `true` or `on` (any case): the message is traced but not delivered. Without `Nats-Trace-Dest`, such a message is dropped. |
| `Nats-Trace-Origin-Account` | Set by servers on their links. A client that sends it gets no trace, and an `[ERR]` line is logged. |

## Events

| Type | When |
|---|---|
| `in` | The message came in: the connection, its account and the subject, with the error if it was refused (a publish permission violation, the maximum payload). |
| `sm` | A [subject mapping](/reference/configuration) changed the subject. |
| `eg` | A subscription got the message, or did not: `error` says why (no echo, the subscription denies the subject, the connection is closed). `acc` is set when the subscriber's account is not the publisher's. |
| `se` | A stream export took the message to another account. |
| `si` | A service import took the message to another account. |

Without `allow_trace` on the import, tracing stops at a stream export or a service import, as in nats-server: a
trace-only message goes no further, and a delivered one goes on untraced, its `Nats-Trace-Dest` header set to
`trace disabled`.

The event's `ts` times are in the server's local time zone, and the server object is that of the server's other
system messages.

## Not yet

Message tracing works on one server. Through routes, gateways and leaf nodes (the `Nats-Trace-Hop` header and the
remote servers' events), into JetStream streams (the `js` event), the accounts' `msg_trace` (a `traceparent` header
alone, sampling) and `allow_trace` are not done yet: see [Not supported](/reference/not-supported).
