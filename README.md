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

That writes the Google session to `.gemini-profile/`. On Linux servers that
Google's "browser not secure" check blocks, install Google Chrome and set
`CHROME_CHANNEL=chrome` in `.env`.

### Signing in on a headless server or in Docker

A Google session only exists inside the browser that completed the sign-in, so
there is no token or callback to carry over from your laptop. Instead the browser
runs in the container and you drive it from your own browser:

```bash
npm run login:remote
```

It prints a URL like `http://localhost:8788/s/<token>/`. Open it, and you get a
live view of the container's Chromium: clicking and typing there is a real
sign-in in that browser. Once you have opened the page and the Gemini prompt box
is there with a real Google session behind it, the command saves the profile and
exits 0, so the server can start with the session in place. Keep the tab open
until it says the profile is saved.

It deliberately does nothing until the page has been opened, and it does not
trust the prompt box on its own: a signed-out profile briefly shows Gemini's app
shell before the redirect to Google, so the check also wants Google's session
cookies and no visible "Sign in" link.

- Publish `LOGIN_PORT` (8788) from the container, or set `LOGIN_PUBLIC_URL` to the
  address you actually reach (proxy, LAN IP, tunnel) — the printed URL otherwise
  says `localhost`.
- The token in the path is the only thing protecting that page. Treat the URL as
  a password; the command is meant to be run for a few minutes at a time.
- Stop the bridge server first: Chromium locks `.gemini-profile/` to a single
  process. The server picks the session up the next time it launches a browser.
- If Google answers with "this browser or app may not be secure", it has decided
  the browser is automation-controlled. `login:remote` already starts Chrome
  itself, with an explicit loopback debugging port instead of Playwright's
  automation pipe, and on a real window when you give it one: that combination is
  what Google accepts most often, so try
  `xvfb-run -a env HEADLESS=0 npm run login:remote`. Set
  `CHROME_PATH=/usr/bin/google-chrome` to use Google Chrome instead of Playwright's
  Chromium, and `LOGIN_LAUNCH=playwright` to go back to the old launch (which is
  also the automatic fallback when the standalone browser cannot start at all,
  with the reason logged).

### Moving a signed-in session to another machine

