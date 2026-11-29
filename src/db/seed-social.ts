import { createHash } from "node:crypto";
import { getBase58Decoder } from "@solana/kit";
import { and, asc, eq, gte, inArray, isNull, like, sql } from "drizzle-orm";
import { decimal, divide, formatDecimal, multiply } from "../lib/decimal";
import {
  comments,
  follows,
  notifications,
  portfolioSnapshots,
  positions,
  publicPortfolioHourly,
  reactions,
  theses,
  tokens,
  trades,
  users,
} from "../models";
import { insertNotifications } from "../repositories/notification.repository";
import { type IndexedTrade, PgTradeRepository } from "../repositories/trade.repository";
import { SOL_MINT } from "../services/helius-parser";
import { demoMarketCap, demoPrice, demoTradeSize } from "../services/market-data/demo-replay";
import { MockMarketDataProvider } from "../services/market-data/mock.provider";
import { positionEpisodes } from "../services/position-episodes";
import type { Db } from "./client";

const traders = [
  [
    "northstar",
    "Nora",
    "I trade the open and leave the afternoon alone.",
    "Watching the first SOL pullback after the open. If the bid holds, I'll keep a runner.",
  ],
  [
    "basispoints",
    "Marin",
    "Small size, swing timeframes, lots of notes.",
    "JUP is back at last week's range low. Starter size until it takes the midpoint.",
  ],
  [
    "bonkledger",
    "Teo",
    "Tracking meme liquidity, not follower counts.",
    "BONK volume improved without much price extension. I like that better than chasing the first candle.",
  ],
  [
    "tapereader",
    "Amelia",
    "Mostly flat; I wait for an obvious invalidation.",
    "WIF held its prior breakout on a quiet retest. I'll cut it if we lose that level on volume.",
  ],
  [
    "fadesonly",
    "Suki",
    "A countertrend trader who still uses stops.",
    "Letting TRUMP settle after the spike. My entry is small enough to wait out the first retrace.",
  ],
  [
    "onchainlee",
    "Lee",
    "Watching liquid names and writing down every exit.",
    "Liquidity recovered faster than price today. Took a little exposure, with a hard stop below the range.",
  ],
  [
    "solails",
    "Dani",
    "Swing trades around a core SOL position.",
    "Keeping the slower position and scaling out of the short-term trade into this offer.",
  ],
  [
    "routefinder",
    "Priya",
    "Execution nerd. Logs slippage on every trade.",
    "The fill was cleaner than expected, but I'm not adding unless the spread stays narrow.",
  ],
  [
    "smallsize",
    "Ben",
    "My default position is smaller than my conviction.",
    "Took off a quarter into resistance. I'd rather reload lower than give back the whole move.",
  ],
  [
    "wickwatch",
    "Iris",
    "Reclaims and failed breakdowns on the hourly.",
    "The sell sweep got absorbed. I'm long the reclaim, not the breakout.",
  ],
  [
    "closingbell",
    "Rafi",
    "Watching closes, ignoring most five-minute bars.",
    "This is still inside the daily range. Happy with the starter but won't average down today.",
  ],
  [
    "candlejournal",
    "June",
    "Trade journal first, takes second.",
    "Trimmed on the bounce; that leaves enough size to test my read without chasing the next leg.",
  ],
] as const;

const followGraph = [
  [1, 6, 9],
  [0, 7, 10],
  [3, 4, 9],
  [0, 2, 11],
  [2, 3],
  [0, 7, 8],
  [0, 5, 7],
  [1, 5, 6],
  [1, 7, 11],
  [2, 3, 10],
  [0, 1, 9],
  [3, 8, 10],
];
const replies = [
  "Watching that level too. I'd like to see it hold on a second test.",
  "My fill was a little wider there. Keeping the rest of my orders smaller.",
  "Same read on liquidity. I'm waiting for the close before adding.",
];
const day = 86_400;
/**
 * One closed position per trader on a second token, spread across the positions leaderboard's
 * invested buckets and hold times: [invested USD, opened age, closed age].
 */
