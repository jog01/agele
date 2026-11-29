import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../../db/client";
import { chainCandles, chainTokens, chainTrades } from "../../models/chain";
import { demoAssetUrl } from "../demo-assets";
import { demoLaunchCandidates, demoLaunches, demoLaunchVersion, demoMetadataUri } from "./demo-metadata";
import { repriceDemoChain } from "./demo-valuation";

export const DEMO_ACTIVE_MARKETS = 48;

type DemoTrade = Pick<
  typeof chainTrades.$inferSelect,
  "trader" | "side" | "venue" | "solAmountLamports" | "tokenAmountRaw"
>;

export type DemoState = {
  markets: { mint: string; pool: string; migrated: boolean; trades: DemoTrade[] }[];
  tip: { time: number; nextTransactionIndex: number };
  missingArchiveMints: readonly string[];
};

type DemoStorage = Pick<Db, "execute" | "delete">;

const retiredArchiveTrades = [
  {
    mint: "5yC9BM8KUsJTPbWPLfA2N8qH1s9V8DQ3Vcw1G6Jdpump",
    signature: "3XHm7wNMFiPMaLzMAieiHkAGpdNDQfZsJvbHHEHbgAr5RDxVREvcnGtgm2duie3qgVKYJgKoSaHr56TynDvNT5oH",
  },
  {
    mint: "BPiECaSntw8LVGYimofpNcU5eKrjrSvKz5VY7mr9pump",
    signature: "3dR81oxgxXkSGNZPLr1AiJqJuihSGzG2dBCya9GvPCydYUaUUTDVt5QbrqwEyRxkqmHfxSogZpSLmejM4PNYyR4o",
  },
  {
    mint: "HgTGdc29D5bDMrDvsCLnorxz899VyDj7ZN7FPa6vpump",
    signature: "4GL9TCx2FiZee3x2B6KNcahWcV8GS4Byo9u4ebhT4pVtmAShnEv7oxB3YdKxnNKvuS6aeec2Jz9hpNewVbuKxq7t",
  },
];

export async function clearDemoMarkets(tx: DemoStorage, mints: string[]) {
  if (!mints.length) return;
  const selectedMints = sql<string>`(select jsonb_array_elements_text(${JSON.stringify(mints)}::jsonb))`;
  await tx
    .delete(chainCandles)
    .where(and(eq(chainCandles.source, "demo"), inArray(chainCandles.mint, selectedMints)));
  await tx
    .delete(chainTrades)
    .where(and(eq(chainTrades.source, "demo"), inArray(chainTrades.mint, selectedMints)));
  await tx
    .delete(chainTokens)
    .where(and(eq(chainTokens.source, "demo"), inArray(chainTokens.mint, selectedMints)));
}

async function upgradeDemoLaunches(tx: DemoStorage) {
  const fixture = demoLaunchCandidates();
  const archived = JSON.stringify(demoLaunches().map(({ mint }) => mint));
  const retired = sql`c.source = 'demo'
    and c.mint not in (select jsonb_array_elements_text(${archived}::jsonb))
    and (
    exists (
      select 1 from jsonb_to_recordset(${JSON.stringify(retiredArchiveTrades)}::jsonb)
        as a(mint text, signature text)
      join chain_trades t on t.source = 'demo' and t.mint = a.mint and t.signature = a.signature
      where a.mint = c.mint
    )
    or c.image_url = 'https://api.dicebear.com/9.x/bottts-neutral/png?seed=' || c.mint
    or (
      right(c.image_url, length('/demo/logos/' || c.mint || '.webp')) = '/demo/logos/' || c.mint || '.webp'
      and (
        c.mint not in (select jsonb_array_elements_text(${JSON.stringify(fixture.map(({ mint }) => mint))}::jsonb))
        or position(${demoLaunchVersion} in coalesce(c.metadata_uri, '')) = 0
      )
    )
  )`;
  const removed = await tx.execute<{ mint: string }>(sql`
    select c.mint from chain_tokens c where ${retired}
  `);
  if (removed.length) {
    await tx.execute(sql`
      update tokens t set image_url = null
      from chain_tokens c where ${retired} and c.mint = t.mint and t.image_url = c.image_url
        and not exists (select 1 from chain_tokens l where l.source = 'solana' and l.mint = t.mint)
    `);
    await clearDemoMarkets(
      tx,
      removed.map(({ mint }) => mint),
    );
  }
  const logos = fixture.map((token) => ({
    mint: token.mint,
    image_url: demoAssetUrl(token.imageUrl),
    metadata_uri: demoMetadataUri(token),
  }));
  await tx.execute(sql`
    update chain_tokens c set image_url = b.image_url, metadata_uri = b.metadata_uri
    from jsonb_to_recordset(${JSON.stringify(logos)}::jsonb) as b(mint text, image_url text, metadata_uri text)
    where c.source = 'demo' and c.mint = b.mint and c.image_url is distinct from b.image_url
  `);
}

