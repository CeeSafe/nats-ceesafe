# Not supported yet

This page lists what nats-ceesafe 1.0 does not do yet, compared with nats-server 2.16. The rule the server follows
is that an option it cannot honour is **refused at startup**, with an error that names it, rather than accepted and
silently ignored. A few kinds of gap cannot be refused that way, because there is nothing to configure: an endpoint
that is not served, a request that is not answered, or behaviour that is not there yet. Those are marked as such.

The marks used below:

| Mark | Meaning |
|---|---|
| **Refused** | the server does not start; the error names the option, usually `... is not supported yet` |
| **Refused (API)** | a JetStream API request using it gets an error reply |
| **Refused at login** | a client using it is refused with `Authorization Violation` |
| **Not served** | the endpoint or request gets no answer (HTTP 404, or no reply) |
| **Accepted, no effect** | the key is accepted and the server keeps nats-server's default behaviour |
| **Not done** | there is nothing to configure; the server does not do this |

Errors from the configuration file are printed as `nats-ceesafe: <file>: <message>`. For example:

```text
nats-ceesafe: server.conf: tls 'min_version' is not supported yet
```

## Server and core options

| Option | Status |
|---|---|
| `-t` (test the configuration and exit) | Refused: `-t (testing the configuration) is not supported yet` |
| `syslog: true`, `-s`, `--syslog` | Refused |
| `remote_syslog`, `-r`, `--remote_syslog` | Refused |
| `max_payload` above 64 MiB (even with `max_pending` raised) | Refused: `max_payload above 64 MiB is not supported yet` |
| `mappings` (and `maps`): subject mapping | Refused |
| `https`, `https_port`: monitoring over HTTPS | Refused |
| `http_base_path` | Refused |
| `write_deadline` | Refused |
| `proxy_protocol` | Refused |
| `client_advertise` | Refused |
| `connect_error_reports`, `reconnect_error_reports` | Refused |
| `no_header_support` | Refused |
| `max_traced_msg_len` | Refused |
| `trusted`, `trusted_keys` | Refused |
| more than one `operator` | Refused: `only one operator is supported yet` |
| any key the server does not know, such as `ocsp` | Refused: `unknown field "ocsp"` |
| the subject match cache | Not done. `/subsz` reports its fields as 0. |

## Security

### Authentication and authorization