const SIZED_POSITIONS = [
  [45, 9000, 7200],
  [450, 5 * 3600, 2 * 3600],
  [25_000, 3 * day, day],
  [180_000, 20 * day, 6 * day],
  [70, 70 * day, 25 * day],
  [640, 120 * day, 10 * day],
] as const;
const sizedTheses = [
  "scalp into the open: in for the first impulse, out before the half-hour.",
  "intraday range play. Take the move back to the mid and step aside.",
  "event trade sized up for the unlock. Out after two sessions either way.",
  "core swing. Sized for a two-week trend, cut if the weekly level breaks.",
  "small starter while the chart bases. Will size up only on a reclaim.",
  "long-term hold through the cycle. Trimming only into strength.",
] as const;
const swingTheses = [
  "swing from the range low. Plan is to sell into the first retest of the highs.",
  "rotation trade while volume moves back into majors. Out within the week.",
  "reclaim of the weekly open. Full exit if momentum fades into resistance.",
] as const;
const seedId = (group: number, index: number) =>
  `ade10000-0000-4000-800${group}-${index.toString(16).padStart(12, "0")}`;
const demoWallet = (handle: string) =>
  getBase58Decoder().decode(createHash("sha256").update(`agele demo wallet:${handle}`).digest());

function fillQuote(mint: string, time: number, amount: bigint) {
  const priceUsd = demoPrice(mint, time)!;
  const marketCapUsd = demoMarketCap(mint, time)!;
  const solPriceUsd = decimal(demoPrice(SOL_MINT, time)!.toFixed(18));
  const usd = multiply(amount, decimal(priceUsd.toFixed(18)));
  return { usd, marketCapUsd, solPriceUsd, quoteAmount: divide(usd, solPriceUsd), quoteMint: SOL_MINT };
}

function recordFill(
  repository: PgTradeRepository,
  fill: Omit<IndexedTrade, keyof ReturnType<typeof fillQuote>>,
) {
  return repository.record({ ...fill, ...fillQuote(fill.mint, fill.timestamp, fill.amount) });
}

function milestoneWindow(mint: string, anchor: number) {
  let trough = anchor - 26 * day;
  let openedAt = trough;
  let closedAt = trough + 3600;
  let gain = 0;
  for (let time = closedAt; time < anchor - 6 * day; time += 3600) {
    const price = demoPrice(mint, time)!;
    const troughPrice = demoPrice(mint, trough)!;
    const difference = price - troughPrice;
    if (difference > gain) {
      openedAt = trough;
      closedAt = time;
      gain = difference;
    }
    if (difference < 0) trough = time;
  }
  return { openedAt, closedAt, gain };
}

async function refreshDemoPortfolio(db: Db, userId: string, now: number) {
  await db.transaction(async (tx) => {
    const [profile] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.demo, true)))
      .for("no key update");
    if (!profile) return;
    const [fills, existingDays, existingHours] = await Promise.all([
      tx
        .select({ mint: trades.mint, amount: trades.tokenAmount, side: trades.side, time: trades.executedAt })
        .from(trades)
        .where(and(eq(trades.userId, userId), like(trades.signature, "demo:%")))
        .orderBy(asc(trades.executedAt)),
      tx
        .select({ day: portfolioSnapshots.day })
        .from(portfolioSnapshots)
        .where(eq(portfolioSnapshots.userId, userId)),
      tx
        .select({ hour: publicPortfolioHourly.hour })
        .from(publicPortfolioHourly)
        .where(eq(publicPortfolioHourly.userId, userId)),
    ]);
    const midnight = Math.floor(now / 1000 / day) * day;
    const hour = Math.floor(now / 3_600_000) * 3600;
    const days = new Set(existingDays.map((row) => Date.parse(row.day) / 1000));
    const hours = new Set(existingHours.map((row) => row.hour.getTime() / 1000));
    for (let i = 0; i <= 30; i++) days.add(midnight - i * day);
    for (let i = 0; i <= 24; i++) hours.add(hour - i * 3600);
    const balances = new Map<string, bigint>();
    const daily: (typeof portfolioSnapshots.$inferInsert)[] = [];
    const hourly: (typeof publicPortfolioHourly.$inferInsert)[] = [];
    let next = 0;
    for (const time of [...new Set([...days, ...hours])].sort((a, b) => a - b)) {
      while (fills[next] && fills[next]!.time.getTime() <= time * 1000) {
        const { mint, side, amount } = fills[next++]!;
        balances.set(mint, (balances.get(mint) ?? 0n) + decimal(amount) * (side === "buy" ? 1n : -1n));
      }
      let value = 0;
      for (const [mint, balance] of balances) {
        const price = demoPrice(mint, time);
        if (balance > 0n && price !== null) value += Number(formatDecimal(balance)) * price;
      }
      const valueUsd = value.toFixed(2);
      const at = new Date(time * 1000);
      if (days.has(time))
        daily.push({ userId, day: at.toISOString().slice(0, 10), valueUsd, positionsValueUsd: valueUsd });
      if (hours.has(time)) hourly.push({ userId, hour: at, valueUsd });
    }
    await tx
      .insert(portfolioSnapshots)
      .values(daily)
      .onConflictDoUpdate({
        target: [portfolioSnapshots.userId, portfolioSnapshots.day],
        set: { valueUsd: sql`excluded.value_usd`, positionsValueUsd: sql`excluded.positions_value_usd` },
        setWhere: sql`(${portfolioSnapshots.valueUsd}, ${portfolioSnapshots.positionsValueUsd}) is distinct from (excluded.value_usd, excluded.positions_value_usd)`,
      });
    await tx
      .insert(publicPortfolioHourly)
      .values(hourly)
      .onConflictDoUpdate({
        target: [publicPortfolioHourly.userId, publicPortfolioHourly.hour],
        set: { valueUsd: sql`excluded.value_usd` },
        setWhere: sql`${publicPortfolioHourly.valueUsd} is distinct from excluded.value_usd`,
      });
  });
}

