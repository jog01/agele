import { setTimeout } from "node:timers/promises";
import { getBase58Decoder } from "@solana/kit";
import { hash, mulberry32 } from "../../lib/prng";
import type { IntervalValue } from "../../schemas/token";
import { SOL_MINT } from "../helius-parser";
import { demoCandles, demoPrice } from "../market-data/demo-replay";
import type { ChainFacts, SolUsdPrice } from "./chain-facts";
import { demoLaunchCandidates, demoLaunches, demoMetadataUri } from "./demo-metadata";
import { DEMO_ACTIVE_MARKETS, type DemoState } from "./demo-state";
import type { ChainEvent, ChainEventSink, ChainEventSource, EventRef, Market } from "./events";
import { PROGRAMS } from "./programs";

const DECIMALS = 6;
const TOKEN_UNIT = 10n ** BigInt(DECIMALS);
const LAMPORTS = 1_000_000_000n;
const VIRTUAL_SOL = 30n * LAMPORTS;
const VIRTUAL_TOKENS = 1_073_000_000n * TOKEN_UNIT;
const GRADUATION = 85n * LAMPORTS;
const SUPPLY = 1_000_000_000n * TOKEN_UNIT;
const pumpProgram = PROGRAMS.pump;
const swapProgram = PROGRAMS.pumpSwap;
const launchInterval = 600;
const youngestSeedAge = 3 * 60;
const oldestSeedAge = 3 * 86_400;
const youngestEstablishedSeedAge = 75 * 60;
const base58 = getBase58Decoder();

export class Curve {
  private sol = VIRTUAL_SOL;
  private tokens = VIRTUAL_TOKENS;
  private product = this.sol * this.tokens;
  private migrated = false;

  get progressBps() {
    return Number(((this.sol - VIRTUAL_SOL) * 10_000n) / GRADUATION);
  }

  buy(lamports: bigint) {
    const sol = this.migrated ? lamports : min(lamports, VIRTUAL_SOL + GRADUATION - this.sol);
    const nextSol = this.sol + sol;
    const nextTokens = (this.product + nextSol - 1n) / nextSol;
    const tokens = this.tokens - nextTokens;
    if (tokens <= 0n) return null;
    this.sol = nextSol;
    this.tokens = nextTokens;
    return { sol, tokens };
  }

  sell(tokens: bigint) {
    if (!this.migrated) tokens = min(tokens, VIRTUAL_TOKENS - this.tokens);
    const nextTokens = this.tokens + tokens;
    const nextSol = (this.product + nextTokens - 1n) / nextTokens;
    const sol = this.sol - nextSol;
    if (sol <= 0n) return null;
    this.sol = nextSol;
    this.tokens = nextTokens;
    return { sol, tokens };
  }

  migrate() {
    this.migrated = true;
    this.sol -= VIRTUAL_SOL;
    this.tokens = (this.sol * this.tokens) / (this.sol + VIRTUAL_SOL);
    this.product = this.sol * this.tokens;
  }

  applyFill(side: "buy" | "sell", sol: bigint, tokens: bigint) {
    const direction = side === "buy" ? 1n : -1n;
    this.sol += direction * sol;
    this.tokens -= direction * tokens;
  }
}

function min(a: bigint, b: bigint) {
  return a < b ? a : b;
}

export class DemoSolUsdPrice implements SolUsdPrice {
  getSolUsd(time: number) {
    return demoPrice(SOL_MINT, time)!;
  }

  getCandles(interval: IntervalValue, limit: number, now: number) {
    return demoCandles(SOL_MINT, interval, limit, now);
  }
}

export const demoChainFacts: ChainFacts = {
  tokenSupply: async () => String(SUPPLY),
  blockTime: async (slot) => Math.floor(slot / 3),
};

type DemoToken = {
  mint: string;
  market: Market;
  curve: Curve;
  balances: Map<string, bigint>;
  heat: number;
};

type SimulatorOptions = {
  seed?: number;
  traders?: readonly string[];
  now?: () => number;
  loadState?: () => Promise<DemoState | null>;
};

class Simulation {
  private readonly launchCandidates;
  private readonly random: () => number;
  private readonly traders: readonly string[];
  private readonly tokens: DemoToken[] = [];
  private launchIndex: number;
  private lastTime = -1;
  private tx = 0;
  private launches = 0;
  private live = false;

  constructor(seed: number, firstLaunch: number, traders?: readonly string[]) {
    const archived = new Set(demoLaunches().map(({ mint }) => mint));
    this.launchCandidates = demoLaunchCandidates().filter(({ mint }) => !archived.has(mint));
    this.random = mulberry32(seed);
    this.launchIndex = firstLaunch;
    this.traders = traders?.length ? traders : Array.from({ length: 48 }, () => this.address());
  }

  private address(size = 32) {
    const bytes = this.live
      ? crypto.getRandomValues(new Uint8Array(size))
      : Uint8Array.from({ length: size }, () => Math.floor(this.random() * 256));
    return base58.decode(bytes);
  }

