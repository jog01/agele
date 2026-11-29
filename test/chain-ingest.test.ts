import { afterAll, describe, expect, it } from "bun:test";
import { getBase58Decoder } from "@solana/kit";
import { and, asc, eq, inArray, like } from "drizzle-orm";
import { getDb } from "../src/db/client";
import { AppError } from "../src/lib/errors";
import { trades, users } from "../src/models";
import { chainCandles, chainEvents, chainTokens, chainTrades } from "../src/models/chain";
import { FeedSchema } from "../src/schemas/social";
import { CandleSchema, PulseEventSchema, PulseSchema, TokenSchema, TradeSchema } from "../src/schemas/token";
import { TraderPositionSchema, TraderProfileSchema } from "../src/schemas/trader";
import { demoLaunches, demoMetadataUri } from "../src/services/chain-ingest/demo-metadata";
import {
  clearDemoMarkets,
  prepareDemoLaunches,
  readDemoState,
} from "../src/services/chain-ingest/demo-state";
import type { ChainEvent, EventRef } from "../src/services/chain-ingest/events";
import { IngestService } from "../src/services/chain-ingest/service";
import { DemoChainSimulator, DemoSolUsdPrice } from "../src/services/chain-ingest/simulator";
import { createMarketDataProvider } from "../src/services/market-data";
import { IndexedMarketDataProvider } from "../src/services/market-data/indexed.provider";
import { LiveMarketDataProvider } from "../src/services/market-data/live.provider";
import { MockMarketDataProvider } from "../src/services/market-data/mock.provider";
import { createPositionQuote } from "../src/services/market-data/position-quotes";
import { TokenService } from "../src/services/token.service";
import { SOL, socialDemoFixture, testApp } from "./helpers";

const db = getDb();
const prefix = `chain-test-${crypto.randomUUID()}`;
const mints: string[] = [];
const newMint = () => {
  const mint = getBase58Decoder().decode(crypto.getRandomValues(new Uint8Array(32)));
  mints.push(mint);
  return mint;
};
const time = 1_800_000_000;
const creator = "11111111111111111111111111111111";
const market = { venue: "pump.fun", address: creator, programId: creator } as const;
const nextMarket = { ...market, venue: "pumpswap" } as const;
const metadataUri =
  "data:application/json," +
  encodeURIComponent(
    JSON.stringify({
      name: "Pocket Otter",
      symbol: "POTR",
      image: "https://example.org/otter.png",
    }),
  );
const facts = { blockTime: async () => time, tokenSupply: async () => "1000000000" };
const solUsd = { getSolUsd: () => 200 };

function launch(
  mint: string,
  source: EventRef["source"] = "demo",
): Extract<ChainEvent, { kind: "TokenLaunched" }> {
  return {
    kind: "TokenLaunched",
    source,
    mint,
    market,
    creator,
    decimals: 6,
    metadataUri,
    blockTime: null,
    signature: `${prefix}-${mint}`,
    slot: 1,
    transactionIndex: 0,
    eventIndex: 0,
  };
}

function trade(
  token: ReturnType<typeof launch>,
  index: number,
  progress = 7000,
  lamports = 1_000_000_000,
  side: "buy" | "sell" = "buy",
  delta = 0,
): Extract<ChainEvent, { kind: "Trade" }> {
  return {
    ...token,
    kind: "Trade",
    side,
    trader: creator,
    eventIndex: index,
    blockTime: time + delta,
    curveProgressBps: progress,
    base: { mint: token.mint, raw: "2000000", decimals: 6 },
    quote: { mint: SOL, raw: String(lamports), decimals: 9 },
  };
}

