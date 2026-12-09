import test from 'node:test';
import assert from 'node:assert/strict';
import { matchScrollCommand } from '../src/lib/scrollCommand.ts';

/**
 * SAVI's scroll parser is the piece that decides, on its own, to move the
 * page. These tests lock down the two things that matter: real scroll commands
 * are understood with the right direction and distance, and everything else —
 * finance questions, mutations, navigation — is left alone so it reaches the
 * AI pipeline instead of scrolling the page.
 */

test('routes plain scroll commands to a direction', () => {
  const cases: Array<[string, 'up' | 'down' | 'top' | 'bottom']> = [
    ['scroll down', 'down'],
    ['Scroll down.', 'down'],
    ['scroll up', 'up'],
    ['scroll to the top', 'top'],
    ['scroll to last', 'bottom'],
    ['scroll to the last', 'bottom'],
    ['scroll to the end', 'bottom'],
    ['scroll down to the end', 'bottom'],
    ['scroll', 'down'], // a bare scroll nudges down
  ];
  for (const [phrase, direction] of cases) {
    const cmd = matchScrollCommand(phrase);
    assert.ok(cmd, `"${phrase}" must be recognised as a scroll command`);
    assert.equal(cmd.direction, direction, `"${phrase}" direction`);
    assert.equal(cmd.small, false, `"${phrase}" is a full step`);
  }
});

test('"a little" / "thoda" asks for a small nudge', () => {
  for (const phrase of [
    'scroll down a little',
    'scroll up a little',
    'thoda scroll down',
    'scroll down a bit',
  ]) {
    const cmd = matchScrollCommand(phrase);
    assert.ok(cmd, `"${phrase}" must be recognised`);
    assert.equal(cmd.small, true, `"${phrase}" must be a small nudge`);
  }
  assert.equal(matchScrollCommand('scroll down a little')?.direction, 'down');
  assert.equal(matchScrollCommand('scroll up a little')?.direction, 'up');
});

test('understands Hindi (Devanagari) and romanised scroll commands', () => {
  assert.deepEqual(matchScrollCommand('नीचे स्क्रॉल करो'), { direction: 'down', small: false });
  assert.deepEqual(matchScrollCommand('पेज के अंत तक स्क्रॉल करो'), { direction: 'bottom', small: false });
  assert.deepEqual(matchScrollCommand('ऊपर स्क्रॉल करो'), { direction: 'up', small: false });
  assert.deepEqual(matchScrollCommand('niche scroll kar do'), { direction: 'down', small: false });
  assert.deepEqual(matchScrollCommand('end tak scroll'), { direction: 'bottom', small: false });
  assert.equal(matchScrollCommand('thoda niche scroll')?.small, true);
});

test('never hijacks finance questions, mutations or navigation', () => {
  for (const phrase of [
    'how much did I spend last month',
    'show my last transactions',
    'add 100 for food',
    'delete the Zinger transaction',
    'open my transactions',
    'what does SIP mean',
    '',
  ]) {
    assert.equal(matchScrollCommand(phrase), null, `"${phrase}" must not scroll`);
  }
});