  startLive() {
    this.live = true;
  }

  restore({ markets, tip }: Pick<DemoState, "markets" | "tip">) {
    this.lastTime = tip.time;
    this.tx = tip.nextTransactionIndex;
    for (const { mint, pool, migrated, trades } of markets) {
      const curve = new Curve();
      const balances = new Map<string, bigint>();
      let onCurve = true;
      for (const trade of trades) {
        if (onCurve && trade.venue === "pumpswap") {
          curve.migrate();
          onCurve = false;
        }
        const tokens = BigInt(trade.tokenAmountRaw);
        curve.applyFill(trade.side, BigInt(trade.solAmountLamports), tokens);
        const balance = (balances.get(trade.trader) ?? 0n) + (trade.side === "buy" ? tokens : -tokens);
        balances.set(trade.trader, balance);
      }
      if (onCurve && migrated) curve.migrate();
      const heat =
        hash(mint) % 4 === 0 || (!migrated && curve.progressBps >= 7000) ? 0.97 : 0.15 + this.random() * 0.53;
      this.tokens.push({
        mint,
        market: {
          address: pool,
          venue: migrated ? "pumpswap" : "pump.fun",
          programId: migrated ? swapProgram : pumpProgram,
        },
        curve,
        balances,
        heat,
      });
    }
    this.launches = markets.length;
    const lastLaunch = this.launchCandidates.findIndex(({ mint }) => mint === markets.at(-1)?.mint);
    if (lastLaunch >= 0) this.launchIndex = lastLaunch + 1;
  }

  private pick<T>(items: readonly T[]) {
    return items[Math.floor(this.random() * items.length)]!;
  }

  private ref(mint: string, time: number) {
    if (this.lastTime !== time) {
      this.tx = 0;
      this.lastTime = time;
    }
    return {
      source: "demo" as const,
      mint,
      slot: time * 3,
      blockTime: time,
      signature: this.address(64),
      transactionIndex: this.tx++,
      eventIndex: 0,
    };
  }

  launch(time: number): ChainEvent | undefined {
    const launch = this.launchCandidates[this.launchIndex++ % this.launchCandidates.length];
    if (!launch) return;
    const { mint } = launch;
    const market: Market = { address: this.address(), venue: "pump.fun", programId: pumpProgram };
    const heat = this.launches++ % 4 === 0 ? 0.97 : 0.15 + this.random() * 0.53;
    const existing = this.tokens.findIndex((token) => token.mint === mint);
    if (existing >= 0) this.tokens.splice(existing, 1);
    this.tokens.push({ mint, market, curve: new Curve(), balances: new Map(), heat });
    if (this.tokens.length > DEMO_ACTIVE_MARKETS) this.tokens.shift();
    return {
      ...this.ref(mint, time),
      kind: "TokenLaunched",
      market,
      creator: launch.creator ?? this.address(),
      decimals: launch.decimals,
      metadataUri: demoMetadataUri(launch),
    };
  }

  private migrate(token: DemoToken, ref: EventRef): ChainEvent {
    const from = token.market;
    const to: Market = { address: this.address(), venue: "pumpswap", programId: swapProgram };
    token.market = to;
    token.curve.migrate();
    return { ...ref, kind: "Migrated", from, to };
  }

  trade(time: number): ChainEvent[] {
    if (!this.tokens.length) return [];
    const active = this.tokens.filter((t) => t.market.venue === "pump.fun" && t.heat > 0.9);
    const migrated = this.tokens.filter((t) => t.market.venue === "pumpswap");
    const roll = this.random();
    const token =
      roll < 0.45 && active.length
        ? this.pick(active)
        : roll < 0.68 && migrated.length
          ? this.pick(migrated)
          : this.pick(this.tokens);
    const events: ChainEvent[] = [];
    if (token.market.venue === "pump.fun" && token.curve.progressBps >= 10_000)
      events.push(this.migrate(token, this.ref(token.mint, time)));
    const trader = this.pick(this.traders);
    const balance = token.balances.get(trader) ?? 0n;
    const onCurve = token.market.venue === "pump.fun";
    const sell = balance > 0n && this.random() < (onCurve ? 1 - token.heat : 0.57);
    const budget = onCurve && token.heat > 0.9 ? 2 + this.random() * 5 : 0.03 + this.random() * 1.8;
    const salePct = sell ? 10 + Math.floor(this.random() * 50) : 0;
    const fill = sell
      ? token.curve.sell((balance * BigInt(salePct)) / 100n)
      : token.curve.buy(BigInt(Math.floor(budget * Number(LAMPORTS))));
    if (!fill) return events;
    token.balances.set(trader, balance + (sell ? -fill.tokens : fill.tokens));
    const ref = this.ref(token.mint, time);
    events.push({
      ...ref,
      kind: "Trade",
      market: token.market,
      trader,
      side: sell ? "sell" : "buy",
      base: { mint: token.mint, raw: String(fill.tokens), decimals: DECIMALS },
      quote: { mint: SOL_MINT, raw: String(fill.sol), decimals: 9 },
      ...(onCurve ? { curveProgressBps: token.curve.progressBps } : {}),
    });
    if (onCurve && token.curve.progressBps >= 10_000) {
      events.push(this.migrate(token, { ...ref, eventIndex: 1 }));
    }
    return events;
  }
}

