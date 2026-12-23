# TLS

TLS encrypts connections and lets each side check the other's certificate. nats-ceesafe uses [ceetls](https://github.com/CeeSafe/ceetls), TLS written in CeeSafe. It
accepts nats-server's `tls` blocks, with the options listed below; options it does not support yet stop the server
at startup with an error that names them.

TLS 1.2 is the lowest version the server accepts, as in nats-server; `min_version: "1.3"` raises it.

## Client connections

```text
tls {
  cert_file: "/etc/nats/certs/server.pem"
  key_file:  "/etc/nats/certs/server.key"
  ca_file:   "/etc/nats/certs/ca.pem"     # the authorities verify trusts
  verify:    true                         # require client certificates
  timeout:   3                            # seconds for the handshake
}
```

The connection starts as in nats-server: the server sends `INFO` in plain text with `"tls_required":true` (and
`"tls_verify":true` with `verify`), then waits for the client's TLS handshake. A client that does not start one
within the timeout is closed.

| Key | Meaning |
|---|---|
| `cert_file` | the server's certificate chain, PEM. Required. |
| `key_file` | the certificate's private key, PEM. Required. |
| `ca_file` | the certificates of the authorities whose client certificates are trusted, PEM |
| `verify` | `true`: clients must present a certificate signed by one of the `ca_file` authorities, or by one of the system's root authorities when there is no `ca_file` |
| `timeout` | the handshake timeout: seconds as a number (`2`, `0.5`) or a duration string (`"2s"`). Default 2 seconds. |
| `handshake_first` | `true`: the client starts TLS at once, and the server sends its `INFO` over it. Clients that wait for a plain `INFO` first cannot connect, and the server warns so at startup. `"auto"`: TLS first, but a client that sends nothing within 50 ms gets the plain `INFO` and shakes hands as usual; a duration (`"300ms"`) sets that delay. `first` and `immediate` are other names for it. |
| `min_version` | the lowest TLS version taken, a string: `"1.2"` (the default) or `"1.3"`. `"1.0"` and `"1.1"` are refused, as nats-server refuses them (`unsupported TLS version: TLS 1.0`). |

The files are read when the configuration is read, so a missing or bad file stops the server at startup rather
than failing each handshake. A `tls { }` block without a certificate is refused (`missing 'key_file' in TLS
configuration`), where nats-server starts and then fails every handshake. Certificate errors give nats-server's
message up to the colon; the reason after it is ceetls's.

