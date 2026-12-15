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
| `traceparent` | A W3C trace context. With its sampled flag set and no `Nats-Trace-Dest`, the account's `msg_trace` decides; see [below](#a-traceparent-header-alone). |
| `Nats-Trace-Only` | `1`, `true` or `on` (any case): the message is traced but not delivered. Without `Nats-Trace-Dest`, such a message is dropped. |
| `Accept-Encoding` | `gzip`, or `snappy` or `s2`: the event is sent compressed, with a `Content-Encoding` header. Any other value: sent as it is, with `Content-Encoding: identity`. |
| `Nats-Trace-Hop` | Set by servers on their links: which route, gateway or leaf node the message came by. |
| `Nats-Trace-Origin-Account` | Set by older servers on their links. A client that sends it gets no trace, and an `[ERR]` line is logged. |

## Events

| Type | When |
|---|---|
| `in` | The message came in: the connection, its account and the subject, with the error if it was refused (a publish permission violation, the maximum payload). |
| `sm` | A [subject mapping](/reference/configuration) changed the subject. |
| `eg` | A subscription, route, gateway or leaf node got the message, or did not: `error` says why (no echo, the subscription denies the subject, the connection is closed, the remote server does not trace). `acc` is set when the subscriber's account is not the publisher's. A route's, gateway's or leaf node's has the `hop` it was sent as. |
| `se` | A stream export took the message to another account. |
| `si` | A service import took the message to another account. |
| `js` | A stream took the message: its name, the subject it is stored under (after the stream's subject transform), `nointerest` when an interest stream has no consumer for it, or the `error` that refused it (a failed expected-sequence or expected-stream check, a duplicate, the stream's maximum message size). |

A message a stream stores is stored with its `Nats-Trace-Dest` header set to `trace disabled`, so that consumers'
deliveries of it are not traced. A trace-only message goes through the stream's checks but is not stored nor
acknowledged (a failed check is still answered). The event is sent once the stream is done with the message; for a
replicated stream, once its leader has proposed it (nats-server: applied it; see
[Differences](/reference/differences)).

## Imports and exports

Without `allow_trace`, tracing stops at a stream export or a service import, as in nats-server: a trace-only message
goes no further, and a delivered one goes on untraced (through a service import, its `Nats-Trace-Dest` header set to
`trace disabled`).

- `allow_trace: true` on a stream import: the message is traced on to the importing account's subscribers (`eg`
  events with their account).
- `allow_trace: true` on a service export: the request is traced on in the exporting account. The request it delivers
  there carries a `Nats-Trace-Dest` of a `_R_.` subject of the exporting account, mapped back to the trace's
  destination, so that the other servers' events come back to the requester's account. The mapping lasts until every
  server's event has come (or the export's response threshold passes).

In account JWTs, these are the export's and the import's `allow_trace` claims.

## A traceparent header alone

A message with a `traceparent` header whose sampled flag is set (`00-<trace id>-<parent id>-01`), and no
`Nats-Trace-Dest`, is traced when its account has a `msg_trace` destination:

```text
accounts {
  APP {
    users: [ {user: app, password: secret} ]
    msg_trace: { dest: "trace.app", sampling: 25 }
  }
}
```

The server that the message comes in to picks `sampling` percent of such messages (100 when it is left out); one not
picked has its `Nats-Trace-Dest` set to `trace disabled`, so no other server traces it. A picked one is traced as if
it had `Nats-Trace-Dest: trace.app`, and the other servers it reaches send their events to their own account's
`msg_trace` destination. `Nats-Trace-Only` has no effect on such a message. `msg_trace: trace.app` is the same as
`{ dest: "trace.app" }`. An account JWT's `trace` (`nsc edit account --trace-context-subject`) does the same.

A `msg_trace` with a `sampling` but no `dest` is ignored, with nats-server's warning `Trace destination sampling
ignored since no destination was set`.

The event's `ts` times are in the server's local time zone, and the server object is that of the server's other
system messages.

## Across servers

A traced message that goes over a route, gateway or leaf node carries a `Nats-Trace-Hop` header: `1`, `2` and so on
for each link it left a server by, and `1.1` for the first link the server at hop `1` sent it on. Each server it
reaches sends an event of its own to the same subject, in the account it reached: its `in` event names the link it
came by, and its request's header has the hop. The first server's event counts its links in `hops`. A trace-only
message still goes over the links, and each server traces it without delivering it.

nats-ceesafe announces protocol 3 on its routes, gateways and leaf nodes, as nats-server does, and traces with
nats-server on either side. A server that announces less does not trace: a trace-only message is not sent to it (its
`eg` event says so), and any other is sent with an `eg` error saying there will be no event from there.
