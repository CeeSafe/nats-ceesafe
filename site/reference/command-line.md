# Command line

```sh
nats-ceesafe [flags]
```

The server takes nats-server's flag names. Most settings are also, or only, available in a configuration file; see
the [configuration reference](/reference/configuration).

## How flags are read

- **The configuration file first, then the flags.** The file named by `-c` is read before any other flag is applied,
  wherever `-c` appears on the line. Each flag then overrides the same setting from the file.
- **As nats-server reads them.** One dash or two before any name (`-port` and `--p` work too), the value as the next
  word or after `=` (`-p 4222`, `--port=4222`). A switch needs no value; `=false` turns it off (`-D=false`). A flag given
  twice counts once, with its last value. Numbers may be written `0x1f`, `0o17`, `0b11`.
- **Flags are read again on reload.** A reload (SIGHUP) reads the same command line and the file again, so flags
  still win over the file. See [Signals, reload and lame duck mode](/guide/running/signals).

## Flags

### Server

| Flag | Value | Meaning |
| --- | --- | --- |
| `-c`, `--config` | file | Read this configuration file. |
| `-t` | | Check the configuration and exit; needs `-c`. See [Checking a configuration](#checking-a-configuration). |
| `--test_reload` | file | With `-t`: check whether a server running with this configuration could reload to this file. |
| `-a`, `--addr`, `--net` | host | The address the client listener binds to. Default `0.0.0.0`. |
| `-p`, `--port` | port | The client port. Default `4222`. Must be a number from 0 to 65535. |
| `-n`, `--name`, `--server_name` | name | The server's name. Default: the server ID. |
| `-m`, `--http_port` | port | Serve HTTP monitoring on this port. See [Monitoring endpoints](/reference/monitoring). |
| `-ms`, `--https_port` | port | Serve monitoring over HTTPS on this port, with the server's TLS. |
| `--ping_interval` | seconds | How often idle clients are pinged, in whole seconds. Default `120`. |
| `--workers` | n | The number of executor threads. Default `1`. See [Performance](/guide/operations/performance). |
| `-v`, `--version` | | Print the version and exit with status 0. |

| `-h`, `--help` | | Print the flags and exit with status 0. |

The words `version` and `help` do the same as the flags. All the flags are read first, so a wrong one is still an error:

```sh
$ nats-ceesafe -v
nats-ceesafe: v1.0.12 (NATS server 2.16.0)
```

The version in brackets is the nats-server version this server follows and advertises to clients.

### Authentication

| Flag | Value | Meaning |
| --- | --- | --- |
| `--user` | user | A single user name. |
| `--pass` | password | The single user's password, in clear or as a bcrypt hash. |
| `--auth` | token | A token clients must present. May be a bcrypt hash. |

See [Authentication](/guide/security/authentication).

### TLS

| Flag | Value | Meaning |
| --- | --- | --- |
| `--tls` | | Require TLS for client connections. `--tls=false` turns off TLS that the file sets. |
| `--tlscert` | file | The server certificate chain (PEM). |
| `--tlskey` | file | Its private key (PEM). |
| `--tlscacert` | file | The roots used to check client certificates. |
| `--tlsverify` | | Require and check client certificates. |
| `--help_tls` | | Print the `tls` block's settings and exit. |

Any of these flags turns TLS on, and then `--tlscert` and `--tlskey` are both needed: the flags take the place of the
file's certificates. The files are read at startup, and a bad file stops the server. `--tlsverify=optional` is not
supported. See [TLS](/guide/security/tls).

::: warning
Up to 1.0.10, `--tlscert`, `--tlskey` and `--tlscacert` without `--tls` or `--tlsverify` left the client port without
TLS, and the server said nothing about it.
:::

### Clustering

| Flag | Value | Meaning |
| --- | --- | --- |
| `--cluster`, `--cluster_listen` | url | Accept routes at this address, such as `nats://0.0.0.0:6222`. A user and password in it (`nats://user:pass@…`) are what routes must present, instead of the file's. An empty one turns the cluster off. |
| `--routes` | urls | Servers to connect to, separated by commas, such as `nats-route://a:6222,nats-route://b:6222`. These take the place of the `routes` in the file, and need a cluster address, from `--cluster` or the file. |
| `--cluster_name` | name | The cluster's name. Without one, a name is made up. |
| `--cluster_advertise` | host:port | The address the other servers are told to reach this one at (`cluster { advertise }`). |
| `--no_advertise` | | Do not tell clients about the cluster's other servers. |
| `--connect_retries` | n | How often a route learned from another server is dialed again. |
| `--client_advertise` | host:port | The address clients are told (`client_advertise`). |

See [Clusters (routes)](/guide/clustering/routes).

### JetStream

| Flag | Value | Meaning |
| --- | --- | --- |
| `-js`, `--jetstream` | | Turn JetStream on. |
| `-sd`, `--store_dir` | directory | The JetStream storage directory. |

See [Enabling JetStream](/guide/jetstream/enabling).

### Logging and process files

| Flag | Value | Meaning |
| --- | --- | --- |
| `-D`, `--debug` | | Write debug lines. |
| `-V`, `--trace` | | Write protocol trace lines. |
| `-VV` | | The same as `-V`; this server has no further verbose trace level. |
| `-DV` | | Debug and trace. |
| `-DVV` | | The same as `-DV`. |
| `-T`, `--logtime` | | Put the time on log lines (the default). `-T=true` and `--logtime=true` are the same. |
| `-T=false`, `--logtime=false` | | Leave the time off log lines. |
| `--logtime_utc` | | Write the time in UTC. |
| `-l`, `--log` | file | Append the log to this file instead of standard error. |
| `-s`, `--syslog` | | Log to the local syslog daemon. |
| `-r`, `--remote_syslog` | URL | Log to a syslog server: `udp://host:port`, `tcp://host:port` or `unix:///path`. |
| `--max_traced_msg_len` | length | The longest payload a trace line shows. It wins over the file's `max_traced_msg_len` at startup; a reload takes the file's value. |
| `--log_size_limit` | bytes | Rotate the log file past this size. A plain number; units are not accepted here. |
| `-P`, `--pid` | file | Write the process ID to this file. |
| `--ports_file_dir` | directory | Write the listeners' URLs to a file in this directory. |

There is no flag for `log_max_num`; set it in the file. See [Logging](/guide/running/logging).

## Other flags

Two flags of nats-server's are refused, with status 1: `--signal` (`-sl`), in whose place `kill` sends the
[signal](/guide/running/signals) to the process, and `--profile`.

## Checking a configuration

`-t` reads the file named by `-c` and the other flags as the server does at start, then exits without opening a port,
the log file or the JetStream store. On success it prints the file's digest to standard error, the SHA-256 that
nats-server computes for the same file:

```sh
$ nats-ceesafe -t -c server.conf
nats-ceesafe: configuration file server.conf is valid (sha256:85c184f0fbeaeb64e4f16f783817c3095b8c86a9cf75e080e2f64bd802af1cbe)
$ echo $?
0
```

As in nats-server, a warning about the file (such as `invalid use of field "ping_interval": ping_interval should be
converted to a duration`) fails the check with status 1, and `-t` without `-c` is an error:
`must specify [-c, --config] option to check configuration file syntax`.

`--test_reload <file>` adds a second check: whether a server running with this configuration could reload to `<file>`
on SIGHUP. The flags apply over that file as they would on the reload. Warnings in it do not fail the check.

```sh
$ nats-ceesafe -t -c server.conf --test_reload new.conf
nats-ceesafe: configuration file server.conf is valid (sha256:...)
nats-ceesafe: configuration file new.conf can be reloaded
$ nats-ceesafe -t -c server.conf --test_reload other-port.conf
nats-ceesafe: config reload not supported for Port: old=4222, new=4333
$ echo $?
3
```

`--test_reload` without `-t` is refused: `--test_reload can only be used together with -t`.

## Usage line and exit status

A flag the server does not know, a flag without its value, or a value that is not a number where one is needed, prints
what is wrong and then the flags to standard error, and exits with status 2 (nats-server exits with 0 here):

```text
flag provided but not defined: -prot
Usage: nats-ceesafe [options]
...
```

| Status | When |
| --- | --- |
| `0` | `-v`, `-h` or `--help_tls`; `-t` found the configuration valid; or the server shut down normally, after a signal. |
| `1` | A configuration error or refused setting (`nats-ceesafe: <file>: <message>`), a refused flag, TLS files that cannot be used, a log file that cannot be opened, a pid file that cannot be written, or a client port that cannot be bound. |
| `2` | A flag could not be read. |
| `3` | `-t --test_reload`: the configuration is valid, but changing to the other file needs a restart. |

```sh
$ nats-ceesafe -c server.conf
nats-ceesafe: server.conf: unknown field "prof_port"
$ echo $?
1
```

## Examples

```sh
# A server on the default port, with monitoring
nats-ceesafe -m 8222

# A configuration file, with the port overridden
nats-ceesafe -c /etc/nats/server.conf -p 4333

# JetStream with a store directory, logging to a file
nats-ceesafe -js -sd /var/lib/nats -l /var/log/nats.log

# The second server of a cluster
nats-ceesafe -p 4223 --cluster nats://0.0.0.0:6223 --cluster_name demo --routes nats-route://127.0.0.1:6222
```