function setup() {
  const sent: { topic: string; data: unknown }[] = [];
  let now = (time + 100) * 1000;
  const upstream = new MockMarketDataProvider(() => now);
  const indexed = new IndexedMarketDataProvider(db, { source: "solana", upstream, solUsd, now: () => now });
  const sink = new IngestService(
    db,
    {
      publish: (topic, data) => {
        sent.push({ topic, data });
      },
    },
    solUsd,
    facts,
    () => now,
  );
  return {
    sent,
    sink,
    indexed,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

afterAll(async () => {
  if (!mints.length) return;
  await db.delete(chainCandles).where(inArray(chainCandles.mint, mints));
  await db.delete(chainTrades).where(inArray(chainTrades.mint, mints));
  await db.delete(chainTokens).where(inArray(chainTokens.mint, mints));
  await db.delete(chainEvents).where(like(chainEvents.signature, `${prefix}%`));
});

describe("chain ingestion and indexed market data", () => {
  it("quotes a simulator mint from live markets for non-seeded positions only", async () => {
    const { sink } = setup();
    const fixture = demoLaunches().at(-1)!;
    mints.push(fixture.mint);
    const demo = { ...launch(fixture.mint), metadataUri: demoMetadataUri(fixture) };
    const live = launch(fixture.mint, "solana");
    await sink.ingest([demo, trade(demo, 1)]);
    await sink.ingest([live, trade(live, 1, 7000, 3_000_000_000)]);
    const demoMarket = new IndexedMarketDataProvider(db, {
      source: "demo",
      upstream: new MockMarketDataProvider(),
      solUsd,
      now: () => (time + 100) * 1000,
    });
    const quote = createPositionQuote({ getToken: async () => null }, demoMarket);
    expect((await quote(fixture.mint, true))?.priceUsd).toBe(100);
    expect((await quote(fixture.mint, false))?.priceUsd).toBe(300);
  });

  it("lists persisted seeded owners rather than generated wallets for recorded SOL", async () => {
    const fixture = socialDemoFixture();
    await fixture.setUp();
    try {
      const market = createMarketDataProvider();
      const [northstar] = await db.select().from(users).where(eq(users.handle, "northstar"));
      const result = await market.getHolders(SOL, 20);
      expect(result.holders.map(({ wallet }) => wallet)).toContain(northstar!.walletAddress!);
      const seeded = await db.select({ wallet: users.walletAddress }).from(users).where(eq(users.demo, true));
      expect(result.holders.every(({ wallet }) => seeded.some((user) => user.wallet === wallet))).toBe(true);
    } finally {
      await fixture.tearDown();
    }
  });

  it("returns an empty demo SOL trade page when the recorded provider has no trades", async () => {
    class EmptyTradesProvider extends MockMarketDataProvider {
      override async getRecentTrades() {
        return [];
      }
    }
    const indexed = new IndexedMarketDataProvider(db, {
      source: "demo",
      recorded: new EmptyTradesProvider(),
      upstream: new LiveMarketDataProvider({}),
      solUsd: new DemoSolUsdPrice(),
    });
    const app = testApp({ market: indexed, tokens: new TokenService(indexed) });
    const result = await app.request(`/v1/tokens/${SOL}/trades`);
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ trades: [] });
  });

  it("serves fixture stats and recent trades for native SOL without Birdeye", async () => {
    const indexed = createMarketDataProvider();
    const app = testApp({ market: indexed, tokens: new TokenService(indexed) });
    const detail = await app.request(`/v1/tokens/${SOL}`);
    expect(detail.status).toBe(200);
    const { marketCapUsd, liquidityUsd, holders, volume24hUsd } = TokenSchema.parse(await detail.json());
    for (const metric of [marketCapUsd, liquidityUsd, holders, volume24hUsd])
      expect(metric).toBeGreaterThan(0);
    const response = await app.request(`/v1/tokens/${SOL}/trades?limit=2`);
    expect(response.status).toBe(200);
    const recent = TradeSchema.array().parse(((await response.json()) as { trades: unknown }).trades);
    expect(recent).toHaveLength(2);
    for (const fill of recent) {
      expect(fill.mint).toBe(SOL);
      expect(fill.priceUsd).toBe(new DemoSolUsdPrice().getSolUsd(fill.time));
    }
  });

  it("updates stored demo chain fills, candle OHLCV and latest quotes without changing live rows", async () => {
    const { sink } = setup();
    const mint = newMint();
    const demo = launch(mint);
    const live = launch(mint, "solana");
    for (const token of [demo, live]) {
      await sink.ingest([token, trade(token, 1), trade(token, 2, 7000, 3_000_000_000)]);
    }
    const snapshot = async (source: EventRef["source"]) =>
      Promise.all([
        db
          .select()
          .from(chainTrades)
          .where(and(eq(chainTrades.source, source), eq(chainTrades.mint, mint)))
          .orderBy(chainTrades.orderKey),
        db
          .select()
          .from(chainCandles)
          .where(and(eq(chainCandles.source, source), eq(chainCandles.mint, mint))),
        db
          .select()
          .from(chainTokens)
          .where(and(eq(chainTokens.source, source), eq(chainTokens.mint, mint))),
      ]);
    const originalLive = await snapshot("solana");
    const originalDemo = await snapshot("demo");
    expect(originalDemo[0][0]?.amountUsd).toBe(200);
    await readDemoState(db);
    const [fills, candles, tokens] = await snapshot("demo");
    const quote = new DemoSolUsdPrice().getSolUsd(time);
    expect(fills.map(({ amountUsd, priceUsd }) => ({ amountUsd, priceUsd }))).toEqual([
      { amountUsd: quote, priceUsd: quote / 2 },
      { amountUsd: quote * 3, priceUsd: (quote * 3) / 2 },
    ]);
    expect(candles[0]).toMatchObject({
      open: quote / 2,
      low: quote / 2,
      high: (quote * 3) / 2,
      close: (quote * 3) / 2,
      volume: quote + quote * 3,
      firstTradeKey: originalDemo[1][0]?.firstTradeKey,
      lastTradeKey: originalDemo[1][0]?.lastTradeKey,
    });
    expect(tokens[0]?.priceUsd).toBe((quote * 3) / 2);
    expect(await snapshot("solana")).toEqual(originalLive);
    await readDemoState(db);
    expect(await snapshot("demo")).toEqual([fills, candles, tokens]);
  });

  it("retires legacy DiceBear demo markets without touching live rows", async () => {
    const { sink } = setup();
    const label = { name: `Cloud Duck ${prefix}`, symbol: "CLOUDDUCKTEST" };
    const first = newMint();
    const second = newMint();
    const live = newMint();
    const token = (mint: string, offset: number, source: EventRef["source"]) => ({
      ...launch(mint, source),
      slot: 1 + offset,
      blockTime: time + offset,
      metadataUri: `data:application/json,${encodeURIComponent(
        JSON.stringify({
          ...label,
          image: `https://api.dicebear.com/9.x/bottts-neutral/png?seed=${mint}`,
        }),
      )}`,
    });
    await sink.ingest([token(first, 0, "demo"), token(second, 1, "demo"), token(live, 2, "solana")]);
    const rows = () =>
      db
        .select()
        .from(chainTokens)
        .where(inArray(chainTokens.mint, [first, second, live]))
        .orderBy(asc(chainTokens.launchedAt));

    const before = await rows();
    expect(before).toHaveLength(3);
    await readDemoState(db);
    const repaired = await rows();
    expect(repaired).toEqual(before.filter((row) => row.source === "solana"));
    await readDemoState(db);
    expect(await rows()).toEqual(repaired);
  });

  it("restarts the simulated market when a recorded mint comes around again", async () => {
    const { sink } = setup();
    const fixture = demoLaunches()[0]!;
    const { mint } = fixture;
    mints.push(mint);
    const initial = { ...launch(mint), blockTime: time, metadataUri: demoMetadataUri(fixture) };
    await sink.ingest([initial, trade(initial, 1)]);
    await sink.ingest([launch(mint, "solana")]);
    const replay = { ...initial, blockTime: time + 120_000, signature: `${initial.signature}-loop` };
    await sink.ingest([replay]);
    const rows = await db.select().from(chainTokens).where(eq(chainTokens.mint, mint));
    expect(rows).toHaveLength(2);
    expect(rows.find((row) => row.source === "demo")).toMatchObject({
      launchedAt: replay.blockTime,
      lastTradeKey: null,
      name: fixture.name,
    });
    expect(rows.find((row) => row.source === "solana")).toMatchObject({
      launchedAt: time,
      name: "Pocket Otter",
    });
    expect(await db.select().from(chainTrades).where(eq(chainTrades.mint, mint))).toEqual([]);
    expect(await db.select().from(chainCandles).where(eq(chainCandles.mint, mint))).toEqual([]);
  });

  it("clears demo markets from a mint list larger than the PostgreSQL parameter limit", async () => {
    const { sink } = setup();
    const mint = newMint();
    await sink.ingest([launch(mint)]);
    const historicalMints = Array.from({ length: 65535 }, (_, index) => `${prefix}-large-${index}`);
    await db.transaction((tx) => clearDemoMarkets(tx, [...historicalMints, mint]));
    expect(
      await db.$count(chainTokens, and(eq(chainTokens.source, "demo"), eq(chainTokens.mint, mint))),
    ).toBe(0);
  });

  it("retires launches dropped from the logo fixture without deleting live markets", async () => {
    const { sink } = setup();
    const mint = newMint();
    const logoPath = `/demo/logos/${mint}.webp`;
    const demo = {
      ...launch(mint),
      metadataUri: `data:application/json,${encodeURIComponent(
        JSON.stringify({
          name: "Former Launch",
          symbol: "FORMER",
          image: `https://old-api.example.com${logoPath}`,
        }),
      )}`,
    };
    const live = launch(mint, "solana");
    await sink.ingest([demo, trade(demo, 1)]);
    await sink.ingest([live, trade(live, 1)]);
    const request = await testApp().request(logoPath);
    expect(request.status).toBe(404);
    await prepareDemoLaunches(db);
    expect(await db.select().from(chainTokens).where(eq(chainTokens.mint, mint))).toMatchObject([
      { source: "solana", imageUrl: "https://example.org/otter.png" },
    ]);
    expect(await db.select().from(chainTrades).where(eq(chainTrades.mint, mint))).toMatchObject([
      { source: "solana" },
    ]);
    expect(await db.select().from(chainCandles).where(eq(chainCandles.mint, mint))).toMatchObject([
      { source: "solana" },
    ]);
  });

  it("seeds missing launches and replaces legacy history alongside persisted demo markets", async () => {
    const sink = new IngestService(db, { publish() {} }, new DemoSolUsdPrice(), facts, () => time * 1000);
    const otherMint = newMint();
    const otherLaunch = launch(otherMint);
    await sink.ingest([otherLaunch, trade(otherLaunch, 1)]);
    const missing = demoLaunches()[1]!;
    const legacy = demoLaunches()[2]!;
    mints.push(missing.mint, legacy.mint);
    const legacyLaunch = { ...launch(legacy.mint), metadataUri: demoMetadataUri(legacy) };
    const legacyTrade = trade(legacyLaunch, 1);
    await sink.ingest([legacyLaunch, legacyTrade]);
    const retired = {
      ...launch("HgTGdc29D5bDMrDvsCLnorxz899VyDj7ZN7FPa6vpump"),
      signature: "4GL9TCx2FiZee3x2B6KNcahWcV8GS4Byo9u4ebhT4pVtmAShnEv7oxB3YdKxnNKvuS6aeec2Jz9hpNewVbuKxq7t",
    };
    mints.push(retired.mint);
    await sink.ingest([retired, { ...trade(retired, 1), signature: retired.signature, eventIndex: 1 }]);
    const archivedSignatures = new Set(
      demoLaunches().flatMap(({ createSignature, trades }) => [
        createSignature,
        ...trades.map(([, signature]) => signature),
      ]),
    );
    const seed = async () => {
      const controller = new AbortController();
      const batch: ChainEvent[] = [];
      await new DemoChainSimulator({
        now: () => time * 1000,
        loadState: () => readDemoState(db),
      }).run(
        {
          async ingest(events) {
            batch.push(...events.filter(({ signature }) => archivedSignatures.has(signature)));
            await sink.ingest(batch);
            controller.abort();
          },
        },
        controller.signal,
      );
      return batch;
    };
    const snapshot = (mint = missing.mint) =>
      db
        .select()
        .from(chainTrades)
        .where(and(eq(chainTrades.source, "demo"), eq(chainTrades.mint, mint)))
        .orderBy(asc(chainTrades.orderKey));
    const before = await readDemoState(db);
    expect(before?.markets.some(({ mint }) => mint === otherMint)).toBe(true);
    expect(before?.missingArchiveMints).toContain(missing.mint);
    expect(before?.missingArchiveMints).toContain(legacy.mint);
    expect(await snapshot(legacy.mint)).toEqual([]);
    expect(
      await db.$count(chainCandles, and(eq(chainCandles.source, "demo"), eq(chainCandles.mint, legacy.mint))),
    ).toBe(0);
    const receipts = new Set([retired.signature]);
    try {
      expect(before?.markets.some(({ mint }) => mint === retired.mint)).toBe(false);
      expect(await snapshot(retired.mint)).toEqual([]);
      expect(
        await db.$count(
          chainCandles,
          and(eq(chainCandles.source, "demo"), eq(chainCandles.mint, retired.mint)),
        ),
      ).toBe(0);
      const startup = await seed();
      for (const { mint, signature } of startup) {
        mints.push(mint);
        receipts.add(signature);
      }
      expect(
        startup.find(({ mint, kind }) => mint === missing.mint && kind === "TokenLaunched"),
      ).toMatchObject({ signature: missing.createSignature, eventIndex: missing.createEventIndex });
      expect(
        startup.find(({ mint, kind }) => mint === legacy.mint && kind === "TokenLaunched"),
      ).toMatchObject({ signature: legacy.createSignature, eventIndex: legacy.createEventIndex });
      const replaced = await snapshot(legacy.mint);
      expect(replaced.length).toBeGreaterThan(0);
      expect(replaced.every(({ signature }) => archivedSignatures.has(signature))).toBe(true);
      const archived = await snapshot();
      expect(archived.length).toBeGreaterThan(0);
      expect(await seed()).toEqual([]);
      expect(await snapshot()).toEqual(archived);
      expect(await snapshot(legacy.mint)).toEqual(replaced);
      await clearDemoMarkets(db, [missing.mint]);
      expect((await seed()).every(({ mint }) => mint === missing.mint)).toBe(true);
      expect(await snapshot()).toEqual(archived);
      expect((await readDemoState(db))?.markets.some(({ mint }) => mint === otherMint)).toBe(true);
    } finally {
      if (receipts.size) {
        await db
          .delete(chainEvents)
          .where(and(eq(chainEvents.source, "demo"), inArray(chainEvents.signature, [...receipts])));
      }
    }
  });

  it("stores stages, exact and prefix search, 24h statistics, net holders, and own OHLCV without double counting", async () => {
    const { sent, sink, indexed, advance } = setup();
    const token = launch(newMint(), "solana");
    const first = trade(token, 1, 6900);
    const second = trade(token, 2, 7000, 2_000_000_000);
    const third = trade(token, 3, 8000, 500_000_000, "sell", 75);
    await sink.ingest([token]);
    expect((await indexed.listPulse(100)).new.find((t) => t.mint === token.mint)?.imageUrl).toBe(
      "https://example.org/otter.png",
    );
    expect(await indexed.getCandles(token.mint, "1m", 10)).toEqual([]);
    await sink.ingest([second]);
    await sink.ingest([first]); // A late fill still sets the earlier open.
    expect(sent.filter((event) => event.topic === "pulse")).toHaveLength(1);
    advance(1000);
    await sink.ingest([third]);
    const pulse = (await indexed.listPulse(100)).finalStretch.find((t) => t.mint === token.mint);
    expect(pulse).toMatchObject({
      curveProgressBps: 8000,
      txCount24h: 3,
      buys24h: 2,
      sells24h: 1,
      volume24hUsd: 700,
      holders: 1,
    });
    expect(sent.filter((event) => event.topic === "pulse")).toHaveLength(2);
    const migration = {
      ...token,
      kind: "Migrated",
      from: market,
      to: nextMarket,
      eventIndex: 4,
      blockTime: time + 76,
    } as const;
    await sink.ingest([migration]);
    const notifications = sent.length;
    await sink.ingest([token, first, second, third, migration]);
    expect(sent).toHaveLength(notifications);
    expect(
      sent.filter((event) => event.topic === "pulse").map((entry) => PulseEventSchema.parse(entry.data).type),
    ).toEqual(["upsert", "upsert", "migrated"]);
    expect((await indexed.listPulse(100)).migrated.find((t) => t.mint === token.mint)).toMatchObject({
      stage: "migrated",
      migratedVenue: "pumpswap",
      migratedAt: time + 76,
    });
    expect((await indexed.getRecentTrades(token.mint, 10)).map((entry) => entry.priceUsd)).toEqual([
      50, 200, 100,
    ]);
    expect(await indexed.getCandles(token.mint, "1m", 10)).toEqual([
      { time, open: 100, high: 200, low: 100, close: 200, volume: 600 },
      { time: time + 60, open: 50, high: 50, low: 50, close: 50, volume: 100 },
    ]);
    expect(await indexed.getCandles(token.mint, "5m", 10)).toEqual([
      { time, open: 100, high: 200, low: 50, close: 50, volume: 700 },
    ]);
    expect(await indexed.getHistoricalPriceUsd(token.mint, time)).toBe(100);
    expect(await indexed.getHistoricalPriceUsd(token.mint, time + 120)).toBeNull();
    const holders = await indexed.getHolders(token.mint, 1);
    expect(holders).toMatchObject({
      totalHolders: 1,
      holders: [{ wallet: creator, amount: 2, valueUsd: 100 }],
    });
    expect((await indexed.listTrending(100)).some((item) => item.mint === token.mint)).toBe(true);
    expect((await indexed.searchTokens(token.mint))[0]?.mint).toBe(token.mint);
    expect((await indexed.searchTokens("pOcKeT")).some((item) => item.mint === token.mint)).toBe(true);
    expect(await indexed.searchTokens("PO%")).toEqual([]);
    expect((await indexed.getToken(SOL))?.mint).toBe(SOL);
    const demoIndexed = new IndexedMarketDataProvider(db, {
      source: "demo",
      solUsd,
      upstream: new MockMarketDataProvider(),
    });
    expect((await demoIndexed.getToken(SOL))?.priceUsd).toBe(200);
    expect(await demoIndexed.getHistoricalPriceUsd(SOL, time)).toBe(200);
  });

  it("scopes receipts by source, rolls back failed batches, rejects unsorted events and accepts empty input", async () => {
    const { sink, indexed } = setup();
    const token = launch(newMint(), "solana");
    const counterpart = { ...token, source: "demo" } as const;
    await sink.ingest([]);
    await expect(sink.ingest([trade(token, 2), token])).rejects.toThrow("not in slot");
    await expect(sink.ingest([token, trade(token, 1, 6900, 0)])).rejects.toThrow("Invalid trade amount");
    expect(await indexed.getToken(token.mint)).toBeNull();
    await sink.ingest([counterpart, token, trade(token, 1)]);
    expect(await indexed.getRecentTrades(token.mint, 10)).toHaveLength(1);
    const other = new IndexedMarketDataProvider(db, {
      source: "demo",
      solUsd,
      upstream: new MockMarketDataProvider(),
    });
    expect((await other.getToken(token.mint))?.priceUsd).toBe(0);
  });

  it("merges indexed prefix results with upstream search, dedupes, and ranks exact mints first", async () => {
    const { sink } = setup();
    const token = launch(newMint());
    const localMetadata = { name: "Solar Otter", symbol: "SOLATO" };
    await sink.ingest([
      { ...token, metadataUri: `data:application/json,${encodeURIComponent(JSON.stringify(localMetadata))}` },
    ]);
    const mock = new MockMarketDataProvider();
    const sol = (await mock.getToken(SOL))!;
    const upstream = Object.assign(mock, { searchTokens: async () => [{ ...sol, mint: token.mint }, sol] });
    const indexed = new IndexedMarketDataProvider(db, { source: "demo", upstream, solUsd });
    const results = await indexed.searchTokens("SOL");
    expect(results.filter(({ mint }) => mint === token.mint)).toEqual([
      expect.objectContaining(localMetadata),
    ]);
    const detail = (await indexed.getToken(SOL))!;
    expect(results.find(({ mint }) => mint === SOL)).toEqual(detail);
    expect((await indexed.searchTokens(SOL))[0]).toEqual(detail);
    expect((await indexed.searchTokens(SOL)).map(({ mint }) => mint)).toEqual([SOL, token.mint]);
    upstream.searchTokens = async () => {
      throw new Error("upstream unavailable");
    };
    expect((await indexed.searchTokens("SOL")).some(({ mint }) => mint === token.mint)).toBe(true);
    const app = testApp({ tokens: new TokenService(indexed) });
    const partial = await app.request("/v1/search?q=SOL");
    expect(partial.status).toBe(200);
    expect(await partial.json()).toMatchObject({
      tokens: expect.arrayContaining([expect.objectContaining({ mint: token.mint })]),
      tokensUnavailable: true,
    });
    await expect(indexed.searchTokens("no-result")).rejects.toThrow("upstream unavailable");
  });

  it.each(["demo", "solana"] as const)("finds native SOL by name, symbol and mint for %s", async (source) => {
    let unavailable = false;
    const upstream = new LiveMarketDataProvider({
      fetch: async (url) => {
        expect(new URL(url).pathname).toBe("/tokens/v2/search");
        return unavailable ? new Response(null, { status: 503 }) : Response.json([]);
      },
    });
    const indexed = new IndexedMarketDataProvider(db, { source, solUsd, upstream });
    const app = testApp({ tokens: new TokenService(indexed) });
    for (const q of ["sOL", "Solana", SOL]) {
      const response = await app.request(`/v1/search?q=${q}`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        tokens: expect.arrayContaining([
          expect.objectContaining({ mint: SOL, name: "Solana", symbol: "SOL", priceUsd: 200 }),
        ]),
        tokensUnavailable: false,
      });
    }
    unavailable = true;
    const response = await app.request("/v1/search?q=solan");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      tokens: expect.arrayContaining([expect.objectContaining({ mint: SOL })]),
      tokensUnavailable: true,
    });
  });

  it("serves native SOL candles from the simulator's SOL/USD history without an upstream key", async () => {
    const solUsd = new DemoSolUsdPrice();
    const now = () => (time + 65) * 1000;
    const upstream = new LiveMarketDataProvider({
      fetch: async () => {
        throw new Error("Native SOL candles should not require a remote request");
      },
    });
    const indexed = new IndexedMarketDataProvider(db, { source: "demo", solUsd, upstream, now });
    const app = testApp({ tokens: new TokenService(indexed) });
    const response = await app.request(`/v1/tokens/${SOL}/candles?interval=5m&limit=2`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      candles: [
        {
          time: time - 300,
          close: solUsd.getSolUsd(time - 60),
          volume: expect.any(Number),
        },
        {
          time,
          close: solUsd.getSolUsd(time + 60),
          volume: expect.any(Number),
        },
      ],
    });
  });

  it("uses the same recorded SOL quote for chart, search, feed, portfolio, replay and SOL trades", async () => {
    const fixture = socialDemoFixture(time * 1000);
    await fixture.setUp();
    try {
      const fillSignature = "demo:northstar:4";
      const [seed] = await db
        .select({ fill: trades, wallet: users.walletAddress })
        .from(trades)
        .innerJoin(users, eq(trades.userId, users.id))
        .where(eq(trades.signature, fillSignature));
      const { fill, wallet } = seed!;
      const second = Math.floor(fill.executedAt.getTime() / 1000);
      const now = () => second * 1000;
      const recorded = new MockMarketDataProvider(now);
      const solUsd = new DemoSolUsdPrice();
      const indexed = new IndexedMarketDataProvider(db, {
        source: "demo",
        solUsd,
        upstream: recorded,
        recorded,
        now,
      });
      const app = testApp({ market: indexed, tokens: new TokenService(indexed) });
      const json = async (path: string) => {
        const response = await app.request(`/v1${path}`);
        expect(response.status).toBe(200);
        return response.json();
      };
      const issuer = launch(newMint());
      const sink = new IngestService(db, { publish() {} }, solUsd, facts, now);
      await sink.ingest([issuer, trade(issuer, 1, 7000, 1_000_000_000, "buy", second - time)]);
      const [rawDetail, rawChart, rawSearch, rawFeed, rawProfile, rawReplay, chainFills] = await Promise.all([
        json(`/tokens/${SOL}`),
        json(`/tokens/${SOL}/candles?interval=5m&limit=1`),
        json("/search?q=wrapped"),
        json(`/feed?wallet=${wallet}&mint=${SOL}&types=bought,increased&limit=30`),
        json(`/traders/${wallet}`),
        json(`/traders/${wallet}/positions/${SOL}`),
        indexed.getRecentTrades(issuer.mint, 1),
      ]);
      const detail = TokenSchema.parse(rawDetail);
      const chart = CandleSchema.array().parse((rawChart as { candles: unknown }).candles);
      const search = TokenSchema.array().parse((rawSearch as { tokens: unknown }).tokens);
      const feed = FeedSchema.parse(rawFeed);
      const profile = TraderProfileSchema.parse(rawProfile);
      const replay = TraderPositionSchema.parse(rawReplay);
      const price = solUsd.getSolUsd(second);
      const feedFill = feed.items.find((item) => item.kind === "trade" && item.id === fill.id);
      expect(detail.priceUsd).toBe(price);
      expect(chart[0]?.close).toBe(price);
      expect(search[0]?.priceUsd).toBe(price);
      expect(profile.positions.find((position) => position.mint === SOL)?.priceUsd).toBe(price);
      expect(replay.priceUsd).toBe(price);
      expect(replay.fills).toContainEqual(
        expect.objectContaining({ signature: fillSignature, priceUsd: price }),
      );
      if (feedFill?.kind !== "trade") throw new Error("Expected seeded SOL fill in the feed");
      expect(feedFill.amountUsd / feedFill.tokenAmount).toBeCloseTo(price, 10);
      expect(Number(fill.solPriceUsd)).toBe(price);
      expect(chainFills[0]?.amountUsd).toBe(price);
    } finally {
      await fixture.tearDown();
    }
  });

  it("preserves the upstream name when searching for the Wrapped SOL prefix", async () => {
    const upstream = new LiveMarketDataProvider({
      fetch: async (url) =>
        new URL(url).pathname === "/tokens/v2/search"
          ? Response.json([{ id: SOL, name: "Wrapped SOL", symbol: "SOL", decimals: 9 }])
          : Response.json({ [SOL]: { usdPrice: 201 } }),
    });
    const indexed = new IndexedMarketDataProvider(db, { source: "demo", upstream, solUsd });
    const app = testApp({ tokens: new TokenService(indexed) });
    const detail = await app.request(`/v1/tokens/${SOL}`);
    expect(detail.status).toBe(200);
    const { priceUsd } = TokenSchema.parse(await detail.json());
    expect(priceUsd).toBe(200);
    for (const path of ["/v1/search", "/v1/tokens/search"]) {
      const response = await app.request(`${path}?q=wRaPpEd`);
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({
        tokens: [expect.objectContaining({ mint: SOL, name: "Wrapped SOL", symbol: "SOL", priceUsd })],
      });
      const canonical = await app.request(`${path}?q=Solana`);
      expect(canonical.status).toBe(200);
      expect(await canonical.json()).toMatchObject({
        tokens: expect.arrayContaining([expect.objectContaining({ mint: SOL, priceUsd })]),
      });
    }
  });

  it("uses upstream OHLCV for native SOL when the source does not provide local history", async () => {
    const upstream = new LiveMarketDataProvider({
      now: () => (time + 60) * 1000,
      birdeyeApiKey: "test-key",
      fetch: async (url) => {
        const { pathname, searchParams } = new URL(url);
        if (pathname === "/tokens/v2/search") return Response.json([]);
        expect(pathname).toBe("/defi/v3/ohlcv");
        expect(searchParams.get("address")).toBe(SOL);
        return Response.json({
          success: true,
          data: { items: [{ unix_time: time, o: 100, h: 105, l: 95, c: 102, v_usd: 250 }] },
        });
      },
    });
    const indexed = new IndexedMarketDataProvider(db, { source: "solana", upstream, solUsd });
    const app = testApp({ tokens: new TokenService(indexed) });
    const response = await app.request(`/v1/tokens/${SOL}/candles?interval=1m&limit=1`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      candles: [{ time, open: 100, high: 105, low: 95, close: 102, volume: 250 }],
    });
  });

  it("commits known launches and trades even when the live stream starts after another mint launched", async () => {
    const { sink, indexed } = setup();
    const existing = launch(newMint(), "solana");
    const fresh = launch(newMint(), "solana");
    const existingTrade = { ...trade(existing, 1), transactionIndex: 0 };
    const freshLaunch = { ...fresh, transactionIndex: 1 };
    const freshTrade = { ...trade(fresh, 1), transactionIndex: 1 };
    await sink.ingest([existingTrade, freshLaunch, freshTrade]);
    expect(await indexed.getRecentTrades(fresh.mint, 10)).toHaveLength(1);
    expect(await indexed.getToken(existing.mint)).toBeNull();
    await sink.ingest([existing, existingTrade]);
    expect(await indexed.getRecentTrades(existing.mint, 10)).toHaveLength(1);
  });

  it("sanitizes creator-provided metadata and commits the other launches in the batch", async () => {
    const { sink } = setup();
    const dirty = launch(newMint(), "solana");
    const invalid = launch(newMint(), "solana");
    const oversized = launch(newMint(), "solana");
    const clean = launch(newMint(), "solana");
    const dataUri = (name: string, symbol: string) =>
      `data:application/json,${encodeURIComponent(JSON.stringify({ name, symbol }))}`;
    await sink.ingest([
      { ...dirty, metadataUri: dataUri("  Ot\0ter\n Coin  ", "\rO\u0085TR \t") },
      { ...invalid, metadataUri: "data:application/json,{\0" },
      { ...oversized, metadataUri: dataUri("Too long", "X".repeat(33)) },
      clean,
    ]);
    const rows = await db
      .select()
      .from(chainTokens)
      .where(inArray(chainTokens.mint, [dirty.mint, invalid.mint, oversized.mint, clean.mint]));
    const byMint = new Map(rows.map((row) => [row.mint, row]));
    expect(byMint.get(dirty.mint)).toMatchObject({ name: "Otter Coin", symbol: "OTR" });
    expect(byMint.get(invalid.mint)).toMatchObject({
      name: invalid.mint,
      symbol: "Unknown",
      imageUrl: null,
      metadataUri: null,
    });
    expect(byMint.get(oversized.mint)).toMatchObject({
      name: oversized.mint,
      symbol: "Unknown",
      imageUrl: null,
    });
    expect(byMint.get(clean.mint)).toMatchObject({ name: "Pocket Otter", symbol: "POTR" });
  });

  it("uses upstream pricing and history for a live launch until its first stored SOL trade", async () => {
    const { sink } = setup();
    const token = launch(newMint(), "solana");
    const mock = new MockMarketDataProvider(() => time * 1000);
    const price = { ...(await mock.getToken(SOL))!, mint: token.mint };
    const upstream = Object.assign(mock, { searchTokens: async () => [price] });
    const candles = await upstream.getCandles(SOL, "1m", 1);
    const trades = (await upstream.getRecentTrades(SOL, 1)).map((fill) => ({ ...fill, mint: token.mint }));
    const holders = { ...(await upstream.getHolders(SOL, 1)), mint: token.mint };
    upstream.getToken = async () => price;
    upstream.getCandles = async () => candles;
    upstream.getRecentTrades = async () => trades;
    upstream.getHolders = async () => holders;
    const indexed = new IndexedMarketDataProvider(db, { source: "solana", upstream, solUsd });
    const first = trade(token, 1);
    await sink.ingest([token, { ...first, quote: { ...first.quote, mint: creator } }]);
    expect(await indexed.getToken(token.mint)).toEqual(price);
    expect(await indexed.searchTokens(token.mint)).toEqual([price]);
    expect(await indexed.getExternalToken(token.mint)).toEqual(price);
    expect(await indexed.getCandles(token.mint, "1m", 1)).toEqual(candles);
    expect(await indexed.getRecentTrades(token.mint, 1)).toEqual(trades);
    expect(await indexed.getHolders(token.mint, 1)).toEqual(holders);

    await sink.ingest([first]);
    expect((await indexed.getToken(token.mint))?.priceUsd).toBe(100);
    expect((await indexed.searchTokens(token.mint))[0]?.priceUsd).toBe(100);
    expect(await indexed.getExternalToken(token.mint)).toBeNull();
    expect((await indexed.getCandles(token.mint, "1m", 1))[0]?.close).toBe(100);
    expect((await indexed.getRecentTrades(token.mint, 1))[0]?.signature).toBe(first.signature);
    expect((await indexed.getHolders(token.mint, 1)).holders[0]?.wallet).toBe(creator);
  });

  it("serves empty holders for an unlisted live launch but returns 404 for unknown mints", async () => {
    const { sink } = setup();
    const token = launch(newMint(), "solana");
    await sink.ingest([token]);
    const upstream = new LiveMarketDataProvider({
      fetch: async (url) => {
        expect(new URL(url).pathname).toBe("/tokens/v2/search");
        return Response.json([]);
      },
    });
    const indexed = new IndexedMarketDataProvider(db, {
      source: "solana",
      upstream,
      solUsd,
      now: () => time * 1000,
    });
    const app = testApp({ market: indexed, tokens: new TokenService(indexed) });
    expect((await app.request(`/v1/tokens/${token.mint}`)).status).toBe(200);
    const response = await app.request(`/v1/tokens/${token.mint}/holders`);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      mint: token.mint,
      scope: "all",
      totalHolders: 0,
      trackedHolders: 0,
      top10Pct: 0,
      holders: [],
      updatedAt: time,
    });
    expect((await app.request(`/v1/tokens/${newMint()}/holders`)).status).toBe(404);
    const unavailable = new AppError(502, "upstream_error", "Upstream unavailable");
    upstream.getHolders = async () => {
      throw unavailable;
    };
    await expect(indexed.getHolders(token.mint, 20)).rejects.toBe(unavailable);
  });

  it("serves the Pulse board and token search routes and validates queries", async () => {
    const { sink, indexed } = setup();
    const token = launch(newMint(), "solana");
    await sink.ingest([token]);
    const app = testApp({ market: indexed, tokens: new TokenService(indexed) });
    const board = await app.request("/v1/pulse?limit=1");
    expect(board.status).toBe(200);
    expect(board.headers.get("X-Data-Source")).toBe("indexed");
    expect(PulseSchema.parse(await board.json()).new).toHaveLength(1);
    expect((await app.request("/v1/pulse?limit=101")).status).toBe(400);
    const search = await app.request(`/v1/tokens/search?q=${token.mint}`);
    expect(search.status).toBe(200);
    expect(await search.json()).toMatchObject({ tokens: [{ mint: token.mint }] });
    expect((await app.request("/v1/tokens/search?q=%20")).status).toBe(400);
    expect((await app.request(`/v1/tokens/${token.mint}`)).status).toBe(200);
  });
});
