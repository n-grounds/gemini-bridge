import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { spawn } from 'node:child_process';
import { createServer as createNetServer } from 'node:net';
import { randomBytes } from 'node:crypto';
import process from 'node:process';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright';
import { config } from './config.js';
import { isSignedIn } from './signedIn.js';

/**
 * Signs the profile in from another machine, for headless servers and containers.
 *
 * A Google session only exists inside the browser that completed the sign-in, so
 * a URL opened on your laptop has nothing to hand back to this process. Instead
 * this command runs the browser *here* and serves a page that shows it: the frame
 * is a JPEG of the live page, and your clicks and keystrokes are replayed as real
 * Playwright input. Signing in through that page creates the session where the
 * bridge needs it. Once the page has been opened and the Gemini composer shows up
 * with a real Google session behind it, the profile is saved and the process exits.
 *
 * Stop the bridge server before running this: Chromium locks the profile
 * directory to one process.
 */
const MIN_FRAME_MS = 120;
const MAX_BODY_BYTES = 32 * 1024;
const KEY_PATTERN =
  /^(Enter|Tab|Escape|Backspace|Delete|ArrowUp|ArrowDown|ArrowLeft|ArrowRight|Home|End|PageUp|PageDown|Space|[A-Za-z0-9])$/;
const NAV_PATTERN = /^https:\/\/([a-z0-9-]+\.)*google\.com(\/|$)/i;

const token = config.loginToken ?? randomBytes(24).toString('hex');
const prefix = `/s/${token}`;
const deadline = Date.now() + config.loginTimeoutMs;
const host = config.loginHost.trim() || config.host;

interface RemoteInput {
  type?: string;
  x?: number;
  y?: number;
  text?: string;
  key?: string;
  dy?: number;
  url?: string;
}

let finished = false;
let pageServed = false;

function send(res: ServerResponse, status: number, body: string, type = 'text/plain; charset=utf-8'): void {
  if (res.writableEnded) return;
  res.writeHead(status, { 'Content-Type': type, 'Cache-Control': 'no-store, no-transform' });
  res.end(body);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  send(res, status, JSON.stringify(body), 'application/json; charset=utf-8');
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new Error('Body too large.');
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString('utf8');
}

function launchArgs(): string[] {
  const args = ['--disable-blink-features=AutomationControlled', '--no-first-run', '--no-default-browser-check'];
  if (process.getuid?.() === 0) args.push('--no-sandbox');
  return args;
}

function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 1_000);
  return seconds < 90 ? `${seconds} seconds` : `${Math.round(seconds / 60)} minutes`;
}

function explainLaunchError(error: unknown): string {
  const message = (error as Error)?.message ?? String(error);
  if (/ProcessSingleton|profile.*in use|SingletonLock/i.test(message)) {
    return (
      'The profile is already open in another Chromium. Stop the bridge server (or any other ' +
      'login window) and run this again.'
    );
  }
  if (/X server|DISPLAY|missing X|Cannot run/i.test(message)) {
    return 'HEADLESS=0 needs a display. On a headless host run this under "xvfb-run -a npm run login:remote".';
  }
  if (/shared libraries|Host system is missing|No usable sandbox/i.test(message)) {
    return (
      'Chromium cannot start here. Install it with "npx playwright install --with-deps chromium", ' +
      'or set CHROME_CHANNEL=chrome to use a locally installed Google Chrome.'
    );
  }
  return message.split('\n').map((line) => line.trim()).filter(Boolean)[0] ?? 'unknown error';
}

interface Session {
  context: BrowserContext;
  close: () => Promise<void>;
}

async function launchWithPlaywright(): Promise<Session> {
  const context = await chromium.launchPersistentContext(config.profileDir, {
    headless: config.headless,
    channel: config.chromeChannel,
    viewport: { width: 1280, height: 900 },
    locale: config.locale,
    ignoreDefaultArgs: ['--enable-automation'],
    args: launchArgs(),
  });
  return {
    context,
    close: async () => {
      await context.close().catch(() => undefined);
    },
  };
}

/** A free loopback port, so two login runs can never attach to each other's browser. */
async function freePort(): Promise<number> {
  const probe = createNetServer();
  await new Promise<void>((resolve, reject) => {
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => resolve());
  });
  const address = probe.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((resolve) => probe.close(() => resolve()));
  return port;
}

