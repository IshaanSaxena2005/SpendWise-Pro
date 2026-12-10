import test from 'node:test';
import assert from 'node:assert/strict';
import { matchScrollCommand, type ScrollAmount } from '../src/lib/scrollCommand.ts';

/**
 * SAVI's scroll parser is the piece that decides, on its own, to move the
 * page. These tests lock down the things that matter for the voice-control
 * spec: real scroll commands are understood with the right direction, distance
 * (three genuinely distinct amounts), repetition/stop behaviour and container
 * target — and everything else (finance questions, mutations, navigation) is
 * left alone so it reaches the AI pipeline instead of scrolling the page.
 */

function step(phrase: string) {
  const cmd = matchScrollCommand(phrase);
  assert.ok(cmd, `"${phrase}" must be recognised as a scroll command`);
  assert.notEqual(cmd.mode, 'stop', `"${phrase}" must not be a stop command`);
  return cmd;
}

test('routes plain scroll commands to a direction', () => {
  const cases: Array<[string, 'up' | 'down' | 'top' | 'bottom' | 'middle']> = [
    ['scroll down', 'down'],
    ['Scroll down.', 'down'],
    ['scroll up', 'up'],
    ['scroll to the top', 'top'],
    ['scroll to last', 'bottom'],
    ['scroll to the last', 'bottom'],
    ['scroll to the end', 'bottom'],
    ['scroll down to the end', 'bottom'],
    ['scroll', 'down'], // a bare scroll nudges down
    ['go to the top', 'top'],
    ['go to the middle', 'middle'],
    ['jump to the bottom', 'bottom'],
    ['scroll to the center', 'middle'],
  ];
  for (const [phrase, direction] of cases) {
    const cmd = step(phrase);
    assert.equal(cmd.direction, direction, `"${phrase}" direction`);
    assert.equal(cmd.mode, 'single', `"${phrase}" is a one-shot move`);
    assert.equal(cmd.container, null, `"${phrase}" targets the page`);
  }
});

test('the three distances are distinct and mapped as specified', () => {
  // Plain / "a little" → small, "more" → medium, "a lot" → large.
  assert.equal(step('scroll down').amount, 'small');
  assert.equal(step('scroll down a little').amount, 'small');
  assert.equal(step('scroll down a bit').amount, 'small');
  assert.equal(step('scroll down more').amount, 'medium');
  assert.equal(step('scroll down a lot').amount, 'large');

  const amounts: ScrollAmount[] = [
    step('scroll down').amount,
    step('scroll down more').amount,
    step('scroll down a lot').amount,
  ];
  assert.equal(new Set(amounts).size, 3, 'small, medium and large must all differ');

  // "slowly" is a small, halved move — and flagged as slow.
  const slowly = step('scroll down slowly');
  assert.equal(slowly.amount, 'small');
  assert.equal(slowly.slow, true);
  assert.equal(step('scroll down').slow, false);
});

test('"move …" phrases work without the word scroll', () => {
  assert.equal(step('move up slightly').direction, 'up');
  assert.equal(step('nudge down').direction, 'down');
  // Regression: "upwards"/"downwards" must not fall back to 'down'.
  const up = step('go a little upwards');
  assert.equal(up.direction, 'up');
  assert.equal(up.amount, 'small');
  const down = step('go a little downwards');
  assert.equal(down.direction, 'down');
  assert.equal(down.amount, 'small');
  // …but a phrase without an up/down word is never a scroll command.
  assert.equal(matchScrollCommand('move to the next field'), null);
  assert.equal(matchScrollCommand('go to history'), null);
});

test('repeats until stopped, and "stop scrolling" ends it', () => {
  const repeatDown = step('keep scrolling down');
  assert.equal(repeatDown.mode, 'repeat');
  assert.equal(repeatDown.direction, 'down');

  const repeatUp = step('continue scrolling up');
  assert.equal(repeatUp.mode, 'repeat');
  assert.equal(repeatUp.direction, 'up');

  // An absolute edge can't be repeated forever — it degrades to one jump.
  const edge = step('keep scrolling to the bottom');
  assert.equal(edge.mode, 'single');
  assert.equal(edge.direction, 'bottom');

  assert.deepEqual(matchScrollCommand('stop scrolling'), { mode: 'stop' });
  assert.deepEqual(matchScrollCommand('cancel the scroll'), { mode: 'stop' });
  assert.deepEqual(matchScrollCommand('stop the page scrolling'), { mode: 'stop' });
});

test('a named container is captured, generic tails are not', () => {
  const table = step('scroll down inside the transactions table');
  assert.equal(table.container, 'transactions table');
  assert.equal(table.direction, 'down');

  const panel = step('scroll up in the left panel');
  assert.equal(panel.container, 'left panel');

  // Trailing modifiers are stripped from the container name.
  const slowTable = step('scroll down inside the transactions table slowly');
  assert.equal(slowTable.container, 'transactions table');
  assert.equal(slowTable.slow, true);

  // Generic tails ("the page") mean "scroll the page", not a container.
  assert.equal(step('scroll down in the page').container, null);
  assert.equal(step('scroll down').container, null);
});

test('understands Hindi (Devanagari) and romanised scroll commands', () => {
  assert.equal(matchScrollCommand('नीचे स्क्रॉल करो')?.direction, 'down');
  assert.equal(matchScrollCommand('पेज के अंत तक स्क्रॉल करो')?.direction, 'bottom');
  assert.equal(matchScrollCommand('ऊपर स्क्रॉल करो')?.direction, 'up');
  assert.equal(matchScrollCommand('niche scroll kar do')?.direction, 'down');
  assert.equal(matchScrollCommand('end tak scroll')?.direction, 'bottom');
  const thoda = step('thoda niche scroll');
  assert.equal(thoda.direction, 'down');
  assert.equal(thoda.amount, 'small');
});

test('never hijacks finance questions, mutations, navigation or search', () => {
  for (const phrase of [
    'how much did I spend last month',
    'show my last transactions',
    'add 100 for food',
    'delete the Zinger transaction',
    'open my transactions',
    'what does SIP mean',
    'search for zinger',
    'filter by Food',
    '',
  ]) {
    assert.equal(matchScrollCommand(phrase), null, `"${phrase}" must not scroll`);
  }
});
