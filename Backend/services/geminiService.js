const axios = require('axios');
const fallbackProvider = require('./fallbackProvider');

// ── Tunables (all overridable via environment WITHOUT changing defaults) ─────
// Per-attempt HTTP timeout. 8000ms matches the previous hardcoded value.
const DEFAULT_GEMINI_TIMEOUT_MS = 8000;
// Global deadline for the ENTIRE four-model ladder. Previously the ladder had
// no overall bound: 4 models x 15s timeouts + 503 retry sleeps could exceed
// 60s before returning a generic fallback. 20s keeps headroom for one fast
// attempt + one fallback while bounding worst-case latency.
const DEFAULT_LADDER_DEADLINE_MS = 20000;
// Circuit-breaker cooldown: after a COMPLETE ladder failure, skip Gemini
// entirely for this long (fail fast with CIRCUIT_OPEN) so a degraded provider
// does not add ladder latency to every request.
const DEFAULT_BREAKER_COOLDOWN_MS = 30000;

function intFromEnv(name, fallback) {
  const raw = Number.parseInt(process.env[name], 10);
  return Number.isFinite(raw) && raw > 0 ? raw : fallback;
}

// Read at call time (not module-load time) so tests and operators can tune
// values without restarting or editing code.
const geminiAttemptTimeoutMs = () => intFromEnv('GEMINI_TIMEOUT_MS', DEFAULT_GEMINI_TIMEOUT_MS);
const ladderDeadlineMs = () => intFromEnv('GEMINI_LADDER_DEADLINE_MS', DEFAULT_LADDER_DEADLINE_MS);
const breakerCooldownMs = () => intFromEnv('GEMINI_BREAKER_COOLDOWN_MS', DEFAULT_BREAKER_COOLDOWN_MS);

// Model ladder (verified live against the Gemini API on 2026-10-03):
//   gemini-3.7-flash      -> live, primary, reliable reasoning & tool support
//   gemini-3.6-flash      -> fallback
//   gemini-flash-latest  -> live, Google's maintained alias (auto-tracks flash)
//   gemini-3.8-flash     -> newest stable flash
const GENERATE_MODELS = ['gemini-3.7-flash', 'gemini-3.6-flash', 'gemini-flash-latest', 'gemini-3.8-flash'];

// ── Circuit breaker ──────────────────────────────────────────────────────────
// Opens after a COMPLETE ladder failure (every model failed or the global
// deadline was hit). While open, generateContent fails fast with
// CIRCUIT_OPEN instead of burning another full ladder. After the cooldown the
// breaker becomes half-open: the next request is allowed through as a trial
// and either resets it (success) or re-opens it (failure).
//
// Concurrency safety: Node runs this module on a single thread and every
// state transition below is a synchronous read-modify-write with no `await`
// in between, so concurrent requests observe consistent state — no lost
// updates, no torn transitions.
const breaker = { openedAt: 0, consecutiveLadderFailures: 0 };

function circuitBreakerState(now = Date.now()) {
  if (!breaker.openedAt) return 'closed';
  if (now - breaker.openedAt >= breakerCooldownMs()) return 'half-open';
  return 'open';
}

function circuitBreakerAllowsRequest(now = Date.now()) {
  return circuitBreakerState(now) !== 'open';
}

function circuitBreakerOnLadderFailure(now = Date.now()) {
  breaker.consecutiveLadderFailures += 1;
  // Opens when closed; restarts the cooldown when already open/half-open.
  breaker.openedAt = now;
}

function circuitBreakerOnSuccess() {
  breaker.consecutiveLadderFailures = 0;
  breaker.openedAt = 0;
}

/** Test/diagnostic hook — returns the breaker to closed with zero failures. */
function resetCircuitBreaker() {
  breaker.consecutiveLadderFailures = 0;
  breaker.openedAt = 0;
}
const EMBEDDING_MODEL = 'text-embedding-004';
const GENERATE_MODEL = GENERATE_MODELS[0];

const sessionCache = new Map();
const SESSION_CACHE_TTL_MS = 10 * 60 * 1000;
const SESSION_CACHE_MAX = 200;

function isDev() {
  return process.env.NODE_ENV !== 'production';
}

function hasGeminiApiKey() {
  // Presence only — never validate by prefix/length heuristics.
  return Boolean(process.env.GEMINI_API_KEY && String(process.env.GEMINI_API_KEY).trim());
}

