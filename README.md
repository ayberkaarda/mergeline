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

## License

[MIT](LICENSE)
