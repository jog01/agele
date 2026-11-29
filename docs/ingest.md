# Chain ingest and demo simulator

`src/services/chain-ingest/events.ts` is shared by chain sources and the sink.
`ChainEventSource.run(sink, signal)` emits `TokenLaunched`, SOL-quoted `Trade` and
`Migrated` events in ascending (slot, transaction index, event index) order.
The sink validates events, then commits each batch as a transaction. Receipts
are keyed by (source, signature, event index) to prevent replays from
double-counting trades, volume or candles. Supply and missing block times are
resolved from Solana RPC for the live source; the simulator supplies both locally.

`createChainIngest` uses [the Yellowstone source selector](yellowstone-indexer.md)
to choose the source, SOL/USD quote and chain facts together. Without both
Yellowstone credentials it uses the simulator, local facts and a repeatable
mean-reverting walk around $180. With both, it uses finalized Solana events,
`JupiterSolUsdPrice` (the current wSOL quote from Jupiter Price V3), and
`RpcChainFacts`. Live trades and migrations for a mint without an indexed launch
are ignored until its launch is indexed; unindexed tokens still use upstream
market data. The feed rejects batches when its lease is lost so Yellowstone
does not acknowledge writes that did not commit.
Launch metadata resolves from HTTPS, IPFS via a gateway, or data JSON,
and is cached on the token row. Remote metadata requests have a 3-second timeout,
128 KiB limit, public IPv4-only DNS, and no redirects. Missing/invalid metadata
falls back to the mint as the name and a null image.

```mermaid
flowchart LR
  D[Demo simulator] --> S[Canonical ChainEventSink]
  Y[Yellowstone adapter] -. same contract .-> S
  S --> P[(Postgres: tokens, trades, receipts, 1m candles)]
  S --> R[Redis EventPublisher]
  P --> A[Indexed REST provider]
  U[Jupiter / Birdeye / Solana RPC] --> A
  R --> W[WS gateways]
  A --> C[Clients]
  W --> C
```

## Trade, candles and realtime

The [REST contract](../openapi.json) exposes `GET /v1/tokens/{mint}` as
`Token`, `GET /v1/tokens/{mint}/candles` as `{candles: Candle[]}`, and
`GET /v1/tokens/{mint}/trades` as `{trades: Trade[]}`. Subscribe on
`/ws` to `token:<mint>:trades` for a `Trade` payload or
`token:<mint>:price` for `{mint, priceUsd, marketCapUsd, time}`.

Prices are SOL lamports / 1e9, divided by token UI amount, multiplied by SOL/USD.
Volumes are USD. One-minute candles update on every newly accepted trade;
older fills can adjust the open, close, high or low, using event order for ties
at the same Unix second. Higher intervals aggregate minute buckets in SQL.
Holders are positive indexed net trade positions, not wallet balances. Indexed
liquidity is an estimate from cumulative net USD inflows on both sides of the
pool, not on-chain TVL; deposits/withdrawals are not in the event contract.

```mermaid
sequenceDiagram
  participant S as Chain source
  participant I as IngestService
  participant P as Postgres
  participant R as Redis
  participant W as WS gateway
  S->>I: Trade (raw amounts and event position)
  I->>P: Insert scoped receipt
  alt Already seen
    P-->>I: No row inserted
  else New receipt
    I->>P: Save fill, update token and upsert minute candle
    P-->>I: Commit
    I->>R: Token price/trade and rate-limited Pulse upsert
    R->>W: Forward to subscribed clients
  end
```

The feed checks the Redis lease before each batch and aborts/awaits its source
on loss or shutdown. On an empty demo store, the simulator backfills three
hours in batches and launches tokens every ten minutes afterward.
On restart, it rebuilds reserves, trader balances and market state for the
latest 48 demo mints from persisted trades and resumes after the chain tip.
Backfill is deterministic within each five-minute start epoch; live transactions
always get fresh signatures. Historical
fills are available via REST but are not broadcast to WS clients. Tokens use
[recorded pump.fun mints, labels and bundled logos](demo-market-data.md#recorded-pumpfun-launches).
Pool addresses and trade signatures are simulated with source `demo` and a
reusable trader wallet pool. A pump.fun-style curve starts with
30 virtual SOL and 1.073B virtual tokens; it graduates at 85 net real SOL,
then continues on a simulated PumpSwap pool.

## Pulse

`GET /v1/pulse?limit=30` returns `source` (`demo` or `indexed`) and the arrays
`new`, `finalStretch` and `migrated`. Limits (1–100) apply per lane. New sorts
by launch time descending, Final stretch by curve progress descending and
Migrated by migration time descending. Timestamps are Unix seconds.

```mermaid
stateDiagram-v2
  [*] --> New: TokenLaunched
  New --> FinalStretch: progress reaches 7000 bps
  FinalStretch --> New: progress falls below 7000 bps
  New --> Migrated: Migrated
  FinalStretch --> Migrated: Migrated
```

On `pulse`, WS pushes `{type:"upsert", stage, token}` at most once per second per
mint, or `{type:"migrated", mint, migratedVenue, migratedAt}` on a migration.
WS is ephemeral: reconnect by fetching the full Pulse board and any open
trade/candle views. Postgres remains authoritative if realtime delivery fails.
