# Monitoring and the system account

nats-ceesafe offers two ways to look inside a running server, both taken from nats-server:

- an **HTTP monitor**, serving JSON on a port of its own;
- the **system account**, through which a client with the right credentials can ask any server in a cluster for
  the same reports, and can listen to events.

[Monitoring endpoints](/reference/monitoring) is the compact reference; this page explains how to use them.

## Turning on the HTTP monitor

The monitor is off unless you give it a port.

On the command line:

```sh
nats-ceesafe -m 8222            # or --http_port 8222
```

In a configuration file, any one of these:

```text
http_port: 8222                 # all interfaces
monitor_port: 8222              # the same, another name
http: "127.0.0.1:8222"          # a host and port; here, loopback only
```

The log confirms it:

```text
[INF] Starting http monitor on 127.0.0.1:8222
```

`http_base_path` serves every endpoint under a prefix, as nats-server does: with `http_base_path: /mon`, `/varz` is
at `/mon/varz` and the index page is at `/mon`. Anything outside the prefix is `404`.

`https: "127.0.0.1:8222"` or `https_port: 8222` (`-ms` on the command line) serves the monitor over HTTPS instead, with the
certificate and key of the top-level `tls` block; see [TLS](/guide/security/tls). HTTP and HTTPS ports together, or HTTPS
without a `tls` block, stop the server at startup, as on nats-server:

```text
[FTL] Can't start monitoring: TLS cert and key required for HTTPS
```

The monitor has no authentication of its own, so it can reveal client addresses, names and subjects. Bind it to
loopback with `http: "127.0.0.1:8222"`, or keep the port behind a firewall, and reach it through an SSH tunnel when
you need it.

## The endpoints

Every endpoint answers `GET` only (anything else gets `405 Method Not Allowed`) and returns JSON.

| Path | What it reports |
|---|---|
| `/healthz` | `{"status":"ok"}` once the server accepts clients, a 500 while it is still starting, or a 503 once JetStream stopped because its store could not be written |
| `/varz` | the server's identity, settings (ports, limits, timeouts; the `cluster`, `gateway`, `leaf`, `mqtt` and `websocket` blocks) and totals (connections, messages, bytes, slow consumers) |
| `/connz` | the client connections: address, name, client library, counters, pending bytes, subscriptions |
| `/subsz` | the subscription table's statistics, and optionally the subscriptions themselves (`/subscriptionsz` is the same) |
| `/accountz` | the accounts, and the detail of one |
| `/jsz` | JetStream's configuration, usage, API counters and, in a cluster, the meta group |
| `/raftz` | the Raft groups this server takes part in, in a cluster with JetStream |
| `/routez` | the route connections to the other servers of the cluster: which server, who dialed, counters, subscriptions |
| `/leafz` | the leaf node connections: the remote server, its account, whether it is a spoke, counters, subscriptions |
| `/gatewayz` | the gateway connections, outbound and inbound, by remote cluster, and each account's interest |

Any other path returns `404 page not found`.

### Examples

```sh
curl -s http://127.0.0.1:8222/varz
curl -s 'http://127.0.0.1:8222/connz?subs=1'                     # with each client's subscriptions
curl -s 'http://127.0.0.1:8222/subsz?subs=1&test=orders.new'     # which subscriptions match a subject
curl -s 'http://127.0.0.1:8222/accountz?acc=APP'                 # one account in detail
```

A query parameter with a bad value is a `400 Bad Request` with Go's error text, as nats-server gives it:

```text
$ curl -s 'http://127.0.0.1:8222/subsz?limit=x'
strconv.Atoi: parsing "x": invalid syntax
$ curl -s 'http://127.0.0.1:8222/accountz?acc=NOPE'
Account NOPE does not exist
```