function standaloneArgs(port: number): string[] {
  const args = [
    `--user-data-dir=${config.profileDir}`,
    '--remote-debugging-address=127.0.0.1',
    `--remote-debugging-port=${port}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-blink-features=AutomationControlled',
    // Playwright passes these on every launch; they matter in containers (/dev/shm).
    '--disable-dev-shm-usage',
    '--disable-gpu',
    '--password-store=basic',
    '--use-mock-keychain',
    '--window-size=1280,900',
  ];
  if (process.getuid?.() === 0) args.push('--no-sandbox');
  if (config.headless) args.push('--headless=new');
  return args;
}

/** The interesting line from a crashed browser, not the tail of its stack trace. */
function explainChildFailure(text: string): string {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const fatal = lines.find((line) =>
    /FATAL|error while loading shared libraries|Missing X server|Cannot run|No usable sandbox|DevTools/i.test(line),
  );
  return (fatal ?? lines[lines.length - 1] ?? 'no output').slice(0, 300);
}

async function attachToChrome(port: number): Promise<Browser> {
  const endpoint = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 25_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(`${endpoint}/json/version`, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) return await chromium.connectOverCDP(endpoint);
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Chrome did not open its debugging port: ${(lastError as Error)?.message ?? 'timeout'}`);
}

/**
 * Chrome started by this process rather than by Playwright.
 *
 * Playwright always launches with --remote-debugging-pipe, and Google's sign-in
 * refuses a browser it reads as automation-controlled no matter what the page
 * claims. A plain launch with an explicit loopback debugging port keeps
 * navigator.webdriver false, and we attach afterwards to drive it for the relay.
 */
async function launchStandalone(): Promise<Session> {
  const executable = config.chromePath || chromium.executablePath();
  const port = await freePort();
  const child = spawn(executable, standaloneArgs(port), { stdio: ['ignore', 'ignore', 'pipe'] });

  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = `${stderr}${chunk}`.slice(-8_000);
  });

  const exited = new Promise<never>((_, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) =>
      reject(new Error(`Chrome exited before it was ready (${signal ?? `code ${code}`}): ${explainChildFailure(stderr)}`)),
    );
  });
  // Once attached this rejection is expected; do not count it as unhandled.
  exited.catch(() => undefined);

  let browser: Browser;
  try {
    browser = await Promise.race([attachToChrome(port), exited]);
  } catch (error) {
    child.kill('SIGKILL');
    throw error;
  }

  const context = browser.contexts()[0] ?? (await browser.newContext());
  return {
    context,
    close: async () => {
      await browser.close().catch(() => undefined);
      if (child.exitCode !== null || child.signalCode !== null) return;
      child.kill('SIGTERM');
      // Let Chrome flush the profile (cookies included) before the process ends.
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          child.kill('SIGKILL');
          resolve();
        }, 5_000);
        child.once('exit', () => {
          clearTimeout(timer);
          resolve();
        });
      });
    },
  };
}

let session: Session;
let browserDescription = 'launched by Playwright';
if (config.loginLaunch === 'playwright') {
  try {
    session = await launchWithPlaywright();
  } catch (error) {
    console.error(`Could not launch Chromium: ${explainLaunchError(error)}`);
    process.exit(1);
  }
} else {
  try {
    session = await launchStandalone();
    browserDescription = 'standalone Chrome, attached over CDP';
  } catch (standaloneError) {
    // Falling back keeps the command usable where a plain Chrome launch cannot
    // start (no fonts, no display, a Chrome path that does not exist).
    console.warn(`Standalone Chrome did not start: ${explainLaunchError(standaloneError)}`);
    console.warn('Falling back to a Playwright launch; set LOGIN_LAUNCH=playwright to skip this attempt.');
    try {
      session = await launchWithPlaywright();
    } catch (error) {
      console.error(`Could not launch Chromium: ${explainLaunchError(error)}`);
      process.exit(1);
    }
  }
}

const context = session.context;
const [firstPage] = context.pages();
const page: Page = firstPage && !firstPage.url().startsWith('chrome://') ? firstPage : await context.newPage();

// Screenshots are shared between viewers and throttled: several tabs polling at
// once should cost one capture, not one capture per request.
let inflight: Promise<Buffer | undefined> | undefined;
let capturedAt = 0;

