import { createApp } from "../app";
import { env, isDemoMode } from "../config/env";
import { createContainer } from "../container";
import { closeDb, getDb } from "../db/client";
import { guardLiveStartup } from "../db/live-data-guard";
import { seedDemoActivity, seedSocialDemo } from "../db/seed-social";
import { RedisEventPublisher } from "../events/bus";
import { closeQueues } from "../jobs/queues";
import { logger } from "../lib/logger";
import { closeRedis } from "../lib/redis";
import { initTelemetry, shutdownTelemetry } from "../lib/telemetry";
import { prepareDemoLaunches } from "../services/chain-ingest/demo-state";

await guardLiveStartup();
initTelemetry();
const container = createContainer();
await container.feeSponsor.ready?.();
const demoSocial = isDemoMode();
if (env.CHAIN_SOURCE === "demo") await prepareDemoLaunches(getDb());
if (demoSocial) {
  await seedSocialDemo(getDb());
  await seedDemoActivity(getDb());
}
const demoActivity = demoSocial
  ? setInterval(
      () => seedDemoActivity(getDb()).catch((error) => logger.error({ err: error }, "demo activity failed")),
      15 * 60_000,
    )
  : undefined;
const app = createApp(container);
const server = Bun.serve({
  port: env.PORT,
  fetch: (request, server) => app.fetch(request, { clientIp: server.requestIP(request)?.address }),
});
logger.info({ port: server.port }, "api listening");
async function shutdown() {
  clearInterval(demoActivity);
  await server.stop();
  await closeQueues();
  if (container.events instanceof RedisEventPublisher) await container.events.close();
  await Promise.all([closeDb(), closeRedis(), shutdownTelemetry()]);
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