function getApiKey() {
  const key = process.env.GEMINI_API_KEY;
  if (!key || !String(key).trim()) return null;
  return String(key).trim();
}

function sanitizePromptText(text, maxLen = 2000) {
  return String(text || '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, maxLen);
}

function extractJsonObject(rawText) {
  const text = String(rawText || '').trim();
  if (!text) return null;

  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1].trim() : text;
  const jsonMatch = candidate.match(/\{[\s\S]*\}/);
  if (!jsonMatch) return null;

  try {
    return JSON.parse(jsonMatch[0]);
  } catch {
    return null;
  }
}

/**
 * Map Google Generative Language API errors to stable reason codes.
 * Uses HTTP status + Google error.status / error.message only — never key format.
 */
function classifyGeminiError(err) {
  if (!err.response) {
    if (err.code === 'ECONNABORTED' || String(err.message || '').toLowerCase().includes('timeout')) {
      return {
        reason: 'TIMEOUT',
        httpStatus: null,
        googleStatus: null,
        googleMessage: err.message || 'Request timed out',
        googleError: null,
      };
    }
    return {
      reason: 'NETWORK_ERROR',
      httpStatus: null,
      googleStatus: null,
      googleMessage: err.message || 'Network error',
      googleError: null,
    };
  }

  const httpStatus = err.response.status;
  const googleError = err.response.data?.error || err.response.data || null;
  const googleStatus = String(googleError?.status || '').toUpperCase();
  const googleMessage = googleError?.message || err.message || 'Unknown error';
  const messageLower = String(googleMessage).toLowerCase();

  let reason = 'API_FAILURE';

  if (httpStatus === 429 || googleStatus === 'RESOURCE_EXHAUSTED') {
    reason = 'QUOTA_EXCEEDED';
  } else if (
    googleStatus === 'PERMISSION_DENIED' ||
    httpStatus === 403
  ) {
    reason = 'PERMISSION_DENIED';
  } else if (
    googleStatus === 'NOT_FOUND' ||
    httpStatus === 404 ||
    messageLower.includes('is not found') ||
    messageLower.includes('model') && messageLower.includes('not found')
  ) {
    reason = 'MODEL_NOT_FOUND';
  } else if (
    googleStatus === 'INVALID_ARGUMENT' ||
    (httpStatus === 400 && !messageLower.includes('api key') && !messageLower.includes('api_key'))
  ) {
    // Prefer API_KEY_INVALID when Google explicitly says so
    if (
      messageLower.includes('api key not valid') ||
      messageLower.includes('api_key_invalid') ||
      messageLower.includes('invalid api key') ||
      googleStatus === 'API_KEY_INVALID'
    ) {
      reason = 'API_KEY_INVALID';
    } else {
      reason = 'INVALID_ARGUMENT';
    }
  } else if (
    messageLower.includes('api key not valid') ||
    messageLower.includes('api_key_invalid') ||
    messageLower.includes('invalid api key') ||
    googleStatus === 'API_KEY_INVALID' ||
    (httpStatus === 400 && (messageLower.includes('api key') || messageLower.includes('api_key')))
  ) {
    reason = 'API_KEY_INVALID';
  } else if (httpStatus === 401) {
    reason = 'API_KEY_INVALID';
  }

  return {
    reason,
    httpStatus,
    googleStatus: googleStatus || null,
    googleMessage,
    googleError,
  };
}

function logGeminiFailure(context, classified, durationMs, model, extra = {}) {
  const payload = {
    context,
    reason: classified.reason,
    httpStatus: classified.httpStatus,
    googleStatus: classified.googleStatus,
    googleMessage: classified.googleMessage,
    model: model || null,
    durationMs,
    // Telemetry only — no keys, tokens, prompts or user data.
    attempt: extra.attempt ?? null,
    attemptDurationMs: extra.attemptDurationMs ?? durationMs,
    totalLadderDurationMs: extra.totalLadderDurationMs ?? null,
    breakerState: extra.breakerState ?? null,
  };

  if (isDev()) {
    payload.googleError = classified.googleError;
    console.warn('[Gemini] request failed (dev detail):', JSON.stringify(payload, null, 2));
  } else {
    console.warn('[Gemini] request failed:', payload);
  }
}

