# Differences from nats-server

nats-ceesafe is checked against nats-server by running the same sessions against both and comparing every reply.
Most replies are the same byte for byte once server ids, nonces and times are set aside. This page lists the places
where both servers do the same thing but not in the same way, and where the difference has been kept on purpose.
Features that nats-ceesafe does not have at all are listed separately, in [Not supported yet](/reference/not-supported).

## Version numbers

nats-ceesafe has its own version, 1.1.4, and speaks the protocol of nats-server 2.16.0. Clients turn features on and
off by the version the server reports, so the protocol version is what they see:

| Where | What it shows |
|---|---|
| `INFO` sent to clients | `"version":"2.16.0"` |
| `/varz` and the system account's `VARZ` and server objects | `"version": "2.16.0"` |
| `nats-ceesafe --version` | `nats-ceesafe: v1.1.4 (NATS server 2.16.0)` |
| the startup log | `Starting nats-ceesafe`, then `Version:  1.1.4 (NATS server 2.16.0)`, and no `Git` line |

`INFO` also has no `go` or `api_lvl` field. The server id is a server nkey, `N` and 55 base32 characters, made
afresh at each start, and `xkey` the server's curve key, as on nats-server.

## Error wording

- **JSON and JWT errors.** Where nats-server passes on an error from Go's JSON decoder or from the jwt library's
  validation, nats-ceesafe writes its own text in the same place; the message around it is nats-server's. A few
  JSON and JWT error messages therefore read differently.
- **Certificate errors** give nats-server's message up to the colon. The reason after it comes from ceetls, not
  from Go's TLS library. The same goes for a failed TLS handshake's log line (`TLS handshake error: ...`), with
  four exceptions that use Go's words: a peer that hung up (`EOF`), a reset connection, a timeout, and a plaintext
  first record. A
  client certificate that failed verification is named after the reason, by its subject and SHA-256, as nats-server
  names it.
- **The TLS 1.2 cipher suite** a handshake agrees can differ from nats-server's choice: ceetls prefers AES-GCM, where
  Go picks ChaCha20-Poly1305 for some clients. The `TLS version ..., cipher suite ...` debug line shows the suite.
