/**
 * Gemini's web UI class names are not a public API, so selectors live in as few
 * places as possible. The composer is the signal for "signed in and usable", and
 * both login commands, the bridge and the session tools depend on it.
 */
export const EDITOR =
  'rich-textarea div[contenteditable="true"], div.ql-editor[contenteditable="true"], div[contenteditable="true"][role="textbox"]';

/** A visible "Sign in" link means the session is not usable, whatever the composer does. */
export const SIGN_IN_LINK =
  'a[href*="accounts.google.com/ServiceLogin"], a[href*="accounts.google.com/signin"], a:has-text("Sign in")';

/** The cookies Google only stores once a browser has really signed in. */
export const SESSION_COOKIE = /^(__Secure-1PSID|__Secure-3PSID|SID|HSID|SSID|APISID|SAPISID)$/;

/** True for a cookie domain that belongs to Google (.google.com, accounts.google.com). */
export const GOOGLE_DOMAIN = /(^|\.)google\.com$/;
