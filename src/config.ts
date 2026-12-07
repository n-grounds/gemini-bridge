import path from 'node:path';
import { fileURLToPath } from 'node:url';
import process from 'node:process';

const root = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

// Load .env when present (Node >= 20.12). Missing file is fine.
try {
  process.loadEnvFile?.(path.join(root, '.env'));
} catch {
  /* no .env */
}

function num(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function flag(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  return !/^(0|false|no|off)$/i.test(value.trim());
}

export const config = {
  root,
  host: process.env.HOST?.trim() || '127.0.0.1',
  port: num(process.env.PORT, 8787),
  apiKey: process.env.API_KEY?.trim() || undefined,
  modelId: process.env.MODEL_ID?.trim() || 'gemini-web',
  geminiUrl: process.env.GEMINI_URL?.trim() || 'https://gemini.google.com/app',
  usageUrl: process.env.GEMINI_USAGE_URL?.trim() || 'https://gemini.google.com/usage',
  maxConversations: num(process.env.MAX_CONVERSATIONS, 6),
  usageScrapeTtlMs: num(process.env.USAGE_SCRAPE_TTL_MS, 60_000),
  profileDir: process.env.PROFILE_DIR?.trim()
    ? path.resolve(root, process.env.PROFILE_DIR.trim())
    : path.join(root, '.gemini-profile'),
  headless: flag(process.env.HEADLESS, true),
  loginHost: process.env.LOGIN_HOST?.trim() || '',
  loginPort: num(process.env.LOGIN_PORT, 8788),
  loginPublicUrl: process.env.LOGIN_PUBLIC_URL?.trim().replace(/\/+$/, '') || undefined,
  loginToken: process.env.LOGIN_TOKEN?.trim() || undefined,
  loginTimeoutMs: num(process.env.LOGIN_TIMEOUT_MS, 600_000),
  loginLaunch: process.env.LOGIN_LAUNCH?.trim().toLowerCase() === 'playwright' ? 'playwright' : 'cdp',
  chromePath: process.env.CHROME_PATH?.trim() || undefined,
  haUrl: process.env.HA_URL?.trim().replace(/\/+$/, '') || undefined,
  haToken: process.env.HA_TOKEN?.trim() || undefined,
  haIntervalMs: num(process.env.HA_INTERVAL_MS, 300_000),
  haEntityPrefix: process.env.HA_ENTITY_PREFIX?.trim() || 'gemini_bridge',
  chromeChannel: process.env.CHROME_CHANNEL?.trim() || undefined,
  locale: process.env.LOCALE?.trim() || 'en-US',
  usageLog: process.env.USAGE_LOG?.trim()
    ? path.resolve(root, process.env.USAGE_LOG.trim())
    : path.join(root, 'data', 'usage.jsonl'),
  usageMaxRecords: num(process.env.USAGE_MAX_RECORDS, 10_000),
  requestTimeoutMs: num(process.env.REQUEST_TIMEOUT_MS, 180_000),
  navigationTimeoutMs: num(process.env.NAVIGATION_TIMEOUT_MS, 30_000),
  responseSettleMs: num(process.env.RESPONSE_SETTLE_MS, 1_500),
};

export type Config = typeof config;
