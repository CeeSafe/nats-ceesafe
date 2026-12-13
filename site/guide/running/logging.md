# Logging

The server writes its log to standard error, or to a file with `log_file`. The lines have nats-server's format, so
tools that read nats-server's logs can read these.

## The log line

Each line has the process ID, the date and time, a level label and the text:

```text
[41250] 2026/12/10 09:10:19.562988 [INF] Starting nats-ceesafe
[41250] 2026/12/10 09:10:19.564163 [INF]   Version:  1.0.0 (NATS server 2.16.0)
[41250] 2026/12/10 09:10:19.564165 [INF]   Name:     nats-1
[41250] 2026/12/10 09:10:19.564166 [INF]   ID:       NMWCCCRLKG65Y2LLWYZWHCDL5U34A6YA2WONX3RNL7Y7HBXQR6TQEWC4
[41250] 2026/12/10 09:10:19.564167 [INF] Using configuration file: server.conf
[41250] 2026/12/10 09:10:19.566244 [INF] Listening for client connections on 0.0.0.0:4222
[41250] 2026/12/10 09:10:19.566627 [INF] Server is ready
```

- **Process ID.** Always present, in brackets.
- **Date and time.** `YYYY/MM/DD hh:mm:ss.uuuuuu`, to the microsecond, in local time. `logtime_utc: true` writes
  UTC instead. `logtime: false` (or `-T=false`) leaves the date and time out.
- **Label.** One of `[INF]` (information), `[WRN]` (warning), `[ERR]` (error), `[FTL]` (fatal), `[DBG]` (debug) and
  `[TRC]` (trace). When the log goes to a terminal, the labels are coloured. They are never coloured in a file or
  when standard error is not a terminal.

Without the time:

```text
[41250] [INF] Server is ready
```

Warnings about the configuration file come first, before the startup banner:

```text
[41250] 2026/12/10 09:10:01.817310 [WRN] server.conf: invalid use of field "ping_interval": ping_interval should be converted to a duration
```

## Options