async function repriceDemoFills(db: Db, userId: string) {
  await db.transaction(async (tx) => {
    const [profile] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, userId), eq(users.demo, true)))
      .for("no key update");
    if (!profile) return;
    const fills = await tx
      .select()
      .from(trades)
      .where(and(eq(trades.userId, userId), like(trades.signature, "demo:%")))
      .orderBy(asc(trades.createdAt), asc(trades.executedAt), asc(trades.id));
    if (!fills.some(({ solPriceUsd }) => solPriceUsd === null)) return;
    const balances = new Map<string, { quantity: bigint; costBasisUsd: bigint; realizedPnlUsd: bigint }>();
    for (const fill of fills) {
      const time = fill.executedAt.getTime() / 1000;
      if (demoPrice(fill.mint, time) === null) continue;
      const amount = decimal(fill.tokenAmount);
      const { usd, marketCapUsd, solPriceUsd } = fillQuote(fill.mint, time, amount);
      const balance = balances.get(fill.mint) ?? { quantity: 0n, costBasisUsd: 0n, realizedPnlUsd: 0n };
      let realized = 0n;
      if (fill.side === "buy") {
        balance.quantity += amount;
        balance.costBasisUsd += usd;
      } else {
        const sold = balance.quantity < amount ? balance.quantity : amount;
        const basis = balance.quantity ? (balance.costBasisUsd * sold) / balance.quantity : 0n;
        realized = (usd * sold) / amount - basis;
        balance.quantity -= sold;
        balance.costBasisUsd -= basis;
        balance.realizedPnlUsd += realized;
      }
      balances.set(fill.mint, balance);
      await tx
        .update(trades)
        .set({
          quoteAmountUsd: formatDecimal(usd),
          solPriceUsd: formatDecimal(solPriceUsd),
          priceUsd: formatDecimal(divide(usd, amount)),
          marketCapUsd: marketCapUsd.toFixed(2),
          realizedPnlUsd: formatDecimal(realized),
        })
        .where(eq(trades.id, fill.id));
    }
    for (const [mint, balance] of balances) {
      await tx
        .update(positions)
        .set({
          quantity: formatDecimal(balance.quantity),
          costBasisUsd: formatDecimal(balance.costBasisUsd),
          realizedPnlUsd: formatDecimal(balance.realizedPnlUsd),
        })
        .where(and(eq(positions.userId, userId), eq(positions.mint, mint)));
    }
  });
}

