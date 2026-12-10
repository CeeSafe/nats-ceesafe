# License and trademarks

## Licence

nats-ceesafe is distributed under the
[Apache License, Version 2.0](https://github.com/CeeSafe/nats-ceesafe/blob/main/LICENSE), the same licence as
nats-server.

Copyright 2026 Veeran Puthumkara.

The Docker image carries the licence and the notice in `/usr/share/doc/nats-ceesafe/`.

## A modified port of nats-server

nats-ceesafe is a modified port of [nats-server](https://github.com/nats-io/nats-server), which is Copyright The
NATS Authors and licensed under the Apache License 2.0. The server in `nats_core/` and the units in
`history/modules/` were rewritten in CeeSafe from nats-server's Go sources at commit
[`4d459637232a0d157265aaf4d3ccddaa7fb0b98c`](https://github.com/nats-io/nats-server/commit/4d459637232a0d157265aaf4d3ccddaa7fb0b98c),
and changed from them. [modules.json](https://github.com/CeeSafe/nats-ceesafe/blob/main/history/modules.json) names
the Go file or files each unit in `history/modules/` came from.

The [NOTICE](https://github.com/CeeSafe/nats-ceesafe/blob/main/NOTICE) file records this. Under the Apache License,
anyone who redistributes nats-ceesafe must pass the NOTICE file on with it.

## No affiliation

nats-ceesafe is an independent project. It is not affiliated with or endorsed by the NATS project, its maintainers
or its owners.

## Names

NATS is a trademark of its owners. This project uses the name only to say which protocol the server speaks and
which server it was ported from.

CeeSafe, the language nats-ceesafe is written in, is developed by Murshisoft LLP, India. See
[ceesafe.github.io/CeeSafe](https://ceesafe.github.io/CeeSafe/).
