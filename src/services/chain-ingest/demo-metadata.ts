import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { demoAssetUrl } from "../demo-assets";

type RecordedTrade = readonly [
  offset: number,
  signature: string,
  eventIndex: number,
  buy: 0 | 1,
  lamports: string,
  tokens: string,
  trader: string,
];

type DemoLaunchMetadata = {
  mint: string;
  name: string;
  symbol: string;
  imageUrl: string;
  decimals: number;
  creator: string | null;
};

export type DemoLaunch = DemoLaunchMetadata & {
  creator: string;
  recordedAt: number;
  createSignature: string;
  createEventIndex: number;
  bondingCurve: string;
  trades: readonly RecordedTrade[];
};

let launches: readonly DemoLaunch[] | undefined;
let candidates: readonly DemoLaunchMetadata[] | undefined;
let byMint: Map<string, DemoLaunchMetadata> | undefined;

export function demoLaunches(): readonly DemoLaunch[] {
  launches ??= (
    JSON.parse(gunzipSync(readFileSync(new URL("demo-launches.json.gz", import.meta.url))).toString()) as {
      launches: DemoLaunch[];
    }
  ).launches;
  return launches;
}

export function demoLaunchCandidates(): readonly DemoLaunchMetadata[] {
  candidates ??= (
    JSON.parse(
      gunzipSync(readFileSync(new URL("demo-launch-candidates.json.gz", import.meta.url))).toString(),
    ) as {
      launches: DemoLaunchMetadata[];
    }
  ).launches;
  return candidates;
}

export function recordedLaunch(mint: string) {
  byMint ??= new Map([...demoLaunchCandidates(), ...demoLaunches()].map((entry) => [entry.mint, entry]));
  return byMint.get(mint);
}

export function demoMetadataUri(launch: DemoLaunchMetadata) {
  const { name, symbol, imageUrl } = launch;
  const metadata = { name, symbol, image: demoAssetUrl(imageUrl), fixture: demoLaunchVersion };
  return `data:application/json,${encodeURIComponent(JSON.stringify(metadata))}`;
}

export const demoLaunchVersion = "pump-archive-v1";
