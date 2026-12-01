/**
 * Phase D mutation-intent routing regression tests (Phase 4).
 *
 * The original Phase D regexes matched bare topic nouns — "sip",
 * "subscription", "recurring", "rent" — so ordinary general questions like
 * "What is a SIP?" were routed into the transaction-mutation tool path,
 * paying two Gemini turns of latency for an answer that belonged on the
 * general conversation path.
 *
 * isTransactionMutationIntent must:
 *   - keep ALL of these GENERAL questions on the general path (false)
 *   - keep ALL of these genuine MUTATION commands on the tool path (true)
 *   - not disturb expense-creation or transaction-search intent routing
 *
 * Pure function — no DB, no network, no Gemini.
 *
 * Run with:  cd Backend && node --test tests/mutationIntent.test.js
 */
const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  isTransactionMutationIntent,
  isExpenseCreationIntent,
  isTransactionSearchIntent,
} = require('../services/aiChatService');

// ── Group 1: general questions that must NEVER enter the mutation workflow ──

const GENERAL_QUESTIONS = [
  'Who is Virat Kohli?',
  'What is a SIP?',
  'What is a SIP subscription?',
  'Why are subscriptions expensive?',
  'Explain cancel culture.',
  'What is recurring billing?',
  // Extra coverage beyond the required list — same failure class.
  'Who invented the mutual fund?',
  'What is recurring interest?',
  'How does a Netflix subscription work?',
  'What is rent advance?',
  'Why is my gym membership expensive?',
  'Tell me about SIP planning.',
  'Is a SIP better than an FD?',
  'hello',
  'What is compound interest?',
];

for (const q of GENERAL_QUESTIONS) {
  test(`general question stays general: ${JSON.stringify(q)}`, () => {
    assert.equal(
      isTransactionMutationIntent(q),
      false,
      `"${q}" must not be routed into the transaction mutation workflow`
    );
  });
}

// ── Group 2: genuine mutation requests that must keep the tool path ─────────

const MUTATION_REQUESTS = [
  'Delete my Netflix subscription.',
  'Cancel my recurring gym payment.',
  'Edit my last transaction.',
  'Change my grocery expense to ₹500.',
  // Phase D suite's original assertion + other genuine commands.
  'delete my 500 pizza expense',
  'delete last transaction',
  'Change my 500 food expense to 600',
  'update last transaction note',
  'disable my Netflix subscription',
  'show my recurring expenses',
  'remove 250 swiggy expense',
  'mera last transaction delete karo',
  'hatao ye 300 ka swiggy expense',
];

for (const q of MUTATION_REQUESTS) {
  test(`genuine mutation keeps the tool path: ${JSON.stringify(q)}`, () => {
    assert.equal(
      isTransactionMutationIntent(q),
      true,
      `"${q}" is a real mutation request and must route to the mutation workflow`
    );
  });
}

// ── Group 3: neighbouring intent routers must be undisturbed ────────────────

test('expense creation intent is unaffected by the mutation tightening', () => {
  assert.equal(isExpenseCreationIntent('I spent 85 on dosa today'), true);
  assert.equal(isExpenseCreationIntent('aaj maine 200 ka kharcha kiya'), true);
  assert.equal(isExpenseCreationIntent('What is a SIP?'), false);
});

test('transaction search intent is unaffected by the mutation tightening', () => {
  assert.equal(isTransactionSearchIntent('show my fuel expenses'), true);
  assert.equal(isTransactionSearchIntent('show my expense history'), true);
  assert.equal(isTransactionSearchIntent('What is a SIP subscription?'), false);
});

test('mutation intent does not claim expense-creation or search queries', () => {
  // Sanity: the routers still disagree where they should.
  assert.equal(isExpenseCreationIntent('Delete my Netflix subscription.'), false);
  assert.equal(isExpenseCreationIntent('What is a SIP?'), false);
  assert.equal(isTransactionSearchIntent('Delete my Netflix subscription.'), false);
  // "show my recurring expenses" is owned by the mutation router (the
  // manage_recurring tool lists them); the search router does not claim it,
  // and in handleAIChat the search check simply runs first and declines.
  assert.equal(isTransactionSearchIntent('show my recurring expenses'), false);
  assert.equal(isTransactionMutationIntent('show my recurring expenses'), true);
});
