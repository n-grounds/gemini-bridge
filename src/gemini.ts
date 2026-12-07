import { chromium, type BrowserContext, type Page } from 'playwright';
import process from 'node:process';
import { config } from './config.js';
import { parseUsagePage, type AccountUsage, type ProgressBar } from './usagePage.js';
import { EDITOR, SIGN_IN_LINK } from './ui.js';

export class BridgeError extends Error {
  readonly code: string;
  readonly status: number;

  constructor(code: string, message: string, status = 502) {
    super(message);
    this.name = 'BridgeError';
    this.code = code;
    this.status = status;
  }
}

const SIGN_IN_HELP =
  'The saved Gemini profile is not signed in. Run "npm run login" on a machine with a display, ' +
  'or "npm run login:remote" here and open the printed URL, then sign in with Google. ' +
  'If Google refuses this browser, sign in elsewhere and move the session with "npm run session:export" ' +
  'and "npm run session:import".';

// Gemini's web UI class names are not a public API. These lists are the primary
// match plus fallbacks; if the UI changes, adjust them here only.
const SEND = 'button[aria-label*="Send" i], button.send-button';
const STOP = 'button[aria-label*="Stop" i]';
const RESPONSE = ['model-response', 'div.model-response-text', 'message-content.model-response-text'];
const RESPONSE_TEXT = ['.markdown', 'message-content', '.model-response-text'];

interface Snapshot {
  found: boolean;
  count: number;
  text: string;
}

