# Authorization

Authorization decides what an authenticated user may do: which subjects it may publish to and which it may
subscribe to. It is set with a `permissions` block on a user, or with `default_permissions` for users that have none
of their own. In operator mode, the same rules come from the user's JWT; see
[Operator mode and JWTs](/guide/security/operator-mode).

## A permissions block

```text
authorization {
  users: [
    {
      user: orders
      password: "pw-orders"
      permissions: {
        publish:   { allow: ["orders.>"], deny: ["orders.internal.>"] }
        subscribe: { allow: ["orders.*", "_INBOX.>"] }
      }
    }
  ]
}
```

A `permissions` block takes three keys:

| Key | Aliases | Controls |
|---|---|---|
| `publish` | `pub`, `import` | subjects the user may publish to |
| `subscribe` | `sub`, `export` | subjects the user may subscribe to |
| `allow_responses` | `publish_allow_responses` | replies to requests the user received; see [below](#allow-responses) |

Any other key is refused at startup (`Unknown field "..." parsing permissions`).

`publish` and `subscribe` each take one of three forms:

```text
publish: "orders.>"                                  # one subject: the allow list
publish: ["orders.>", "audit.orders"]                # a list: the allow list
publish: { allow: ["orders.>"], deny: ["orders.x"] } # an allow list and a deny list
```

Inside the map form only `allow` and `deny` are accepted. Each subject is checked when the configuration is read; an
invalid one stops the server (`subject "a..b" is not a valid subject`).

## How the lists are applied

- **No allow list** means everything is allowed, subject to the deny list.
- **An empty allow list** (`allow: []`) means nothing is allowed.
- **A subject is allowed** when it matches an allow entry and no deny entry. Deny always wins.
- **Wildcards** work as in subscriptions: `*` matches one token, `>` matches one or more tokens at the end.

For subscriptions the server compares the subscription's subject with the entries, not single messages:

- A subscription is allowed when everything it could match is covered by an allow entry. `orders.*` is allowed by an
  allow entry `orders.>`, but `>` is not.
- A subscription that is equal to, or inside, a deny entry is refused.
- A wildcard subscription that only overlaps a deny entry is allowed, but messages on the denied subjects are not
  delivered to it. This holds for MQTT clients too, with their retained messages, and for leaf nodes.
  A user with `subscribe: { allow: ">", deny: "a.secret" }` may subscribe to `a.*` and receives `a.open`, but never
  `a.secret`. Releases before 1.0.12 deliver some of these messages: [upgrade](/reference/releases) if you use deny
  lists.

## Queue groups

A subscribe entry may name a queue group after the subject, separated by a space. Such an entry allows that subject
only in that queue group:

```text
permissions: {
  subscribe: ["work q1", "events"]
}
```

With this, the user may subscribe to `work` only in queue group `q1`, and to `events` in any group or none. A plain
subscription to `work`, or one in queue group `q2`, is refused. The queue group's name may have wildcards: `work v1.*`.
In a `deny` list, such an entry denies the subject to that queue group only. Queue entries are accepted only in `subscribe`; in
`publish` the entry is refused as an invalid subject.

## allow_responses

A service usually needs to reply to requests, and the reply subjects are random `_INBOX` subjects that cannot be
listed in advance. `allow_responses` lets a user publish to the reply subject of a message it has received:

```text
{ user: svc, password: s, permissions: { subscribe: "requests.>", allow_responses: true } }
```

- `true` allows one reply per request, within 2 minutes of receiving it.
- A map sets the limits: `allow_responses: { max: 5, expires: "1m" }`. `max` (also `max_msgs`, `max_messages`,
  `max_responses`) is the number of replies per request; `expires` (also `expiration`, `ttl`) is a duration string.
  A value of 0 keeps the default; a negative value means no limit.
- `false` turns it off.
- When `allow_responses` is set and `publish` has no allow list, the user may publish **only** replies. Add a
  `publish` allow list to let it publish elsewhere too.

## default_permissions

Permissions in `authorization` apply to the users of that block without a `permissions` block of their own:

```text
authorization {
  default_permissions: {
    publish: "public.>"
    subscribe: ["public.>", "_INBOX.>"]
  }
  users: [
    { user: guest, password: g }                                    # gets the defaults
    { user: admin, password: a, permissions: { publish: ">", subscribe: ">" } }
  ]
}
```

`default_permission` and `permissions` are accepted as the key's name as well. They do not apply to the users of
`accounts`: an account has its own `default_permissions` (only that name), for its users without permissions, as in
nats-server:

```text
accounts {
  APP {
    default_permissions: { publish: "app.>", subscribe: ["app.>", "_INBOX.>"] }
    users: [ { user: worker, password: w } ]
  }
}
```

In operator mode, an account JWT's default permissions apply to its users that have none of their own.

## What a violation looks like

A refused operation does not close the connection. The client gets an error and the message or subscription is
dropped:

```text
-ERR 'Permissions Violation for Publish to "orders.secret"'
-ERR 'Permissions Violation for Subscription to "foo"'
-ERR 'Permissions Violation for Subscription to "work" using queue "q2"'
```

Client libraries report these as permission errors, for example the `nats` CLI:

```text
nats: error: nats: permissions violation: Permissions Violation for Publish to "orders.secret"
```

A refused publish gets no `+OK`, even in verbose mode.

**Logging.** Each violation is logged as nats-server logs it:

```text
[ERR] 127.0.0.1:53828 - cid:1 - "v1.56.0:go:NATS CLI Version v0.5.2" - "$G/user:bob" - Publish Violation - Subject "orders.secret"
[ERR] 127.0.0.1:53830 - cid:2 - "v1.56.0:go:NATS CLI Version v0.5.2" - "$G/user:bob" - Subscription Violation - Subject "foo", SID 1
```

A publish refused by `allow_responses` (a reply the client was not given) is the one exception: it gets its `-ERR`
but no `[ERR]` line. With `trace` on (`-V`), the `-ERR` sent to the client is traced:

```text
[TRC] 127.0.0.1:53828 - cid:1 - "v1.56.0:go:NATS CLI Version v0.5.2" - ->> [-ERR Permissions Violation for Publish to "orders.secret"]
```

## Changing permissions at runtime

When the configuration is reloaded (see [Signals, reload and lame duck mode](/guide/running/signals)), connected
clients take their user's new permissions:

- A client whose user is gone, or has moved to another account, is closed.
- A client that would no longer be let in gets `-ERR 'Authorization Violation'` and is closed.
- For the rest, each existing subscription that the new permissions refuse is removed, with an error that names its
  subscription id:

```text
-ERR 'Permissions Violation for Subscription to "orders.new" (sid "4")'
```

In operator mode, the same happens when an account JWT is updated; see
[Operator mode and JWTs](/guide/security/operator-mode).

## Permissions on other links

- **Routes** take `cluster { permissions { import, export } }`: what this server accepts from, and sends to, the
  other servers. Queue groups and `allow_responses` are refused there. See [Clusters](/guide/clustering/routes).
- **Leaf nodes** that log in as one of the server's users have that user's permissions on the hub.
- **Leaf node remotes** take `deny_imports` and `deny_exports`. See [Leaf nodes](/guide/clustering/leaf-nodes).
- **Accounts** limit what crosses between them with exports and imports. See [Accounts](/guide/security/accounts).
