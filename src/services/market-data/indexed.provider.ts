import { and, between, desc, eq, gte, isNotNull, isNull, lt, sql } from "drizzle-orm";
import type { Db } from "../../db/client";
import { AppError } from "../../lib/errors";
import { chainCandles, chainTokens, chainTrades } from "../../models/chain";
import type { CandleDto, IntervalValue, PulseDto, TokenDto, TokenHoldersDto } from "../../schemas/token";
import type { SolUsdPrice } from "../chain-ingest/chain-facts";
import type { EventRef } from "../chain-ingest/events";
import {
  FINAL_STRETCH_BPS,
  holderPositions,
  readPulseToken,
  type TokenRow,
  tokenDto,
  tokenStats,
  uiAmount,
} from "../chain-ingest/market-read";
import { SOL_MINT } from "../helius-parser";
import { INTERVAL_SECONDS, type MarketDataProvider } from "./provider";

interface Options {
  source: EventRef["source"];
  solUsd: SolUsdPrice;
  upstream: MarketDataProvider;
  recorded?: MarketDataProvider;
  upstreamTrending?: boolean;
  now?: () => number;
}

const SOLANA_QUOTE_MAX_AGE_SECONDS = 5 * 60;
const SOL_SYMBOL = "SOL";
const SOL_NAME = "Solana";

function solToken(priceUsd: number): TokenDto {
  return {
    mint: SOL_MINT,
    symbol: SOL_SYMBOL,
    name: SOL_NAME,
    decimals: 9,
    imageUrl:
      "https://raw.githubusercontent.com/solana-labs/token-list/main/assets/mainnet/So11111111111111111111111111111111111111112/logo.png",
    priceUsd,
    priceChange24hPct: 0,
    marketCapUsd: 0,
    liquidityUsd: 0,
    volume24hUsd: 0,
    holders: 0,
  };
}

function hasIndexedMarketData(token: TokenRow | undefined): token is TokenRow {
  return !!token && (token.source === "demo" || token.lastTradeKey !== null || token.priceUsd > 0);
}

function fillDemoCandleGaps(candles: CandleDto[], seconds: number, limit: number): CandleDto[] {
  const last = candles.at(-1);
  if (!last) return candles;
  const start = last.time - (limit - 1) * seconds;
  const result: CandleDto[] = [];
  let previous: CandleDto | undefined;
  for (const candle of candles) {
    if (previous) {
      const price = previous.close;
      for (let time = Math.max(start, previous.time + seconds); time < candle.time; time += seconds) {
        result.push({ time, open: price, high: price, low: price, close: price, volume: 0 });
      }
    }
    if (candle.time >= start) result.push(candle);
    previous = candle;
  }
  return result;
}

export class IndexedMarketDataProvider implements MarketDataProvider {
  readonly name = "indexed";
  private readonly now: () => number;

  constructor(
    private readonly db: Db,
    private readonly options: Options,
  ) {
    this.now = options.now ?? Date.now;
  }

  private seconds() {
    return Math.floor(this.now() / 1000);
  }

  private tokens() {
    return this.db.select().from(chainTokens);
  }

  private async indexedToken(mint: string, source = this.options.source) {
    const [token] = await this.tokens().where(
      and(eq(chainTokens.source, source), eq(chainTokens.mint, mint)),
    );
    return token;
  }

  async getExternalToken(mint: string) {
    if (hasIndexedMarketData(await this.indexedToken(mint))) return null;
    return this.getFallbackToken(mint);
  }

  private async getFallbackToken(mint: string, external?: TokenDto | null): Promise<TokenDto | null> {
    const recorded = await this.options.recorded?.getToken(mint);
    if (recorded) return { ...recorded, name: mint === SOL_MINT ? SOL_NAME : recorded.name };
    if (mint !== SOL_MINT) return this.options.upstream.getToken(mint);
    if (this.options.source !== "demo") {
      const upstream = external === undefined ? await this.options.upstream.getToken(mint) : external;
      if (upstream) return upstream;
    }
    return solToken(await this.options.solUsd.getSolUsd(this.seconds()));
  }

