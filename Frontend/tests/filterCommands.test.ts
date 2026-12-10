import test from 'node:test';
import assert from 'node:assert/strict';
import { matchFilterCommand } from '../src/lib/filterCommands.ts';

/**
 * Search/filter/sort voice commands. These tests pin down that SAVI applies a
 * filter when the user asks for one ("filter by Food", "show this month's
 * transactions") — and that plain navigation ("show my transactions") and
 * analysis questions ("find out how much I spent") are never mistaken for a
 * filter, so they keep flowing to the router / AI pipeline.
 */

test('recognises searches and clears them', () => {
  assert.deepEqual(matchFilterCommand('search for zinger'), { kind: 'search', query: 'zinger' });
  assert.deepEqual(matchFilterCommand('search groceries'), { kind: 'search', query: 'groceries' });
  assert.deepEqual(matchFilterCommand('look up zinger'), { kind: 'search', query: 'zinger' });
  assert.deepEqual(matchFilterCommand('clear search'), { kind: 'clear-search' });
  assert.deepEqual(matchFilterCommand('clear the search box'), { kind: 'clear-search' });
});

test('recognises category, type and date filters', () => {
  assert.deepEqual(matchFilterCommand('filter by Food'), { kind: 'category', value: 'Food' });
  assert.deepEqual(matchFilterCommand('filter by category Travel'), {
    kind: 'category',
    value: 'Travel',
  });
  assert.deepEqual(matchFilterCommand('filter by income'), { kind: 'type', value: 'income' });
  assert.deepEqual(matchFilterCommand('filter by last month'), {
    kind: 'date-range',
    range: 'last-month',
  });
  assert.deepEqual(matchFilterCommand("show this month's transactions"), {
    kind: 'date-range',
    range: 'this-month',
  });
  assert.deepEqual(matchFilterCommand('show only income'), { kind: 'type', value: 'income' });
  assert.deepEqual(matchFilterCommand('show only expenses'), { kind: 'type', value: 'expense' });
  assert.deepEqual(matchFilterCommand('show transactions for this year'), {
    kind: 'date-range',
    range: 'this-year',
  });
});

test('recognises sort, amount and reset commands', () => {
  assert.deepEqual(matchFilterCommand('sort by newest'), { kind: 'sort', key: 'date', dir: 'desc' });
  assert.deepEqual(matchFilterCommand('sort by oldest'), { kind: 'sort', key: 'date', dir: 'asc' });
  assert.deepEqual(matchFilterCommand('sort by highest amount'), {
    kind: 'sort',
    key: 'amount',
    dir: 'desc',
  });
  assert.deepEqual(matchFilterCommand('sort by lowest price'), {
    kind: 'sort',
    key: 'amount',
    dir: 'asc',
  });
  assert.deepEqual(matchFilterCommand('show transactions above 500'), {
    kind: 'amount-above',
    value: 500,
  });
  assert.deepEqual(matchFilterCommand('remove all filters'), { kind: 'reset-filters' });
  assert.deepEqual(matchFilterCommand('clear all filters'), { kind: 'reset-filters' });
});

test('analysis questions are never hijacked as searches', () => {
  for (const phrase of [
    'find out how much I spent',
    'how much did I spend last month',
    'what is my balance',
    'show my transactions',
    'open transactions',
    'add 500 for groceries',
    '',
  ]) {
    assert.equal(matchFilterCommand(phrase), null, `"${phrase}" must not be a filter command`);
  }
});
