import type { AccountUsage } from './usagePage.js';

/**
 * Pushes the account usage meters into Home Assistant through its REST API.
 *
 * Home Assistant has no way to register an entity from the REST API, so each
 * meter becomes a plain state: `POST /api/states/sensor.<prefix>_<meter>` with the
 * percentage as the state and the reset time, plan and scrape time as attributes.
 * Gauges and numeric state triggers work against those, and because the push
 * repeats on an interval they reappear on their own after an HA restart.
 *
 * The readings come from the same cached `/usage/account` path the HTTP API uses,
 * so a dashboard refresh does not turn into a second page load.
 */

export interface HomeAssistantPusherOptions {
  /** Home Assistant base URL, without a trailing slash. */
  url: string;
  /** Long-lived access token from the HA profile page. */
  token: string;
  /** Object id prefix for the entities, e.g. "gemini_bridge". */
  prefix: string;
  intervalMs: number;
  usage: () => Promise<AccountUsage>;
  requestTimeoutMs?: number;
  /** Delay before the first push, so startup is not spent inside the browser. */
  initialDelayMs?: number;
}

export interface HomeAssistantState {
  entity_id: string;
  state: number;
  attributes: Record<string, unknown>;
}

const REQUEST_TIMEOUT_MS = 10_000;
const FIRST_PUSH_DELAY_MS = 10_000;

/** Entity ids only take [a-z0-9_]; a label like "Weekly limit" becomes "weekly_limit". */
function slug(text: string): string {
  return text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 40);
}

/** One sensor per meter that carries a percentage; reset-only rows have nothing to gauge. */
export function buildHomeAssistantStates(usage: AccountUsage, prefix: string): HomeAssistantState[] {
  const used = new Map<string, number>();
  const states: HomeAssistantState[] = [];

  usage.bars.forEach((bar, index) => {
    const percent = bar.percent_used;
    if (percent === null || !Number.isFinite(percent)) return;

    const label = bar.label ?? `meter ${index + 1}`;
    const base = slug(label) || `meter_${index + 1}`;
    // Two meters can share a label; keep their ids apart without depending on order.
    const seen = (used.get(base) ?? 0) + 1;
    used.set(base, seen);

    states.push({
      entity_id: `sensor.${prefix}_${seen === 1 ? base : `${base}_${seen}`}`,
      state: Math.round(percent * 10) / 10,
      attributes: {
        friendly_name: `Gemini ${label}`,
        unit_of_measurement: '%',
        icon: 'mdi:gauge',
        reset: bar.reset,
        plan: usage.plan,
        scraped_at: usage.scraped_at,
        source: usage.source,
      },
    });
  });

  return states;
}

async function postState(
  url: string,
  token: string,
  state: HomeAssistantState,
  timeoutMs: number,
): Promise<void> {
  const response = await fetch(`${url}/api/states/${state.entity_id}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ state: state.state, attributes: state.attributes }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!response.ok) {
    const detail = (await response.text().catch(() => '')).replace(/\s+/g, ' ').slice(0, 200);
    throw new Error(`Home Assistant answered ${response.status} for ${state.entity_id}${detail ? `: ${detail}` : ''}`);
  }
}

export function startHomeAssistantPusher(options: HomeAssistantPusherOptions): { stop: () => void } {
  const timeoutMs = options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS;
  const initialDelayMs = options.initialDelayMs ?? FIRST_PUSH_DELAY_MS;
  let stopped = false;
  let running = false;
  let timer: NodeJS.Timeout | undefined;
  let lastError = '';

  // One log line per distinct failure; repeating it every interval is noise.
  function warn(message: string): void {
    if (message === lastError) return;
    lastError = message;
    console.error(`[home-assistant] ${message}`);
  }

  function schedule(delayMs: number): void {
    if (stopped) return;
    timer = setTimeout(() => void tick(), delayMs);
    timer.unref?.();
  }

  async function tick(): Promise<void> {
    if (stopped || running) return;
    running = true;
    try {
      const snapshot = await options.usage();
      const states = buildHomeAssistantStates(snapshot, options.prefix);
      if (states.length === 0) {
        warn(`the usage page had no percentages (parsed=${snapshot.parsed}); entities left as they are.`);
        return;
      }
      for (const state of states) await postState(options.url, options.token, state, timeoutMs);
      lastError = '';
      console.log(`[home-assistant] pushed ${states.map((state) => state.entity_id).join(', ')}`);
    } catch (error) {
      warn((error as Error)?.message ?? String(error));
    } finally {
      running = false;
      schedule(options.intervalMs);
    }
  }

  schedule(initialDelayMs);

  return {
    stop(): void {
      stopped = true;
      if (timer) clearTimeout(timer);
    },
  };
}
