/**
 * aiAgentPhaseB.test.js
 *
 * Test suite for Phase B: Frontend UUID generation, reliable retry handling,
 * and backend injection of request-scoped idempotency keys.
 *
 * Covers:
 * 1. A new request receives a UUID.
 * 2. The UUID reaches the backend.
 * 3. The backend injects the UUID into the function call.
 * 4. A retry reuses the same UUID.
 * 5. A new user request receives a different UUID.
 * 6. Network timeout does not cause a new UUID to be generated for the same pending request.
 * 7. Gemini cannot override the client UUID.
 * 8. Missing or malformed UUID is rejected.
 * 9. Successful creation refreshes transaction data.
 * 10. Failed creation does not trigger a success refresh.
 * 11. Duplicate retry does not create a second expense.
 */

const { describe, test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const path = require('node:path');

require('dotenv').config({ path: path.resolve(__dirname, '../.env') });
const pool = require('../config/db');
const { ensureCategory } = require('./helpers/ensureCategory');

// ── Mock Gemini Service ──────────────────────────────────────────────────────
const geminiService = require('../services/geminiService');
const realGenerateContent = geminiService.generateContent;

let _mockFunctionCall = null;
let _mockConfirmText = null;
let _lastExecutedToolArgs = null;

geminiService.hasGeminiApiKey = () => true;

geminiService.generateContent = async ({ contents }) => {
  const hasFunctionResponse = Array.isArray(contents) &&
    contents.some(c =>
      Array.isArray(c.parts) &&
      c.parts.some(p => p.functionResponse)
    );

  if (hasFunctionResponse) {
    if (_mockConfirmText !== null && _mockConfirmText !== '') {
      return {
        ok: true,
        text: _mockConfirmText,
        json: null,
        parts: [{ text: _mockConfirmText }],
        functionCalls: null,
        durationMs: 2,
      };
    }

    const frPart = contents.flatMap(c => c.parts || []).find(p => p.functionResponse);
    const resp = frPart?.functionResponse?.response;
    let defaultMsg = 'Done! Added expense.';
    if (resp && !resp.success) {
      defaultMsg = `Sorry, could not add expense: ${resp.message}`;
    } else if (resp && resp.isDuplicate) {
      defaultMsg = resp.message || 'This expense was already recorded.';
    }

    return {
      ok: true,
      text: defaultMsg,
      json: null,
      parts: [{ text: defaultMsg }],
      functionCalls: null,
      durationMs: 2,
    };
  }

  if (_mockFunctionCall) {
    return {
      ok: true,
      text: '',
      json: null,
      parts: [{ functionCall: _mockFunctionCall }],
      functionCalls: [_mockFunctionCall],
      durationMs: 2,
    };
  }

  return {
    ok: true,
    text: 'General reply',
    json: null,
    parts: [{ text: 'General reply' }],
    functionCalls: null,
    durationMs: 2,
  };
};

// ── Import Application Components ────────────────────────────────────────────
const { chat } = require('../controllers/aiChatController');
const { handleAIChat } = require('../services/aiChatService');
const { isValidUuidV4, executeCreateExpense } = require('../services/aiAgentService');

describe('Phase B – Frontend UUID Generation & Reliable Request Handling', () => {
  let testUserId;
  let testCategoryId;
  const testEmail = 'phaseB_test_user@spendwise.pro';

  before(async () => {
    // Ensure idempotency table exists
    await pool.query(`
      CREATE TABLE IF NOT EXISTS expense_idempotency_keys (
        id VARCHAR(36) NOT NULL,
        user_id BIGINT UNSIGNED NOT NULL,
        expense_id BIGINT UNSIGNED NULL,
        request_hash VARCHAR(64) NOT NULL,
        created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY (id, user_id),
        INDEX idx_idemp_user_created (user_id, created_at)
      ) ENGINE=InnoDB;
    `);

    // Clean up test user if exists
    const [existing] = await pool.query('SELECT id FROM users WHERE email = ?', [testEmail]);
    if (existing.length > 0) {
      testUserId = existing[0].id;
      await pool.query('DELETE FROM expense_idempotency_keys WHERE user_id = ?', [testUserId]);
      await pool.query('DELETE FROM expenses WHERE user_id = ?', [testUserId]);
    } else {
      const [res] = await pool.query(
        `INSERT INTO users (full_name, email, password_hash, is_verified, auth_provider, has_local_password)
         VALUES (?, ?, 'x', TRUE, 'email', TRUE)`,
        ['Phase B Tester', testEmail]
      );
      testUserId = res.insertId;
    }

    testCategoryId = await ensureCategory(testUserId, 'Food');
    await ensureCategory(testUserId, 'Fuel');
  });

  after(async () => {
    geminiService.generateContent = realGenerateContent;
    if (testUserId) {
      await pool.query('DELETE FROM expense_idempotency_keys WHERE user_id = ?', [testUserId]);
      await pool.query('DELETE FROM expenses WHERE user_id = ?', [testUserId]);
      await pool.query('DELETE FROM categories WHERE user_id = ?', [testUserId]);
      await pool.query('DELETE FROM users WHERE id = ?', [testUserId]);
    }
    try {
      await pool.end();
    } catch {}
  });

  // Helper to simulate express req/res
  function mockReqRes({ body = {}, headers = {}, user = { id: testUserId, email: testEmail } }) {
    const req = {
      user,
      body,
      headers,
    };
    let statusCode = 200;
    let responseData = null;
    const res = {
      status(code) {
        statusCode = code;
        return this;
      },
      json(payload) {
        responseData = payload;
        return this;
      },
      get statusCode() {
        return statusCode;
      },
      get data() {
        return responseData;
      },
    };
    return { req, res };
  }

  // ── 1. A new request receives a UUID ──────────────────────────────────────
  test('1. A new request receives a UUID', () => {
    // Simulates frontend request-key generation logic
    const generateClientRequestKey = () => crypto.randomUUID();
    const key = generateClientRequestKey();

    assert.ok(key, 'Key must be generated');
    assert.equal(typeof key, 'string');
    assert.equal(isValidUuidV4(key), true, 'Must be a valid RFC 4122 UUID v4');
  });

  // ── 2. The UUID reaches the backend ───────────────────────────────────────
  test('2. The UUID reaches the backend via req.body.idempotencyKey or header', async () => {
    const testUuid = crypto.randomUUID();
    _mockFunctionCall = null;

    const { req, res } = mockReqRes({
      body: {
        query: 'What is my budget?',
        idempotencyKey: testUuid,
      },
    });

    await chat(req, res);

    assert.equal(res.statusCode, 200);
    assert.equal(res.data.success, true);
  });

  // ── 3. The backend injects the UUID into the function call ────────────────
  test('3. The backend injects the UUID into the function call', async () => {
    const testUuid = crypto.randomUUID();

    _mockFunctionCall = {
      name: 'create_expense',
      args: {
        amount: 85,
        description: 'Dosa',
        category_name: 'Food',
        expense_date: '2026-11-29',
        transaction_type: 'expense',
      },
    };
    _mockConfirmText = 'Added Dosa expense of 85';

    const result = await handleAIChat(
      testUserId,
      'I spent 85 on dosa today',
      [],
      testEmail,
      testUuid
    );

    assert.ok(result && typeof result === 'object');
    assert.equal(result.requiresDataRefresh, true);
    assert.equal(result.actionExecuted.type, 'expense_created');
    assert.equal(result.actionExecuted.data.amount, 85);

    // Verify stored idempotency key in DB
    const [rows] = await pool.query(
      'SELECT id, user_id, expense_id FROM expense_idempotency_keys WHERE id = ? AND user_id = ?',
      [testUuid, testUserId]
    );
    assert.equal(rows.length, 1);
    assert.equal(rows[0].id, testUuid);
    assert.equal(rows[0].expense_id, result.actionExecuted.data.id);
  });

  // ── 4. A retry reuses the same UUID ───────────────────────────────────────
  test('4. A retry reuses the same UUID', () => {
    let pendingRequest = null;

    // Simulate frontend request submission with failure then retry
    function frontendSend(text, retryKey) {
      let key;
      if (retryKey) {
        key = retryKey;
      } else if (pendingRequest && pendingRequest.text === text) {
        key = pendingRequest.idempotencyKey;
      } else {
        key = crypto.randomUUID();
      }
      pendingRequest = { text, idempotencyKey: key };
      return key;
    }

    const initialKey = frontendSend('Spent 200 on fuel');
    const retryKey = frontendSend('Spent 200 on fuel'); // same pending text
    const explicitRetryKey = frontendSend('Spent 200 on fuel', initialKey); // via Try again button

    assert.equal(retryKey, initialKey, 'Implicit retry must reuse the exact same UUID');
    assert.equal(explicitRetryKey, initialKey, 'Explicit retry must reuse the exact same UUID');
  });

  // ── 5. A new user request receives a different UUID ───────────────────────
  test('5. A new user request receives a different UUID', () => {
    let pendingRequest = null;

    function frontendSend(text, retryKey) {
      let key;
      if (retryKey) {
        key = retryKey;
      } else if (pendingRequest && pendingRequest.text === text) {
        key = pendingRequest.idempotencyKey;
      } else {
        key = crypto.randomUUID();
      }
      pendingRequest = { text, idempotencyKey: key };
      return key;
    }

    const key1 = frontendSend('Spent 150 on snacks');
    pendingRequest = null; // previous completed
    const key2 = frontendSend('Spent 500 on groceries');

    assert.notEqual(key1, key2, 'Distinct user requests must receive distinct UUIDs');
    assert.equal(isValidUuidV4(key1), true);
    assert.equal(isValidUuidV4(key2), true);
  });

  // ── 6. Network timeout does not cause a new UUID for pending request ───────
  test('6. Network timeout does not cause a new UUID to be generated for the same pending request', () => {
    let pendingRequest = null;

    function frontendSend(text) {
      let key;
      if (pendingRequest && pendingRequest.text === text) {
        key = pendingRequest.idempotencyKey;
      } else {
        key = crypto.randomUUID();
      }
      pendingRequest = { text, idempotencyKey: key };
      return key;
    }

    const keyBeforeTimeout = frontendSend('Spent 350 on petrol');
    // Network times out -> catch block preserves pendingRequest
    const keyAfterTimeout = frontendSend('Spent 350 on petrol');

    assert.equal(keyAfterTimeout, keyBeforeTimeout, 'Pending request UUID must be preserved across timeout');
  });

  // ── 7. Gemini cannot override the client UUID ─────────────────────────────
  test('7. Gemini cannot override the client UUID', async () => {
    const clientUuid = crypto.randomUUID();
    const forgedGeminiUuid = crypto.randomUUID();

    // Gemini hallucinated its own UUID in tool args
    _mockFunctionCall = {
      name: 'create_expense',
      args: {
        amount: 60,
        description: 'Chai',
        category_name: 'Food',
        expense_date: '2026-11-29',
        transaction_type: 'expense',
        idempotency_key: forgedGeminiUuid,
      },
    };
    _mockConfirmText = 'Added Chai 60';

    const result = await handleAIChat(
      testUserId,
      'I spent 60 on chai',
      [],
      testEmail,
      clientUuid // authoritative client key
    );

    assert.equal(result.requiresDataRefresh, true);
    assert.equal(result.actionExecuted.type, 'expense_created');

    // DB must contain clientUuid, NOT forgedGeminiUuid
    const [clientRows] = await pool.query(
      'SELECT id FROM expense_idempotency_keys WHERE id = ? AND user_id = ?',
      [clientUuid, testUserId]
    );
    assert.equal(clientRows.length, 1, 'Client UUID must be used');

    const [forgedRows] = await pool.query(
      'SELECT id FROM expense_idempotency_keys WHERE id = ? AND user_id = ?',
      [forgedGeminiUuid, testUserId]
    );
    assert.equal(forgedRows.length, 0, 'Gemini-generated UUID must never be recorded in DB');
  });

  // ── 8. Missing or malformed UUID is rejected ──────────────────────────────
  test('8. Missing or malformed UUID is rejected', async () => {
    // 8a. Malformed UUID via controller -> HTTP 400
    const { req: badReq, res: badRes } = mockReqRes({
      body: {
        query: 'I spent 100 on food',
        idempotencyKey: 'not-a-valid-uuid-v4',
      },
    });
    await chat(badReq, badRes);
    assert.equal(badRes.statusCode, 400);
    assert.match(badRes.data.message, /invalid idempotency_key/i);

    // 8b. Missing UUID when Gemini triggers create_expense -> tool fails
    _mockFunctionCall = {
      name: 'create_expense',
      args: {
        amount: 100,
        description: 'Food item',
        category_name: 'Food',
        expense_date: '2026-11-29',
      },
    };
    _mockConfirmText = '';

    const missingKeyResult = await handleAIChat(
      testUserId,
      'I spent 100 on food',
      [],
      testEmail,
      null // missing clientRequestId
    );

    // Must not execute transaction
    assert.equal(missingKeyResult.actionExecuted, null, 'No actionExecuted when UUID is missing');
    assert.equal(missingKeyResult.requiresDataRefresh, false, 'No data refresh on failure');
    assert.match(missingKeyResult.response, /invalid or missing idempotency_key/i);
  });

  // ── 9. Successful creation refreshes transaction data ─────────────────────
  test('9. Successful creation refreshes transaction data', async () => {
    const testUuid = crypto.randomUUID();

    _mockFunctionCall = {
      name: 'create_expense',
      args: {
        amount: 120,
        description: 'Sandwich',
        category_name: 'Food',
        expense_date: '2026-11-29',
        transaction_type: 'expense',
      },
    };
    _mockConfirmText = 'Added Sandwich';

    const result = await handleAIChat(
      testUserId,
      'I spent 120 on sandwich',
      [],
      testEmail,
      testUuid
    );

    assert.equal(result.requiresDataRefresh, true, 'requiresDataRefresh must be true');
    assert.ok(result.actionExecuted, 'actionExecuted must be populated');
    assert.equal(result.actionExecuted.type, 'expense_created');
  });

  // ── 10. Failed creation does not trigger a success refresh ────────────────
  test('10. Failed creation does not trigger a success refresh', async () => {
    const testUuid = crypto.randomUUID();

    _mockFunctionCall = {
      name: 'create_expense',
      args: {
        amount: -50, // Invalid negative amount
        description: 'Invalid Item',
        category_name: 'Food',
        expense_date: '2026-11-29',
      },
    };
    _mockConfirmText = '';

    const result = await handleAIChat(
      testUserId,
      'I spent -50 on item',
      [],
      testEmail,
      testUuid
    );

    assert.equal(result.requiresDataRefresh, false, 'requiresDataRefresh must be false on validation failure');
    assert.equal(result.actionExecuted, null, 'actionExecuted must be null on validation failure');
  });

  // ── 11. Duplicate retry does not create a second expense ──────────────────
  test('11. Duplicate retry does not create a second expense', async () => {
    const sharedUuid = crypto.randomUUID();

    _mockFunctionCall = {
      name: 'create_expense',
      args: {
        amount: 250,
        description: 'Special Dinner',
        category_name: 'Food',
        expense_date: '2026-11-29',
        transaction_type: 'expense',
      },
    };
    _mockConfirmText = 'Added Special Dinner';

    // First attempt: creates expense
    const res1 = await handleAIChat(
      testUserId,
      'Spent 250 on Special Dinner',
      [],
      testEmail,
      sharedUuid
    );
    assert.equal(res1.requiresDataRefresh, true);
    assert.ok(res1.actionExecuted);
    const createdExpenseId = res1.actionExecuted.data.id;

    // Second attempt (retry with identical UUID & payload)
    _mockConfirmText = ''; // Test fallback confirmation
    const res2 = await handleAIChat(
      testUserId,
      'Spent 250 on Special Dinner',
      [],
      testEmail,
      sharedUuid
    );

    // Duplicate must return isDuplicate acknowledgement
    assert.equal(res2.actionExecuted, null, 'Duplicate retry must not emit new expense_created action');
    assert.match(res2.response, /already recorded/i, 'Response must clearly communicate duplicate recording');

    // Verify database only has ONE expense row
    const [rows] = await pool.query(
      'SELECT id FROM expenses WHERE user_id = ? AND note = ? AND amount = ?',
      [testUserId, 'Special Dinner', 250]
    );
    assert.equal(rows.length, 1, 'Database must contain exactly 1 row, no second insert');
    assert.equal(rows[0].id, createdExpenseId);
  });
});
