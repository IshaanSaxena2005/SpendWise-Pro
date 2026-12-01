/**
 * Gemini reliability tests (Phase 3): global ladder deadline + circuit breaker.
 *
 * geminiService.generateContent previously had NO overall bound on the
 * four-model ladder — 4 attempts x 15s timeouts + 503 retry sleeps could
 * exceed 60s before a generic fallback was returned, and every subsequent
 * request paid the same cost while the provider was down.
 *
 * These tests drive generateContent directly with axios stubbed (no network,
 * no quota). They verify:
 *   - all models failing / HTTP 503 / later-model success (ladder intact)
 *   - the global deadline bounds the complete ladder
 *   - the breaker opens after a complete ladder failure
 *   - the breaker fails fast while open, then recovers after the cooldown
 *   - concurrent calls cannot corrupt breaker state
 *
 * Run with:  cd Backend && node --test tests/geminiReliability.test.js
 */
const { test, beforeEach, afterEach, after } = require('node:test');
const assert = require('node:assert/strict');

require('dotenv').config();

// Presence-only check; any non-empty value drives the ladder.
process.env.GEMINI_API_KEY = process.env.GEMINI_API_KEY || 'test_key_for_reliability_only';

// Stub axios.post BEFORE geminiService is loaded — it captures the module object.
const axios = require('axios');
let calls = [];
let handler = null;

const realPost = axios.post;
axios.post = async (url, body, config) => {
  const model = /\/models\/([^:]+):generateContent/.exec(url)?.[1] || 'unknown';
  calls.push({ model, url, body, config });
  return handler(model, calls.length, config);
};

const {
  generateContent,
  resetCircuitBreaker,
  circuitBreakerState,
} = require('../services/geminiService');

