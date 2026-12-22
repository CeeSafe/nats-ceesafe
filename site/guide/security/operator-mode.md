# Operator mode and JWTs

In operator mode the server's configuration holds no users and no accounts. It holds the public identity of an
**operator**, and it trusts any account the operator has signed and any user such an account has signed. Accounts
and users are JSON Web Tokens (JWTs) signed with Ed25519 nkeys. You create and sign them with `nsc`, and you can
add, change and remove accounts on a running server without editing its configuration.

nats-ceesafe reads the same JWTs as nats-server and answers the same requests from `nsc`, so an existing `nsc`
setup can point at it unchanged, within the limits listed at the end of this page.

## The chain of trust

| Entity | Signed by | Holds |
|---|---|---|
| Operator | itself | its signing keys, the system account, an optional server version requirement |
| Account | the operator or one of its signing keys | limits, exports, imports, signing keys, revocations, default permissions |
| User | the account or one of its signing keys | permissions and limits, or nothing when a scoped signing key supplies them |

A user connects with its JWT and signs the nonce from the server's `INFO` with its private key. A `.creds` file,
as `nsc` writes it, holds both. The server checks, in order:

1. the user JWT decodes, is a user JWT, and is within its `nbf` and `exp` times;
2. its account is known, and the account JWT is valid, is not before its start time and has not expired;
3. the user was signed by the account's key, by one of its signing keys (the user JWT then names the account as
   `issuer_account`), or by a scoped signing key;
4. the user is not revoked by the account;
5. the connection comes from one of the user's source networks, at one of its times of day, through a trusted proxy
   if it requires one, and is of one of its allowed connection types (each only if the JWT names any);
6. the signature of the nonce is right, unless the user is a bearer token and the account allows bearer tokens.

Any failure is an `Authorization Violation`.

## A worked example with nsc

This sets up an operator, an account and a user with `nsc`, starts the server with a directory resolver, and pushes
the account to it.

### 1. Create the operator, an account and a user

```sh
nsc add operator --generate-signing-key --sys --name demo
nsc edit operator --account-jwt-server-url nats://127.0.0.1:4222
nsc add account app
nsc edit account app --js-enable 1      # optional: JetStream for the account
nsc add user --account app alice
```

`--sys` creates the system account `SYS` with a user `sys`. The account server URL is where `nsc push` and
`nsc pull` will connect.

### 2. Generate the server configuration

```sh
nsc generate config --nats-resolver --sys-account SYS > server.conf
```

The file holds the operator JWT, the system account's public key, a directory resolver and the system account's JWT
as a preload. Without the comments `nsc` adds, it looks like this (JWTs shortened):

```text
operator: eyJ0eXAiOiJKV1QiLCJhbGciOiJlZDI1NTE5LW5rZXkifQ.eyJqdGkiOi...
system_account: AB6RES7YGXMQW2RIM5TMGE4ZG3IOSKOGBFS3NK62AELNPTTKIWSTFAVP

resolver {
    type: full
    dir: './jwt'
    allow_delete: false
    interval: "2m"
    timeout: "1.9s"
}

resolver_preload: {
    AB6RES7YGXMQW2RIM5TMGE4ZG3IOSKOGBFS3NK62AELNPTTKIWSTFAVP: eyJ0eXAiOiJKV1QiLCJhbGciOiJlZDI1NTE5LW5rZXkifQ...
}
```

### 3. Start the server

```sh
nats-ceesafe -c server.conf -js
```

The resolver's directory, `./jwt` here, is created if it does not exist. The preloaded system account JWT is
written into it.

### 4. Push the accounts

```sh
nsc push --all
```

```text
[ OK ] push app to nats-server with nats account resolver:
       [ OK ] pushed "app" to nats-server NEWXOW36...: jwt updated
       [ OK ] pushed to a total of 1 nats-server
```

Each account JWT is now a file `<account public key>.jwt` in the directory, and the account is live.

### 5. Connect as the user

`nsc add user` printed the path of alice's `.creds` file. Use it:

```sh
nats --creds /path/to/creds/demo/app/alice.creds pub hello world
```

### 6. Change things while the server runs

```sh
nsc edit account app --conns 2 && nsc push -a app          # a new connection limit, in force at once
nsc revocations add-user --account app --name alice
nsc push -a app                                            # alice is now refused
nsc pull --all                                             # copy the server's JWTs back into nsc
```

