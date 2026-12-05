import { chromium } from 'playwright';
import process from 'node:process';
import { config } from './config.js';

const EDITOR =
  'rich-textarea div[contenteditable="true"], div.ql-editor[contenteditable="true"], div[contenteditable="true"][role="textbox"]';

/**
 * Opens a visible browser with the bot's profile so the Google account can be
 * signed in once. Everything the session needs lives in PROFILE_DIR afterwards.
 * Stop the server while running this: Chromium locks the profile to one process.
 */
const context = await chromium.launchPersistentContext(config.profileDir, {
  headless: false,
  channel: config.chromeChannel,
  viewport: { width: 1280, height: 900 },
  locale: config.locale,
  ignoreDefaultArgs: ['--enable-automation'],
  args: ['--disable-blink-features=AutomationControlled', '--no-first-run', '--no-default-browser-check'],
});

const page = context.pages()[0] ?? (await context.newPage());
await page.goto(config.geminiUrl, { waitUntil: 'domcontentloaded' });

console.log(`Profile: ${config.profileDir}`);
console.log('Sign in to your Google account in the opened window.');
console.log('Waiting for the Gemini prompt box...');

try {
  await page.waitForSelector(EDITOR, { state: 'visible', timeout: 0 });
  console.log('Signed in and the prompt box is available. Saving the profile.');
  await page.waitForTimeout(2_000);
} catch (error) {
  console.error(`Login did not complete: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await context.close();
}
