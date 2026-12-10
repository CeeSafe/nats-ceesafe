# Domains

A JetStream domain names one independent JetStream deployment. Domains matter when servers with JetStream are joined
by [leaf nodes](/guide/clustering/leaf-nodes): each side keeps its own streams, and a client chooses which side's
JetStream it talks to by naming the domain.

## Setting a domain

The domain is set in the `jetstream` block:

```text
server_name: hub1
jetstream {
  store_dir: "/var/lib/nats"
  domain: hub
}
```

Every server of one JetStream cluster should use the same domain. A server with a domain reports it in its client INFO,
in publish acknowledgements and in account information:

```sh
nats pub orders.new '{"id":1}' --jetstream
```

```text
09:15:43 Published 8 bytes to "orders.new"
09:15:43 Stored in Stream: ORDERS Sequence: 1 Domain: "hub"
```

## Rules for a domain name

The server checks the name at startup, as nats-server does:

| Rule | Error when broken |
|---|---|
| `$JS.<domain>.API.>` must be a valid subject. | `invalid domain name: derived "..." is not a valid subject` |
| No `.`, `*`, `>` or white space. | `invalid domain name: may not contain ., * or >` |
| Not `ACK`, `FC`, `SNAPSHOT` or `EVENT`, which JetStream's own subjects use. | `invalid domain name: "ACK" is reserved` |

Short names such as `hub`, `edge1` or `eu-west` work well.

## The API prefix

JetStream's API lives under `$JS.API.>`. With a domain, the same API can also be reached as
`$JS.<domain>.API.>`: for example `$JS.hub.API.STREAM.LIST` is the stream list of domain `hub`. The server maps the
domain's subjects to its own API:

- in the system account, always, when a domain is set;
- in an account that has a leaf connection, for that account's clients and leaf connections. The leaf side is told
  about these subjects, so a request for a domain crosses the link to the server that owns it.

In an account with no leaf connection, the domain prefix gets no answer; use the plain `$JS.API` prefix there.

## How clients address a domain

Client libraries take the domain as an option and build the prefix themselves. With the `nats` CLI:

```sh
# streams in the hub's JetStream, asked from a server in domain "spoke"
nats --js-domain hub stream ls

# a key-value bucket created in the hub's JetStream
nats --js-domain hub kv add CONFIG
```

Most client libraries have a matching option (often called `domain`) on their JetStream context. A client that names
no domain uses `$JS.API`, which is served by the JetStream of the server it is connected to, or by that server's
cluster.

## Domains across a leaf link

A typical layout puts a central cluster in one domain and each edge site, connected as a leaf, in its own:

```text
# hub.conf
server_name: hub1
jetstream { store_dir: "/var/lib/nats", domain: hub }
accounts {
  APP: {
    jetstream: enabled
    users: [ { user: app, password: app }, { user: leaf, password: leafpw } ]
  }
}
leafnodes { listen: 0.0.0.0:7422 }
```

```text
# spoke.conf
server_name: spoke1
jetstream { store_dir: "/var/lib/nats", domain: spoke }
accounts {
  APP: { jetstream: enabled, users: [ { user: app, password: app } ] }
}
leafnodes {
  remotes: [ { url: "nats://leaf:leafpw@hub.example.net:7422", account: APP } ]
}
```

When the leaf connects, both servers log `JetStream using domains: local "spoke", remote "hub"` (each from its own
side). From then on:

- the plain JetStream API (`$JS.API.>`), and the key-value and object store subjects (`$KV.>`, `$OBJ.>`), do not
  cross the link in either direction, so each side's clients use their own JetStream by default;
- a client on either side reaches either domain by naming it: `nats --js-domain hub ...` or
  `nats --js-domain spoke ...`;
- ordinary messages still flow across the link as usual, so a stream in one domain can capture subjects published in
  the other.

The same rules apply when one side has JetStream and no domain, or no JetStream at all: the plain API does not cross.

## What is not supported

- **Extending JetStream over a leaf.** Putting both sides in the same domain, so that the leaf joins the hub's
  JetStream through a shared system account, is not implemented. Give each side its own domain.
- **`default_js_domain`**, the per-account default domain for leaf connections, is refused as an unknown field.
- **`jetstream.extension_hint`** is refused as not supported yet.
- **MQTT's `js_domain`** is refused. See [MQTT](/guide/mqtt).
