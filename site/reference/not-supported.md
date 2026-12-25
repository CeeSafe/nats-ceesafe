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
nats-ceesafe: server.conf: tls 'cipher_suites' is not supported yet
```

## Server and core options

| Option | Status |
|---|---|
| `max_payload` above 64 MiB (even with `max_pending` raised) | Refused: `max_payload above 64 MiB is not supported yet` |
| any key the server does not know, such as `ocsp` | Refused: `unknown field "ocsp"` |
| the subject match cache | Not done. `/subsz` reports its fields as 0. |
| `disable_sublist_cache`, `feature_flags`, `prof_port`, `prof_block_rate` | Refused as unknown fields |
| the flags `--signal` (`-sl`) and `--profile` | Refused; use `kill` in place of `--signal` |
| a client connection's `tls_version`, `tls_cipher_suite`, `tls_peer_certs` and `tls_first` in `/connz` | Left out |

## Security

### Authentication and authorization

| Option | Status |
|---|---|
| `authorization { auth_callout { ... } }` with `trusted` or `trusted_keys`, without an `operator` | Refused: `auth_callout with trusted_keys is not supported yet` |
| `accounts` in the configuration with `trusted` or `trusted_keys`, without an `operator` | Refused: `trusted_keys with accounts in the configuration is not supported yet` |
| `verify_and_map` in the `leafnodes`, `cluster`, `gateway`, `websocket` and `mqtt` `tls` blocks (users from certificates on those listeners) | Refused |

### Accounts

| Option | Status |
|---|---|
| imports chained beyond one hop | Not done: a request that arrived through a service import does not go on through the exporting account's own service imports |
| a reload that changes `client_advertise`, `log_file`, `log_size_limit`, `log_max_num`, `cluster`, `gateway`, `leafnodes`, `jetstream`, `server_tags`, `server_metadata`, `operator`, `resolver`, `system_account`, `websocket` or `mqtt` | Refused by the reload: `config reload not supported yet for <key>`; restart to change them. See [Signals](/guide/running/signals#what-a-reload-cannot-apply-yet) |
| a reload that changes `debug` or `trace` | Applied to the server's own lines and to connections opened after it; connections already open keep their setting |

### Operator mode and JWTs

| Item | Status |
|---|---|
| `resolver: URL(...)` | Refused |
| `resolver { type: cache }` | Refused |
| `resolver_tls`, `resolver_pinned_accounts` | Refused as unknown fields |
| `resolver { ttl }` with `type: full` | Refused, as in nats-server |
| `resolver { interval }`: periodic exchange of JWTs between servers | Accepted, no effect |
| fetching an unknown account from other servers | Not done: the user is refused after the resolver's `timeout` |
| the account JWT `leaf` limit across a cluster | Each server counts its own leaf nodes only; nats-server also counts the other servers' |

### TLS

| Option | Status |
|---|---|
| `verify: optional` | Refused |
| `--tlsverify=optional` | Refused |
| `cipher_suites`, `curve_preferences`, `allow_insecure_cipher_suites` | Refused |
| `pinned_certs`, `verify_cert_and_check_known_urls` | Refused |
| `cert_store`, `cert_match_by`, `cert_match`, `ca_certs_match`, `cert_match_skip_invalid` | Refused |
| `certs`, `certificates` | Refused |
| `ocsp_peer`, `connection_rate_limit` | Refused |
| `insecure` in the client, leaf node hub, WebSocket and MQTT `tls` blocks | Refused (accepted for routes, gateways and leaf remotes) |
| `tls` in a remote `gateways` entry | Refused: `gateway tls is not supported yet` |
| `min_version` in the `leafnodes` block (the lowest nats-server version a leaf node may run; `min_version` inside a `tls` block works) | Refused |
| OCSP (`ocsp` block, `ocsp_cache`) | Refused as an unknown field |

## Clustering

| Option | Status |
|---|---|
| a leaf remote's `jetstream_cluster_migrate` (`js_cluster_migrate`) | Refused |

## JetStream

### Configuration

| Option | Status |
|---|---|
| `jetstream { extension_hint }` | Refused |
| `jetstream { tpm }` | Refused |
| `jetstream { max_outstanding_catchup, max_buffered_size, max_buffered_msgs }` | Refused |
| `jetstream { request_queue_limit, info_queue_limit }` | Refused |
| `jetstream { meta_compact, meta_compact_size, meta_compact_sync }` | Refused |
| `jetstream { max_concurrent_io }` | Refused |
| an account's `jetstream { cluster_traffic }` | Refused |
| `jetstream { strict }` | Accepted, no effect (strict mode is always on) |
| a stream whose key files neither `key` nor `prev_key` opens | Not loaded; a `[WRN]` line at start names it (`stream "K" of account "$G" left out: ...`). Keep the old key until a rotation is complete |
| `max_memory_store` default on macOS | 256 MiB, as the server cannot read the machine's memory size there. On Linux it is three quarters of the memory, as in nats-server. |

### Streams and consumers

| Feature | Status |
|---|---|
| the `flow_control` ack policy | Refused (API) |
| `consumer` in a stream's sources or mirror | Refused (API) |
| a stream `placement` on a single server | Refused (API); a cluster places by it |
| a stream's `allow_atomic` with more than one replica | Refused (API) at create and update: `stream allow_atomic with replicas is not supported yet`. Atomic batch publish is done on streams of one replica. A replicated stream stored with it (by nats-server) still loads, and answers a batch message with `atomic publish is disabled` |
| a stream's `allow_batched`, `allow_msg_counter`, `allow_msg_schedules` | Refused (API) at create and update: `stream allow_batched is not supported yet`. A stream stored with one (by nats-server) still loads, and its publishes that use the feature are refused: a fast batch message (its reply subject ends in `.$FI`) with `batch publish is disabled` (10205), as on any stream without the setting |
| a stream's `persist_mode: async` | Accepted; every publish is stored before its acknowledgement, which is the stronger guarantee |
| message scheduling | Not done |
| extending a JetStream over a leaf node (observer mode) | Not done; a cluster or gateway port without routes and with a leaf node remote in the system account, which nats-server clusters over the leaf node, is refused at startup |
| `default_js_domain` | Refused as an unknown field |
| purging an account's JetStream (`$JS.API.ACCOUNT.PURGE.<account>`, from the system account) | Not done: no answer, and nothing is removed. Delete the account's streams instead |
| several advisories (quorum lost, out of storage, API limit, domain leader) | Not done |

### Clustered JetStream

| Feature | Status |
|---|---|
| stream moves (changing a stream's placement), cancelling a move | Not done; `$JS.API.STREAM.CANCEL_MOVE.*` and `$JS.API.ACCOUNT.STREAM.CANCEL_MOVE.*.*` get no answer, on a single server too |
| changing a stream's retention in a cluster | Not done: the update gets no answer and changes nothing; on a single server it works |

## Monitoring and system requests

| Item | Status |
|---|---|
| `/stacksz`, `/ipqueuesz`, `/accstatz`, `/debug/vars` | Not served (404) |
| `/varz` `version` | Reports the protocol version, `2.16.0`, not nats-ceesafe's own |
| `$SYS.REQ.SERVER.<id>.PROFILEZ`, `.EXPVARZ`, `.IPQUEUESZ` | Not served |
| `/accountz`'s `responses`: the reply subjects of service requests in progress | Not given |
| `$SYS.REQ.SERVER.*.CONNZ` and `$SYS.REQ.ACCOUNT.*.CONNZ` options other than `acc` | Ignored: the open connections, by `cid` |

## Logging

| Item | Status |
|---|---|
| debug and trace lines for routes, gateways and leaf node connections | Not done |
| a `ZONEINFO` that names a zip file, for a user JWT's `times_location` | Not read: the zone is looked up in the system's directories |
| MQTT packet tracing | Not done |
| MQTT connection log lines | Not done |

## WebSocket

| Item | Status |
|---|---|
| `X-Forwarded-For` | Not done |

## MQTT

| Item | Status |
|---|---|
| `mqtt { js_domain }` | Refused: `mqtt "js_domain" is not supported yet` |
| `mqtt { consumer_replicas }` | Accepted with a warning: `consumer replicas setting ignored in this server version` |
| the flappers' jail (clients that keep reconnecting with one client ID) | Not done |
| Sparkplug B | Not done |

## Where these come from

The list follows the release notes of [1.0.0](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.0),
[RELEASE.md](https://github.com/CeeSafe/nats-ceesafe/blob/main/RELEASE.md) and the "still open" sections of
[PLAN.md](https://github.com/CeeSafe/nats-ceesafe/blob/main/PLAN.md), checked against the option parser in
[nats_core/src/options.cee](https://github.com/CeeSafe/nats-ceesafe/blob/main/nats_core/src/options.cee). Each
release runs a gate that starts the server with every refused option and checks that it is refused. For behaviour
that both servers have but carry out differently, see [Differences from nats-server](/reference/differences).
