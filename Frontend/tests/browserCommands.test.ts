import test from 'node:test';
import assert from 'node:assert/strict';
import { matchBrowserCommand } from '../src/lib/browserCommands.ts';

/**
 * Browser-style commands, scoped strictly to SpendWise: reload, the app's own
 * history stack, in-page zoom, key presses and section-level movement. These
 * tests also prove navigation ("go to budgets") and scrolling ("scroll down")
 * are never mistaken for browser chrome, and that tab control — which the app
 * doesn't have — is reported honestly instead of faked.
 */

test('recognises page refresh and history commands', () => {
  assert.deepEqual(matchBrowserCommand('refresh'), { kind: 'refresh' });
  assert.deepEqual(matchBrowserCommand('refresh this page'), { kind: 'refresh' });
  assert.deepEqual(matchBrowserCommand('reload the page'), { kind: 'refresh' });
  assert.deepEqual(matchBrowserCommand('go back'), { kind: 'history', direction: 'back' });
  assert.deepEqual(matchBrowserCommand('go forward'), { kind: 'history', direction: 'forward' });
});

test('recognises zoom, key presses and section movement', () => {
  assert.deepEqual(matchBrowserCommand('zoom in'), { kind: 'zoom', delta: 1 });
  assert.deepEqual(matchBrowserCommand('zoom out'), { kind: 'zoom', delta: -1 });
  assert.deepEqual(matchBrowserCommand('reset the zoom'), { kind: 'zoom', delta: 0 });
  assert.deepEqual(matchBrowserCommand('press enter'), { kind: 'press-key', key: 'Enter' });
  assert.deepEqual(matchBrowserCommand('press escape'), { kind: 'press-key', key: 'Escape' });
  assert.deepEqual(matchBrowserCommand('hit the escape key'), {
    kind: 'press-key',
    key: 'Escape',
  });
  assert.deepEqual(matchBrowserCommand('go to the next section'), { kind: 'next-section' });
});

test('tab control is declared unsupported instead of faked', () => {
  assert.deepEqual(matchBrowserCommand('switch to the next tab'), {
    kind: 'unsupported',
    feature: 'tabs',
  });
});

test('navigation and scroll commands are never browser commands', () => {
  for (const phrase of [
    'open transactions',
    'go to budgets',
    'return to dashboard',
    'scroll down',
    'scroll to the top',
    'keep scrolling down',
    'add 500 for groceries',
    '',
  ]) {
    assert.equal(matchBrowserCommand(phrase), null, `"${phrase}" must not be a browser command`);
  }
});