`/connz` reads nats-server's query parameters (`sort`, `offset`, `limit`, `cid`, `acc`, `user`, `auth`, `subs`,
`state`). Like nats-server, it keeps the last 10,000 closed client and leaf connections (`max_closed_clients`), with
when and why each closed, for `state=closed` and `state=any`. `/jsz` reads its options too
(`accounts`, `streams`, `consumers`, `config`, `acc` and the rest). `/healthz` reads `details` and `js-server-only`, `/varz` none. The
[reference](/reference/monitoring#http-endpoints) lists exactly what each endpoint reads.

### What to watch

| Signal | Where |
|---|---|
| The server accepts clients | `/healthz` |
| Connections against `max_connections` | `/varz`: `connections`, `total_connections` |
| Clients falling behind | `/varz`: `slow_consumers`; `/connz`: `pending_bytes` per client |
| Message and byte rates | `/varz`: `in_msgs`, `out_msgs`, `in_bytes`, `out_bytes` (take the difference between two readings) |
| JetStream storage against its limits | `/jsz`: `memory` and `storage` against `config.max_memory` and `config.max_storage` |
| JetStream API errors | `/jsz`: `api.errors` against `api.total` |

## The system account

Every server outside operator mode has a system account. Without configuration it is called `$SYS` and has no users, so nobody can use
it. To use it, give it users and name it:

```text
accounts {
  SYS { users: [ { user: sys, password: "..." } ] }
  APP { users: [ { user: app, password: "..." } ], jetstream: enabled }
}
system_account: SYS
```

In operator mode the system account comes from the operator JWT or `system_account`, and there is none when neither
names one (with `trusted_keys` too); see [Operator mode and JWTs](/guide/security/operator-mode).
`no_system_account: true` turns the system account off.

A client connected as a system user can ask servers for reports with requests on `$SYS.REQ.…` subjects. The `nats`
CLI's `server` commands use them:

```sh
nats -s nats://sys:...@127.0.0.1:4222 server ping
nats -s nats://sys:...@127.0.0.1:4222 server list
nats -s nats://sys:...@127.0.0.1:4222 server info
nats -s nats://sys:...@127.0.0.1:4222 server request connections
```

### Server requests

Each server answers these on `$SYS.REQ.SERVER.PING.<kind>` (every server replies) and on
`$SYS.REQ.SERVER.<server id>.<kind>` (only that server replies). The reply wraps the report in
`{"server":{…},"data":{…}}`.

| Kind | Answer |
|---|---|
| `STATSZ` | server statistics, as `nats server list` shows them (also `$SYS.REQ.SERVER.PING` on its own) |
| `VARZ`, `CONNZ`, `SUBSZ`, `ACCOUNTZ`, `JSZ`, `RAFTZ`, `HEALTHZ`, `ROUTEZ`, `GATEWAYZ`, `LEAFZ` | the same reports as the HTTP endpoints |
| `IDZ` | the server's name, host and id |

The request body is JSON options, as for nats-server. `PING` requests can be narrowed to some servers with
`server_name`, `host` or `tags`.

Three requests act on one server, so they are answered on `$SYS.REQ.SERVER.<server id>.<kind>` only. They reply
`{"server":{…}}` when they worked and add `"error":{"code":500,"description":"…"}` when they did not:

| Kind | What it does |
|---|---|
| `KICK` | closes the client or leaf node connection `{"cid":N}`; `/connz?state=closed` gives the reason `Kicked` |
| `LDM` | sends the client `{"cid":N}` the lame duck mode INFO, so it moves to another server |
| `RELOAD` | reloads the configuration file, as `SIGHUP` does; the error is the reason a reload failed |

```sh
nats --context sys request '$SYS.REQ.SERVER.NDJ...WXYZ.KICK' '{"cid":7}'
```

### Counting subscribers

A system user can ask how many subscribers a subject has on `$SYS.DEBUG.SUBSCRIBERS`. The body is the subject,
optionally followed by a space and a queue group; the answer is the number. A wildcard subject counts the
subscriptions it covers. Without a header the count is for the system account; a `Nats-Request-Info` header with
`{"acc":"<account>"}` names another account. In a cluster the servers with connections to the account add their
counts (`$SYS.REQ.ACCOUNT.NSUBS`), within half a second.

```sh
nats --context sys request '$SYS.DEBUG.SUBSCRIBERS' 'orders.new workers' -H 'Nats-Request-Info:{"acc":"APP"}'
```

### Account requests

On `$SYS.REQ.ACCOUNT.<account>.<kind>`, for `CONNZ`, `SUBSZ`, `LEAFZ`, `JSZ`, `INFO` and `STATZ`, a system user can
ask about one account. `STATZ` returns nothing for an account without connections unless the request sets
`"include_unused":true`.

Every account, not just the system account, can make a few requests about itself, through imports the server adds
automatically:

| Subject | Answer |
|---|---|
| `$SYS.REQ.USER.INFO` | the connected user's name, account and permissions |
| `$SYS.REQ.ACCOUNT.PING.CONNZ` | the account's own connections |
| `$SYS.REQ.SERVER.PING.CONNZ` | the same, as nats-server maps it |
| `$SYS.REQ.ACCOUNT.PING.STATZ` | the account's own statistics |

```sh
nats -s nats://app:...@127.0.0.1:4222 request '$SYS.REQ.USER.INFO' ''
```

With a full directory resolver in operator mode, the server also answers the claims requests `nsc` uses
(`$SYS.REQ.CLAIMS.LIST`, `.UPDATE`, `.DELETE`, `.PACK`, and `$SYS.REQ.ACCOUNT.<account>.CLAIMS.LOOKUP`).

### What is not answered

These requests from nats-server have no responder in nats-ceesafe, so a client gets "no responders":
`PROFILEZ`, `EXPVARZ` and `IPQUEUESZ`.

### Events

The server publishes events into the system account. Subscribe with a system user to see them:

```sh
nats -s nats://sys:...@127.0.0.1:4222 sub '$SYS.>'
```

| Subject | When |
|---|---|
| `$SYS.ACCOUNT.<account>.CONNECT` | a client connected |
| `$SYS.ACCOUNT.<account>.DISCONNECT` | a client disconnected, with its counters and the reason |
| `$SYS.SERVER.<server id>.CLIENT.AUTH.ERR` | a client failed to authenticate |
| `$SYS.ACCOUNT.<account>.SERVER.CONNS` and `$SYS.SERVER.ACCOUNT.<account>.CONNS` | an account's connection count changed |
| `$SYS.SERVER.<server id>.STATSZ` | the server's statistics, sent periodically |
| `$SYS.SERVER.<server id>.SHUTDOWN` | the server is stopping |
| `$SYS.SERVER.<server id>.LAMEDUCK` | the server entered lame duck mode |

One successful and one failed login, seen from `$SYS.>`:

```text
[#1] Received on "$SYS.SERVER.ACCOUNT.APP.CONNS"
[#2] Received on "$SYS.ACCOUNT.APP.SERVER.CONNS"
[#3] Received on "$SYS.ACCOUNT.APP.CONNECT"
...
[#6] Received on "$SYS.ACCOUNT.APP.DISCONNECT"
[#7] Received on "$SYS.SERVER.N3GMG...EYT7L.CLIENT.AUTH.ERR"
[#8] Received on "$SYS.ACCOUNT.$G.DISCONNECT"
```

An authentication failure is followed by a disconnect event in the global account `$G`, as nats-server reports it.

The statistics in `STATSZ` differ from nats-server's in two known ways: the memory and CPU figures, and the
subscription totals, which leave out some of nats-server's internal `$SYS` subscriptions. See
[Differences from nats-server](/reference/differences).
