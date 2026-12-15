# Accounts

An account is an isolated subject space. Clients in one account never see messages published in another, even on
the same subject, unless the two accounts agree to share through an export and an import. Accounts let several
teams, tenants or applications use one server, or one cluster, without stepping on each other.

This page covers accounts defined in the configuration file. In operator mode, accounts come from JWTs instead; see
[Operator mode and JWTs](/guide/security/operator-mode).

## The accounts block

```text
accounts {
  A: {
    users: [
      { user: a1, password: "pw-a1" }
      { user: a2, password: "pw-a2" }
    ]
  }
  B: {
    users: [
      { user: b1, password: "pw-b1", permissions: { publish: "x.>" } }
    ]
  }
}

authorization {
  users: [ { user: g, password: "pw-g" } ]
}
```

- Each key of `accounts` names an account. Its `users` list takes the same entries as the list under
  `authorization`: names and passwords, nkeys and permissions. See [Authentication](/guide/security/authentication)
  and [Authorization](/guide/security/authorization).
- Users listed under `authorization` belong to the global account, `$G`. So do clients when no authentication is
  configured.
- User names (and nkeys) must be unique across all accounts.
- `accounts` may also be a plain list of names, `accounts: [A, B]`, which creates accounts with no users. That is
  useful for leaf node remotes and for the system account.

An account entry accepts these keys:

