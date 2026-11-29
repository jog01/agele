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

Demo and live use the same response schemas. See [OpenAPI](../openapi.json) for query parameters and exact fields.

| Endpoint | Response and demo behavior |
| --- | --- |
| `GET /v1/tokens/{mint}` | `Token` includes identity, `priceUsd`, `marketCapUsd`, `liquidityUsd`, `volume24hUsd`, and `holders`. Recorded metrics include native SOL. |
| `GET /v1/tokens/search`; `GET /v1/search` | `{tokens: Token[]}`; combined search adds `traders` and `tokensUnavailable`. Recorded results use the same quote as token detail. |
| `GET /v1/tokens/{mint}/candles` | `{candles: [{time, open, high, low, close, volume}]}`. OHLCV is on the current timeline; `time` is the bucket start in Unix seconds. |
| `GET /v1/tokens/{mint}/trades`; `GET /v1/feed` | `{trades: Trade[]}`; the feed returns `{items: FeedItem[], nextCursor}`. Demo trades use replay prices at execution time. |
| `GET /v1/traders/{wallet}`; `GET /v1/traders/{wallet}/positions/{mint}` | `TraderProfile` includes current open positions; `TraderPosition` includes fills and PnL. Fills keep their execution prices. |
| `GET /v1/traders/{wallet}/portfolio/history` | `{points: [{time, valueUsd}], changeUsd?, changePct?}`; the latest demo point reflects current holdings at current replay prices. |

The feed publishes recorded trade updates for subscribed `token:<mint>:trades` topics, including SOL, with the same `Trade` shape and IDs as REST. REST candle snapshots remain the source for recorded OHLCV.

On API startup, legacy seed fills are repriced in place, position accounting is rebuilt, and daily and hourly snapshots are revalued using all demo fills executed by each snapshot time. When the feed simulator resumes, it reprices stored demo chain trades from their SOL legs and updates dependent candles and latest quotes. Live rows and providers, including quotes for real wallet balances, and response shapes are unchanged.
