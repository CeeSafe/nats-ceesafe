# Command line

```sh
nats-ceesafe [flags]
```

The server takes nats-server's flag names. Most settings are also, or only, available in a configuration file; see
the [configuration reference](/reference/configuration).

## How flags are read

- **The configuration file first, then the flags.** The file named by `-c` is read before any other flag is applied,
  wherever `-c` appears on the line. Each flag then overrides the same setting from the file.
- **A flag and its value are separate words.** Write `-p 4222` or `--port 4222`. The forms `-p=4222` and
  `--port=4222` are not understood. The only flags with `=` are `-T=false` and `--logtime=false` (and their `=true`
  forms).
- **Flags are read again on reload.** A reload (SIGHUP) reads the same command line and the file again, so flags
  still win over the file. See [Signals, reload and lame duck mode](/guide/running/signals).

## Flags

### Server

| Flag | Value | Meaning |
| --- | --- | --- |
| `-c`, `--config` | file | Read this configuration file. |
| `-a`, `--addr`, `--net` | host | The address the client listener binds to. Default `0.0.0.0`. |
| `-p`, `--port` | port | The client port. Default `4222`. Must be a number from 0 to 65535. |
| `-n`, `--name`, `--server_name` | name | The server's name. Default: the server ID. |
| `-m`, `--http_port` | port | Serve HTTP monitoring on this port. See [Monitoring endpoints](/reference/monitoring). |
| `--ping_interval` | seconds | How often idle clients are pinged, in whole seconds. Default `120`. |
| `--workers` | n | The number of executor threads. Default `1`. See [Performance](/guide/operations/performance). |
| `-v`, `--version` | | Print the version and exit with status 0. |

`-v` is honoured anywhere on the line, before any other flag is checked:

```sh
$ nats-ceesafe -v
nats-ceesafe: v1.0.0 (NATS server 2.16.0)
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
| `--tls` | | Require TLS for client connections. |
| `--tlscert` | file | The server certificate chain (PEM). |
| `--tlskey` | file | Its private key (PEM). |
| `--tlscacert` | file | The roots used to check client certificates. |
| `--tlsverify` | | Turn TLS on and require and check client certificates. |

`--tlscert`, `--tlskey` and `--tlscacert` only name the files. TLS is turned on by `--tls`, `--tlsverify` or a `tls`
block in the file. The files are read at startup, and a bad file stops the server. See [TLS](/guide/security/tls).

### Clustering

| Flag | Value | Meaning |
| --- | --- | --- |
| `--cluster`, `--cluster_listen` | url | Accept routes at this address, such as `nats://0.0.0.0:6222`. |
| `--routes` | urls | Servers to connect to, separated by commas, such as `nats-route://a:6222,nats-route://b:6222`. These are added to any `routes` in the file. |
| `--cluster_name` | name | The cluster's name. Without one, a name is made up. |
| `--cluster_advertise` | host:port | The address the other servers are told to reach this one at (`cluster { advertise }`). |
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
| `-l`, `--log` | file | Append the log to this file instead of standard error. |
| `--log_size_limit` | bytes | Rotate the log file past this size. A plain number; units are not accepted here. |
| `-P`, `--pid` | file | Write the process ID to this file. |
| `--ports_file_dir` | directory | Write the listeners' URLs to a file in this directory. |

There is no flag for `log_max_num` or `logtime_utc`; set them in the file. See [Logging](/guide/running/logging).

## Refused flags

These flags are recognised but not supported yet. Each stops the server with exit status 1 and a message.

| Flag | Message |
| --- | --- |
| `-t` | `-t (testing the configuration) is not supported yet` |
| `-s`, `--syslog` | `syslog is not supported yet` |
| `-r`, `--remote_syslog` | `remote syslog is not supported yet` |

Any other flag of nats-server's, such as `--signal`, `--no_advertise`, `--connect_retries`, `-ms` or `--https_port`,
is not known to this server and gets the usage line.

## Usage line and exit status

A flag the server does not know, a flag without its value, or a value that is not a number where one is needed, prints
the usage line to standard error and exits with status 2:

```text
usage: nats-ceesafe [-c file] [-a host] [-p port] [-n name] [-m http_port] [--ping_interval seconds] [--user u --pass p] [--auth token] [--tls] [--tlscert f] [--tlskey f] [--tlscacert f] [--tlsverify] [--cluster url] [--routes urls] [--cluster_name name] [--workers n]
```

There is no help flag. `-h` and `--help` are unknown flags, so they print the usage line too.

| Status | When |
| --- | --- |
| `0` | `-v`; or the server shut down normally, after a signal. |
| `1` | A configuration error or refused setting (`nats-ceesafe: <file>: <message>`), a refused flag, TLS files that cannot be used, a log file that cannot be opened, a pid file that cannot be written, or a client port that cannot be bound. |
| `2` | The usage line was printed. |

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