| Config key | Flag | Default | Meaning |
| --- | --- | --- | --- |
| `debug` | `-D`, `--debug` | `false` | Write `[DBG]` lines. |
| `trace` | `-V`, `--trace` | `false` | Write `[TRC]` lines. |
| `trace_verbose` | `-VV` | `false` | The same as `trace` here. |
| | `-DV`, `-DVV` | | Debug and trace together. |
| `logtime` | `-T`, `-T=false` | `true` | Put the date and time on each line. |
| `logtime_utc` | | `false` | Write the time in UTC. |
| `log_file` / `logfile` | `-l`, `--log` | none | Append the log to this file. |
| `max_traced_msg_len` | `--max_traced_msg_len` | `0` | The longest message payload a `MSG_PAYLOAD` trace line shows; a longer one is cut there and ends in `...`. `0` or less shows it all. A reload can change it. The flag wins over the file at startup, but a reload takes the file's value, as nats-server does. |
| `log_size_limit` | `--log_size_limit` | `0` | Rotate the file past this many bytes. `0` means never. |
| `log_max_num` | | `0` | The most log files to keep after rotation. `0` keeps all. |
| `pid_file` | `-P`, `--pid` | none | Write the process ID to this file. |
| `ports_file_dir` | `--ports_file_dir` | none | Write the listeners' URLs to a file in this directory. |
| `syslog` | `-s`, `--syslog` | `false` | Log to the local syslog daemon. See [Syslog](#syslog). |
| `remote_syslog` | `-r`, `--remote_syslog` | none | Log to a syslog server: `udp://host:port`, `tcp://host:port` or `unix:///path`. |

A configuration with logging set:

```text
log_file: "/var/log/nats/nats.log"
log_size_limit: 100MB
log_max_num: 10
logtime_utc: true
pid_file: "/run/nats/nats.pid"
```

A reload applies `debug`, `trace`, `trace_verbose`, `logtime` and `logtime_utc`: the server's own lines follow
the new settings at once, and so do connections that open after the reload. A
connection that was already open keeps the debug and trace setting it started with; nats-server switches those too.
A reload that changes `log_file`, `log_size_limit` or `log_max_num` is refused (`config reload not supported yet for
log_file`); restart the server to change them.

## Debug and trace

Debug lines record each client connection as it opens and closes, with the reason:

```text
[DBG] 127.0.0.1:54074 - cid:1 - Client connection created
[DBG] 127.0.0.1:54074 - cid:1 - "demo" - Client connection closed: Server Shutdown
```

Trace lines record the protocol: `<<-` for what a client sent, `->>` for what it was sent, and `<->` when a
subscription is removed. A payload follows its message as `MSG_PAYLOAD`, with the bytes quoted:

```text
[TRC] 127.0.0.1:54074 - cid:1 - <<- [CONNECT {"verbose":false,"name":"demo"}]
[TRC] 127.0.0.1:54074 - cid:1 - "demo" - <<- [SUB foo 1]
[TRC] 127.0.0.1:54074 - cid:1 - "demo" - <<- [PUB foo 5]
[TRC] 127.0.0.1:54074 - cid:1 - "demo" - <<- MSG_PAYLOAD: ["hello"]
[TRC] 127.0.0.1:54074 - cid:1 - "demo" - ->> [MSG foo 1 5]
[TRC] 127.0.0.1:54074 - cid:1 - "demo" - ->> MSG_PAYLOAD: ["hello"]
[TRC] 127.0.0.1:54074 - cid:1 - "demo" - ->> [PONG]
[TRC] 127.0.0.1:54074 - cid:1 - "demo" - <-> [DELSUB 1]
```

A traced `CONNECT` keeps its secrets out of the log, as nats-server's does: the values of `pass`, `auth_token`,
`nkey`, `sig` and `proxy_sig` are written as `[REDACTED]`, as in
`<<- [CONNECT {"user":"demo","pass":"[REDACTED]"}]`.

Each line names the connection: its address and port, then its kind and number (`cid` for clients, `wid` for
WebSocket clients, `mid` and `mid_ws` for MQTT clients). After the `CONNECT`, the client's name, and its account and
user when it has them, are added in quotes.

Parse errors are logged too, such as `maximum payload exceeded` or `Client parser ERROR`.

## Routes, gateways and leaf nodes

Links to other servers are logged at the info level as they open and close, whatever `debug` is set to. Each line
names the link as `rid` (route), `gid` (gateway) or `lid` (leaf node). A closing line gives the reason, the remote
server's name and, for a link this server dialed, the URL it dialed:

```text
[INF] 127.0.0.1:6222 - rid:281474976710660 - Route connection created (127.0.0.1:6222)
[INF] 127.0.0.1:7222 - gid:281474976710659 - Creating outbound gateway connection to "east" (127.0.0.1:7222)
[INF] 127.0.0.1:7222 - gid:281474976710659 - Outbound gateway connection to "east" (NCHG...) registered
[INF] 127.0.0.1:50311 - lid:281474976710661 - Leafnode connection created 
[INF] 127.0.0.1:50311 - lid:281474976710661 - Leafnode connection closed: Client Closed - Remote: spoke
[INF] 127.0.0.1:6222 - rid:281474976710660 - Router connection closed: Client Closed - Remote: b, Host: 127.0.0.1:6222
```

A dial that fails is an error: `Error trying to connect to route (attempt 1): dial tcp 127.0.0.1:6222: connect:
connection refused`, with matching lines for gateways and leaf nodes. Until a link has been up once, only the first
failure and every 3600th after it are logged; once it has been up, every failure is logged.

What is not traced:

- **MQTT packets.** The packets MQTT clients send and receive are not traced.
- **Routes, gateways and leaf node connections.** These have no debug or trace lines yet.
- **Internal traffic.** Messages the server sends and receives itself, such as system account and JetStream
  internal messages, are not traced. `trace_verbose` and `-VV` add nothing over `trace`.

Trace writes a line for every message in each direction, which slows the server and fills disks quickly. Use it to
investigate a problem, not in normal running.

## Log files

With `log_file` (or `-l`) the log is appended to that file. The file is created if missing, with mode 0640. If it
cannot be opened, the server does not start:

```text
error opening file: open /var/log/nats/nats.log: no such file or directory
```

The directory must exist; the server does not make it.

### Rotation

With `log_size_limit`, the server rotates the file itself. When a line takes the file past the limit, the file is
renamed with the local time as a suffix, and a new file is started:

```text
nats.log.2026.12.10.09.10.21.673036000
```

The new file starts with a line naming the backup:

```text
[41250] 2026/12/10 09:10:21.673626 [INF] Rotated log, backup saved as "nats.log.2026.12.10.09.10.21.673036000"
```

With `log_max_num`, the oldest backups in the same directory are removed so that at most that many files remain,
the current one included. Each removal is logged as `Purged log file "..."`. If the file is already past the limit
when the server starts, the first line is `Rotating logfile...`.

Rotation happens between lines, never in the middle of one.

### Rotating with an external tool

To rotate with a tool such as logrotate instead, leave `log_size_limit` unset. Have the tool move the file away,
then send SIGUSR1. The server opens the file again at its configured path:

```sh
mv /var/log/nats/nats.log /var/log/nats/nats.log.1
kill -USR1 $(cat /run/nats/nats.pid)
```

```text
[INF] Trapped "user defined signal 1" signal      (in the old file)
[INF] File log re-opened                          (in the new file)
```

Without a log file, SIGUSR1 logs `File log re-open ignored, not a file logger`. See
[Signals, reload and lame duck mode](/guide/running/signals).

## The pid file

`pid_file` (or `-P`) writes the process ID, as decimal digits with no newline, once the client listener is open.
The file is created with mode 0660 or overwritten. If it cannot be written, the server stops with:

```text
[FTL] Could not write pidfile: error opening file: open /run/nats/nats.pid: no such file or directory
```

The pid file is not removed at shutdown.

## The ports file

`ports_file_dir` (or `--ports_file_dir`) writes a JSON file named `<program>_<pid>.ports`, such as
`nats-ceesafe_7104.ports`, with the URLs of the listeners:

```text
{"nats":["nats://127.0.0.1:4222","nats://192.168.1.20:4222"],"monitoring":["http://127.0.0.1:8222","http://192.168.1.20:8222"]}
```

The keys are `nats`, `monitoring`, `cluster` and `websocket`; a listener that is not configured is left out. The
schemes follow the configuration: `tls` for clients or routes with TLS, `ws` or `wss` for WebSocket. A listener on
all interfaces (`0.0.0.0` or `::`) is listed once for each of the machine's addresses, loopback included, as
nats-server lists them.

The file is written when the server is ready and removed at shutdown. If it cannot be written, the server logs an
`[ERR]` line and carries on.

## Syslog

With `syslog: true` (`-s`) the log goes to the local syslog daemon instead of standard error, and with
`remote_syslog` (`-r`) to a syslog server, as nats-server sends it:

- **Which one.** `log_file` comes first, then `remote_syslog`, then `syslog`.
- **The local daemon** is reached at `/dev/log`, `/var/run/syslog` or `/var/run/log`, as a datagram socket and
  then as a stream socket. Messages have the daemon facility, and look like
  `<29>Dec 13 15:04:05 nats-ceesafe[1234]: Server is ready`. On Linux they land in the journal
  (`journalctl -t nats-ceesafe`).
- **A syslog server** is `udp://host:port`, `tcp://host:port` or `unix:///path` (a stream socket). Messages have
  facility 0 and the time in RFC 3339 with the host name:
  `<5>2026-12-13T15:04:05+03:00 myhost nats-ceesafe[1234]: Server is ready`. A message that cannot be sent is
  sent again once over a new connection, then dropped.
- **Severities.** `[INF]` and `[TRC]` lines are Notice, `[WRN]` Warning, `[ERR]` Error, `[FTL]` Critical and `[DBG]`
  Debug. The text has no label, pid or time of its own, and `debug` and `trace` still decide which lines are sent.
- **The tag** is the program's name, as it was started.
- **When it cannot connect**, the server stops at startup with nats-server's message, such as
  `error connecting to syslog: "dial tcp 127.0.0.1:601: connect: connection refused"` or
  `error invalid network type: "http"`.
- **A reload** that changes `syslog` or `remote_syslog` is refused for now, as one that changes `log_file` is.
