# WebSocket

nats-ceesafe can accept NATS clients over WebSocket, as nats-server does. This lets browser applications, and
programs behind proxies that pass only HTTP, speak NATS. The same port also carries
[leaf node](/guide/clustering/leaf-nodes) connections and [MQTT](/guide/mqtt) clients.

## Enabling WebSocket

Add a `websocket` block. TLS is expected:

```text
listen: 0.0.0.0:4222

websocket {
  listen: 0.0.0.0:8443
  tls {
    cert_file: "/etc/nats/ws-cert.pem"
    key_file:  "/etc/nats/ws-key.pem"
  }
}
```

Clients then connect to `wss://host:8443`. Without TLS, the server refuses to start (`websocket requires TLS
configuration`) unless you say so with `no_tls`:

```text
websocket {
  listen: 0.0.0.0:8080
  no_tls: true
}
```

With `no_tls`, clients connect to `ws://host:8080`, and the server logs a warning: `Websocket not configured with
TLS. DO NOT USE IN PRODUCTION!`. Use it for development, or behind a proxy that terminates TLS.

A WebSocket client is a client like any other: it authenticates as one of the server's users, has its account and
permissions, and exchanges messages with TCP clients.

```sh
nats -s ws://localhost:8080 sub 'greet.>'
nats -s nats://localhost:4222 pub greet.joe hello
```

## The `websocket` block

| Key | Meaning |
|---|---|
| `listen` | `host:port` to accept WebSocket connections on. |
| `host`, `net` | The host on its own. |
| `port` | The port on its own. `-1` picks a free port. |
| `tls` | TLS for the port. See [TLS](/guide/security/tls). |
| `no_tls` | `true` allows the port to run without TLS. |
| `compression` | `true` allows permessage-deflate compression with clients that ask for it. Also `compress`. |
| `same_origin` | `true` accepts only requests whose `Origin` matches the request's host. |
| `allowed_origins` | A list (or one string) of origins that are accepted, such as `https://app.example.com`. Also `allowed_origin`, `allow_origins`, `allow_origin`, `origins`, `origin`. |
| `handshake_timeout` | How long the HTTP upgrade request may take to arrive. A number of seconds or a duration such as `"5s"`. |
| `authorization` | Credentials for WebSocket clients only (see below). Also `authentication`. |
| `no_auth_user` | The user a WebSocket client without credentials is treated as. It must be a known user. |
| `jwt_cookie` | The name of a cookie that carries the client's JWT. Needs operator mode. |
| `user_cookie`, `pass_cookie`, `token_cookie` | Names of cookies that carry a user name, password or token. |
| `headers` | Extra headers to send in the upgrade reply. |
| `ping_interval` | The ping interval for WebSocket clients, if it should differ from the server's. |
| `advertise` | The `host:port` WebSocket clients are told to reconnect at, here and by the other servers of the cluster (and shown in `/varz`). A value Go cannot parse stops the server (`Unable to get websocket connect URLs: ...`). |

Any other key is refused with `unknown field`.

### Origins

A browser sends an `Origin` header with the upgrade request. Two settings check it:

- `same_origin: true` accepts a request only when the origin's scheme, host and port match the request's;
- `allowed_origins` accepts only the origins listed.

A request whose origin is not accepted gets HTTP 403. A request with no `Origin` header, as most non-browser
clients send, is accepted.

Each allowed origin must be an absolute `http` or `https` URL with a host. Anything else stops the server at startup,
for example `unable to parse allowed origin "ftp://x": allowed origins must be absolute URLs with http or https
scheme`.

### Authorization

By default WebSocket clients authenticate against the server's users, sending their credentials in the NATS CONNECT
as TCP clients do. See [Authentication](/guide/security/authentication).

The `authorization` block sets credentials for WebSocket clients only:

```text
websocket {
  listen: 0.0.0.0:8443
  tls { cert_file: "/etc/nats/ws-cert.pem", key_file: "/etc/nats/ws-key.pem" }
  authorization {
    user: web
    password: s3cret
    timeout: 2
  }
}
```