  async getToken(mint: string) {
    const recorded = await this.options.recorded?.getToken(mint);
    if (recorded) return { ...recorded, name: mint === SOL_MINT ? SOL_NAME : recorded.name };
    const row = await this.indexedToken(mint);
    if (!row) return this.getFallbackToken(mint);
    if (!hasIndexedMarketData(row)) {
      const upstream = await this.getFallbackToken(mint);
      if (upstream) return upstream;
    }
    return tokenDto(row, await tokenStats(this.db, row, this.seconds()));
  }

  async getIndexedSolanaQuote(mint: string) {
    const row = await this.indexedToken(mint, "solana");
    if (!row || !Number.isFinite(row.priceUsd) || row.priceUsd <= 0) return null;
    const now = this.seconds();
    const [stats, matchingTrades] = await Promise.all([
      tokenStats(this.db, row, now),
      row.lastTradeKey === null
        ? []
        : this.db
            .select({ time: chainTrades.time })
            .from(chainTrades)
            .where(
              and(
                eq(chainTrades.source, row.source),
                eq(chainTrades.mint, mint),
                eq(chainTrades.orderKey, row.lastTradeKey),
                between(chainTrades.time, now - SOLANA_QUOTE_MAX_AGE_SECONDS, now),
              ),
            )
            .limit(1),
    ]);
    return { token: tokenDto(row, stats), fresh: matchingTrades.length > 0 };
  }

  async getHistoricalPriceUsd(mint: string, minute: number) {
    const recorded = await this.options.recorded?.getHistoricalPriceUsd(mint, minute);
    if (recorded != null) return recorded;
    if (mint === SOL_MINT && this.options.source === "demo") return this.options.solUsd.getSolUsd(minute);
    const token = await this.indexedToken(mint);
    if (!hasIndexedMarketData(token)) return this.options.upstream.getHistoricalPriceUsd(mint, minute);
    const [candle] = await this.db
      .select({ open: chainCandles.open })
      .from(chainCandles)
      .where(
        and(
          eq(chainCandles.source, token.source),
          eq(chainCandles.mint, mint),
          eq(chainCandles.time, minute),
        ),
      );
    return candle?.open ?? null;
  }

  async listTrending(limit: number) {
    if (this.options.upstreamTrending) return this.options.upstream.listTrending(limit);
    const now = this.seconds();
    const recorded = (await this.options.recorded?.listTrending(limit)) ?? [];
    const recordedMints = new Set(recorded.map(({ mint }) => mint));
    const rows = await this.tokens()
      .where(eq(chainTokens.source, this.options.source))
      .orderBy(
        sql`(select coalesce(sum(amount_usd), 0) from chain_trades
        where source = ${chainTokens.source} and mint = ${chainTokens.mint} and time >= ${now - 86_400}) desc`,
        desc(chainTokens.launchedAt),
        chainTokens.mint,
      )
      .limit(limit);
    const indexed = await Promise.all(
      rows
        .filter(({ mint }) => !recordedMints.has(mint))
        .map(async (row) => tokenDto(row, await tokenStats(this.db, row, now))),
    );
    return recorded.length
      ? [...recorded, ...indexed].sort((a, b) => b.volume24hUsd - a.volume24hUsd).slice(0, limit)
      : indexed;
  }

  async searchTokens(query: string) {
    return (await this.searchTokensWithStatus(query)).tokens;
  }

