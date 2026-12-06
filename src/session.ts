import { chromium, type BrowserContext, type Page } from 'playwright';
import process from 'node:process';
import { config } from './config.js';
import { isSignedIn } from './signedIn.js';
import { GOOGLE_DOMAIN, SESSION_COOKIE } from './ui.js';

/**
 * Moves a signed-in Google session between machines.
 *
 * Google's sign-in refuses a browser it reads as automated, which is the usual
 * outcome for a Chromium inside a headless container, and there is no OAuth code
 * we could exchange for a Gemini web session: gemini.google.com only ever accepts
 * the cookies a real sign-in left behind. Those cookies are portable, so this
 * exports them from a profile that did sign in and writes them into another one:
 *
 *   npm run session:export                 # on the machine that signed in
 *   npm run session:import -- "<code>"     # in the container
 *
 * The code is base64 JSON behind a version prefix; import refuses anything that
 * is not a google.com cookie, so a pasted code cannot write cookies for other
 * sites into the profile.
 */

const CODE_PREFIX = 'gemini-bridge-session:1:';
const MAX_COOKIES = 300;

interface PortableCookie {
  name: string;
  value: string;
  domain: string;
  path: string;
  expires: number;
  httpOnly: boolean;
  secure: boolean;
  sameSite?: 'Strict' | 'Lax' | 'None';
}

interface CookieLike {
  name: string;
  value: string;
  domain: string;
  path?: string;
  expires?: number;
  httpOnly?: boolean;
  secure?: boolean;
  sameSite?: string;
}

function fail(message: string): never {
  console.error(message);
  process.exit(1);
}

function lastLine(text: string): string {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  return lines[lines.length - 1] ?? 'unknown error';
}

function toPortable(cookie: CookieLike): PortableCookie {
  const portable: PortableCookie = {
    name: cookie.name,
    value: cookie.value,
    domain: cookie.domain,
    path: cookie.path || '/',
    expires: Number.isFinite(cookie.expires) ? Number(cookie.expires) : -1,
    httpOnly: Boolean(cookie.httpOnly),
    secure: Boolean(cookie.secure),
  };
  if (cookie.sameSite === 'Strict' || cookie.sameSite === 'Lax' || cookie.sameSite === 'None') {
    portable.sameSite = cookie.sameSite;
  }
  return portable;
}

async function openProfile(): Promise<BrowserContext> {
  const args = ['--disable-blink-features=AutomationControlled', '--no-first-run', '--no-default-browser-check'];
  if (process.getuid?.() === 0) args.push('--no-sandbox');
  try {
    return await chromium.launchPersistentContext(config.profileDir, {
      headless: true,
      channel: config.chromeChannel,
      locale: config.locale,
      ignoreDefaultArgs: ['--enable-automation'],
      args,
    });
  } catch (error) {
    const message = (error as Error)?.message ?? String(error);
    if (/ProcessSingleton|profile.*in use|SingletonLock/i.test(message)) {
      fail(
        'The profile is already open in another browser. Stop the bridge server (or any login window), then run this again.',
      );
    }
    fail(`Could not open the profile at ${config.profileDir}: ${lastLine(message)}`);
  }
}

function wrap(code: string, width: number): string {
  const lines: string[] = [];
  for (let index = 0; index < code.length; index += width) lines.push(code.slice(index, index + width));
  return lines.join('\n');
}

