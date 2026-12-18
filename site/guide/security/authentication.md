# Authentication

Authentication decides whether a connection is let in, and as which user. This page covers the methods set in the
configuration file and on the command line. Operator mode, where users are JWTs, has its own page:
[Operator mode and JWTs](/guide/security/operator-mode).

## How a client logs in

1. The client opens a TCP connection. The server sends `INFO`. When authentication is required, `INFO` carries
   `"auth_required":true`, and a `nonce` when nkey or JWT users are possible.
2. The client sends `CONNECT` with its credentials: `user` and `pass`, `auth_token`, `nkey` and `sig`, or `jwt`
   and `sig`.
3. If the credentials match, the session goes on. If not, the server sends `-ERR 'Authorization Violation'` and
   closes the connection.

A failed login is logged as nats-server logs it, for example `[ERR] 127.0.0.1:52144 - cid:5 - authentication error - User "bob"`.
With `debug` on (`-D`), the close is logged as `Client connection closed: Authentication Failure`; with `trace` on
(`-V`), the `-ERR` line is traced as well.

## Token

A token is one shared secret. Any client that presents it is let in with no restrictions.

```text
authorization {
  token: "s3cr3t-t0ken"
}
```

The same from the command line:

```sh
nats-ceesafe --auth s3cr3t-t0ken
```

Most clients send a token given as the user part of the URL, for example `nats://s3cr3t-t0ken@127.0.0.1:4222`.

