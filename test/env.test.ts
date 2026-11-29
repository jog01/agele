import { expect, it } from "bun:test";

it("requires an explicit live market provider for a configured Helius webhook", () => {
  const command = [
    process.execPath,
    "-e",
    'import {env} from "./src/config/env"; console.log(env.MARKET_DATA_PROVIDER)',
  ];
  const env = { PATH: process.env.PATH, HELIUS_WEBHOOK_SECRET: "fixture" };
  const missing = Bun.spawnSync(command, { env });
  expect(missing.exitCode).toBe(1);
  expect(missing.stderr.toString()).toContain("Helius indexing requires MARKET_DATA_PROVIDER=live");
  const demo = Bun.spawnSync(command, { env: { PATH: env.PATH } });
  expect(demo.stdout.toString().trim()).toBe("indexed");
  const legacy = Bun.spawnSync(command, { env: { PATH: env.PATH, MARKET_DATA_PROVIDER: "mock" } });
  expect(legacy.stdout.toString().trim()).toBe("indexed");
  const live = Bun.spawnSync(command, { env: { ...env, MARKET_DATA_PROVIDER: "live" } });
  expect(live.stdout.toString().trim()).toBe("live");
});

it("requires a public HTTPS logo origin on the production demo chain", () => {
  const command = [
    process.execPath,
    "-e",
    'import {env} from "./src/config/env"; console.log(env.CHAIN_SOURCE)',
  ];
  const env = { PATH: process.env.PATH, NODE_ENV: "production" };
  for (const origin of ["", "http://localhost:4000"]) {
    const invalid = Bun.spawnSync(command, { env: { ...env, DEMO_ASSET_ORIGIN: origin } });
    expect(invalid.exitCode).toBe(1);
    expect(invalid.stderr.toString()).toContain("Set DEMO_ASSET_ORIGIN to the public HTTPS API origin");
  }
  const demo = Bun.spawnSync(command, { env: { ...env, DEMO_ASSET_ORIGIN: "https://api.example.com" } });
  expect(demo.exitCode).toBe(0);
  expect(demo.stdout.toString().trim()).toBe("demo");
  const liveEnv = {
    ...env,
    YELLOWSTONE_GRPC_URL: "https://grpc.example.com",
    YELLOWSTONE_GRPC_TOKEN: "fixture",
  };
  const live = Bun.spawnSync(command, { env: { ...liveEnv, DEMO_ASSET_ORIGIN: "" } });
  expect(live.exitCode).toBe(0);
  expect(live.stdout.toString().trim()).toBe("solana");
  const insecureLive = Bun.spawnSync(command, { env: { ...liveEnv, DEMO_ASSET_ORIGIN: "http://localhost" } });
  expect(insecureLive.exitCode).toBe(1);
  expect(insecureLive.stderr.toString()).toContain("Set DEMO_ASSET_ORIGIN to the public HTTPS API origin");
});
