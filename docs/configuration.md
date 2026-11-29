# Configuration and operations

Everything the backend reads from the environment, grouped by feature, plus how the four processes run in Docker. [`.env.example`](../.env.example) lists every variable with local defaults; [`src/config/env.ts`](../src/config/env.ts) validates them at startup.

## Core

| Variable | Default | Purpose |
| --- | --- | --- |
| `NODE_ENV` | `development` | `production` enables the stricter checks below (fee-payer secret, demo assets, keyless notifications) |
| `PORT` / `WS_PORT` | `4000` / `4001` | REST API and WebSocket gateway ports |
| `CORS_ORIGINS` | `http://localhost:3000` | Allowed browser origins |
| `DATABASE_URL` / `REDIS_URL` | local compose | PostgreSQL source of truth / Redis queues, pub/sub, leases and rankings |
| `LOG_LEVEL` | `info` | Pino log level |
| `OTEL_SERVICE_NAME` / `OTEL_EXPORTER_OTLP_ENDPOINT` | `fomo-api` / unset | Tracing is off until the endpoint is set (e.g. `http://localhost:4318` for compose Jaeger) |

## Chain source and demo mode

| Variable | Purpose |
| --- | --- |
| `YELLOWSTONE_GRPC_URL` + `YELLOWSTONE_GRPC_TOKEN` | Set both to ingest finalized mainnet events ([Yellowstone indexer](yellowstone-indexer.md)); otherwise the demo chain simulator runs |
| `DEMO_ASSET_ORIGIN` | Public HTTPS origin for bundled demo logos and avatars; required in production on the demo chain, defaults to `http://localhost:$PORT` locally |
| `DEMO_KEYLESS_NOTIFICATIONS` | Allows read-only keyless access to the seeded demo inbox in production ([notifications](notifications.md)) |
| `PRICE_SPIKE_LARGE_CAP_USD`, `PRICE_SPIKE_LARGE_CAP_MIN_PCT`, `PRICE_SPIKE_SMALL_CAP_MIN_PCT` | Thresholds for price-spike feed rows ([social store](social.md)) |

In demo mode the feed backfills Pulse, swaps and candles on boot, and the API seeds fictional traders and their history in PostgreSQL.

## Market data

Market data defaults to `MARKET_DATA_PROVIDER=indexed`: Pulse, 24-hour volume-ranked trending, trades, holders and candles read from the shared chain ingest store. Demo mode replays recorded SOL and seeded-token OHLCV behind the same APIs ([demo market data](demo-market-data.md)).

Unindexed mints use Jupiter Tokens V2 and Price V3, Solana RPC for holders, and Birdeye for candles/trades. Jupiter uses `lite-api.jup.ag` without a key and `api.jup.ag` with `JUPITER_API_KEY`; Birdeye history needs `BIRDEYE_API_KEY` and returns `503` without it (never synthetic in live mode). `MARKET_DATA_PROVIDER=live` uses Jupiter's trending list instead and is required when `HELIUS_WEBHOOK_SECRET` is set; indexed mint detail, Pulse and candles still come from Postgres.

`GET /health` reports the market-data provider. Clients subscribe on `/ws` to `pulse`, `token:<mint>:trades` or `token:<mint>:price`; unindexed price subscriptions are polled in bounded batches. See [chain ingest and simulator](ingest.md) for the event flow and retention.

## Auth

| Variable | Purpose |
| --- | --- |
| `PRIVY_APP_ID` | Verifies Privy access tokens; without it authenticated routes return `503` |
| `PRIVY_APP_SECRET` | Optional server-side linked Solana wallet discovery; without it wallets stay unlinked |
| `PRIVY_VERIFICATION_KEY` | Optional pinned verification key instead of fetching JWKS |

## Swaps and sponsorship

- `JUPITER_BASE_URL`: defaults to `https://api.jup.ag`; `JUPITER_API_KEY` sets the `x-api-key` header when configured. Swap previews use live Jupiter, not demo quotes.
- `SPONSOR_ENABLED`: boolish (`true`/`false`/`1`/`0`), default `false`. With matching keys, wires the validating sponsor; otherwise build/submit return `503 trading_disabled`. Public quotes still work. Redis key `sponsor:kill` immediately blocks new sponsorship (delete manually after investigating).
- `FEE_PAYER_PUBKEY`: sponsor wallet address. `FEE_PAYER_SECRET`: development-only base58 64-byte secret or JSON 64-byte array; rejected outside `NODE_ENV=development`. Startup refuses a public-key mismatch. Neither is used by the disabled sponsor. Production managed signing is not yet implemented.
- `MAX_SLIPPAGE_BPS`: default `300`, client default `50`. `MAX_PRICE_IMPACT_PCT`: default `3` percentage points.
- `MAX_CU_PRICE_MICROLAMPORTS`: default `2000000`; `MAX_LAMPORTS_PER_TX`: default `10000000` (fees plus rent); `DAILY_SPEND_CAP_SOL`: default `1` (reserved globally before signing; exceeding it latches the Redis kill switch).
- `SPONSOR_REFERRAL_ACCOUNT` and `SPONSOR_REFERRAL_FEE_BPS` (50–255, default 50): Jupiter referral project account and requested fee. Required for sponsorship economics; referral/treasury keys must be separate from the SOL-only fee payer. Live market data must value the input mint and SOL; mock or missing prices fail closed. Users need ≥5 USDC and swaps ≥$5; estimated referral proceeds (80% integrator share) must cover gas/rent.

