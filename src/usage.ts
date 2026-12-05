import { appendFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';

export interface UsageRecord {
  ts: number;
  id: string;
  model: string;
  stream: boolean;
  ok: boolean;
  queue_wait_ms: number;
  duration_ms: number;
  prompt_chars: number;
  completion_chars: number;
  prompt_tokens_est: number;
  completion_tokens_est: number;
  total_tokens_est: number;
  error_code?: string;
  error_message?: string;
}

export interface UsageInput extends Omit<UsageRecord, 'ts'> {
  ts?: number;
}

const DAY_MS = 86_400_000;
const MAX_DAYS = 3_650;

function clampDays(days: number): number {
  const value = Math.floor(Number(days));
  if (!Number.isFinite(value)) return 7;
  return Math.min(Math.max(value, 1), MAX_DAYS);
}

function dayKey(ts: number): string {
  return new Date(ts).toISOString().slice(0, 10);
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index]!;
}

/**
 * Append-only usage log for the bridge. Records are kept in memory (capped at
 * `max`) and mirrored to a JSONL file so monitoring survives restarts. The log
 * describes requests this bridge served; Gemini's web app exposes no usage API
 * of its own, so token numbers are estimates derived from characters.
 */
export class UsageStore {
  #records: UsageRecord[] = [];
  #file: string;
  #max: number;
  #loaded = false;
  #writeChain: Promise<void> = Promise.resolve();

  constructor(file: string, max = 10_000) {
    this.#file = file;
    this.#max = max;
  }

  get file(): string {
    return this.#file;
  }

  async load(): Promise<void> {
    if (this.#loaded) return;
    this.#loaded = true;
    try {
      const raw = await readFile(this.#file, 'utf8');
      const lines = raw.split('\n').filter((line) => line.trim() !== '');
      const parsed: UsageRecord[] = [];
      for (const line of lines) {
        try {
          const record = JSON.parse(line) as UsageRecord;
          if (typeof record.ts === 'number') parsed.push(record);
        } catch {
          /* skip a partially written line */
        }
      }
      this.#records = parsed.slice(-this.#max);
      // Keep the file from growing without bound.
      if (lines.length > this.#max * 2) await this.#rewrite();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
        console.error('[usage] could not read log:', (error as Error).message);
      }
    }
  }

  record(input: UsageInput): UsageRecord {
    const record: UsageRecord = { ...input, ts: input.ts ?? Date.now() };
    this.#records.push(record);
    if (this.#records.length > this.#max) this.#records.splice(0, this.#records.length - this.#max);

    const line = `${JSON.stringify(record)}\n`;
    this.#writeChain = this.#writeChain
      .then(async () => {
        await mkdir(path.dirname(this.#file), { recursive: true });
        await appendFile(this.#file, line);
      })
      .catch((error) => console.error('[usage] could not append log:', (error as Error).message));
    return record;
  }

  window(days: number): UsageRecord[] {
    const since = this.#since(days);
    return this.#records.filter((record) => record.ts >= since);
  }

  summary(days = 7) {
    const windowDays = clampDays(days);
    const records = this.window(windowDays);
    const ok = records.filter((record) => record.ok);
    const durations = records.map((record) => record.duration_ms).sort((a, b) => a - b);
    const tokens = records.reduce(
      (total, record) => ({
        prompt: total.prompt + record.prompt_tokens_est,
        completion: total.completion + record.completion_tokens_est,
      }),
      { prompt: 0, completion: 0 },
    );

    const errors = new Map<string, number>();
    for (const record of records) {
      if (record.ok) continue;
      const code = record.error_code ?? 'unknown';
      errors.set(code, (errors.get(code) ?? 0) + 1);
    }

    return {
      window_days: windowDays,
      since: new Date(this.#since(windowDays)).toISOString(),
      generated_at: new Date().toISOString(),
      requests: {
        total: records.length,
        ok: ok.length,
        failed: records.length - ok.length,
        success_rate: records.length === 0 ? null : Number((ok.length / records.length).toFixed(4)),
      },
      tokens_est: {
        prompt: tokens.prompt,
        completion: tokens.completion,
        total: tokens.prompt + tokens.completion,
      },
      latency_ms: {
        avg: durations.length === 0 ? 0 : Math.round(durations.reduce((a, b) => a + b, 0) / durations.length),
        p50: percentile(durations, 50),
        p95: percentile(durations, 95),
        max: durations.length === 0 ? 0 : durations[durations.length - 1]!,
      },
      last_request_at: records.length === 0 ? null : new Date(Math.max(...records.map((record) => record.ts))).toISOString(),
      top_errors: [...errors.entries()]
        .sort((a, b) => b[1] - a[1])
        .slice(0, 10)
        .map(([code, count]) => ({ code, count })),
      token_counts: 'estimated (characters / 4)',
      log_file: this.#file,
    };
  }

  daily(days = 30) {
    const windowDays = clampDays(days);
    const now = Date.now();
    const buckets = new Map<string, { date: string; requests: number; ok: number; failed: number; prompt_tokens_est: number; completion_tokens_est: number; total_tokens_est: number; duration_ms_total: number; max_latency_ms: number }>();

    // Seed every day in the window so gaps report as zero rather than disappearing.
    for (let i = windowDays - 1; i >= 0; i -= 1) {
      const date = new Date(now - i * DAY_MS).toISOString().slice(0, 10);
      buckets.set(date, {
        date,
        requests: 0,
        ok: 0,
        failed: 0,
        prompt_tokens_est: 0,
        completion_tokens_est: 0,
        total_tokens_est: 0,
        duration_ms_total: 0,
        max_latency_ms: 0,
      });
    }

    for (const record of this.window(windowDays)) {
      const bucket = buckets.get(dayKey(record.ts));
      if (!bucket) continue;
      bucket.requests += 1;
      if (record.ok) bucket.ok += 1;
      else bucket.failed += 1;
      bucket.prompt_tokens_est += record.prompt_tokens_est;
      bucket.completion_tokens_est += record.completion_tokens_est;
      bucket.total_tokens_est += record.total_tokens_est;
      bucket.duration_ms_total += record.duration_ms;
      bucket.max_latency_ms = Math.max(bucket.max_latency_ms, record.duration_ms);
    }

    return {
      window_days: windowDays,
      bucket: 'utc_day',
      generated_at: new Date().toISOString(),
      days: [...buckets.values()].map((bucket) => ({
        date: bucket.date,
        requests: bucket.requests,
        ok: bucket.ok,
        failed: bucket.failed,
        total_tokens_est: bucket.total_tokens_est,
        avg_latency_ms: bucket.requests === 0 ? 0 : Math.round(bucket.duration_ms_total / bucket.requests),
        max_latency_ms: bucket.max_latency_ms,
      })),
    };
  }

  recent(limit = 50): UsageRecord[] {
    const count = Math.min(Math.max(Math.floor(Number(limit)) || 50, 1), 500);
    return this.#records.slice(-count).reverse();
  }

  #since(days: number): number {
    return Date.now() - clampDays(days) * DAY_MS;
  }

  async #rewrite(): Promise<void> {
    const body = this.#records.map((record) => `${JSON.stringify(record)}\n`).join('');
    try {
      await writeFile(this.#file, body);
    } catch (error) {
      console.error('[usage] could not compact log:', (error as Error).message);
    }
  }
}
