import { createRoute, OpenAPIHono, type RouteConfig, z } from "@hono/zod-openapi";
import type { Context } from "hono";
import { createMiddleware } from "hono/factory";
import { env, isDemoMode } from "../config/env";
import { requireAuth } from "../middlewares/auth";
import { DEMO_INBOX_USER_ID } from "../repositories/notification.repository";
import { errorResponse } from "../schemas/common";
import {
  AlertSettingsSchema,
  NotificationPageSchema,
  NotificationQuery,
  UnreadCountSchema,
} from "../schemas/notification";
import type { AppEnv } from "../types";

const prefix = "/me/notifications";
export const demoNotificationViewerHeader = "X-Agele-Demo-Viewer";
const notificationAuth = createMiddleware<AppEnv>(async (c, next) => {
  if (
    c.req.header("authorization") === undefined &&
    isDemoMode() &&
    (env.NODE_ENV !== "production" || env.DEMO_KEYLESS_NOTIFICATIONS) &&
    c.req.header(demoNotificationViewerHeader) === "1"
  ) {
    await next();
  } else {
    await requireAuth(c, next);
  }
});
const security: RouteConfig["security"] = [{ bearerAuth: [] }, { demoNotificationViewer: [] }];
const auth = {
  tags: ["notifications"],
  security: [{ bearerAuth: [] }],
  middleware: [requireAuth] as [typeof requireAuth],
};
const readAuth = {
  ...auth,
  security,
  middleware: [notificationAuth] as [typeof notificationAuth],
};
const errors = {
  401: errorResponse("Missing or invalid bearer token"),
  503: errorResponse("Authentication is not configured"),
};
const readErrors = {
  ...errors,
  401: errorResponse("Missing or invalid bearer token, or no valid demo viewer header in demo mode"),
};
const unread = {
  200: {
    content: { "application/json": { schema: UnreadCountSchema } },
    description: "Unread inbox item count",
  },
  ...errors,
};
const settings = {
  200: { content: { "application/json": { schema: AlertSettingsSchema } }, description: "Alert settings" },
  ...errors,
};

const inbox = createRoute({
  ...readAuth,
  method: "get",
  path: prefix,
  description: "Newest notifications first, including seeded data for demo viewers and signed-in demo users.",
  request: { query: NotificationQuery },
  responses: {
    200: { content: { "application/json": { schema: NotificationPageSchema } }, description: "Inbox page" },
    400: errorResponse("Invalid limit or cursor"),
    ...readErrors,
  },
});
const getUnreadCount = createRoute({
  ...readAuth,
  method: "get",
  path: `${prefix}/unread-count`,
  responses: { ...unread, ...readErrors },
});
const markRead = createRoute({
  ...auth,
  method: "put",
  path: `${prefix}/{id}/read`,
  request: {
    params: z.object({
      id: z
        .string()
        .min(1)
        .max(128)
        .openapi({ param: { name: "id", in: "path" } }),
    }),
  },
  responses: {
    ...unread,
    400: errorResponse("Invalid notification ID"),
    404: errorResponse("Notification not found"),
  },
});
const markAllRead = createRoute({ ...auth, method: "put", path: `${prefix}/read-all`, responses: unread });
const getSettings = createRoute({ ...auth, method: "get", path: `${prefix}/settings`, responses: settings });
const putSettings = createRoute({
  ...auth,
  method: "put",
  path: `${prefix}/settings`,
  request: { body: { required: true, content: { "application/json": { schema: AlertSettingsSchema } } } },
  responses: { ...settings, 400: errorResponse("Invalid alert settings") },
});

async function inboxUser(c: Context<AppEnv>) {
  const { notifications, users } = c.get("container");
  const claims = c.get("auth");
  const userId = claims ? (await users.ensureUser(claims)).id : DEMO_INBOX_USER_ID;
  c.header("Cache-Control", "private, no-store");
  return { notifications, userId, demo: isDemoMode(), demoOnly: !claims };
}

export const notificationsController = new OpenAPIHono<AppEnv>()
  .openapi(inbox, async (c) => {
    const { notifications, userId, demo, demoOnly } = await inboxUser(c);
    const { limit, cursor } = c.req.valid("query");
    return c.json(await notifications.list(userId, demo ? "demo" : "indexed", limit, cursor, demoOnly), 200);
  })
  .openapi(getUnreadCount, async (c) => {
    const { notifications, userId, demo, demoOnly } = await inboxUser(c);
    return c.json(await notifications.unreadCount(userId, demo, demoOnly), 200);
  })
  .openapi(markRead, async (c) => {
    const { notifications, userId, demo } = await inboxUser(c);
    return c.json(await notifications.markRead(userId, demo, c.req.valid("param").id), 200);
  })
  .openapi(markAllRead, async (c) => {
    const { notifications, userId, demo } = await inboxUser(c);
    return c.json(await notifications.markRead(userId, demo), 200);
  })
  .openapi(getSettings, async (c) => {
    const { notifications, userId } = await inboxUser(c);
    return c.json(await notifications.settings(userId), 200);
  })
  .openapi(putSettings, async (c) => {
    const { notifications, userId } = await inboxUser(c);
    return c.json(await notifications.saveSettings(userId, c.req.valid("json")), 200);
  });
