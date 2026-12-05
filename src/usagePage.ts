/**
 * Parsing for the account usage page (gemini.google.com/usage).
 *
 * Google renders that page with hashed Angular class names that change without
 * notice, so nothing here depends on them: the page's plain text and any
 * ARIA progress bars are the inputs, and the raw text is always returned
 * alongside the parse so a mismatch is visible instead of silent.
 */

export interface ProgressBar {
  value_now: string | null;
  value_text: string | null;
  label: string | null;
}

export interface UsageBar {
  label: string | null;
  percent_used: number | null;
  reset: string | null;
}

export interface AccountUsage {
  source: string;
  scraped_at: string;
  plan: string | null;
  bars: UsageBar[];
  parsed: boolean;
  progressbars: ProgressBar[];
  raw_text: string;
}

const MAX_RAW_TEXT = 4_000;

function toReset(value: string | null | undefined): string | null {
  if (!value) return null;
  const cleaned = value.replace(/^at\s+/i, '').trim();
  return cleaned === '' ? null : cleaned;
}

function toPercent(value: string | null): number | null {
  if (!value) return null;
  const match = value.match(/(\d{1,3}(?:\.\d+)?)\s*%?/);
  if (!match) return null;
  const parsed = Number(match[1]);
  return Number.isFinite(parsed) ? parsed : null;
}

export function parseUsagePage(input: { url: string; text: string; progressbars?: ProgressBar[] }): AccountUsage {
  const text = (input.text ?? '').replace(/\r/g, '');
  const progressbars = input.progressbars ?? [];
  const lines = text
    .split('\n')
    .map((line) => line.replace(/\s+/g, ' ').trim())
    .filter((line) => line !== '');

  // Plan badge, present on paid and free accounts in different wordings.
  const plan =
    lines.join(' ').match(/\b(Google AI (?:Plus|Pro|Ultra)|Gemini (?:Advanced|Pro|Ultra|Free)|No AI plan)\b/i)?.[1] ?? null;

  const bars: UsageBar[] = [];
  let pendingLabel: string | null = null;

  for (const line of lines) {
    const percent = line.match(/(\d{1,3}(?:\.\d+)?)\s*%/);
    const reset = line.match(/^resets?\b[\s:,-]*(.+)$/i);
    const looksLikeLabel = !percent && /limit|usage|session|week|day|hour|plan/i.test(line) && line.length <= 60;

    if (percent) {
      const inlineReset = toReset(line.match(/resets?\b[\s:,-]*(.+)$/i)?.[1]);
      bars.push({ label: pendingLabel, percent_used: Number(percent[1]), reset: inlineReset });
      pendingLabel = null;
      continue;
    }

    if (reset) {
      const last = bars[bars.length - 1];
      if (last && last.reset === null) last.reset = toReset(reset[1]);
      else bars.push({ label: pendingLabel, percent_used: null, reset: toReset(reset[1]) });
      continue;
    }

    if (looksLikeLabel) pendingLabel = line;
  }

  // Fall back to the progress bars when the text carries no readable percentage.
  if (bars.length === 0) {
    for (const bar of progressbars) {
      const percent = toPercent(bar.value_text) ?? toPercent(bar.value_now);
      if (percent === null && !bar.value_text && !bar.label) continue;
      bars.push({ label: bar.label ?? bar.value_text ?? null, percent_used: percent, reset: null });
    }
  }

  return {
    source: input.url,
    scraped_at: new Date().toISOString(),
    plan,
    bars,
    parsed: bars.length > 0,
    progressbars,
    raw_text: text.trim().slice(0, MAX_RAW_TEXT),
  };
}
