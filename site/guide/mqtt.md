# MQTT

nats-ceesafe accepts MQTT 3.1.1 clients, as nats-server does. An MQTT client is a client of the server like any
other: it authenticates as one of the server's users, its topics become NATS subjects, and NATS and MQTT clients
exchange messages freely. Sessions, retained messages and QoS 1 and 2 deliveries are kept in JetStream, in the same
streams nats-server uses.

## Enabling MQTT

Add an `mqtt` block with a port, and enable JetStream:

```text
server_name: mqtt1
listen: 0.0.0.0:4222

jetstream {
  store_dir: "/var/lib/nats"
}

mqtt {
  listen: 0.0.0.0:1883
}
```

The server logs `Listening for MQTT clients on mqtt://0.0.0.0:1883`. Any MQTT 3.1.1 client can now connect to port
1883.

### Requirements

- **JetStream.** A server on its own refuses to start without it: `mqtt requires JetStream to be enabled if running
  in standalone mode`. In a cluster, JetStream may run on other members, but the MQTT streams must be able to live
  somewhere. The account an MQTT client belongs to keeps that client's state in its own streams, so it needs
  JetStream.
- **A server name** when the server is in a cluster or has a gateway: `mqtt requires server name to be explicitly
  set`.

## The `mqtt` block

| Key | Default | Meaning |
|---|---|---|
| `listen` | | `host:port` to accept MQTT connections on. |
| `host`, `net` | all interfaces | The host on its own. |
| `port` | | The port on its own. `-1` picks a free port. |
| `tls` | | TLS for MQTT connections. See [TLS](/guide/security/tls). |
| `authorization` | | Credentials for MQTT clients only (see below). Also `authentication`. |
| `no_auth_user` | | The user an MQTT client without credentials is treated as. It must be a known user. |
| `ack_wait` | `30s` | How long the server waits for a PUBACK or PUBREC before sending a QoS 1 or 2 message again. Also `ackwait`. |
| `max_ack_pending` | `1024` | How many QoS 1 and 2 messages a subscription may have unacknowledged. 0 to 65535. Also `max_pending`, `max_inflight`. |
| `stream_replicas` | see below | Replicas of the MQTT streams when they are created. |
| `consumer_replicas` | | Accepted with a warning and ignored: `consumer replicas setting ignored in this server version`. |
| `consumer_memory_storage` | `false` | `true` keeps the MQTT consumers in memory. |
| `consumer_inactive_threshold` | | How long an unused MQTT consumer lives. Also `consumer_auto_cleanup`. |
| `js_api_timeout` | `5s` | How long the server waits for its own JetStream requests on behalf of MQTT clients. Also `api_timeout`. |
| `reject_qos2_publish` | `false` | `true` refuses QoS 2 publishes, and QoS 2 wills at connect. |
| `downgrade_qos2_subscribe` | `false` | `true` grants QoS 1 to a subscription that asks for QoS 2. |

Any other key is refused with `unknown field`. `js_domain` is refused: `mqtt "js_domain" is not supported yet`.

### Authorization

By default an MQTT client authenticates against the server's own users, with the MQTT user name and password. It is
then subject to that user's account and permissions, like any NATS client. See
[Authentication](/guide/security/authentication).

The `authorization` block sets credentials for MQTT clients only, instead of the server's:

```text
mqtt {
  listen: 0.0.0.0:1883
  authorization {
    user: device
    password: s3cret
    timeout: 2
  }
}
```

It accepts `user` (or `username`), `password` (or `pass`), `token` and `timeout` (seconds). A user or token here
cannot be combined with a `users` or `nkeys` list in the server's own authorization: `mqtt authentication username not
compatible with presence of users/nkeys`. Use `no_auth_user` instead to give credential-less MQTT clients one of the
listed users.

## Topics and subjects

MQTT topics are mapped to NATS subjects, so an MQTT client and a NATS client can talk to each other:

| MQTT | NATS |
|---|---|
| `/` between levels | `.` |
| `sensors/room1/temp` | `sensors.room1.temp` |
| `+` (one level, filters only) | `*` |
| `#` (the rest, filters only) | `>` |
| `.` inside a level | `//` |
| an empty level, as in `/a`, `a/` or `a//b` | kept with a `/`: `/.a`, `a./`, `a./.b` |

White space and the DEL character are refused in topics, and wildcards are refused in a PUBLISH topic.

A NATS client that publishes to `sensors.room1.temp` reaches an MQTT subscriber of `sensors/room1/temp` or
`sensors/+/temp`, and the other way round.

