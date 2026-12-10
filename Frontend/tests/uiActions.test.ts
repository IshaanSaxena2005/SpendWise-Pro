import test from 'node:test';
import assert from 'node:assert/strict';
import { matchUiAction, parseOrdinal, UI_ACTIONS } from '../src/lib/uiActions.ts';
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
 * exercised by `resolveUiActionElement` in the browser; here we cover the pure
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

  const attributes = new Set<string>();
  for (const action of UI_ACTIONS) {
    assert.ok(action.label.trim().length > 0, `${action.id} needs a label`);
    assert.ok(action.aliases.length > 0, `${action.id} needs at least one alias`);
    // A `data-savi-action` selector is optional (name-only actions like Save
    // resolve through their accessible name) — but when present it must be a
    // unique, stable slug.
    if (action.attribute) {
      assert.match(action.attribute, /^[a-z][a-z0-9-]*$/, `${action.id} attribute must be a slug`);
      assert.ok(!attributes.has(action.attribute), `duplicate attribute ${action.attribute}`);
      attributes.add(action.attribute);
    }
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

test('click-style deletes resolve, named deletions stay with the AI', () => {
  // An explicit spoken click on the Delete control resolves to the real
  // button (the safe confirm + verification flow lives in the component).
  assert.equal(matchUiAction('click delete')?.id, 'delete');
  assert.equal(matchUiAction('click on delete transaction')?.id, 'delete');
  assert.equal(matchUiAction('click the remove button')?.id, 'delete');
  assert.equal(matchUiAction('press the delete button')?.id, 'delete');

  // Explicit lifecycle phrases work without a click verb…
  assert.equal(matchUiAction('delete this transaction')?.id, 'delete');
  assert.equal(matchUiAction('edit this transaction')?.id, 'edit-transaction');
  assert.equal(matchUiAction('edit my last transaction')?.id, 'edit-transaction');
  assert.equal(matchUiAction('edit my last transaction')?.ordinal, 'last');

  // …but a named or "last" deletion is a business operation for the AI.
  assert.equal(matchUiAction('delete the last transaction'), null);
  assert.equal(matchUiAction('delete the Zinger transaction'), null);
});

test('ordinary button clicks resolve through the shared registry', () => {
  const cases: Array<[string, string]> = [
    ['click save', 'save'],
    ['press the cancel button', 'cancel'],
    ['click apply', 'apply'],
    ['click clear', 'clear'],
    ['click close', 'close'],
    ['click view all', 'view-all'],
    ['click next', 'next'],
    ['press previous', 'previous'],
    ['click add budget', 'add-budget'],
  ];
  for (const [phrase, id] of cases) {
    assert.equal(matchUiAction(phrase)?.id, id, `"${phrase}" should target ${id}`);
  }
});

test('parses ordinals for "which one" clicks and clarification answers', () => {
  const match = matchUiAction('click the second edit button');
  assert.ok(match);
  assert.equal(match.ordinal, 2);

  assert.equal(parseOrdinal('the third one'), 3);
  assert.equal(parseOrdinal('last'), 'last');
  assert.equal(parseOrdinal('number 4'), 4);
  assert.equal(parseOrdinal('2'), 2);
  assert.equal(parseOrdinal('scroll down'), null);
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