| Option | Status |
|---|---|
| `authorization { auth_callout { ... } }` | Refused |
| `authorization { nkeys: [...] }` (list nkey users in `users` instead) | Refused |
| a user's `allowed_connection_types`, `connection_types`, `clients` | Refused |
| a user's `proxy_required` | Refused |
| TLS certificate identities: `tls { verify_and_map }` | Refused |
| `leafnodes { authorization { nkey } }` | Refused |
| `cluster { authorization { ... } }` keys other than `user`, `password` and `timeout` | Refused |
| `gateway { authorization { ... } }` keys other than `user`, `password` and `timeout` | Refused |
| a log line for a permissions violation on a reply under `allow_responses` | Not done; see [Differences](/reference/differences#logging) |

### Accounts

| Option | Status |
|---|---|
| an account's `mappings` (or `maps`) | Refused |
| an account's `limits` | Refused |
| an account's `default_permissions` | Refused (the server-wide `default_permissions` works) |
| an account's `nkey` | Refused |
| an account's `msg_trace`, `trace_dest`: message tracing | Refused |
| an export's `latency`: latency tracking | Refused |
| an export's `account_token_position` | Refused (honoured in account JWTs) |
| an export's or import's `allow_trace` | Refused |
| an import's `share: true` | Refused |
| `$1` references and `{{...}}` functions in import subjects | Refused: `subject mapping functions are not supported yet` |
| a literal subject imported onto a wildcard subject | Refused |
| imports chained beyond one hop | Not done: a request that arrived through a service import does not go on through the exporting account's own service imports |
| adding, removing or changing accounts, exports or imports by a reload | Refused by the reload: `config reload not supported yet for adding, removing or changing accounts, imports and exports`; the server keeps its old configuration |
| a reload that changes logging, `cluster`, `gateway`, `leafnodes`, `jetstream`, `server_tags`, `operator`, `resolver`, `system_account`, `websocket` or `mqtt` | Refused by the reload: `config reload not supported yet for <key>`; restart to change them. See [Signals](/guide/running/signals#what-a-reload-cannot-apply-yet) |

### Operator mode and JWTs

| Item | Status |
|---|---|
| `resolver: URL(...)` | Refused |
| `resolver { type: cache }` | Refused |
| `resolver { ttl }` with `type: full` | Refused, as in nats-server |
| `resolver { interval }`: periodic exchange of JWTs between servers | Accepted, no effect |
| fetching an unknown account from other servers | Not done: the user is refused after the resolver's `timeout` |
| claims requests with the MEMORY resolver | Not served |
| account JWTs with subject mappings, external authorization (auth callout), message tracing, export latency tracking, or mapping functions in imports | Refused (MEMORY resolver); with the directory resolver the account cannot be used and its claims update fails |
| user JWTs with `src` or `times` restrictions | Refused at login |
| user JWTs with `proxy_required` | Refused at login |
| user JWTs whose `allowed_connection_types` leave out `STANDARD` | Refused at login |
| the account JWT `leaf` limit and the user `data` limit | Not done |
| after a claims update: a connected client's payload and subscription limits, and a changed account expiry | Not done: they stay as they were until the client reconnects |

### TLS

| Option | Status |
|---|---|
| `verify: optional` | Refused |
| `min_version`, `cipher_suites`, `curve_preferences`, `allow_insecure_cipher_suites` | Refused |
| `handshake_first` (and `first`, `immediate`) | Refused |
| `pinned_certs`, `verify_cert_and_check_known_urls` | Refused |
| `cert_store`, `cert_match_by`, `cert_match`, `ca_certs_match`, `cert_match_skip_invalid` | Refused |
| `certs`, `certificates` | Refused |
| `ocsp_peer`, `connection_rate_limit` | Refused |
| `insecure` in the client, leaf node hub, WebSocket and MQTT `tls` blocks | Refused (accepted for routes, gateways and leaf remotes) |
| `tls` in a remote `gateways` entry | Refused: `gateway tls is not supported yet` |
| `min_version` in the `leafnodes` block | Refused |
| OCSP (`ocsp` block) | Refused as an unknown field |

## Clustering

| Option | Status |
|---|---|
| `cluster { write_deadline }`, `cluster { write_timeout }` | Refused |
| `cluster { connect_retries, connect_backoff, ping_interval, ping_max, advertise, cluster_advertise }` | Accepted, no effect |
| `cluster { authorization { timeout } }` | Accepted, no effect |
| `gateway { connect_retries, connect_backoff, advertise, gateway_advertise, write_deadline, write_timeout }` | Accepted, no effect |
| a gateway's later INFO updates to an inbound gateway | Not done |
| gateway URLs advertised from a `0.0.0.0` listener | Advertised as `0.0.0.0:<port>` (nats-server picks the machine's address) |
| a leaf remote's `proxy`, `jetstream_cluster_migrate` (`js_cluster_migrate`) | Refused |
| `leafnodes { dial_timeout, advertise, leafnode_advertise, write_deadline, write_timeout, ping_interval, ping_max }` | Accepted, no effect |
| a leaf remote's `no_randomize`, `dont_randomize`, `first_info_timeout`, `dial_timeout`, `ignore_discovered_servers` | Accepted, no effect: the URLs are tried in order |
| `leafnodes { authorization { timeout, proxy_required } }` | Accepted; a leaf node's login has the client authorization timeout |
| a hub's `leafnode_urls` | Not followed: a leaf reconnects only to its configured URLs. A hub on `0.0.0.0` advertises none. |

## JetStream

### Configuration

| Option | Status |
|---|---|
| `jetstream { limits { ... } }` (server-wide `max_ack_pending`, `max_request_batch`, `default_max_consumers`) | Refused |
| `jetstream { extension_hint }` | Refused |
| `jetstream { tpm }` | Refused |
| `jetstream { unique_tag }` | Refused |
| `jetstream { max_outstanding_catchup, max_buffered_size, max_buffered_msgs }` | Refused |
| `jetstream { request_queue_limit, info_queue_limit }` | Refused |
| `jetstream { meta_compact, meta_compact_size, meta_compact_sync }` | Refused |
| `jetstream { max_concurrent_io }` | Refused |
| an account's `jetstream { cluster_traffic }` | Refused |
| `jetstream { strict, sync, sync_interval }` | Accepted, no effect (strict mode is always on) |
| a stream whose key files neither `key` nor `prev_key` opens | Not loaded; a `[WRN]` line at start names it (`stream "K" of account "$G" left out: ...`). Keep the old key until a rotation is complete |
| `max_memory_store` default on macOS | 256 MiB, as the server cannot read the machine's memory size there. On Linux it is three quarters of the memory, as in nats-server. |

### Streams and consumers

| Feature | Status |
|---|---|
| consumer pause (`pause_until` other than Go's zero time) | Refused (API) |
| priority groups (`priority_groups`, `priority_policy`, `priority_timeout`) | Refused (API) |
| a consumer's `opt_start_time` (deliver from a start time) | Refused (API): `consumer opt_start_time is not supported yet` |
| the `flow_control` ack policy | Refused (API) |
| `opt_start_time` and `consumer` in a stream's sources or mirror | Refused (API) |
| `pedantic` in stream and consumer create requests | Refused (API) |
| a stream `placement` on a single server | Refused (API); a cluster places by it |
| `$JS.API.CONSUMER.PAUSE` (`nats consumer pause`) | Refused (API): `consumer pause is not supported yet` |
| a consumer's `rate_limit_bps`, `replay_policy: original` | Refused (API) at create and update: `consumer rate_limit_bps is not supported yet` |
| a stream's `allow_atomic`, `allow_batched`, `allow_msg_counter`, `allow_msg_schedules` | Refused (API) at create and update: `stream allow_atomic is not supported yet`. A stream stored with one (by nats-server) still loads, and its publishes that use the feature are refused |
| a stream's `persist_mode: async` | Accepted; every publish is stored before its acknowledgement, which is the stronger guarantee |
| message scheduling | Not done |
| extending a JetStream over a leaf node (observer mode) | Not done |
| `default_js_domain` | Refused as an unknown field |
| several advisories (quorum lost, out of storage, API limit, domain leader) | Not done |

### Clustered JetStream

| Feature | Status |
|---|---|
| stream moves (changing a stream's placement), cancelling a move | Not done |
| interest and work-queue retention for replicated consumers | Not done: their stream acks run on the leader at once |
| scaling a consumer on its own | Not done |

## Monitoring and system requests

| Item | Status |
|---|---|
| `/routez`, `/leafz`, `/gatewayz` | Not served (404) |
| `/stacksz`, `/ipqueuesz`, `/accstatz`, `/debug/vars`, and the `/` index page | Not served (404) |
| `/varz` `version` | Reports the protocol version, `2.16.0`, not nats-ceesafe's own |
| `$SYS.REQ.SERVER.<id>.KICK`, `.LDM`, `.RELOAD`, `.PROFILEZ`, `.EXPVARZ`, `.IPQUEUESZ` | Not served |
| `$SYS.REQ.ACCOUNT.<acc>.NSUBS` | Not served |
| `$SYS.REQ.SERVER.PING.ROUTEZ`, `.GATEWAYZ`, `.LEAFZ` (and the per-server and account forms) | Answered with empty lists, also in a cluster |
| `/connz` `state=closed` or `state=any` (closed connections), `sort=stop`, `sort=reason` | Refused (400): closed connections are not kept |
| `/connz` `auth`'s `jwt`, `name_tag` and `tags` fields | Not given |
| `/jsz`'s `direct-consumers` | Not read: direct consumers are not listed |
| the system `JSZ` request's options (`accounts`, `streams`, ...) | Not read: the totals only, as `/jsz` without options |

## Logging

| Item | Status |
|---|---|
| debug and trace lines for routes, gateways and leaf node connections | Not done |
| MQTT packet tracing | Not done |
| MQTT connection log lines | Not done |

## WebSocket

| Item | Status |
|---|---|
| sharing `ws_connect_urls` across the cluster | Not done |
| `X-Forwarded-For` | Not done |

## MQTT

| Item | Status |
|---|---|
| `mqtt { js_domain }` | Refused: `mqtt "js_domain" is not supported yet` |
| `mqtt { consumer_replicas }` | Accepted with a warning: `consumer replicas setting ignored in this server version` |
| the flappers' jail (clients that keep reconnecting with one client ID) | Not done |
| a subscription's deny list applied to its deliveries and to retained messages | Not done |
| Sparkplug B | Not done |

## Where these come from

The list follows the release notes of [1.0.0](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.0),
[RELEASE.md](https://github.com/CeeSafe/nats-ceesafe/blob/main/RELEASE.md) and the "still open" sections of
[PLAN.md](https://github.com/CeeSafe/nats-ceesafe/blob/main/PLAN.md), checked against the option parser in
[nats_core/src/options.cee](https://github.com/CeeSafe/nats-ceesafe/blob/main/nats_core/src/options.cee). Each
release runs a gate that starts the server with every refused option and checks that it is refused. For behaviour
that both servers have but carry out differently, see [Differences from nats-server](/reference/differences).