It accepts `user` (or `username`), `password` (or `pass`), `token` and `timeout` (seconds). A user or token here
cannot be combined with a `users` or `nkeys` list in the server's own authorization: `websocket authentication
username not compatible with presence of users/nkeys`. Use `no_auth_user` to map credential-less WebSocket clients to
one of the listed users instead.

### Cookies

A browser cannot easily put credentials in the NATS CONNECT without exposing them to page scripts. The cookie options
let the server read them from cookies sent with the upgrade request instead:

```text
websocket {
  listen: 0.0.0.0:8443
  tls { cert_file: "/etc/nats/ws-cert.pem", key_file: "/etc/nats/ws-key.pem" }
  user_cookie: nats_user
  pass_cookie: nats_pass
}
```

The cookie values stand in for the CONNECT's user, password, token or JWT. `jwt_cookie` requires
[operator mode](/guide/security/operator-mode); without it the server refuses to start: `trusted operators or trusted
keys configuration is required for JWT authentication via cookie "..."`.

### Headers

`headers` adds fixed headers to the `101 Switching Protocols` reply:

```text
websocket {
  headers {
    "Strict-Transport-Security": "max-age=31536000"
  }
}
```

Headers that the handshake itself uses are refused: `Host`, `Content-Length`, `Connection`, `Upgrade`,
`Nats-No-Masking`, and any name starting with `Sec-WebSocket-`.

## How connections are handled

- **Paths.** A request for a path ending in `/leafnode` is a leaf node; one ending in `/mqtt` is an MQTT client;
  anything else is a NATS client.
- **Refused requests** get an HTTP error reply: 405 for a method other than GET, 400 for a malformed upgrade request,
  403 for an origin that is not accepted, 404 for `/mqtt` when MQTT is not configured. The connection stays open for
  another request.
- **Frames.** After the upgrade, NATS protocol bytes travel in binary frames. Clients mask what they send; the server
  does not. A client may ask not to mask its frames with the `Nats-No-Masking: true` header.
- **Browsers.** For a client whose user agent starts with `Mozilla/`, the server splits what it sends into messages
  of at most 4 KiB.
- **Compression.** With `compression: true`, permessage-deflate is used when the client offers it.
- **Closing.** A close frame from the client is answered with the same status. A framing error gets a close frame
  with status 1002 and the reason. When the server ends a connection, it sends a close frame with a status and text
  that say why.

## Leaf nodes over WebSocket

A hub accepts leaf connections on its WebSocket port when it also has a leafnode port. A leaf dials it with a `ws://`
or `wss://` URL in its remote:

```text
leafnodes {
  remotes: [
    { url: "wss://leaf:leafpw@hub.example.net:8443", account: APP, ws_compression: true }
  ]
}
```

The remote options `ws_compression` and `ws_no_masking` apply. See
[Leaf nodes over WebSocket](/guide/clustering/leaf-nodes#leaf-nodes-over-websocket).

## MQTT over WebSocket

MQTT clients connect to the WebSocket port with the path `/mqtt`, for example `wss://host:8443/mqtt`. The `mqtt` block
must be configured. See [MQTT](/guide/mqtt#mqtt-over-websocket).

## In a cluster

WebSocket clients may connect to any server of a cluster, and see the same subjects as TCP clients. Mixed clusters
with nats-server work the same over WebSocket as over TCP.

The servers tell each other their WebSocket URLs, so a WebSocket client's INFO lists the cluster's WebSocket URLs
in `connect_urls` (updated as servers join and leave), and a leaf on a `ws://` or `wss://` remote learns the other
servers' (`ws_connect_urls`) to reconnect to. `cluster { no_advertise: true }` turns this off.

## What is not done yet

- **`X-Forwarded-For`:** a client's address is the one the connection came from, even behind a proxy that sets this
  header.
- **Slow consumers:** the close status sent to a WebSocket client closed as a slow consumer differs from
  nats-server's.
- **Leaf nodes:** no close frame is sent when a WebSocket leaf connection ends.
