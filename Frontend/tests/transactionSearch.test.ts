import test from 'node:test';
import assert from 'node:assert/strict';
import {
  matchesTransactionSearch,
  matchesTransactionName,
  matchesTransactionCategory,
} from '../src/lib/transactionSearch.ts';

/**
 * The View modal (Monthly History Table → View) exposes two independent
 * search boxes:
 *   1. transaction name — matches only the description (`note`)
 *   2. category — matches only the category name
 * so typing "grocery" in the category box lists every grocery-category
 * transaction of the month, while the name box never leaks category matches
 * (and vice versa). The Transactions page keeps the combined predicate.
 */

const groceries = { note: 'Weekly vegetables', category_name: 'Groceries' };
const salary = { note: 'Monthly salary credit', category_name: 'Salary' };

test('name search matches the transaction description only', () => {
  assert.equal(matchesTransactionName(groceries, 'vegetables'), true);
  assert.equal(matchesTransactionName(groceries, 'WEEKLY'), true); // case-insensitive
  assert.equal(matchesTransactionName(groceries, 'veget'), true); // substring
  assert.equal(matchesTransactionName({ note: 'Fruit and veggie' }, 'veggies'), true); // plural

  // The category must NOT leak into the name box…
  assert.equal(matchesTransactionName(groceries, 'grocer'), false);
  assert.equal(matchesTransactionName(salary, 'grocer'), false);
});

test('category search matches the category name only', () => {
  // Typing "grocery" in the category box finds every grocery transaction —
  // including the plural "Groceries" category (plain substring matching
  // would fail here: "groceries" does not contain "grocery").
  assert.equal(matchesTransactionCategory(groceries, 'grocery'), true);
  assert.equal(matchesTransactionCategory(groceries, 'GROCERIES'), true);

  // The reverse plural direction works too: "groceries" finds "Grocery".
  assert.equal(matchesTransactionCategory({ category_name: 'Grocery' }, 'groceries'), true);

  // …even when the transaction's own name never mentions the category…
  const mystery = { note: 'Weekly vegetables', category_name: 'Groceries' };
  assert.equal(matchesTransactionCategory(mystery, 'grocery'), true);

  // …and the transaction name must NOT leak into the category box.
  assert.equal(matchesTransactionCategory(groceries, 'vegetables'), false);
  assert.equal(matchesTransactionCategory(salary, 'salary credit'), false);
});

test('both searches treat an empty query as "no filtering"', () => {
  assert.equal(matchesTransactionName(groceries, ''), true);
  assert.equal(matchesTransactionName(groceries, '   '), true);
  assert.equal(matchesTransactionCategory(groceries, ''), true);
  assert.equal(matchesTransactionCategory(groceries, '   '), true);
});

test('both searches tolerate missing fields instead of throwing', () => {
  assert.equal(matchesTransactionName({}, 'anything'), false);
  assert.equal(matchesTransactionCategory({}, 'anything'), false);
  assert.equal(matchesTransactionName({ note: null }, 'anything'), false);
  assert.equal(matchesTransactionCategory({ category_name: null }, 'anything'), false);
  // Missing field + empty query still matches (no filtering).
  assert.equal(matchesTransactionName({}, ''), true);
  assert.equal(matchesTransactionCategory({}, ''), true);
});

test('the two boxes can be combined: name AND category both must match', () => {
  const rows = [groceries, salary];
  const both = rows.filter(
    (t) => matchesTransactionName(t, 'weekly') && matchesTransactionCategory(t, 'grocery'),
  );
  assert.deepEqual(both, [groceries]);

  const nothing = rows.filter(
    (t) => matchesTransactionName(t, 'salary') && matchesTransactionCategory(t, 'grocery'),
  );
  assert.deepEqual(nothing, []);
});

test('the combined Transactions-page predicate still matches name OR category', () => {
  assert.equal(matchesTransactionSearch(groceries, 'vegetables'), true);
  assert.equal(matchesTransactionSearch(groceries, 'grocer'), true); // category convenience
  assert.equal(matchesTransactionSearch(salary, 'salary'), true);
  assert.equal(matchesTransactionSearch(groceries, 'zzz'), false);
  assert.equal(matchesTransactionSearch(groceries, ''), true);
});
