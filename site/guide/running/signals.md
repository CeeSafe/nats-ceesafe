# Signals, reload and lame duck mode

The server is controlled with Unix signals, as nats-server is. The `--signal` flag is not supported; send signals with `kill`
and the process ID, which `pid_file` (or `-P`) can record:

```sh
kill -HUP $(cat /run/nats/nats.pid)
```

| Signal | Effect |
| --- | --- |
| `SIGINT` | Shut down now. |
| `SIGTERM` | Shut down now. Ignored during lame duck mode. |
| `SIGHUP` | Reload the configuration file. |
| `SIGUSR1` | Reopen the log file. |
| `SIGUSR2` | Enter lame duck mode, then shut down. Ignored during lame duck mode. |

Every signal is logged when it arrives, with nats-server's wording:

```text
[INF] Trapped "hangup" signal
```

The names are `interrupt` (SIGINT), `terminated` (SIGTERM), `hangup` (SIGHUP), `user defined signal 1` (SIGUSR1) and
`user defined signal 2` (SIGUSR2).

## Shutting down

On SIGINT, or SIGTERM outside lame duck mode, the server closes its clients, tells the other servers in its cluster
that it is going and gives the routes a moment to pass that on, closes its routes, gateways and leaf node
connections, removes the ports file if it wrote one, and exits with status 0:

```text
[INF] Trapped "interrupt" signal
[DBG] 127.0.0.1:54074 - cid:1 - Client connection closed: Server Shutdown
[INF] Initiating Shutdown...
[DBG] Client accept loop exiting..
[DBG] Route accept loop exiting..
[INF] 127.0.0.1:6222 - rid:281474976710660 - Router connection closed: Server Shutdown - Remote: b, Host: 127.0.0.1:6222
[DBG] SYSTEM - System connection closed: Client Closed
[INF] Server Exiting..
```

Each connection's closing line says `Server Shutdown`; the `[DBG]` lines show with `debug` on. With JetStream on,
`Initiating JetStream Shutdown...` and `JetStream Shutdown` follow `Initiating Shutdown...`. Clients are disconnected
without warning; to let them move to other servers first, use lame duck mode.

## Reloading the configuration

SIGHUP makes the server read its configuration file and its command line again and put the changes into effect
without a restart. Flags still override the file, as at startup.

```text
[INF] Trapped "hangup" signal
[INF] Reloaded: debug = true
[INF] Reloaded: authorization users
[INF] Reloaded: accounts
[INF] Reloaded server configuration
```

As on nats-server, a changed `trace`, `debug`, `trace_verbose`, `logtime` or `logtime_utc` gets its own
`Reloaded:` line, and `authorization users` and `accounts` are noted on every reload. After them, a changed client
`handshake_first` and its fallback delay are noted (`Reloaded: Client TLS handshake first: true`, `Reloaded: Client
TLS handshake first fallback delay: 50ms`). nats-server's last line
also carries a digest of the configuration (`(sha256:...)`); this server's does not.

A reload needs a configuration file. A server started without `-c` logs:

```text
[ERR] Failed to reload server configuration: can only reload config when a file is provided using -c or --config
```

If the new file has an error, or changes a setting that cannot be reloaded, the reload is refused as a whole. The
server logs why and keeps running with the configuration it had:

```text
[ERR] Failed to reload server configuration: config reload not supported for MaxSubs: old=0, new=5
```

### What a reload changes

These settings take effect on reload:

