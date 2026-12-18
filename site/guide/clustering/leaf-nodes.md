# Leaf nodes

A leaf node is a server that dials another server, the hub, and links one of its accounts to one of the hub's.
Clients of the leaf and clients of the hub can then exchange messages on that account, while each side keeps its own
users and security. Both sides use the `leafnodes` block: the hub to accept leaf connections, the leaf to list the
hubs it dials (its *remotes*). One server may do both. For when to use leaf nodes, see
[Clusters, gateways and leaf nodes](/guide/concepts/topologies).

## A hub and a leaf

The hub has an account `APP`, with a user that the leaf will log in as:

```text
# hub.conf
server_name: hub1
listen: 0.0.0.0:4222

accounts {
  APP: {
    users: [
      { user: app,  password: app }
      { user: leaf, password: leafpw }
    ]
  }
}

leafnodes {
  listen: 0.0.0.0:7422
}
```

The leaf has its own `APP` account and its own users, and dials the hub:

```text
# leaf.conf
server_name: leaf1
listen: 0.0.0.0:4222

accounts {
  APP: { users: [ { user: app, password: app } ] }
}

leafnodes {
  remotes: [
    { url: "nats://leaf:leafpw@hub.example.net:7422", account: APP }
  ]
}
```

The connection binds the hub's account of the user `leaf` (here `APP`) to the leaf's local account `APP`. A client of
`APP` on the leaf and a client of `APP` on the hub now see each other's messages. Other accounts on either side are
not linked.

## The hub: accepting leaf nodes

