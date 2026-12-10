---
layout: home

hero:
  name: nats-ceesafe
  text: A NATS server, written in CeeSafe
  image:
    src: /logo.svg
    alt: nats-ceesafe
  tagline: The same wire protocol, configuration files, monitoring and JetStream API as nats-server, in a memory-safe language. Existing NATS clients connect unchanged, and it runs in one cluster with nats-server.
  actions:
    - theme: brand
      text: Quick start
      link: /guide/quick-start
    - theme: alt
      text: What it is
      link: /guide/introduction
    - theme: alt
      text: Compatibility
      link: /guide/compatibility
    - theme: alt
      text: Configuration reference
      link: /reference/configuration

features:
  - title: Drop-in for NATS clients
    details: nats.go, the nats CLI and nsc are checked against it, and other NATS clients speak the same protocol. It advertises the protocol version of the nats-server it follows, so clients turn on the same features.
  - title: Checked against nats-server
    details: Every feature is run against nats-server itself. The same sessions go to both servers and every reply is compared, on macOS and Linux, before each release.
  - title: Mixed clusters
    details: Routes, gateways, leaf nodes, the Raft meta group and replicated streams interoperate with nats-server nodes, so it can join an existing cluster and be rolled in node by node.
  - title: JetStream
    details: Memory and file streams with compression and encryption at rest, push and pull consumers, the key-value and object stores, mirrors and sources, snapshots, limits and domains, alone or clustered.
  - title: MQTT and WebSocket
    details: MQTT 3.1.1 with QoS 0, 1 and 2, sessions and retained messages, and WebSocket clients and leaf nodes, as nats-server serves them.
  - title: Refused, not silently dropped
    details: An option it cannot honour stops the server at startup with an error that names it. The few tuning keys it accepts without acting on them are listed, so nothing is dropped unannounced.
---
