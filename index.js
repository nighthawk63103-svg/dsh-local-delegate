// dsh-local-delegate — route small, text-only transformations to a local
// local Ollama model, so the cloud model keeps its context for real work.
//
// Zero external dependencies: Node.js >= 22 built-ins and the global fetch.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Resolve paths from this module, never from a raw Windows string.
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const CONFIG_NAME = 'local-models.json';
// Tests and unusual installs point at an explicit config instead of relying on
// the directory walk below.
const CONFIG_ENV = 'DSH_LOCAL_MODELS_CONFIG';
const STATUS_TIMEOUT_MS = 3000;

const DEFAULT_LIMITS = Object.freeze({
  maxInputChars: 8000,
  maxOutputTokens: 200,
  timeoutMs: 90000,
});

const DEFAULT_PROMPT_TEMPLATE =
  'Do exactly one task: {{task}}. Answer with the result only, no preamble, no ' +
  'explanations. At most {{maxTokens}} tokens.';

const DEFAULT_POLICY = Object.freeze({
  allowed: ['summarize', 'rewrite', 'extract', 'translate', 'classify'],
  forbidden: [
    'write code to disk',
    'run commands',
    'read local files',
    'plan architecture',
    'generate full files',
  ],
});

// Assistant preambles the small local models produce when they ignore the
// instruction to answer with the result only.
const DRIFT_PREFIXES = Object.freeze([
  'Вот перевод',
  'Перевод на',
  'Вот ',
  'Конечно',
  'Кратко',
  'Итог',
  'Пересказ',
  'Here is',
  'It seems',
  'Sure,',
  'I can translate',
  'Summary',
  'Translation',
  'As an AI',
]);

// Every tool returns a canonical string; the renderer maps it to model-facing
// text. Same shape the other local bundles use.
const textOutput = {
  schema: { type: 'string' },
  render: (_args, value) => [{
    type: 'text',
    text: typeof value === 'string' ? value : JSON.stringify(value, null, 2),
  }],
};

// ---------------------------------------------------------------------------
// Config
// ---------------------------------------------------------------------------

function toPositiveInt(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : fallback;
}

// Walk upwards from the plugin directory, then from the working directory, so
// the config is found whether the plugin runs from plugins/<name> or from a
// profile's node_modules with the project as cwd.
function findConfigFile() {
  const explicit = (process.env[CONFIG_ENV] || '').trim();
  if (explicit) return path.resolve(explicit);

  for (const start of [__dirname, process.cwd()]) {
    let current = path.resolve(start);
    for (;;) {
      const candidate = path.join(current, CONFIG_NAME);
      try {
        if (fs.statSync(candidate).isFile()) return candidate;
      } catch {
        // Not here; keep walking up.
      }
      const parent = path.dirname(current);
      if (parent === current) break;
      current = parent;
    }
  }

  // Last resort: the config location documented for DSH deployments. A plugin
  // loaded from a profile's node_modules may sit far away from any project tree,
  // so neither __dirname nor cwd has the file above it.
  const home = (process.env.HOME || '').trim();
  if (home) {
    const candidate = path.join(home, 'ai', CONFIG_NAME);
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // Still missing; report the error below.
    }
  }
  return null;
}

function endpointName(entry, index) {
  const name = typeof entry.name === 'string' ? entry.name.trim() : '';
  if (name) return name;
  try {
    return new URL(entry.baseUrl).host;
  } catch {
    return `endpoint-${index + 1}`;
  }
}

