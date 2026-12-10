import test from 'node:test';
import assert from 'node:assert/strict';
import { isClarificationCancel, matchSelfCommand } from '../src/lib/saviSelfCommands.ts';

/**
 * Commands aimed at SAVI itself. They must be recognised before every other
 * matcher — but only when SAVI is genuinely the target: a bare "close" or
 * "stop" still belongs to whatever the user is looking at (a modal, the page),
 * never to the voice session.
 */

test('recognises speech and microphone controls', () => {
  assert.deepEqual(matchSelfCommand('stop speaking'), { kind: 'stop-speaking' });
  assert.deepEqual(matchSelfCommand('stop talking'), { kind: 'stop-speaking' });
  assert.deepEqual(matchSelfCommand('stop listening'), { kind: 'stop-listening' });
  assert.deepEqual(matchSelfCommand('pause the mic'), { kind: 'stop-listening' });
  assert.deepEqual(matchSelfCommand('start listening'), { kind: 'start-listening' });
  assert.deepEqual(matchSelfCommand('resume voice input'), { kind: 'start-listening' });
});

test('recognises reply and volume controls', () => {
  assert.deepEqual(matchSelfCommand('repeat that'), { kind: 'repeat' });
  assert.deepEqual(matchSelfCommand('say it again'), { kind: 'repeat' });
  assert.deepEqual(matchSelfCommand('speak louder'), { kind: 'louder' });
  assert.deepEqual(matchSelfCommand('volume up'), { kind: 'louder' });
});

test('close/minimize/restore require naming SAVI', () => {
  assert.deepEqual(matchSelfCommand('close SAVI'), { kind: 'close' });
  assert.deepEqual(matchSelfCommand('shut down savi'), { kind: 'close' });
  assert.deepEqual(matchSelfCommand('minimize yourself'), { kind: 'minimize' });
  assert.deepEqual(matchSelfCommand('hide savi'), { kind: 'minimize' });
  assert.deepEqual(matchSelfCommand('restore yourself'), { kind: 'restore' });
  assert.deepEqual(matchSelfCommand('bring back savi'), { kind: 'restore' });

  // Without SAVI's name these belong to the page (e.g. the Close button).
  assert.equal(matchSelfCommand('close'), null);
  assert.equal(matchSelfCommand('stop'), null);
  assert.equal(matchSelfCommand('minimize'), null);
});

test('never claims ordinary page commands as its own', () => {
  for (const phrase of [
    'scroll down',
    'open transactions',
    'click close',
    'search for zinger',
    'add 500 for groceries',
    'how much did I spend',
    '',
  ]) {
    assert.equal(matchSelfCommand(phrase), null, `"${phrase}" must not be a self command`);
  }
});

test('recognises a spoken "never mind" answer to a clarification', () => {
  assert.equal(isClarificationCancel('never mind'), true);
  assert.equal(isClarificationCancel('cancel'), true);
  assert.equal(isClarificationCancel('forget it'), true);
  assert.equal(isClarificationCancel('nope'), true);
  // A real answer (an ordinal) is not a cancellation.
  assert.equal(isClarificationCancel('second'), false);
  assert.equal(isClarificationCancel('scroll down'), false);
});