### Permissions

An MQTT client's publish and subscribe permissions are its user's, checked against the NATS subject of each topic.
A subscription to a filter the user may not subscribe to gets a failure code in the SUBACK, and a PUBLISH to a topic
the user may not publish to is not delivered. Deliveries of QoS 1 and 2
messages reach the client on internal `$MQTT.sub.` subjects; a user's subscribe allow list does not need to name them.

## Quality of service

- **QoS 0:** at most once. The message is delivered to current subscribers only, as a NATS publish is.
- **QoS 1:** at least once. The message is stored in the account's `$MQTT_msgs` stream before the PUBACK, and each
  QoS 1 or 2 subscription has a JetStream consumer that sends it again until it is acknowledged.
- **QoS 2:** exactly once, with PUBREC, PUBREL and PUBCOMP. Incoming QoS 2 messages are held in `$MQTT_qos2in` until
  the PUBREL; outgoing PUBRELs are kept in `$MQTT_out`.

A message is delivered at the lower of the publisher's and the subscription's QoS.

## Sessions

The client ID names a session. With the clean session flag set, the session ends when the client disconnects. With
it unset, the session is persistent: its subscriptions, and its QoS 1 and 2 messages not yet acknowledged, survive the
connection, and are restored when the client connects again with the same ID.

Sessions are kept in the account's `$MQTT_sess` stream. If a second connection uses a client ID that is already
connected, the earlier connection is closed. This holds across a cluster: a client that reconnects to another server
takes its session over.

An empty client ID is accepted only with the clean session flag set; the server then makes one up.

## Wills

A client may give a will at connect: a topic, a message, a QoS and a retain flag. If the client goes away without a
DISCONNECT, the server publishes the will. QoS 2 wills are refused when `reject_qos2_publish` is set.

## Retained messages

A PUBLISH with the retain flag is stored in the account's `$MQTT_rmsgs` stream, one message per topic. A new
subscription receives the retained messages for the topics its filter matches. A retained message with an empty
payload deletes the retained message for its topic.

## The MQTT streams

The server creates five streams in each account that has MQTT clients, the first time they are needed:

| Stream | Holds |
|---|---|
| `$MQTT_sess` | Session state, one message per client ID. |
| `$MQTT_msgs` | QoS 1 and 2 messages for subscribers. |
| `$MQTT_rmsgs` | Retained messages, one per topic. |
| `$MQTT_qos2in` | Incoming QoS 2 messages awaiting PUBREL. |
| `$MQTT_out` | Outgoing PUBRELs awaiting PUBCOMP. |

They use file storage and have the same names, subjects and settings as nats-server's, so the state can be read by
either server.

Their replicas come from `stream_replicas` when it is set. Otherwise the server uses one replica, unless JetStream is
clustered and the `cluster` block lists routes: then one replica for each configured route, up to three. (nats-server
counts the addresses each route's host name resolves to; this server counts each route once.)

## MQTT over WebSocket

MQTT clients can connect through the [WebSocket](/guide/websocket) port, with the path `/mqtt`:

```text
websocket {
  listen: 0.0.0.0:8443
  tls {
    cert_file: "/etc/nats/ws-cert.pem"
    key_file:  "/etc/nats/ws-key.pem"
  }
}

mqtt {
  listen: 0.0.0.0:1883
}
```

A browser MQTT client then connects to `wss://host:8443/mqtt`. The `mqtt` block must be present, since it holds the
MQTT settings: without it, a request for `/mqtt` is answered with HTTP 404. The WebSocket block's options (TLS,
origins, compression) apply to these connections.

## MQTT in a cluster

In a cluster, an MQTT client may connect to any server. Sessions, retained messages and QoS 1 and 2 messages live in
the account's MQTT streams, which clustered JetStream may replicate (see `stream_replicas` above). The cluster may mix
nats-ceesafe and nats-server servers; sessions are taken over across servers of either kind.

## What is not done yet

- **`js_domain`** is refused at startup.
- **The flappers' jail:** nats-server delays a client ID that keeps reconnecting and taking itself over. This server
  does not.
- **Deny lists on deliveries:** a subscription's deny list is not applied to the messages delivered to it, nor to the
  retained messages it receives.
- **Permission reloads:** after a configuration reload changes permissions, the retained messages are not checked
  again against the new permissions, as nats-server checks them.
- **Sparkplug B** is not supported.
- **Log lines:** MQTT connection log lines, and the `Replacing old client` warning on a takeover, are not written.
- **Replicas:** the default number of replicas counts each configured route once (see above).