const LADDER = (() => {
  const src = require('node:fs').readFileSync(
    require('node:path').join(__dirname, '..', 'services', 'geminiService.js'),
    'utf8'
  );
  const match = src.match(/GENERATE_MODELS\s*=\s*\[([^\]]+)\]/);
  return match[1].split(',').map((s) => s.trim().replace(/^['"]|['"]$/g, ''));
})();

const timeoutError = (ms) => {
  const err = new Error(`timeout of ${ms}ms exceeded`);
  err.code = 'ECONNABORTED';
  err.config = { timeout: ms };
  return err;
};

const httpError = (status, message, googleStatus = null) => {
  const err = new Error(message);
  err.response = { status, data: { error: { code: status, message, status: googleStatus } } };
  return err;
};

const okResponse = (text) => ({
  status: 200,
  data: { candidates: [{ content: { parts: [{ text }] } }], usageMetadata: null },
});

const savedEnv = {};
function setEnv(name, value) {
  if (!(name in savedEnv)) savedEnv[name] = process.env[name];
  process.env[name] = value;
}

beforeEach(() => {
  calls = [];
  handler = () => okResponse('{"answer":"ok","confidence":90,"category":"general"}');
  resetCircuitBreaker();
});

afterEach(() => {
  // Restore any env override a test installed, and never leak breaker state.
  for (const [name, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
    delete savedEnv[name];
  }
  resetCircuitBreaker();
});

after(() => {
  axios.post = realPost;
});

// ── Ladder behaviour preserved ───────────────────────────────────────────────

test('all models timing out fails cleanly with reason TIMEOUT and reports the last model', async () => {
  handler = () => {
    throw timeoutError(8000);
  };

  const res = await generateContent({ prompt: 'hello' });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'TIMEOUT');
  assert.equal(res.model, LADDER[LADDER.length - 1]);
  assert.equal(res.httpStatus, null);
  assert.deepEqual(calls.map((c) => c.model), LADDER, 'every model was attempted exactly once');
});

test('HTTP 503 still retries once on the same model, then falls through', async () => {
  handler = (model, n) => {
    if (n <= 2) throw httpError(503, 'The model is overloaded. Please try again later.', 'UNAVAILABLE');
    return okResponse('{"answer":"after retry","confidence":90,"category":"general"}');
  };

  const res = await generateContent({ prompt: 'hello' });

  assert.equal(res.ok, true);
  assert.deepEqual(calls.map((c) => c.model), [LADDER[0], LADDER[0], LADDER[1]]);
});

test('a later model answers successfully (fallback preserved)', async () => {
  handler = (model, n) => {
    if (n === 1) throw timeoutError(8000);
    return okResponse('{"answer":"recovered","confidence":90,"category":"general"}');
  };

  const res = await generateContent({ prompt: 'hello' });

  assert.equal(res.ok, true);
  assert.equal(res.model, LADDER[1]);
  assert.deepEqual(calls.map((c) => c.model), [LADDER[0], LADDER[1]]);
  // Success must leave the breaker closed.
  assert.equal(circuitBreakerState(), 'closed');
});

// ── Global deadline ──────────────────────────────────────────────────────────

test('the global deadline bounds the complete ladder (no 60s+ worst case)', async () => {
  setEnv('GEMINI_LADDER_DEADLINE_MS', '600');

  let inFlight = 0;
  let maxInFlight = 0;
  handler = async () => {
    inFlight++;
    maxInFlight = Math.max(maxInFlight, inFlight);
    // Each attempt stalls longer than the whole remaining deadline.
    await new Promise((resolve) => setTimeout(resolve, 400));
    inFlight--;
    throw timeoutError(400);
  };

  const startedAt = Date.now();
  const res = await generateContent({ prompt: 'hello' });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(res.ok, false);
  // The original provider failure (a per-attempt TIMEOUT) is preserved as the
  // reason; the ladder deadline is reported as a separate diagnostic field
  // instead of clobbering it.
  assert.equal(res.reason, 'TIMEOUT');
  assert.equal(res.deadlineExceeded, true);
  // Generous ceiling: deadline (600ms) + one in-flight attempt tail (<400ms).
  assert.ok(
    elapsedMs < 2500,
    `ladder must be bounded by the global deadline; took ${elapsedMs}ms`
  );
  assert.ok(
    calls.length < LADDER.length,
    `deadline must stop the ladder before every model is drained (saw ${calls.length} calls)`
  );
  assert.ok(maxInFlight <= 1, 'attempts must be sequential, never concurrent');
});

test('per-attempt timeout is clipped to the remaining deadline budget', async () => {
  setEnv('GEMINI_LADDER_DEADLINE_MS', '5000');
  setEnv('GEMINI_TIMEOUT_MS', '8000');

  handler = () => okResponse('{"answer":"ok","confidence":90,"category":"general"}');

  await generateContent({ prompt: 'hello', timeoutMs: 15000 });

  assert.equal(calls.length, 1);
  // Caller asked for 15000ms but only ~5000ms of ladder budget exists
  // (minus the few ms spent building the request).
  const granted = calls[0].config.timeout;
  assert.ok(
    granted <= 5000 && granted > 4000,
    `attempt timeout must be clipped to the deadline, got ${granted}ms`
  );
});

// ── Circuit breaker ──────────────────────────────────────────────────────────

test('a complete ladder failure opens the breaker', async () => {
  handler = () => {
    throw timeoutError(8000);
  };

  const res = await generateContent({ prompt: 'hello' });

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'TIMEOUT');
  assert.equal(circuitBreakerState(), 'open', 'exhausting the ladder must open the breaker');
  assert.equal(res.breakerState, 'open');
});

test('while open, further calls fail fast with CIRCUIT_OPEN and make zero network calls', async () => {
  handler = () => {
    throw timeoutError(8000);
  };
  await generateContent({ prompt: 'first' }); // exhausts the ladder -> open
  calls = [];

  const startedAt = Date.now();
  const res = await generateContent({ prompt: 'second' });
  const elapsedMs = Date.now() - startedAt;

  assert.equal(res.ok, false);
  assert.equal(res.reason, 'CIRCUIT_OPEN');
  assert.equal(calls.length, 0, 'an open breaker must not touch the network');
  assert.ok(elapsedMs < 100, `fail-fast expected, took ${elapsedMs}ms`);
});

test('the breaker recovers after the cooldown (half-open trial allows a real request)', async () => {
  setEnv('GEMINI_BREAKER_COOLDOWN_MS', '150');

  handler = () => {
    throw timeoutError(8000);
  };
  await generateContent({ prompt: 'first' }); // ladder exhausted -> open
  assert.equal(circuitBreakerState(), 'open');

  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(circuitBreakerState(), 'half-open', 'cooldown expiry must move the breaker to half-open');

  // Provider healthy again: the trial request succeeds and closes the breaker.
  handler = () => okResponse('{"answer":"recovered","confidence":90,"category":"general"}');
  calls = [];
  const res = await generateContent({ prompt: 'retry after cooldown' });

  assert.equal(res.ok, true, 'a half-open trial must be allowed through');
  assert.equal(calls.length, 1, 'the trial performs exactly one real attempt');
  assert.equal(circuitBreakerState(), 'closed', 'success after cooldown must close the breaker');
});

test('a failed half-open trial re-opens the breaker for another cooldown', async () => {
  setEnv('GEMINI_BREAKER_COOLDOWN_MS', '150');

  handler = () => {
    throw timeoutError(8000);
  };
  await generateContent({ prompt: 'first' }); // open

  await new Promise((resolve) => setTimeout(resolve, 200)); // -> half-open
  await generateContent({ prompt: 'trial that fails' }); // ladder fails again

  assert.equal(circuitBreakerState(), 'open', 'a failed trial must re-open the breaker');
});

test('concurrent calls while open all fail fast without network calls or state corruption', async () => {
  handler = () => {
    throw timeoutError(8000);
  };
  await generateContent({ prompt: 'open the breaker' });
  assert.equal(circuitBreakerState(), 'open');
  calls = [];

  const results = await Promise.all(
    Array.from({ length: 8 }, (_, i) => generateContent({ prompt: `concurrent ${i}` }))
  );

  assert.equal(calls.length, 0, 'no concurrent request may reach the network while open');
  for (const res of results) {
    assert.equal(res.ok, false);
    assert.equal(res.reason, 'CIRCUIT_OPEN');
  }
  assert.equal(circuitBreakerState(), 'open', 'concurrent failures must not corrupt breaker state');
});

test('concurrent calls on a healthy service all succeed and leave the breaker closed', async () => {
  handler = async () => {
    await new Promise((resolve) => setTimeout(resolve, 5));
    return okResponse('{"answer":"ok","confidence":90,"category":"general"}');
  };

  const results = await Promise.all(
    Array.from({ length: 6 }, (_, i) => generateContent({ prompt: `healthy ${i}` }))
  );

  for (const res of results) {
    assert.equal(res.ok, true);
  }
  assert.equal(circuitBreakerState(), 'closed');
  assert.equal(calls.length, 6, 'each concurrent call performs its own attempt');
});

test('breaker telemetry carries no secrets in the failure payload', async () => {
  handler = () => {
    throw timeoutError(8000);
  };
  await generateContent({ prompt: 'hello' });
  const res = await generateContent({ prompt: 'hello again' });

  const serialized = JSON.stringify(res);
  assert.ok(!serialized.includes(process.env.GEMINI_API_KEY), 'never leak the API key');
  assert.ok(!/key=/i.test(serialized), 'never leak a key query parameter');
});