- **A missed write deadline's notice** (`Slow Consumer Detected: WriteDeadline of 10s exceeded with N chunks of M
  total bytes.`) counts the bytes queued for the connection when the deadline passed and their 64 KiB chunks.
  nats-server counts the buffers of the flush under way, so the two numbers can differ. A write's progress is
  measured over everything sent since the queue was last empty, as nats-server's flush takes all that is pending.
- **Configuration errors** about an option carry the file name but no line and column numbers:
  `nats-ceesafe: server.conf: unknown field "foo"`, where nats-server writes `server.conf:3:1: ...` (and a blank
  line after the errors). Errors in a file's syntax, its variables and its reading are nats-server's, with the same
  line numbers. Where an error quotes a value that is a map or a non-empty list (an account's `nkey: {a: 1}`),
  nats-server writes the parser's internal tokens, as pointers; nats-ceesafe writes `map[...]` or `[...]`.
- **Configuration warnings** (such as `Cluster 'ping_interval' will reset to 30s which is the max for routes`) have
  nats-server's text, but are logged as `[WRN]` lines naming the file, where nats-server prints them to standard
  error with the line and column before it starts logging. When the file also has an error, the warnings found before
  it are written before the error, as nats-server does. Reading stops at the error, so a warning nats-server would
  find later in the file is not written.
- **`no_fast_producer_stall`** leaves out messages for slow clients only; nats-server also leaves them out for slow routes,
  gateways and leaf nodes.
- **A wrong flag** ends with status 2 and the usage on standard error; nats-server ends with 0 and the usage on standard
  output. The usage lists this server's flags.
- **Unsupported options** are refused with `... is not supported yet`, where nats-server would accept them.

## Configuration

- **`tls { }` without a certificate** is refused at startup (`missing 'key_file' in TLS configuration`).
  nats-server starts with it and then fails every TLS handshake.
- **Certificate users (`verify_and_map`).** A URI name is compared as the certificate writes it; nats-server compares
  it as Go's URL parser writes it back, which can differ for a URI with escapes. A T61String value in a subject is read
  as Latin-1, where Go keeps its bytes as they are.
- **Integer arrays.** nats-server's configuration lexer rejects an integer straight after `[` (`a=[1, 2]`); this
  server accepts it.
- **A size suffix that overflows** 64 bits is an error here; Go wraps around.
- **Imports are resolved when the configuration is read.** nats-server resolves an account's imports when the account
  is first used. The result is the same, except for the time checks of a JWT account that only becomes valid later.
- **`jetstream { strict: false }`** is accepted and ignored. Strict mode is always on.
- **A store that cannot be written** (a full disk, for example) stops JetStream on that server until it is restarted.
  nats-server does so in a cluster or when a permission is missing; for a stream on one server it stops only that
  stream. Neither acknowledges the message that could not be written.
- **`sync: always` on a replicated stream** syncs the stream's own files at each batch as well as its Raft log;
  nats-server syncs the stream's files only before a snapshot.
- **The limits on what waits for JetStream** are nats-server's, but nats-server handles streams side by side and API
  requests with several workers, so it reaches them later under the same load.

## Fixes from later versions of nats-server

nats-ceesafe follows a development version of nats-server 2.16.0. It also has these later fixes, so it differs from
nats-server versions without them:

- **Subscribe permissions.** A subscription wider than what a user may hear (`foo.>` with `allow: ["foo.*"]`) is refused.
  One wider than a `deny` entry is let in, and the denied subjects are left out of what it receives.
- **Isolated leaf nodes** (`isolate_leafnode_interest`) receive nothing that another leaf node published.
- **Leaf node cluster names** with white space, and the cluster name `_`, are refused.
- **Queue groups in a cluster.** When a queue member leaves while a message is on its way to it, the message goes on to a
  member on another server.
- **Consumers.** The delay of a `-NAK` counts from the time it arrives, also with `backoff`. A purge keeps the redeliveries
  of the messages it leaves. Taking the filter away from one of several work-queue consumers is refused (10099).
  Creating the same ephemeral consumer again under its name, with the `create` action, is not an error.
- **Auth callout.** The signer of an encrypted answer is checked too. A user JWT that is not valid is refused at once.
- **`-t`** creates no resolver directory and stores no `resolver_preload` accounts.
- **Message schedules** (`allow_msg_schedules`) have three fixes of nats-server's main branch: a message that
  another schedule sends to a schedule's subject replaces that schedule; a schedule whose message cannot be read for a
  moment is kept; and a file stream that restarts goes on from where its schedules were.
- **Several operators** may name the same system account, and each of them may delete accounts. If they name different
  ones, the server does not start: `system_account in operator JWTs must be identical`.

## Logging

- **Control characters** in names that clients and other servers give are escaped in log lines (`\n`), so that nobody
  can write a log line of their own.

- **Refused clients are logged as nats-server logs them**: `authentication error - User "bob"` for a failed login,
  `Publish Violation - Subject "orders.secret"` and `Subscription Violation - Subject "...", SID 1` for a permissions
  violation, including a publish refused under `allow_responses` (a reply the client was not given).
- **JetStream's banner** is written once the JetStream task knows its limits, so it can come after "Server is ready".
  In a cluster, its `Starting JetStream cluster` lines therefore come after `Cluster name is ...`.
- **The JetStream cluster's health check** at start says only `JetStream has not established contact with a meta
  leader`. A restarted server that already knows its leader by then writes nothing there, where nats-server goes on
  to check its streams and consumers (`JetStream stream '...' is not current`).
- **`/healthz` checks less than nats-server's**: that clients are accepted, that JetStream runs and has a meta leader,
  that leaf node remotes are connected and that a named account, stream or consumer is here, but not whether every
  stream was read back at the start, or whether streams and consumers are current with their leaders.
- **"error opening file"** for a log file that cannot be opened has no date in front, nor do syslog's fatal errors
  (`error connecting to syslog: ...`, `error invalid network type: ...`).
- **Traced output.** `->>` lines are written by a relay task and can sit a line or two away, relative to the `<<-`
  lines, from where nats-server writes them.
- **DELSUB.** An `UNSUB` with a maximum gets no `DELSUB` trace line when the maximum is reached.
- **The 503 status** a requester with `no_responders` gets is traced like any other message; nats-server does not trace it.
- **The system account's own messages** (its events and replies, which nats-server traces as `ACCOUNT - <<- [PUB
  $SYS...]`) are not traced.
- **Client ids start at 1.** In nats-server the internal clients take the first ids.
- **An integer just before `]` in a list** (`[5]`, `[1, 2]`) is read; nats-server's lexer stops there with
  `Expected an array value terminator "," or an array terminator "]"`. A space before the `]` is read by both.
- **Several operators, a directory resolver and no system account** stop the start with `using nats based account
  resolver - the system account needs to be specified in configuration or the operator jwt`; nats-server checks
  only the first operator for it and crashes when the resolver starts.
- **A PROXY header cut short.** With `proxy_protocol`, a connection that sends part of a header's first six bytes and
  then closes is closed when the header's time is up (10 s), with an `i/o timeout` warning; nats-server notices the
  end at once and says `unexpected EOF`.
- **Routes, gateways and leaf nodes** write nats-server's lines as each link opens, registers and closes, when a
  dial fails, and around each TLS handshake. Their other lines differ, and there are no other debug or trace lines
  for them. Their ids (`rid`, `gid`,
  `lid`) are large numbers, not nats-server's small ones.

## Monitoring and system events

- **statsz figures.** The memory and CPU figures differ: there are no `mem`, `cpu` or `gomaxprocs` values to report.
- **Subscription totals** leave out nats-server's other internal `$SYS` subscriptions. For example, `nats server list`
  shows 63 subscriptions for nats-ceesafe where nats-server shows 77 for the same setup. `/varz`'s `subscriptions`
  counts clients' subscriptions.
- **No match cache.** nats-server caches subject match results; nats-ceesafe does not. `/subsz` reports
  `num_cache`, `cache_hit_rate`, `max_fanout` and `avg_fanout` as 0.
- **`/jsz` counts** (streams, messages, bytes) are refreshed once a second, so they can be up to a second old; nats-server
  counts at each request. `STREAM.INFO` is exact on both.
- **Fewer fields** in `/varz` and in the server object of system messages, which has no `feature_flags`. Each
  system message is therefore shorter. `/varz` has no `go`, `mem`, `gomaxprocs`, `cpu`,
  `feature_flags` or `disk_io_wait_stats`. `stalled_clients` counts the times a publisher
  was held back for a slow consumer, at this server's own threshold, which is not nats-server's.
- **`/varz`'s `gateway.gateways`** lists each remote's URLs, configured and learned, as nats-server does: the
  configured ones first, then the learned ones in the order they came, where nats-server's order varies. With a
  made-up cluster name that a peer's name replaces, `/varz`'s
  `cluster.name` stays the made-up one.
- **A `CONNECT` with a field of the wrong type** closes the connection on both. nats-server's `/connz` shows the fields it
  could read of that closed connection, such as `name`; nats-ceesafe leaves them out.
- **Order of lists.** `/accountz` lists accounts, exports and imports in configuration order; nats-server's order comes
  from Go maps and varies.
- **Accounts not yet used.** In operator mode, `/accountz` lists every account the resolver has a JWT for and gives its
  detail. nats-server lists an account, and knows it there, once something has looked it up.
- **JetStream's and the system account's own links in `/accountz`.** nats-server also lists the system account's
  exports (`$SYS.…` and `$JS.API.>`), its own import of `$SYS.REQ.USER.INFO`, and with JetStream each account's import
  of `$JS.API.>`.
- **A cluster name adopted after start** (from peers) is not in the events' server object; the name configured, or
  made up at start, is.
- **An MQTT client the auth callout refuses** has one `$SYS.SERVER.<id>.CLIENT.AUTH.ERR` event. nats-server sends it
  twice, and logs the error twice: once for the callout's answer and once for the CONNECT.
- **A reload with a `default_sentinel`** leaves the clients an account's auth callout let in as they are. nats-server asks
  the service about each of them again, under the name the service gave it.
- **A WebSocket client's message over its `max_payload`** has its `maximum payload exceeded: <size> vs <limit>` line.
  nats-server writes a second one, `read error: maximum payload exceeded`.
- **User JWTs of one account that expire in the same second** each have their `User Authentication Expired` debug line;
  nats-server writes it once a second for an account. Each connection is closed on both.
- **A client refused for its account's connection limit at an auth callout** gets the same error, and one log line.
  nats-server also logs the refused callout and sends an `AUTH.ERR` event, and asks the service even when the account of
  the client's own user JWT is full.
- **The index page** (`/`, or the base path) links to the endpoints nats-ceesafe serves, with nats-ceesafe's name
  and source. It has no NATS logo, and no links to `/accstatz` or `/debug/vars`, which are not served.
- **An unreachable route** is dialed once per attempt. With a system account, nats-server also dials that
  account's own route from the start, so its log shows each failed attempt twice. nats-ceesafe opens the account's
  route once the other server has answered. In the same way, when the server at the other end of a pooled route
  goes away, nats-server dials each of the pool's connections and each account's route again, each with its own
  `Attempting reconnect` line and its own attempts; nats-ceesafe dials the route once, and the others once it
  connects. Without a pool (`pool_size: -1`) the two log the same lines.
- **HTTP.** The monitoring listener serves one request per connection (`Connection: close`) and answers `GET` only.

## Timing

- **A system answer comes before the PONG.** When a client sends a request to the system account (for example
  `$SYS.REQ.USER.INFO`) and then `PING`, nats-ceesafe sends the answer before the `PONG`. nats-server answers from a
  separate send loop, so its answer can come after the `PONG` of the same read. A client that waits for the answer
  rather than for the `PONG` sees no difference.
- **`LDM` and a client that has not sent `PING`.** nats-server sends the lame duck INFO to a client only after it
  answered the client's first `PING`; nats-ceesafe sends it once the client's `CONNECT` is processed. Clients send
  `PING` straight after `CONNECT`, so only a raw connection can tell.
- **A trace event for a replicated stream.** When a traced message goes to a stream with replicas, nats-server sends
  the trace event once the stream's leader has applied the message, nats-ceesafe once the leader has proposed it.
  The event is the same, `js` event included; a store failure while applying, which nats-server would report in it,
  is not.

## JetStream

- **An atomic batch cut short by a stop, on a stream of one replica.** nats-server stages a file stream's batch on disk; when the server is
  stopped while it writes a committed batch, it writes the rest at the next start. nats-ceesafe holds a batch in memory
  and writes it at once. If a stop still cuts the write short, it removes the batch's messages at the next start
  (`Removed a partial batch write for stream ...`). Either way a batch is there whole or not at all; the publisher,
  who got no acknowledgement, sends it again. On a stream of several replicas the difference does not arise: a
  batch whose write a stop cut short is applied again from the stream's log at the next start, by both servers.
- **The first update of a consumer after a restart.** nats-server applies it but answers with the configuration from
  before it; nats-ceesafe answers with the new one.
- **Time zones of message schedules** are read from the system once, when a stream first has schedules; a zone
  file added to the system later is known after a restart. nats-server reads the zone's file each time.
- **A start time with an offset of 24 hours or 60 minutes** (`+24:00`, `-01:60`) is refused as not a time. Go reads
  both: nats-server takes the second as `-02:00`, and fails on the first with `error creating store for consumer`.

## Accounts and JWTs

- **A claims update with an older JWT, or with one no trusted operator key signed,** is refused (`jwt is older than the
  stored jwt, it must be re-issued`, `account JWT issuer is not trusted`), as nats-server 2.15.4
  refuses it. The nats-server commit this port follows stores both, and nats-server 2.14.11 stores the older one.
- **Deleted account tombstones** keep only the account's key and the time of the delete. nats-server keeps the
  deleted JWT's other claims in the tombstone too.
- **A JWT that does not decode**: the reason given, and the list of validation issues, are not worded as Go's jwt
  library words them.
- **A refused JWT login** has its `authentication error` line, without nats-server's debug line saying why
  (`Signature missing`, `User JWT ...`, `Account JWT ...`, `Bearer ...`, `Connection type not allowed` and the like).
- **An account's exports and imports** are not logged. nats-server writes `Adding stream export ...`, `Adding service
  import ...` and the like at debug when it loads a JWT account.
- **With a MEMORY resolver, an account a client only tried to log in to** is not loaded. nats-server loads it before it
  checks the client's signature, so a claims update for it is applied there after a refused login, and skipped here
  until a login succeeds.
- **A reload with a MEMORY resolver** puts the preloads in force again, as on nats-server, without its
  `Requested account update for [<key>], same claims detected` debug line for each loaded account it leaves as it was.
- **A leaf node that sends a message its user may not publish** is told and closed, as by nats-server. What it sent
  after that message is dropped, where nats-server still takes what it had already read, and a `PING` read with the
  message is answered before the `-ERR`.
- **The auth callout's subjects and leaf nodes.** A leaf node in the callout's account may not publish
  `$SYS.REQ.USER.AUTH`, so it cannot send the service login requests of its own making (nor publish on
  `$SYS._INBOX.>`, unless its user is one of the `auth_users`). Such a message is dropped without an error.
  nats-server denies the subjects too, but does not check a leaf node's messages against that, and delivers them.
- **A reload that adds or removes a stream import** applies to the subscriptions of connected leaf nodes at once.
  nats-server changes its clients' subscriptions only: a leaf node's follow when it subscribes again.

## Clustering

- **Duplicate system routes.** nats-server asks a peer without route pools for a dedicated `$SYS` route once and is
  refused. nats-ceesafe closes that second connection as a duplicate.
- **A replicated stream with a failed expected-last-id check.** nats-server stops the stream when an applied message
  fails its expected last message id on every member. nats-ceesafe counts it and goes on.

## Performance and resources

Two known limits matter for sizing. Both are planned to go after 1.0.

- **File streams are held in memory as well as on disk.** The file store is built on the memory store's index, so
  every message of a file stream is in memory too: about 360 bytes for a 128-byte message. 200,000 such messages take
  79 MB resident, against 43 MB for nats-server. Size the machine's memory for your largest file streams.
- **One router task.** All core message routing runs in one task. Where nats-server spreads fan-out across cores,
  nats-ceesafe tops out at about 2.5 to 3 million deliveries a second. One publisher to one subscriber gets about
  half of nats-server's rate; with many subscribers per process it can be faster.

The 1.0 measurements are in the [release notes](https://github.com/CeeSafe/nats-ceesafe/releases/tag/v1.0.0) and on
the [Performance](/guide/operations/performance) page.

- **`max_memory_store` on macOS.** With no `max_memory_store`, JetStream's memory limit is three quarters of the
  machine's memory on Linux, as in nats-server, but 256 MiB on macOS, where the server cannot read the memory size.

## Where these come from

The kept differences are recorded with each step of
[PLAN.md](https://github.com/CeeSafe/nats-ceesafe/blob/main/PLAN.md) ("Differences kept") and summarised in
[RELEASE.md](https://github.com/CeeSafe/nats-ceesafe/blob/main/RELEASE.md). How the comparison is run is described
in [How it is checked](/reference/how-it-is-checked).
