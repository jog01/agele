import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { and, eq, inArray, like } from "drizzle-orm";
import { z } from "zod";
import { env } from "../src/config/env";
import { getDb } from "../src/db/client";
import { seedSocialDemo } from "../src/db/seed-social";
import { chainCandles, chainEvents, chainTokens, chainTrades, users } from "../src/models";
import { PgSocialRepository } from "../src/repositories/social.repository";
import { type FeedItemDto, FeedSchema } from "../src/schemas/social";
import { type CandleDto, CandleSchema, TokenSchema } from "../src/schemas/token";
import { TokenHolderListSchema } from "../src/schemas/token-activity";
import { TraderPositionSchema } from "../src/schemas/trader";
import { recordedLaunch } from "../src/services/chain-ingest/demo-metadata";
import type { ChainEvent } from "../src/services/chain-ingest/events";
import { IngestService } from "../src/services/chain-ingest/service";
import { DemoChainSimulator, DemoSolUsdPrice, demoChainFacts } from "../src/services/chain-ingest/simulator";
import { demoAssetUrl, demoTraderAvatarPath, demoTraderAvatars } from "../src/services/demo-assets";
import { createMarketDataProvider } from "../src/services/market-data";
import { MockMarketDataProvider } from "../src/services/market-data/mock.provider";
import { INTERVAL_SECONDS } from "../src/services/market-data/provider";
import { decodeCursor } from "../src/services/social/cursor";
import { TokenService } from "../src/services/token.service";
import { socialDemoFixture, testApp } from "./helpers";

const db = getDb();
const fixture = socialDemoFixture();
const start = Math.floor((Date.now() - 20 * 60_000) / 900_000) * 900_000;
const ingested: ChainEvent[] = [];
const market = createMarketDataProvider();
const app = testApp({ market, tokens: new TokenService(market) });

async function feed(query: string, client = app) {
  const res = await client.request(`/v1/feed?${query}`);
  expect(res.status).toBe(200);
  return FeedSchema.parse(await res.json());
}

async function all(query: string, limit = 7) {
  const items: FeedItemDto[] = [];
  let cursor: string | null = null;
  do {
    const page: Awaited<ReturnType<typeof feed>> = await feed(
      `${query}&limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`,
    );
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor);
  return items;
}

beforeAll(async () => {
  await fixture.setUp();
  const sink = new IngestService(db, { publish() {} }, new DemoSolUsdPrice(), demoChainFacts, () => start);
  const stop = new AbortController();
  await new DemoChainSimulator({ now: () => start }).run(
    {
      ingest: async (events) => {
        ingested.push(...events);
        await sink.ingest(events);
        stop.abort();
      },
    },
    stop.signal,
  );
});

afterAll(async () => {
  const mints = [...new Set(ingested.map((event) => event.mint))];
  if (mints.length) {
    await db.delete(chainCandles).where(inArray(chainCandles.mint, mints));
    await db.delete(chainTrades).where(inArray(chainTrades.mint, mints));
    await db.delete(chainTokens).where(inArray(chainTokens.mint, mints));
    await db.delete(chainEvents).where(
      inArray(
        chainEvents.signature,
        ingested.map((event) => event.signature),
      ),
    );
  }
  await fixture.tearDown();
});

