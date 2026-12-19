# Mergeline

Local-first collaborative editor with a CRDT merge visualizer. Cut the network on one client, type
into the same sentence on both, reconnect, and watch the text converge.

> Work in progress. The full README arrives with the first usable release.

## Quick start

```bash
# Whole stack (Postgres, relay, web) in Docker
docker compose -f deploy/docker-compose.yml up --build

# Local development (Node 22, pnpm)
pnpm install
pnpm dev:relay   # http://localhost:8787/healthz
pnpm dev:web     # http://localhost:5173
```

| Service | Port                       |
| ------- | -------------------------- |
| Web     | 8080 (Compose), 5173 (dev) |
| Relay   | 8787                       |

See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the design.

## Sync and security

Documents are stored in the browser first and sync automatically through the relay whenever the
browser is online. The relay hands out room tokens through a **demo-only** endpoint
(`POST /token`, enabled with `DEMO_TOKENS`): anyone who can reach it and knows a document id can
open that document. Use the demo stack for demos, not for private notes. Deleting a document
removes it from this device only; the relay keeps its copy. See
[docs/protocol.md](docs/protocol.md) for the protocol and its limits.

## License

[MIT](LICENSE)
