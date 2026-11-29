import { describe, expect, it } from "bun:test";
import { getBase58Encoder } from "@solana/kit";
import { loadEnv } from "../src/config/env";
import { createChainIngest } from "../src/services/chain-ingest";
import { RpcChainFacts } from "../src/services/chain-ingest/chain-facts";
import { demoLaunches, demoMetadataUri, recordedLaunch } from "../src/services/chain-ingest/demo-metadata";
import type { ChainEvent } from "../src/services/chain-ingest/events";
import { JupiterSolUsdPrice } from "../src/services/chain-ingest/jupiter-sol-usd-price";
import { resolveMetadata } from "../src/services/chain-ingest/metadata";
import { Curve, DemoChainSimulator, DemoSolUsdPrice } from "../src/services/chain-ingest/simulator";
import { ChainEventSchema } from "../src/services/chain-ingest/validation";
import { YellowstoneSource } from "../src/services/chain-ingest/yellowstone";
import { demoCandles, demoPrice } from "../src/services/market-data/demo-replay";
import { MockMarketDataProvider } from "../src/services/market-data/mock.provider";

const wallet = "11111111111111111111111111111111";
const now = () => 1_800_000_005_000;

async function generate(seed: number) {
  const stop = new AbortController();
  const result: ChainEvent[] = [];
  await new DemoChainSimulator({ seed, now, traders: [wallet] }).run(
    {
      ingest: async (events) => {
        result.push(...events);
        if (events.some((event) => event.blockTime === now() / 1000)) stop.abort();
      },
    },
    stop.signal,
  );
  return result;
}

