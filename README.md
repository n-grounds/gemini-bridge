# gemini-openai-bridge

OpenAI-compatible HTTP API that answers through the **Gemini web app** in a real
browser session. No API key, no Gemini API quota: the bridge drives
`gemini.google.com` with Playwright in a persistent Chrome profile, so your one
Google login is stored on disk and reused for every request.

```
OpenAI client ──/v1/chat/completions──▶ this server ──Playwright──▶ gemini.google.com
```

## Setup

```bash
npm install
npx playwright install --with-deps chromium   # --with-deps needs root on a fresh Linux box
```

Sign in once, in a visible window:

```bash
npm run login
```

That writes the Google session to `.gemini-profile/`. On a headless server, run
it where you have a display (or `xvfb-run -a npm run login` with a VNC/RDP view)
and copy the `.gemini-profile` directory over. On Linux servers that Google's
"browser not secure" check blocks, install Google Chrome and set
`CHROME_CHANNEL=chrome` in `.env`.

## Run

```bash
cp .env.example .env
npm start            # http://127.0.0.1:8787
npm run dev          # same, with reload
```

Stop the server before running `npm run login` again: Chromium locks the profile
to a single process.

## Use it

```bash
curl -s http://127.0.0.1:8787/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"gemini-web","messages":[{"role":"user","content":"Explain WebSockets in two sentences."}]}'
```

Streaming works the same way with `"stream": true` (server-sent events). Any
OpenAI SDK or client that lets you set a base URL works:

```python
from openai import OpenAI
client = OpenAI(base_url="http://127.0.0.1:8787/v1", api_key="unused")
print(client.chat.completions.create(
    model="gemini-web",
    messages=[{"role": "user", "content": "hi"}],
).choices[0].message.content)
```

Endpoints: `POST /v1/chat/completions`, `GET /v1/models`, `GET /health`.

## How it maps onto the web app

- Each request opens a fresh Gemini chat, flattens the whole `messages` array
  into one prompt (`system` first, then `User:` / `Assistant:` turns), types it
  into the composer and submits it.
- The answer is scraped from the last response element, converted to Markdown,
  and streamed as deltas while Gemini is still generating (the text is diffed
  roughly every 150 ms). Completion is detected by the response text settling
  and the "stop generating" control disappearing.
- Requests are serialized: one browser tab, one prompt at a time. Additional
  callers wait in a queue (`GET /health` reports the depth).
- Anything Gemini refuses or errors on surfaces as an OpenAI-style error object
  (`not_signed_in`, `rate_limited`, `captcha_required`, `timeout`, `ui_not_found`).

## Environment

See `.env.example`. The important ones: `API_KEY` (optional bearer token),
`HEADLESS`, `CHROME_CHANNEL`, `PROFILE_DIR`, `REQUEST_TIMEOUT_MS`,
`RESPONSE_SETTLE_MS`.

## Limitations

- This automates a consumer web UI, not an official API. It will break when
  Google changes the page, and Google's Terms of Service don't cover this kind
  of use — the account could be rate limited or suspended. Keep it private.
- One request at a time, no true token counts (usage numbers are character
  estimates), no tool/function calling, no image or file input.
- The bridge keeps a single conversation-free model selection: whatever you
  picked last in the Gemini UI is what answers.
