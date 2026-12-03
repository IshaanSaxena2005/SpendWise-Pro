import test from 'node:test';
import assert from 'node:assert/strict';
import { matchUiAction, UI_ACTIONS } from '../src/lib/uiActions.ts';
import { matchVoiceNavigation } from '../src/lib/voiceNavigation.ts';
import { formatHeardCaption } from '../src/lib/saviVoice.ts';

/**
 * SAVI must tell three kinds of utterance apart:
 *  - a UI action ("click on Add Transaction") → press the real control,
 *  - navigation ("open settings") → change route,
 *  - a business operation ("add 100 for food") → run the AI transaction flow.
 *
 * These tests lock down the UI-action layer and, crucially, prove it never
 * swallows a business command or a navigation command. The actual DOM click is
 * exercised by `findUiActionElement` in the browser; here we cover the pure
 * routing decision plus the caption formatter.
 */

test('recognises the required spoken UI actions', () => {
  const cases: Array<[string, string]> = [
    ['Click on Add Transaction.', 'add-transaction'],
    ['click add transaction', 'add-transaction'],
    ['Click on Export CSV.', 'export-csv'],
    ['Click on Manage Recurring.', 'manage-recurring'],
    ['Click on New Goal.', 'new-goal'],
    ['Click on the notification bell.', 'notifications'],
    ['Click on the edit button for a transaction.', 'edit-transaction'],
    ['press the add transaction button', 'add-transaction'],
    ['tap on export csv', 'export-csv'],
  ];

  for (const [phrase, id] of cases) {
    const match = matchUiAction(phrase);
    assert.ok(match, `expected a UI-action match for "${phrase}"`);
    assert.equal(match.id, id, `"${phrase}" should target ${id}`);
  }
});

test('every action has a unique id, label and stable selector attribute', () => {
  const ids = new Set(UI_ACTIONS.map((action) => action.id));
  assert.equal(ids.size, UI_ACTIONS.length, 'action ids must be unique');

  for (const action of UI_ACTIONS) {
    assert.ok(action.label.trim().length > 0, `${action.id} needs a label`);
    assert.ok(action.attribute.trim().length > 0, `${action.id} needs a selector attribute`);
  }
});

test('business commands are never treated as a UI action', () => {
  const phrases = [
    'Add an expense of 100 rupees for food.',
    'add 200 rupees for food',
    'create a new expense of 500',
    'log 100 rupees for travel',
    'add an expense for food',
    'naya expense add karo',
    'Mera last transaction 500 kar do.',
    'change the last expense to 300',
  ];

  for (const phrase of phrases) {
    assert.equal(matchUiAction(phrase), null, `"${phrase}" must not be a UI action`);
  }
});

test('navigation commands are not UI actions and still route correctly', () => {
  const navCases: Array<[string, string]> = [
    ['Open Settings.', '/dashboard/settings'],
    ['Go to History.', '/dashboard/history'],
    ['Open Transactions.', '/dashboard/transactions'],
  ];

  for (const [phrase, path] of navCases) {
    assert.equal(matchUiAction(phrase), null, `"${phrase}" is navigation, not a click`);
    assert.equal(matchVoiceNavigation(phrase)?.path, path, `"${phrase}" should route to ${path}`);
  }
});

test('a UI click is never a transaction and a transaction is never a click', () => {
  // "click on Add Transaction" → a UI action, never navigation, never a creation.
  const click = 'Click on Add Transaction.';
  assert.equal(matchUiAction(click)?.id, 'add-transaction');
  assert.equal(matchVoiceNavigation(click), null);

  // "add an expense of 100 rupees for food" → neither; it must reach the AI
  // transaction workflow untouched.
  const business = 'add an expense of 100 rupees for food';
  assert.equal(matchUiAction(business), null);
  assert.equal(matchVoiceNavigation(business), null);
});

test('destructive and unknown click phrases never resolve to a UI action', () => {
  const phrases = [
    'click delete',
    'click on delete transaction',
    'click the remove button',
    'delete the last transaction',
  ];

  for (const phrase of phrases) {
    assert.equal(matchUiAction(phrase), null, `"${phrase}" must not resolve to a UI click`);
  }
});

test('formats the caption as currency without hiding mis-hearings', () => {
  assert.equal(
    formatHeardCaption('Add Zinger under Food for 100 rupees today'),
    'Add Zinger under Food for ₹100 today',
  );
  assert.equal(formatHeardCaption('add rs 250 for travel'), 'add ₹250 for travel');
  // A mis-hearing like "Singer" for "Zinger" must stay visible verbatim.
  assert.equal(
    formatHeardCaption('Add Singer under Food for 100 rupees'),
    'Add Singer under Food for ₹100',
  );
  assert.equal(formatHeardCaption('  just   some words  '), 'just some words');
});