async function upgradeDemoFill(
  db: Db,
  fill: { userId: string; signature: string; mint: string; timestamp: number },
  priorTimestamps: number[],
) {
  await db.transaction(async (tx) => {
    const [profile] = await tx
      .select({ id: users.id })
      .from(users)
      .where(and(eq(users.id, fill.userId), eq(users.demo, true)))
      .for("update");
    if (!profile) return;
    const [legacy] = await tx
      .select()
      .from(trades)
      .where(
        and(
          eq(trades.userId, fill.userId),
          eq(trades.signature, fill.signature),
          eq(trades.mint, fill.mint),
          inArray(
            trades.executedAt,
            priorTimestamps.map((time) => new Date(time * 1000)),
          ),
        ),
      );
    if (!legacy) return;
    await tx
      .update(trades)
      .set({
        executedAt: new Date(fill.timestamp * 1000),
        solPriceUsd: null,
      })
      .where(eq(trades.id, legacy.id));
  });
}

export async function seedSocialDemo(db: Db, now = Date.now()) {
  const profiles = traders.map(([handle, displayName, bio], index) => ({
    id: seedId(0, index),
    privyDid: `demo:agele:${handle}`,
    walletAddress: demoWallet(handle),
    handle,
    displayName,
    bio,
    avatarUrl: `https://api.dicebear.com/9.x/notionists/png?seed=${handle}`,
    demo: true,
    createdAt: new Date((Math.floor(now / 1000) - 35 * day) * 1000),
  }));
  await db.insert(users).values(profiles).onConflictDoNothing({ target: users.id });
  const [first] = await db
    .select({ createdAt: users.createdAt })
    .from(users)
    .where(eq(users.id, profiles[0]!.id));
  const [baseline] = await db
    .select({ executedAt: trades.executedAt })
    .from(trades)
    .where(and(eq(trades.userId, profiles[0]!.id), eq(trades.signature, "demo:northstar:0")));
  const anchor = baseline
    ? baseline.executedAt.getTime() / 1000 + 21 * day
    : first!.createdAt.getTime() / 1000 + 35 * day;
  const market = new MockMarketDataProvider(() => anchor * 1000);
  const mints = MockMarketDataProvider.mints;
  const metadata = await Promise.all(mints.map((mint) => market.getToken(mint)));
  const repository = new PgTradeRepository(db);
  for (const [index, profile] of profiles.entries()) {
    const { mint, symbol, name, imageUrl, decimals } = metadata[index % mints.length]!;
    // The two WIF traders share an historical entry so the feed has a cluster as well as a real gain.
    const milestone = index === 3 || index === 11 ? milestoneWindow(mint, anchor - 3 * 60) : undefined;
    const openedAt = milestone?.openedAt ?? anchor - 21 * day - (index % mints.length) * 60;
    const price = demoPrice(mint, openedAt)!;
    const usualSize = demoTradeSize(mint, 0.25 + index / 60, true);
    const milestoneSize = index === 11 && milestone?.gain ? (1_500 * price) / milestone.gain : 0;
    const notional = Math.min(Math.max(2 * usualSize, milestoneSize), demoTradeSize(mint, 1, true));
    const quantity = 2 * Math.max(2, Math.round(notional / price / 2));
    const legs = [
      [21 * day, "buy", quantity],
      [16 * day, "sell", quantity],
      [4 * day, "buy", quantity],
      [2 * day, "sell", quantity / 2],
      [3600, "buy", quantity],
      [600, "sell", quantity / 2],
    ] as const;
    for (const [leg, [age, side, amount]] of legs.entries()) {
      const fill = {
        userId: profile.id,
        wallet: profile.walletAddress,
        mint,
        symbol,
        name,
        imageUrl,
        decimals,
        amount: decimal(String(amount)),
        side,
        signature: `demo:${profile.handle}:${leg}`,
        timestamp:
          (leg === 0 ? milestone?.openedAt : leg === 1 ? milestone?.closedAt : undefined) ??
          anchor - age - (index % mints.length) * 60,
      };
      const stored = await recordFill(repository, fill);
      const correction = (index - (index % mints.length)) * 60;
      const priorTimestamps = [
        ...new Set([
          anchor - age - index * 60,
          anchor - age - (index % mints.length) * 60,
          fill.timestamp - correction,
        ]),
      ].filter((time) => time !== fill.timestamp);
      if (!stored && priorTimestamps.length) {
        await upgradeDemoFill(db, fill, priorTimestamps);
      }
    }
    const extra = index < 8 ? metadata[index - 4] : undefined;
    if (extra) {
      // A second holding without a thesis, so holder filters have rows to drop.
      const timestamp = anchor - 4 * day - index * 3600;
      const amount =
        2 * Math.max(2, Math.round(demoTradeSize(extra.mint, 0.3, true) / demoPrice(extra.mint, timestamp)!));
      await recordFill(repository, {
        userId: profile.id,
        wallet: profile.walletAddress,
        mint: extra.mint,
        symbol: extra.symbol,
        name: extra.name,
        imageUrl: extra.imageUrl,
        decimals: extra.decimals,
        amount: decimal(String(amount)),
        side: "buy",
        signature: `demo:${profile.handle}:holding`,
        timestamp,
      });
    }
    const sized = metadata[(index + 3) % mints.length]!;
    const [investedUsd, openedAge, closedAge] = SIZED_POSITIONS[index % SIZED_POSITIONS.length]!;
    const sizedAmount =
      Math.min(investedUsd, demoTradeSize(sized.mint, 1, true)) /
      demoPrice(sized.mint, anchor - openedAge - index * 60)!;
    for (const [leg, [age, side]] of (
      [
        [openedAge, "buy"],
        [closedAge, "sell"],
      ] as const
    ).entries()) {
      await recordFill(repository, {
        userId: profile.id,
        wallet: profile.walletAddress,
        mint: sized.mint,
        symbol: sized.symbol,
        name: sized.name,
        imageUrl: sized.imageUrl,
        decimals: sized.decimals,
        amount: decimal(sizedAmount.toFixed(sized.decimals)),
        side,
        signature: `demo:${profile.handle}:sized:${leg}`,
        timestamp: anchor - age - index * 60,
      });
    }
    await repriceDemoFills(db, profile.id);
    const joinedAt = new Date((anchor - 35 * day) * 1000);
    if (first!.createdAt > joinedAt)
      await db.update(users).set({ createdAt: joinedAt }).where(eq(users.id, profile.id));
    await refreshDemoPortfolio(db, profile.id, now);
    const thesisId = seedId(1, index);
    const versionId = seedId(4, index);
    const [entry] = await db
      .select({ id: trades.id })
      .from(trades)
      .where(and(eq(trades.userId, profile.id), eq(trades.signature, `demo:${profile.handle}:2`)));
    await db
      .insert(theses)
      .values({
        id: thesisId,
        userId: profile.id,
        mint,
        wallet: profile.walletAddress,
        positionId: entry!.id,
        viewCount: 84 + index * 23,
      })
      .onConflictDoUpdate({
        target: theses.id,
        set: { viewCount: sql`excluded.view_count` },
        setWhere: eq(theses.viewCount, 0),
      });
    if (imageUrl)
      await db
        .update(tokens)
        .set({ imageUrl })
        .where(and(eq(tokens.mint, mint), isNull(tokens.imageUrl)));
    const peer = profiles[followGraph[index]![0]!]!;
    await db
      .insert(comments)
      .values([
        {
          id: versionId,
          thesisId,
          pinned: index % 4 === 0,
          userId: profile.id,
          mint,
          kind: "thesis",
          position: "long",
          body: traders[index]![3],
          createdAt: new Date((anchor - 180 - index * 60) * 1000),
        },
        {
          id: seedId(2, index),
          thesisId,
          userId: profile.id,
          mint,
          kind: "thesis",
          position: "long",
          body: `Building a ${symbol} starter in two clips. Risk is defined at the prior session low, not at my average entry.`,
          createdAt: new Date((anchor - 4 * day + 60 - index * 60) * 1000),
        },
        {
          id: seedId(3, index),
          userId: peer.id,
          mint,
          thesisId,
          parentId: versionId,
          body: replies[index % replies.length]!,
          createdAt: new Date((anchor - 120 - index * 60) * 1000),
        },
      ])
      .onConflictDoNothing();
    await db
      .insert(reactions)
      .values(
        followGraph[index]!.map((target) => ({
          postId: versionId,
          userId: profiles[target]!.id,
        })),
      )
      .onConflictDoNothing();
    for (const [group, token, signature, body] of [
      [5, sized, `demo:${profile.handle}:sized:0`, sizedTheses[index % sizedTheses.length]!],
      [
        7,
        metadata[index % mints.length]!,
        `demo:${profile.handle}:0`,
        swingTheses[index % swingTheses.length]!,
      ],
    ] as const) {
      const [opening] = await db
        .select({ id: trades.id, executedAt: trades.executedAt })
        .from(trades)
        .where(and(eq(trades.userId, profile.id), eq(trades.signature, signature)));
      await db
        .insert(theses)
        .values({
          id: seedId(group, index),
          userId: profile.id,
          mint: token.mint,
          wallet: profile.walletAddress,
          positionId: opening!.id,
          viewCount: 31 + index * 7,
        })
        .onConflictDoNothing();
      await db
        .insert(comments)
        .values({
          id: seedId(group + 1, index),
          thesisId: seedId(group, index),
          userId: profile.id,
          mint: token.mint,
          kind: "thesis",
          position: "long",
          body: `${token.symbol} ${body}`,
          createdAt: new Date(opening!.executedAt.getTime() + 60_000),
        })
        .onConflictDoNothing();
    }
  }
  await db
    .insert(follows)
    .values(
      followGraph.flatMap((targets, index) =>
        targets.map((target) => ({
          followerId: profiles[index]!.id,
          followeeWallet: profiles[target]!.walletAddress,
          createdAt: new Date((anchor - 30 * day) * 1000),
        })),
      ),
    )
    .onConflictDoNothing();

  const recipient = profiles[0]!;
  const [thesis] = await db
    .select()
    .from(theses)
    .where(eq(theses.id, seedId(1, 0)));
  const activityFills = await db.select().from(trades).where(eq(trades.userId, profiles[1]!.id));
  const activity = activityFills.find(({ signature }) => signature === "demo:basispoints:5");
  const activityEpisode = positionEpisodes(activityFills).find(({ fills }) =>
    fills.some(({ id }) => id === activity?.id),
  );
  const at = (age: number) => new Date((anchor - age) * 1000);
  const shared = { recipientId: recipient.id, demo: true };
  const target = { wallet: thesis!.wallet, positionId: thesis!.positionId, thesisId: thesis!.id };
  await insertNotifications(db, [
    ...followGraph[0]!.map((index) => ({
      ...shared,
      eventKey: `demo:thesis-like:${index}`,
      groupKey: "thesis-like:demo",
      actorId: profiles[index]!.id,
      mint: mints[0]!,
      createdAt: at(90 + index),
      details: { kind: "thesis_like" as const, target: { ...target, commentId: seedId(4, 0) } },
    })),
    {
      ...shared,
      eventKey: "demo:thesis-comment",
      actorId: profiles[1]!.id,
      mint: mints[0]!,
      createdAt: at(120),
      details: { kind: "thesis_comment", target: { ...target, commentId: seedId(3, 0) } },
    },
    ...[1, 3, 5].map((index) => ({
      ...shared,
      eventKey: `demo:follow:${index}`,
      groupKey: "follow:demo",
      actorId: profiles[index]!.id,
      createdAt: at(300 + index),
      readAt: at(60),
      details: { kind: "follow" as const },
    })),
    {
      ...shared,
      eventKey: "demo:leaderboard",
      createdAt: at(7200),
      readAt: at(3500),
      details: { kind: "leaderboard", target: { window: "7d", rank: 3, previousRank: 6 } },
    },
    ...(activity
      ? [
          {
            ...shared,
            eventKey: "demo:trader-activity",
            actorId: activity.userId,
            mint: activity.mint,
            createdAt: activity.executedAt,
            details: {
              kind: "trader_trade" as const,
              target: {
                wallet: profiles[1]!.walletAddress,
                positionId: activityEpisode?.id ?? null,
                sizeUsd: Number(activity.quoteAmountUsd),
                side: activity.side,
              },
            },
          },
        ]
      : []),
  ]);
  if (activity) {
    await db
      .update(notifications)
      .set({
        details: sql`jsonb_set(${notifications.details}, '{target,sizeUsd}', to_jsonb(${activity.quoteAmountUsd}::numeric))`,
      })
      .where(
        and(
          eq(notifications.demo, true),
          eq(notifications.recipientId, recipient.id),
          eq(notifications.eventKey, "demo:trader-activity"),
          sql`${notifications.details}#>'{target,sizeUsd}' is distinct from to_jsonb(${activity.quoteAmountUsd}::numeric)`,
        ),
      );
  }
}

