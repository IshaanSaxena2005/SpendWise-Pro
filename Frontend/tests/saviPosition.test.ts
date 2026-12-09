import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SAVI_POSITION_KEY,
  clampPosition,
  loadSaviPosition,
  parseStoredPosition,
  saveSaviPosition,
  type SaviStorage,
} from '../src/lib/saviPosition.ts';

/**
 * SAVI is draggable, so two things must never regress: it stays fully inside
 * the viewport (boundary clamping) and its last position survives a refresh
 * (localStorage persistence, including when storage is missing or broken).
 */

const VIEWPORT = { width: 1280, height: 720 };
const CARD = { width: 304, height: 340 };

test('leaves a position that already fits untouched', () => {
  assert.deepEqual(
    clampPosition({ top: 100, left: 200 }, CARD, VIEWPORT),
    { top: 100, left: 200 },
  );
});

test('pulls an off-screen position back inside the viewport', () => {
  // Dragged far past the bottom-right corner…
  assert.deepEqual(
    clampPosition({ top: 5000, left: 9000 }, CARD, VIEWPORT),
    { top: VIEWPORT.height - CARD.height, left: VIEWPORT.width - CARD.width },
  );
  // …and past the top-left corner.
  assert.deepEqual(clampPosition({ top: -80, left: -40 }, CARD, VIEWPORT), {
    top: 0,
    left: 0,
  });
});

test('pins an oversized widget to the origin instead of negative coordinates', () => {
  const huge = { width: 2000, height: 2000 };
  assert.deepEqual(clampPosition({ top: 50, left: 50 }, huge, VIEWPORT), {
    top: 0,
    left: 0,
  });
});

test('collapses non-finite coordinates to 0', () => {
  assert.deepEqual(
    clampPosition({ top: Number.NaN, left: Number.POSITIVE_INFINITY }, CARD, VIEWPORT),
    { top: 0, left: 0 },
  );
});

test('parses a valid stored position', () => {
  assert.deepEqual(parseStoredPosition('{"top":120,"left":48}'), { top: 120, left: 48 });
});

test('rejects corrupt or wrongly shaped stored values', () => {
  assert.equal(parseStoredPosition(null), null);
  assert.equal(parseStoredPosition(''), null);
  assert.equal(parseStoredPosition('not json'), null);
  assert.equal(parseStoredPosition('{"top":"120","left":48}'), null);
  assert.equal(parseStoredPosition('{"top":120}'), null);
  assert.equal(parseStoredPosition('[120,48]'), null);
  assert.equal(parseStoredPosition('{"top":null,"left":null}'), null);
});

test('round-trips a position through a storage-like object', () => {
  const fake = new Map<string, string>();
  const storage: SaviStorage = {
    getItem: (key) => fake.get(key) ?? null,
    setItem: (key, value) => fake.set(key, value),
  };

  assert.equal(loadSaviPosition(storage), null); // nothing stored yet
  saveSaviPosition({ top: 64, left: 32 }, storage);
  assert.equal(fake.has(SAVI_POSITION_KEY), true);
  assert.deepEqual(loadSaviPosition(storage), { top: 64, left: 32 });
});

test('degrades safely when storage is missing or throws', () => {
  assert.equal(loadSaviPosition(null), null);
  assert.doesNotThrow(() => saveSaviPosition({ top: 1, left: 2 }, null));

  const broken: SaviStorage = {
    getItem: () => {
      throw new Error('storage disabled');
    },
    setItem: () => {
      throw new Error('quota exceeded');
    },
  };
  assert.equal(loadSaviPosition(broken), null);
  assert.doesNotThrow(() => saveSaviPosition({ top: 1, left: 2 }, broken));
});
