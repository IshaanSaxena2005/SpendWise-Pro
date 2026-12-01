const axios = require('axios');

/**
 * Alternative AI provider adapter — OpenAI-compatible Chat Completions.
 *
 * Gemini stays the PRIMARY provider (see geminiService.js). This module is only
 * consulted after the whole Gemini ladder has failed (503 UNAVAILABLE, 429
 * quota, transient timeout, or an open circuit breaker), so a single provider
 * outage no longer takes the chatbot down.
 *
 * It is deliberately dependency-free: it speaks the OpenAI `/chat/completions`
 * wire format over the axios instance the project already ships, which covers
 * Groq, OpenAI, Together, and any other OpenAI-compatible endpoint.
 *
 * The Gemini-shaped request/response contract is preserved on both sides so the
 * existing callers (aiChatService.callGeminiChatWithTools, including the
 * create_expense tool flow) work unchanged:
 *   in : { contents, prompt, tools, temperature, maxOutputTokens, responseMimeType }
 *   out: { ok, text, parts, functionCalls, model, usageMetadata, ... }
 *
 * Tool execution is NEVER performed here — only the model call. The backend
 * therefore cannot double-write a transaction because a provider was retried:
 * the tool itself runs exactly once, in aiChatService, against the backend's own
 * validation.
 *
 * Configuration (all optional except the key — see README "Environment Variables"):
 *   AI_FALLBACK_PROVIDER           'groq' | 'openai' | '' (enables the adapter)
 *   AI_FALLBACK_API_KEY            provider credential (required to enable)
 *   AI_FALLBACK_BASE_URL           override base URL (defaults per provider)
 *   AI_FALLBACK_MODEL              override model  (defaults per provider)
 *   AI_FALLBACK_TIMEOUT_MS         per-attempt HTTP timeout (default 6000)
 *   AI_FALLBACK_BUDGET_MS          total time budget for all attempts (default 12000)
 *   AI_FALLBACK_MAX_ATTEMPTS       bounded attempts (default 2)
 *   AI_FALLBACK_BACKOFF_BASE_MS    exponential backoff base (default 500)
 *   AI_FALLBACK_BACKOFF_CAP_MS     exponential backoff cap  (default 2000)
 *   AI_FALLBACK_BREAKER_COOLDOWN_MS cooldown while the provider is down (default 30000)
 */

const DEFAULT_TIMEOUT_MS = 6000;
const DEFAULT_BUDGET_MS = 12000;
const DEFAULT_MAX_ATTEMPTS = 2;
const DEFAULT_BACKOFF_BASE_MS = 500;
const DEFAULT_BACKOFF_CAP_MS = 2000;
const DEFAULT_BREAKER_COOLDOWN_MS = 30000;

// Known OpenAI-compatible providers. Anything else still works via BASE_URL/MODEL.
const PROVIDER_PRESETS = {
  groq: { baseUrl: 'https://api.groq.com/openai/v1', model: 'llama-3.3-70b-versatile' },
  openai: { baseUrl: 'https://api.openai.com/v1', model: 'gpt-4o-mini' },
};

