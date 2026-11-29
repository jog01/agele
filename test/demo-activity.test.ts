import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { address } from "@solana/kit";
import { and, eq, inArray, like, lte } from "drizzle-orm";
import { getDb } from "../src/db/client";
import { seedDemoActivity, seedSocialDemo } from "../src/db/seed-social";
import { portfolioSnapshots, positions, publicPortfolioHourly, trades, users } from "../src/models";
import { InMemoryFollowRepository } from "../src/repositories/follow.repository";
import { PgPositionLeaderboardRepository } from "../src/repositories/position-leaderboard.repository";
import { PgSocialRepository } from "../src/repositories/social.repository";
import { demoPrice } from "../src/services/market-data/demo-replay";
import { PositionLeaderboardService } from "../src/services/position-leaderboard.service";
import { SOL, socialDemoFixture } from "./helpers";

const DAY = 86_400_000;
const now = Date.now();

describe("seedDemoActivity on a demo store seeded ten days ago", () => {
  const fixture = socialDemoFixture(now - 10 * DAY);
  const db = getDb();
  let added = 0;
  beforeAll(async () => {
    await fixture.setUp();
    added = await seedDemoActivity(db, now);
  });
  afterAll(fixture.tearDown);
  const board = (at: number) =>
    new PositionLeaderboardService(
      new PgPositionLeaderboardRepository(db),
      new InMemoryFollowRepository(),
      () => at,
    );

  it("fills the 24h and 7d Positions windows with closed seeded positions", async () => {
    expect(added).toBeGreaterThan(150);
    const service = board(now);
    const day = await service.leaderboard({ window: "24h", limit: 100 });
    const week = await service.leaderboard({ window: "7d", limit: 100 });
    expect(day.entries.length).toBeGreaterThanOrEqual(10);
    expect(week.entries.length).toBeGreaterThan(day.entries.length);
    for (const entry of [...day.entries, ...week.entries]) {
      expect(entry.source).toBe("demo");
      expect(entry.closedAt * 1000).toBeLessThanOrEqual(now);
      expect(entry.token.imageUrl).toStartWith("https://");
      expect(entry.avgEntryMarketCapUsd).toBeGreaterThan(0);
      expect(entry.holdSeconds).toBeGreaterThanOrEqual(300);
      expect(entry.holdSeconds).toBeLessThanOrEqual(12 * 3600);
    }
    expect(day.entries.every((entry) => entry.closedAt * 1000 >= now - DAY)).toBe(true);
    expect(week.entries.some((entry) => entry.thesis)).toBe(true);
    expect(week.entries.some((entry) => !entry.thesis)).toBe(true);
    for (const invested of ["lt100", "100-1k", "1k-10k", "10k-100k", "gt100k"] as const)
      expect((await service.leaderboard({ window: "7d", invested, limit: 1 })).entries).toHaveLength(1);
  });

  it("only adds new slots on rerun and keeps rolling forward", async () => {
    expect(await seedDemoActivity(db, now)).toBe(0);
    const before = (await db.select().from(trades).where(like(trades.signature, "demo:%:roll:%"))).length;
    const later = now + DAY;
    expect(await seedDemoActivity(db, later)).toBeGreaterThan(0);
    const after = (await db.select().from(trades).where(like(trades.signature, "demo:%:roll:%"))).length;
    expect(after - before).toBeGreaterThanOrEqual(20);
    const day = await board(later).leaderboard({ window: "24h", limit: 100 });
    expect(day.entries.length).toBeGreaterThanOrEqual(10);
    expect(day.entries.every((entry) => entry.closedAt * 1000 >= now)).toBe(true);
  });

  it("keeps an existing demo WIF discussion's five-minute bucket reachable on upgrade", async () => {
    const [baseline] = await db.select().from(trades).where(eq(trades.signature, "demo:northstar:0"));
    const ids = ["demo:tapereader:0", "demo:candlejournal:0"];
    const pair = await db.select().from(trades).where(inArray(trades.signature, ids));
    expect(pair).toHaveLength(2);
    const at = baseline!.executedAt.getTime() - 3 * 60_000;
    const target = {
      kind: "multi-user",
      mint: address(pair[0]!.mint),
      side: "buy",
      bucket: Math.floor(at / 300_000) * 300,
    } as const;
    await db
      .update(trades)
      .set({ executedAt: new Date(at), solPriceUsd: null })
      .where(inArray(trades.signature, ids));
    const repository = new PgSocialRepository(db);
    expect(await repository.discussionMint(target)).toBe(target.mint);
    await seedSocialDemo(db, now);
    expect(await repository.discussionMint(target)).toBe(target.mint);
    const after = await db.select().from(trades).where(inArray(trades.signature, ids));
    expect(after.map((fill) => fill.executedAt.getTime())).toEqual([at, at]);
  });

  it("refreshes stale USD values even when the demo fill already has a SOL quote", async () => {
    const [fill] = await db.select().from(trades).where(eq(trades.signature, "demo:northstar:0"));
    const predicate = and(eq(positions.userId, fill!.userId), eq(positions.mint, fill!.mint));
    const [original] = await db.select().from(positions).where(predicate);
    await db
      .update(trades)
      .set({ solPriceUsd: "1", quoteAmountUsd: "1", priceUsd: "1" })
      .where(eq(trades.id, fill!.id));
    await db.update(positions).set({ costBasisUsd: "1" }).where(predicate);
    await seedSocialDemo(db, now);
    const [updated] = await db.select().from(trades).where(eq(trades.id, fill!.id));
    expect(Number(updated!.solPriceUsd)).toBe(demoPrice(SOL, fill!.executedAt.getTime() / 1000)!);
    expect(updated!.quoteAmountUsd).toBe(fill!.quoteAmountUsd);
    const [position] = await db.select().from(positions).where(predicate);
    expect(position!.costBasisUsd).toBe(original!.costBasisUsd);
  });

  it("recomputes both old daily and hourly USD snapshots from replay, without touching live history", async () => {
    const [holding] = await db.select().from(trades).where(like(trades.signature, "demo:%:holding")).limit(1);
    const userId = holding!.userId;
    const time = Math.ceil(holding!.executedAt.getTime() / DAY) * DAY;
    const hour = new Date(time);
    const day = hour.toISOString().slice(0, 10);
    const [live] = await db
      .insert(users)
      .values({ privyDid: `test:snapshot:${crypto.randomUUID()}` })
      .returning();
    try {
      await db
        .insert(portfolioSnapshots)
        .values([
          { userId, day, valueUsd: "99999", positionsValueUsd: "99999" },
          { userId: live!.id, day, valueUsd: "123", positionsValueUsd: "123" },
        ])
        .onConflictDoUpdate({
          target: [portfolioSnapshots.userId, portfolioSnapshots.day],
          set: { valueUsd: "99999", positionsValueUsd: "99999" },
        });
      await db
        .insert(publicPortfolioHourly)
        .values([
          { userId, hour, valueUsd: "99999" },
          { userId: live!.id, hour, valueUsd: "123" },
        ])
        .onConflictDoUpdate({
          target: [publicPortfolioHourly.userId, publicPortfolioHourly.hour],
          set: { valueUsd: "99999" },
        });
      const balances = new Map<string, number>();
      for (const fill of await db
        .select()
        .from(trades)
        .where(and(eq(trades.userId, userId), lte(trades.executedAt, hour)))) {
        balances.set(
          fill.mint,
          (balances.get(fill.mint) ?? 0) + Number(fill.tokenAmount) * (fill.side === "buy" ? 1 : -1),
        );
      }
      expect(balances.get(holding!.mint)).toBeGreaterThan(0);
      const expected = Number(
        [...balances]
          .reduce((sum, [mint, amount]) => sum + Math.max(amount, 0) * demoPrice(mint, time / 1000)!, 0)
          .toFixed(2),
      );
      expect(expected).toBeGreaterThan(0);
      await seedSocialDemo(db, now);
      const daily = await db.select().from(portfolioSnapshots).where(eq(portfolioSnapshots.day, day));
      const hourly = await db
        .select()
        .from(publicPortfolioHourly)
        .where(eq(publicPortfolioHourly.hour, hour));
      const replayed = daily.find((row) => row.userId === userId);
      expect(Number(replayed?.valueUsd)).toBe(expected);
      expect(Number(replayed?.positionsValueUsd)).toBe(expected);
      expect(Number(hourly.find((row) => row.userId === userId)?.valueUsd)).toBe(expected);
      expect(Number(daily.find((row) => row.userId === live!.id)?.valueUsd)).toBe(123);
      expect(Number(hourly.find((row) => row.userId === live!.id)?.valueUsd)).toBe(123);
    } finally {
      await db.delete(portfolioSnapshots).where(eq(portfolioSnapshots.userId, live!.id));
      await db.delete(users).where(eq(users.id, live!.id));
    }
  });
});
