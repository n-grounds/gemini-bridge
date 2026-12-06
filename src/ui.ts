/**
 * Gemini's web UI class names are not a public API, so selectors live in as few
 * places as possible. The composer is the signal for "signed in and usable", and
 * both login commands and the bridge itself depend on it.
 */
export const EDITOR =
  'rich-textarea div[contenteditable="true"], div.ql-editor[contenteditable="true"], div[contenteditable="true"][role="textbox"]';