describe("feed system rows", () => {
  it("reconciles every seeded holder against the same episode and its sale fills", async () => {
    let checked = 0;
    let withSales = 0;
    for (const mint of MockMarketDataProvider.mints) {
      const res = await app.request(`/v1/tokens/${mint}/holders?scope=traders&limit=50`);
      expect(res.status).toBe(200);
      const { holders } = TokenHolderListSchema.parse(await res.json());
      for (const { trader, position, amount, valueUsd } of holders) {
        expect(trader?.source).toBe("demo");
        expect(position).not.toBeNull();
        const {
          positionId,
          investedUsd,
          realizedProceedsUsd,
          remainingCostBasisUsd,
          realizedPnlUsd,
          unrealizedPnlUsd,
          pnlUsd,
          pnlPct,
        } = position!;
        const response = await app.request(
          `/v1/traders/${trader!.wallet}/positions/${mint}?positionId=${positionId}`,
        );
        expect(response.status).toBe(200);
        const replay = TraderPositionSchema.parse(await response.json());
        const invested = replay.fills.filter((f) => f.side === "buy").reduce((sum, f) => sum + f.valueUsd, 0);
        const proceeds = replay.fills
          .filter((f) => f.side === "sell")
          .reduce((sum, f) => sum + f.valueUsd, 0);
        expect(investedUsd).toBeCloseTo(invested, 6);
        expect(realizedProceedsUsd).toBeCloseTo(proceeds, 6);
        expect(valueUsd).toBeCloseTo(replay.valueUsd, 2);
        expect(position!.valueUsd).toBe(valueUsd);
        expect(amount).toBeCloseTo(replay.quantity, 8);
        expect(realizedPnlUsd).toBeCloseTo(proceeds - (invested - remainingCostBasisUsd), 6);
        expect(unrealizedPnlUsd).toBeCloseTo(valueUsd - remainingCostBasisUsd, 6);
        expect(pnlUsd).toBeCloseTo(valueUsd + proceeds - invested, 6);
        expect(pnlPct).toBeCloseTo((pnlUsd / investedUsd) * 100, 6);
        checked++;
        if (proceeds > 0) withSales++;
      }
    }
    expect(checked).toBeGreaterThanOrEqual(12);
    expect(withSales).toBeGreaterThan(0);
  });

  it("separates SOL market holders from Agele-tracked positions and measures coverage against supply", async () => {
    const mint = MockMarketDataProvider.mints[0]!;
    const sol = await app.request(`/v1/tokens/${mint}`);
    const token = TokenSchema.parse(await sol.json());
    expect(token.holders).toBeGreaterThan(1_000_000);
    for (const scope of ["all", "traders"]) {
      const url = `/v1/tokens/${mint}/holders?scope=${scope}`;
      const res = await app.request(url);
      expect(res.status).toBe(200);
      const { totalHolders, trackedHolders, top10Pct, holders } = TokenHolderListSchema.parse(
        await res.json(),
      );
      expect(totalHolders).toBe(token.holders);
      expect(trackedHolders).toBe(holders.length);
      expect(trackedHolders).toBeGreaterThan(0);
      const supply = token.marketCapUsd / token.priceUsd;
      expect(top10Pct).toBeCloseTo(
        holders.slice(0, 10).reduce((sum, row) => sum + (100 * row.amount) / supply, 0),
        10,
      );
      const limited = await app.request(url + "&limit=1");
      expect(TokenHolderListSchema.parse(await limited.json())).toMatchObject({
        totalHolders,
        trackedHolders,
        top10Pct,
      });
    }
  });

  it("serves full candle snapshots for every demo market at every chart interval", async () => {
    const response = await app.request("/v1/tokens/trending?limit=50");
    expect(response.status).toBe(200);
    const { tokens } = z.object({ tokens: z.array(TokenSchema) }).parse(await response.json());
    const mints = tokens.map(({ mint }) => mint);
    const recorded = new Set(MockMarketDataProvider.mints);
    expect(mints).toEqual(expect.arrayContaining([...recorded]));
    expect(new Set(mints).size).toBe(mints.length);
    expect(tokens.map(({ volume24hUsd }) => volume24hUsd)).toEqual(
      tokens.map(({ volume24hUsd }) => volume24hUsd).sort((a, b) => b - a),
    );
    const minuteBars = await db
      .select()
      .from(chainCandles)
      .where(and(eq(chainCandles.source, "demo"), inArray(chainCandles.mint, mints)));
    let gapCount = 0;
    for (const { mint } of tokens) {
      const minutes = minuteBars.filter((bar) => bar.mint === mint).sort((a, b) => a.time - b.time);
      for (const [interval, step] of Object.entries(INTERVAL_SECONDS)) {
        const response = await app.request(`/v1/tokens/${mint}/candles?interval=${interval}&limit=300`);
        expect(response.status).toBe(200);
        const { candles } = z.object({ candles: z.array(CandleSchema) }).parse(await response.json());
        if (recorded.has(mint)) {
          expect(candles).toHaveLength(Math.min(300, Math.floor((30 * 86_400) / step)));
        } else {
          const observed = new Map<number, CandleDto>();
          for (const { time, open, high, low, close, volume } of minutes) {
            const bucket = Math.floor(time / step) * step;
            const previous = observed.get(bucket);
            observed.set(bucket, {
              time: bucket,
              open: previous?.open ?? open,
              high: Math.max(previous?.high ?? high, high),
              low: Math.min(previous?.low ?? low, low),
              close,
              volume: (previous?.volume ?? 0) + volume,
            });
          }
          if (!minutes.length) {
            expect(candles).toHaveLength(0);
            continue;
          }
          const first = Math.floor(minutes[0]!.time / step) * step;
          const last = Math.floor(minutes.at(-1)!.time / step) * step;
          expect(candles).toHaveLength(Math.min(300, 1 + (last - first) / step));
          expect(candles.at(-1)?.time).toBe(last);
          for (const [index, candle] of candles.entries()) {
            const trade = observed.get(candle.time);
            if (trade) {
              expect(candle).toMatchObject({ ...trade, volume: expect.closeTo(trade.volume, 8) });
            } else if (index) {
              gapCount++;
              const close = candles[index - 1]!.close;
              expect(candle).toMatchObject({ open: close, high: close, low: close, close, volume: 0 });
            }
          }
        }
        expect(candles.slice(1).every(({ time }, index) => time - candles[index]!.time === step)).toBe(true);
      }
    }
    expect(gapCount).toBeGreaterThan(0);
  }, 10_000);

  it("does not let single-candle demo launches dominate trending", async () => {
    const response = await app.request("/v1/tokens/trending?limit=50");
    expect(response.status).toBe(200);
    const { tokens } = z.object({ tokens: z.array(TokenSchema) }).parse(await response.json());
    const launches = new Set(
      ingested.filter((event) => event.kind === "TokenLaunched").map(({ mint }) => mint),
    );
    if (MockMarketDataProvider.mints.length + launches.size <= 50)
      expect(tokens.map(({ mint }) => mint)).toEqual(expect.arrayContaining([...launches]));
    const launchCandles = await Promise.all(
      tokens
        .filter(({ mint }) => launches.has(mint))
        .map(async ({ mint }) => {
          const response = await app.request(`/v1/tokens/${mint}/candles?interval=15m&limit=300`);
          expect(response.status).toBe(200);
          return z.object({ candles: z.array(CandleSchema) }).parse(await response.json()).candles.length;
        }),
    );
    launchCandles.sort((a, b) => a - b);
    expect(launchCandles.length).toBeGreaterThan(2);
    const distribution = `startup launch candle counts: ${launchCandles.join(", ")}`;
    expect(launchCandles.filter((count) => count <= 1).length * 2, distribution).toBeLessThanOrEqual(
      launchCandles.length,
    );
    const lower = launchCandles[Math.floor((launchCandles.length - 1) / 2)]!;
    const upper = launchCandles[Math.floor(launchCandles.length / 2)]!;
    if (Bun.env.DEMO_STRICT_LAUNCH_COVERAGE === "1")
      expect((lower + upper) / 2, distribution).toBeGreaterThanOrEqual(3);
  });

  it("upgrades every seeded trader to a bundled avatar without changing real users", async () => {
    const seeded = and(eq(users.demo, true), like(users.privyDid, "demo:agele:%"));
    const legacy = "https://api.dicebear.com/9.x/notionists/png?seed=legacy";
    const [real] = await db
      .insert(users)
      .values({ privyDid: `test:avatar:${crypto.randomUUID()}`, avatarUrl: legacy })
      .returning({ id: users.id });
    try {
      await db.update(users).set({ avatarUrl: legacy }).where(seeded);
      await seedSocialDemo(db);
      const fixtureHandles = Object.keys(demoTraderAvatars) as (keyof typeof demoTraderAvatars)[];
      const rows = await db
        .select({ handle: users.handle, avatarUrl: users.avatarUrl })
        .from(users)
        .where(seeded);
      expect(rows).toHaveLength(fixtureHandles.length);
      for (const handle of fixtureHandles) {
        const path = demoTraderAvatarPath(handle);
        expect(rows).toContainEqual({ handle, avatarUrl: demoAssetUrl(path) });
        const asset = await app.request(path);
        expect(asset.status).toBe(200);
        expect(asset.headers.get("content-type")).toBe("image/webp");
        expect(asset.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
        expect((await asset.text()).slice(8, 12)).toBe("WEBP");
      }
      expect((await app.request("/demo/avatars/unknown.webp")).status).toBe(404);
      const [stored] = await db
        .select({ avatarUrl: users.avatarUrl })
        .from(users)
        .where(eq(users.id, real!.id));
      expect(stored?.avatarUrl).toBe(legacy);
    } finally {
      await db.delete(users).where(eq(users.id, real!.id));
    }
  });

  it("uses token detail metadata for increased, price-spike and new-listing rows", async () => {
    for (const type of ["increased", "price-spike", "new-listing"] as const) {
      const { items } = await feed(`types=${type}&limit=3`);
      expect(items.length).toBeGreaterThan(0);
      for (const item of items) {
        const response = await app.request(`/v1/tokens/${item.mint}`);
        expect(response.status).toBe(200);
        const { mint, name, symbol, imageUrl } = TokenSchema.parse(await response.json());
        expect(item).toMatchObject({ mint, name, symbol, imageUrl });
        expect(imageUrl).not.toBeNull();
        expect(imageUrl).not.toContain("dicebear");
      }
    }
  });

  it("serves fixture metadata and the bundled WebP on demo token surfaces", async () => {
    const launched = ingested.find((event) => event.kind === "TokenLaunched")!;
    const fixture = recordedLaunch(launched.mint)!;
    const { mint, name, symbol, decimals, creator } = fixture;
    const imageUrl = demoAssetUrl(fixture.imageUrl);
    expect(launched).toMatchObject({ mint, decimals, creator, source: "demo" });
    const expected = { mint, name, symbol, decimals, imageUrl };
    const detail = await app.request(`/v1/tokens/${mint}`);
    expect(detail.status).toBe(200);
    expect(TokenSchema.parse(await detail.json())).toMatchObject(expected);
    const search = await app.request(`/v1/search?q=${mint}`);
    expect(search.status).toBe(200);
    const results = z.object({ tokens: z.array(TokenSchema) }).parse(await search.json()).tokens;
    expect(results.find((token) => token.mint === mint)).toMatchObject(expected);
    expect(results.every((token) => !token.imageUrl?.includes("dicebear"))).toBe(true);
    const holders = await app.request(`/v1/tokens/${mint}/holders`);
    expect(holders.status).toBe(200);
    const holderList = TokenHolderListSchema.parse(await holders.json());
    expect(holderList.mint).toBe(mint);
    expect(JSON.stringify(holderList)).not.toContain('"imageUrl":"https://api.dicebear.com/');
    const logo = await app.request(fixture.imageUrl);
    expect(logo.status).toBe(200);
    expect(logo.headers.get("content-type")).toBe("image/webp");
    expect(logo.headers.get("cross-origin-resource-policy")).toBe("cross-origin");
    expect(Buffer.from(await logo.arrayBuffer()).toString("ascii", 8, 12)).toBe("WEBP");
    expect((await app.request("/demo/logos/not-a-mint.webp")).status).toBe(404);
  });

  it("lists every demo launch as a new-listing row, newest first, across pages", async () => {
    const launches = ingested.filter((event) => event.kind === "TokenLaunched");
    const rows = (await all("types=new-listing")).filter((row) => launches.some((l) => l.mint === row.mint));
    expect(rows.length).toBe(launches.length);
    expect(new Set(rows.map((row) => row.id)).size).toBe(rows.length);
    for (const [index, row] of rows.entries()) {
      expect(row).toMatchObject({ kind: "new-listing", eventType: "new-listing", source: "demo" });
      if (row.kind !== "new-listing") throw new Error("unexpected row");
      expect(row.creator).toBeString();
      expect(row.venue).toBeString();
      const previous = rows[index - 1];
      if (previous) expect(previous.createdAt >= row.createdAt).toBe(true);
    }
  });

  it("derives price spikes from completed 15-minute candle windows", async () => {
    const spikes = (await all("types=price-spike", 3)).filter((row) =>
      ingested.some((event) => event.mint === row.mint),
    );
    expect(spikes.length).toBeGreaterThan(0);
    for (const spike of spikes) {
      if (spike.kind !== "price-spike") throw new Error("unexpected row");
      expect(spike.priceChangePct).toBeGreaterThanOrEqual(25);
      expect(spike.volumeUsd).toBeGreaterThanOrEqual(1000);
      expect(spike.windowSeconds).toBe(900);
      expect(spike.createdAt % 900).toBe(0);
      expect(spike.createdAt * 1000).toBeLessThanOrEqual(Date.now());
    }
  });

  it.each(["indexed", "live"] as const)(
    "emits a known recorded large-cap spike with %s trending",
    async (provider) => {
      const mint = "pumpCmXqMfrsAkQ5r49WcJnRayYRqmXz6ae8H7H9Dfn";
      const end = Date.parse("2026-12-01T03:30:00Z");
      const clock = spyOn(Date, "now").mockReturnValue(end - 1);
      const originalProvider = env.MARKET_DATA_PROVIDER;
      try {
        env.MARKET_DATA_PROVIDER = provider;
        const market = createMarketDataProvider();
        const client = testApp({ market, tokens: new TokenService(market) });
        const readSpikes = async () => (await feed(`types=price-spike&mint=${mint}`, client)).items;
        expect((await readSpikes()).some((row) => row.createdAt === end / 1000)).toBe(false);
        clock.mockReturnValue(end);
        const [spike] = await readSpikes();
        if (spike?.kind !== "price-spike") throw new Error("Missing recorded price spike");

        const token = await client.request(`/v1/tokens/${mint}`);
        expect(token.status).toBe(200);
        const { name, symbol, imageUrl } = TokenSchema.parse(await token.json());
        expect(imageUrl).not.toBeNull();
        expect(imageUrl).not.toContain("dicebear");
        expect(spike).toMatchObject({
          mint,
          name,
          symbol,
          imageUrl,
          createdAt: end / 1000,
          windowSeconds: 900,
        });

        const chart = await client.request(`/v1/tokens/${mint}/candles?interval=1m&limit=16`);
        expect(chart.status).toBe(200);
        const { candles } = z.object({ candles: z.array(CandleSchema) }).parse(await chart.json());
        const window = candles.filter((bar) => bar.time >= end / 1000 - 900 && bar.time < end / 1000);
        expect(window).toHaveLength(15);
        const close = window.at(-1)!.close;
        expect(spike.priceUsd).toBe(close);
        expect(spike.priceChangePct).toBeCloseTo((close / window[0]!.open - 1) * 100, 8);
        expect(spike.priceChangePct).toBeCloseTo(6.392359, 5);
        expect(spike.volumeUsd).toBeCloseTo(
          window.reduce((total, bar) => total + bar.volume, 0),
          5,
        );
      } finally {
        env.MARKET_DATA_PROVIDER = originalProvider;
        clock.mockRestore();
      }
    },
  );

  it("applies both cap tiers to live candles using the window close", async () => {
    const bucket = Math.floor(Date.now() / 900_000) * 900 - 900;
    const cases = [
      { mint: "large-cap-five-percent", supply: 95_238_096, close: 1.05 },
      { mint: "small-cap-five-percent", supply: 95_238_095, close: 1.05 },
      { mint: "small-cap-twenty-five-percent", supply: 1_000_000, close: 1.25 },
    ];
    const mints = cases.map(({ mint }) => mint);
    try {
      await db.insert(chainTokens).values(
        cases.map<typeof chainTokens.$inferInsert>(({ mint, supply }) => ({
          source: "solana",
          mint,
          venue: "pump.fun",
          pool: mint,
          creator: mint,
          name: mint,
          symbol: mint,
          decimals: 0,
          totalSupplyRaw: String(supply),
          launchedAt: bucket,
          priceUsd: 3,
        })),
      );
      await db.insert(chainCandles).values(
        cases.map<typeof chainCandles.$inferInsert>(({ mint, close }) => ({
          source: "solana",
          mint,
          time: bucket,
          open: 1,
          close,
          high: close,
          low: 1,
          volume: 1000,
          firstTradeKey: "first",
          lastTradeKey: "last",
        })),
      );
      const live = new PgSocialRepository(db, undefined, { chainSource: "solana" });
      for (const { mint, close } of cases) {
        const { items } = await live.systemFeed({ limit: 1, mint, types: ["price-spike"] });
        if (mint === "small-cap-five-percent") expect(items).toEqual([]);
        else expect(items).toMatchObject([{ mint, priceUsd: close, createdAt: bucket + 900 }]);
      }
    } finally {
      await db
        .delete(chainCandles)
        .where(and(eq(chainCandles.source, "solana"), inArray(chainCandles.mint, mints)));
      await db
        .delete(chainTokens)
        .where(and(eq(chainTokens.source, "solana"), inArray(chainTokens.mint, mints)));
    }
  });

  it("pages spikes past the scan window and only counts whole 15-minute windows", async () => {
    const page = async (repository: PgSocialRepository) => {
      const rows = [];
      let cursor: string | null = null;
      do {
        const batch: Awaited<ReturnType<PgSocialRepository["systemFeed"]>> = await repository.systemFeed({
          cursor: cursor ? decodeCursor(cursor) : undefined,
          limit: 2,
          types: ["price-spike"],
        });
        rows.push(...batch.items);
        cursor = batch.nextCursor;
      } while (cursor);
      return rows.map((row) => row.id);
    };
    const narrow = await page(new PgSocialRepository(db, undefined, { spikeLookbackSeconds: 1200 }));
    const wide = await page(new PgSocialRepository(db, undefined, { spikeLookbackSeconds: 30 * 24 * 3600 }));
    expect(wide.length).toBeGreaterThan(0);
    expect(narrow).toEqual(wide);
  });

  it("merges system and trader rows into one ordered stream without gaps or duplicates", async () => {
    const types = "types=bought,increased,new-listing,price-spike,milestone";
    const paged = await all(types, 4);
    const whole = await all(types, 100);
    expect(paged.map((row) => row.id)).toEqual(whole.map((row) => row.id));
    expect(new Set(paged.map((row) => row.kind))).toEqual(
      new Set(["trade", "new-listing", "price-spike", "milestone"]),
    );
    for (const [index, row] of paged.entries()) {
      const previous = paged[index - 1];
      if (previous)
        expect(
          previous.createdAt > row.createdAt ||
            (previous.createdAt === row.createdAt && previous.id > row.id),
        ).toBe(true);
    }
  });

  it("keeps system rows out of trader-scoped filters and applies the market cap range", async () => {
    const types = "types=new-listing,price-spike";
    expect((await feed(`${types}&minSizeUsd=1`)).items).toEqual([]);
    expect((await feed(`${types}&minPortfolioUsd=1`)).items).toEqual([]);
    expect((await feed(`${types}&minPriceSinceFirstBuyPct=0`)).items).toEqual([]);
    const listings = await all(types, 100);
    const caps = listings.map((row) => row.marketCapUsd).filter((cap): cap is number => cap !== null);
    expect(caps.length).toBeGreaterThan(0);
    const floor = caps.sort((a, b) => a - b)[Math.floor(caps.length / 2)]!;
    const capped = await all(`${types}&minMarketCapUsd=${floor}`, 100);
    expect(capped.length).toBeGreaterThan(0);
    expect(capped.length).toBeLessThan(listings.length);
    expect(capped.every((row) => row.marketCapUsd !== null && row.marketCapUsd >= floor)).toBe(true);
    const ceiling = await all(`${types}&maxMarketCapUsd=${floor}`, 100);
    expect(ceiling.every((row) => row.marketCapUsd !== null && row.marketCapUsd <= floor)).toBe(true);
  });
});

describe("feed trader rows", () => {
  it("marks buys into an open position as increased and keeps the opening buy as bought", async () => {
    const trades = (await all("types=bought,increased", 100)).filter((row) => row.kind === "trade");
    expect(new Set(trades.map((row) => row.eventType))).toEqual(new Set(["bought", "increased"]));
    const byPosition = Map.groupBy(trades, (row) => (row.kind === "trade" ? row.positionId : null));
    for (const [positionId, rows] of byPosition) {
      expect(positionId).toBeString();
      expect(rows.filter((row) => row.eventType === "bought").length).toBeLessThanOrEqual(1);
      expect(rows.at(-1)!.eventType).toBe(rows.length === 1 ? rows[0]!.eventType : "bought");
    }
    expect((await all("types=increased", 100)).every((row) => row.eventType === "increased")).toBe(true);
  });

  it("links milestones to their position and names multi-user members and new-trader bios", async () => {
    const [milestone] = (await feed("types=milestone&limit=1")).items;
    expect(milestone).toMatchObject({ kind: "milestone", positionId: expect.any(String) });
    const [group] = (await feed("types=multi-user&limit=1")).items;
    if (group?.kind !== "multi-user") throw new Error("missing multi-user row");
    expect(group.members.length).toBe(Math.min(group.traderCount, 5));
    expect(new Set(group.members.map((member) => member.wallet)).size).toBe(group.members.length);
    expect(group.members.map((member) => member.wallet)).toContain(group.wallet);
    const [newcomer] = (await feed("types=new-trader&limit=1")).items;
    if (newcomer?.kind !== "new-trader") throw new Error("missing new-trader row");
    const [profile] = await db
      .select({ bio: users.bio })
      .from(users)
      .where(inArray(users.walletAddress, [newcomer.wallet]));
    expect(newcomer.bio).toBe(profile!.bio);
    expect(newcomer.bio).toBeString();
  });
});
