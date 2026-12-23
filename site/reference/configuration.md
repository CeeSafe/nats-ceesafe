# Configuration

This page lists every key the server reads from a configuration file, block by block. For the file format itself
(separators, blocks, variables, `include`, units), see [Configuration files](/guide/running/configuration).

## How keys are checked

- **Keys are not case-sensitive.** `Port`, `PORT` and `port` are the same key. The one exception is the map form of
  `resolver`, whose keys must be written in lower case.
- **Many keys have aliases.** They are listed with the key, separated by a slash: `max_connections` / `max_conn`.
- **A key the server does not know stops it.** The server exits with status 1 and a message such as
  `nats-ceesafe: server.conf: unknown field "prof_port"`. This includes keys that nats-server knows but this server
  does not, such as `prof_port`, `ocsp` and `default_js_domain`.
- **A key that is not supported yet also stops it.** Keys marked **refused** below are recognised, but the server
  exits with a message such as `tls 'cipher_suites' is not supported yet`. A configuration is never applied in part.
- **A variable is not a key.** An entry that is used as a `$variable` elsewhere in the file is not reported as
  unknown. This does not hold in the `websocket` and `mqtt` blocks, in user entries or in permissions, where every
  key must be a real key.
- **Some keys are accepted and ignored.** They are marked **ignored**. The server starts, but the setting has no
  effect; the behaviour stays at nats-server's default.
- **Command-line flags win.** A flag overrides the same setting in the file. See [Command line](/reference/command-line).

### Value types

