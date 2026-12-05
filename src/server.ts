import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { randomUUID } from 'node:crypto';
import { config } from './config.js';
import { BridgeError, GeminiBridge } from './gemini.js';
import { buildPrompt, estimateTokens, type ChatMessage } from './prompt.js';

const bridge = new GeminiBridge();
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

function sseWrite(res: ServerResponse, payload: unknown): void {
  if (!res.writableEnded) res.write(`data: ${JSON.stringify(payload)}\n\n`);
}

interface CompletionRequest {
  model?: string;
  messages?: ChatMessage[];
  stream?: boolean;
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

  const id = `chatcmpl-${randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const created = Math.floor(Date.now() / 1000);
  const model = typeof body.model === 'string' && body.model ? body.model : config.modelId;

  if (body.stream === true) {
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

      const answer = await bridge.send(prompt, delta);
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
    const answer = await bridge.send(prompt);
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

    if (route === 'POST /v1/chat/completions') {
      return await handleChatCompletions(req, res);
    }

    if (route === 'GET /') {
      return json(res, 200, {
        name: 'gemini-openai-bridge',
        endpoints: ['GET /health', 'GET /v1/models', 'POST /v1/chat/completions'],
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

server.listen(config.port, config.host, () => {
  console.log(`gemini-openai-bridge listening on http://${config.host}:${config.port}`);
  console.log(`  model:   ${config.modelId}`);
  console.log(`  profile: ${config.profileDir}`);
  console.log(`  auth:    ${config.apiKey ? 'bearer token required' : 'disabled'}`);
});

async function shutdown(signal: string): Promise<void> {
  console.log(`\n${signal} received, shutting down.`);
  server.close();
  await bridge.close();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