async function readLastResponse(page: Page): Promise<Snapshot> {
  return page.evaluate(
    ({ responseSelectors, textSelectors }) => {
      const nodes = Array.from(document.querySelectorAll(responseSelectors.join(',')));
      const last = nodes[nodes.length - 1] as HTMLElement | undefined;
      if (!last) return { found: false, count: 0, text: '' };

      let target: Element = last;
      for (const selector of textSelectors) {
        const match = last.querySelector(selector);
        if (match) {
          target = match;
          break;
        }
      }
      // Everything below is a method on an object literal, not a function
      // assigned to a const, and that is load-bearing: tsx compiles this file
      // with esbuild's keepNames, which rewrites assigned functions into
      // __name(fn, "fn"). That call ships inside the evaluated source, where
      // __name does not exist, so the whole request failed with a
      // ReferenceError before this could return. keepNames leaves object
      // methods alone.
      const markdown = {
        children(element: Element): string {
          return Array.from(element.childNodes).map(markdown.walk).join('');
        },

        walk(node: Node): string {
          if (node.nodeType === Node.TEXT_NODE) return node.nodeValue ?? '';
          if (node.nodeType !== Node.ELEMENT_NODE) return '';
          const element = node as Element;
          if (element.getAttribute('aria-hidden') === 'true' || element.hasAttribute('hidden')) return '';
          const tag = element.tagName.toLowerCase();
          if (tag === 'br') return '\n';
          if (tag === 'script' || tag === 'style' || tag === 'svg') return '';
          if (
            element.matches(
              'button, mat-icon, .buttons-container, .response-footer, .mat-mdc-tooltip, ' +
                '.cdk-visually-hidden, .code-block-decoration, .mat-mdc-button-touch-target, .tooltip',
            )
          ) {
            return '';
          }
          if (tag === 'pre') {
            const code = element.querySelector('code');
            const language = /language-([\w+#.-]+)/.exec(code?.className ?? '')?.[1] ?? '';
            const body = (code ?? element).textContent ?? '';
            return `\n\`\`\`${language}\n${body.replace(/\n+$/, '')}\n\`\`\`\n`;
          }
          if (tag === 'code') return `\`${element.textContent ?? ''}\``;
          if (tag === 'strong' || tag === 'b') return `**${markdown.children(element)}**`;
          if (tag === 'em' || tag === 'i') return `*${markdown.children(element)}*`;
          if (/^h[1-6]$/.test(tag)) return `\n${'#'.repeat(Number(tag[1]))} ${markdown.children(element).trim()}\n`;
          if (tag === 'li') return `\n- ${markdown.children(element).trim()}`;
          if (tag === 'tr') {
            const cells = Array.from(element.querySelectorAll(':scope > td, :scope > th'));
            return `\n| ${cells.map((cell) => cell.textContent?.trim() ?? '').join(' | ')} |`;
          }
          if (tag === 'table') return `\n${markdown.children(element)}\n`;
          if (['p', 'div', 'section', 'ul', 'ol', 'blockquote'].includes(tag)) return `${markdown.children(element)}\n`;
          return markdown.children(element);
        },

        of(root: Element): string {
          return markdown
            .walk(root)
            .replace(/[ \t]+\n/g, '\n')
            .replace(/\n{3,}/g, '\n\n')
            .trim();
        },
      };

      return { found: true, count: nodes.length, text: markdown.of(target) };
    },
    { responseSelectors: RESPONSE, textSelectors: RESPONSE_TEXT },
  );
}

function summarizeLaunchError(error: unknown): string {
  const message = (error as Error)?.message ?? String(error);
  const lines = message.split('\n').map((line) => line.trim()).filter(Boolean);
  const pattern =
    /error while loading shared libraries|missing shared library|missing X server|Cannot run|Host system is missing|Permission denied|No usable sandbox/i;
  const detail = lines.find((line) => pattern.test(line));
  if (detail) {
    // Drop Playwright's "[pid=1][err] /long/binary/path:" prefix.
    const start = detail.search(pattern);
    return detail.slice(start > 0 ? start : 0).slice(0, 300);
  }
  return (lines[0] ?? 'unknown error').slice(0, 300);
}

function classifyFailure(answer: string): BridgeError | undefined {
  if (answer.length > 400) return undefined;
  const text = answer.toLowerCase();
  if (text.includes('reached your') && text.includes('limit')) {
    return new BridgeError('rate_limited', `Gemini reported a usage limit: ${answer}`, 429);
  }
  if (text.includes('unusual traffic')) {
    return new BridgeError(
      'captcha_required',
      'Google is asking for a captcha / unusual-traffic check. Open the profile with "npm run login" and clear it.',
      502,
    );
  }
  if (text.startsWith('something went wrong') || text.startsWith('an error occurred')) {
    return new BridgeError('gemini_error', `Gemini returned an error: ${answer}`, 502);
  }
  return undefined;
}

/**
 * One Chromium instance with a persistent profile (the Google session), one tab,
 * one request at a time. Requests are serialized because the web UI can only
 * answer one prompt at a time.
 */
export class GeminiBridge {
  #context?: BrowserContext;
  #page?: Page;
  #queue: Promise<unknown> = Promise.resolve();
  #pending = 0;

  get pending(): number {
    return this.#pending;
  }

  get launched(): boolean {
    return Boolean(this.#context);
  }

  send(prompt: string, onDelta?: (delta: string) => void, onStart?: () => void): Promise<string> {
    this.#pending += 1;
    const run = this.#queue.then(
      () => this.#run(prompt, onDelta, onStart),
      () => this.#run(prompt, onDelta, onStart),
    );
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run.finally(() => {
      this.#pending -= 1;
    });
  }

  /**
   * Reads the account usage page through the same signed-in tab, so the result
   * covers all use of the account, not only requests that came through here.
   * Goes through the request queue: one page, one job at a time.
   */
  scrapeUsage(): Promise<AccountUsage> {
    const run = this.#queue.then(
      () => this.#scrapeUsage(),
      () => this.#scrapeUsage(),
    );
    this.#queue = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  async close(): Promise<void> {
    const context = this.#context;
    this.#context = undefined;
    this.#page = undefined;
    await context?.close().catch(() => undefined);
  }

  async #getPage(): Promise<Page> {
    if (this.#page && !this.#page.isClosed()) return this.#page;

    if (!this.#context) {
      const args = ['--disable-blink-features=AutomationControlled', '--no-first-run', '--no-default-browser-check'];
      if (process.getuid?.() === 0) args.push('--no-sandbox');
      try {
        this.#context = await chromium.launchPersistentContext(config.profileDir, {
          headless: config.headless,
          channel: config.chromeChannel,
          viewport: { width: 1280, height: 900 },
          locale: config.locale,
          ignoreDefaultArgs: ['--enable-automation'],
          args,
        });
      } catch (error) {
        throw new BridgeError(
          'browser_launch_failed',
          `Could not launch Chromium: ${summarizeLaunchError(error)}. Install the browser with ` +
            '"npx playwright install --with-deps chromium" (or set CHROME_CHANNEL=chrome to use Google Chrome).',
          500,
        );
      }
      this.#context.on('close', () => {
        this.#context = undefined;
        this.#page = undefined;
      });
    }

    const [existing] = this.#context.pages();
    this.#page = existing ?? (await this.#context.newPage());
    return this.#page;
  }

  async #scrapeUsage(): Promise<AccountUsage> {
    const page = await this.#getPage();
    try {
      await page.goto(config.usageUrl, { waitUntil: 'domcontentloaded', timeout: config.navigationTimeoutMs });
    } catch (error) {
      throw new BridgeError('usage_page_unreachable', `Could not open the usage page: ${(error as Error).message}`, 502);
    }
    await this.#assertSignedIn(page);
    await this.#waitForUsageText(page, Date.now() + 20_000);

    const collected = await page.evaluate((): { text: string; progressbars: ProgressBar[] } => ({
      text: document.body?.innerText ?? '',
      progressbars: Array.from(document.querySelectorAll('[role="progressbar"], mat-progress-bar')).map((element) => ({
        value_now: element.getAttribute('aria-valuenow'),
        value_text: element.getAttribute('aria-valuetext'),
        label: element.getAttribute('aria-label'),
      })),
    }));

    return parseUsagePage({ url: config.usageUrl, text: collected.text, progressbars: collected.progressbars });
  }

  /** The page is an SPA: wait until its text stops changing and looks populated. */
  async #waitForUsageText(page: Page, deadline: number): Promise<void> {
    let previous = '';
    let stableSince = Date.now();
    while (Date.now() < deadline) {
      const text = await page.evaluate(() => document.body?.innerText ?? '').catch(() => '');
      const hasSignal = /%|limit|usage/i.test(text);
      if (text !== previous) {
        previous = text;
        stableSince = Date.now();
      } else if (hasSignal && text.length > 40 && Date.now() - stableSince > 700) {
        return;
      }
      await page.waitForTimeout(150);
    }
  }

  async #run(prompt: string, onDelta?: (delta: string) => void, onStart?: () => void): Promise<string> {
    onStart?.();
    const page = await this.#getPage();
    const deadline = Date.now() + config.requestTimeoutMs;
    const remaining = () => Math.max(1_000, deadline - Date.now());

    await page.goto(config.geminiUrl, {
      waitUntil: 'domcontentloaded',
      timeout: Math.min(config.navigationTimeoutMs, remaining()),
    });
    await this.#assertSignedIn(page);

    try {
      await page.waitForSelector(EDITOR, { state: 'visible', timeout: Math.min(config.navigationTimeoutMs, remaining()) });
    } catch {
      throw new BridgeError('ui_not_found', 'Could not find the Gemini prompt box. The web UI probably changed.', 502);
    }

    const baseline = await readLastResponse(page);

    const editor = page.locator(EDITOR).first();
    await editor.click();
    await page.keyboard.insertText(prompt);
    await page.waitForTimeout(300);

    const typed = (await editor.innerText().catch(() => '')).trim();
    if (!typed) throw new BridgeError('input_failed', 'Gemini did not receive the prompt text.', 502);

    if (!(await this.#submit(page))) {
      throw new BridgeError('send_failed', 'Could not submit the prompt to Gemini.', 502);
    }

    let text = '';
    let emitted = '';
    let started = false;
    let lastChange = Date.now();

    while (Date.now() < deadline) {
      await page.waitForTimeout(150);
      const snapshot = await readLastResponse(page);
      const current = snapshot.text;
      const changed = snapshot.count > baseline.count || current !== baseline.text;

      if (!started) {
        if (!changed || !current.trim()) continue;
        started = true;
        lastChange = Date.now();
        text = current;
        emitted = current;
        onDelta?.(current);
        continue;
      }

      if (current !== text) {
        text = current;
        lastChange = Date.now();
        if (current.startsWith(emitted)) {
          const delta = current.slice(emitted.length);
          emitted = current;
          if (delta) onDelta?.(delta);
        } else {
          // The UI reflowed earlier text; resync without emitting a delta.
          emitted = current;
        }
        continue;
      }

      if (Date.now() - lastChange < config.responseSettleMs) continue;
      if (await this.#generating(page)) continue;
      break;
    }

    const final = await readLastResponse(page);
    const answer = (final.text || text).trim();

    if (!started || !answer) {
      if (Date.now() >= deadline) {
        throw new BridgeError('timeout', `Gemini did not finish within ${config.requestTimeoutMs}ms.`, 504);
      }
      throw new BridgeError('empty_response', 'Gemini returned an empty response.', 502);
    }

    if (answer.startsWith(emitted) && answer.length > emitted.length) onDelta?.(answer.slice(emitted.length));

    const failure = classifyFailure(answer);
    if (failure) throw failure;
    return answer;
  }

  async #submit(page: Page): Promise<boolean> {
    const send = page.locator(SEND).first();
    try {
      await send.waitFor({ state: 'visible', timeout: 10_000 });
      if (await send.isEnabled()) {
        await send.click({ timeout: 5_000 });
        return true;
      }
    } catch {
      /* fall through to Enter */
    }
    try {
      await page.keyboard.press('Enter');
      return true;
    } catch {
      return false;
    }
  }

  async #generating(page: Page): Promise<boolean> {
    try {
      return await page.locator(STOP).first().isVisible();
    } catch {
      return false;
    }
  }

  async #assertSignedIn(page: Page): Promise<void> {
    if (page.url().includes('accounts.google.com')) {
      throw new BridgeError('not_signed_in', SIGN_IN_HELP, 401);
    }
    const signIn = page.locator(SIGN_IN_LINK).first();
    if (await signIn.isVisible().catch(() => false)) {
      throw new BridgeError('not_signed_in', SIGN_IN_HELP, 401);
    }
  }
}
