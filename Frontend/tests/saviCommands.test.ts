import test from 'node:test';
import assert from 'node:assert/strict';
import {
  matchCommandChain,
  matchLocalCommand,
  splitCommandChain,
} from '../src/lib/saviCommands.ts';

/**
 * The dispatcher is the single entry point SAVI runs every utterance through
 * before falling back to the AI backend. These tests lock down the two
 * properties the spec depends on:
 *
 *  1. Priority — each phrasing space resolves to its own layer (self → form →
 *     ui → filter → browser → scroll → nav), so a navigation or UI command can
 *     never trigger a transaction, and vice versa.
 *  2. All-or-nothing chains — a sequential utterance executes only when *every*
 *     segment is local; one AI segment sends the whole utterance to the AI
 *     untouched, so commands can never half-execute.
 */

test('routes each phrasing space to its own layer', () => {
  const cases: Array<[string, string]> = [
    ['close savi', 'self'],
    ['stop speaking', 'self'],
    ['enter 500', 'form'],
    ['select Food category', 'form'],
    ['save this form', 'form'],
    ['click add transaction', 'ui'],
    ['click on notifications', 'ui'],
    ['delete this transaction', 'ui'],
    ['search for zinger', 'filter'],
    ['filter by Food', 'filter'],
    ['sort by newest', 'filter'],
    ['refresh this page', 'browser'],
    ['go back', 'browser'],
    ['press escape', 'browser'],
    ['scroll down a lot', 'scroll'],
    ['keep scrolling down', 'scroll'],
    ['stop scrolling', 'scroll'],
    ['open transactions', 'nav'],
    ['return to dashboard', 'nav'],
    ['go to budgets', 'nav'],
  ];

  for (const [phrase, kind] of cases) {
    const match = matchLocalCommand(phrase);
    assert.ok(match, `expected a local command for "${phrase}"`);
    assert.equal(match.kind, kind, `"${phrase}" should be handled by the ${kind} layer`);
  }
});

test('business operations and questions fall through to the AI', () => {
  for (const phrase of [
    'add 500 for groceries',
    'add ₹2000 salary',
    'delete the Zinger transaction',
    'how much did I spend last month',
    'explain SIP',
    'what is my balance',
    '',
  ]) {
    assert.equal(matchLocalCommand(phrase), null, `"${phrase}" must reach the AI pipeline`);
  }
});

test('splits a spoken sequence into ordered segments', () => {
  assert.deepEqual(splitCommandChain('go to budgets, then scroll to the top'), [
    'go to budgets',
    'scroll to the top',
  ]);
  assert.deepEqual(splitCommandChain('scroll down, search for zinger, clear search'), [
    'scroll down',
    'search for zinger',
    'clear search',
  ]);
  assert.deepEqual(splitCommandChain('scroll down'), ['scroll down']);
  assert.deepEqual(splitCommandChain(''), []);
});

test('resolves a sequential command only when every segment is local', () => {
  const chain = matchCommandChain(
    'open transactions, search for Zinger, and scroll down a little',
  );
  assert.ok(chain, 'an all-local sequence must resolve as a chain');
  assert.equal(chain.length, 3);
  assert.deepEqual(
    chain.map((command) => command.kind),
    ['nav', 'filter', 'scroll'],
  );

  // One AI segment → the whole utterance goes to the AI untouched.
  assert.equal(matchCommandChain('add ₹500 for groceries and open transactions'), null);
  assert.equal(
    matchCommandChain('scroll down and explain what a SIP is'),
    null,
    'a mixed chain must never half-execute',
  );

  // A single command is not a chain.
  assert.equal(matchCommandChain('scroll down'), null);
});
