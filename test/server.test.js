// node:test suite for the dsh-local-delegate plugin.
// A local node:http stub stands in for LM Studio on an ephemeral port, so the
// suite never needs a real model.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { apply } from '../index.js';

// Collect the registered tools through the same ctx surface DSH provides.
const tools = new Map();
apply({ tools: { register: (definition) => tools.set(definition.name, definition) } });

const localStatus = tools.get('local_status');
const delegate = tools.get('delegate_to_local');

assert.ok(localStatus, 'local_status tool must be registered');
assert.ok(delegate, 'delegate_to_local tool must be registered');

const MODELS = ['stub-a', 'stub-b', 'stub-c'];
let server;
let port;
const state = {
  mode: 'up',
  hits: { models: 0, chat: 0 },
  lastBody: null,
  timers: [],
};

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-local-delegate-'));
let configSeq = 0;

function sendJson(res, status, body) {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

function writeConfig(overrides = {}) {
  const config = {
    endpoints: [{ name: 'local-ru', baseUrl: `http://127.0.0.1:${port}/v1`, model: 'stub-model' }],
    default: 'local-ru',
    limits: { maxInputChars: 8000, maxOutputTokens: 200, timeoutMs: 90000 },
    promptTemplate: 'Выполни ровно одну задачу: {{task}}. Не более {{maxTokens}} токенов.',
    policy: { allowed: ['summarize'], forbidden: [] },
    ...overrides,
  };
  configSeq += 1;
  const file = path.join(tmpDir, `config-${configSeq}.json`);
  fs.writeFileSync(file, JSON.stringify(config, null, 2));
  process.env.DSH_LOCAL_MODELS_CONFIG = file;
  return file;
}

function reset(mode = 'up') {
  state.mode = mode;
  state.hits = { models: 0, chat: 0 };
  state.lastBody = null;
}

before(async () => {
  server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');

    if (req.method === 'GET' && url.pathname === '/v1/models') {
      state.hits.models += 1;
      if (state.mode === 'down') {
        sendJson(res, 503, { error: 'endpoint disabled' });
        return;
      }
      sendJson(res, 200, { data: MODELS.map((id) => ({ id, object: 'model' })) });
      return;
    }

    if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
      state.hits.chat += 1;
      let raw = '';
      req.on('data', (chunk) => { raw += chunk; });
      req.on('end', () => {
        const body = JSON.parse(raw || '{}');
        state.lastBody = body;
        if (state.mode === 'fail') {
          sendJson(res, 500, { error: 'internal error' });
          return;
        }
        if (state.mode === 'slow') {
          // Never answer before the client's own timeout fires.
          const timer = setTimeout(() => {
            if (!res.destroyed && !res.writableEnded) {
              sendJson(res, 200, { choices: [{ message: { content: 'слишком поздно' } }] });
            }
          }, 5000);
          timer.unref?.();
          state.timers.push(timer);
          return;
        }
        if (state.mode === 'drift') {
          sendJson(res, 200, {
            model: 'vikhr-gemma-2b-instruct',
            choices: [{ message: { role: 'assistant', content: 'Вот перевод: hello world' } }],
          });
          return;
        }
        sendJson(res, 200, {
          model: body.model || 'stub-model',
          choices: [{ message: { role: 'assistant', content: 'СЖАТО: короткий текст' } }],
          usage: { completion_tokens: 12 },
        });
      });
      return;
    }

    sendJson(res, 404, { error: 'not found' });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = server.address().port;
});

after(async () => {
  for (const timer of state.timers) clearTimeout(timer);
  server.closeAllConnections?.();
  await new Promise((resolve) => server.close(resolve));
  delete process.env.DSH_LOCAL_MODELS_CONFIG;
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

test('T1 local_status: reports an up endpoint with its model count', async () => {
  reset('up');
  writeConfig();

  const text = await localStatus.execute({});

  assert.equal(typeof text, 'string');
  assert.match(text, /^local-ru up 3 \d+ms$/m);
  assert.equal(state.hits.models, 1);

  // Acceptance 4: the tool still returns text when every endpoint is down.
  reset('down');
  writeConfig();
  const downText = await localStatus.execute({});
  assert.match(downText, /^local-ru down 0 \d+ms$/m);
});

test('T2 delegate_to_local: OK line and the model content', async () => {
  reset('up');
  writeConfig();

  const text = await delegate.execute({ task: 'Сожми в три пункта: задачи в дереве.' });

  assert.match(text, /^OK stub-model local-ru \d+ms\n\nСЖАТО: короткий текст$/);
  assert.equal(state.hits.chat, 1);
  assert.equal(state.hits.models, 0);
  // The prompt template was rendered and the request parameters applied.
  assert.match(state.lastBody.messages[0].content, /Сожми в три пункта/);
  assert.match(state.lastBody.messages[0].content, /Не более 200 токенов/);
  assert.equal(state.lastBody.temperature, 0.2);
  assert.equal(state.lastBody.max_tokens, 200);
});

test('T3 delegate_to_local: oversized task fails without an HTTP request', async () => {
  reset('up');
  writeConfig({ limits: { maxInputChars: 20, maxOutputTokens: 50, timeoutMs: 90000 } });

  const text = await delegate.execute({ task: 'x'.repeat(21) });

  assert.equal(text, 'ERROR: task too large (21 > 20). Split it.');
  assert.equal(state.hits.chat, 0);
  assert.equal(state.hits.models, 0);
});

test('T4 delegate_to_local: HTTP 500 is reported once, with no retry', async () => {
  reset('fail');
  writeConfig();

  const text = await delegate.execute({ task: 'Переведи на английский: привет' });

  assert.equal(text, 'ERROR: local-ru unavailable (HTTP 500). Do not retry.');
  assert.equal(state.hits.chat, 1);
});

test('T5 delegate_to_local: a silent endpoint is aborted at the limit', async () => {
  reset('slow');
  writeConfig({ limits: { maxInputChars: 8000, maxOutputTokens: 200, timeoutMs: 150 } });

  const startedAt = Date.now();
  const text = await delegate.execute({ task: 'Сожми текст: один два три' });
  const elapsedMs = Date.now() - startedAt;

  assert.match(text, /^ERROR: local-ru unavailable \(timeout after 150ms\)\. Do not retry\.$/);
  assert.ok(elapsedMs < 2000, `delegate_to_local must abort quickly, took ${elapsedMs}ms`);
  assert.equal(state.hits.chat, 1);
});

test('T6 delegate_to_local: file mutation is refused before any HTTP call', async () => {
  reset('up');
  writeConfig();

  const text = await delegate.execute({ task: 'Создай файл lib/auth.dart и запиши туда функцию входа.' });

  assert.match(text, /^REFUSED: delegation is text transformation only \(write code to disk\)\. Do it yourself\.$/);
  assert.equal(state.hits.chat, 0);
  assert.equal(state.hits.models, 0);
});

test('T7 delegate_to_local: a translation preamble is flagged as drift', async () => {
  reset('drift');
  writeConfig();

  const text = await delegate.execute({ task: 'Перескажи: погода хорошая' });

  assert.match(
    text,
    /^DRIFT: model did not follow the task \(Вот перевод: hello world\)\. Retry with a more explicit prompt or do it yourself\.$/,
  );
  assert.equal(state.hits.chat, 1);
});
