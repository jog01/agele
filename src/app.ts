import { httpInstrumentationMiddleware } from "@hono/otel";
import { OpenAPIHono } from "@hono/zod-openapi";
import { Scalar } from "@scalar/hono-api-reference";
import { cors } from "hono/cors";
import { requestId } from "hono/request-id";
import { secureHeaders } from "hono/secure-headers";
import { env } from "./config/env";
import type { Container } from "./container";
import { v1 } from "./controllers";
import { healthController } from "./controllers/health.controller";
import { demoNotificationViewerHeader } from "./controllers/notifications.controller";
import { withContainer } from "./middlewares/container";
import { errorHandler, notFoundHandler } from "./middlewares/error-handler";
import { requestLogger } from "./middlewares/request-logger";
import { NotificationUpdateSchema } from "./schemas/notification";
import { PriceTickSchema, PulseEventSchema, TradeSchema } from "./schemas/token";
import type { AppEnv } from "./types";

export function createApp(container: Container) {
  const app = new OpenAPIHono<AppEnv>({
    defaultHook: (result, c) => {
      if (!result.success) {
        return c.json(
          { error: { code: "validation_error", message: "Invalid request", details: result.error.issues } },
          400,
        );
      }
    },
  });

  app.use(httpInstrumentationMiddleware({ serviceName: env.OTEL_SERVICE_NAME }));
  app.use(requestId());
  app.use(secureHeaders());
  app.use(cors({ origin: env.CORS_ORIGINS, credentials: true, exposeHeaders: ["X-Data-Source"] }));
  app.use(requestLogger);
  app.use(withContainer(container));

  app.route("/", healthController);
  app.route("/v1", v1);
  app.openAPIRegistry.register("PriceTick", PriceTickSchema);
  app.openAPIRegistry.register("PulseEvent", PulseEventSchema);
  app.openAPIRegistry.register("Trade", TradeSchema);
  app.openAPIRegistry.register("NotificationUpdate", NotificationUpdateSchema);

  app.openAPIRegistry.registerComponent("securitySchemes", "bearerAuth", {
    type: "http",
    scheme: "bearer",
    description: "Privy access token",
  });
  app.openAPIRegistry.registerComponent("securitySchemes", "demoNotificationViewer", {
    type: "apiKey",
    in: "header",
    name: demoNotificationViewerHeader,
    description:
      "Set to 1 for read-only access to the fixed seeded inbox and unread count in demo mode (demo chain and indexed market provider). Production also requires DEMO_KEYLESS_NOTIFICATIONS=true. A supplied bearer takes precedence. Ignored in live mode.",
  });
  app.doc31("/openapi.json", {
    openapi: "3.1.0",
    info: {
      title: "fomo API",
      version: "0.1.0",
      description:
        'WebSocket /ws: subscribe with {"op":"subscribe","topic":"pulse"}. Events use {type:"event",topic,data}. Public topics: pulse (PulseEvent), token:<mint>:trades (Trade), token:<mint>:price (PriceTick), leaderboard:global. Private topic user:<wallet>:notifications sends data {"type":"changed"} (NotificationUpdate). Send {"op":"authenticate","token":"<Privy access token>"} and wait for an authenticated acknowledgement before subscribing to your primary or first linked Solana wallet. The socket closes when the token expires. Indexed events stream as they are recorded; prices for other subscribed mints are polled in bounded batches every five seconds. Timestamps are Unix seconds.',
    },
  });
  app.get("/docs", Scalar({ url: "/openapi.json" }));

  app.onError(errorHandler);
  app.notFound(notFoundHandler);
  return app;
}

export type App = ReturnType<typeof createApp>;