To delete accounts from the server with `nsc push --prune`, set `allow_delete: true` in the resolver block first.

## Configuration

### operator

```text
operator: "/etc/nats/operator.jwt"      # a file holding the operator JWT
operator: eyJ0eXAiOiJKV1Qi...           # or the JWT itself
```

`operators`, `root_operators`, `root_operator`, `roots` and `root` are accepted as the key's name too. The value may
be a list of operators, files or JWTs:

```text
operators: ["/etc/nats/o1.jwt", "/etc/nats/o2.jwt"]
```

Each JWT must be a self-signed operator JWT. With several operators, accounts signed by any of them are trusted, each
by its own rules (its signing keys, its `strict_signing_key_usage`). Claims updates to a directory resolver are
checked against the first operator only, as nats-server checks them.

With an operator, the configuration may not define a list of users (`operators do not allow users to be configured
directly`) or accounts (`operators do not allow Accounts to be configured directly`), nor `trusted_keys`
(`conflicting options for 'TrustedKeys' and 'TrustedOperators'`). A single `user` and `password`, or a `token`, is
allowed, as nats-server allows it, but no one can log in with it.

At startup the server logs each operator, as nats-server does:

```text
[INF] Trusted Operators
[INF]   System  : ""
[INF]   Operator: "O"
[INF]   Issued  : 2026-12-14 00:05:06 +0300 +03
[INF]   Expires : Never
[WRN] Trusted Operators should utilize a System Account
```

The warning comes when no system account is named.

A reload cannot change the operators: `config reload not supported for TrustedOperators: old=[...], new=[...]`,
with each operator's claims as indented JSON, as nats-server prints them. The same operators in another order are
no change.

The operator JWT's settings that the server honours:

- **Signing keys.** Accounts signed by any of them are trusted.
- **`strict_signing_key_usage`.** Accounts must be signed by a signing key, not by the operator's own key, and the
  users of such an account must be signed by one of the account's signing keys, not by the account's own key.
- **`system_account`.** With one operator, used when the configuration does not name one; with several, only the
  configuration names it. When the configuration names one and an operator names one too, the configuration's must
  be one of the operators' (`system_account in config and operator JWT must be identical`).
- **`assert_server_version`.** The server refuses to start if it requires a later version than `2.16.0`, the
  NATS server version this server reports.

### system_account

The public key of the system account. A directory resolver requires one, from the configuration or the operator
JWT: its claims requests are answered in the system account. See
[Monitoring and the system account](/guide/running/monitoring).

Without one, there is no system account: as in nats-server, a `$SYS` account exists, but it is an ordinary account
that no one can join, and `/varz` shows no `system_account`. With a MEMORY resolver, the first reload deletes it
(`Reloaded: deleting account [removed]: "$SYS"`).

### The MEMORY resolver

```text
operator: "/etc/nats/operator.jwt"
system_account: AAFZUHBYJG2AE6QBWDTRCU6FI2IOYPWFA6UOKRR3YTCTUQJOE5Z4ZQ3F
resolver: MEMORY
resolver_preload: {
  AAFZUHBYJG2AE6QBWDTRCU6FI2IOYPWFA6UOKRR3YTCTUQJOE5Z4ZQ3F: eyJ0eXAiOiJKV1Qi...
  ADF3P53UTJLRNWISRYZ733UKNTTX2HQGQCOG6PQTTZCT2JG3NDJEFDIU: eyJ0eXAiOiJKV1Qi...
}
```

The accounts are the ones in `resolver_preload`, each keyed by its public key. As on nats-server, an account's new JWT
sent to `$SYS.REQ.ACCOUNT.<key>.CLAIMS.UPDATE` (or published on `$SYS.ACCOUNT.<key>.CLAIMS.UPDATE`) is put in force
when the account is loaded: the system account, an account a client or leaf node has logged in to, and the accounts
they import from. The answer is `jwt updated`; for any other account it is `jwt update skipped`, and the account keeps
its preload. An update lasts until the next reload, which starts from `resolver_preload` again. The other claims
requests (`$SYS.REQ.CLAIMS.UPDATE`, `LOOKUP`, `LIST`, `DELETE`, `PACK`) are not answered with a MEMORY resolver, on
either server. An account JWT that does not decode, or uses a
feature this server does not have, stops the server at startup. One that the operator did not sign is kept, as
nats-server keeps it, but its users cannot log in; as the system account it stops the server
(`error resolving system account: account validation failed`).