  async searchTokensWithStatus(query: string) {
    const prefix = query.toLowerCase();
    const rows = await this.tokens()
      .where(
        and(
          eq(chainTokens.source, this.options.source),
          sql`(${chainTokens.mint} = ${query} or starts_with(lower(${chainTokens.symbol}), ${prefix}) or starts_with(lower(${chainTokens.name}), ${prefix}))`,
        ),
      )
      .orderBy(desc(sql`${chainTokens.mint} = ${query}`), desc(chainTokens.launchedAt), chainTokens.mint)
      .limit(30);
    const matchesSol =
      query === SOL_MINT ||
      SOL_SYMBOL.toLowerCase().startsWith(prefix) ||
      SOL_NAME.toLowerCase().startsWith(prefix);
    let tokensUnavailable = false;
    const recorded = (await this.options.recorded?.searchTokens?.(query)) ?? [];
    const upstream =
      (await this.options.upstream.searchTokens?.(query).catch((err: unknown) => {
        if (!rows.length && !matchesSol && !recorded.length) throw err;
        tokensUnavailable = true;
        return [];
      })) ?? [];
    const now = this.seconds();
    const upstreamByMint = new Map(upstream.map((token) => [token.mint, token]));
    const indexed = await Promise.all(
      rows.map(async (row) => {
        const external = upstreamByMint.get(row.mint);
        if (external && !hasIndexedMarketData(row)) return external;
        return tokenDto(row, await tokenStats(this.db, row, now));
      }),
    );
    const tokens = new Map<string, TokenDto>();
    for (const token of [...recorded, ...indexed, ...upstream]) {
      if (!tokens.has(token.mint)) tokens.set(token.mint, token);
    }
    if (this.options.recorded) {
      await Promise.all(
        [...tokens.values()].map(async (match) => {
          const token = await this.options.recorded?.getToken(match.mint);
          if (token) tokens.set(match.mint, { ...token, name: match.name });
        }),
      );
    }
    const solMatch = tokens.get(SOL_MINT);
    if (matchesSol || solMatch) {
      const row = rows.find(({ mint }) => mint === SOL_MINT) ?? (await this.indexedToken(SOL_MINT));
      let sol = solMatch ?? solToken(0);
      if (!this.options.recorded && hasIndexedMarketData(row)) {
        sol = solMatch
          ? { ...solMatch, priceUsd: row.priceUsd }
          : tokenDto(row, await tokenStats(this.db, row, now));
      } else {
        try {
          sol = (await this.getFallbackToken(SOL_MINT, upstreamByMint.get(SOL_MINT) ?? null)) ?? sol;
        } catch {
          tokensUnavailable = true;
        }
      }
      if (matchesSol) tokens.set(SOL_MINT, { ...sol, symbol: SOL_SYMBOL, name: SOL_NAME });
      else if (solMatch) tokens.set(SOL_MINT, { ...solMatch, priceUsd: sol.priceUsd });
    }
    const exact = tokens.get(query);
    tokens.delete(query);
    return { tokens: exact ? [exact, ...tokens.values()] : [...tokens.values()], tokensUnavailable };
  }

  async listPulse(limit: number): Promise<PulseDto> {
    const source = eq(chainTokens.source, this.options.source);
    const active = isNull(chainTokens.migratedAt);
    const now = this.seconds();
    const [fresh, stretch, migrated] = await Promise.all([
      this.tokens()
        .where(and(source, active, lt(chainTokens.curveProgressBps, FINAL_STRETCH_BPS)))
        .orderBy(desc(chainTokens.launchedAt), chainTokens.mint)
        .limit(limit),
      this.tokens()
        .where(and(source, active, gte(chainTokens.curveProgressBps, FINAL_STRETCH_BPS)))
        .orderBy(desc(chainTokens.curveProgressBps), desc(chainTokens.launchedAt), chainTokens.mint)
        .limit(limit),
      this.tokens()
        .where(and(source, isNotNull(chainTokens.migratedAt)))
        .orderBy(desc(chainTokens.migratedAt), chainTokens.mint)
        .limit(limit),
    ]);
    const map = (rows: typeof fresh) => Promise.all(rows.map((row) => readPulseToken(this.db, row, now)));
    const [freshTokens, stretchTokens, migratedTokens] = await Promise.all([
      map(fresh),
      map(stretch),
      map(migrated),
    ]);
    return {
      source: this.options.source === "demo" ? "demo" : "indexed",
      new: freshTokens,
      finalStretch: stretchTokens,
      migrated: migratedTokens,
    };
  }

  async getCandles(mint: string, interval: IntervalValue, limit: number) {
    const recorded = await this.options.recorded?.getCandles(mint, interval, limit);
    if (recorded?.length) return recorded;
    const token = await this.indexedToken(mint);
    if (!hasIndexedMarketData(token)) {
      if (mint === SOL_MINT && this.options.solUsd.getCandles)
        return this.options.solUsd.getCandles(interval, limit, this.seconds());
      return this.options.upstream.getCandles(mint, interval, limit);
    }
    const seconds = INTERVAL_SECONDS[interval];
    const result =
      interval === "1m"
        ? await this.db.execute<CandleDto>(sql`
        select time::float8, open, high, low, close, volume from chain_candles_1m
        where source = ${token.source} and mint = ${mint} order by time desc limit ${limit}
      `)
        : await this.db.execute<CandleDto>(sql`
      select bucket::float8 as time, (array_agg(open order by time))[1] as open,
        max(high) as high, min(low) as low, (array_agg(close order by time desc))[1] as close, sum(volume) as volume
      from (select *, time / ${seconds}::bigint * ${seconds}::bigint as bucket from chain_candles_1m
        where source = ${token.source} and mint = ${mint}) candles
      group by bucket order by bucket desc limit ${limit}
    `);
    const candles = [...result].reverse();
    return token.source === "demo" ? fillDemoCandleGaps(candles, seconds, limit) : candles;
  }

