import test from 'node:test';
import assert from 'node:assert/strict';
import { matchFormCommand } from '../src/lib/formCommands.ts';
import { todayISO } from '../src/lib/saviDom.ts';

/**
 * Form/input voice commands ("Enter 500", "Select Food category", "Save this
 * form"). The matcher is pure, so these tests pin down both halves of its
 * contract: explicit field verbs are recognised with the right field/value —
 * and business phrases ("add 500 for groceries") or currency-carrying edits
 * ("change the amount to ₹300") are never swallowed, so they keep flowing to
 * the AI transaction pipeline.
 */

test('recognises explicit field-entry commands', () => {
  assert.deepEqual(matchFormCommand('enter 500'), { kind: 'enter', value: '500', field: null });
  assert.deepEqual(matchFormCommand('type groceries'), {
    kind: 'enter',
    value: 'groceries',
    field: null,
  });
  assert.deepEqual(matchFormCommand('enter 500 for the amount'), {
    kind: 'enter',
    value: '500',
    field: 'amount',
  });
  assert.deepEqual(matchFormCommand('type zinger in the description'), {
    kind: 'enter',
    value: 'zinger',
    field: 'description',
  });
});

test('clearing, selecting and dating a field', () => {
  assert.deepEqual(matchFormCommand('clear this field'), { kind: 'clear-field', field: null });
  assert.deepEqual(matchFormCommand('clear the input'), { kind: 'clear-field', field: null });

  assert.deepEqual(matchFormCommand('select Food category'), {
    kind: 'select',
    value: 'Food',
    field: 'category',
  });
  assert.deepEqual(matchFormCommand('select Expense type'), {
    kind: 'select',
    value: 'Expense',
    field: 'type',
  });
  assert.deepEqual(matchFormCommand('choose Travel'), { kind: 'select', value: 'Travel', field: null });

  assert.deepEqual(matchFormCommand("choose today's date"), {
    kind: 'set-date',
    value: todayISO(),
    field: 'date',
  });
});

test('"change X to Y" edits a field, but never a currency amount', () => {
  assert.deepEqual(matchFormCommand('change amount to 800'), {
    kind: 'enter',
    value: '800',
    field: 'amount',
  });
  assert.deepEqual(matchFormCommand('change the amount to 800'), {
    kind: 'enter',
    value: '800',
    field: 'amount',
  });
  // A value carrying a currency is a transaction edit — the AI owns it.
  assert.equal(matchFormCommand('change the amount to ₹300'), null);
  assert.equal(matchFormCommand('change the amount to 300 rupees'), null);
});

test('form lifecycle commands', () => {
  assert.deepEqual(matchFormCommand('save this form'), { kind: 'submit' });
  assert.deepEqual(matchFormCommand('submit the form'), { kind: 'submit' });
  assert.deepEqual(matchFormCommand('reset the form'), { kind: 'reset' });
  assert.deepEqual(matchFormCommand('clear this form'), { kind: 'reset' });
  assert.deepEqual(matchFormCommand('move to the next field'), { kind: 'focus-next' });
  assert.deepEqual(matchFormCommand('move to the previous field'), { kind: 'focus-prev' });
  assert.deepEqual(matchFormCommand('tab to the next input'), { kind: 'focus-next' });
});

test('business, search and click phrases are never form commands', () => {
  for (const phrase of [
    'add 500 for groceries',
    'add ₹500 for groceries',
    'delete this transaction',
    'search for zinger',
    'filter by Food',
    'click save',
    'scroll down',
    '',
  ]) {
    assert.equal(matchFormCommand(phrase), null, `"${phrase}" must not be a form command`);
  }
});
