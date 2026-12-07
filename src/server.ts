import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { BridgeError, GeminiBridge, type ChatRequest } from './gemini.js';
import { startHomeAssistantPusher } from './homeAssistant.js';
import { buildPrompt, buildTurnPrompt, estimateTokens, taskKind, type ChatMessage } from './prompt.js';
import { UsageStore } from './usage.js';
import type { AccountUsage } from './usagePage.js';

const bridge = new GeminiBridge();
const usage = new UsageStore(config.usageLog, config.usageMaxRecords);
await usage.load();

let accountCache: { at: number; value: AccountUsage } | undefined;

/** Cached account-wide reading; the scrape is a full page load, so don't repeat it per request. */
async function accountUsage(fresh: boolean): Promise<AccountUsage & { cached: boolean }> {
  if (!fresh && accountCache && Date.now() - accountCache.at < config.usageScrapeTtlMs) {
    return { ...accountCache.value, cached: true };
  }
  const snapshot = await bridge.scrapeUsage();
  accountCache = { at: Date.now(), value: snapshot };
  return { ...snapshot, cached: false };
}
const MAX_BODY_BYTES = 10 * 1024 * 1024;

function setCors(res: ServerResponse): void {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, X-Api-Key');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
}

function json(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function fail(res: ServerResponse, status: number, message: string, code: string, type = 'invalid_request_error'): void {
  if (res.writableEnded) return;
  json(res, status, { error: { message, type, code } });
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) throw new BridgeError('body_too_large', 'Request body is too large.', 413);
    chunks.push(chunk as Buffer);
  }
  if (size === 0) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function authorized(req: IncomingMessage): boolean {
  if (!config.apiKey) return true;
  const header = req.headers.authorization ?? '';
  const bearer = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  const apiKeyHeader = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : '';
  return bearer === config.apiKey || apiKeyHeader === config.apiKey;
}

function numberParam(url: URL, name: string, fallback: number): number {
  const raw = url.searchParams.get(name);
  if (!raw) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function sseWrite(res: ServerResponse, payload: unknown): void {
  if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

interface CompletionRequest {
  model?: string;
  messages?: ChatMessage[];
  stream?: boolean;
  metadata?: unknown;
}

function requestHeader(req: IncomingMessage, name: string): string | undefined {
  const value = req.headers[name];
  const raw = Array.isArray(value) ? value[0] : value;
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  return trimmed || undefined;
}

async function handleChatCompletions(req: IncomingMessage, res: ServerResponse): Promise<void> {
  let body: CompletionRequest;
  try {
    body = (await readJson(req)) as CompletionRequest;
  } catch (error) {
    if (error instanceof BridgeError) return fail(res, error.status, error.message, error.code);
    return fail(res, 400, `Invalid JSON body: ${(error as Error).message}`, 'invalid_json');
  }

  if (!Array.isArray(body.messages) || body.messages.length === 0) {
    return fail(res, 400, '"messages" must be a non-empty array.', 'invalid_messages');
  }

  const prompt = buildPrompt(body.messages);
  if (!prompt.trim()) return fail(res, 400, 'No text content found in "messages".', 'empty_prompt');

  // Open WebUI sends X-OpenWebUI-Chat-Id only with ENABLE_FORWARD_USER_INFO_HEADERS
  // on; without it (or without this client) every request gets a fresh Gemini chat,
  // which the bridge logs. Its own title/tag/follow-up calls always stay out of the
  // conversation chat.
  const task = taskKind(body.metadata, prompt);
  const conversationId = requestHeader(req, 'x-openwebui-chat-id') ?? requestHeader(req, 'x-conversation-id');
  const chat: ChatRequest = {
    prompt,
    turn: buildTurnPrompt(body.messages),
    conversationId: task ? undefined : conversationId,
    task,
  };

  const id = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  const model = typeof body.model === 'string' && body.model ? body.model : config.modelId;
  const stream = body.stream === true;

  const enqueuedAt = Date.now();
  let startedAt = 0;
  const markStart = (): void => {
    if (startedAt === 0) startedAt = Date.now();
  };
  // One usage record per bridge attempt, success or failure, for /usage/*.
  const track = (answer: string | undefined, error: unknown): void => {
    const now = Date.now();
    const promptTokens = estimateTokens(prompt);
    const completionTokens = answer ? estimateTokens(answer) : 0;
    usage.record({
      id,
      model,
      stream,
      ok: !error,
      queue_wait_ms: startedAt === 0 ? 0 : startedAt - enqueuedAt,
      duration_ms: now - (startedAt === 0 ? enqueuedAt : startedAt),
      prompt_chars: prompt.length,
      completion_chars: answer?.length ?? 0,
      prompt_tokens_est: promptTokens,
      completion_tokens_est: completionTokens,
      total_tokens_est: promptTokens + completionTokens,
      error_code: error instanceof BridgeError ? error.code : error ? 'internal_error' : undefined,
      error_message: error ? String((error as Error).message ?? error).slice(0, 240) : undefined,
    });
  };

  if (stream) {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.flushHeaders?.();

    const keepAlive = setInterval(() => {
      if (!res.writableEnded) res.write(': keep-alive\n\n');
    }, 15_000);

    const delta = (content: string) =>
      sseWrite(res, {
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: { content }, finish_reason: null }],
      });

    try {
      sseWrite(res, {
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
      });

      const answer = await bridge.send(chat, delta, markStart);
      track(answer, undefined);
      const tokens = estimateTokens(answer);

      sseWrite(res, {
        id,
        object: 'chat.completion.chunk',
        created,
        model,
        choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        usage: {
          prompt_tokens: estimateTokens(prompt),
          completion_tokens: tokens,
          total_tokens: estimateTokens(prompt) + tokens,
        },
      });
      if (!res.writableEnded) res.write('data: [DONE]\n\n');
    } catch (error) {
      track(undefined, error);
      if (error instanceof BridgeError) {
        sseWrite(res, { error: { message: error.message, type: 'bridge_error', code: error.code } });
      } else {
        sseWrite(res, { error: { message: (error as Error).message, type: 'server_error', code: 'internal_error' } });
      }
      console.error('[bridge] streaming request failed:', (error as Error).message);
    } finally {
      clearInterval(keepAlive);
      if (!res.writableEnded) res.end();
    }
    return;
  }

  try {
    const answer = await bridge.send(chat, undefined, markStart);
    track(answer, undefined);
    const completionTokens = estimateTokens(answer);
    const promptTokens = estimateTokens(prompt);
    json(res, 200, {
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [{ index: 0, message: { role: 'assistant', content: answer }, finish_reason: 'stop' }],
      usage: { prompt_tokens: promptTokens, completion_tokens: completionTokens, total_tokens: promptTokens + completionTokens },
    });
  } catch (error) {
    track(undefined, error);
    if (error instanceof BridgeError) return fail(res, error.status, error.message, error.code, 'bridge_error');
    console.error('[bridge] request failed:', error);
    fail(res, 500, (error as Error).message, 'internal_error', 'server_error');
  }
}