function logGeminiSuccess(context, { model, durationMs, usageMetadata, cached }) {
  const payload = {
    context,
    ok: true,
    model,
    latencyMs: durationMs,
    cached: Boolean(cached),
    tokenUsage: usageMetadata
      ? {
          promptTokens: usageMetadata.promptTokenCount ?? null,
          candidatesTokens: usageMetadata.candidatesTokenCount ?? null,
          totalTokens: usageMetadata.totalTokenCount ?? null,
        }
      : null,
  };

  if (isDev()) {
    console.log('[Gemini] request succeeded (dev):', JSON.stringify(payload, null, 2));
  } else {
    console.log('[Gemini] request succeeded:', payload);
  }
}

function cacheGet(key) {
  const entry = sessionCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > SESSION_CACHE_TTL_MS) {
    sessionCache.delete(key);
    return null;
  }
  return entry.value;
}

function cacheSet(key, value) {
  if (sessionCache.size >= SESSION_CACHE_MAX) {
    const oldest = sessionCache.keys().next().value;
    sessionCache.delete(oldest);
  }
  sessionCache.set(key, { at: Date.now(), value });
}

/**
 * Gemini-only generateContent: the four-model ladder, retry rules, global
 * deadline and circuit breaker. Returns a unified result and never throws.
 * Callers should use `generateContent` below, which adds provider fallback.
 */
