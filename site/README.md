# The documentation site

The source of [ceesafe.github.io/nats-ceesafe](https://ceesafe.github.io/nats-ceesafe/), built with
[VitePress](https://vitepress.dev/) and published to GitHub Pages by `.github/workflows/docs.yml` on every push to
`main` that changes `site/`.

| Path | What |
|---|---|
| `index.md` | the home page |
| `guide/` | the guide: introduction, concepts, running the server, security, clustering, JetStream, MQTT and WebSocket, operations |
| `reference/` | the configuration and command-line reference, monitoring endpoints, what is not supported, the differences from nats-server, how it is checked, building, releases |
| `public/` | files served as they are (the logo) |
| `.vitepress/config.mts` | navigation, sidebars and search |

Every option, flag and default a page names is taken from the code (`nats_core/src/options.cee`, `cli.cee` and
the rest); when the code changes what a user sees, change the page with it.

## Working on it

```sh
cd site
pnpm install
pnpm run dev          # a local server with live reload
pnpm run build        # what CI runs; fails on a dead link
```