With TLS on and no `authorization { timeout }`, the authorization timeout is the TLS timeout plus one second; see
[Authentication](/guide/security/authentication#authorization-timeout).

With `verify_and_map: true` in the client `tls` block, a client's certificate names its user (and `verify` is on):
see [Certificate users](/guide/security/authentication#certificate-users-verify-and-map). Without it, a client that
presents a valid certificate still has to authenticate with a token, password, nkey or JWT if authentication is
configured.

## Command-line flags

| Flag | Same as |
|---|---|
| `--tls` | turn client TLS on (any of the flags below does too) |
| `--tlscert <file>` | `cert_file` |
| `--tlskey <file>` | `key_file` |
| `--tlscacert <file>` | `ca_file` |
| `--tlsverify` | turn client TLS on, with `verify: true` |

```sh
nats-ceesafe --tls --tlscert server.pem --tlskey server.key
nats-ceesafe --tlsverify --tlscert server.pem --tlskey server.key --tlscacert ca.pem
```

Flags are applied after the configuration file, so they override its `tls` block.

## Testing with the nats CLI

```sh
nats --tlsca ca.pem -s tls://127.0.0.1:4222 pub hello world
nats --tlsca ca.pem --tlscert client.pem --tlskey client.key -s tls://127.0.0.1:4222 pub hello world
```

The second form is for a server with `verify: true`.

## Routes

```text
cluster {
  name: east
  port: 6222
  routes: [ "nats-route://10.0.0.2:6222", "nats-route://10.0.0.3:6222" ]
  tls {
    cert_file: "/etc/nats/certs/route.pem"
    key_file:  "/etc/nats/certs/route.key"
    ca_file:   "/etc/nats/certs/ca.pem"
  }
}
```

- As the accepting side, the server always requires and verifies the other server's certificate, whatever `verify`
  says, as nats-server does for routes.
- As the connecting side, it presents the same certificate, trusts `ca_file` (or the system's root certificates when
  there is none), and checks the other server's certificate chain and host name.
- `insecure: true` skips that check on the connecting side. The server logs a warning at startup:
  `TLS certificate chain and hostname of solicited routes will not be verified. DO NOT USE IN PRODUCTION!`

See [Clusters (routes)](/guide/clustering/routes).

## Gateways

The `tls` block of the `gateway` section works as the cluster's: certificates are required and verified both ways,
and `insecure` is accepted.

```text
gateway {
  name: east
  port: 7222
  tls {
    cert_file: "/etc/nats/certs/gw.pem"
    key_file:  "/etc/nats/certs/gw.key"
    ca_file:   "/etc/nats/certs/ca.pem"
  }
  gateways: [ { name: west, url: "nats://west.example.com:7222" } ]
}
```

A `tls` block inside one of the remote `gateways` entries is refused (`gateway tls is not supported yet`). Use the
block of the `gateway` section, which applies to every gateway connection. See [Gateways](/guide/clustering/gateways).

## Leaf nodes

On the hub, the `leafnodes` block takes a `tls` block like the client one:

```text
leafnodes {
  port: 7422
  tls {
    cert_file: "/etc/nats/certs/leaf.pem"
    key_file:  "/etc/nats/certs/leaf.key"
    ca_file:   "/etc/nats/certs/ca.pem"
    verify: true
  }
}
```

On the leaf, each remote can have its own `tls` block. The leaf trusts `ca_file` (or the system's roots), presents
`cert_file` and `key_file` when given, and checks the hub's certificate chain and host name unless `insecure: true`.

```text
leafnodes {
  remotes: [
    {
      url: "tls://hub.example.com:7422"
      credentials: "/etc/nats/leaf.creds"
      tls { ca_file: "/etc/nats/certs/ca.pem" }
    }
  ]
}
```

`min_version` in the `leafnodes` block itself (the lowest nats-server version a leaf node may run, not a TLS version) is
refused as not supported yet; `min_version` inside a `tls` block works. See [Leaf nodes](/guide/clustering/leaf-nodes).

## WebSocket

A `websocket` block needs either a `tls` block or `no_tls: true`; with neither, the server refuses to start with
`websocket requires TLS configuration`.

```text
websocket {
  port: 8443
  tls {
    cert_file: "/etc/nats/certs/ws.pem"
    key_file:  "/etc/nats/certs/ws.key"
  }
}
```

Use `no_tls: true` only behind a proxy that terminates TLS, or for local testing. See [WebSocket](/guide/websocket).

## MQTT

The `mqtt` block takes a `tls` block like the client one, with `verify` for client certificates:

```text
mqtt {
  port: 8883
  tls {
    cert_file: "/etc/nats/certs/mqtt.pem"
    key_file:  "/etc/nats/certs/mqtt.key"
    ca_file:   "/etc/nats/certs/ca.pem"
    verify: true
  }
}
```

The server then logs `Listening for MQTT clients on tls://0.0.0.0:8883`. See [MQTT](/guide/mqtt).

## What each block accepts

| | client `tls` | `cluster` | `gateway` | remote gateway | `leafnodes` (hub) | leaf remote | `websocket` | `mqtt` |
|---|---|---|---|---|---|---|---|---|
| `cert_file`, `key_file`, `ca_file`, `verify`, `timeout`, `min_version` | yes | yes | yes | refused | yes | yes | yes | yes |
| `insecure` | refused | yes | yes | refused | refused | yes | refused | refused |
| `handshake_first` | yes | no effect | no effect | refused | yes | yes | no effect | no effect |

## Not supported yet

These keys are refused in every `tls` block, with `tls '<key>' is not supported yet`:

- `verify: optional`
- `verify_and_map` outside the client `tls` block (leaf nodes, routes, gateways, WebSocket and MQTT)
- `cipher_suites`, `curve_preferences`, `allow_insecure_cipher_suites`
- `pinned_certs`, `verify_cert_and_check_known_urls`
- `cert_store`, `cert_match_by`, `cert_match`, `ca_certs_match`, `cert_match_skip_invalid` (the Windows certificate store)
- `certs` and `certificates` (several certificates)
- `ocsp_peer`, `connection_rate_limit`

`handshake_first` has no effect in the cluster, gateway, websocket and MQTT blocks, on either server. In the
`leafnodes` block it works as for clients, fallback included. In a leaf remote's `tls`, the remote starts TLS before
reading the hub's `INFO` (there is no fallback on that side; a `ws://` or `wss://` remote ignores it).

Monitoring over HTTPS (`https_port`, `https`, `-ms`) uses the top-level `tls` block's certificate and key, and asks
for no client certificate. See [Monitoring endpoints](/reference/monitoring).

Also refused: `tls` in a remote gateway entry and `min_version` in the `leafnodes` block. There is no OCSP support: a top-level `ocsp` block is refused as an
unknown field. See
[Not supported yet](/reference/not-supported).