async function generateContentGemini({
  prompt,
  contents = null,
  tools = null,
  temperature = 0.2,
  maxOutputTokens = 512,
  responseMimeType = null,
  cacheKey = null,
  timeoutMs = null,
}) {
  const started = Date.now();
  const apiKey = getApiKey();

  if (!apiKey) {
    if (isDev()) {
      console.warn('[Gemini] missing_api_key — GEMINI_API_KEY is not set in environment');
    }
    return {
      ok: false,
      reason: 'MISSING_API_KEY',
      text: null,
      json: null,
      functionCalls: null,
      durationMs: Date.now() - started,
    };
  }

  if (cacheKey && !tools) {
    const cached = cacheGet(cacheKey);
    if (cached) {
      logGeminiSuccess('generateContent', {
        model: cached.model || GENERATE_MODEL,
        durationMs: Date.now() - started,
        usageMetadata: cached.usageMetadata || null,
        cached: true,
      });
      return {
        ...cached,
        ok: true,
        cached: true,
        durationMs: Date.now() - started,
      };
    }
  }

  const generationConfig = {
    temperature,
    maxOutputTokens,
  };
  if (responseMimeType) {
    generationConfig.responseMimeType = responseMimeType;
  }

  // Build the request contents payload: either structured `contents` array or text `prompt`
  let requestContents;
  if (Array.isArray(contents) && contents.length > 0) {
    requestContents = contents;
  } else {
    const safePrompt = sanitizePromptText(prompt, 8000);
    requestContents = [{ parts: [{ text: safePrompt }] }];
  }

  const requestBody = {
    contents: requestContents,
    generationConfig,
  };

  if (Array.isArray(tools) && tools.length > 0) {
    requestBody.tools = tools;
  }

  // ── Circuit breaker: fail fast while the provider is known-dead ──────────
  const breakerStateAtEntry = circuitBreakerState();
  if (!circuitBreakerAllowsRequest()) {
    console.warn('[Gemini] circuit breaker OPEN — skipping model ladder:', {
      context: 'generateContent',
      reason: 'CIRCUIT_OPEN',
      breakerState: breakerStateAtEntry,
      cooldownMs: breakerCooldownMs(),
      consecutiveLadderFailures: breaker.consecutiveLadderFailures,
      totalLadderDurationMs: 0,
    });
    return {
      ok: false,
      reason: 'CIRCUIT_OPEN',
      httpStatus: null,
      googleStatus: null,
      googleMessage: `Gemini circuit breaker open for another ${Math.max(
        0,
        breakerCooldownMs() - (Date.now() - breaker.openedAt)
      )}ms`,
      text: null,
      json: null,
      functionCalls: null,
      durationMs: Date.now() - started,
      cached: false,
      model: null,
      breakerState: breakerStateAtEntry,
    };
  }

  // ── Global deadline for the COMPLETE ladder ──────────────────────────────
  // Binds worst-case latency: each attempt's HTTP timeout is clipped to the
  // time remaining, and no new model is started after the deadline.
  const deadlineAt = started + ladderDeadlineMs();

  let lastFailure = null;
  let deadlineExceeded = false;

  for (const model of GENERATE_MODELS) {
    const remainingMs = deadlineAt - Date.now();
    if (remainingMs <= 0) {
      deadlineExceeded = true;
      break;
    }
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
    let attempt = 0;
    while (true) {
      attempt++;
      const attemptStarted = Date.now();
      const attemptBudgetMs = Math.max(
        1,
        Math.min(timeoutMs || geminiAttemptTimeoutMs(), deadlineAt - attemptStarted)
      );
      try {
        const response = await axios.post(
          endpoint,
          requestBody,
          {
            timeout: attemptBudgetMs,
            headers: { 'Content-Type': 'application/json' },
          },
        );

        const candidate = response?.data?.candidates?.[0];
        const parts = candidate?.content?.parts || [];
        const attemptDurationMs = Date.now() - attemptStarted;
        const durationMs = Date.now() - started;
        const usageMetadata = response?.data?.usageMetadata || null;

        // Check for function calls in parts
        const functionCalls = [];
        let text = '';
        for (const part of parts) {
          if (part.functionCall) {
            functionCalls.push(part.functionCall);
          }
          if (typeof part.text === 'string') {
            text += part.text;
          }
        }
        text = text.trim();

        // If there are no function calls and text is empty
        if (!text && functionCalls.length === 0) {
          const emptyFailure = {
            reason: 'EMPTY_RESPONSE',
            httpStatus: response.status,
            googleStatus: null,
            googleMessage: 'Empty candidate text and no function calls',
            googleError: response.data || null,
          };
          logGeminiFailure('generateContent', emptyFailure, durationMs, model, {
            attempt,
            attemptDurationMs,
            totalLadderDurationMs: durationMs,
            breakerState: circuitBreakerState(),
          });
          lastFailure = { ...emptyFailure, model };
          break;
        }

        const json = text ? extractJsonObject(text) : null;
        logGeminiSuccess('generateContent', { model, durationMs, usageMetadata, cached: false });
        // A successful response proves the provider is healthy again.
        circuitBreakerOnSuccess();

        const result = {
          ok: true,
          reason: null,
          text,
          json,
          parts,
          functionCalls: functionCalls.length > 0 ? functionCalls : null,
          durationMs,
          cached: false,
          model,
          usageMetadata,
          breakerState: circuitBreakerState(),
        };

        if (cacheKey && !tools) {
          cacheSet(cacheKey, {
            ok: true,
            reason: null,
            text,
            json,
            parts,
            functionCalls: result.functionCalls,
            model,
            usageMetadata,
          });
        }

        return result;
      } catch (err) {
        const classified = classifyGeminiError(err);
        const attemptDurationMs = Date.now() - attemptStarted;
        lastFailure = { ...classified, model };
        logGeminiFailure('generateContent', classified, Date.now() - started, model, {
          attempt,
          attemptDurationMs,
          totalLadderDurationMs: Date.now() - started,
          breakerState: circuitBreakerState(),
        });

        // Missing model -> try the next model in the ladder
        if (classified.reason === 'MODEL_NOT_FOUND') {
          break;
        }
        if (classified.reason === 'TIMEOUT') {
          break;
        }
        if (classified.reason === 'QUOTA_EXCEEDED' || classified.httpStatus === 503) {
          if (classified.httpStatus === 503 && attempt < 2) {
            // Never let the retry sleep push us past the global deadline.
            const retryDelayMs = Math.min(1200, Math.max(0, deadlineAt - Date.now()));
            if (retryDelayMs <= 0 || Date.now() + retryDelayMs >= deadlineAt) {
              deadlineExceeded = true;
              break;
            }
            await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
            if (Date.now() >= deadlineAt) {
              deadlineExceeded = true;
              break;
            }
            continue;
          }
          break;
        }
        return {
          ok: false,
          reason: classified.reason,
          httpStatus: classified.httpStatus,
          googleStatus: classified.googleStatus,
          googleMessage: classified.googleMessage,
          deadlineExceeded: false,
          text: null,
          json: null,
          functionCalls: null,
          durationMs: Date.now() - started,
          cached: false,
          model,
          breakerState: circuitBreakerState(),
        };
      }
    }
    if (deadlineExceeded) break;
  }

  const totalLadderDurationMs = Date.now() - started;

  // Deadline exhaustion is reported as a SEPARATE diagnostic field — it never
  // overwrites the original provider failure reason (e.g. a 503 UNAVAILABLE),
  // so callers can still tell WHY the provider failed, not only that the
  // ladder ran out of time.
  circuitBreakerOnLadderFailure();
  console.warn('[Gemini] model ladder exhausted:', {
    context: 'generateContent',
    reason: lastFailure?.reason || 'API_FAILURE',
    deadlineExceeded,
    model: lastFailure?.model || null,
    totalLadderDurationMs,
    ladderDeadlineMs: ladderDeadlineMs(),
    breakerState: circuitBreakerState(),
    consecutiveLadderFailures: breaker.consecutiveLadderFailures,
    cooldownMs: breakerCooldownMs(),
  });

  return {
    ok: false,
    reason: lastFailure?.reason || (deadlineExceeded ? 'DEADLINE_EXCEEDED' : 'API_FAILURE'),
    httpStatus: lastFailure?.httpStatus || null,
    googleStatus: lastFailure?.googleStatus || null,
    googleMessage: lastFailure?.googleMessage || null,
    deadlineExceeded,
    text: null,
    json: null,
    functionCalls: null,
    durationMs: totalLadderDurationMs,
    cached: false,
    model: lastFailure?.model || null,
    breakerState: circuitBreakerState(),
  };
}

