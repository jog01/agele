import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import type { CandleDto, IntervalValue } from "../../schemas/token";
import { INTERVAL_SECONDS } from "./provider";

type Bar = [open: number, high: number, low: number, close: number, volume: number];
type Asset = {
  holders: number;
  supply: number;
  liquidityUsd: number;
  referencePriceUsd: number;
  tradeUsd: [number, number];
  dailyVolumeUsd: [number, number];
  minute: Bar[];
  fiveMinutes: Bar[];
};
type Recording = {
  start: number;
  end: number;
  replayEnd: number;
  assets: Record<string, Asset>;
};

let cached: Recording | undefined;
function recording(): Recording {
  cached ??= JSON.parse(
    gunzipSync(readFileSync(new URL("./demo-market.json.gz", import.meta.url))).toString(),
  );
  return cached!;
}

function phase(time: number, step: number, length: number) {
  const { start, end, replayEnd } = recording();
  const n = Math.floor((time - (replayEnd - (end - start))) / step);
  return ((n % (length * 2)) + length * 2) % (length * 2);
}

function barAt(asset: Asset, time: number, step: 60 | 300): Bar {
  const bars = step === 60 ? asset.minute : asset.fiveMinutes;
  const index = phase(time, step, bars.length);
  if (index < bars.length) return bars[index]!;
  const [open, high, low, close, volume] = bars[2 * bars.length - index - 1]!;
  return [close, high, low, open, volume];
}

export function demoPrice(mint: string, time: number): number | null {
  const asset = recording().assets[mint];
  return asset ? barAt(asset, time, 60)[3] : null;
}

export type ReplaySpikeWindow = Pick<CandleDto, "open" | "close" | "volume"> & {
  mint: string;
  bucket: number;
  market_cap_usd: number;
};

export function replaySpikeWindows(step: number, minPct: number, minVolume: number) {
  const { start, end, replayEnd, assets } = recording();
  const period = (end - start) * 2;
  const alignedStart = Math.floor((replayEnd - (end - start)) / step) * step;
  const windows: ReplaySpikeWindow[] = [];
  for (const [mint, asset] of Object.entries(assets)) {
    for (let bucket = alignedStart; bucket < alignedStart + period; bucket += step) {
      const open = barAt(asset, bucket, 60)[0];
      const close = barAt(asset, bucket + step - 60, 60)[3];
      if (open <= 0 || close < open * (1 + minPct / 100)) continue;
      let volume = 0;
      for (let at = bucket; at < bucket + step; at += 60) volume += barAt(asset, at, 60)[4];
      if (volume >= minVolume) {
        windows.push({ mint, bucket, open, close, volume, market_cap_usd: close * asset.supply });
      }
    }
  }
  return { period, windows, mints: Object.keys(assets) };
}

export function demoCandles(mint: string, interval: IntervalValue, limit: number, now: number): CandleDto[] {
  const asset = recording().assets[mint];
  if (!asset) return [];
  const step = INTERVAL_SECONDS[interval];
  const count = Math.min(limit, Math.floor((30 * 86_400) / step));
  const last = Math.floor(now / step) * step;
  const candles: CandleDto[] = [];
  for (let time = last - (count - 1) * step; time <= last; time += step) {
    const end = Math.min(now, time + step - 1);
    let first: Bar | undefined;
    let high = 0;
    let low = Infinity;
    let close = 0;
    let volume = 0;
    for (let at = time; at <= end; at += 60) {
      const bar = barAt(asset, at, 60);
      first ??= bar;
      high = Math.max(high, bar[1]);
      low = Math.min(low, bar[2]);
      close = bar[3];
      volume += bar[4];
    }
    candles.push({ time, open: first![0], high, low, close, volume });
  }
  return candles;
}

export function demoMarketCap(mint: string, time: number) {
  const asset = recording().assets[mint];
  return asset ? barAt(asset, time, 60)[3] * asset.supply : null;
}

export function demoMetrics(mint: string, time: number) {
  const asset = recording().assets[mint];
  if (!asset) return null;
  const priceUsd = barAt(asset, time, 60)[3];
  const previous = barAt(asset, time - 86_400, 60)[3];
  let volume24hUsd = 0;
  for (let offset = 300; offset <= 86_400; offset += 300) {
    volume24hUsd += barAt(asset, time - offset, 300)[4];
  }
  return {
    priceUsd,
    priceChange24hPct: ((priceUsd - previous) / previous) * 100,
    marketCapUsd: priceUsd * asset.supply,
    liquidityUsd: asset.liquidityUsd * (priceUsd / asset.referencePriceUsd),
    holders: asset.holders,
    supply: asset.supply,
    volume24hUsd,
  };
}

export function demoTradeSize(mint: string, percentile: number, position = false) {
  const asset = recording().assets[mint]!;
  const [low, usualHigh] = asset.tradeUsd;
  const high = position ? Math.max(usualHigh, asset.dailyVolumeUsd[1] * 0.01) : usualHigh;
  const min = Math.max(1, low);
  return min * (Math.max(min, high) / min) ** percentile;
}