`resolver: MEM` works too; any value containing `mem`, in any case, selects this resolver.

### The directory resolver

```text
resolver {
  type: full
  dir: "/data/jwt"
  allow_delete: true
  hard_delete: false
  limit: 10000
  timeout: "1.9s"
}
```

| Key | Meaning |
|---|---|
| `type` | `full`. (`mem` or `memory` here selects the MEMORY resolver; `cache` is refused.) |
| `dir` | where account JWTs are kept, one `<key>.jwt` file each. Required; created with its parents if missing. |
| `allow_delete` | lets the operator delete accounts with a claims delete request (`nsc push --prune`). Default `false`. |
| `hard_delete` | with `allow_delete`, removes deleted JWTs outright. Without it, a deleted account leaves a `<key>.jwt.deleted` tombstone, which stops the same JWT being pushed again. Setting it without `allow_delete` is refused. |
| `limit` | the most JWT files the directory may hold; an update that would add one more is refused with `jwt store is full` |
| `timeout` | how long a login for an unknown account waits before it is refused; default `1.9s` |
| `interval` | accepted, but there is no periodic exchange of JWTs between servers |

`ttl` is refused (`FULL does not accept ttl`). The keys are read in lower case only.

At startup, each `resolver_preload` JWT is written into the directory unless the file there is newer, then every
`.jwt` file in the directory is loaded. A file that does not decode, is not trusted, or uses a feature this server
does not have, gives an account that no one can log in to; the server still starts.
A configuration reload (SIGHUP) reads the directory again: it takes new files, and changed files of accounts that no
connection has used yet. An account in use keeps its JWT until a claims update changes it, as on nats-server.
The start then logs `Managing all jwt in exclusive directory <path>`, with the directory's absolute path.

An account the directory does not hold is not fetched from other servers. A user of such an account is refused
after the resolver's `timeout`.

## Trusted keys

`trusted_keys` (or `trusted`) names operator public keys, one or a list, instead of an operator JWT:

```text
trusted_keys: ["OBD5B3R6G3RD2TMWVKGNALPPGCJFXH7HDY7BSSZX2HCM2UGEPBBNWGPZ"]
system_account: AD2BMC65Y6GSRFP635T74WZUYDLUGY4VIV2V3Z4PDIBV5J56DIQG52LD
resolver: MEMORY
resolver_preload: { ... }
```

The server then runs as with an operator, and the same way as nats-server:

- **Accounts** signed by any of the keys are trusted. A key that is not a public operator key stops the server
  (`trust key "..." required to be a valid public operator nkey`).
- **Every client needs a user JWT.** Users, passwords and tokens in the configuration are not checked against
  operator rules, but no one can log in with them. `accounts` in the configuration beside the keys are not supported
  yet and stop the server: `trusted_keys with accounts in the configuration is not supported yet`.
- **There is no operator JWT,** so there are no `Trusted Operators` lines, no system account unless
  `system_account` names one, and no server version check.
- **The resolver** is MEMORY, or none (then no account can be found). A directory resolver cannot start without an
  operator: `[FTL] Could not start resolver: no operator key found`.
- **A reload** cannot change the keys (`config reload not supported for TrustedKeys: old=[...], new=[...]`); the
  same keys in another order are no change.

## Claims requests at runtime

With a directory resolver, the server answers these requests in the system account:

| Subject | What it does |
|---|---|
| `$SYS.REQ.CLAIMS.UPDATE` | stores an account JWT, for any account (`nsc push`) |
| `$SYS.REQ.ACCOUNT.<key>.CLAIMS.UPDATE` | stores the JWT of account `<key>` |
| `$SYS.ACCOUNT.<key>.CLAIMS.UPDATE` | the same, as a plain publish |
| `$SYS.REQ.ACCOUNT.<key>.CLAIMS.LOOKUP` | returns the stored JWT of account `<key>` |
| `$SYS.REQ.CLAIMS.LIST` | lists the stored account keys |
| `$SYS.REQ.CLAIMS.PACK` | returns every stored JWT (`nsc pull`) |
| `$SYS.REQ.CLAIMS.DELETE` | deletes accounts; needs `allow_delete` and a request signed by the operator (`nsc push --prune`) |