export async function prepareDemoLaunches(db: Db) {
  await db.transaction(upgradeDemoLaunches);
}

export async function readDemoState(db: Db): Promise<DemoState | null> {
  await prepareDemoLaunches(db);
  return db.transaction(
    async (tx) => {
      const archive = demoLaunches();
      const creates = archive.map(({ mint, createSignature, createEventIndex }) => ({
        mint,
        signature: createSignature,
        event_index: createEventIndex,
      }));
      const unseeded = await tx.execute<{ mint: string; legacy: boolean }>(sql`
        select a.mint, c.mint is not null as legacy
        from jsonb_to_recordset(${JSON.stringify(creates)}::jsonb)
          as a(mint text, signature text, event_index bigint)
        left join chain_tokens c on c.source = 'demo' and c.mint = a.mint
        where c.mint is null or not exists (
          select 1 from chain_events e
          where e.source = 'demo' and e.signature = a.signature and e.event_index = a.event_index
        )
      `);
      await clearDemoMarkets(
        tx,
        unseeded.filter(({ legacy }) => legacy).map(({ mint }) => mint),
      );
      const unseededMints = new Set(unseeded.map(({ mint }) => mint));
      const missing = archive.filter(({ mint }) => unseededMints.has(mint));
      if (missing.length) {
        const receipts = missing.flatMap(({ createSignature, createEventIndex, trades }) => [
          [createSignature, createEventIndex],
          ...trades.map(([, signature, eventIndex]) => [signature, eventIndex]),
        ]);
        await tx.execute(sql`
          delete from chain_events e
          using jsonb_array_elements(${JSON.stringify(receipts)}::jsonb) r(key)
          where e.source = 'demo' and e.signature = r.key->>0 and e.event_index = (r.key->>1)::bigint
        `);
      }
      const markets = await tx
        .select({
          mint: chainTokens.mint,
          pool: chainTokens.pool,
          launchedAt: chainTokens.launchedAt,
          migratedAt: chainTokens.migratedAt,
        })
        .from(chainTokens)
        .where(eq(chainTokens.source, "demo"))
        .orderBy(desc(chainTokens.launchedAt), chainTokens.mint)
        .limit(DEMO_ACTIVE_MARKETS);
      if (!markets.length) return null;
      await repriceDemoChain(tx);

      const [trades, [lastTrade]] = await Promise.all([
        tx
          .select({
            mint: chainTrades.mint,
            trader: chainTrades.trader,
            side: chainTrades.side,
            venue: chainTrades.venue,
            solAmountLamports: chainTrades.solAmountLamports,
            tokenAmountRaw: chainTrades.tokenAmountRaw,
          })
          .from(chainTrades)
          .where(
            and(
              eq(chainTrades.source, "demo"),
              inArray(
                chainTrades.mint,
                markets.map(({ mint }) => mint),
              ),
            ),
          )
          .orderBy(chainTrades.time, chainTrades.orderKey),
        tx
          .select({ time: chainTrades.time, orderKey: chainTrades.orderKey })
          .from(chainTrades)
          .where(eq(chainTrades.source, "demo"))
          .orderBy(desc(chainTrades.time), desc(chainTrades.orderKey))
          .limit(1),
      ]);
      const byMint = new Map<string, DemoTrade[]>();
      for (const { mint, ...trade } of trades) {
        const fills = byMint.get(mint);
        if (fills) fills.push(trade);
        else byMint.set(mint, [trade]);
      }
      const launchTime = markets[0]!.launchedAt;
      const time = Math.max(launchTime, lastTrade?.time ?? 0);
      const nextTransactionIndex =
        lastTrade?.time === time
          ? Number(lastTrade.orderKey.split(":")[1]) + (launchTime === time ? 2 : 1)
          : 1;
      return {
        markets: markets.reverse().map(({ mint, pool, migratedAt }) => ({
          mint,
          pool,
          migrated: migratedAt !== null,
          trades: byMint.get(mint) ?? [],
        })),
        tip: { time, nextTransactionIndex },
        missingArchiveMints: missing.map(({ mint }) => mint),
      };
    },
    { isolationLevel: "repeatable read" },
  );
}