function normalizeConfig(parsed) {
  const source = parsed && typeof parsed === 'object' ? parsed : {};
  const rawLimits = source.limits && typeof source.limits === 'object' ? source.limits : {};
  const limits = {
    maxInputChars: toPositiveInt(rawLimits.maxInputChars, DEFAULT_LIMITS.maxInputChars),
    maxOutputTokens: toPositiveInt(rawLimits.maxOutputTokens, DEFAULT_LIMITS.maxOutputTokens),
    timeoutMs: toPositiveInt(rawLimits.timeoutMs, DEFAULT_LIMITS.timeoutMs),
  };

  // Each endpoint may override any limit; anything omitted is inherited from the
  // global block above, so a config can stay short.
  const endpoints = (Array.isArray(source.endpoints) ? source.endpoints : [])
    .map((entry, index) => {
      if (!entry || typeof entry !== 'object') return null;
      const baseUrl = typeof entry.baseUrl === 'string' ? entry.baseUrl.trim() : '';
      if (!baseUrl) return null;
      const rawEndpointLimits = entry.limits && typeof entry.limits === 'object' ? entry.limits : {};
      return {
        name: endpointName(entry, index),
        baseUrl: baseUrl.replace(/\/+$/, ''),
        model: typeof entry.model === 'string' ? entry.model.trim() : '',
        limits: {
          maxInputChars: toPositiveInt(rawEndpointLimits.maxInputChars, limits.maxInputChars),
          maxOutputTokens: toPositiveInt(rawEndpointLimits.maxOutputTokens, limits.maxOutputTokens),
          timeoutMs: toPositiveInt(rawEndpointLimits.timeoutMs, limits.timeoutMs),
        },
      };
    })
    .filter(Boolean);

  const promptTemplate = typeof source.promptTemplate === 'string' && source.promptTemplate.trim()
    ? source.promptTemplate
    : DEFAULT_PROMPT_TEMPLATE;

  const rawPolicy = source.policy && typeof source.policy === 'object' ? source.policy : {};
  const lists = (value) => (Array.isArray(value)
    ? value.filter((item) => typeof item === 'string' && item.trim()).map((item) => item.trim())
    : []);
  const policy = {
    allowed: lists(rawPolicy.allowed).length > 0 ? lists(rawPolicy.allowed) : [...DEFAULT_POLICY.allowed],
    forbidden: lists(rawPolicy.forbidden).length > 0 ? lists(rawPolicy.forbidden) : [...DEFAULT_POLICY.forbidden],
  };

  const defaultName = typeof source.default === 'string' ? source.default.trim() : '';
  const known = new Set(endpoints.map((entry) => entry.name));
  const fallbackDefault = endpoints.length > 0 ? endpoints[0].name : '';

  return {
    endpoints,
    default: known.has(defaultName) ? defaultName : fallbackDefault,
    limits,
    promptTemplate,
    policy,
  };
}

function loadConfig() {
  const file = findConfigFile();
  if (!file) {
    return { config: null, file: null, error: `no ${CONFIG_NAME} found (set ${CONFIG_ENV})` };
  }
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (error) {
    return { config: null, file, error: `cannot read ${CONFIG_NAME}: ${error.message}` };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    return { config: null, file, error: `invalid JSON in ${CONFIG_NAME}: ${error.message}` };
  }
  return { config: normalizeConfig(parsed), file, error: null };
}

// ---------------------------------------------------------------------------
// Policy: delegation is text transformation only
// ---------------------------------------------------------------------------

// First matching rule wins; its reason is reported verbatim to the caller so
// the cloud model knows which part of the request is out of scope locally.
const POLICY_RULES = Object.freeze([
  {
    reason: 'write code to disk',
    patterns: [
      // Verb + the words "file/directory/folder". File extensions are deliberately
      // absent: a filename like "cordis.patch.yml" contains the verb "patch" and
      // used to get every harmless description task refused.
      /\b(?:write|save|create|modify|edit|delete|overwrite|patch|add|insert|update|replace)\b\s+(?:the\s+|a\s+|an\s+|new\s+|this\s+|some\s+)?(?:files?|director(?:y|ies)|folders?)\b/i,
      /\b(?:write|save|create|modify|edit|delete|overwrite|patch|add|insert|update|replace)\b[^.!?;\n]{0,80}?(?:to disk|on disk|source code)\b/i,
      // A path-like argument after the verb ("create ./lib/x.dart").
      /\b(?:write|save|create|modify|edit|delete|overwrite|patch)\b\s+(?:to\s+)?(?:\.{0,2}\/|~\/|\/|[a-z]:\\)\S*/i,
      /(?:созда|запиш|сохран|измен|удал|переимен|допиш|добав|встав|обнов|замен|прав)\p{L}*[^.!?;\n]{0,80}?(?:файл\p{L}*|директори\p{L}*|папк\p{L}*|скрипт\p{L}*|код\p{L}*|исходник\p{L}*|на диск)/iu,
      /(?:созда|запиш|сохран|измен|удал|переимен|допиш|добав|встав|обнов|замен|прав)\p{L}*\s+(?:в\s+)?(?:\.{0,2}\/|~\/|\/)\S*/iu,
    ],
  },
  {
    reason: 'run commands',
    patterns: [
      /\b(?:run|execute|launch|invoke|spawn)\b[^.!?;\n]{0,60}?(?:commands?|shell|terminal|scripts?|tests?|build|powershell|bash|cmd(?:\.exe)?|npm|git)\b/i,
      /(?:запуст|выполн|прогон|вызови)\p{L}*[^.!?;\n]{0,60}?(?:команд\p{L}*|терминал\p{L}*|скрипт\p{L}*|тест\p{L}*|сборк\p{L}*|powershell|bash|cmd)/iu,
    ],
  },
  {
    reason: 'read local files',
    patterns: [
      /\b(?:read|open|inspect|cat)\b[^.!?;\n]{0,60}?(?:local\s+(?:file|path|disk)|file\s*system|filesystem|\.env\b|this file|the file|a file on)\b/i,
      /(?:прочита|прочти|прочт|открой|посмотри|глян)\p{L}*[^.!?;\n]{0,60}?(?:файл\p{L}*|пут[ьи]|диск\p{L}*|папк\p{L}*|директори\p{L}*)/iu,
    ],
  },
  {
    reason: 'plan architecture',
    patterns: [
      /(?:спроектир|продумай|продумать|спланир|спланируй|придумай|предложи|составь план)\p{L}*[^.!?;\n]{0,60}?(?:план|архитектур|структур|схем)/iu,
      /(?:план|архитектур|структур)\p{L}*[^.!?;\n]{0,40}?(?:приложен|проект|систем|модул)/iu,
      /\b(?:design|architect|plan)\w*\b[^.!?;\n]{0,60}?(?:architecture|system|module|structure|project|application|app)\b/i,
    ],
  },
  {
    reason: 'generate full files',
    patterns: [
      /(?:сгенерир|создай|напиши|сделай|выдай)\p{L}*[^.!?;\n]{0,60}?(?:цел(?:ый|ого|ое|ую|ым)?|полн(?:ый|ого|ое|ую|ым)?)\s*(?:файл|проект|модул|приложен|компонент)/iu,
      /\b(?:generate|write|create)\b[^.!?;\n]{0,60}?(?:full|entire|complete)\s+(?:file|module|project|app|component)\b/i,
    ],
  },
]);

