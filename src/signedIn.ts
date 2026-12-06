import type { Page } from 'playwright';
import { config } from './config.js';
import { EDITOR, GOOGLE_DOMAIN, SESSION_COOKIE, SIGN_IN_LINK } from './ui.js';

/**
 * What "signed in" means for every command that drives the browser.
 *
 * The composer alone is not enough: a signed-out profile still gets Gemini's app
 * shell, which paints the prompt box for a moment before it redirects to Google.
 * Watching only the composer made both login commands announce success about a
 * second after they started. So this also wants the configured Gemini host,
 * Google's session cookies and no visible "Sign in" link — a signed-out browser
 * cannot have all of those at once.
 */

const geminiHost = (() => {
  try {
    return new URL(config.geminiUrl).hostname;
  } catch {
    return 'gemini.google.com';
  }
})();

/** Google only stores these once this browser has really signed in. */
export async function hasGoogleSession(page: Page): Promise<boolean> {
  const cookies = await page.context().cookies().catch(() => []);
  return cookies.some((cookie) => GOOGLE_DOMAIN.test(cookie.domain) && SESSION_COOKIE.test(cookie.name));
}

export async function isSignedIn(page: Page): Promise<boolean> {
  if (page.isClosed()) return false;
  try {
    if (new URL(page.url()).hostname !== geminiHost) return false;
  } catch {
    return false;
  }
  if (await page.locator(SIGN_IN_LINK).first().isVisible().catch(() => false)) return false;
  if (!(await hasGoogleSession(page))) return false;
  return page
    .locator(EDITOR)
    .first()
    .isVisible()
    .catch(() => false);
}