async function exportSession(): Promise<void> {
  const context = await openProfile();
  try {
    const cookies = (await context.cookies()).filter((cookie) => GOOGLE_DOMAIN.test(cookie.domain));
    const session = cookies.filter((cookie) => SESSION_COOKIE.test(cookie.name));
    if (session.length === 0) {
      fail(
        `No Google session in ${config.profileDir}. Sign in first ("npm run login" on a machine with a display), then export.`,
      );
    }

    const code =
      CODE_PREFIX +
      Buffer.from(
        JSON.stringify({ v: 1, exported_at: new Date().toISOString(), source: config.profileDir, cookies: cookies.map(toPortable) }),
        'utf8',
      ).toString('base64url');

    const soonest = Math.min(...session.map((cookie) => cookie.expires).filter((value) => value > 0));
    console.log(`Session from ${config.profileDir}: ${cookies.length} google.com cookies, ${session.length} of them sign-in cookies.`);
    if (Number.isFinite(soonest) && soonest > 0) {
      console.log(`  sign-in cookies expire around ${new Date(soonest * 1_000).toISOString()}`);
    }
    console.log('\nSession code (line breaks are not part of it):\n');
    console.log('-----BEGIN GEMINI SESSION CODE-----');
    console.log(wrap(code, 96));
    console.log('-----END GEMINI SESSION CODE-----');
    console.log('\nOn the other machine:\n');
    console.log('  npm run session:import -- "<code above>"\n');
  } finally {
    await context.close().catch(() => undefined);
  }
}

function parseCode(raw: string): PortableCookie[] {
  const code = raw.replace(/\s+/g, '');
  if (!code) fail('Usage: npm run session:import -- "<code from session:export>"');
  if (!code.startsWith(CODE_PREFIX)) {
    fail('That is not a session code from "npm run session:export" (the version prefix is missing).');
  }

  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(code.slice(CODE_PREFIX.length), 'base64url').toString('utf8'));
  } catch {
    fail('The session code is not valid base64 JSON. Copy it again, in one piece.');
  }

  const cookies = (payload as { cookies?: unknown })?.cookies;
  if (!Array.isArray(cookies) || cookies.length === 0) fail('The session code contains no cookies.');
  if (cookies.length > MAX_COOKIES) fail(`The session code contains more than ${MAX_COOKIES} cookies; refusing it.`);

  return cookies.map((entry, index) => {
    const cookie = entry as CookieLike;
    if (!cookie || typeof cookie.name !== 'string' || typeof cookie.value !== 'string' || typeof cookie.domain !== 'string') {
      fail(`Cookie ${index + 1} in the session code is malformed.`);
    }
    // A pasted code must not be able to plant cookies for other sites.
    if (!GOOGLE_DOMAIN.test(cookie.domain)) {
      fail(`Cookie ${cookie.name} is for ${cookie.domain}, not google.com; refusing the whole code.`);
    }
    return toPortable(cookie);
  });
}

/** The imported cookies are only worth anything once Gemini actually accepts them. */
async function waitForSignedIn(page: Page): Promise<boolean> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    if (await isSignedIn(page)) return true;
    if (page.isClosed() || Date.now() > deadline) return false;
    await page.waitForTimeout(500);
  }
}

async function importSession(code: string): Promise<void> {
  const cookies = parseCode(code);
  const context = await openProfile();
  try {
    await context.addCookies(cookies);
    const page = context.pages()[0] ?? (await context.newPage());
    await page
      .goto(config.geminiUrl, { waitUntil: 'domcontentloaded', timeout: config.navigationTimeoutMs })
      .catch(() => undefined);

    if (!(await waitForSignedIn(page))) {
      console.error(
        `The cookies were written to ${config.profileDir}, but Gemini did not show its prompt box (browser on ${page.url()}).`,
      );
      console.error(
        'Either the code is stale, or Google wants verification for a session arriving from another address. ' +
          'Try a fresh export, or use "npm run login:remote".',
      );
      process.exitCode = 1;
      return;
    }

    console.log(`Session imported. ${config.profileDir} is signed in; start the bridge as usual.`);
  } finally {
    await context.close().catch(() => undefined);
  }
}

async function readStdin(): Promise<string> {
  if (process.stdin.isTTY) return '';
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString('utf8').trim();
}

const [command = '', ...rest] = process.argv.slice(2);

if (command === 'export') {
  await exportSession();
} else if (command === 'import') {
  const inline = rest.join(' ').trim();
  await importSession(inline || (await readStdin()));
} else {
  console.error('Usage: tsx src/session.ts export | import "<code>"');
  process.exit(2);
}