function detectPolicyViolation(task) {
  for (const rule of POLICY_RULES) {
    if (rule.patterns.some((pattern) => pattern.test(task))) return rule.reason;
  }
  return null;
}

// ---------------------------------------------------------------------------
// Prompt and HTTP helpers
// ---------------------------------------------------------------------------

function renderPrompt(template, task, maxTokens) {
  return String(template)
    .split('{{task}}').join(task)
    .split('{{maxTokens}}').join(String(maxTokens));
}

function networkReason(error, timeoutMs) {
  if (error?.name === 'AbortError' || error?.cause?.name === 'AbortError') {
    return `timeout after ${timeoutMs}ms`;
  }
  const code = error?.cause?.code || error?.code;
  if (code) return code;
  return error?.message ? String(error.message) : 'network error';
}

async function probeEndpoint(endpoint) {
  const started = Date.now();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STATUS_TIMEOUT_MS);
  try {
    const response = await fetch(`${endpoint.baseUrl}/models`, {
      headers: { accept: 'application/json' },
      signal: controller.signal,
    });
    const latencyMs = Date.now() - started;
    if (!response.ok) return `${endpoint.name} down 0 ${latencyMs}ms`;
    let count = 0;
    try {
      const data = await response.json();
      if (Array.isArray(data?.data)) count = data.data.length;
      else if (Array.isArray(data?.models)) count = data.models.length;
    } catch {
      return `${endpoint.name} down 0 ${latencyMs}ms`;
    }
    return `${endpoint.name} up ${count} ${latencyMs}ms`;
  } catch {
    return `${endpoint.name} down 0 ${Date.now() - started}ms`;
  } finally {
    clearTimeout(timer);
  }
}

// endpoint argument > config.default > first endpoint that answers its
// /models probe. The probe only runs when the config names no usable default,
// so a configured call still issues exactly one HTTP request.
async function chooseEndpoint(config, requested) {
  const wanted = typeof requested === 'string' ? requested.trim() : '';
  const names = config.endpoints.map((entry) => entry.name).join(', ');
  if (wanted) {
    const found = config.endpoints.find((entry) => entry.name === wanted);
    if (!found) return { error: `unknown endpoint "${wanted}" (known: ${names || 'none'})` };
    return { endpoint: found };
  }

  const preferred = config.endpoints.find((entry) => entry.name === config.default);
  if (preferred) return { endpoint: preferred };
  if (config.endpoints.length === 0) return { error: 'no endpoints configured' };

  for (const candidate of config.endpoints) {
    const line = await probeEndpoint(candidate);
    if (line.includes(' up ')) return { endpoint: candidate };
  }
  return { endpoint: config.endpoints[0] };
}

// ---------------------------------------------------------------------------
// Plugin
// ---------------------------------------------------------------------------

export const inject = ['tools'];