| Key | Meaning |
|---|---|
| `users` | the account's users |
| `exports` | subjects this account shares; see [Exports](#exports) |
| `imports` | subjects this account takes from others; see [Imports](#imports) |
| `jetstream` | JetStream for the account: `enabled`, `disabled`, or a map of limits; see [Limits](/guide/jetstream/limits) |
| `mappings` (or `maps`) | subject mappings for the account's publishes; see [`mappings`](/reference/configuration#mappings) |
| `limits` | the account's connection, subscription, payload and leaf node limits; see [Account limits](#account-limits) |
| `default_permissions` | permissions for the account's users that have no `permissions` of their own |
| `nkey` | the account's public nkey (`A...`); checked at startup, and otherwise unused, as in nats-server |

The top-level `authorization { default_permissions }` applies only to the users of the `authorization` block, and an
account's only to that account's users, as in nats-server. A user with `permissions: {}` keeps no permissions.

`msg_trace` (or `trace_dest`) is where the events of a message traced by its `traceparent` header alone go; see
[Message tracing](/guide/running/message-tracing#a-traceparent-header-alone). Any other key is refused as unknown.

### Account limits

```text
accounts {
  APP {
    users: [ { user: app, password: s3cret } ]
    limits: { max_connections: 100, max_subscriptions: 1000, max_payload: 65536, max_leafnodes: 2 }
  }
}
```

| Key | Limit |
|---|---|
| `max_connections` (`max_conn`) | the account's client connections; one more gets `-ERR 'maximum account active connections exceeded'` and is closed |
| `max_subscriptions` (`max_subs`) | each connection's subscriptions; one more gets `-ERR 'maximum subscriptions exceeded'` |
| `max_payload` (`max_pay`) | each connection's message size; a larger one gets `-ERR 'Maximum Payload Violation'` and is closed |
| `max_leafnodes` (`max_leafs`) | leaf node connections bound to the account |

Each is an integer; a limit left out is none, and `0` allows none. The server's own `max_payload` and
`max_subscriptions` still apply: when one is lower than the account's, it wins, and the client's debug lines say so
(`Max Payload set to 1048576 from server overrides account or user config`). `maximum subscriptions exceeded` is
logged at most every two seconds for an account. Another key is an error: `Unknown field "max_foo" parsing account
limits`.

## Exports

An export makes subjects of one account available to others. There are two kinds:

- A **stream** export shares messages: importers receive what is published on the subjects.
- A **service** export shares a request and reply service: importers send requests, the exporting account's
  subscribers handle them, and the replies find their way back.

```text
accounts {
  A: {
    users: [ { user: a, password: a } ]
    exports: [
      { stream: "public.>" }                     # any account may import it
      { stream: "private.>", accounts: [B] }     # only account B may
      { service: "req.*" }
      { service: "report", response: stream }
      { service: "secret", accounts: [C] }
    ]
  }
}
```

| Key | Applies to | Meaning |
|---|---|---|
| `stream` | stream | the exported subject; wildcards allowed |
| `service` | service | the exported subject; wildcards allowed |
| `accounts` | both | the accounts allowed to import it. Without it, the export is public. |
| `response` (or `response_type`) | service | how many replies a request gets: `single` (the default), `stream` or `chunked` |
| `threshold` (or `response_threshold`) | service | how long a reply path stays open, as a duration; the default is 2 minutes |
| `account_token_position` | both | the subject's token, counted from 1, that must name the importing account; see below |
| `latency` | service | where measurements of the service's answers go; see [Service latency](#service-latency) |

An entry may not mix `stream` and `service`, and a response setting on a stream export is refused. `allow_trace: true`
on a service export lets a traced request be traced on in the exporting account (on a stream export it is refused:
`Detected allow_trace directive on non-service`).

`account_token_position` lets every account import only its own part of an export. The token there must be a `*` in
the exported subject, and the importing account's name in the imported one; `accounts` is then not looked at. With
`{ service: "req.*.>", account_token_position: 2 }` in account A, account B may import `req.B.>`, and not `req.C.>`
or `req.*.>` (`service import not authorized`).

A `single` service gets one reply per request. With `stream` or `chunked`, the replies keep flowing until the
threshold passes. On the importing side the reply subject is rewritten to an internal `_R_.` subject and mapped back
to the requester's own reply subject.

### Service latency

A service export's `latency` names a subject of the exporting account. For the requests sampled, the server publishes
there how long the service took to answer:

```
exports: [
  { service: "req.*", latency: lat.req }                                  # every request
  { service: "pay", latency: { sampling: "10%", subject: lat.pay } }      # one in ten
  { service: "bill", latency: { sampling: headers, subject: lat.bill } }  # those that ask
]
```

`sampling` is a percentage from 1 to 100 (the default is 100), or `headers`: the requests whose tracing headers ask
for it (`Uber-Trace-Id`, Zipkin's `X-B3-*` and `B3`, or a sampled `traceparent`), which the measurement then carries.

A measurement is nats-server's `io.nats.server.metric.v1.service_latency` JSON: the requester and the responder with
their round trips, and the `service`, `system` and `total` times in nanoseconds. The requester is named by its account
only. A request that fails is measured too, by its `status`: 400 (sent without a reply subject), 408 (the requester
went away), 503 (no responder) and 504 (no answer within `threshold`).

The service must give a single response, and the latency subject may not be one of the account's own services.

## Imports

An import brings an export into the importing account's subject space.

```text
accounts {
  B: {
    users: [ { user: b, password: b } ]
    imports: [
      { stream:  { account: A, subject: "public.>" }, prefix: "from_a" }   # appears as from_a.public.>
      { stream:  { account: A, subject: "private.>" } }                    # appears as private.>
      { service: { account: A, subject: "req.foo" }, to: "a.req" }         # B publishes to a.req
      { service: { account: A, subject: "req.*" } }                        # B publishes to req.*
    ]
  }
  C: {
    users: [ { user: c, password: c } ]
    imports: [
      { stream:  { account: A, subject: "public.>" }, to: "pub_a.>" }
      { service: { account: A, subject: "secret" } }
    ]
  }
}
```

| Key | Meaning |
|---|---|
| `stream: { account, subject }` | the exporting account and the subject to import from it |
| `service: { account, subject }` | the exporting account and the service subject to call |
| `prefix` | stream imports: a token put in front of the subject. No wildcards. |
| `to` | the subject in the importing account. For a stream, where messages arrive; for a service, the subject this account's clients send requests to. |
| `share` | service imports: `true` tells the exporting account who the requester is (below). Default `false`. |

When the import's subject has wildcards, `to` may name them in any order with `$1`-style references or
`{{wildcard(1)}}`, as nats-server allows; `*` takes the next one. A stream import of `foo.*.*` with `to: "bar.$2.$1"`
delivers `foo.a.b` as `bar.b.a`, and a service import of `svc.*.*` with `to: "req.$2.$1"` sends a request on `req.a.b`
to `svc.b.a`. Besides these, only the account functions below are allowed. When the subject has no wildcards, `$1` and the rest are
plain text.

Two functions stand for a token made from an account's name (8 characters, the same on every server). They are replaced
once, when the server reads the configuration or the account's JWT:

| Function | Becomes the hash of | Where |
|---|---|---|
| `{{account-hash()}}` | the account the entry is in | exports; an import's `subject`, `prefix` and `to`; [subject mappings](/reference/configuration) |
| `{{account-hash-import()}}` | the account imported from | an import's `subject`, `prefix` and `to` |

An export of `req.{{account-hash()}}` in `A` is imported as `subject: "req.{{account-hash-import()}}"`. As in
nats-server, a configured service export whose subject has a function cannot have a `threshold`, `latency` or
`allow_trace`; an account JWT's can.

A request that goes through a service import carries a `Nats-Request-Info` header, a JSON object. It names the
importing account (`acc`) and the client's round trip (`rtt`, in nanoseconds). With `share: true` it also has the
client's address, id, user, name, language and version, its server and, for a JWT user, the JWT itself, its issuer, name
and tags. A [latency measurement](#service-latency) describes the requester the same way. Share only with accounts you trust
with that: a user's JWT holds its permissions, though not its key.

The server checks every import against the exports when it reads the configuration. It refuses to start when:

- the exporting account does not exist (`"A" account not defined for stream import`);
- no export covers the subject, or the export names other accounts
  (`Error adding stream import "x": stream import not authorized`);
- a stream import has both `prefix` and `to`;
- `to` does not use every wildcard of the subject, names one it does not have, or uses a mapping function other than
  `{{wildcard(n)}}` (`failed to create mapping transform for stream import subject from "foo.*.*" to "bar.$1": ...`);
- `allow_trace` is set on a service import (`Detected allow_trace directive on a non-stream`). On a stream import,
  `allow_trace: true` lets a traced message be traced on in the importing account.

An import is satisfied by an export of the same subject, or else by the first export whose subject contains it. An
export of `req.*` therefore satisfies an import of `req.foo`.

## How shared messages behave

- A stream import delivers a copy of each message published on the exported subjects to the importing account's
  subscribers on the imported subject.
- A service import forwards a request to the exporting account. If nothing there subscribes to the subject, the
  requester gets a no-responders reply, as for any request.
- As in nats-server, a message that arrives through a service import does not go on through stream imports, and an
  `UNSUB` with a maximum does not limit messages delivered through a stream import.
- Imports are followed for **one hop only**. If account C imports a service from B, and B's handler for it is itself
  a service import from A, the request does not travel on from B to A. Build such chains as direct imports from the
  account that serves them.

## The system account

The server keeps a system account for its own traffic: events such as connects and disconnects, and the requests
the `nats` CLI and `nsc` send, such as `$SYS.REQ.SERVER.PING`. Users in the system account can send those requests;
see [Monitoring and the system account](/guide/running/monitoring).

Which account is the system account:

1. the account named by `system_account` (or `system`), which must exist
   (`error resolving system account: account missing`);
2. else an account called `$SYS`, if the configuration defines one;
3. else a `$SYS` account the server creates, with no users.

To use the system account, give it users:

```text
accounts {
  SYS: { users: [ { user: admin, password: "pw-admin" } ] }
  APP: { users: [ { user: app,   password: "pw-app" } ] }
}
system_account: SYS
```

When `system_account` names the only account the configuration defines, and there is no `authorization` block and
no `no_auth_user`, the accounts block is taken to be there only to give the system account users. Clients that
connect without credentials still get in, to the global account `$G`, as a user the server makes up (`nats-`
and eight random characters, the same across reloads). nats-server does the same.

Every other account imports four services from the system account, so that its own users can ask about themselves:

| Subject in each account | Answers |
|---|---|
| `$SYS.REQ.USER.INFO` | the calling user's name, account and permissions |
| `$SYS.REQ.ACCOUNT.PING.CONNZ` | the account's connections |
| `$SYS.REQ.SERVER.PING.CONNZ` | the account's connections |
| `$SYS.REQ.ACCOUNT.PING.STATZ` | the account's statistics |

`no_system_account: true` (or `no_system`, `no_sys_acc`) turns the system account off.

## Changing accounts at runtime

A configuration reload (see [Signals](/guide/running/signals)) adds, removes and changes accounts, with their exports,
imports, mappings, limits and JetStream settings. Connected clients stay, except that:

- the clients of an account that was removed are closed, and so are users now in another account;
- clients over the account's new `max_connections` or `max_subscriptions` are closed, with the same errors as when they
  log in or subscribe over the limit.

Subscriptions follow the new imports at once. As on nats-server:

- **Streams stay** when their account is removed: they are there again when a later reload brings the account back. An
  account that stays but has no `jetstream` any more has it turned off.
- **The top-level `mappings`** stay in force when a reload drops the whole block. Leave an empty `mappings: {}` to
  remove them.

In operator mode, accounts change at runtime through claims updates; see
[Operator mode and JWTs](/guide/security/operator-mode).

## Not supported yet

Not followed: chained imports beyond one hop. See [Not supported yet](/reference/not-supported) for the whole list.
