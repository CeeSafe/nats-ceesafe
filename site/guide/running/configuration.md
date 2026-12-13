# Configuration files

The server reads nats-server's configuration format. A file that nats-server accepts is read the same way here, as
long as it uses only settings this server supports. Anything it does not support stops the server at startup, so a
configuration is never applied in part.

Start the server with a file using `-c`:

```sh
nats-ceesafe -c /etc/nats/server.conf
```

The first lines of the log name the file:

```text
[41250] 2026/12/10 09:10:19.564167 [INF] Using configuration file: /etc/nats/server.conf
```

Flags on the command line override the file. Every key is listed in the
[configuration reference](/reference/configuration).

## A first example

```text
# Listen for clients on all interfaces
port: 4222
server_name: "nats-1"

# Monitoring on port 8222
http_port: 8222

max_payload: 2MB
ping_interval: "1m"

authorization {
  users: [
    { user: app,   password: "change-me" }
    { user: admin, password: "change-me-too" }
  ]
}

jetstream {
  store_dir: "/var/lib/nats"
  max_file_store: 50GB
}
```

## Keys and values

Each setting is a key and a value. The key and value may be separated by `=`, by `:`, or by white space alone, so
these three lines are the same:

```text
port = 4222
port: 4222
port 4222
```

Keys are not case-sensitive: `Port` and `PORT` both mean `port`. A setting ends at the end of the line, or at a `;`
or `,`:

```text
max_pending = 32MB; max_payload: 1MB
```

If a key appears twice, the later value wins.

### Comments

A comment starts with `#` or `//` and runs to the end of the line.

```text
# The client port
port: 4222   // the default
```

### Strings

Strings may be quoted with double quotes or single quotes, or left unquoted when they hold no spaces or special
characters:

```text
server_name: nats-1
server_name: "nats-1"
server_name: 'nats-1'
```

An unquoted string ends at white space, at the end of the line, or at `,`, `;`, `]` or `}`. Quote a string that
contains any of these, and one that would otherwise be read as a number, a boolean or a variable. Quoting file paths
and URLs is a good habit. Double-quoted strings take escapes such as `\n`, `\t`, `\"` and `\\`.

A value may also span several lines as a block string, between `(` and `)` on lines of their own:

```text
banner = (
first line
second line
)
```

### Numbers and booleans

Numbers are written as they are: `4222`, `-1`, `0.5`. Booleans are `true` or `false`; `yes`/`no` and `on`/`off`
are the same.

### Sizes

An integer may have a size unit. The unit is not case-sensitive.

| Unit | Multiplier |
| --- | --- |
| `k` | 1,000 |
| `kb`, `ki`, `kib` | 1,024 |
| `m` | 1,000,000 |
| `mb`, `mi`, `mib` | 1,048,576 |
| `g` | 1,000,000,000 |
| `gb`, `gi`, `gib` | 1,073,741,824 |
| `t` | 10¹² |
| `tb`, `ti`, `tib` | 2⁴⁰ |
| `p`, `pb`, `pi`, `pib` | 10¹⁵ and 2⁵⁰ |
| `e`, `eb`, `ei`, `eib` | 10¹⁸ and 2⁶⁰ |

So `1MB` is 1,048,576 bytes and `1M` is 1,000,000. A size that does not fit in 64 bits is an error.

```text
max_payload: 1MB
max_pending: 64MB
jetstream { max_memory_store: 4GB }
```

### Durations

Durations are strings of numbers with units, as in Go: `ns`, `us` (or `µs`), `ms`, `s`, `m` and `h`. Parts may be
combined and may have fractions: `"1m30s"`, `"1.5s"`, `"250ms"`, `"2h"`.

```text
ping_interval: "2m"
lame_duck_duration: "5m"
lame_duck_grace_period: "20s"
```

Always quote a duration. Without quotes, `2m` is read as a size (2,000,000), and the server takes that number as a
count of seconds. For the top-level duration keys an integer is taken as seconds, with a warning in the log:

```text
[WRN] server.conf: invalid use of field "ping_interval": ping_interval should be converted to a duration
```

## Blocks

A block is a map of keys in braces. The `=` or `:` before the brace is optional.

```text
cluster {
  name: east
  port: 6222
  authorization {
    user: route
    password: "s3cret"
  }
}
```