const ROLL_SLOT = 6 * 3600;
const ROLL_DAYS = 7;
const hashUnit = (text: string) => createHash("sha256").update(text).digest().readUInt32BE(0) / 2 ** 32;
const hashUuid = (text: string) => {
  const hex = createHash("sha256").update(text).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

/**
 * Keeps the seeded traders closing positions on a long-running demo store: every 6-hour slot of the
 * last week, a third of the traders open and close one position on their rolling token, sized across
 * the invested buckets, held 5 minutes to 12 hours, half with a thesis. Fills go through
 * `PgTradeRepository.record` like indexed trades and are keyed by slot, so reruns only add new slots.
 */
export async function seedDemoActivity(db: Db, now = Date.now()) {
  const nowSeconds = Math.floor(now / 1000);
  const first = Math.floor((nowSeconds - ROLL_DAYS * day) / ROLL_SLOT);
  const last = Math.floor(nowSeconds / ROLL_SLOT);
  const recorded = await db
    .select({ signature: trades.signature })
    .from(trades)
    .where(
      and(
        like(trades.signature, "demo:%:roll:%"),
        gte(trades.executedAt, new Date((first * ROLL_SLOT - day) * 1000)),
      ),
    );
  const existing = new Set(recorded.map(({ signature }) => signature));
  const mints = MockMarketDataProvider.mints;
  const repository = new PgTradeRepository(db);
  let added = 0;
  for (let slot = first; slot <= last; slot++) {
    for (const [index, [handle]] of traders.entries()) {
      if ((slot + index) % 3) continue;
      const signature = (leg: number) => `demo:${handle}:roll:${slot}:${leg}`;
      if (existing.has(signature(1))) continue;
      const roll = (n: number) => hashUnit(`${signature(0)}:${n}`);
      const closedAt = slot * ROLL_SLOT + Math.floor(roll(0) * ROLL_SLOT);
      if (closedAt > nowSeconds) continue;
      const openedAt = closedAt - Math.floor(300 + roll(1) * (12 * 3600 - 300));
      const mint = mints[(index + 6) % mints.length]!;
      const investedUsd = demoTradeSize(mint, roll(2), true);
      const token = (await new MockMarketDataProvider(() => openedAt * 1000).getToken(mint))!;
      const amount = decimal((investedUsd / token.priceUsd).toFixed(token.decimals));
      const userId = seedId(0, index);
      const wallet = demoWallet(handle);
      for (const [leg, [timestamp, side]] of (
        [
          [openedAt, "buy"],
          [closedAt, "sell"],
        ] as const
      ).entries()) {
        const stored = await recordFill(repository, {
          userId,
          wallet,
          mint,
          symbol: token.symbol,
          name: token.name,
          imageUrl: token.imageUrl,
          decimals: token.decimals,
          amount,
          side,
          signature: signature(leg),
          timestamp,
        });
        if (stored) added++;
        if (!stored || side !== "buy" || roll(4) >= 0.5) continue;
        const thesisId = hashUuid(`${signature(0)}:thesis`);
        await db
          .insert(theses)
          .values({
            id: thesisId,
            userId,
            mint,
            wallet,
            positionId: stored.id,
            viewCount: Math.floor(roll(5) * 90),
          })
          .onConflictDoNothing();
        await db
          .insert(comments)
          .values({
            id: hashUuid(`${signature(0)}:thesis:body`),
            thesisId,
            userId,
            mint,
            kind: "thesis",
            position: "long",
            body: `${token.symbol} ${sizedTheses[Math.floor(roll(6) * sizedTheses.length)]}`,
            createdAt: new Date((openedAt + 60) * 1000),
          })
          .onConflictDoNothing();
      }
    }
  }
  if (added) {
    for (const index of traders.keys()) await refreshDemoPortfolio(db, seedId(0, index), now);
  }
  return added;
}