const server = createServer(async (req, res) => {
  const started = Date.now();
  setCors(res);

  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
  const route = `${req.method} ${url.pathname.replace(/\/+$/, '') || '/'}`;

  if (route !== 'GET /health' && !authorized(req)) {
    return fail(res, 401, 'Invalid API key.', 'invalid_api_key', 'authentication_error');
  }

  try {
    if (route === 'GET /health') {
      return json(res, 200, {
        status: 'ok',
        browser: bridge.launched ? 'running' : 'idle',
        queue: bridge.pending,
        model: config.modelId,
      });
    }

    if (route === 'GET /v1/models') {
      const ids = [...new Set([config.modelId, 'gemini-web'])];
      return json(res, 200, {
        object: 'list',
        data: ids.map((id) => ({ id, object: 'model', created: 0, owned_by: 'gemini-web' })),
      });
    }

    if (route === 'GET /usage/summary') {
      return json(res, 200, usage.summary(numberParam(url, 'days', 7)));
    }

    if (route === 'GET /usage/daily') {
      return json(res, 200, usage.daily(numberParam(url, 'days', 30)));
    }

    if (route === 'GET /usage/requests') {
      return json(res, 200, { object: 'list', data: usage.recent(numberParam(url, 'limit', 50)) });
    }

    if (route === 'GET /usage/account') {
      try {
        return json(res, 200, await accountUsage(url.searchParams.get('fresh') === '1'));
      } catch (error) {
        if (error instanceof BridgeError) return fail(res, error.status, error.message, error.code, 'bridge_error');
        throw error;
      }
    }

    if (route === 'POST /v1/chat/completions') {
      return await handleChatCompletions(req, res);
    }

    if (route === 'GET /') {
      return json(res, 200, {
        name: 'gemini-openai-bridge',
        endpoints: [
          'GET /health',
          'GET /v1/models',
          'POST /v1/chat/completions',
          'GET /usage/summary?days=7',
          'GET /usage/daily?days=30',
          'GET /usage/requests?limit=50',
          'GET /usage/account',
        ],
      });
    }

    fail(res, 404, `Unknown route: ${route}`, 'not_found');
  } catch (error) {
    console.error('[server] unhandled error:', error);
    if (!res.writableEnded) fail(res, 500, (error as Error).message, 'internal_error', 'server_error');
  } finally {
    if (route.startsWith('POST')) {
      console.log(`${route} ${res.statusCode} ${Date.now() - started}ms`);
    }
  }
});

const homeAssistant =
  config.haUrl && config.haToken
    ? startHomeAssistantPusher({
        url: config.haUrl,
        token: config.haToken,
        prefix: config.haEntityPrefix,
        intervalMs: config.haIntervalMs,
        usage: () => accountUsage(false),
      })
    : undefined;

if (config.haUrl && !config.haToken) {
  console.warn('[home-assistant] HA_URL is set but HA_TOKEN is empty; usage is not being pushed.');
}

server.listen(config.port, config.host, () => {
  console.log(`gemini-openai-bridge listening on http://${config.host}:${config.port}`);
  console.log(`  model:   ${config.modelId}`);
  console.log(`  profile: ${config.profileDir}`);
  console.log(`  auth:    ${config.apiKey ? 'bearer token required' : 'disabled'}`);
  if (homeAssistant) {
    console.log(`  home assistant: ${config.haUrl} every ${Math.round(config.haIntervalMs / 1_000)}s`);
  }
});

async function shutdown(signal: string): Promise<void> {
  console.log(`\n${signal} received, shutting down.`);
  homeAssistant?.stop();
  server.close();
  await bridge.close();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
