# Agele API

Backend for Agele, a social trading terminal for Solana spot markets. One Bun + Hono codebase runs as four processes (REST API, WebSocket gateway, worker, market feed) over PostgreSQL and Redis. The Next.js frontend lives in [jog01/agele-web](https://github.com/jog01/agele-web); production manifests live in [jog01/agele-infra](https://github.com/jog01/agele-infra).

Without Yellowstone credentials it runs a demo chain: recorded SOL history, recorded pump.fun launches and fictional traders, served through the same APIs as live data and labelled as demo.

## Architecture

```mermaid
flowchart LR
  web["agele-web (Next.js)"]
  helius["Helius webhooks"]
  chain["Yellowstone gRPC or demo simulator"]
  providers["Jupiter / Birdeye"]
  privy["Privy auth"]

  subgraph backend["agele: one package, shared src/services"]
    api["api :4000<br/>REST, OpenAPI, webhook intake"]
    ws["ws :4001/ws<br/>WebSocket gateway"]
    worker["worker<br/>trade indexing, rankings, snapshots"]
    feed["feed (elected singleton)<br/>chain ingest, prices, Pulse"]
  end

  pg[("PostgreSQL<br/>source of truth")]
  redis[("Redis<br/>queues, pub/sub, leases")]

  web -->|REST| api
  web <-->|subscribe| ws
  helius --> api
  api --> privy
  api --> providers
  api --> pg
  api -->|enqueue| redis
  redis -->|jobs| worker
  worker --> pg
  chain --> feed
  feed --> providers
  feed --> pg
  feed & worker -->|events| redis
  redis -->|pub/sub| ws
```

| Process | Entrypoint | Does |
| --- | --- | --- |
| API | [`src/apps/api.ts`](src/apps/api.ts) | REST under `/v1`, OpenAPI at `/openapi.json`, docs at `/docs`, Helius webhook intake |
| WS | [`src/apps/ws.ts`](src/apps/ws.ts) | `/ws` topic subscriptions and `/health` |
| Worker | [`src/apps/worker.ts`](src/apps/worker.ts) | BullMQ trade indexing, leaderboard rebuilds, daily equity snapshots |
| Feed | [`src/apps/feed.ts`](src/apps/feed.ts) | Chain ingest, market ticks and Pulse; a Redis lease keeps one active |

Request paths, shared code and failure semantics are in [docs/architecture.md](docs/architecture.md).

## Run locally

Requires Bun 1.4+ and Docker.

```bash
docker compose up -d          # Postgres + Redis
bun install
cp .env.example .env
bun run db:migrate
bun run dev                   # all four processes with --watch
```

- REST: http://localhost:4000/v1 · API reference: http://localhost:4000/docs
- WebSocket: ws://localhost:4001/ws · health: http://localhost:4001/health

The empty `.env.example` values give the full demo: seeded feed, traders, Pulse, charts and holders. Set `PRIVY_APP_ID` for signed-in routes, both `YELLOWSTONE_*` values for mainnet ingest, and the Helius and sponsor settings for live trade indexing and gasless swaps. Every variable is described in [docs/configuration.md](docs/configuration.md).

Run one process with `bun run dev:api`, `dev:ws`, `dev:worker` or `dev:feed` (`start:*` without watch).

## API

[`openapi.json`](openapi.json) is generated from the route schemas and committed; it is the contract agele-web builds its types from.

| Area | Routes |
| --- | --- |
| Market | `/v1/tokens/trending`, `/v1/tokens/search`, `/v1/tokens/{mint}` (+ `candles`, `trades`, `holders`, `positions`, `traders`), `/v1/pulse`, `/v1/search` |
| Social | `/v1/feed` (+ comments, reactions), `/v1/posts/{id}` (+ `pin`, `reaction`), `/v1/tokens/{mint}/theses` and `comments`, `/v1/follows/{wallet}`, `/v1/leaderboard` (+ `positions`) |
| Traders | `/v1/traders/{wallet}` (+ `trades`, `followers`, `following`, `portfolio/history`, `positions/{mint}` replay) |
| Account | `/v1/me`, `/v1/me/portfolio` (+ `history`), `/v1/me/trades`, `/v1/me/notifications` (+ unread count, read, settings) |
| Trading | `/v1/swaps/quote`, `/v1/swaps`, `/v1/swaps/{requestId}` (+ `submit`) |
| Ingest and assets | `/v1/webhooks/helius`, `/demo/logos/{file}`, `/demo/avatars/{file}`, `/health` |

After changing a route, run `bun run openapi` and commit the result; agele-web then runs `bun run api:types`.

## Documentation

| Doc | Covers |
| --- | --- |
| [Architecture](docs/architecture.md) | Process boundaries, shared infrastructure, webhook-to-client path |
| [Configuration and operations](docs/configuration.md) | Environment variables, swap sponsorship, trade indexing, Docker |
| [Data model](docs/data-model.md) | PostgreSQL entities and how fills update portfolio and social state |
| [Decisions](docs/decisions.md) | Architecture decisions, trade-offs and open questions |
| [Demo market data](docs/demo-market-data.md) | Recorded prices, pump.fun launches, bundled logos, refreshing fixtures |
| [Fee-payer security policy](docs/fee-payer-security-policy.md) | Controls and limits for sponsored swaps |
| [Flows](docs/flows.md) | Sign-in, swaps, market data, holders, follows, PnL, trader profiles |
| [Chain ingest and simulator](docs/ingest.md) | Normalized chain events, indexed token data, Pulse, realtime topics |
| [Notifications](docs/notifications.md) | Inbox, unread counts, settings, private WebSocket invalidations |
| [Social store](docs/social.md) | Feed, theses, discussions, position replay, rankings, verified badges |
| [SOL quote and fees](docs/sol-quote-and-fees.md) | v0.2 design for SOL quotes, priority fees and Jito |
| [Trader search](docs/trader-search.md) | Combined token and trader lookup and partial provider availability |
| [Yellowstone indexer](docs/yellowstone-indexer.md) | Live Solana ingestion, recovery and the market data it supplies |

## Checks

```bash
bun run check   # biome, tsc, bun test
```

Some repository and Redis tests need the compose Postgres and Redis running (Redis tests use database 15). CI runs the same steps against service containers and publishes per-process images to GHCR on `main`.
