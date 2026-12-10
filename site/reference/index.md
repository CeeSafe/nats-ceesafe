# Overview

The reference section is for looking things up rather than reading through. It lists what nats-ceesafe 1.0.0
accepts and answers, what it refuses, where it differs from nats-server, and how the project is built, checked and
released. Each page states what the code does; where nats-ceesafe matches nats-server, the reference says so
rather than repeating nats-server's documentation.

## Server

- [Configuration](/reference/configuration): every configuration file key, and whether it is supported.
- [Command line](/reference/command-line): the flags the server accepts.
- [Monitoring endpoints](/reference/monitoring): the HTTP endpoints, their parameters, and the system account
  requests and events.
- [Not supported yet](/reference/not-supported): the options that are refused at startup.
- [Differences from nats-server](/reference/differences): the differences that are known and kept.
- [How it is checked](/reference/how-it-is-checked): the tests, the comparisons with nats-server, and the release
  gates.

## Project

- [Building from source](/reference/building): the toolchain, dependencies, tests and repository layout.
- [Releases](/reference/releases): every release and what it held.
- [License and trademarks](/reference/license): the licence, the notice and the names.