There is no code to paste back for a Gemini sign-in: Google's device-code flow is
limited to approved apps, and OAuth tokens (what Antigravity's sign-in gives you)
are for those apps' own APIs — `gemini.google.com` only accepts the cookies a real
sign-in left in that browser. Those cookies are portable, so carry the session
over instead of re-creating it:

```bash
# on a machine where the sign-in works (a laptop, with npm run login)
npm run session:export
# -> prints one long code

# in the container
npm run session:import -- "<code>"
```

`session:export` reads the google.com cookies out of `PROFILE_DIR` and prints them
as a single base64 code; `session:import` writes them into this profile and then
loads Gemini to prove the session works, exiting non-zero if the prompt box does
not appear. Import refuses anything that is not a `google.com` cookie, and stops
if the profile is already open — the bridge server holds it, so stop the server
first. Both commands are also happy to read the code from stdin.

The code is a credential: it signs in as that account until the Google session
expires, so treat it like a password and export a fresh one when it stops working.
Copying `.gemini-profile` between machines works too, but cookies there can be tied
to the local keyring, which is why moving the cookies themselves is the safer
route.

## Run

```bash
cp .env.example .env
npm start            # http://127.0.0.1:8787
npm run dev          # same, with reload
```

Stop the server before running `npm run login` or `npm run login:remote` again:
Chromium locks the profile to a single process.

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

Endpoints: `POST /v1/chat/completions`, `GET /v1/models`, `GET /health`, plus the
usage API below.

### One Gemini chat per conversation (Open WebUI)

Out of the box every request is its own Gemini chat. If you put
[Open WebUI](https://openwebui.com) in front of the bridge it can tell it which
conversation a request belongs to, and the bridge then keeps **one Gemini chat
per conversation** so Gemini's own context carries over between turns instead of
the whole history being re-sent every time:

```bash
# in Open WebUI's environment, then restart Open WebUI
ENABLE_FORWARD_USER_INFO_HEADERS=true
```

That makes Open WebUI send `X-OpenWebUI-Chat-Id` with each completion request
(`X-Conversation-Id` works too, for your own clients). The bridge opens a Gemini
chat for that id on the first turn, appends only the new turn after that, and
says so in the log:

```
[chat] conversation 4f0c8a1e…: started Gemini chat https://gemini.google.com/app/8a1c…
[chat] conversation 4f0c8a1e…: appended to Gemini chat https://gemini.google.com/app/8a1c…
```

It always degrades to a fresh chat per request, and logs which case it took:

```
[chat] request without a conversation id: using a fresh Gemini chat
[chat] Open WebUI "title_generation" call: using a fresh Gemini chat
[chat] conversation 4f0c8a1e…: could not reuse its Gemini chat (Could not find the Gemini prompt box…); falling back to a fresh one
```

- The fallback keeps the API contract: whenever a fresh Gemini chat is started,
  the whole `messages` array is flattened into the prompt, so losing or
  abandoning a chat still gives a correct answer for that request.
- Open WebUI's background calls (chat title, tags, follow-up questions) are
  detected — `metadata.task`, or the `### Task:` / `### Guidelines:` prompt
  template — and kept out of the conversation chat, so they never show up in the
  thread you are reading. Turning them off in Open WebUI is still cleaner: every
  one of them is a request the bridge has to send to Gemini.
- Chats live in memory, at most `MAX_CONVERSATIONS` (6 by default); the least
  recently used one is closed, with a log line. A restart starts conversations
  fresh, and so does a chat the bridge decides it cannot reuse.
- Editing, deleting or regenerating an earlier message in Open WebUI does not
  change the Gemini chat behind it. Start a new Open WebUI conversation when you
  need Gemini to forget.

## Monitoring usage

Every request the bridge handles is recorded — timestamp, model, latency, queue
wait, characters, estimated tokens, success or error code — into an append-only
JSONL file with an in-memory window capped by `USAGE_MAX_RECORDS`. The data is
served on its own paths, outside `/v1`, so OpenAI clients never see them:

```bash
curl -s 'http://127.0.0.1:8787/usage/summary?days=7'    # totals, success rate, latency, top errors
curl -s 'http://127.0.0.1:8787/usage/daily?days=30'    # one bucket per UTC day, zero-filled
curl -s 'http://127.0.0.1:8787/usage/requests?limit=50' # most recent records, newest first
```

`API_KEY` covers these routes too when auth is enabled. Everything above is
bridge-side: `*_tokens_est` is characters / 4 and the counts describe what this
server sent. Failures are recorded as well, which is how you tell `rate_limited`
(Gemini declining you) apart from `timeout` or `not_signed_in`.

The log lives at `data/usage.jsonl` (`USAGE_LOG` overrides the path) and
survives restarts.

### Account-wide limits

`GET /usage/account` loads `gemini.google.com/usage` in the same signed-in tab
and returns the meters Google shows there — the current session (refreshes every
5 hours) and the weekly cap, each with `percent_used` and `reset` — so it covers
manual use of the app too, not only calls through this bridge. Readings are
cached for `USAGE_SCRAPE_TTL_MS` (60s); `?fresh=1` forces a reload.

```bash
curl -s 'http://127.0.0.1:8787/usage/account'
```

Nothing here depends on Google's hashed CSS classes: the page's visible text and
any ARIA progress bars are what get read, and `raw_text` comes back every time
with `parsed` saying whether percentages were found — if `parsed` is false, the
raw text is the thing to look at. There is still no official API behind this; it
is a scrape of the page you would open by hand.

### Home Assistant

The bridge can push those meters into Home Assistant, where they work as gauges
and as triggers for automations:

```bash
HA_URL=http://homeassistant.local:8123
HA_TOKEN=...   # HA profile -> Security -> Long-lived access tokens -> Create token
```

Every `HA_INTERVAL_MS` (5 minutes by default) it takes a reading through the same
cache as `/usage/account` and writes one state per meter that has a percentage:

| entity | state | attributes |
| --- | --- | --- |
| `sensor.gemini_bridge_current_session` | percent used | `friendly_name`, `unit_of_measurement`, `reset`, `plan`, `scraped_at`, `source` |
| `sensor.gemini_bridge_weekly_limit` | percent used | same |

Entity ids come from the labels Google puts on the page, lowercased and
underscored, with `HA_ENTITY_PREFIX` in front (`gemini_bridge` by default), so
they stay the same as long as Google keeps the wording. The first push happens
about ten seconds after the bridge starts, then once per interval; a restart of
Home Assistant is harmless because the next push recreates the states.

A gauge card:

```yaml
type: gauge
entity: sensor.gemini_bridge_current_session
name: Gemini session
min: 0
max: 100
severity:
  green: 0
  yellow: 60
  red: 85
```

And an automation that fires when the session meter climbs:

```yaml
automation:
  - alias: Gemini session usage high
    triggers:
      - trigger: numeric_state
        entity_id: sensor.gemini_bridge_current_session
        above: 85
    actions:
      - action: notify.notify
        data:
          message: Gemini session usage is above 85%.
```

These are states written through the REST API, not registry entities: there is
no device or entity registry entry, so they do not come back by themselves after
a restart of Home Assistant until the next push, and long-term statistics are
not generated for them. History is recorded like any other state while Home
Assistant runs, which is what the built-in graphs use.

## How it maps onto the web app

- A request that belongs to a known conversation appends its newest turn to that
  conversation's Gemini chat (see above). Every other request opens a fresh
  Gemini chat and flattens the whole `messages` array into one prompt (`system`
  first, then `User:` / `Assistant:` turns). Either way the prompt is typed into
  the composer and submitted.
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
`RESPONSE_SETTLE_MS`, `MAX_CONVERSATIONS`.

## Limitations

- This automates a consumer web UI, not an official API. It will break when
  Google changes the page, and Google's Terms of Service don't cover this kind
  of use — the account could be rate limited or suspended. Keep it private.
- One request at a time, no true token counts (usage numbers are character
  estimates), no tool/function calling, no image or file input.
- The bridge keeps a single conversation-free model selection: whatever you
  picked last in the Gemini UI is what answers.