function intFromEnv(name, fallback) {
  const raw = Number.parseInt(process.env[name], 10);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

const attemptTimeoutMs = () => intFromEnv('AI_FALLBACK_TIMEOUT_MS', DEFAULT_TIMEOUT_MS);
const budgetMs = () => intFromEnv('AI_FALLBACK_BUDGET_MS', DEFAULT_BUDGET_MS);
const maxAttempts = () => intFromEnv('AI_FALLBACK_MAX_ATTEMPTS', DEFAULT_MAX_ATTEMPTS);
const backoffBaseMs = () => intFromEnv('AI_FALLBACK_BACKOFF_BASE_MS', DEFAULT_BACKOFF_BASE_MS);
const backoffCapMs = () => intFromEnv('AI_FALLBACK_BACKOFF_CAP_MS', DEFAULT_BACKOFF_CAP_MS);
const cooldownMs = () => intFromEnv('AI_FALLBACK_BREAKER_COOLDOWN_MS', DEFAULT_BREAKER_COOLDOWN_MS);

function isDev() {
  return process.env.NODE_ENV !== 'production';
}

/** Resolve the adapter configuration from the environment. */
function getFallbackConfig() {
  const provider = String(process.env.AI_FALLBACK_PROVIDER || '').trim().toLowerCase();
  const preset = PROVIDER_PRESETS[provider] || {};
  const apiKey = String(process.env.AI_FALLBACK_API_KEY || '').trim();
  const baseUrl = (String(process.env.AI_FALLBACK_BASE_URL || '').trim() || preset.baseUrl || '')
    .replace(/\/+$/, '');
  const model = String(process.env.AI_FALLBACK_MODEL || '').trim() || preset.model || '';
  const enabled = Boolean(apiKey && baseUrl && model);
  return { enabled, provider: provider || null, apiKey, baseUrl, model };
}

/** True when an alternative provider is fully configured and usable. */
function hasFallbackProvider() {
  return getFallbackConfig().enabled;
}

// ── Circuit breaker ──────────────────────────────────────────────────────────
// Mirrors the Gemini breaker: once the alternative provider is known-dead, stop
// paying its timeout on every request, then probe again after the cooldown so a
// recovered provider is picked up automatically.
const breaker = { openedAt: 0, consecutiveFailures: 0 };

function fallbackBreakerState(now = Date.now()) {
  if (!breaker.openedAt) return 'closed';
  if (now - breaker.openedAt >= cooldownMs()) return 'half-open';
  return 'open';
}

function fallbackBreakerAllowsRequest(now = Date.now()) {
  return fallbackBreakerState(now) !== 'open';
}

function fallbackBreakerOnSuccess() {
  breaker.consecutiveFailures = 0;
  breaker.openedAt = 0;
}

function fallbackBreakerOnFailure(now = Date.now()) {
  breaker.consecutiveFailures += 1;
  breaker.openedAt = now;
}

/** Test/diagnostic hook — returns the fallback breaker to closed with zero failures. */
function resetFallbackCircuitBreaker() {
  breaker.consecutiveFailures = 0;
  breaker.openedAt = 0;
}

// ── Gemini ⇄ OpenAI format conversion ────────────────────────────────────────

/** Local, dependency-free prompt sanitiser (mirrors geminiService's contract). */
function sanitizePrompt(text, maxLen = 8000) {
  let out = '';
  for (const ch of String(text || '')) {
    const code = ch.codePointAt(0);
    // Strip C0 control characters except tab / newline / carriage return.
    if (code < 32 && code !== 9 && code !== 10 && code !== 13) continue;
    out += ch;
  }
  return out.trim().slice(0, maxLen);
}

/** Deterministic tool-call id so a replayed conversation stays link-consistent. */
function toolCallIdFor(name) {
  return `call_${String(name || 'fn').replace(/[^a-zA-Z0-9_-]/g, '_')}`;
}

/** OpenAI requires lowercase JSON-Schema types; Gemini declares them uppercase. */
function normalizeSchema(node) {
  if (Array.isArray(node)) return node.map(normalizeSchema);
  if (node && typeof node === 'object') {
    const out = {};
    for (const [key, value] of Object.entries(node)) {
      out[key] = key === 'type' && typeof value === 'string' ? value.toLowerCase() : normalizeSchema(value);
    }
    return out;
  }
  return node;
}

/** Gemini `contents` + text prompt → OpenAI `messages`. */
function buildMessages(contents, prompt) {
  const entries = Array.isArray(contents) && contents.length > 0 ? contents : null;
  if (!entries) {
    return [{ role: 'user', content: sanitizePrompt(prompt) }];
  }

  const messages = [];
  for (const entry of entries) {
    const parts = Array.isArray(entry?.parts) ? entry.parts : [];
    const textParts = [];
    const functionCalls = [];
    const functionResponses = [];

    for (const part of parts) {
      if (typeof part?.text === 'string') textParts.push(part.text);
      if (part?.functionCall) functionCalls.push(part.functionCall);
      if (part?.functionResponse) functionResponses.push(part.functionResponse);
    }

    // A user turn carrying a functionResponse becomes one `tool` message per call.
    if (functionResponses.length > 0) {
      for (const fr of functionResponses) {
        messages.push({
          role: 'tool',
          tool_call_id: toolCallIdFor(fr.name),
          content: JSON.stringify(fr.response ?? {}),
        });
      }
      continue;
    }

    const role = entry.role === 'model' ? 'assistant' : 'user';

    if (role === 'assistant' && functionCalls.length > 0) {
      messages.push({
        role: 'assistant',
        content: textParts.join('') || null,
        tool_calls: functionCalls.map((fc) => ({
          id: toolCallIdFor(fc.name),
          type: 'function',
          function: { name: fc.name, arguments: JSON.stringify(fc.args || {}) },
        })),
      });
      continue;
    }

    messages.push({ role, content: textParts.join('') });
  }
  return messages;
}

/** Gemini `tools` (functionDeclarations) → OpenAI `tools`. */
function toolsToOpenAI(tools) {
  const out = [];
  for (const group of Array.isArray(tools) ? tools : []) {
    for (const decl of group?.functionDeclarations || []) {
      if (!decl?.name) continue;
      out.push({
        type: 'function',
        function: {
          name: decl.name,
          description: decl.description || '',
          parameters: normalizeSchema(decl.parameters) || { type: 'object', properties: {} },
        },
      });
    }
  }
  return out;
}

/** OpenAI `choices[0].message` → Gemini-shaped { text, parts, functionCalls }. */
function mapOpenAIResponse(data) {
  const message = data?.choices?.[0]?.message || {};
  const usage = data?.usage || null;

  const functionCalls = [];
  for (const tc of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    const name = tc?.function?.name;
    if (!name) continue;
    let args = {};
    try {
      args = tc.function.arguments ? JSON.parse(tc.function.arguments) : {};
    } catch {
      args = {};
    }
    if (!args || typeof args !== 'object') args = {};
    functionCalls.push({ name, args });
  }

  const text = typeof message.content === 'string' ? message.content.trim() : '';
  const parts = [];
  if (text) parts.push({ text });
  for (const fc of functionCalls) parts.push({ functionCall: fc });

  const usageMetadata = usage
    ? {
        promptTokenCount: usage.prompt_tokens ?? null,
        candidatesTokenCount: usage.completion_tokens ?? null,
        totalTokenCount: usage.total_tokens ?? null,
      }
    : null;

  return { text, parts, functionCalls, usageMetadata };
}

/** Classify an OpenAI-compatible error. `retryable` is false for permanent errors. */
function classifyFallbackError(err) {
  if (!err?.response) {
    if (err?.code === 'ECONNABORTED' || /timeout/i.test(String(err?.message || ''))) {
      return { reason: 'TIMEOUT', retryable: true, httpStatus: null, message: err?.message || 'Request timed out' };
    }
    return { reason: 'NETWORK_ERROR', retryable: true, httpStatus: null, message: err?.message || 'Network error' };
  }

  const httpStatus = err.response.status;
  const body = err.response.data || {};
  const message = String(body?.error?.message || body?.message || err.message || 'Provider error');

  let reason = 'API_FAILURE';
  let retryable = false;

  if (httpStatus === 429) {
    reason = 'QUOTA_EXCEEDED';
    retryable = true;
  } else if (httpStatus === 503 || httpStatus >= 500) {
    reason = 'PROVIDER_UNAVAILABLE';
    retryable = true;
  } else if (httpStatus === 401 || httpStatus === 403) {
    // Permanent: never retried (auth / permission).
    reason = 'AUTH_ERROR';
  } else if (httpStatus === 404) {
    reason = 'MODEL_NOT_FOUND';
  } else if (httpStatus === 400 || httpStatus === 422) {
    // Permanent: never retried (invalid request).
    reason = 'INVALID_ARGUMENT';
  }

  return { reason, retryable, httpStatus, message };
}

/** Bounded exponential backoff with jitter, in [exp/2, exp]. */
function jitteredBackoffMs(attempt) {
  const exp = Math.min(backoffCapMs(), backoffBaseMs() * 2 ** (attempt - 1));
  return Math.round(exp / 2 + Math.random() * (exp / 2));
}

function logFallbackFailure(classified, context) {
  const payload = {
    context,
    provider: context.provider || null,
    model: context.model || null,
    reason: classified.reason,
    httpStatus: classified.httpStatus,
    message: String(classified.message || '').slice(0, 300),
    attempt: context.attempt ?? null,
    durationMs: context.durationMs ?? null,
    breakerState: context.breakerState ?? null,
  };
  // Diagnostics only — never the API key, headers, prompt or user data.
  console.warn('[AI Fallback] request failed:', payload);
}

/**
 * Call the alternative provider.
 * Never throws and never returns fabricated data — on any failure it returns
 * { ok: false, reason, httpStatus, ... } so the caller can degrade gracefully.
 */
async function callFallbackProvider({
  contents = null,
  prompt = null,
  tools = null,
  temperature = 0.2,
  maxOutputTokens = 512,
  responseMimeType = null,
} = {}) {
  const started = Date.now();
  const cfg = getFallbackConfig();

  if (!cfg.enabled) {
    return {
      ok: false,
      reason: 'FALLBACK_NOT_CONFIGURED',
      httpStatus: null,
      googleStatus: null,
      googleMessage: null,
      provider: null,
      model: null,
      text: null,
      parts: null,
      functionCalls: null,
      usageMetadata: null,
      durationMs: Date.now() - started,
      breakerState: fallbackBreakerState(),
    };
  }

  const entryState = fallbackBreakerState();
  if (!fallbackBreakerAllowsRequest()) {
    console.warn('[AI Fallback] circuit breaker OPEN — skipping alternative provider:', {
      provider: cfg.provider,
      model: cfg.model,
      breakerState: entryState,
      cooldownMs: cooldownMs(),
      consecutiveFailures: breaker.consecutiveFailures,
    });
    return {
      ok: false,
      reason: 'FALLBACK_CIRCUIT_OPEN',
      httpStatus: null,
      googleStatus: null,
      googleMessage: `Alternative provider circuit breaker open for another ${Math.max(
        0,
        cooldownMs() - (Date.now() - breaker.openedAt)
      )}ms`,
      provider: cfg.provider,
      model: cfg.model,
      text: null,
      parts: null,
      functionCalls: null,
      usageMetadata: null,
      durationMs: Date.now() - started,
      breakerState: entryState,
    };
  }

  const messages = buildMessages(contents, prompt);
  const openaiTools = toolsToOpenAI(tools);

  const body = {
    model: cfg.model,
    messages,
    temperature,
    max_tokens: maxOutputTokens,
  };
  if (openaiTools.length > 0) {
    body.tools = openaiTools;
    body.tool_choice = 'auto';
  }
  if (responseMimeType === 'application/json') {
    // OpenAI/Groq JSON mode — the prompts already ask for a JSON object.
    body.response_format = { type: 'json_object' };
  }

  const endpoint = `${cfg.baseUrl}/chat/completions`;
  const deadlineAt = started + budgetMs();
  const attempts = maxAttempts();
  let lastFailure = null;

  for (let attempt = 1; attempt <= attempts; attempt++) {
    const remaining = deadlineAt - Date.now();
    if (remaining <= 0) {
      lastFailure = { reason: 'TIMEOUT', retryable: true, httpStatus: null, message: 'Fallback budget exhausted' };
      break;
    }
    const timeout = Math.max(500, Math.min(attemptTimeoutMs(), remaining));

    try {
      const response = await axios.post(endpoint, body, {
        timeout,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${cfg.apiKey}`,
        },
      });

      const mapped = mapOpenAIResponse(response.data);
      if (!mapped.text && mapped.functionCalls.length === 0) {
        lastFailure = { reason: 'EMPTY_RESPONSE', retryable: false, httpStatus: response.status, message: 'Empty completion' };
        break;
      }

      fallbackBreakerOnSuccess();
      const durationMs = Date.now() - started;
      const payload = {
        context: 'fallbackProvider',
        ok: true,
        provider: cfg.provider,
        model: cfg.model,
        latencyMs: durationMs,
        toolCalls: mapped.functionCalls.map((c) => c.name),
        tokenUsage: mapped.usageMetadata,
      };
      if (isDev()) console.log('[AI Fallback] request succeeded (dev):', JSON.stringify(payload, null, 2));
      else console.log('[AI Fallback] request succeeded:', payload);

      return {
        ok: true,
        reason: null,
        httpStatus: response.status,
        googleStatus: null,
        googleMessage: null,
        provider: cfg.provider,
        model: cfg.model,
        text: mapped.text || null,
        parts: mapped.parts,
        functionCalls: mapped.functionCalls.length > 0 ? mapped.functionCalls : null,
        usageMetadata: mapped.usageMetadata,
        durationMs,
        breakerState: fallbackBreakerState(),
      };
    } catch (err) {
      const classified = classifyFallbackError(err);
      lastFailure = classified;
      logFallbackFailure(classified, {
        provider: cfg.provider,
        model: cfg.model,
        attempt,
        durationMs: Date.now() - started,
        breakerState: fallbackBreakerState(),
      });

      // Permanent errors (auth / invalid request / not found) are never retried.
      if (!classified.retryable || attempt >= attempts) break;

      const sleepMs = Math.min(jitteredBackoffMs(attempt), Math.max(0, deadlineAt - Date.now()));
      if (sleepMs <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, sleepMs));
    }
  }

  fallbackBreakerOnFailure();
  const durationMs = Date.now() - started;
  console.warn('[AI Fallback] provider unavailable:', {
    provider: cfg.provider,
    model: cfg.model,
    reason: lastFailure?.reason || 'API_FAILURE',
    httpStatus: lastFailure?.httpStatus ?? null,
    attempts,
    durationMs,
    breakerState: fallbackBreakerState(),
    consecutiveFailures: breaker.consecutiveFailures,
    cooldownMs: cooldownMs(),
  });

  return {
    ok: false,
    reason: lastFailure?.reason || 'API_FAILURE',
    httpStatus: lastFailure?.httpStatus ?? null,
    googleStatus: null,
    googleMessage: lastFailure?.message || null,
    provider: cfg.provider,
    model: cfg.model,
    text: null,
    parts: null,
    functionCalls: null,
    usageMetadata: null,
    durationMs,
    breakerState: fallbackBreakerState(),
  };
}

module.exports = {
  hasFallbackProvider,
  getFallbackConfig,
  callFallbackProvider,
  resetFallbackCircuitBreaker,
  fallbackBreakerState,
  // Exported for focused tests of the format conversion.
  buildMessages,
  toolsToOpenAI,
  mapOpenAIResponse,
  classifyFallbackError,
};