/**
 * Call the AI provider chain: Gemini (primary) then the configured alternative.
 *
 * Gemini is always tried first. If it fails — 503 UNAVAILABLE, 429 quota, a
 * transient timeout, an exhausted ladder, or an open circuit breaker — the
 * alternative provider (see fallbackProvider.js) is consulted and its reply is
 * mapped back into the same unified contract, so tool calling (create_expense,
 * search/edit/delete, recurring) keeps working unchanged.
 *
 * Never throws and never fabricates data: if every provider fails it returns
 * { ok: false, reason, ... } and the caller degrades gracefully. Retries only
 * ever re-issue the MODEL call — tool execution happens once, in the caller.
 */
async function generateContent(params) {
  const geminiResult = await generateContentGemini(params);
  if (geminiResult.ok) return geminiResult;

  if (!fallbackProvider.hasFallbackProvider()) {
    return geminiResult;
  }

  const fallbackResult = await fallbackProvider.callFallbackProvider({
    contents: params.contents,
    prompt: params.prompt,
    tools: params.tools,
    temperature: params.temperature,
    maxOutputTokens: params.maxOutputTokens,
    responseMimeType: params.responseMimeType,
  });

  if (fallbackResult.ok) {
    console.log('[Gemini] recovered via alternative provider:', {
      context: 'generateContent',
      geminiReason: geminiResult.reason || null,
      geminiHttpStatus: geminiResult.httpStatus || null,
      provider: fallbackResult.provider,
      model: fallbackResult.model,
      durationMs: fallbackResult.durationMs,
    });
    return {
      ok: true,
      reason: null,
      text: fallbackResult.text,
      json: fallbackResult.text ? extractJsonObject(fallbackResult.text) : null,
      parts: fallbackResult.parts,
      functionCalls: fallbackResult.functionCalls,
      durationMs: fallbackResult.durationMs,
      cached: false,
      model: fallbackResult.model,
      usageMetadata: fallbackResult.usageMetadata,
      provider: 'fallback',
      breakerState: circuitBreakerState(),
      // Primary-provider diagnostics are preserved for logs, never user text.
      geminiFailure: {
        reason: geminiResult.reason || null,
        httpStatus: geminiResult.httpStatus || null,
        googleStatus: geminiResult.googleStatus || null,
      },
    };
  }

  // Every provider failed — surface a clear unavailability result. The Gemini
  // reason is kept as the primary diagnose signal; the alternative provider's
  // failure is attached separately rather than overwriting it.
  console.warn('[Gemini] all providers failed:', {
    context: 'generateContent',
    geminiReason: geminiResult.reason || null,
    geminiHttpStatus: geminiResult.httpStatus || null,
    fallbackReason: fallbackResult.reason || null,
    fallbackHttpStatus: fallbackResult.httpStatus || null,
    fallbackProvider: fallbackResult.provider,
  });
  return {
    ...geminiResult,
    fallbackAttempted: true,
    fallbackFailure: {
      reason: fallbackResult.reason || null,
      httpStatus: fallbackResult.httpStatus || null,
      provider: fallbackResult.provider || null,
      model: fallbackResult.model || null,
    },
  };
}

