# Monitoring endpoints

The HTTP endpoints and system account requests nats-ceesafe 1.0.0 answers, and the parameters each one reads. For
an introduction, see [Monitoring and the system account](/guide/running/monitoring). The implementation is
[nats_core/src/monitor.cee](https://github.com/CeeSafe/nats-ceesafe/blob/main/nats_core/src/monitor.cee) (HTTP)
and [nats_core/src/router.cee](https://github.com/CeeSafe/nats-ceesafe/blob/main/nats_core/src/router.cee)
(system requests).

## Enabling

| Where | Setting |
|---|---|
| Command line | `-m <port>`, `--http_port <port>`; HTTPS: `-ms <port>`, `--https_port <port>` |
| Config file | `http_port: <port>`, `monitor_port: <port>`, `http: "<host>:<port>"`, `http_base_path: <prefix>`; HTTPS: `https_port: <port>`, `https: "<host>:<port>"` |

Without a host, the monitor listens on all interfaces (`0.0.0.0`).

HTTPS monitoring uses the server's `tls` block: its certificate and key, with no client certificate asked for, even
when `verify` is set. Without a `tls` block the server stops with
`Can't start monitoring: TLS cert and key required for HTTPS`, and setting both an HTTP and an HTTPS port stops it
with `can't specify both HTTP (...) and HTTPs (...) ports`, as nats-server does. A plain HTTP request to the HTTPS
port gets `400 Bad Request` and the log line `monitoring: TLS handshake error from <address>: client sent an HTTP
request to an HTTPS server`.

## HTTP endpoints

All endpoints answer `GET` only; any other method gets `405 Method Not Allowed`. An unknown path gets
`404 page not found`. With `http_base_path`, the endpoints are under the prefix and the index page is the prefix
itself. A path that is not clean (`//`, `/./`, `/../`) gets a `307` to its clean form, as Go's HTTP server sends it. A parameter with a value that does not parse gets `400 Bad Request` with Go's error text (for
example `strconv.Atoi: parsing "x": invalid syntax`). Parameters not listed are ignored.

| Endpoint | Parameters read | Notes |
|---|---|---|
| `/` (the base path) | none | An HTML index with a link to each endpoint below. |
| `/healthz` | `account`, `stream`, `consumer`, `js-enabled-only`, `js-server-only`, `js-meta-only`, `leaf-remotes-connected`, `details` | `{"status":"ok"}` once the server accepts clients. Until then, while JetStream reads its streams back, status 500 with `{"status":"error","error":"failed to be ready for connections after 1ms: server"}`; status 503 with `{"status":"unavailable","error":"JetStream not enabled"}` once JetStream stopped because [its store could not be written](/guide/jetstream/enabling#when-the-store-cannot-be-written). In a cluster, status 503 while there is no meta leader (`JetStream has not established contact with a meta leader`). With `account`, `stream` and `consumer`, status 404 when this server does not have what is named; on a single server that includes a stream in memory, as on nats-server. `leaf-remotes-connected=true`: status 503 while a leaf node remote is not connected. `js-enabled-only=true` checks only that JetStream runs, `js-meta-only=true` stops at the meta leader, and `js-server-only=true` leaves JetStream out; `details=true` gives a list, `errors`, with a `type` for each. Whether each stream and consumer was read back and is current with its leader is [not checked](/reference/differences#logging). |
| `/varz` | none | Identity, settings and counters. `version` is the protocol version (`2.16.0`), not nats-ceesafe's own. `config_digest` is the configuration file's digest, the one `-t` prints. A reload updates `config_load_time`, `config_digest` and the limits (`ping_interval`, `ping_max`, `auth_timeout`, `max_control_line`, `max_payload`). `http_req_stats` counts the requests each endpoint has had, as nats-server counts them. |
| `/connz` | `subs` (`1`/`true`: subjects; `detail`: sid, queue, messages), `sort` (`cid`, `start`, `subs`, `pending`, `msgs_to`, `msgs_from`, `bytes_to`, `bytes_from`, `last`, `idle`, `uptime`, `rtt`, and with `state=closed`, `stop` and `reason`), `offset`, `limit` (default 1024), `cid`, `acc`, `user`, `mqtt_client`, `auth` (`authorized_user`, `account`, `jwt`, `issuer_key`, `name_tag`, `tags`), `state` (`open`, `closed`, `any`/`all`) | Clients and leaf nodes, not routes or gateways. Closed connections are the last `max_closed_clients` (10,000) to close, with `stop` and `reason`, their subscriptions as they were, and the user a refused login tried. A bearer token's `jwt` is never given. `name_tag` is the account's; without `auth`, a closed connection's is its JWT user's name. Bad values get nats-server's 400 text. |
| `/subsz`, `/subscriptionsz` | `subs` (boolean), `offset`, `limit`, `acc` (one account), `test` (a literal subject: only subscriptions that match it) | A `test` that is not a valid publish subject is a `400`. |
| `/accountz` | `acc` | Without `acc`: the list of account names and the system account. With it: that account's detail; in operator mode with its `jwt`, the claims in it (`decoded_jwt`), `issuer_key`, `name_tag`, `tags` and `revoked_user`, and `validation_result_jwt` for what is wrong with the JWT but does not stop its use, such as an expiry since. An unknown account is a `400`: `Account X does not exist`. |
| `/jsz` | `acc`, `accounts`, `streams`, `consumers`, `direct-consumers` (with `consumers`: the mirrors' and sources' consumers, as `direct_consumer_detail`), `config`, `offset`, `limit`, `leader-only`, `raft`, `stream-leader-only` | JetStream totals, `config`, `limits`, `api` counters, the meta group in a cluster, and with the options `account_details`: each account's usage and API counts, its streams (`stream_detail`: cluster, config, state, mirror and sources) and their consumers (`consumer_detail`). Accounts are listed in name order. Not read: `direct-consumers` (direct consumers are not listed). |
| `/routez` | `subs` (`1`/`true`: subjects; `detail`) | The routes, each pooled connection and each account's own route apart: `remote_id`, `remote_name`, `did_solicit`, `is_configured`, address, times, counters, the interest the route sent, `account` and `compression` (the mode the two servers settled on). |
| `/leafz` | `subs` (boolean), `acc` | The leaf node connections: `name` (the remote server), `is_spoke`, `is_isolated`, `account`, address, `rtt`, counters, the interest the leaf sent, `compression`, `websocket`. |
| `/gatewayz` | `gw_name`, `accs`, `acc_name`, `subs` (`1`/`true`, `detail`) | This cluster's gateway (`name`, `host`, `port`), `outbound_gateways` by remote cluster (`configured`, `connection`) and `inbound_gateways` (a list per remote cluster). With `accs` or `acc_name`, each account: always `Interest-Only` (this server switches every account at once, as nats-server does), and on outbound connections the interest heard (`num_subs`, `num_queue_subs`, the subscriptions with `subs`). `host` is the listen host as configured (`0.0.0.0` when none), where nats-server gives one of the machine's addresses. |
| `/raftz` | `acc`, `group` | The Raft groups of the account (the system account by default), or one group. `404 No Raft nodes registered` when the server has no Raft group, as on a single server. |

Not served: `/accstatz`, `/stacksz`, `/ipqueuesz`, `/expvarz` and `/profilez`.

## System account requests

Made by a user of the system account. Replies are `{"server":{…},"data":{…}}`, or `{"server":{…},"error":{…}}`.

### Server requests

Subscribed as `$SYS.REQ.SERVER.PING.<kind>` (every server answers) and `$SYS.REQ.SERVER.<server id>.<kind>` (one
server answers). The body may carry the endpoint's options as JSON, and, for `PING`, the filters `server_name`,
`host` and `tags`.

| Kind | Answer |
|---|---|
| `STATSZ` | server statistics (also on `$SYS.REQ.SERVER.PING`) |
| `VARZ` | as `/varz` |
| `CONNZ` | as `/connz`; the option `acc` limits it to one account |
| `SUBSZ` | as `/subsz`; options `subscriptions`, `offset`, `limit`, `account`, `test` |
| `ACCOUNTZ` | as `/accountz`; the option `account` selects one account |
| `JSZ` | as `/jsz`, with nats-server's JSON options: `account`, `accounts`, `streams`, `consumer`, `direct_consumer`, `config`, `leader_only`, `offset`, `limit`, `raft`, `stream_leader_only`. With `leader_only`, only the meta leader answers. |
| `RAFTZ` | as `/raftz`; options `account`, `group` |
| `HEALTHZ` | as `/healthz`, with its parameters as JSON options, and the status as `status_code` |
| `IDZ` | name, host and id |
| `ROUTEZ`, `GATEWAYZ`, `LEAFZ` | as `/routez`, `/gatewayz` and `/leafz`, with nats-server's options (`subscriptions`, `subscriptions_detail`; `name`, `accounts`, `account_name`; `account`) |
| `KICK` | `{"cid":N}`: closes that client or leaf node connection (reason `Kicked`); errors `no such client or leafnode id`. Server id form only |
| `LDM` | `{"cid":N}`: sends that client the lame duck mode INFO; errors `no such client id`, `client does not support Lame Duck Mode or is not ready to receive the notification`. Server id form only |
| `RELOAD` | reloads the configuration as `SIGHUP` does; a failed reload's reason is the error. Server id form only |

### Account requests

`$SYS.REQ.ACCOUNT.<account>.<kind>`:

| Kind | Answer |
|---|---|
| `CONNZ` | the account's connections |
| `SUBSZ` | the account's subscriptions |
| `JSZ` | the account's JetStream detail (usage, API counts, and with `streams`, `consumer`, `config` its streams and consumers); a 500 error for an account not known or without JetStream |
| `INFO` | the account's details |
| `STATZ` | the account's statistics; nothing for an account without connections unless `"include_unused":true` (the `PING` form also reads `accounts`, a list of names) |
| `LEAFZ` | the account's leaf node connections |
| `CONNS` | subscribed for the servers' exchange of connection counts |

### Requests any account may make

Imported into every account automatically:

| Subject | Answer |
|---|---|
| `$SYS.REQ.USER.INFO` | the caller's user, account and permissions |
| `$SYS.REQ.ACCOUNT.PING.CONNZ` | the caller's account's connections |
| `$SYS.REQ.SERVER.PING.CONNZ` | the same |
| `$SYS.REQ.ACCOUNT.PING.STATZ` | the caller's account's statistics |

### Subscriber counts

| Subject | Answer |
|---|---|
| `$SYS.DEBUG.SUBSCRIBERS` | the number of subscribers to `<subject>[ <queue>]` in the requester's account, or the account a `Nats-Request-Info` header names (`svc`, else `acc`): clients' and accepted leaf nodes' subscriptions; with a cluster, the other servers' added (up to 500 ms). Not answered for an unknown account or a header that is not JSON |
| `$SYS.REQ.ACCOUNT.NSUBS` | between servers: `{"acc","subject","queue"}` (the queue in base64), answered with this server's count by a server with connections to the account |

### Claims requests

Answered only with the full directory resolver in operator mode:

| Subject | Purpose |
|---|---|
| `$SYS.REQ.ACCOUNT.<account>.CLAIMS.LOOKUP` | fetch an account JWT |
| `$SYS.REQ.CLAIMS.LIST` | list the stored accounts |
| `$SYS.REQ.CLAIMS.UPDATE`, `$SYS.REQ.ACCOUNT.<account>.CLAIMS.UPDATE` | store an account JWT (`nsc push`) |
| `$SYS.REQ.CLAIMS.DELETE` | delete account JWTs |
| `$SYS.REQ.CLAIMS.PACK` | send the stored JWTs (`nsc pull`) |

### Not answered

`PROFILEZ`, `EXPVARZ` and `IPQUEUESZ` have no responder: a request gets "no responders".

## Events

Published in the system account:

| Subject | Event |
|---|---|
| `$SYS.ACCOUNT.<account>.CONNECT` | client connected |
| `$SYS.ACCOUNT.<account>.DISCONNECT` | client disconnected |
| `$SYS.SERVER.<server id>.CLIENT.AUTH.ERR` | authentication failed, for clients and leaf nodes |
| `$SYS.ACCOUNT.<account>.SERVER.CONNS`, `$SYS.SERVER.ACCOUNT.<account>.CONNS` | account connection counts |
| `$SYS.SERVER.<server id>.STATSZ` | periodic server statistics |
| `$SYS.SERVER.<server id>.SHUTDOWN` | server stopping |
| `$SYS.SERVER.<server id>.LAMEDUCK` | server in lame duck mode |