| Type | What to write |
| --- | --- |
| integer | A whole number, such as `4222`. |
| size | An integer, optionally with a unit: `64MB`, `1GB`, `512KB`. See [units](/guide/running/configuration#sizes). |
| duration | A quoted string such as `"2m"`, `"1m30s"`, `"500ms"`. An integer is taken as seconds, with a warning. Always quote a duration: `2m` without quotes is the size 2,000,000, which is then read as seconds. |
| string | Quoted or unquoted text. |
| boolean | `true` or `false`; `yes`/`no` and `on`/`off` also work. |
| map | A block in braces: `{ ... }`. |
| list | Values in brackets: `[ a, b ]`. |

## Top-level keys

### Client listener and limits

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `port` | integer | `4222` | The port clients connect to. Must be in the range 0 to 65535; `-1` (a random port) is refused as out of range. |
| `client_advertise` | string | none | The `host:port` (or host, with the client port) clients are told: the `host` and `port` of their `INFO`, `/varz`'s, and the only URL of this server in `connect_urls`. Use it when clients reach the server at another address, behind NAT or a container's port mapping. A value Go cannot parse stops the server (`Error setting server INFO with ClientAdvertise value of ...`). A reload cannot change it yet. |
| `host` / `net` | string | `0.0.0.0` | The address or host name the client listener binds to. `0.0.0.0` takes IPv4 and IPv6 connections, here and for the other listeners. A name is resolved at start, and its first IPv4 address (else its first) is used, as nats-server does. |
| `listen` | string or integer | | `host:port` (IPv6 in brackets, such as `[::1]:4222`) or just a port. Sets `host` and `port` together. |
| `server_name` | string | the server ID | The server's name, shown in monitoring and used by clustering. It may not contain spaces. Clustered JetStream and MQTT with a cluster or gateway need it. |
| `server_tags` | string or list | none | Tags for JetStream placement. Each tag is trimmed and lower-cased, and repeats are dropped. |
| `server_metadata` | map of strings | none | Names and values shown as `metadata` in `/varz` and in the server object of system events. |
| `max_payload` | size | `1MB` (1,048,576) | The largest message payload a client may publish. It may not exceed `max_pending`, and values above 64 MiB are refused as not supported yet. |
| `max_pending` | size | `64MB` (67,108,864) | The most bytes the server buffers for one client before it treats it as a slow consumer. |
| `write_deadline` | duration | `10s` | How long a write to a client may take, and to a route, gateway or leaf node whose block sets none. A connection that misses it is a slow consumer. An integer is seconds, with nats-server's warning to use a duration. A reload changes it for new connections. |
| `write_timeout` | string | `default` | What a missed write deadline does to a client: `close` (the default for clients) closes it; `retry` keeps it while the write moves, and closes it when nothing was written; over TLS a missed deadline closes it either way, as in nats-server. Links have their own, in their blocks. Not reloadable. |
| `proxy_protocol` | boolean | `false` | Client connections may start with a PROXY protocol header (v1 or v2), whose address the server then uses for the client. See [Behind a load balancer](/guide/operations/production#behind-a-load-balancer). Not reloadable. |
| `allow_non_tls` | boolean | `false` | With TLS on, also accept clients in plaintext, on the client and MQTT ports: INFO says `tls_available` instead of `tls_required`, and the client's first bytes decide. **Such clients send their credentials in the clear.** No effect with `handshake_first: true`. Changing it needs a restart. |
| `max_control_line` | size | `4096` | The longest protocol line (such as a `PUB` or `SUB` line) a client may send. Values above 2,147,483,647 are refused. |
| `max_connections` / `max_conn` | integer | `65536` | The most client connections at once. `0` means the default; a negative value refuses every client. |
| `max_subscriptions` / `max_subs` | integer | `0` (no limit) | The most subscriptions one connection may hold. |
| `max_subscription_tokens` / `max_sub_tokens` | integer | none | The most tokens a client's subscription subject may have, 1 to 255. A longer one is refused: `-ERR 'Permissions Violation for Subscription to "a.b.c", too many tokens'`. Changing it needs a restart. |
| `no_fast_producer_stall` | boolean | `false` | `false`: a client that publishes to a slow consumer is slowed down. `true`: it is not, and messages are not delivered to a consumer with more than three quarters of `max_pending` waiting. |
| `max_closed_clients` | integer | `10000` | How many closed connections `/connz?state=closed` keeps. A reload cannot change it. |
| `ping_interval` | duration | `"2m"` | How often the server pings an idle client. |
| `ping_max` | integer | `2` | How many pings may go unanswered before the server closes the connection. |
| `no_auth_user` | string | none | The user that a client which sends no credentials is logged in as. It must be one of the configured `users` (by name or nkey). See [Authentication](/guide/security/authentication). |

### Monitoring

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `http_port` / `monitor_port` | integer | none | The HTTP monitoring port. Without it (or `-m`) there is no monitoring listener. |
| `http` | string or integer | | `host:port` or a port for the monitoring listener. Sets the monitoring host and port together. |
| `https` | string or integer | | `host:port` or a port for monitoring over HTTPS, with the server's `tls` block. |
| `https_port` | integer | none | The HTTPS monitoring port. Needs `tls`; not together with `http_port`. |
| `http_base_path` | string | `""` | A prefix for every monitoring endpoint, normalized as nats-server does (`mon`, `/mon/` and `/a/../mon` all mean `/mon`). `/varz` shows it as written. A reload cannot change it. |

See [Monitoring and the system account](/guide/running/monitoring) and [Monitoring endpoints](/reference/monitoring).

### Lame duck mode

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `lame_duck_duration` | duration | `"2m"` | The time over which lame duck mode closes the clients. Must be at least 30 seconds. |
| `lame_duck_grace_period` | duration | `"10s"` | How long lame duck mode waits before it closes the first client. Must be shorter than `lame_duck_duration`. |

See [Signals, reload and lame duck mode](/guide/running/signals).

### Logging and process files

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `debug` | boolean | `false` | Write `[DBG]` lines. |
| `trace` | boolean | `false` | Write `[TRC]` lines: the protocol each client sends and receives. |
| `trace_verbose` | boolean | `false` | Sets `trace` to the same value. This server has no further verbose trace level. |
| `trace_headers` | boolean | `false` | Sets `trace` to the same value, and trace lines show a message's headers instead of its payload. |
| `logtime` | boolean | `true` | Put the date and time on each log line. |
| `logtime_utc` | boolean | `false` | Write the time in UTC instead of local time. |
| `log_file` / `logfile` | string | none (standard error) | Append log lines to this file instead of standard error. |
| `max_traced_msg_len` | integer | `0` (no limit) | The longest message payload a trace line shows, cut with `...` after it. A reload can change it, with the notice `Reloaded: max_traced_msg_len = <n>`. |
| `log_size_limit` / `logfile_size_limit` | size | `0` (no limit) | Rotate the log file when it grows past this many bytes. |
| `log_max_num` / `logfile_max_num` | integer | `0` (keep all) | The most log files to keep after rotation, the current one included. |
| `pid_file` / `pidfile` | string | none | Write the process ID to this file at startup. |
| `ports_file_dir` | string | none | Write a JSON file listing the listeners' URLs to this directory. |
| `syslog` | boolean | `false` | Log to the local syslog daemon (unless `log_file` or `remote_syslog` is set). See [Logging](/guide/running/logging#syslog). |
| `remote_syslog` | string | none | Log to a syslog server: `udp://host:port`, `tcp://host:port` or `unix:///path` (unless `log_file` is set). |

See [Logging](/guide/running/logging).

### Security

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `authorization` | map | none | Users, a token or a single user for the global account. See [`authorization`](#authorization). |
| `accounts` | map or list | none | Accounts, their users, exports, imports and JetStream limits. See [`accounts`](#accounts). |
| `tls` | map | none | TLS for client connections. See [`tls`](#tls). |
| `system_account` / `system` | string | `$SYS` | The name of the system account. If no account has the name, a `$SYS` account is made; any other missing name is an error. In operator mode, or with `trusted_keys`, there is no system account unless one is named (here or in the operator JWT). |
| `connect_error_reports` | integer | `3600` | A route, leaf node or gateway that has never connected logs a failed dial as an error at the first attempt and every this many attempts; the others are debug lines. A reload can change it. |
| `reconnect_error_reports` | integer | `1` | The same, for a link that was connected before. |
| `no_header_support` | boolean | `false` | Turn message headers off, as nats-server does. Every INFO and CONNECT says `headers: false`. A client's HPUB closes its connection, and `no_responders` is refused with `-ERR 'no responders requires headers support'`. Other servers send their messages here without headers. A reload cannot change it. |
| `no_system_account` / `no_system` / `no_sys_acc` | boolean | `false` | Run without a system account. |
| `operator` / `operators` | string or list | none | Operator mode: the operator JWT, or the path of a file holding it, or a list of them. `root_operators`, `root_operator`, `roots` and `root` are other names for it. A reload cannot change it. See [Operator mode and JWTs](/guide/security/operator-mode). |
| `resolver` / `account_resolver` / `accounts_resolver` | string or map | none | Where account JWTs come from in operator mode. See [`resolver`](#resolver). |
| `resolver_preload` | map | none | Account public keys mapped to their JWTs, loaded at startup. |
| `default_sentinel` | string | none | The user JWT of a client that gives none, in operator mode: a bearer token, or a user of a scoped signing key. For an account's [auth callout](/guide/security/operator-mode#auth-callout). |
| `trusted` / `trusted_keys` | string or list | none | Operator public keys whose account JWTs are trusted, without an operator JWT. Not with `operator`, nor with a directory resolver. A reload cannot change them. See [Trusted keys](/guide/security/operator-mode#trusted-keys). |
| `mappings` / `maps` | map | none | Subject mappings for the global account (`$G`). See [`mappings`](#mappings). |
| `proxies` | map | none | Trusted proxies: `trusted`, a list of `{ key }` (or `{ public_key }`), each a public nkey. A client that comes through one sends `proxy_sig`, the proxy's signature of the nonce; a signature no trusted key made is refused. A reload can change the list: clients of a proxy that is no longer trusted are closed. See [Trusted proxies](/guide/security/authentication#trusted-proxies). |

### Other blocks

| Key | Type | Description |
| --- | --- | --- |
| `cluster` | map | Routes to other servers in the same cluster. See [`cluster`](#cluster). |
| `gateway` | map | Gateways to other clusters. See [`gateway`](#gateway). |
| `leafnodes` / `leaf` | map | Leaf node connections. See [`leafnodes`](#leafnodes). |
| `jetstream` | boolean, string or map | JetStream persistence. See [`jetstream`](#jetstream). |
| `websocket` / `ws` | map | WebSocket clients. See [`websocket`](#websocket). |
| `mqtt` | map | MQTT clients. See [`mqtt`](#mqtt). |

### Refused top-level keys

These keys are recognised and stop the server with `'<key>' is not supported yet`:

| Key | Note |
| --- | --- |

## authorization

The `authorization` block sets who may connect to the global account (`$G`). It takes one of three forms: a single
user and password, a token, or a list of users.

```text
authorization {
  users: [
    { user: alice, password: "s3cret" }
    { nkey: UDXU4RCSJNZOIQHZNWXHXORDPRTGNJAHAHFRGZNEEJCPQTT2M7NLCNF4 }
  ]
  timeout: 2
}
```

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `user` / `username` | string | none | A single user's name. Cannot be combined with `users`. |
| `pass` / `password` | string | none | The single user's password, in clear or as a bcrypt hash. |
| `token` | string | none | A token clients must send. May be a bcrypt hash. Cannot be combined with `users`. |
| `timeout` | number | `2` seconds | Seconds a client has to send `CONNECT` once it is connected. May be a fraction, such as `0.5`. With client TLS and no `timeout`, the default is the TLS timeout plus one second. |
| `users` | list | none | Users, each a map described in [users](#users). |
| `default_permissions` / `default_permission` / `permissions` | map | none | [Permissions](#permissions) for users that have none of their own. |
| `auth_callout` / `auth_hook` | map | none | An [auth callout](/guide/security/authentication#auth-callout): a service that decides who logs in. An error with an `operator`, where an account's JWT [configures it](/guide/security/operator-mode#auth-callout); refused with `trusted` or `trusted_keys` alone. |
| `proxy_required` | boolean | `false` | The single user, or the token, logs in only through a trusted proxy. |

See [Authentication](/guide/security/authentication) and [Authorization](/guide/security/authorization).

### users

Each entry in a `users` list (in `authorization` or in an account) is a map.

| Key | Type | Description |
| --- | --- | --- |
| `user` / `username` | string | The user's name. Required unless `nkey` is given. Names must be unique across all accounts. |
| `pass` / `password` | string | The password, in clear or as a bcrypt hash. |
| `nkey` | string | A user public nkey (it starts with `U`). An nkey user takes no name or password. |
| `permissions` / `permission` / `authorization` | map | The user's [permissions](#permissions). |
| `allowed_connection_types` / `connection_types` / `clients` | string or list | The connections the user may log in on: `STANDARD`, `WEBSOCKET`, `MQTT`, `MQTT_WS`, `LEAFNODE`, `LEAFNODE_WS`, `IN_PROCESS`, in any case. Not given: any. See [Connection types](/guide/security/authentication#connection-types). |
| `proxy_required` | boolean | The user logs in only through a trusted proxy (see `proxies` under [Security](#security)). |

Any other key is an error.

### permissions

| Key | Type | Description |
| --- | --- | --- |
| `publish` / `pub` / `import` | subject, list or map | Subjects the user may publish to. |
| `subscribe` / `sub` / `export` | subject, list or map | Subjects the user may subscribe to. An entry may name a queue group: `"orders.* workers"`. |
| `allow_responses` / `publish_allow_responses` | boolean or map | Let the user publish to the reply subject of a request it received. |

`publish` and `subscribe` take either a subject or a list of subjects (the allow list), or a map:

| Key | Type | Description |
| --- | --- | --- |
| `allow` | subject or list | Subjects allowed. |
| `deny` | subject or list | Subjects denied. |

`allow_responses` is `true`, `false`, or a map:

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `max` / `max_msgs` / `max_messages` / `max_responses` | integer | `1` | How many responses may be sent to one reply subject. `0` keeps the default; a negative value means no limit. |
| `expires` / `expiration` / `ttl` | duration string | `"2m"` | How long the permission to respond lasts. `"0s"` keeps the default; a negative duration means no limit. |

With `allow_responses` and no `publish` allow list, the user may publish only as a response.

## accounts

`accounts` is either a list of account names or a map from each name to its settings.

```text
accounts {
  ORDERS {
    users: [ { user: shop, password: "s3cret" } ]
    exports: [ { service: "orders.create" } ]
    jetstream: enabled
  }
  BILLING {
    users: [ { user: billing, password: "s3cret" } ]
    imports: [ { service: { account: ORDERS, subject: "orders.create" } } ]
  }
}
```

| Key | Type | Description |
| --- | --- | --- |
| `users` | list | The account's [users](#users). |
| `exports` | list | Streams and services the account offers. See [exports](#exports). |
| `imports` | list | Streams and services the account takes from others. See [imports](#imports). |
| `jetstream` | boolean, string or map | Turn on JetStream for the account, with optional [limits](#account-jetstream-limits). |
| `mappings` / `maps` | map | The account's subject mappings. See [`mappings`](#mappings). |
| `limits` | map | The account's `max_connections` (`max_conn`), `max_subscriptions` (`max_subs`), `max_payload` (`max_pay`) and `max_leafnodes` (`max_leafs`). See [Account limits](/guide/security/accounts#account-limits). |
| `default_permissions` | map | Permissions for the account's users without their own (the top-level ones do not apply to account users). |
| `nkey` | string | The account's public nkey; it must be a valid account key (`Not a valid public nkey for an account`), and is not used otherwise, as in nats-server. |
| `msg_trace` / `trace_dest` | string or map | Where the events of messages traced by a `traceparent` header alone go: a subject, or `{ dest: <subject>, sampling: <1 to 100, or "n%"> }` (sampling defaults to 100). See [Message tracing](/guide/running/message-tracing#a-traceparent-header-alone). |

A name may appear only once. See [Accounts](/guide/security/accounts).

### exports

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `stream` | subject | | Export a stream on this subject. |
| `service` | subject | | Export a service on this subject. An entry has either `stream` or `service`. |
| `accounts` | list | all accounts | The accounts allowed to import it. |
| `response_type` / `response` | string | `singleton` | For services: `singleton` (or `single`), `stream`, or `chunked` (or `chunk`). |
| `response_threshold` / `threshold` / `response_max_time` / `response_time` | duration string | `"2m"` | For services: how long a response is waited for. |
| `latency` | string or map | | For services with a single response: the subject measurements are published on, or `{ sampling: <1 to 100, "n%" or headers>, subject: <subject> }` (`sampling` defaults to 100). See [Service latency](/guide/security/accounts#service-latency). |
| `account_token_position` | integer | `0` | The subject's token, counted from 1, that must be a `*` here and the importing account's name in its import. `0`: none. |
| `allow_trace` | boolean | `false` | For services: a traced request is traced on in the exporting account. |

### imports

| Key | Type | Description |
| --- | --- | --- |
| `stream` | map | `{ account: <name>, subject: <subject> }`: the stream to import. |
| `service` | map | `{ account: <name>, subject: <subject> }`: the service to import. |
| `to` | subject | The local subject the import appears on. |
| `prefix` | string | For streams: a prefix for the local subjects. A stream import cannot have both `prefix` and `to`. |
| `share` | boolean | For services: `true` gives the exporting account the requester's details, in `Nats-Request-Info` and in latency measurements. Default `false`. |
| `allow_trace` | boolean | For streams: a traced message is traced on in the importing account. |

### Account JetStream limits

An account's `jetstream` is `true`, `false`, `enabled`, `disabled`, or a map of limits. A map turns JetStream on for the
account. Every limit defaults to no limit.

| Key | Type | Description |
| --- | --- | --- |
| `max_memory` / `max_mem` / `mem` / `memory` | size | Memory storage for the account. |
| `max_store` / `max_file` / `max_disk` / `store` / `disk` | size | File storage for the account. |
| `max_streams` / `streams` | integer | Number of streams. |
| `max_consumers` / `consumers` | integer | Number of consumers. |
| `max_bytes_required` / `max_stream_bytes` / `max_bytes` | boolean | Streams must set `max_bytes`. |
| `mem_max_stream_bytes` / `memory_max_stream_bytes` | size | The largest `max_bytes` of one memory stream. |
| `disk_max_stream_bytes` / `store_max_stream_bytes` | size | The largest `max_bytes` of one file stream. |
| `max_ack_pending` | integer | The largest `max_ack_pending` of one consumer. |
| `cluster_traffic` | | **Refused.** |

## mappings

Subject mappings change the subject a message is published to. The top-level `mappings` block applies to the global
account, `$G`; an account's own `mappings` block applies to that account. Each key is a source subject (wildcards
allowed), and its value is one of these:

- **A destination subject:** `"orders.*.*": "orders.{{wildcard(2)}}.{{wildcard(1)}}"`.
- **A list of weighted destinations:** `"svc": [ {dest: "svc.v1", weight: 90}, {dest: "svc.v2", weight: "10%"} ]`.
- **One weighted destination, as a map:** `"svc": {dest: "svc.v1", weight: 50}`.

| Key in a destination | Type | Description |
| --- | --- | --- |
| `dest` / `destination` | string | The subject the message goes to. Its tokens may be literal, `$n` or a mapping function: `{{wildcard(n)}}`, `{{partition(n, ...)}}`, `{{split(n, sep)}}`, `{{splitFromLeft(n, i)}}`, `{{splitFromRight(n, i)}}`, `{{sliceFromLeft(n, i)}}`, `{{sliceFromRight(n, i)}}`, `{{left(n, i)}}`, `{{right(n, i)}}`, `{{random(n)}}` and `{{account-hash()}}`. |
| `weight` | integer or string | Required. A percentage from 0 to 100, such as `40` or `"40%"`. The weights of one source may total at most 100. |
| `cluster` | string | The destination applies only on servers of this cluster. Servers of other clusters use the destinations without a `cluster`. |

When the weights total less than 100, the rest of the messages keep their subject, unless the source subject is
itself one of the destinations: then the rest are dropped. A client's or leaf node's publish is mapped before its
publish permission is checked, so a permission names the mapped subject. A service import's request is mapped by
the exporting account's mappings. Leaf nodes are told of the sources as interest, so that their messages on them
reach this server to be mapped. With `trace` on, each mapped message has a `<<- [MAPPING <from> -> <to>]` line.
`/accountz?acc=<name>` lists an account's mappings. A reload that changes a mapping is refused.

## tls

The top-level `tls` block turns on TLS for client connections. The same keys are used in the `tls` blocks of
`cluster`, `gateway`, `leafnodes`, leaf node remotes, `websocket` and `mqtt`.

```text
tls {
  cert_file: "/etc/nats/server-cert.pem"
  key_file:  "/etc/nats/server-key.pem"
  ca_file:   "/etc/nats/ca.pem"
  verify:    true
  timeout:   2
}
```

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `cert_file` | string | | The server's certificate chain (PEM). |
| `key_file` | string | | Its private key (PEM). |
| `ca_file` | string | | The roots used to check the other side's certificate. |
| `verify` | boolean | `false` | Require and check a client certificate. `verify: optional` is **refused**. |
| `verify_and_map` | boolean | `false` | Only in the client `tls` block: `verify`, and the client's certificate names its user (its email, DNS and URI names, then its subject). See [Certificate users](/guide/security/authentication#certificate-users-verify-and-map). **Refused** in other `tls` blocks. |
| `timeout` | number or duration | `2` seconds | The TLS handshake timeout: seconds as a number, or a duration string. |
| `handshake_first` (`first`, `immediate`) | boolean, `"auto"` or duration | `false` | Clients (and, in the `leafnodes` block, leaf nodes) start TLS before the server's `INFO`. `"auto"` or a duration (default 50 ms with `"auto"`) lets one that sends nothing by then get the plain `INFO` first. In a leaf remote's `tls`, the remote starts TLS before reading the hub's `INFO`. No effect in cluster, gateway, websocket and MQTT blocks, as in nats-server. |
| `min_version` | string | `"1.2"` | The lowest TLS version taken, as a server and as a client: `"1.2"` or `"1.3"`. `"1.0"` and `"1.1"` are refused, as in nats-server. |
| `insecure` | boolean | `false` | Only in `cluster`, `gateway` and leaf node remote blocks: do not check the other server's certificate chain and name. The server logs a warning. **Refused** in other `tls` blocks. |

The certificate files are read when the configuration is loaded, so a bad file stops the server at startup.

These keys are **refused**: `verify_cert_and_check_known_urls`, `allow_insecure_cipher_suites`,
`cipher_suites`, `curve_preferences`, `connection_rate_limit`, `pinned_certs`, `cert_store`, `cert_match_by`,
`cert_match`, `ca_certs_match`, `cert_match_skip_invalid`, `ocsp_peer`,
`certs` / `certificates`. Any other key is an error. See [TLS](/guide/security/tls).

## cluster

The `cluster` block sets up routes to other servers in the same cluster.

```text
cluster {
  name: east
  listen: 0.0.0.0:6222
  routes: [ "nats-route://east-2:6222", "nats-route://east-3:6222" ]
}
```

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | string | made up | The cluster's name. It may not contain spaces or new lines. Clustered JetStream requires it. If a gateway is configured, it must match the gateway's `name`. |
| `listen` | string or integer | | `host:port` or a port for the route listener. |
| `port` | integer | none | The route port. Without a port the server accepts no routes. |
| `host` / `net` | string | `0.0.0.0` | The route listener's address or host name. |
| `routes` | list | none | URLs of servers to connect to, such as `nats-route://user:pass@host:6222`. |
| `authorization` | map | none | One user and password routes must present: `user` / `username` and `password` / `pass`. `timeout`: seconds an accepted route has to send its `CONNECT` (2, or the TLS timeout plus one with TLS), else `-ERR 'Authentication Timeout'`; only with a user. `users`, `token` and `auth_callout` are errors. `permissions` / `default_permissions` set the route permissions (deprecated, with nats-server's warning; the block's own `permissions` win). `proxy_required` has no effect. Any other key is unknown. |
| `tls` | map | none | TLS for routes. See [`tls`](#tls); `insecure` is allowed here. |
| `permissions` | map | none | What routes may exchange: `import` (or `publish`) and `export` (or `subscribe`), each a subject list or `{ allow, deny }`. Queue groups and `allow_responses` are not allowed. |
| `no_advertise` | boolean | `false` | Do not tell clients about the other servers in the cluster. |
| `pool_size` | integer | `3` | Routes per remote server. `0` means the default; a negative value means one route per server (as servers before 2.10 do). |
| `accounts` | list | none | Accounts that get a route of their own. A name may appear once. |
| `compression` | string, boolean or map | `accept` | Route compression. See [compression](#compression). |
| `advertise` / `cluster_advertise` | string | none | The `host:port` (or host, with the route port) the other servers are told to reach this one at, instead of the address they see. |
| `ping_interval` | duration | the server's | How often a route is pinged. At most 30 s: a longer interval is taken as 30 s, with a warning. |
| `ping_max` | integer | the server's | How many pings to a route may go unanswered before it is closed as a stale connection. |
| `connect_retries` | integer | `0` | How many times a route learned from another server is dialled again after a failed dial. Configured routes are dialled until they answer. |
| `connect_backoff` | boolean | `false` | Double the delay after each failed dial, from 1 s up to 30 s. |
| `write_deadline` / `write_timeout` | duration / string | the server's / `retry` | The links' write deadline, and what a late write does: `close`, or `retry` (kept while the write moves). |

Any other key is an error. See [Clusters (routes)](/guide/clustering/routes).

### compression

`compression` in `cluster`, `leafnodes` and leaf node remotes takes a mode as a string, a boolean, or a map.

| Value | Meaning |
| --- | --- |
| `off`, `disabled`, `false` | No compression. |
| `accept` | Compress only if the other side asks for it. The default for routes. |
| `s2_fast` / `fast` | S2, fastest. `on`, `enabled` and `true` mean this for routes. |
| `s2_better` / `better` | S2, better ratio. |
| `s2_best` / `best` | S2, best ratio. |
| `s2_auto` / `auto` | S2, with the level chosen by round-trip time. The default for leaf nodes; `on`, `enabled` and `true` mean this for leaf nodes. |
| `not supported` / `not_supported` | Never compress, as a server without compression would. |

The map form has `mode` and `rtt_thresholds` (also `thresholds`, `rtts`, `rtt`): up to four durations in ascending
order, used by `s2_auto`. The default thresholds are `10ms`, `50ms`, `100ms` and `250ms`.

```text
compression: { mode: s2_auto, rtt_thresholds: ["10ms", "50ms", "100ms", "250ms"] }
```

## gateway

The `gateway` block connects this cluster to other clusters.

```text
gateway {
  name: east
  port: 7222
  gateways: [
    { name: west, urls: [ "nats://west-1:7222" ] }
  ]
}
```

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | string | | This cluster's gateway name. Required when there is a port. It may not contain spaces, and must match `cluster.name` if that is set. |
| `listen` | string or integer | | `host:port` or a port. |
| `port` | integer | none | The gateway port. |
| `host` / `net` | string | `0.0.0.0` | The gateway listener's address or host name. |
| `tls` | map | none | TLS for gateway connections. See [`tls`](#tls). |
| `authorization` | map | none | One user and password: `user` / `username` and `password` / `pass`. `timeout`: seconds an accepted gateway has to send its `CONNECT` (2, or the TLS timeout plus one with TLS), else `-ERR 'Authentication Timeout'`; with or without a user, as in nats-server. `users`, `token` and `auth_callout` are errors; `permissions`, `default_permissions` and `proxy_required` are read and have no effect, as in nats-server. Any other key is unknown. |
| `gateways` | list | none | The remote gateways, each a map with `name` and `url` / `urls` (a URL or a list). Each needs a name and at least one URL. A `tls` block in an entry is **refused**. |
| `reject_unknown` / `reject_unknown_cluster` | boolean | `false` | Refuse gateway connections from clusters not listed in `gateways`. |
| `advertise` / `gateway_advertise` | string | none | The `host:port` (or host, with the gateway port) other clusters are told to reach this gateway at. |
| `ping_interval` | duration | the server's | How often a gateway connection is pinged. At most 15 s: a longer interval is taken as 15 s, with a warning. |
| `ping_max` | integer | the server's | How many pings to a gateway may go unanswered before its connection is closed as a stale connection. |
| `connect_retries` | integer | `0` | How many more rounds of dials an implicit gateway gets before it is given up. |
| `connect_backoff` | boolean | `false` | Double the delay after each round of failed dials, from 1 s up to 30 s. |
| `write_deadline` / `write_timeout` | duration / string | the server's / `retry` | The links' write deadline, and what a late write does: `close`, or `retry` (kept while the write moves). |

Any other key is an error. See [Gateways](/guide/clustering/gateways).

## leafnodes

The `leafnodes` (or `leaf`) block accepts leaf node connections (this server as a hub) and makes them (with
`remotes`).

```text
leafnodes {
  port: 7422
  remotes: [
    { url: "nats-leaf://user:pass@hub.example.com:7422", account: APP }
  ]
}
```

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `listen` | string or integer | | `host:port` or a port. |
| `port` | integer | none | The port leaf nodes connect to. |
| `host` / `net` | string | `0.0.0.0` | The leaf node listener's address or host name. |
| `authorization` | map | none | Who may connect as a leaf node. See below. |
| `tls` | map | none | TLS for accepted leaf node connections. See [`tls`](#tls). |
| `compression` | string, boolean or map | `s2_auto` | See [compression](#compression). |
| `no_advertise` | boolean | `false` | Do not advertise this server's leaf node URL. |
| `isolate_leafnode_interest` / `isolate` | boolean | `false` | Accepted leaf nodes do not hear the subscription interest of other leaf nodes. |
| `reconnect` / `reconnect_delay` / `reconnect_interval` | duration | `"1s"` | How long to wait before a remote is tried again. |
| `remotes` | list | none | The leaf node connections this server makes. See [remotes](#remotes). |
| `min_version` / `minimum_version` | | | **Refused.** |
| `advertise` / `leafnode_advertise` | string | none | The `host:port` (or host, with the leafnode port) leaf nodes are told to reconnect to. |
| `ping_interval` | duration | the server's | How often a leaf node connection is pinged. |
| `ping_max` | integer | the server's | How many pings to a leaf node may go unanswered before its connection is closed as a stale connection. |
| `dial_timeout` | duration | `1s` | How long a dial to a hub may take before it fails (`i/o timeout`) and is tried again; a remote's own `dial_timeout` comes first. |
| `write_deadline` / `write_timeout` | duration / string | the server's / `retry` | The links' write deadline, and what a late write does: `close`, or `retry` (kept while the write moves). |

Any other key is an error.

The leaf node `authorization` block takes:

| Key | Type | Description |
| --- | --- | --- |
| `user` / `username` | string | A single user. |
| `pass` / `password` | string | Its password. |
| `account` | string | The account the single user's (or the nkey's) connections are bound to. It must exist, as in nats-server: `cannot find local account "X" specified in leafnode authorization`. |
| `users` | list | Users, each `{ user, password, account, proxy_required }`; no other keys. |
| `proxy_required` | boolean | Every leaf node logs in only through a trusted proxy. |
| `timeout` | number | Seconds an accepted leaf node has to log in: 2, or the TLS timeout plus one with TLS. |
| `nkey` | string | A single public user nkey: a leaf node logs in by signing the hub's nonce with its seed (a remote's `nkey` or credentials). A `user` takes precedence; with `users` it is an error. |

### remotes

Each entry in `remotes` is a map.

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `url` / `urls` | string or list | | The hub's URLs: `nats-leaf://`, `nats://`, `tls://`, `ws://` or `wss://`, with host and port. A remote may not mix WebSocket and other URLs. |
| `account` / `local` | string | `$G` | The local account bound to this connection. It must be a configured account. |
| `credentials` / `creds` | string | none | A credentials file. Cannot be combined with `nkey`. |
| `nkey` / `seed` | string | none | An nkey seed. Cannot be combined with `credentials`. |
| `tls` | map | none | TLS for the connection. See [`tls`](#tls); `insecure` is allowed here. |
| `hub` | boolean | `false` | This server acts as the hub on this connection. |
| `compression` | string, boolean or map | `s2_auto` | See [compression](#compression). |
| `deny_imports` / `deny_import` | subject or list | none | Subjects not received from the hub. |
| `deny_exports` / `deny_export` | subject or list | none | Subjects not sent to the hub. |
| `isolate_leafnode_interest` / `isolate` | boolean | `false` | This connection does not hear the interest of other leaf nodes. |
| `request_isolation` | boolean | `false` | Ask the other side to keep the interest of its other leaf nodes from this connection. |
| `ws_compression` / `ws_compress` / `websocket_compression` / `websocket_compress` | boolean | `false` | Ask for WebSocket compression on `ws://` and `wss://` URLs. |
| `ws_no_masking` / `websocket_no_masking` | boolean | `false` | Ask for unmasked WebSocket frames. |
| `disabled` | boolean | `false` | Leave this remote out. |
| `no_randomize` / `dont_randomize` | boolean | `false` | Dial the URLs in the order given instead of a random order. |
| `ignore_discovered_servers` | boolean | `false` | Do not dial the URLs the hub lists in its INFO. |
| `first_info_timeout` | duration | `1s` | How long the hub has to send its `INFO`; then the connection is closed (`Read Error`) and dialled again. |
| `dial_timeout` | duration | the `leafnodes` block's | How long a dial to the hub may take before it fails (`i/o timeout`). |
| `jetstream_cluster_migrate` / `js_cluster_migrate` | | | **Refused.** |
| `proxy` | map | none | An HTTP proxy the hub is reached through: `url` (`http://` or `https://`), `username` and `password` (Basic), `timeout` (the dial and the `CONNECT` exchange; the dial timeout unless set), `tls` (for an `https://` proxy: `ca_file`, `cert_file`, `key_file`, `insecure`, `min_version`, `timeout`...). See [Through an HTTP proxy](/guide/clustering/leaf-nodes#through-an-http-proxy). |

Any other key is an error. See [Leaf nodes](/guide/clustering/leaf-nodes).

## jetstream

`jetstream` is `true`, `false`, `enabled`, `disabled`, or a map. A map turns JetStream on unless it says
`enabled: false`. The `-js` flag also turns it on.

```text
jetstream {
  store_dir: "/var/lib/nats"
  max_memory_store: 1GB
  max_file_store: 100GB
}
```

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `enabled` / `enable` | boolean | `true` | Whether JetStream runs. |
| `store_dir` / `store` / `storedir` | string | `$TMPDIR/nats` (or `/tmp/nats`) | The storage directory. Data goes in its `jetstream` subdirectory. May be given only once; it may also stand outside the `jetstream` block. A directory that cannot be made or written to stops the server. |
| `max_memory_store` / `max_mem_store` / `max_mem` | size | 75% of memory on Linux; 256 MiB elsewhere | The total memory storage. On Linux the figure is read from `/proc/meminfo`. |
| `max_file_store` / `max_file` | size | 75% of the free disk space | The total file storage. If the free space cannot be read, 1 TiB. |
| `domain` | string | none | The JetStream domain. It may not contain `.`, `*`, `>` or white space, and may not be `ACK`, `FC`, `SNAPSHOT` or `EVENT`. |
| `key` / `ek` / `encryption_key` | string | none | Turns on encryption at rest with this key. |
| `prev_key` / `prev_ek` / `prev_encryption_key` | string | none | The previous key, for changing keys. |
| `cipher` | string | `chachapoly` | `chachapoly` (or `chacha`) or `aes`. |
| `sync` / `sync_interval` | duration or `always` | `2m` | How often written messages are synced to the disk; `always` syncs them before they are acknowledged. See [syncing to the disk](/guide/jetstream/enabling#syncing-to-the-disk). A reload may not change it. |
| `strict` | | | **Ignored.** Strict checking is always on. |
| `limits` | map | none | Server-wide limits: `max_ack_pending`, `max_request_batch`, `default_max_consumers` (1000), `duplicate_window`, `max_ha_assets`, and a `batch` map for atomic batches (`max_msgs`, `max_inflight_per_stream`, `max_inflight_total`, `timeout`). See [limits](/guide/jetstream/limits#server-wide-limits-for-streams-and-consumers). A reload may change it. |
| `unique_tag` | string | none | A prefix of server tags, such as `az:`. The servers of one stream's or consumer's group must each have a tag with the prefix, all different. See [placement](/guide/jetstream/clustered#placement). |
| `extension_hint`, `tpm`, `max_outstanding_catchup`, `max_buffered_size`, `max_buffered_msgs`, `request_queue_limit`, `info_queue_limit`, `meta_compact`, `meta_compact_size`, `meta_compact_sync`, `max_concurrent_io` | | | **Refused.** |

Any other key is an error. With a `cluster` port, JetStream needs `server_name` and `cluster.name`. See
[Enabling JetStream](/guide/jetstream/enabling) and [Limits](/guide/jetstream/limits).

## websocket

The `websocket` (or `ws`) block opens a port for WebSocket clients.

```text
websocket {
  port: 8080
  no_tls: true
}
```

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `listen` | string or integer | | `host:port` or a port. |
| `port` | integer | none | The WebSocket port. `-1` picks a free port. |
| `host` / `net` | string | `0.0.0.0` | The listener's address or host name. |
| `advertise` | string | none | The `host:port` advertised to clients. |
| `tls` | map | none | TLS for WebSocket connections. See [`tls`](#tls). |
| `no_tls` | boolean | `false` | Run without TLS. Either `tls` or `no_tls: true` is required. Without TLS the server logs a warning. |
| `same_origin` | boolean | `false` | Accept only requests whose `Origin` matches the request's host. |
| `allowed_origins` / `allowed_origin` / `allow_origins` / `allow_origin` / `origins` / `origin` | string or list | none | Origins to accept. Each must be an absolute `http` or `https` URL with a host. |
| `handshake_timeout` | integer or duration | none | How long the upgrade request may take: seconds, or a duration string. |
| `compression` / `compress` | boolean | `false` | Offer per-message compression. |
| `authorization` / `authentication` | map | none | Credentials for WebSocket clients in place of the server's: `user` / `username`, `pass` / `password`, `token`, and `timeout` (seconds). |
| `no_auth_user` | string | none | The user for WebSocket clients that send no credentials. |
| `jwt_cookie`, `user_cookie`, `pass_cookie`, `token_cookie` | string | none | Cookie names whose values stand in for the JWT, user, password and token in `CONNECT`. |
| `headers` | map | none | Extra headers added to the upgrade response, as `name: "value"`. |
| `ping_interval` | duration | the server's | The ping interval for WebSocket clients. |

Any other key is an error. See [WebSocket](/guide/websocket).

## mqtt

The `mqtt` block opens a port for MQTT 3.1.1 clients.

```text
server_name: mqtt-1
jetstream: enabled
mqtt {
  port: 1883
}
```

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `listen` | string or integer | | `host:port` or a port. |
| `port` | integer | none | The MQTT port. `-1` picks a free port. |
| `host` / `net` | string | `0.0.0.0` | The listener's address or host name. |
| `tls` | map | none | TLS for MQTT connections. See [`tls`](#tls). |
| `authorization` / `authentication` | map | none | Credentials for MQTT clients in place of the server's: `user` / `username`, `pass` / `password`, `token`, `timeout` (seconds). A user or token here cannot be combined with configured `users`. |
| `no_auth_user` | string | none | The user for MQTT clients that send no credentials. It must be a configured user. |
| `ack_wait` / `ackwait` | duration | `"30s"` | How long a QoS 1 or 2 message waits for an acknowledgement before it is sent again. |
| `max_ack_pending` / `max_pending` / `max_inflight` | integer | `1024` | Unacknowledged messages per subscription, from 0 to 65535. |
| `js_api_timeout` / `api_timeout` | duration | `"5s"` | How long the MQTT layer waits for JetStream. |
| `stream_replicas` | integer | chosen from the cluster | Replicas of the MQTT streams. |
| `consumer_replicas` | | | **Ignored**, with a warning. |
| `consumer_memory_storage` | boolean | `false` | Keep the MQTT consumers in memory. |
| `consumer_inactive_threshold` / `consumer_auto_cleanup` | duration | none | Remove a consumer after it has been inactive this long. |
| `reject_qos2_publish` | boolean | `false` | Refuse QoS 2 publishes. |
| `downgrade_qos2_subscribe` | boolean | `false` | Treat QoS 2 subscriptions as QoS 1. |
| `js_domain` | | | **Refused.** |

Any other key is an error. MQTT needs JetStream on a standalone server, and `server_name` when there is a cluster or
gateway port. See [MQTT](/guide/mqtt).

## resolver

In operator mode the resolver says where account JWTs come from.

| Form | Meaning |
| --- | --- |
| `resolver: MEMORY` | Accounts come from `resolver_preload` only. Any string containing `mem` (in any case) means this. |
| `resolver: URL("...")` | **Refused.** The URL resolver is not supported yet. |
| `resolver { type: full, dir: "..." }` | Accounts are stored in a directory and updated through the system account. |
| `resolver { type: cache, ... }` | **Refused.** |

The map form takes these keys, in lower case:

| Key | Type | Default | Description |
| --- | --- | --- | --- |
| `type` | string | | `full`, `cache` (refused) or `mem` / `memory`. |
| `dir` | string | | The directory for the account JWTs. Required for `full`; it must be a directory if it exists. |
| `allow_delete` | boolean | `false` | Allow accounts to be deleted through the system account. |
| `hard_delete` | boolean | `false` | Remove deleted JWTs instead of renaming them. Needs `allow_delete`. |
| `limit` | integer | `0` (no limit) | The most accounts to store. |
| `timeout` | duration string | `"1900ms"` | How long to wait when fetching an account. |
| `interval` | duration string | | Checked as a duration, then ignored. |
| `ttl` | duration string | | Not allowed with `full`. |

With a `full` resolver, a system account must be named in the configuration or in the operator JWT. Operator mode
also refuses `authorization` users, tokens and configured accounts. See
[Operator mode and JWTs](/guide/security/operator-mode).

## Checks across blocks

Some settings are checked against each other once the file and flags are read. Each failure stops the server.

| Check | Message |
| --- | --- |
| `max_payload` above `max_pending` | `max_payload (…) cannot be higher than max_pending (…)` |
| `max_payload` above 64 MiB | `max_payload above 64 MiB is not supported yet` |
| `lame_duck_grace_period` not shorter than `lame_duck_duration` | `lame duck grace period (…) should be strictly lower than lame duck duration (…)` |
| `no_auth_user` not among the users | `no_auth_user: "…" not present as user or nkey …` |
| A trusted proxy without a valid key | `proxy trusted key "…" is invalid` |
| A gateway without a name, or with a name unlike `cluster.name` | `gateway has no name`, `cluster name conflicts between cluster and gateway definitions` |
| A leaf node remote's account not configured | `cannot find local account "…" specified in leafnode remote` |
| JetStream with a cluster port but no names | ``jetstream cluster requires `server_name` to be set`` |
| `websocket` with neither `tls` nor `no_tls` | `websocket requires TLS configuration` |
| `mqtt` without JetStream on a standalone server | `mqtt requires JetStream to be enabled if running in standalone mode` |

For what is not supported in general, see [Not supported yet](/reference/not-supported).