async function getEmbedding(text) {
  const started = Date.now();
  const apiKey = getApiKey();
  if (!apiKey) {
    if (isDev()) {
      console.warn('[Gemini] missing_api_key — GEMINI_API_KEY is not set in environment');
    }
    return { ok: false, reason: 'MISSING_API_KEY', vector: null, durationMs: Date.now() - started };
  }

  const safeText = sanitizePromptText(text, 1000);
  const cacheKey = `embed:${safeText.toLowerCase()}`;
  const cached = cacheGet(cacheKey);
  if (cached?.vector) {
    logGeminiSuccess('embedContent', {
      model: EMBEDDING_MODEL,
      durationMs: Date.now() - started,
      usageMetadata: null,
      cached: true,
    });
    return { ok: true, reason: null, vector: cached.vector, durationMs: Date.now() - started, cached: true };
  }

  try {
    const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${EMBEDDING_MODEL}:embedContent?key=${apiKey}`;
    const response = await axios.post(
      endpoint,
      {
        model: `models/${EMBEDDING_MODEL}`,
        content: { parts: [{ text: safeText }] },
      },
      { timeout: 5000 },
    );

    const vector = response.data?.embedding?.values || null;
    const durationMs = Date.now() - started;
    if (!vector) {
      const emptyFailure = {
        reason: 'EMPTY_RESPONSE',
        httpStatus: response.status,
        googleStatus: null,
        googleMessage: 'Empty embedding values',
        googleError: response.data || null,
      };
      logGeminiFailure('embedContent', emptyFailure, durationMs, EMBEDDING_MODEL);
      return { ok: false, reason: 'EMPTY_RESPONSE', vector: null, durationMs };
    }

    cacheSet(cacheKey, { vector });
    logGeminiSuccess('embedContent', {
      model: EMBEDDING_MODEL,
      durationMs,
      usageMetadata: response.data?.usageMetadata || null,
      cached: false,
    });
    return {
      ok: true,
      reason: null,
      vector,
      durationMs,
      cached: false,
      model: EMBEDDING_MODEL,
    };
  } catch (err) {
    const classified = classifyGeminiError(err);
    logGeminiFailure('embedContent', classified, Date.now() - started, EMBEDDING_MODEL);
    return {
      ok: false,
      reason: classified.reason,
      httpStatus: classified.httpStatus,
      googleStatus: classified.googleStatus,
      googleMessage: classified.googleMessage,
      vector: null,
      durationMs: Date.now() - started,
    };
  }
}

/**
 * Live connectivity probe — makes a real Gemini request.
 * Use for diagnostics; does not rely on key-format heuristics.
 */
async function probeGemini() {
  const started = Date.now();
  if (!hasGeminiApiKey()) {
    return {
      ok: false,
      reason: 'MISSING_API_KEY',
      durationMs: Date.now() - started,
    };
  }

  const result = await generateContent({
    prompt: 'Return ONLY valid JSON: {"ok":true,"service":"spendwise"}',
    temperature: 0,
    maxOutputTokens: 64,
    responseMimeType: 'application/json',
    cacheKey: null,
  });

  return {
    ok: result.ok,
    reason: result.reason,
    model: result.model || null,
    latencyMs: result.durationMs,
    tokenUsage: result.usageMetadata
      ? {
          promptTokens: result.usageMetadata.promptTokenCount ?? null,
          candidatesTokens: result.usageMetadata.candidatesTokenCount ?? null,
          totalTokens: result.usageMetadata.totalTokenCount ?? null,
        }
      : null,
    httpStatus: result.httpStatus || null,
    googleStatus: result.googleStatus || null,
    googleMessage: result.googleMessage || null,
    sample: result.json || (result.text ? String(result.text).slice(0, 120) : null),
  };
}

module.exports = {
  hasGeminiApiKey,
  generateContent,
  getEmbedding,
  probeGemini,
  classifyGeminiError,
  extractJsonObject,
  sanitizePromptText,
  // Circuit-breaker introspection (used by tests / diagnostics; no secrets).
  resetCircuitBreaker,
  circuitBreakerState,
  GENERATE_MODEL,
  EMBEDDING_MODEL,
  // Alternative (fallback) provider introspection — see fallbackProvider.js.
  hasFallbackProvider: fallbackProvider.hasFallbackProvider,
  resetFallbackCircuitBreaker: fallbackProvider.resetFallbackCircuitBreaker,
};