export function apply(ctx) {
  // Health of every configured endpoint, one line per endpoint. Never throws.
  ctx.tools.register({
    name: 'local_status',
    description: 'Check which local Ollama endpoints are up, with model count and latency.',
    parameters: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
    output: textOutput,
    execute: async () => {
      const { config, error } = loadConfig();
      if (!config) return `local_status: ${error}`;
      if (config.endpoints.length === 0) return 'local_status: no endpoints configured';
      const lines = await Promise.all(config.endpoints.map((endpoint) => probeEndpoint(endpoint)));
      return lines.join('\n');
    },
  });

  // One task, one request, no retries. Text transformation only.
  ctx.tools.register({
    name: 'delegate_to_local',
    description:
      'Send one small text transformation (summarize, rewrite, extract, translate, classify) ' +
      'to a local Ollama model. Never for code edits, commands, file reads, architecture, or file generation.',
    parameters: {
      type: 'object',
      properties: {
        task: {
          type: 'string',
          description: 'The text transformation to perform. Include the source text.',
        },
        system: {
          type: 'string',
          description: 'Optional system message for the local model.',
        },
        endpoint: {
          type: 'string',
          description: 'Optional endpoint name from local-models.json; defaults to config.default.',
        },
        model: {
          type: 'string',
          description: 'Optional model id override; defaults to the endpoint model.',
        },
        maxOutputTokens: {
          type: 'integer',
          description: 'Requested output cap, clamped to limits.maxOutputTokens.',
        },
      },
      required: ['task'],
      additionalProperties: false,
    },
    output: textOutput,
    execute: async ({ task, system, endpoint: endpointArg, model, maxOutputTokens } = {}) => {
      const taskText = typeof task === 'string' ? task.trim() : '';
      if (!taskText) return 'ERROR: empty task';

      const { config, error } = loadConfig();
      if (!config) return `ERROR: local models config unavailable (${error}).`;

      const violation = detectPolicyViolation(taskText);
      if (violation) {
        return `REFUSED: delegation is text transformation only (${violation}). Do it yourself.`;
      }

      const choice = await chooseEndpoint(config, endpointArg);
      if (choice.error) return `ERROR: ${choice.error}`;
      const endpoint = choice.endpoint;
      const limits = endpoint.limits || config.limits;

      const inputLimit = limits.maxInputChars;
      if (taskText.length > inputLimit) {
        return `ERROR: task too large (${taskText.length} > ${inputLimit}). Split it.`;
      }

      const outputLimit = limits.maxOutputTokens;
      const requestedTokens = Number(maxOutputTokens);
      const maxTokens = Number.isFinite(requestedTokens) && requestedTokens > 0
        ? Math.min(Math.floor(requestedTokens), outputLimit)
        : outputLimit;

      const prompt = renderPrompt(config.promptTemplate, taskText, maxTokens);
      const messages = [];
      if (typeof system === 'string' && system.trim()) {
        messages.push({ role: 'system', content: system.trim() });
      }
      messages.push({ role: 'user', content: prompt });

      const payload = {
        messages,
        temperature: 0.2,
        max_tokens: maxTokens,
      };
      const modelId = (typeof model === 'string' && model.trim()) || endpoint.model;
      if (modelId) payload.model = modelId;

      const timeoutMs = limits.timeoutMs;
      const startedAt = Date.now();
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), timeoutMs);

      try {
        const response = await fetch(`${endpoint.baseUrl}/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(payload),
          signal: controller.signal,
        });

        if (!response.ok) {
          return `ERROR: ${endpoint.name} unavailable (HTTP ${response.status}). Do not retry.`;
        }

        let data;
        try {
          data = await response.json();
        } catch {
          return `ERROR: ${endpoint.name} unavailable (invalid JSON response). Do not retry.`;
        }

        const content = data?.choices?.[0]?.message?.content;
        if (typeof content !== 'string') {
          return `ERROR: ${endpoint.name} unavailable (unexpected response payload). Do not retry.`;
        }

        const durationMs = Date.now() - startedAt;
        const trimmed = content.trim();

        const drift = DRIFT_PREFIXES.find((prefix) => trimmed.toLowerCase().startsWith(prefix.toLowerCase()));
        if (drift) {
          const head = trimmed.replace(/\s+/g, ' ').slice(0, 40);
          return `DRIFT: model did not follow the task (${head}). ` +
            'Retry with a more explicit prompt or do it yourself.';
        }

        const usedModel = modelId || data?.model || 'unknown';
        return `OK ${usedModel} ${endpoint.name} ${durationMs}ms\n\n${trimmed}`;
      } catch (fetchError) {
        return `ERROR: ${endpoint.name} unavailable (${networkReason(fetchError, timeoutMs)}). Do not retry.`;
      } finally {
        clearTimeout(timer);
      }
    },
  });

  return () => {};
}
