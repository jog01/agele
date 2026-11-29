import { notFound } from "../../lib/errors";
import { hash, mulberry32 } from "../../lib/prng";
import type { IntervalValue, TokenDto, TokenHoldersDto, TradeDto } from "../../schemas/token";
import { demoCandles, demoMetrics, demoPrice, demoTradeSize } from "./demo-replay";
import type { MarketDataProvider } from "./provider";

type Seed = Pick<TokenDto, "mint" | "symbol" | "name" | "decimals"> & {
  icon: string;
};

const SEEDS: Seed[] = [
  {
    mint: "So11111111111111111111111111111111111111112",
    symbol: "SOL",
    icon: "79a96c7b893fd899512411dd07a8adf6f9e26dd135989f51d46ddb50f0b8bb6c",
    name: "Wrapped SOL",
    decimals: 9,
  },
  {
    mint: "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN",
    symbol: "JUP",
    icon: "12254fdd34fa9a0ad62075bd3872df61e28584f9519fe00c744b71b514d4c3d7",
    name: "Jupiter",
    decimals: 6,
  },
  {
    mint: "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263",
    symbol: "BONK",
    icon: "7461f749f396872bdba0559323970190e22056d87f08792ce597c00f3c23a6d0",
    name: "Bonk",
    decimals: 5,
  },
  {
    mint: "EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm",
    symbol: "WIF",
    icon: "485a5bf35f136e6a00400c38e1f9a40dd1289c98bbe52eed6da47378f065c4bc",
    name: "dogwifhat",
    decimals: 6,
  },
  {
    mint: "6p6xgHyF7AeE6TZkSmFsko444wqoP15icUSqi2jfGiPN",
    symbol: "TRUMP",
    icon: "e142362a7cf11f8765782343c1de0087c7c046c5a0b0a3ad2c301719858ff769",
    name: "OFFICIAL TRUMP",
    decimals: 6,
  },
  {
    mint: "2zMMhcVQEXDtdE6vsFS7S7D5oUodfJHE8vd1gnBouauv",
    symbol: "PENGU",
    icon: "108a00de537962c1ee525997222af5639243507d92d4a7a116deb77226f7bf87",
    name: "Pudgy Penguins",
    decimals: 6,
  },
  {
    mint: "HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3",
    symbol: "PYTH",
    icon: "2e7287e5e03af0bdcbc4e442da5f687d3b5d28836b958a926302a5aff7d6accd",
    name: "Pyth Network",
    decimals: 6,
  },
  {
    mint: "pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn",
    symbol: "PUMP",
    icon: "e426066c7221bda4e28418128a96a2bf9075656abcc82c2955326acda605feec",
    name: "Pump",
    decimals: 6,
  },
];

const TRADER_ALPHABET = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";

export class MockMarketDataProvider implements MarketDataProvider {
  readonly name = "mock";

  constructor(private readonly now: () => number = () => Date.now()) {}

  async listTrending(limit: number) {
    const all = SEEDS.map((s) => this.toToken(s));
    return all.sort((a, b) => b.volume24hUsd - a.volume24hUsd).slice(0, limit);
  }

  async getToken(mint: string) {
    const seed = SEEDS.find((s) => s.mint === mint);
    return seed ? this.toToken(seed) : null;
  }

  async searchTokens(query: string) {
    const prefix = query.toLowerCase();
    return SEEDS.filter(
      ({ mint, name, symbol }) =>
        mint === query || name.toLowerCase().startsWith(prefix) || symbol.toLowerCase().startsWith(prefix),
    ).map((seed) => this.toToken(seed));
  }

  async getHistoricalPriceUsd(mint: string, time: number) {
    return demoPrice(mint, time);
  }

  async getCandles(mint: string, interval: IntervalValue, limit: number) {
    return demoCandles(mint, interval, limit, this.now() / 1000);
  }

  async getRecentTrades(mint: string, limit: number) {
    const seed = SEEDS.find((s) => s.mint === mint);
    if (!seed) return [];
    const nowSec = Math.floor(this.now() / 1000);
    const trades: TradeDto[] = [];
    for (let i = 0; i < limit; i++) trades.push(this.tradeAt(seed, nowSec - i * 7, i));
    return trades;
  }

  /** One synthetic trade for the live feed. */
  tradeAt(seed: Seed | string, time: number, salt = 0): TradeDto {
    const s = typeof seed === "string" ? SEEDS.find((x) => x.mint === seed) : seed;
    if (!s) throw new Error(`unknown mint ${seed}`);
    const rand = mulberry32(hash(`${s.mint}:${time}:${salt}`));
    const price = demoPrice(s.mint, time)!;
    const amountUsd = Math.round(demoTradeSize(s.mint, rand()) * 100) / 100;
    const trader = Array.from(
      { length: 44 },
      () => TRADER_ALPHABET[Math.floor(rand() * TRADER_ALPHABET.length)],
    ).join("");
    return {
      signature: `mock${hash(`${s.mint}${time}${salt}`).toString(36)}${Math.floor(rand() * 1e9).toString(36)}`,
      mint: s.mint,
      side: rand() > 0.45 ? "buy" : "sell",
      trader,
      tokenAmount: amountUsd / price,
      amountUsd,
      priceUsd: price,
      time,
    };
  }

  static readonly mints = SEEDS.map((s) => s.mint);

  async getHolders(mint: string, limit: number): Promise<TokenHoldersDto> {
    const seed = SEEDS.find((s) => s.mint === mint);
    if (!seed) throw notFound("Token");
    const token = this.toToken(seed);
    const { supply } = demoMetrics(mint, this.now() / 1000)!;
    const rand = mulberry32(hash(`${mint}:holders`));
    const holders = Array.from({ length: 20 }, (_, i) => {
      const pctSupply = 8 / (i + 1);
      const amount = (supply * pctSupply) / 100;
      return {
        rank: i + 1,
        wallet: Array.from(
          { length: 44 },
          () => TRADER_ALPHABET[Math.floor(rand() * TRADER_ALPHABET.length)],
        ).join(""),
        amount,
        pctSupply,
        valueUsd: amount * token.priceUsd,
        isPool: false,
      };
    });
    return {
      mint,
      totalHolders: token.holders,
      top10Pct: holders.slice(0, 10).reduce((sum, h) => sum + h.pctSupply, 0),
      holders: holders.slice(0, limit),
      updatedAt: Math.floor(this.now() / 1000),
    };
  }

  private toToken(s: Seed): TokenDto {
    const { supply: _, ...metrics } = demoMetrics(s.mint, this.now() / 1000)!;
    return {
      mint: s.mint,
      symbol: s.symbol,
      name: s.name,
      decimals: s.decimals,
      imageUrl: `https://static.datapi.jup.ag/token-icons/${s.icon}.webp`,
      ...metrics,
    };
  }
}