The token can be stored as a bcrypt hash instead of plain text (see [bcrypt](#bcrypt-hashed-secrets) below).

A token cannot be combined with a `users` list: the server refuses to start with
`Can not have a token and a users array`.

## A single user and password

```text
authorization {
  user: app
  password: "a-long-password"
}
```

Or on the command line:

```sh
nats-ceesafe --user app --pass a-long-password
```

`username` is accepted for `user`, and `pass` for `password`. A single user cannot be combined with a `users` list
(`Can not have a single user/pass and a users array`).

Command-line flags are applied after the configuration file, so `--user`, `--pass` and `--auth` override the file.

## A list of users

A `users` list gives each application its own name, password and [permissions](/guide/security/authorization):

```text
authorization {
  users: [
    { user: orders,  password: "pw-orders",  permissions: { publish: "orders.>", subscribe: "_INBOX.>" } }
    { user: billing, password: "pw-billing" }
  ]
}
```

Each entry takes `user` (or `username`), `password` (or `pass`), `permissions` (or `permission`), `nkey` and
`allowed_connection_types` (see below) and `proxy_required` (see [Trusted proxies](#trusted-proxies)); any other
key is an unknown field.

### Connection types

`allowed_connection_types` (or its aliases `connection_types` and `clients`) limits the connections a user may log
in on. It is one type or a list of them, in any case:

| Type | The connection |
|---|---|
| `STANDARD` | a NATS client on the client port |
| `WEBSOCKET` | a NATS client on the WebSocket port |
| `MQTT` | an MQTT client on the MQTT port |
| `MQTT_WS` | an MQTT client over WebSocket |
| `LEAFNODE` | a leaf node that logs in as this user on the leaf node port |
| `LEAFNODE_WS` | the same, over WebSocket |
| `IN_PROCESS` | accepted, as nats-server does; this server has no in-process connections |

```text
authorization {
  users: [
    { user: browser, password: "pw", allowed_connection_types: [WEBSOCKET] }
    { user: sensors, password: "pw", allowed_connection_types: [MQTT, MQTT_WS] }
  ]
}
```

- A user without the list may log in on any connection.
- A login on another kind of connection is refused as an authorization violation (`authentication error - User
  "browser"`), as a wrong password is. The same applies to the `no_auth_user` and on a reload, which closes the
  clients whose user no longer allows their connection.
- A type nats-server does not know stops the start: `invalid connection types ["FOO"]`.
- The users of `leafnodes { authorization { users } }` are not checked against types, as in nats-server.

User names must be unique across the whole configuration, including the users of every account
(`Duplicate user "orders" detected`).

Users listed under `authorization` belong to the global account `$G`. Users can also be listed inside an account;
see [Accounts](/guide/security/accounts).

## bcrypt-hashed secrets

A password or a token may be written as a bcrypt hash. The server recognises a hash by its prefix: `$2a$`, `$2b$`,
`$2x$` or `$2y$` followed by a two-digit cost and `$`. Anything else is compared as plain text, in constant time.

You can make a hash with the `nats` CLI:

```sh
nats server passwd -p 'a-long-password'
```

```text
authorization {
  users: [
    { user: billing, password: "$2a$11$tY5Ex0To/scfUfVLYrVmY.8j54E4sySBV7WL9dpm6SqoQSEQJ6w9i" }
  ]
}
```

Quote the hash: it contains `$` characters. Checking a bcrypt hash takes time by design (2<sup>cost</sup> rounds),
and the server does it off the thread that serves connections.

## NKeys

An nkey user is identified by an Ed25519 public key instead of a name. The client proves it holds the private key
(the seed) by signing the nonce from `INFO`. The seed never leaves the client, and the server stores only public
keys.

Make a key pair with `nsc`:

```sh
nsc generate nkey --user
```

The first line is the seed (starting `SU`), the second the public key (starting `U`). Put the public key in the
configuration:

```text
authorization {
  users: [
    { nkey: UBE3MKEGLAXUVX56ZRX7EGT3NDX6JN4DHHHB3OIGSWDMH7ULXOXZVVGF }
    { nkey: UDT7CYVBBPWFLGX6UGK6JXHIJNUVNDK5FSYJMPVUI3AGQXRLC7ZPBK2G, permissions: { publish: "x", subscribe: "x" } }
    { user: plain, password: p }
  ]
}
```

And give the client the seed, for example `nats --nkey user.nk pub a hello`, where `user.nk` holds the seed.

Rules for nkey entries:

- The key must be a valid user public key (`Not a valid public nkey for a user`).
- An nkey entry takes no `user` or `password` (`Nkey users do not take usernames or passwords`).
- nkey users and password users can be mixed in one list. A client that sends an nkey must match one of the nkey
  users and sign the nonce; a client that sends no nkey is checked against the password users.
- There is no separate `authorization { nkeys: [...] }` list, as in nats-server: the server stops with
  `unknown field "nkeys"`. List nkey users in `users`.

## The anonymous user: no_auth_user

`no_auth_user` names a user that a client becomes when it sends no credentials at all. Clients that do send
credentials are checked as usual.

```text
no_auth_user: guest
authorization {
  users: [
    { user: guest, password: "unused", permissions: { publish: "public.>", subscribe: "public.>" } }
    { user: admin, password: "pw-admin" }
  ]
}
```

- The named user must exist, as a user name or an nkey, in `authorization` or in an account. Otherwise the server
  refuses to start: `no_auth_user: "guest" not present as user or nkey in authorization block or account configuration`.
- With a `no_auth_user`, the first `INFO` leaves out `auth_required`, so that clients connect without asking for
  credentials. `CONNECT` is still checked.
- The `no_auth_user` may be an nkey user. The anonymous client then gets that user without signing anything.
- A client may then start without a `CONNECT`, as `telnet` does: its first `PING` or `PUB` logs it in as the
  `no_auth_user`, with nats-server's default options (verbose and pedantic on). This needs a user name (not an nkey)
  whose [connection types](#connection-types) allow the connection.
- As in nats-server, a `no_auth_user` whose password is a bcrypt hash does not work: the server compares the stored
  hash with itself, which fails, and the client is refused. Give the anonymous user a plain password.

The WebSocket and MQTT blocks take their own `no_auth_user`, checked the same way.

## Auth callout

An auth callout hands the login decision to a service of your own. The service subscribes to
`$SYS.REQ.USER.AUTH`. For each client that connects, the server sends it a request JWT, signed with the server's
nkey, that carries the client's `CONNECT` and connection details. The service answers with an authorization
response JWT, signed by the callout's issuer account key. The response holds either a user JWT, whose audience
names the account the client goes into and whose permissions and limits apply, or an error.

```text
authorization {
  users: [ { user: auth, password: "pw-auth" } ]
  auth_callout {
    issuer: ADDG64Y6HYTNGW4BQ72GSXAVJ53TJFD6FPJE6E5ZSKF5URDMRFJCBAJV
    auth_users: [ auth ]
    # account: AUTH              # the account the service is in (default $G)
    # allowed_accounts: [ A, B ] # the accounts the service may place users in
    # xkey: X...                 # the service's curve key: requests and answers are encrypted
  }
}
```

- `issuer` (an account public key) and `auth_users` are required. `auth_hook` is another name for `auth_callout`,
  `acc` for `account` and `users` for `auth_users`.
- The users named in `auth_users` log in with their own credentials and never go to the callout: they are the
  service's own connections. Every other client goes to the callout, even one that the configuration would accept.
- The service has the authorization timeout (`authorization { timeout }`, 2 seconds by default) to answer. Without
  an answer, the client is refused.
- With `xkey`, the server seals each request for that key with its own curve key, the `xkey` in its `INFO`, and
  names its key in the request's `Nats-Server-Xkey` header. The service may seal its answer the same way.
- The user JWT's `src` (source networks), `times` with `times_location`, and allowed connection types are checked
  against the connection, as in [operator mode](/guide/security/operator-mode).
- An MQTT client whose password is a user JWT goes to the service with it as the request's `connect_opts.jwt`.
- A leaf node that logs in as one of the server's users goes to the callout too, unless it is one of the `auth_users`.
  `allowed_accounts` does not count for leaf nodes, as in nats-server. The request's `client_info` has the kind
  `Leafnode`. The service then has the leaf node's login time as well (`leafnodes { authorization { timeout } }`, 2
  seconds by default). The users of `leafnodes { authorization }` never go to the callout.
- With an `operator`, an `auth_callout` block is an error, as in nats-server: an account's JWT configures its callout
  ([Operator mode](/guide/security/operator-mode#auth-callout)). With `trusted` or `trusted_keys` alone it is not
  supported yet.
- A reload cannot change `auth_callout`. A reload that changes the users, the single user, the token,
  `no_auth_user` or the server's tags closes the clients the callout authorized, so that they log in again.

## Certificate users (verify_and_map)

With `verify_and_map: true` in the client `tls` block, a client's TLS certificate names its user, and every client
must present one (it implies `verify`):

```text
tls {
  cert_file: "/etc/nats/server-cert.pem"
  key_file:  "/etc/nats/server-key.pem"
  ca_file:   "/etc/nats/ca.pem"
  verify_and_map: true
}
authorization {
  users: [
    { user: "alice@example.com" }
    { user: "app.example.com", permissions: { publish: "app.>" } }
    { user: "CN=dnuser,OU=nats,O=Synadia,DC=example,DC=org" }
  ]
}
```

The server looks the user up as nats-server does, and takes the first that matches:

1. the certificate's email names, then its DNS names, then its URIs (from `subjectAltName`), each as a user name;
2. its subject as a distinguished name, equal to a user name read as one (attribute types in any case), then with the
   same RDNs in another order (only CN, SERIALNUMBER, C, L, ST, STREET, O, OU, POSTALCODE and DC can be read);
3. its subject written as Go writes it (`CN=plain,O=Acme,C=US`: the most specific first, CN, OU and O before C,
   other attributes left out), followed by its domain components (`,DC=example,DC=org`);
4. that text without them.

The user's password, if it has one, must still be sent. A certificate that names no user is refused; the server
does not fall back to the name in `CONNECT`, and `no_auth_user` does not apply. A user named in `CONNECT` gives way to
the certificate's, with the warning `User "…" found in connect proto, but user required from cert`. Each step is
logged at debug level (`Using SAN found in cert for auth ["app.example.com"]`, `User in cert ["…"], not found`).

Users without a password that the client listener can map are certificate users: on other listeners (WebSocket,
MQTT, a leaf node using the client users) they are refused (`User "…" requires a client certificate` at debug
level), and they do not count for the plaintext password warning. Nkey users and JWTs log in as before. A reload maps
each client's certificate again with the new users.

## Trusted proxies

A proxy in front of the server can vouch for the clients it forwards. The server lists the proxies it trusts by
their public nkeys:

```text
proxies {
  trusted: [
    { key: NAMEOTVYQZPDWM6KBDNHK2XLQFBPM5ZPXUI6YTBHNDH4ZIUZKONC5PSO }
  ]
}
authorization {
  users: [ { user: app, password: "s3cret", proxy_required: true } ]
}
```

With a `proxies` block, every client's INFO carries a nonce. A proxy signs it with its seed and puts the signature in
the client's `CONNECT` as `proxy_sig` (base64, URL alphabet, no padding). The server then checks it:

- A `proxy_sig` that no trusted key signed, or that is not base64, is refused before anything else, with or without
  authorization: the server logs `proxy is not trusted` at debug level, and the client gets
  `-ERR 'Authorization Violation'` and is closed as `Proxy Not Trusted`.
- A user with `proxy_required: true` logs in only with a good `proxy_sig`. Without one, the server logs
  `proxy connection required` at debug level and the client is closed as `Proxy Required`. `proxy_required` works on
  users, nkey users, the single user or token of `authorization`, leaf node users (`leafnodes { authorization }`, on
  a user or the whole block), user JWTs in operator mode, and users that an auth callout admits.
- A client that came through a trusted proxy shows its key in `/connz` as `proxy: { key }`, and `/varz` lists the
  trusted keys under `proxies`.

A reload can change the list. Clients of a key that was removed are closed as `Proxy Not Trusted`, and the server logs
`Reloaded: proxies trusted keys ["…"] were removed` (and `were added` for new keys).

## Authorization timeout

A client must finish its `CONNECT` within the authorization timeout, or it gets `-ERR 'Authentication Timeout'` and
is closed.

```text
authorization {
  timeout: 1.5        # seconds; an integer or a decimal
  users: [ ... ]
}
```

The default is 2 seconds. When client TLS is on and `timeout` is not set, it is the TLS handshake timeout plus one
second (3 seconds with the default TLS timeout). The timeout applies only when authentication is required.

## Other listeners

The client port is not the only way in. Each of the other listeners has its own credentials:

| Listener | Block | What it takes |
|---|---|---|
| Routes | `cluster { authorization { ... } }` | one `user` and `password`; `timeout` is how long an accepted route has to send its `CONNECT` when a user is set, and is shown in `/varz`; `permissions` set the route permissions (deprecated). Tokens, user lists and callouts are refused. |
| Gateways | `gateway { authorization { ... } }` | one `user` and `password`; `timeout` is how long an accepted gateway has to send its `CONNECT`, with or without a user, and is shown in `/varz`. Tokens, user lists and callouts are refused. |
| Leaf nodes | `leafnodes { authorization { ... } }` | a `user`, `password` and `account`, an `nkey` and `account`, or a `users` list with an `account` each. |
| WebSocket | `websocket { authorization { ... } }` | `user`, `password`, `token` and `timeout`; also `no_auth_user` and the `jwt_cookie`, `user_cookie`, `pass_cookie` and `token_cookie` keys of the `websocket` block |
| MQTT | `mqtt { authorization { ... } }` | `user`, `password`, `token` and `timeout`; also `no_auth_user` |

A WebSocket or MQTT block without its own `authorization` uses the server's users. When the server has a `users`
list, an MQTT `user` or `token` of its own is refused at startup. See
[Clusters](/guide/clustering/routes), [Gateways](/guide/clustering/gateways), [Leaf nodes](/guide/clustering/leaf-nodes),
[WebSocket](/guide/websocket) and [MQTT](/guide/mqtt).

## Not supported yet

These are refused at startup, with an error that names them:

| Option | Error |
|---|---|
| `authorization { auth_callout { ... } }` with `trusted` or `trusted_keys` | `auth_callout with trusted_keys is not supported yet` |
| `verify_and_map` in a `tls` block other than the client one | `tls 'verify_and_map' is not supported yet` |

For the complete list, see [Not supported yet](/reference/not-supported).
