# Demo market data

`CHAIN_SOURCE=demo` replays recorded price history without provider keys. The fixture covers all eight seeded mints, **including SOL**, over 31 UTC days in October 2026. It contains 44,640 one-minute and 8,928 five-minute OHLCV candles per mint.

```mermaid
flowchart LR
  A[Binance Vision spot OHLCV] --> C[Checked-in gzip fixture]
  B[Jupiter Tokens V2 metadata] --> C
  C --> D[Deterministic UTC replay clock]
  D --> E[Shared minute price and OHLCV lookup]
  E --> F[Token detail, search, candles]
  E --> G[Seeded trades and feed]
  E --> H[Portfolio and position replay]
  E --> I[Trade-time SOL/USD]
  I --> J[SOL-priced simulated launches via chain ingest]
```

## Recording

From the repository root, run:

```sh
python3 scripts/record-demo-market.py --month 2026-10 --replay-end 2026-11-29
```

This fetches the public Binance Vision spot archives for SOL, JUP, BONK, WIF, TRUMP, PENGU, PYTH, and PUMP. USDT prices and quote volume are used as USD proxies. Birdeye OHLCV requires a key and Jupiter's keyless API does not provide the required history. Keyless Jupiter Tokens V2 supplies circulating supply, holder count and liquidity at record time. The recorder rejects missing or misaligned candles. Re-recording the same month preserves recorded exchange history, but refreshes the Jupiter snapshot.

The replay phase is anchored at a fixed UTC timestamp, not at process startup. The bars run forward, then backward with open and close exchanged, so the turn does not splice opposite ends of the recording. API candles are timestamped in the current UTC window; forming candles only include replay minutes up to the current minute. Historical prices are replayed one-minute closes. The volume is recorded quote volume; market cap uses replay price times circulating supply and liquidity is scaled from the recorded snapshot. Typical synthetic trades use observed average trade-size percentiles; seeded positions can be larger than an individual exchange print and are capped relative to recorded daily volume. Generated meme-coin purchases and sales are still denominated in SOL.

## API contract

There is no response-shape change. See [OpenAPI](../openapi.json) for query parameters and schemas.

| Endpoint | Demo behavior |
| --- | --- |
| `GET /v1/tokens/{mint}`, `GET /v1/tokens/search`, `GET /v1/search` | The seeded mint quote and metrics come from the replay, including SOL aliases. |
| `GET /v1/tokens/{mint}/candles` | OHLCV is shifted to the current timeline; `time` remains the bucket start in Unix seconds. |
| `GET /v1/tokens/{mint}/trades`, `GET /v1/feed` | A demo trade is valued with the replay price at its execution time. |
| `GET /v1/traders/{wallet}`, `GET /v1/traders/{wallet}/portfolio/history`, `GET /v1/traders/{wallet}/positions/{mint}` | Seeded portfolio and replay valuations use the same source; position fills keep their execution prices. |

On API startup, legacy seed fills are repriced in place, position accounting is rebuilt, and daily and hourly snapshots are revalued using all demo fills executed by each snapshot time. When the feed simulator resumes, it reprices stored demo chain trades from their SOL legs and updates dependent candles and latest quotes. Live rows and providers, including quotes for real wallet balances, and response shapes are unchanged.
