# Security model

A NATS server has to answer three questions about every connection: who is this, what may it do, and which other
clients can it see. nats-ceesafe answers them the way nats-server does, with the same configuration keys and the
same JWTs, so that a client or an `nsc` setup made for nats-server works unchanged. This page explains how the parts
fit together. The pages under **Security** give the details and the configuration.

## Open by default

With no `authorization` block, no `accounts` block, no `--user`, `--pass` or `--auth` flag and no `operator`, the
server lets every client in, and every client may publish and subscribe to any subject. That suits a laptop and a
test rig. Anything else should turn on authentication and, usually, TLS.

## Authentication: who is connecting

A client proves who it is in its `CONNECT` message, the first thing it sends after the server's `INFO`. The server
supports these ways of proving it:

| Method | What the client sends | Configured with |
|---|---|---|
| Token | a shared secret | `authorization { token }` or `--auth` |
| User and password | a name and a password (the server may hold a bcrypt hash) | `authorization { user, password }`, a `users` list, or `--user` and `--pass` |
| NKey | an Ed25519 public key and its signature of a nonce from `INFO` | `nkey` entries in a `users` list |
| JWT | a user JWT and its signature of the nonce | operator mode |

A client that fails gets `-ERR 'Authorization Violation'` and is disconnected. A client that sends no `CONNECT` in
time gets `-ERR 'Authentication Timeout'`. With `no_auth_user`, a client that sends no credentials is treated as a
named user, so that you can keep a single anonymous identity with limited rights.

See [Authentication](/guide/security/authentication).

## Authorization: what a user may do

Each user can carry `permissions`: an allow list and a deny list for publishing, and another pair for
subscribing. Subjects in the lists may use the `*` and `>` wildcards, and a subscribe entry may name a queue group.
A user without permissions of its own gets the `default_permissions`, if there are any. `allow_responses` lets a
service reply to the requests it receives without being allowed to publish anywhere else.

A refused publish or subscribe gets `-ERR 'Permissions Violation ...'`, and the connection stays open.

See [Authorization](/guide/security/authorization).

## Accounts: isolation

An account is a separate subject space. Two clients in different accounts can both use the subject `orders.new`
and never see each other's messages. Every user belongs to exactly one account. Users configured outside any
account belong to the global account, `$G`.

Accounts share on purpose, through **exports** and **imports**:

- A **stream export** lets other accounts receive messages published on some subjects.
- A **service export** lets other accounts send requests to subjects and get the replies back.

An export can be public, or limited to named accounts. The importing account chooses where the shared subjects
appear in its own subject space, with a `prefix` or a `to` subject.

The **system account** (`$SYS` unless you name another) is where the server publishes its own events and answers
monitoring requests such as `$SYS.REQ.SERVER.PING`. Every other account automatically imports a few of its services,
for example `$SYS.REQ.USER.INFO`.

See [Accounts](/guide/security/accounts).

## Operator mode: decentralised security with JWTs

In the modes above, every user lives in the server's configuration file. Operator mode moves them out:

- An **operator** key is the root of trust. The server is configured with the operator's JWT.
- The operator (or one of its signing keys) signs an **account** JWT for each account. Account JWTs hold the
  account's limits, exports, imports and signing keys.
- An account (or one of its signing keys) signs a **user** JWT for each user. User JWTs hold the user's
  permissions and limits. The server never needs to see a list of users.

A user connects with its JWT and proves it holds the matching private key by signing the server's nonce. The
server checks the chain of signatures back to the operator. The usual tool for this is `nsc`, which creates the
keys and JWTs and can push account JWTs to a running server.

See [Operator mode and JWTs](/guide/security/operator-mode).

## TLS: protecting the connection

TLS encrypts traffic and lets the server prove its identity to clients. With `verify`, clients must present a
certificate too. TLS can be set separately for client connections, routes, gateways, leaf nodes, WebSocket and MQTT.
TLS client certificates are not yet mapped to users (`verify_and_map` is refused), so a client with a certificate
still authenticates by one of the methods above.

See [TLS](/guide/security/tls).

## How the pieces combine

| You want | Use |
|---|---|
| One shared secret for a private network | a token |
| A handful of known applications | a `users` list with passwords (bcrypt hashed) or nkeys, and permissions |
| Several teams or tenants on one server | `accounts`, each with its users, sharing through exports and imports |
| Users managed outside the server, or many servers with one source of truth | operator mode with `nsc` and the directory resolver |
| Traffic that crosses an untrusted network | TLS, on every listener it crosses |

## What is refused

Some security features of nats-server are not in nats-ceesafe yet: auth callout, subject mappings in account JWTs, TLS certificate
identities, users restricted by source network or time of day, and a few others. When the configuration file asks
for one of them, the server refuses to start and names the option. A user JWT that carries such a restriction is
refused at login. The full list is in [Not supported yet](/reference/not-supported).