| Key | Meaning |
|---|---|
| `listen` | `host:port` to accept leaf connections on. |
| `host`, `net`, `port` | The parts of the address on their own. |
| `authorization` | Credentials for leaf connections only (see below). |
| `tls` | TLS on the leafnode port (see below). |
| `compression` | S2 compression of leaf traffic. The default is `s2_auto`. The modes are those of [route compression](/guide/clustering/routes#compression), except that `on` (or `true`, `enabled`) means `s2_auto`. |
| `no_advertise` | `true` keeps this server's leafnode URLs out of what it tells leaf nodes. |
| `advertise` / `leafnode_advertise` | The `host:port` leaf nodes are told to reconnect to, instead of the listener's address. |
| `isolate_leafnode_interest` | `true`: no leaf connection hears of another leaf's interest. `isolate` is the same key. |
| `remotes` | Hubs this server dials as a leaf (see [The leaf](#the-leaf-dialling-a-hub)). |
| `reconnect` | How long to wait before dialling a remote again. Also `reconnect_delay` or `reconnect_interval`. The default is one second. |

Any key not on this page is refused with `unknown field`.

### Authorization on the hub

There are three ways for a hub to check a leaf.

**The server's own users.** With no `authorization` in `leafnodes`, a leaf logs in exactly as a client would: as one
of the server's users, with a password, a token, an nkey or a JWT. The leaf connection is bound to that user's
account. This is the arrangement in the example above. With no authentication configured anywhere, the leaf is bound
to the global account, `$G`.

That user's [permissions](/guide/security/authorization) limit the leaf connection. The leaf node may send what the
user may publish, and receive what the user may subscribe to. The hub tells the leaf node these limits when it
connects, and the leaf node keeps to them without an error to its clients. A leaf node that sends a denied message, or
asks for one denied subject, gets `-ERR 'Permissions Violation for Publish to "…"'` (or `Subscription`), the hub logs
`Publish Violation on "…" - Check other side configuration`, and the connection closes. `allow_responses` works as for
a client. A reload does not change the permissions of a connected leaf node: they apply when it connects again.

::: warning
Versions before 1.0.1 ignore these permissions: a leaf node logged in as a limited user could publish and subscribe to
everything in the user's account. [1.0.1](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.1) fixes it: upgrade
both the hub and its leaf nodes.
:::

**One leaf user.** A single user and password, and the account to bind:

```text
leafnodes {
  listen: 0.0.0.0:7422
  authorization {
    user: leaf
    password: leafpw
    account: APP
  }
}
```

**Several leaf users**, each bound to its own account:

```text
leafnodes {
  listen: 0.0.0.0:7422
  authorization {
    users: [
      { user: site1, password: pw1, account: APP }
      { user: site2, password: pw2, account: OPS }
    ]
  }
}
```

An entry in `users` accepts only `user`, `password`, `account` and `proxy_required`. A user without an account is bound to `$G`.

When `leafnodes.authorization` names a user or a list of users, only those are accepted on the leafnode port. `timeout` is
how long a leaf node has to log in, in seconds (2 by default, or the TLS timeout and 1 with TLS); then it is told
`-ERR 'Authentication Timeout'` and closed. `proxy_required`, on a user or on the block, lets those leaf nodes log in
only through a [trusted proxy](/guide/security/authentication#trusted-proxies).

Instead of a user, the block can name one public user nkey, with the account it binds to. The leaf node signs the hub's
nonce with the matching seed:

```text
# the hub
leafnodes {
  listen: 0.0.0.0:7422
  authorization { nkey: UDDTCZGEJHOJTKEFYUJEHR7DAGBC5CBBTL2EUMHKWBNVXACEAEMAFWG2, account: APP }
}

# the leaf node
leafnodes {
  remotes: [ { url: "nats://hub.example.net:7422", nkey: "SUAD..." } ]
}
```

A refused signature is logged at debug level (`Signature missing`, `Signature not valid base64`, `Signature not
verified`), as nats-server logs it.

### TLS on the hub

```text
leafnodes {
  listen: 0.0.0.0:7422
  tls {
    cert_file: "/etc/nats/leaf-cert.pem"
    key_file:  "/etc/nats/leaf-key.pem"
    ca_file:   "/etc/nats/ca.pem"
    verify:    true
  }
}
```

The hub sends its INFO in the clear, marked as requiring TLS, then performs the handshake. Client certificates are
checked only with `verify`. See [TLS](/guide/security/tls).

### Dial timeout

A dial to a hub that does not answer fails after `dial_timeout` (1 second unless set) with `dial tcp <host>:<port>:
i/o timeout`, and is tried again after the reconnect delay and up to as long again. A remote's own `dial_timeout` comes before the block's.
Routes and gateways dial with the same 1 second, which is not configurable on either server.

### Write deadline

A link whose peer stops reading is caught by the write deadline as a client is (see
[Messages](/guide/concepts/messaging)): the block's `write_deadline`, else the top-level one (default 10 s), and the
block's `write_timeout`, whose default for links is `retry`: the link is kept while the write moves, and closed
(`Slow Consumer (Write Deadline)`) when nothing was written within a deadline.

### Refused

`min_version` (and `minimum_version`) is refused: `leafnodes "min_version" is not supported yet`.

A server with a leafnode port and a gateway must name its system account (`system_account`), as nats-server
requires: `leaf nodes and gateways (both being defined) require a system account to also be configured`.

## The leaf: dialling a hub

A server becomes a leaf by listing remotes. It does not need a leafnode port of its own.

| Key | Meaning |
|---|---|
| `url`, `urls` | One URL or a list. The scheme may be `nats-leaf://`, `nats://`, `tls://`, `ws://` or `wss://`. Without a port, 7422 is used, whatever the scheme. A user and password may be given in the URL. |
| `account` | The local account the connection carries. `local` is the same key. The default is `$G`. The account must exist: otherwise `cannot find local account "X" specified in leafnode remote`. |
| `credentials` | A credentials file (user JWT and nkey seed), for a hub in operator mode. `creds` is the same key. |
| `nkey` | An nkey user seed. `seed` is the same key. A remote may not have both `credentials` and `nkey`. |
| `tls` | TLS settings for the connection (CA, client certificate, `insecure`). A `tls://` or `wss://` URL also turns TLS on. |
| `compression` | As on the hub; the default is `s2_auto`. |
| `deny_imports` | Subjects not taken from the hub. `deny_import` is the same key. A token may be `{{account-hash()}}`, a hash of the local account's name, or `{{account-hash-leaf-remote()}}`, of the hub's account. |
| `deny_exports` | Subjects not sent to the hub. `deny_export` is the same key. The same functions as `deny_imports`. |
| `hub` | `true` makes this server the hub of the connection, although it dials. |
| `isolate` | `true`: this connection hears no other leaf's interest. `isolate_leafnode_interest` is the same key. |
| `request_isolation` | `true` asks the hub to do the same for its side. |
| `ws_compression` | For WebSocket URLs: ask for permessage-deflate. Also `ws_compress`, `websocket_compress`, `websocket_compression`. |
| `ws_no_masking` | For WebSocket URLs: ask the hub not to require masked frames. Also `websocket_no_masking`. |
| `disabled` | `true` leaves the remote out. |

The URLs are tried in a random order, or in the order given with `no_randomize` (`dont_randomize`). The remote is
dialled again after a connection ends, after the `reconnect` delay, and after a failed dial, after that delay and up
to as long again. The URLs a hub lists in its INFO (`leafnode_urls`, or its WebSocket URLs for a `ws://` remote) are
dialled first, with the configured URL's user and password, unless `ignore_discovered_servers` is `true`.
A hub that sends no `INFO` within `first_info_timeout` (1 second unless set) is hung up on (`Leafnode connection
closed: Read Error`) and dialled again. A dial that takes longer than `dial_timeout` fails (see
[Dial timeout](#dial-timeout)).

`jetstream_cluster_migrate` (also `js_cluster_migrate`) is refused as not supported yet.

### Through an HTTP proxy

A remote's `proxy` block reaches the hub through an HTTP proxy, as nats-server does: the proxy is dialled, sent
`CONNECT <host>:<port>`, and once it answers `200` the connection to the hub goes through it.

```text
leafnodes {
  remotes [
    {
      url: "nats-leaf://hub.example.com:7422"
      proxy {
        url: "http://proxy.example.com:3128"
        username: "leaf"        # Basic authentication, with password
        password: "secret"
        timeout: "5s"           # the dial and the CONNECT exchange; the dial timeout unless set
      }
    }
  ]
}
```

- An `https://` proxy URL is reached over TLS; its `tls` map takes the client keys (`ca_file`, `cert_file`,
  `key_file`, `insecure`, `min_version`, `timeout`...). Without one, the system's roots are trusted.
- A failure is logged as the dial's would be, such as `Error trying to connect as leafnode to remote server
  "hub:7422" (attempt 1): proxy CONNECT failed: 407 Proxy Authentication Required` or `failed to connect to proxy:
  dial tcp ...`.
- When the hub requires TLS and the remote has no TLS, the connection is closed with `TLS configuration mismatch: Hub
  requires TLS but leafnode remote is not configured for TLS...`.
- WebSocket remotes (`ws://`) go through the proxy too.
- **Not yet:** TLS to the hub through an `https://` proxy (a `tls` block on the remote, a `tls://` or `wss://` URL,
  with an `https://` proxy) is refused at startup; nats-server does it. An `http://` proxy with TLS to the hub works.

### A leaf with credentials and TLS

```text
leafnodes {
  remotes: [
    {
      urls: [ "tls://hub1.example.net:7422", "tls://hub2.example.net:7422" ]
      account: APP
      credentials: "/etc/nats/leaf.creds"
      tls { ca_file: "/etc/nats/ca.pem" }
    }
  ]
}
```

The leaf sends the user JWT from the credentials file and signs the hub's nonce with its seed, as a client does. See [Operator mode and JWTs](/guide/security/operator-mode).

### Deny lists

Deny lists keep some subjects on one side of the link:

```text
leafnodes {
  remotes: [
    {
      url: "nats://leaf:leafpw@hub.example.net:7422"
      account: APP
      deny_imports: [ "hub.internal.>" ]
      deny_exports: [ "site.local.>" ]
    }
  ]
}
```

## Leaf nodes over WebSocket

A leaf can reach a hub through its WebSocket port, which helps where only HTTP or HTTPS traffic may leave a site. The
hub needs both a `websocket` block and a leafnode port; the leafnode port enables leaf connections, even though they
arrive on the WebSocket port.

```text
# hub.conf
leafnodes {
  listen: 0.0.0.0:7422
}

websocket {
  listen: 0.0.0.0:8443
  tls {
    cert_file: "/etc/nats/ws-cert.pem"
    key_file:  "/etc/nats/ws-key.pem"
  }
}
```

```text
# leaf.conf
leafnodes {
  remotes: [
    { url: "wss://leaf:leafpw@hub.example.net:8443", account: APP, ws_compression: true }
  ]
}
```

The leaf asks for the path `/leafnode` (after any path in the URL). A remote's URLs must be all WebSocket URLs or none:
a mix is refused with `remote leaf node configuration cannot have a mix of websocket and non-websocket urls`. When
permessage-deflate is agreed, S2 compression is not used on top of it. See [WebSocket](/guide/websocket) for the
hub's WebSocket options.

## JetStream across a leaf link

Each side of a leaf link may run JetStream. Give each side its own domain:

```text
# hub.conf
jetstream { domain: hub }

# leaf.conf
jetstream { domain: spoke }
```

The servers then keep each side's JetStream API to itself, and a client reaches the other side's JetStream by naming
its domain. Extending the hub's JetStream over a leaf (both sides in one domain, sharing the system account) is not
supported. See [Domains](/guide/jetstream/domains).

## Leaf clusters and mixed topologies

Either side may be a cluster. A leaf cluster's servers each dial the hub; a hub cluster accepts leaf connections on
any member. Leaf nodes work between nats-ceesafe and nats-server in both directions, and with clusters of either
kind on either side.

## Things to know

- A hub cluster's servers pass each other's leafnode URLs along their routes, so a leaf that reaches one hub
  server learns the others' (`leafnode_urls`, in each INFO the hub sends as servers join and leave) and moves to
  one of them when its server goes. `no_advertise` keeps a server's URL out of this.
- Queue groups: a queue group with members on both sides is served on the publisher's side. Members across the link
  are used only when there is none locally.
- `/leafz` shows the leaf connections, on the hub and on the leaf.