function seedMarkets(origin: number, firstLaunch: number, missing?: ReadonlySet<string>) {
  const fixture = demoLaunches();
  const launches = [...fixture.slice(firstLaunch), ...fixture.slice(0, firstLaunch)];
  const events: ChainEvent[] = [];
  const markets: DemoState["markets"] = [];
  for (const [index, launch] of launches.entries()) {
    if (missing && !missing.has(launch.mint)) continue;
    const age =
      index === launches.length - 1 && index > 0
        ? youngestSeedAge
        : Math.round(
            oldestSeedAge *
              (youngestEstablishedSeedAge / oldestSeedAge) ** (index / Math.max(1, launches.length - 2)),
          );
    const time = origin - age;
    const market: Market = { address: launch.bondingCurve, venue: "pump.fun", programId: pumpProgram };
    const ref = (blockTime: number, signature: string, eventIndex: number) => ({
      source: "demo" as const,
      mint: launch.mint,
      slot: blockTime * 3,
      transactionIndex: 0,
      blockTime,
      signature,
      eventIndex,
    });
    events.push({
      ...ref(time, launch.createSignature, launch.createEventIndex),
      kind: "TokenLaunched",
      market,
      creator: launch.creator,
      decimals: launch.decimals,
      metadataUri: demoMetadataUri(launch),
    });
    const trades: DemoState["markets"][number]["trades"] = [];
    const curve = new Curve();
    for (const [offset, signature, eventIndex, buy, lamports, tokens, trader] of launch.trades) {
      if (offset > age) break;
      const side = buy ? "buy" : "sell";
      curve.applyFill(side, BigInt(lamports), BigInt(tokens));
      events.push({
        ...ref(time + offset, signature, eventIndex),
        kind: "Trade",
        market,
        trader,
        side,
        base: { mint: launch.mint, raw: tokens, decimals: launch.decimals },
        quote: { mint: SOL_MINT, raw: lamports, decimals: 9 },
        curveProgressBps: Math.max(0, Math.min(10_000, curve.progressBps)),
      });
      trades.push({
        trader,
        side,
        venue: market.venue,
        solAmountLamports: lamports,
        tokenAmountRaw: tokens,
      });
    }
    markets.push({ mint: launch.mint, pool: market.address, migrated: false, trades });
  }
  events.sort((a, b) => a.slot - b.slot);
  let slot = -1;
  let transactionIndex = 0;
  for (const event of events) {
    if (event.slot !== slot) {
      slot = event.slot;
      transactionIndex = 0;
    }
    event.transactionIndex = transactionIndex++;
  }
  const last = events.at(-1)!;
  return {
    events,
    state: {
      markets: markets.slice(-DEMO_ACTIVE_MARKETS),
      tip: { time: last?.blockTime ?? 0, nextTransactionIndex: last ? last.transactionIndex + 1 : 0 },
    },
  };
}

export class DemoChainSimulator implements ChainEventSource {
  constructor(private readonly options: SimulatorOptions = {}) {}

  async run(sink: ChainEventSink, signal: AbortSignal) {
    if (signal.aborted) return;
    const now = () => Math.floor((this.options.now ?? Date.now)() / 1000);
    const origin = Math.floor(now() / 300) * 300;
    const seed = this.options.seed ?? 0;
    const firstLaunch = Math.floor(origin / launchInterval) + seed;
    const sim = new Simulation(
      this.options.seed ?? hash(`demo:${origin}`),
      firstLaunch,
      this.options.traders,
    );
    const state = await this.options.loadState?.();
    if (signal.aborted) return;
    const missing = state ? new Set(state.missingArchiveMints) : undefined;
    const seeded = seedMarkets(origin, seed % demoLaunches().length, missing);
    let current = state;
    if (seeded.events.length) {
      await sink.ingest(seeded.events);
      if (signal.aborted) return;
      current = await this.options.loadState?.();
    }
    if (signal.aborted) return;
    sim.restore(current ?? seeded.state);
    sim.startLive();
    let time = Math.max(now(), current?.tip.time ?? 0);
    let nextLaunch = time + launchInterval;
    while (!signal.aborted) {
      time = Math.max(time, now());
      const events: ChainEvent[] = [];
      if (time >= nextLaunch) {
        const launch = sim.launch(time);
        if (launch) events.push(launch);
        nextLaunch = time + launchInterval;
      }
      events.push(...sim.trade(time), ...sim.trade(time));
      if (events.length) await sink.ingest(events);
      try {
        await setTimeout(950, undefined, { signal });
      } catch (err) {
        if (!signal.aborted) throw err;
      }
    }
  }
}
