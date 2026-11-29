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

## Recorded pump.fun launches

```mermaid
flowchart LR
  A[Jupiter verified pump.fun identities] --> B[Pump.fun and Solana RPC metadata]
  B --> C[IPFS image or Jupiter mirror fallback]
  C --> D[Gzip fixture and checked-in WebP logos]
  D --> E[Deterministic demo launch loop]
  E --> F[SOL-denominated chain simulator]
  D --> G[Backend logo route]
  F --> H[Token detail, search and feed]
  G --> H
```

Run `python3 scripts/record-demo-launches.py` from the root with Pillow
installed. The keyless Jupiter Tokens V2 verified list supplies the real mint,
name, ticker, decimals and creator. The recorder looks up the token's metadata
URI via pump.fun's public listing or the on-chain Metaplex account, checks its
image on public IPFS gateways, and uses Jupiter's image mirror only when the
metadata image cannot be retrieved. Unreadable and duplicate logos and risky
labels are excluded. The fixture records the original image URL, metadata URI
when available, and the first pool's timestamp when recorded by Jupiter.
Each retained logo is bundled as a 128×128 WebP. No third-party requests are
needed to serve simulator launch images.

The launch archive uses public Solana JSON-RPC to recover Pump.fun CreateEvent
and SOL-denominated TradeEvents from each candidate's bonding curve. It keeps
the first two hours, the first 1,000 trades, or the curve's completion, whichever
comes first. Mints without a recoverable CreateEvent and contiguous early
history are excluded rather than given synthetic backfill. The metadata-only
candidate roster is separate from the verified launch histories.

To regenerate the archive from the same set of candidates:

```sh
python3 scripts/record-demo-launches.py \
  --archive-from src/services/chain-ingest/demo-launch-candidates.json.gz \
  --archive-cache "$HOME/.cache/agele-launch-archive" \
  --output "$HOME/demo-launches-archive.json.gz"
```

The cache is optional. It retains downloaded transactions and historical block
order, so an interrupted run can resume partway through a mint. Completed
histories are kept separately by window and trade cap. Repeat `--archive-mint`
to reproduce a subset with the same cache.

The checked-in archive contains DOBBY, RAGEGUY, FAHHHH, ALPHA, BP, and
MOODANG: 582 verified trades in 60,688 compressed bytes. DOBBY, FAHHHH, and
BP replace VEIL, AgenC, and OFFCHAIN with on-chain trade spans of 4,055,
5,415, and 7,042 seconds respectively. CI requires a median of at least three
15-minute candles and at most one single-candle launch at startup. No trades
are added to extend the recorded span.

On initial startup, one demo launch is three minutes old and the others
are logarithmically spaced from 75 minutes to three days. Launches and visible trades go
through the same chain ingestion as subsequent events, with recorded time
offsets, trader, raw amounts and signatures; their USD amounts are quoted
against the SOL replay at the shifted time. No archive trades after the
startup clock are backfilled. The forward simulator then produces demo trades
and launches tokens from the separate metadata roster every ten minutes,
skipping archived mints so their startup history is not erased by the cadence.
Restarts resume persisted state and ingest archived launches missing from the
demo database, even when unrelated simulated markets already exist. Startup
keeps demo markets that already have the archived CreateEvent receipt.
Startup removes the superseded short archive histories; their mints remain
in the separate forward simulator roster.
For current archive mints without that receipt, it replaces any synthetic
demo trades and candles with the real replay. It leaves live indexed rows
alone.

Production startup with the demo chain requires `DEMO_ASSET_ORIGIN` to be
the public HTTPS API origin on both the API and feed processes.
The default for backend-only local testing is
`http://localhost:$PORT`. The public, allowlisted
`GET /demo/logos/{mint}.webp` route serves `image/webp`; unknown filenames
return 404. No response shape changes: token detail, search, and new-listing or
price-spike feed rows still use the existing `imageUrl` field.

All seeded traders use bundled 128×128 WebP avatars from Kenney's CC0
[Animal Pack Redux](https://opengameart.org/content/animal-pack-redux).
The [avatar fixture](../src/services/demo-avatars.json) records each source file
and license. Demo seeding refreshes persisted seeded avatar URLs without
changing real users. `GET /demo/avatars/{handle}.webp` uses the same asset origin
and returns 404 for unknown filenames. Feed authors, profiles, holders, search,
leaderboards and notification actors keep the existing `avatarUrl` field.

## API contract

Demo and live use the same response schemas. See [OpenAPI](../openapi.json) for query parameters and exact fields.

| Endpoint | Response and demo behavior |
| --- | --- |
| `GET /v1/tokens/trending` | `{tokens: Token[]}`; indexed demo discovery ranks recorded and simulator-launched tokens together by 24-hour volume. |
| `GET /v1/tokens/{mint}` | `Token` includes identity, `priceUsd`, `marketCapUsd`, `liquidityUsd`, `volume24hUsd`, and `holders`. Recorded metrics include native SOL. |
| `GET /v1/tokens/search`; `GET /v1/search` | `{tokens: Token[]}`; combined search adds `traders` and `tokensUnavailable`. Recorded results use the same quote as token detail. |
| `GET /v1/tokens/{mint}/candles` | `{candles: [{time, open, high, low, close, volume}]}`. `time` is the bucket start in Unix seconds. Simulator snapshots carry the previous price forward at zero volume over empty buckets between trades; a new market has no history before its first fill. |
| `GET /v1/tokens/{mint}/holders` | `totalHolders` matches the market holder count in token detail; `trackedHolders` counts Agele users with open indexed positions. `top10Pct` is the share of total supply held by the ten largest available owners in the requested scope, before filters and limit. Recorded demo tokens only list known seeded wallets in `scope=all`; their share is not market-wide concentration. |
| `GET /v1/tokens/{mint}/trades`; `GET /v1/feed` | `{trades: Trade[]}`; the feed returns `{items: FeedItem[], nextCursor}`. Demo trades use replay prices at execution time. |
| `GET /v1/traders/{wallet}`; `GET /v1/traders/{wallet}/positions/{mint}` | `TraderProfile` includes current open positions; `TraderPosition` includes fills and PnL. Fills keep their execution prices. |
| `GET /v1/traders/{wallet}/portfolio/history` | `{points: [{time, valueUsd}], changeUsd?, changePct?}`; the latest demo point reflects current holdings at current replay prices. |

The feed publishes recorded trade updates for subscribed `token:<mint>:trades` topics, including SOL, with the same `Trade` shape and IDs as REST. REST candle snapshots remain the source for recorded OHLCV.

Holder position PnL is `position.valueUsd + position.realizedProceedsUsd - position.investedUsd`. Unrealized PnL uses `position.remainingCostBasisUsd`, not lifetime buys. In `scope=all`, the outer `valueUsd` belongs to the market wallet; use the nested value when showing Agele position PnL.

On API startup, legacy seed fills are repriced in place, position accounting is rebuilt, and daily and hourly snapshots are revalued using all demo fills executed by each snapshot time. When the feed simulator resumes, it reprices stored demo chain trades from their SOL legs and updates dependent candles and latest quotes. Live rows and providers, including quotes for real wallet balances, and response shapes are unchanged.