function grabFrame(): Promise<Buffer | undefined> {
  if (inflight && Date.now() - capturedAt < MIN_FRAME_MS) return inflight;
  capturedAt = Date.now();
  inflight = page
    .screenshot({ type: 'jpeg', quality: 55, animations: 'disabled', timeout: 5_000 })
    .then((buffer) => buffer)
    .catch(() => undefined);
  return inflight;
}

// Wheel events land wherever the pointer is, so remember the last click.
const pointer = { x: 640, y: 450 };

function coordinate(value: unknown, max: number, fallback: number): number {
  const parsed = Number(value);
  if (!Number.isFinite(parsed)) return fallback;
  return Math.min(Math.max(Math.round(parsed), 0), max);
}

async function applyInput(event: RemoteInput): Promise<void> {
  switch (event.type) {
    case 'click': {
      pointer.x = coordinate(event.x, 1279, pointer.x);
      pointer.y = coordinate(event.y, 899, pointer.y);
      await page.mouse.click(pointer.x, pointer.y);
      return;
    }
    case 'dblclick': {
      pointer.x = coordinate(event.x, 1279, pointer.x);
      pointer.y = coordinate(event.y, 899, pointer.y);
      await page.mouse.dblclick(pointer.x, pointer.y);
      return;
    }
    case 'text': {
      const text = String(event.text ?? '');
      if (text) await page.keyboard.type(text.slice(0, 4_000));
      return;
    }
    case 'key': {
      const key = String(event.key ?? '');
      if (KEY_PATTERN.test(key)) await page.keyboard.press(key);
      return;
    }
    case 'scroll': {
      const dy = Number(event.dy);
      await page.mouse.move(pointer.x, pointer.y);
      await page.mouse.wheel(0, Number.isFinite(dy) ? Math.max(-4_000, Math.min(4_000, dy)) : 0);
      return;
    }
    case 'nav': {
      // Recovery hatch for a tab that landed somewhere unexpected; Google domains only.
      const url = String(event.url ?? '');
      if (NAV_PATTERN.test(url)) await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 30_000 });
      return;
    }
    default:
      return;
  }
}

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>gemini-bridge · remote login</title>
<style>
  :root { color-scheme: dark; }
  * { box-sizing: border-box; }
  body { margin: 0; background: #111315; color: #e6e8ea;
         font: 14px/1.45 ui-sans-serif, system-ui, -apple-system, sans-serif; }
  header { position: sticky; top: 0; z-index: 2; display: flex; gap: 12px; align-items: center;
           padding: 9px 14px; background: #1a1d20; border-bottom: 1px solid #2b3035; flex-wrap: wrap; }
  .badge { padding: 2px 9px; border-radius: 999px; background: #2b3035; color: #9aa4ad; font-size: 12px; }
  .badge.ok { background: #14361f; color: #6ee7a8; }
  .url { flex: 1 1 240px; min-width: 0; color: #7f8b95; font-family: ui-monospace, SFMono-Regular, monospace;
         font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  main { padding: 12px; display: flex; justify-content: center; }
  #frame { display: block; width: 100%; max-width: 1280px; height: auto; border-radius: 8px;
           border: 1px solid #2b3035; background: #0b0c0d; cursor: text; }
  footer { display: flex; gap: 8px; align-items: center; flex-wrap: wrap;
           padding: 4px 14px 18px; color: #7f8b95; font-size: 12px; }
  button { font: inherit; font-size: 12px; padding: 4px 10px; border-radius: 6px;
           border: 1px solid #333a40; background: #1f2429; color: #cfd6dc; cursor: pointer; }
  button:hover { background: #262c32; }
  kbd { padding: 1px 5px; border: 1px solid #333a40; border-radius: 4px; background: #1f2429; font-size: 11px; }
</style>
</head>
<body>
<header>
  <span class="badge" id="state">connecting</span>
  <span class="url" id="url">&nbsp;</span>
</header>
<main><img id="frame" alt="Live view of the browser inside the container" /></main>
<footer>
  <span>Click inside the view, then type. Paste works for codes.</span>
  <button data-key="Enter">Enter</button>
  <button data-key="Tab">Tab</button>
  <button data-key="Escape">Esc</button>
  <button data-key="Backspace">Backspace</button>
</footer>
<script>
const prefix = location.pathname.replace(/\\/+$/, '');
const frame = document.getElementById('frame');
const stateEl = document.getElementById('state');
const urlEl = document.getElementById('url');
const SPECIAL = new Set(['Enter', 'Tab', 'Escape', 'Backspace', 'Delete', 'ArrowUp', 'ArrowDown',
  'ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown']);
let objectUrl = null;
let busy = false;
let done = false;

function post(body) {
  return fetch(prefix + '/input', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(function () {});
}

async function pump() {
  if (!busy && !done) {
    busy = true;
    try {
      const response = await fetch(prefix + '/frame', { cache: 'no-store' });
      if (response.ok) {
        const blob = await response.blob();
        if (blob.size > 0) {
          const next = URL.createObjectURL(blob);
          frame.src = next;
          if (objectUrl) URL.revokeObjectURL(objectUrl);
          objectUrl = next;
          if (stateEl.className !== 'badge ok') stateEl.textContent = 'live';
        }
      }
    } catch (error) { /* keep polling */ }
    busy = false;
  }
  if (!done) setTimeout(pump, 80);
}

async function poll() {
  try {
    const response = await fetch(prefix + '/status', { cache: 'no-store' });
    const status = await response.json();
    urlEl.textContent = status.url || '\\u00a0';
    if (status.signedIn) {
      stateEl.textContent = 'signed in';
      stateEl.className = 'badge ok';
      done = true;
    }
  } catch (error) { /* keep polling */ }
  if (!done) setTimeout(poll, 1500);
}

function point(event) {
  const rect = frame.getBoundingClientRect();
  const width = frame.naturalWidth || rect.width;
  const height = frame.naturalHeight || rect.height;
  return {
    x: Math.round((event.clientX - rect.left) * width / rect.width),
    y: Math.round((event.clientY - rect.top) * height / rect.height),
  };
}

frame.addEventListener('click', function (event) {
  if (event.detail > 1) return;
  post({ type: 'click', x: point(event).x, y: point(event).y });
});
frame.addEventListener('dblclick', function (event) {
  post({ type: 'dblclick', x: point(event).x, y: point(event).y });
});
frame.addEventListener('wheel', function (event) {
  event.preventDefault();
  post({ type: 'scroll', dy: Math.round(event.deltaY) });
}, { passive: false });

document.addEventListener('keydown', function (event) {
  if (done || event.isComposing) return;
  if (event.ctrlKey || event.metaKey) {
    if (event.key.toLowerCase() !== 'v' && event.key.toLowerCase() !== 'a') event.preventDefault();
    if (event.key.toLowerCase() === 'a') { post({ type: 'key', key: 'a' }); }
    return;
  }
  if (event.key === 'F5' || event.key === 'F11' || event.key === 'F12') return;
  if (event.key.length === 1) {
    post({ type: 'text', text: event.key });
    event.preventDefault();
    return;
  }
  if (SPECIAL.has(event.key)) {
    post({ type: 'key', key: event.key });
    event.preventDefault();
  }
});

document.addEventListener('paste', function (event) {
  const text = (event.clipboardData || window.clipboardData).getData('text');
  if (text) {
    post({ type: 'text', text: text });
    event.preventDefault();
  }
});

document.querySelectorAll('button[data-key]').forEach(function (button) {
  button.addEventListener('click', function () { post({ type: 'key', key: button.dataset.key }); });
});

pump();
poll();
</script>
</body>
</html>`;

async function complete(success: boolean, message: string): Promise<void> {
  if (finished) return;
  finished = true;
  console.log(message);
  if (success) {
    // Give the page a moment to flush cookies before the context is torn down.
    await page.waitForTimeout(1_500).catch(() => undefined);
    console.log(`Google session saved in ${config.profileDir}.`);
    console.log('Start the bridge as usual; it reuses this profile.');
  }
  await session.close().catch(() => undefined);
  server.close();
  process.exit(success ? 0 : 1);
}

const server = createServer((req, res) => {
  void (async () => {
    const path = new URL(req.url ?? '/', 'http://login.local').pathname;
    if (!path.startsWith(prefix)) return send(res, 404, 'Not found.');

    const rest = path.slice(prefix.length);

    if (req.method === 'GET' && (rest === '' || rest === '/')) {
      if (finished) return send(res, 410, 'This login session has ended.');
      if (!pageServed) {
        pageServed = true;
        console.log(`Login page opened; the browser is on ${page.url()}`);
      }
      return send(res, 200, PAGE, 'text/html; charset=utf-8');
    }

    if (req.method === 'GET' && rest === '/frame') {
      if (finished) return send(res, 410, 'This login session has ended.');
      const image = await grabFrame();
      if (!image) return send(res, 503, 'The browser is busy navigating; retrying.');
      res.writeHead(200, {
        'Content-Type': 'image/jpeg',
        'Content-Length': image.length,
        'Cache-Control': 'no-store, no-transform',
      });
      return res.end(image);
    }

    if (req.method === 'GET' && rest === '/status') {
      return sendJson(res, 200, {
        signedIn: await isSignedIn(page),
        url: page.isClosed() ? '' : page.url(),
        expired: Date.now() > deadline,
      });
    }

    if (req.method === 'POST' && rest === '/input') {
      if (finished) return send(res, 410, 'This login session has ended.');
      try {
        const event = JSON.parse(await readBody(req)) as RemoteInput;
        await applyInput(event);
        return sendJson(res, 200, { ok: true });
      } catch (error) {
        return sendJson(res, 200, { ok: false, error: (error as Error).message });
      }
    }

    return send(res, 404, 'Not found.');
  })().catch((error: unknown) => {
    console.error('[login] request failed:', (error as Error).message);
    if (!res.writableEnded) send(res, 500, 'Internal error.');
  });
});

server.on('error', (error: NodeJS.ErrnoException) => {
  if (error.code === 'EADDRINUSE') {
    console.error(
      `Port ${config.loginPort} is already in use. Set LOGIN_PORT to a free port, or stop whatever owns it.`,
    );
  } else {
    console.error(`Could not start the remote login server: ${error.message}`);
  }
  void context.close();
  process.exit(1);
});

server.listen(config.loginPort, host, () => {
  const shown = config.loginPublicUrl || `http://${host === '0.0.0.0' || host === '::' ? 'localhost' : host}:${config.loginPort}`;
  console.log(`Remote login profile: ${config.profileDir}`);
  console.log(`Browser: ${browserDescription}`);
  console.log('\nOpen this URL in your own browser:\n');
  console.log(`  ${shown}${prefix}/\n`);
  console.log('Sign in to Google there. This exits once you are signed in and the Gemini prompt box appears.');
  if (!config.loginPublicUrl && (host === '0.0.0.0' || host === '::')) {
    console.log(
      '\nNote: the URL uses "localhost" because the browser listens on all interfaces. Replace the host\n' +
        'with the address your machine reaches (Docker port mapping, LAN IP, tunnel), or set LOGIN_PUBLIC_URL.',
    );
  }
  if (config.headless) {
    console.log(
      'Google often refuses a sign-in from a headless browser. If it does, run this under\n' +
        '"xvfb-run -a env HEADLESS=0 npm run login:remote", or move a session with\n' +
        '"npm run session:export" / "npm run session:import".',
    );
  }
  console.log(`Times out after ${formatDuration(config.loginTimeoutMs)}.\n`);
});

await page.goto(config.geminiUrl, { waitUntil: 'domcontentloaded', timeout: config.navigationTimeoutMs }).catch(() => undefined);

if (await isSignedIn(page)) {
  console.log(
    'This profile already looks signed in. Open the URL to check it, or press Ctrl-C to leave it as it is.',
  );
}

while (!finished) {
  await new Promise((resolve) => setTimeout(resolve, 1_000));
  if (finished) break;
  if (Date.now() > deadline) {
    await complete(
      false,
      `Login did not finish within ${formatDuration(config.loginTimeoutMs)}. Run the command again.`,
    );
    break;
  }
  // Never finish before someone opened the page: a profile that is already signed
  // in would otherwise exit with a success message and no chance to use the URL.
  if (!pageServed) continue;
  if (await isSignedIn(page)) {
    await complete(true, 'Signed in and the Gemini prompt box is available.');
    break;
  }
}

process.on('SIGINT', () => void complete(false, '\nCancelled; the profile was left as it was.'));
process.on('SIGTERM', () => void complete(false, '\nCancelled; the profile was left as it was.'));