The sponsor checks v0/legacy messages, ALTs, programs/accounts/instructions, token extensions, message identity and user signatures; Redis atomically claims issued records and reserves quotas/spend before co-signing. It simulates at issue and co-sign, verifying payer and user balance bounds. JupiterZ and native-SOL output routes fail closed in this version; the [fee-payer security policy](fee-payer-security-policy.md#implementation-map) lists every deliberate restriction and operational gap.

Postgres persists issued swaps and execution outcomes; Redis enforces quote/issue limits (30/min per IP and authenticated issuing user), sponsorship quotas and the kill switch. Security tests use generated real Solana messages and fake chain state; Redis Lua integration tests use **local Redis database 15**, and repository tests need Postgres.

Routes: public `GET /v1/swaps/quote`, authenticated `POST /v1/swaps`, `POST /v1/swaps/{requestId}/submit` and `GET /v1/swaps/{requestId}`. See [Trade](flows.md#trade-quote-review-sign-receipt).

## Trade indexing and portfolios

| Variable | Purpose |
| --- | --- |
| `HELIUS_API_KEY` | Helius management API key for `bun run helius:sync` |
| `HELIUS_WEBHOOK_SECRET` | Exact Authorization header expected on webhook delivery; enables indexed Redis rankings when set |
| `HELIUS_WEBHOOK_URL` | Public HTTPS callback, including `/v1/webhooks/helius`, used by sync |
| `SOLANA_RPC_URL` | JSON-RPC endpoint for linked-wallet USDC, USDT and native SOL balances |

To go live: migrate Postgres, run Redis, configure Privy and live market data, set the Helius API key, strong webhook secret and public HTTPS callback URL, then run `bun run helius:sync` after wallets are linked. **Rerun sync whenever linked wallets change**; it is deliberately not called in the sign-in request path (external management calls cost credits and can fail). Sync matches the callback URL, creates or updates an enhanced `ANY` webhook, and refuses empty wallet lists. No historical trades are backfilled. Never log management responses: they may contain the webhook secret.

The [current Helius reference](https://www.helius.dev/docs/api-reference/webhooks/llms.txt) documents `https://mainnet.helius-rpc.com/v0/webhooks` (rather than the older `api-mainnet` hostname), with GET/POST and PUT `/{webhookID}`. The sync script uses that base. [Request fields](https://www.helius.dev/docs/api-reference/webhooks/create-webhook) include `webhookURL`, `accountAddresses`, `transactionTypes`, `webhookType`, `authHeader`.

Helius receives `202 {queued: n}`, which acknowledges accepted transactions, not completed indexing. Duplicate signatures count in `n` but share one queue job. Completed trade jobs are kept for 7 days and failed ones for 30 days for deduplication and diagnosis; PostgreSQL trade uniqueness still prevents double accounting after they are removed.

Authenticated endpoints: `GET /v1/me/portfolio`, `GET /v1/me/portfolio/history?range=7d|30d|all` and `GET /v1/me/trades?limit=25&cursor=...`. The worker takes daily UTC equity snapshots for users with positions or linked Solana wallets (including cash-only users). Equity includes open positions plus linked-wallet USDC, USDT (1 USD each) and native SOL at the current SOL price; `usdcBalance` remains USDC only. Missing or zero SOL prices value native SOL cash at zero. The API rebuilds rankings at startup and every 60 seconds and refreshes a user's rankings after each indexed trade. WS `leaderboard:global` sends `{window,updatedAt}` invalidations; refetch `GET /v1/leaderboard`.

Limitations:

- Only one non-quote token against USDC/USDT/SOL is indexed; transfers and failed transactions are skipped.
- Native SOL fees are added back, wSOL is merged with SOL, and SOL legs use the opening SOL/USD price of the trade's UTC minute, persisted with the fill. Historical pricing for linked wallets requires Birdeye; missing history is retried, never replaced with the spot price.
- Unknown market prices fall back to average cost (zero unrealized PnL). RPC failures log and omit only the affected wallet/asset.
- Tokens acquired before indexing or delivered out of order have unknown (zero) basis; sells without indexed holdings record zero realized PnL. Transactions are not reordered.
- Seeded leaderboard pages stay explicitly demo-labelled; indexed rankings never fall back to synthetic entries on Redis failure.

## Processes and Docker

| Process | Development | Production | Responsibility |
| --- | --- | --- | --- |
| API | `bun run dev:api` | `bun run start:api` | REST, OpenAPI, webhook validation and enqueue on `PORT` |
| WS | `bun run dev:ws` | `bun run start:ws` | `/ws` and `GET /health` on `WS_PORT` |
| Worker | `bun run dev:worker` | `bun run start:worker` | Trade indexing, leaderboard rebuilds, daily snapshots |
| Feed | `bun run dev:feed` | `bun run start:feed` | Market ticks; a Redis lease elects one active ingester |

All processes share `DATABASE_URL` and `REDIS_URL` and handle SIGINT/SIGTERM. Run `bun run db:migrate` once before deploying. The API does not serve `/ws`; point agele-web's `NEXT_PUBLIC_WS_URL` at the gateway (`ws://localhost:4001/ws` locally, `wss://` in production).

`docker compose up -d` starts only Postgres and Redis (`--profile observability` adds Jaeger). To run the apps in containers:

```bash
docker compose --profile apps build
docker compose --profile apps run --rm api bun run db:migrate
docker compose --profile apps up -d
```

The [Dockerfile](../Dockerfile) has independent `api`, `ws`, `worker` and `feed` targets. Production manifests live in [jog01/agele-infra](https://github.com/jog01/agele-infra).