An update is checked the way nats-server checks it. It must be a valid account JWT, signed by the operator or one of
its signing keys (only a signing key under `strict_signing_key_usage`), for the account named in the subject. A
JWT issued before the stored one does not replace it, unless the stored one no longer passes these checks, and a
tombstone blocks a JWT issued before the delete. To go back to an older state of an account, sign it again. Releases
before 1.0.9 took older JWTs, and JWTs no trusted key signed. The answer says
`jwt updated`, or why not. The system account itself cannot be deleted.

### What an update does to connected clients

When an account's JWT changes, its connected clients are checked again:

- a user that is now revoked gets `-ERR 'User Authentication Revoked'` and is closed;
- a bearer-token user, when the account now disallows bearer tokens, gets `-ERR 'Authorization Violation'` and is
  closed;
- a user whose signing key was removed from the account, or whose scoped signing key's template changed, is closed;
- clients over a lowered connection limit get `-ERR 'maximum account active connections exceeded'` and are closed;
- the account's imports and exports, and the JetStream limits from the JWT, take effect at once.

A connected client's payload and subscription limits, and a changed account expiry, stay as they were when the
client connected. They apply to the client's next connection.

## Account JWTs

What the server reads from an account JWT:

- **Signing keys**, plain or scoped (see [below](#scoped-signing-keys)).
- **Revocations**: a user key, or `*` for every user, revoked for JWTs issued at or before a time.
- **Limits**: `conn` (connections), `subs` (subscriptions per connection), `payload` (largest message),
  `disallow_bearer`, the counts of `imports` and `exports` and whether exports may use `wildcards`, and the JetStream
  limits (`mem_storage`, `disk_storage`, `streams`, `consumer`, `max_ack_pending`, and per-replica tiers). A missing
  `conn` is read as zero connections, as nats-server reads it.
- **Default permissions**, for users that have none of their own.
- **Subject mappings**, as in the [`mappings`](/reference/configuration#mappings) block: each source with its
  weighted destinations (a weight left out is 100) and their clusters. A JWT whose mappings break jwt's rules (a
  subject that is not one, or weights over 100) makes the account unusable. A claims update whose destination does
  not compile is answered with `jwt validation failed` and logged, and the account keeps its mappings; in a
  MEMORY resolver's JWT, such a mapping is logged (`Error adding subject mapping ...`) and left out. A claims update
  replaces the account's mappings.
- **Exports and imports**, public or private. A private export is imported with an activation token, which must be
  signed by the exporting account (or one of its signing keys), be within its times and not be revoked by the export.
  `account_token_position` is honoured in JWT exports. An import that is not authorized, or whose subjects do not
  fit, is left out, and the rest of the account works.
- **Tags** and the account's name, for scoped signing key templates.

An import's local subject may name the subject's wildcards with `$n` references, as in a configuration file. Exports
and imports may use the [account functions](./accounts#imports), `{{account-hash()}}` and `{{account-hash-import()}}`;
one with a function that has no value there is logged and left out.

## Auth callout

An account whose JWT has external authorization (`nats.authorization`; `nsc edit authcallout`) hands the logins of its
users to a service of your own, as a configured [auth callout](/guide/security/authentication#auth-callout) does. The
service is in that account, logs in as one of its `auth_users` (named by their public keys), and answers the requests
on `$SYS.REQ.USER.AUTH`. A system account is needed.

A client gives a user JWT of that account, which need not hold any rights: usually one bearer token, the sentinel, that
all clients share, beside a user name, password or token for the service to check. `default_sentinel: <JWT>` in the
configuration file is used for a client that gives no user JWT; it must be a bearer token, or a user of a scoped signing
key.

- **The request** is signed by the server and addressed to the account. Its `client_info` has the name and the tags of
  the sentinel.
- **The answer** is signed by the account or one of its signing keys. Its user JWT is signed by the account the client
  goes into, or by one of that account's signing keys with `issuer_account` set; a scoped signing key's role gives the
  permissions and limits. The client may go into the callout's own account, and into those `allowed_accounts` names
  (`*`: any).
- The sentinel's expiry still counts: the connection ends at the earlier of its expiry and the user's.
- With an `xkey` in the JWT, requests and answers are encrypted, and the answer's signer is not checked.
- The sentinel's login counts against the `conn` limit of its account: when that account is full, the client is refused
  before the service is asked.
- A sentinel whose login fails (a missing signature where it is no bearer token, a revoked user, the wrong network) is
  refused when the authorization time is over, as nats-server does; a leaf node is refused at once.
- After a claims update, a client the callout let in is closed when its account revokes its user, or drops or changes
  the signing key that signed it.
- A configuration reload closes the clients the callout let in, as in nats-server, since they have no user JWT to log in
  with again. With a `default_sentinel` they stay, with the rights they have.

## User JWTs

What the server reads from a user JWT:

- **Permissions**: `pub` and `sub` allow and deny lists, and `resp` (allow responses, with a maximum and a time to
  live). Without them, the account's default permissions apply. See [Authorization](/guide/security/authorization).
- **Limits**: `subs` and `payload`. The lower of the user's and the account's limit applies.
- **`bearer_token`**: no nonce signature needed, unless the account disallows bearer tokens.
- **`exp`**: the connection is closed at the user's or the account's expiry, with `-ERR 'User Authentication
  Expired'` or `-ERR 'Account Authentication Expired'`.
- **`src`**: the networks (CIDR) the user may connect from. Another address is refused, with `Bad src Ip <address>` in
  the log.
- **`times`** and **`times_location`**: the windows of the day the user may connect in, in that time zone (the
  server's own without one). Outside them it is refused, with `Outside connect times` in the log; a connection made
  inside one is closed when the window ends, with `-ERR 'User Authentication Expired'`. Zones are read from the
  system's time zone files, so a minimal container image needs them (`tzdata`).
- **`allowed_connection_types`**: `STANDARD`, `WEBSOCKET`, `MQTT`, `MQTT_WS`, `LEAFNODE` and `LEAFNODE_WS`. A list that
  leaves out the connection's type refuses it. See
  [Connection types](/guide/security/authentication#connection-types).

An MQTT client sends its user JWT as the password. These checks, the expiry and the `subs` and `payload` limits apply
to leaf nodes as to clients. A user JWT with `proxy_required` logs in only through a
[trusted proxy](/guide/security/authentication#trusted-proxies).

The account's `leaf` limit caps the leaf nodes that log in to the account. A leaf over it is refused with
`-ERR 'maximum account active connections exceeded'`, and the server logs that line as an error, as nats-server does.
Lowering the limit refuses new leafs only; leafs already connected stay, as on nats-server. This server counts its
own leafs; nats-server also counts the account's leafs on other servers of its cluster. The user `data` limit is
not read, by nats-server either.

## Scoped signing keys

A scoped signing key carries a template, and every user it signs gets the template's permissions and limits instead
of its own. The user JWT must set no permissions or limits of its own, or it is refused.

The template's subjects may contain functions, filled in from the user and its account:

| Function | Value |
|---|---|
| `{{name()}}` | the user's name |
| `{{subject()}}` | the user's public key |
| `{{account-name()}}` | the account's name |
| `{{account-subject()}}` | the account's public key |
| `{{tag(x)}}` | the value of the user's tag `x:value`; one subject per matching tag |
| `{{account-tag(x)}}` | the same, from the account's tags |

An unknown function refuses the user. In a deny list, a subject that cannot be filled in (for example, a tag the user
does not have) refuses the user. In an allow list, it is left out, and an allow list left empty allows nothing.

With `nsc`, continuing the example above:

```sh
nsc edit account app --sk generate                  # prints the new signing key, A...
nsc edit signing-key --account app --sk <signing key> --role team \
    --allow-pub "team.{{tag(team)}}.>" --allow-sub "team.{{tag(team)}}.>"
nsc add user --account app --name bob --private-key <signing key> --tag team:blue
nsc push -a app
```

Bob may then publish to `team.blue.x`, and a publish to `team.red.x` gets a permissions violation.

## Not supported yet

| Item | What happens |
|---|---|
| `resolver: URL(...)` | refused at startup: `the URL account resolver is not supported yet` |
| `resolver { type: cache }` | refused at startup: `the CACHE account resolver is not supported yet` |
| fetching unknown accounts from other servers, periodic resolver sync | not done |
| imports chained beyond one hop | not followed |

See [Not supported yet](/reference/not-supported) for the whole list.