  async getRecentTrades(mint: string, limit: number) {
    const recorded = await this.options.recorded?.getRecentTrades(mint, limit);
    if (recorded?.length) return recorded;
    if (this.options.source === "demo" && mint === SOL_MINT && recorded) return recorded;
    const token = await this.indexedToken(mint);
    if (!hasIndexedMarketData(token)) return this.options.upstream.getRecentTrades(mint, limit);
    const rows = await this.db
      .select()
      .from(chainTrades)
      .where(and(eq(chainTrades.source, token.source), eq(chainTrades.mint, mint)))
      .orderBy(desc(chainTrades.time), desc(chainTrades.orderKey))
      .limit(limit);
    return rows.map((row) => ({
      mint,
      signature: row.signature,
      side: row.side,
      trader: row.trader,
      time: row.time,
      tokenAmount: uiAmount(row.tokenAmountRaw, token.decimals),
      amountUsd: row.amountUsd,
      priceUsd: row.priceUsd,
    }));
  }

  async getHolders(mint: string, limit: number): Promise<TokenHoldersDto> {
    const recorded = await this.options.recorded?.getToken(mint);
    if (this.options.source === "demo" && recorded) {
      const rows = await this.db.execute<{ wallet: string; quantity: string; total: number }>(sql`
        select u.wallet_address as wallet, p.quantity, count(*) over ()::int as total
        from positions p join users u on u.id = p.user_id
        where p.mint = ${mint} and p.quantity > 0 and u.demo and u.wallet_address is not null
        order by p.quantity desc, u.wallet_address limit ${Math.max(limit, 10)}
      `);
      const supply = recorded.priceUsd > 0 ? recorded.marketCapUsd / recorded.priceUsd : 0;
      const holders = rows.map(({ wallet, quantity }, index) => {
        const amount = Number(quantity);
        return {
          rank: index + 1,
          wallet,
          amount,
          pctSupply: supply ? (amount / supply) * 100 : 0,
          valueUsd: amount * recorded.priceUsd,
        };
      });
      return {
        mint,
        totalHolders: rows[0]?.total ?? 0,
        top10Pct: holders.slice(0, 10).reduce((sum, holder) => sum + holder.pctSupply, 0),
        holders: holders.slice(0, limit),
        updatedAt: this.seconds(),
      };
    }
    const token = await this.indexedToken(mint);
    const knownMint = token !== undefined;
    if (!hasIndexedMarketData(token)) {
      if (mint !== SOL_MINT || this.options.source !== "demo") {
        try {
          return await this.options.upstream.getHolders(mint, limit);
        } catch (err) {
          if (!knownMint || !(err instanceof AppError) || err.status !== 404) throw err;
        }
      }
      return { mint, totalHolders: 0, top10Pct: 0, holders: [], updatedAt: this.seconds() };
    }
    const rows = await this.db.execute<{ wallet: string; raw: string; total: number }>(sql`
      SELECT wallet, raw, count(*) over ()::int AS total FROM (${holderPositions(token.source, mint)}) positions
      ORDER BY raw DESC, wallet LIMIT ${Math.max(limit, 10)}
    `);
    const supply = uiAmount(token.totalSupplyRaw, token.decimals);
    const holders = rows.map(({ wallet, raw }, i) => {
      const amount = uiAmount(raw, token.decimals);
      return {
        rank: i + 1,
        wallet,
        amount,
        pctSupply: supply ? (amount / supply) * 100 : 0,
        valueUsd: amount * token.priceUsd,
      };
    });
    return {
      mint,
      totalHolders: rows[0]?.total ?? 0,
      top10Pct: holders.slice(0, 10).reduce((sum, h) => sum + h.pctSupply, 0),
      holders: holders.slice(0, limit),
      updatedAt: this.seconds(),
    };
  }
}
