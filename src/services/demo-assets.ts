import { env } from "../config/env";
import avatars from "./demo-avatars.json";

export const demoTraderAvatars = avatars;

export function demoTraderAvatarPath(handle: keyof typeof avatars) {
  return `/demo/avatars/${handle}.webp`;
}

export function demoAssetUrl(path: string) {
  return new URL(path, env.DEMO_ASSET_ORIGIN ?? `http://localhost:${env.PORT}`).href;
}