describe("demo chain simulator", () => {
  it("keeps replay trade IDs and values stable when the requested window moves", async () => {
    let clock = 1_800_000_000_000;
    const market = new MockMarketDataProvider(() => clock);
    const mint = MockMarketDataProvider.mints[0]!;
    const before = await market.getRecentTrades(mint, 4);
    clock += 1_000;
    expect(await market.getRecentTrades(mint, 4)).toEqual(before);
    clock += 6_000;
    expect((await market.getRecentTrades(mint, 4)).slice(1)).toEqual(before.slice(0, 3));
  });

  it("closes reverse replay buckets at their last visible minute quote", () => {
    const mint = MockMarketDataProvider.mints[1]!;
    const end = Date.parse("2026-11-29T00:04:59Z") / 1000;
    const [bucket] = demoCandles(mint, "5m", 1, end);
    expect(bucket!.close).toBe(demoPrice(mint, end)!);
  });

  it("selects the simulator, demo price and local chain facts together", async () => {
    const settings = loadEnv({});
    expect(settings.CHAIN_SOURCE).toBe("demo");
    const { source, solUsd, facts } = createChainIngest(settings);
    expect(source).toBeInstanceOf(DemoChainSimulator);
    expect(await solUsd.getSolUsd(now() / 1000)).toBe(new DemoSolUsdPrice().getSolUsd(now() / 1000));
    expect(await facts.blockTime((now() / 1000) * 3)).toBe(now() / 1000);
  });

  it("refuses startup with either half of the Yellowstone configuration missing", () => {
    for (const settings of [
      { YELLOWSTONE_GRPC_URL: "https://yellowstone.example.com" },
      { YELLOWSTONE_GRPC_TOKEN: "test-key" },
    ]) {
      const result = Bun.spawnSync(
        [
          process.execPath,
          "-e",
          `import { loadEnv } from "./src/config/env"; loadEnv(${JSON.stringify(settings)});`,
        ],
        { env: { ...process.env, YELLOWSTONE_GRPC_URL: "", YELLOWSTONE_GRPC_TOKEN: "" } },
      );
      expect(result.exitCode).toBe(1);
      expect(result.stderr.toString()).toContain(
        "Set YELLOWSTONE_GRPC_URL and YELLOWSTONE_GRPC_TOKEN together",
      );
    }
  });

  it("selects Yellowstone, Jupiter and RPC together when both credentials are configured", () => {
    const settings = loadEnv({
      YELLOWSTONE_GRPC_URL: "https://yellowstone.example.com",
      YELLOWSTONE_GRPC_TOKEN: "test-key",
    });
    expect(settings.CHAIN_SOURCE).toBe("solana");
    const { source, solUsd, facts } = createChainIngest(settings);
    expect(source).toBeInstanceOf(YellowstoneSource);
    expect(solUsd).toBeInstanceOf(JupiterSolUsdPrice);
    expect(facts).toBeInstanceOf(RpcChainFacts);
  });

  it("replays exact recorded launch histories at deterministic ages, then uses shared trader wallets", async () => {
    const events = await generate(73);
    const history = (entries: ChainEvent[]) => entries.filter((entry) => entry.blockTime !== now() / 1000);
    expect(history(await generate(73))).toEqual(history(events));
    expect((await generate(74))[0]).not.toEqual(events[0]);
    const launches = events.filter((event) => event.kind === "TokenLaunched");
    expect(launches).toHaveLength(demoLaunches().length);
    const origin = Math.floor(now() / 300_000) * 300;
    expect(launches[0]?.blockTime).toBe(origin - 3 * 86_400);
    expect(launches.at(-1)?.blockTime).toBe(origin - 180);
    for (const launch of launches) {
      const fixture = demoLaunches().find(({ mint }) => mint === launch.mint)!;
      expect(launch.creator).toBe(fixture.creator);
      expect(launch.metadataUri).toBe(demoMetadataUri(fixture));
      expect(launch.market.address).toBe(fixture.bondingCurve);
      expect(launch.signature).toBe(fixture.createSignature);
      const time = launch.blockTime!;
      const fills = history(events)
        .filter((event) => event.kind === "Trade")
        .filter((event) => event.mint === launch.mint);
      expect(
        fills.map(({ blockTime, signature, eventIndex, side, quote, base, trader }) => [
          blockTime! - time,
          signature,
          eventIndex,
          side === "buy" ? 1 : 0,
          quote.raw,
          base.raw,
          trader,
        ]),
      ).toEqual(fixture.trades.filter(([offset]) => time + offset <= origin).map((trade) => [...trade]));
    }
    expect(
      events.some((e) => e.kind === "Trade" && e.blockTime === now() / 1000 && e.trader === wallet),
    ).toBe(true);
    const encoder = getBase58Encoder();
    for (const event of events) {
      expect(ChainEventSchema.safeParse(event).success).toBe(true);
      expect(encoder.encode(event.signature)).toHaveLength(64);
      expect(encoder.encode(event.mint)).toHaveLength(32);
    }
  });

  it("emits new live transaction identities on a restart in the same epoch", async () => {
    const first = (await generate(73)).filter((event) => event.blockTime === now() / 1000);
    const restarted = (await generate(73)).filter((event) => event.blockTime === now() / 1000);
    const keys = new Set(first.map(({ signature, eventIndex }) => `${signature}:${eventIndex}`));
    expect(first.some((event) => event.kind === "Trade")).toBe(true);
    expect(restarted.some((event) => event.kind === "Trade")).toBe(true);
    expect(restarted.filter(({ signature, eventIndex }) => keys.has(`${signature}:${eventIndex}`))).toEqual(
      [],
    );
  });

  it("keeps the forward launch cadence without replacing an archived mint", async () => {
    const stop = new AbortController();
    let clock = now();
    const archived = new Set(demoLaunches().map(({ mint }) => mint));
    const mints: string[] = [];
    await new DemoChainSimulator({ seed: 73, now: () => clock, traders: [wallet] }).run(
      {
        async ingest(events) {
          if (clock === now() + 600_000) {
            mints.push(...events.filter((event) => event.kind === "TokenLaunched").map(({ mint }) => mint));
            stop.abort();
          } else if (events.every((event) => event.blockTime === now() / 1000)) {
            clock += 600_000;
          }
        },
      },
      stop.signal,
    );
    expect(mints).toHaveLength(1);
    expect(archived.has(mints[0]!)).toBe(false);
    expect(recordedLaunch(mints[0]!)).toBeDefined();
  });

  it("gives every deterministic historical mint a distinct name and ticker", async () => {
    const launches = (await generate(73))
      .filter((event) => event.kind === "TokenLaunched")
      .filter((event) => event.blockTime !== now() / 1000);
    const labels = await Promise.all(launches.map((event) => resolveMetadata(event.metadataUri)));
    expect(labels.every((label) => label !== null)).toBe(true);
    expect(new Set(labels.map((label) => label?.name.toLowerCase())).size).toBe(launches.length);
    expect(new Set(labels.map((label) => label?.symbol.toLowerCase())).size).toBe(launches.length);
  });

  it("continues a persisted live mint from its last reserves, market and transaction index", async () => {
    const mint = "4vbX11omHkUZLmpw2GyAYAp4AGZPB47VPh39VgphgQRU";
    const time = now() / 1000;
    const used = new Curve();
    const graduation = used.buy(85_000_000_000n)!;
    used.migrate();
    const prior = used.buy(40_000_000_000n)!;
    const loadState = async () => ({
      labels: [],
      missingArchiveMints: [],
      tip: { time, nextTransactionIndex: 20 },
      markets: [
        {
          mint,
          pool: wallet,
          migrated: true,
          trades: [
            {
              trader: wallet,
              side: "buy" as const,
              venue: "pump.fun" as const,
              solAmountLamports: String(graduation.sol),
              tokenAmountRaw: String(graduation.tokens),
            },
            {
              trader: wallet,
              side: "buy" as const,
              venue: "pumpswap" as const,
              solAmountLamports: String(prior.sol),
              tokenAmountRaw: String(prior.tokens),
            },
          ],
        },
      ],
    });
    const stop = new AbortController();
    const events: ChainEvent[] = [];
    const options = { seed: 73, now, traders: [wallet], loadState };
    await new DemoChainSimulator(options).run(
      {
        ingest: async (batch) => {
          events.push(...batch);
          stop.abort();
        },
      },
      stop.signal,
    );
    expect(events[0]?.transactionIndex).toBe(20);
    const resumed = events.filter((event) => event.kind === "Trade").filter((event) => event.mint === mint);
    expect(resumed.length).toBeGreaterThan(0);
    for (const trade of resumed) {
      expect(trade.market).toMatchObject({ address: wallet, venue: "pumpswap" });
      const fill =
        trade.side === "buy" ? used.buy(BigInt(trade.quote.raw)) : used.sell(BigInt(trade.base.raw));
      expect(fill).toEqual({ sol: BigInt(trade.quote.raw), tokens: BigInt(trade.base.raw) });
    }
  });

  it("continues fills in the live market after replay ends at a completed curve", async () => {
    const mint = demoLaunches()[0]!.mint;
    const time = now() / 1000;
    const graduation = new Curve().buy(85_000_000_000n)!;
    const stop = new AbortController();
    await new DemoChainSimulator({
      now,
      traders: [wallet],
      loadState: async () => ({
        missingArchiveMints: [],
        tip: { time, nextTransactionIndex: 1 },
        markets: [
          {
            mint,
            pool: wallet,
            migrated: false,
            trades: [
              {
                trader: wallet,
                side: "buy",
                venue: "pump.fun",
                solAmountLamports: String(graduation.sol),
                tokenAmountRaw: String(graduation.tokens),
              },
            ],
          },
        ],
      }),
    }).run(
      {
        async ingest(events) {
          stop.abort();
          const [migrate, fill] = events;
          expect(migrate).toMatchObject({ kind: "Migrated", mint, blockTime: time });
          expect(fill).toMatchObject({ kind: "Trade", mint, market: { venue: "pumpswap" } });
        },
      },
      stop.signal,
    );
  });

  it("uses virtual constant product reserves, caps graduation at 85 SOL and allows post-migration trading", () => {
    const curve = new Curve();
    expect(curve.sell(1000n)).toBeNull();
    const first = curve.buy(30_000_000_000n)!;
    expect(first.tokens).toBe(536_500_000_000_000n);
    expect(curve.progressBps).toBe(3529);
    expect(curve.sell(first.tokens / 2n)?.sol).toBe(20_000_000_000n);
    expect(curve.buy(100_000_000_000n)?.sol).toBe(75_000_000_000n);
    expect(curve.progressBps).toBe(10_000);
    expect(curve.buy(1_000_000_000n)).toBeNull();
    curve.migrate();
    expect(curve.buy(1_000_000_000n)?.tokens).toBeGreaterThan(0n);
  });

  it("does not emit after an already-aborted signal and replays repeatable SOL/USD history", async () => {
    let called = false;
    await new DemoChainSimulator().run(
      {
        ingest: async () => {
          called = true;
        },
      },
      AbortSignal.abort(),
    );
    expect(called).toBe(false);
    const replay = new DemoSolUsdPrice();
    const quote = replay.getSolUsd(now() / 1000);
    expect(quote).toBeGreaterThan(0);
    expect(quote).toBe(new DemoSolUsdPrice().getSolUsd(now() / 1000));
    expect(quote).not.toBe(replay.getSolUsd(now() / 1000 + 120));
  });

  it("joins the forward and reverse SOL history without a discontinuous open", () => {
    const replay = new DemoSolUsdPrice();
    const turn = Date.UTC(2026, 10, 29) / 1000;
    const [before, after] = replay.getCandles("1m", 2, turn);
    expect(before!.close).toBe(after!.open);
    expect(before!.volume).toBe(after!.volume);
    expect(replay.getSolUsd(turn)).toBe(replay.getSolUsd(turn + 62 * 86_400));
  });

  it("bounds SOL candle history and refreshes the forming candle when the minute changes", () => {
    const prices = new DemoSolUsdPrice();
    const day = Math.floor(now() / 1000 / 86_400) * 86_400;
    const history = prices.getCandles("1d", 1000, day + 60);
    expect(history).toHaveLength(30);
    expect(history[0]?.time).toBe(day - 29 * 86_400);
    expect(prices.getCandles("1d", 2, day + 61)).toEqual(history.slice(-2));
    const refreshed = prices.getCandles("1d", 1, day + 120)[0];
    expect(refreshed?.close).toBeCloseTo(prices.getSolUsd(day + 120), 10);
    expect(refreshed?.close).not.toBe(history.at(-1)?.close);
  });

  it("accepts IPFS and data metadata, rejects unsafe schemes and discards invalid or oversized data", async () => {
    const payload = JSON.stringify({ name: "Cloud Otter", symbol: "COTR", image: "ipfs://image" });
    expect(
      await resolveMetadata(`data:application/json;base64,${Buffer.from(payload).toString("base64")}`),
    ).toMatchObject({ imageUrl: "https://ipfs.io/ipfs/image" });
    expect(
      await resolveMetadata("ipfs://metadata", async (url) => {
        expect(url.href).toBe("https://ipfs.io/ipfs/metadata");
        return payload;
      }),
    ).toMatchObject({ symbol: "COTR" });
    expect(await resolveMetadata("http://example.org/token.json")).toBeNull();
    expect(await resolveMetadata("https://127.0.0.1/token.json")).toBeNull();
    expect(await resolveMetadata("data:application/json,{}")).toBeNull();
    expect(
      await resolveMetadata("https://example.org/token.json", async () => "x".repeat(140_000)),
    ).toBeNull();
  });
});