Blocks may be nested. Inside a block, keys are also case-insensitive, except in the map form of `resolver`.

## Lists

A list is written in brackets. Items are separated by commas or by new lines.

```text
cluster {
  routes: [
    "nats-route://east-1:6222"
    "nats-route://east-2:6222"
  ]
}

server_tags: [ "region:eu", "disk:ssd" ]
```

A list may hold maps, which is how users and leaf node remotes are written:

```text
authorization {
  users: [
    { user: a, password: "one" },
    { user: b, password: "two" }
  ]
}
```

## Variables

A key defined earlier in the file, at the top level or in an enclosing block, may be used as a value by writing `$`
and its name:

```text
SHARED_PASSWORD: "s3cret"
max_bytes = 4GB

authorization {
  users: [
    { user: a, password: $SHARED_PASSWORD }
    { user: b, password: $SHARED_PASSWORD }
  ]
}
jetstream { max_file_store: $max_bytes }
```

A key that is only used as a variable is not reported as an unknown setting. A variable is looked up in the
enclosing blocks, from the innermost outwards.

A bcrypt hash such as `$2a$11$...` is read as text, not as a variable, even without quotes.

### Environment variables

If no key of that name exists, the server looks for an environment variable. Its value is read as a configuration
value, so a number becomes a number and a size such as `64MB` becomes a size.

```text
authorization {
  token: $NATS_TOKEN
}
port: $NATS_PORT
```

```sh
NATS_TOKEN=s3cret NATS_PORT=4333 nats-ceesafe -c server.conf
```

A variable that is neither a key nor an environment variable stops the server:

```text
nats-ceesafe: variable reference for 'NATS_PORT' on line 2 can not be found
```

An environment variable may itself refer to others; a reference that loops back is an error.

## Including files

`include` reads another file as if its contents were written in its place. A relative path is relative to the
directory of the file that includes it.

```text
port: 4222
include ./accounts.conf
include "/etc/nats/tls.conf"
```

`include` may appear inside a block too, to fill that block from another file. An error in an included file names
it: `error parsing include file 'accounts.conf', ...`.

## Errors

Any problem stops the server before it listens, with exit status 1 and a message naming the file:

```text
nats-ceesafe: server.conf: unknown field "prof_port"
nats-ceesafe: server.conf: tls 'cipher_suites' is not supported yet
nats-ceesafe: server.conf: invalid lame_duck_duration of 20s, minimum is 30 seconds
```

Messages from checks that combine the file and the flags name no file:

```text
nats-ceesafe: max_payload (134217728) cannot be higher than max_pending (67108864)
```

A file that does not parse names the line, as nats-server's lexer gives it, and no file:

```text
nats-ceesafe: Parse error on line 3: 'Expected a map value terminator "," or a map terminator "}", but got 'b' instead.'
nats-ceesafe: config is invalid (server.conf:12:4)
nats-ceesafe: open server.conf: no such file or directory
```

The other errors name the file but not yet the line and column nats-server adds (`server.conf:3:1: ...`).

To check a file without starting the server, give `-t`. It reads the file and the flags as the server does at start,
without opening a port or the JetStream store, prints the file's digest (nats-server's, the same for the same file)
and exits:

```sh
$ nats-ceesafe -t -c server.conf
nats-ceesafe: configuration file server.conf is valid (sha256:85c184f0fbeaeb64e4f16f783817c3095b8c86a9cf75e080e2f64bd802af1cbe)
```

With `-t`, a warning about the file is an error too, as in nats-server. Add `--test_reload <file>` to check as well
whether a server running with this configuration could reload to that file, or would need a restart (exit status
3). See the [command line](/reference/command-line#checking-a-configuration).

## Reloading the file

On SIGHUP the server reads the file and the command line again and applies what changed. Some settings cannot be
changed this way: the client host and port, the server name, the monitoring host and port, `max_pending`,
`max_subscriptions`, the lame duck settings, accounts and their imports and exports, and (not yet) logging,
clustering, JetStream, operator mode, `websocket` and `mqtt`. A reload that changes one of them is refused as a
whole, and the old configuration stays. See
[Signals, reload and lame duck mode](/guide/running/signals) for the details.
