import { readFileSync } from "node:fs";
import { gunzipSync } from "node:zlib";
import { env } from "../../config/env";

type DemoLaunch = {
  mint: string;
  name: string;
  symbol: string;
  imageUrl: string;
  decimals: number;
  creator: string | null;
  recordedAt: number;
};

let launches: readonly DemoLaunch[] | undefined;
let byMint: Map<string, DemoLaunch> | undefined;

export function demoLaunches(): readonly DemoLaunch[] {
  launches ??= (
    JSON.parse(gunzipSync(readFileSync(new URL("demo-launches.json.gz", import.meta.url))).toString()) as {
      launches: DemoLaunch[];
    }
  ).launches;
  return launches;
}

export function recordedLaunch(mint: string) {
  byMint ??= new Map(demoLaunches().map((entry) => [entry.mint, entry]));
  return byMint.get(mint);
}

export function demoAssetUrl(path: string) {
  return new URL(path, env.DEMO_ASSET_ORIGIN ?? `http://localhost:${env.PORT}`).href;
}

export function demoMetadataUri(launch: DemoLaunch) {
  const { name, symbol, imageUrl } = launch;
  return `data:application/json,${encodeURIComponent(JSON.stringify({ name, symbol, image: demoAssetUrl(imageUrl) }))}`;
}
