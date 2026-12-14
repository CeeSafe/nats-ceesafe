import { defineConfig } from "vitepress";

const guide = [
  {
    text: "Introduction",
    items: [
      { text: "What nats-ceesafe is", link: "/guide/introduction" },
      { text: "Installation", link: "/guide/installation" },
      { text: "Quick start", link: "/guide/quick-start" },
      { text: "Compatibility with nats-server", link: "/guide/compatibility" },
    ],
  },
  {
    text: "Concepts",
    items: [
      { text: "Subjects and messaging", link: "/guide/concepts/messaging" },
      { text: "Security model", link: "/guide/concepts/security" },
      { text: "Clusters, gateways and leaf nodes", link: "/guide/concepts/topologies" },
      { text: "JetStream", link: "/guide/concepts/jetstream" },
    ],
  },
  {
    text: "Running the server",
    items: [
      { text: "Configuration files", link: "/guide/running/configuration" },
      { text: "Logging", link: "/guide/running/logging" },
      { text: "Signals, reload and lame duck mode", link: "/guide/running/signals" },
      { text: "Monitoring and the system account", link: "/guide/running/monitoring" },
      { text: "Message tracing", link: "/guide/running/message-tracing" },
    ],
  },
  {
    text: "Security",
    items: [
      { text: "Authentication", link: "/guide/security/authentication" },
      { text: "Authorization", link: "/guide/security/authorization" },
      { text: "Accounts", link: "/guide/security/accounts" },
      { text: "Operator mode and JWTs", link: "/guide/security/operator-mode" },
      { text: "TLS", link: "/guide/security/tls" },
    ],
  },
  {
    text: "Clustering",
    items: [
      { text: "Clusters (routes)", link: "/guide/clustering/routes" },
      { text: "Gateways", link: "/guide/clustering/gateways" },
      { text: "Leaf nodes", link: "/guide/clustering/leaf-nodes" },
    ],
  },
  {
    text: "JetStream",
    items: [
      { text: "Enabling JetStream", link: "/guide/jetstream/enabling" },
      { text: "Streams and consumers", link: "/guide/jetstream/streams-and-consumers" },
      { text: "Key-value and object stores", link: "/guide/jetstream/kv-and-object-store" },
      { text: "Limits", link: "/guide/jetstream/limits" },
      { text: "Clustered JetStream", link: "/guide/jetstream/clustered" },
      { text: "Snapshots and restore", link: "/guide/jetstream/snapshots" },
      { text: "Domains", link: "/guide/jetstream/domains" },
    ],
  },
  {
    text: "Other protocols",
    items: [
      { text: "MQTT", link: "/guide/mqtt" },
      { text: "WebSocket", link: "/guide/websocket" },
    ],
  },
  {
    text: "Operations",
    items: [
      { text: "Docker", link: "/guide/operations/docker" },
      { text: "Production checklist", link: "/guide/operations/production" },
      { text: "Moving from nats-server", link: "/guide/operations/migrating" },
      { text: "Performance", link: "/guide/operations/performance" },
    ],
  },
];

const reference = [
  {
    text: "Reference",
    items: [
      { text: "Overview", link: "/reference/" },
      { text: "Configuration", link: "/reference/configuration" },
      { text: "Command line", link: "/reference/command-line" },
      { text: "Monitoring endpoints", link: "/reference/monitoring" },
      { text: "Not supported yet", link: "/reference/not-supported" },
      { text: "Differences from nats-server", link: "/reference/differences" },
      { text: "How it is checked", link: "/reference/how-it-is-checked" },
    ],
  },
  {
    text: "Project",
    items: [
      { text: "Building from source", link: "/reference/building" },
      { text: "Releases", link: "/reference/releases" },
      { text: "License and trademarks", link: "/reference/license" },
    ],
  },
];

export default defineConfig({
  title: "nats-ceesafe",
  description: "A NATS server written in CeeSafe: nats-server's protocol, configuration and JetStream, memory-safe.",
  base: "/nats-ceesafe/",
  srcExclude: ["README.md", "public/**"],
  cleanUrls: true,
  lastUpdated: true,
  head: [["link", { rel: "icon", type: "image/svg+xml", href: "/nats-ceesafe/logo.svg" }]],
  markdown: {
    // Inline code is shown as written: templates such as {{name()}} and {{wildcard(1)}} are not Vue's.
    config(md) {
      const inline = md.renderer.rules.code_inline!;
      md.renderer.rules.code_inline = (tokens, idx, options, env, self) =>
        inline(tokens, idx, options, env, self).replace(/^<code/, "<code v-pre");
    },
  },
  themeConfig: {
    logo: "/logo.svg",
    nav: [
      { text: "Guide", link: "/guide/introduction", activeMatch: "/guide/" },
      { text: "Reference", link: "/reference/", activeMatch: "/reference/" },
      { text: "Releases", link: "https://github.com/CeeSafe/nats-ceesafe/releases" },
      { text: "CeeSafe", link: "https://ceesafe.github.io/CeeSafe/" },
    ],
    sidebar: { "/guide/": guide, "/reference/": reference },
    socialLinks: [{ icon: "github", link: "https://github.com/CeeSafe/nats-ceesafe" }],
    search: { provider: "local" },
    outline: { level: [2, 3] },
    editLink: {
      pattern: "https://github.com/CeeSafe/nats-ceesafe/edit/main/site/:path",
      text: "Edit this page on GitHub",
    },
    footer: {
      message:
        "Apache License 2.0. A port of nats-server (Copyright The NATS Authors); not affiliated with or endorsed by the NATS project. NATS is a trademark of its owners.",
      copyright: "Copyright © 2026 Veeran Puthumkara.",
    },
  },
});
