import test from 'node:test';
import assert from 'node:assert/strict';
import { matchVoiceNavigation, getSavableRoutes } from '../src/lib/voiceNavigation.ts';

/**
 * SAVI's voice→route parser is the only piece of the assistant that decides, on
 * its own, to move the user. These tests lock down the two things that matter:
 * it recognizes real navigation commands, and it never hijacks a financial
 * question, a mutation, or a follow-up (those must reach the AI backend instead).
 *
 * The mutation/general/follow-up paths themselves are executed by
 * `POST /api/ai/chat` and are covered by the backend test suite; here we only
 * prove the frontend router stays out of their way.
 */

test('routes navigation phrases to the existing dashboard routes', () => {
  const cases: Array<[string, string]> = [
    ['Open my transactions.', '/dashboard/transactions'],
    ['open transactions', '/dashboard/transactions'],
    ['go to budgets', '/dashboard/budgets'],
    ['show me my budgets', '/dashboard/budgets'],
    ['history dikhao', '/dashboard/history'],
    ['open my history', '/dashboard/history'],
    ['show me transaction history', '/dashboard/history'],
    ['budget', '/dashboard/budgets'],
    ['transactions', '/dashboard/transactions'],
    ['my transactions page', '/dashboard/transactions'],
    ['dashboard', '/dashboard'],
    ['go to settings', '/dashboard/settings'],
    ['settings kholo', '/dashboard/settings'],
    ['open my profile', '/dashboard/profile'],
    ['show me insights', '/dashboard/insights'],
    ['analytics', '/dashboard/analytics'],
    ['goal page dikhao', '/dashboard/goals'],
    ['return to dashboard', '/dashboard'],
    ['return to the dashboard', '/dashboard'],
  ];

  for (const [phrase, path] of cases) {
    const match = matchVoiceNavigation(phrase);
    assert.ok(match, `expected a navigation match for "${phrase}"`);
    assert.equal(match.path, path, `"${phrase}" should map to ${path}`);
  }
});

test('expense-creation phrases are never treated as navigation', () => {
  const phrases = [
    'Add 200 rupees for food.',
    'add 500 for groceries',
    'create a new expense',
    'log 100 rupees for travel',
    'naya expense add karo',
  ];

  for (const phrase of phrases) {
    assert.equal(
      matchVoiceNavigation(phrase),
      null,
      `"${phrase}" must reach the AI backend, not the router`,
    );
  }
});

test('transaction-edit phrases are never treated as navigation', () => {
  const phrases = [
    'Mera last transaction 500 kar do.',
    'edit the last transaction',
    'change the last expense to 300',
    'update my last transaction',
    'last transaction 250 kar do',
  ];

  for (const phrase of phrases) {
    assert.equal(
      matchVoiceNavigation(phrase),
      null,
      `"${phrase}" must reach the AI backend, not the router`,
    );
  }
});

test('deletion phrases are never treated as navigation', () => {
  const phrases = [
    'delete my last transaction',
    'remove KFC',
    'remove the last expense',
    'last transaction hata do',
    'delete it',
  ];

  for (const phrase of phrases) {
    assert.equal(
      matchVoiceNavigation(phrase),
      null,
      `"${phrase}" must reach the AI backend, not the router`,
    );
  }
});

test('general questions and follow-ups are never treated as navigation', () => {
  const phrases = [
    'How much did I spend this month?',
    'How much did I spend on my transactions this month?',
    'what is a budget?',
    'Explain SIP.',
    'what is my balance',
    'undo',
    'redo kar do',
    'total spending on transactions',
    'hello',
    // Follow-ups that belong to the previous turn's mutation/question.
    'yes',
    'haan',
    'today',
    'aaj',
    'kar do',
    '',
    '   ',
  ];

  for (const phrase of phrases) {
    assert.equal(
      matchVoiceNavigation(phrase),
      null,
      `"${phrase}" must not be treated as navigation`,
    );
  }
});

test('only exposes routes that exist in the app', () => {
  const allowed = new Set([
    '/dashboard',
    '/dashboard/transactions',
    '/dashboard/budgets',
    '/dashboard/analytics',
    '/dashboard/insights',
    '/dashboard/history',
    '/dashboard/goals',
    '/dashboard/profile',
    '/dashboard/settings',
  ]);

  const routes = getSavableRoutes();
  for (const route of routes) {
    assert.ok(allowed.has(route.path), `unexpected navigation route ${route.path}`);
  }
  assert.equal(routes.length, allowed.size);
});