- authorization: users, passwords, nkeys, tokens and permissions, including the users of each account;
- the authorization timeout;
- `ping_interval` and `ping_max`;
- `max_payload` and `max_control_line`;
- `max_connections`;
- client TLS: the certificate files, `verify` and `timeout`;
- accounts, with their exports, imports, mappings, limits and JetStream settings (see
  [Changing accounts at runtime](/guide/security/accounts#changing-accounts-at-runtime)).

New connections use the new settings at once. Connected clients are checked against them:

- A client whose user or nkey is gone, or now belongs to another account, is closed.
- A client that is no longer authorized gets `-ERR 'Authorization Violation'` and is closed.
- Other clients take their user's new permissions. A subscription the new permissions refuse is removed, and the
  client gets `-ERR 'Permissions Violation for Subscription to "<subject>" (sid "<sid>")'`.
- A new `max_payload` applies to connected clients too.

As on nats-server, a client that logged in with a user name is closed by any reload unless that name is in a
`users` list. With a single `user` and `password` in `authorization`, every reload closes those clients, and they
reconnect. Clients that use a token are not affected.

### What a reload refuses

A change to any of these refuses the reload. The name in the message is nats-server's.

| Setting | Name in the message |
| --- | --- |
| `host`, `net`, `listen` (the client host) | `Host` |
| `port` (the client port) | `Port` |
| `server_name` | `ServerName` |
| `lame_duck_duration` | `LameDuckDuration` |
| `lame_duck_grace_period` | `LameDuckGracePeriod` |
| the monitoring host | `HTTPHost` |
| `http_port`, `monitor_port`, `http` | `HTTPPort` |
| `max_pending` | `MaxPending` |
| `https_port`, `https` | `HTTPSPort` |
| `http_base_path` | `HTTPBasePath` |
| `write_timeout` | `WriteTimeout` |
| `no_header_support` | `NoHeaderSupport` |
| `proxy_protocol` | `ProxyProtocol` |
| `max_subscriptions` | `MaxSubs` |
| `no_auth_user`, when added or changed | `NoAuthUser` |
| anything in `websocket` but its TLS files | `Websocket` |
| anything in `mqtt` but its TLS files and the fields `ack_wait`, `max_ack_pending`, `stream_replicas`, `consumer_replicas`, `consumer_memory_storage`, `consumer_inactive_threshold` | `MQTT` |

`no_auth_user` may be removed, together with its user.

### What a reload cannot apply yet

nats-server applies changes to these settings on reload; this server cannot yet, so a change to any of them also
refuses the reload, naming the key: `config reload not supported yet for cluster`. Setting, changing or removing
one counts; the same block written again does not. Restart the server to change them.

- the log file and the files the server writes: `log_file`, `log_size_limit`, `log_max_num`, `pid_file`,
  `ports_file_dir`;
- `max_closed_clients` (nats-server refuses this one too);
- `cluster`, `gateway`, `leafnodes`, `jetstream`, `server_tags`;
- `operator`, `resolver`, `resolver_preload`, `system_account`, `no_system_account`;
- `websocket` and `mqtt`, including their TLS files and the `mqtt` fields above.

Only the configuration file is compared. A file it names (a certificate, an operator JWT) that changes on disk
under the same name is not noticed, except the client TLS files, which a reload reads again.

In operator mode, account JWTs are updated through the system account rather than by reloading; see
[Operator mode and JWTs](/guide/security/operator-mode).

## Reopening the log file

SIGUSR1 opens the log file again at its configured path. Use it after a tool such as logrotate has moved the file
away:

```text
[INF] Trapped "user defined signal 1" signal
[INF] File log re-opened
```

The first line goes to the old file and the second to the new one. Without `log_file`, the server logs
`File log re-open ignored, not a file logger`. See [Logging](/guide/running/logging).

## Lame duck mode

Lame duck mode stops a server gently: it stops taking new clients, tells the connected ones to go elsewhere, closes
them gradually over a period, and then shuts down. Use it to restart or remove a server from a cluster without all of
its clients reconnecting at the same instant.

Start it with SIGUSR2:

```sh
kill -USR2 $(cat /run/nats/nats.pid)
```

### What happens

1. The server logs `Entering lame duck mode, stop accepting new clients`. It publishes a lame duck event on
   `$SYS.SERVER.<id>.LAMEDUCK` for the other servers.
2. With JetStream, its stream and consumer leaders step down. Its Raft nodes become observers that never stand for
   election, so leadership moves to other servers. The server waits one second for new leaders to be elected.
3. The client, WebSocket, MQTT and leaf node listeners close. No new connections are accepted there.
4. If no clients or leaf nodes are connected, the server shuts down at once.
5. Otherwise the routes are told the server is in lame duck mode, so the other servers stop advertising its address
   to their clients. Clients that accept INFO updates get one marked `"ldm":true`, which lists only the other
   servers' addresses.
6. The server waits for `lame_duck_grace_period`, then logs `Closing existing clients`.
7. Clients and leaf node connections are closed one at a time, in random order, with the reason `Server Shutdown`
   (WebSocket clients get close status 1001). The closings are spread over `lame_duck_duration` less the grace
   period, at most one second apart.
8. The normal shutdown follows, and the server exits with status 0.

Spreading the closings out, in random order, lets clients reconnect to the other servers a few at a time.

### Signals during lame duck mode

| Signal | Effect |
| --- | --- |
| `SIGINT` | Ends lame duck mode early and shuts down at once. |
| `SIGTERM` | Logged and ignored. |
| `SIGUSR2` | Logged and ignored. |
| `SIGHUP` | Reloads the configuration, as usual. |
| `SIGUSR1` | Reopens the log file, as usual. |

### Settings

| Key | Default | Meaning |
| --- | --- | --- |
| `lame_duck_duration` | `"2m"` | The whole time over which clients are closed. Must be at least 30 seconds. |
| `lame_duck_grace_period` | `"10s"` | The wait before the first client is closed. Must be shorter than `lame_duck_duration`. |

Both take a duration string, or a number of seconds (with a warning). They cannot be changed by a reload.

```text
lame_duck_duration: "5m"
lame_duck_grace_period: "30s"
```

A value out of range stops the server at startup:

```text
nats-ceesafe: server.conf: invalid lame_duck_duration of 20s, minimum is 30 seconds
nats-ceesafe: lame duck grace period (3m0s) should be strictly lower than lame duck duration (2m0s)
```

### Under a service manager

A service manager usually stops a service with SIGTERM and kills it after a timeout. Since SIGTERM stops the server at
once, use SIGUSR2 as the stop signal when you want lame duck mode, and allow at least `lame_duck_duration` before the
manager kills the process. See the [production checklist](/guide/operations/production).
