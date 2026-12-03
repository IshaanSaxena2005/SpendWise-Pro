import test from 'node:test';
import assert from 'node:assert/strict';
import {
  getSavedSaviVoiceURI,
  inferVoiceGender,
  setSavedSaviVoiceURI,
  subscribeSaviVoice,
  voiceSupportsLanguage,
  SAVI_SAMPLE_SENTENCES,
} from '../src/lib/saviVoice.ts';

/**
 * SAVI's voice catalogue decides *which real browser voices* are offered and how
 * they are described. These tests lock down the parts that must never become
 * guesses: gender is only reported when the name actually reveals it, preview
 * languages are matched by locale family, and the saved default voice survives
 * in the shared store.
 */

test('infers gender from well-known TTS voice names', () => {
  assert.equal(inferVoiceGender('Google UK English Female'), 'female');
  assert.equal(inferVoiceGender('Google UK English Male'), 'male');
  assert.equal(inferVoiceGender('Microsoft Heera - English (India)'), 'female');
  assert.equal(inferVoiceGender('Microsoft Ravi - English (India)'), 'male');
  assert.equal(inferVoiceGender('Samantha'), 'female');
  assert.equal(inferVoiceGender('Daniel'), 'male');
});

test('never guesses a gender it cannot identify', () => {
  assert.equal(inferVoiceGender('Voice 7'), 'unknown');
  assert.equal(inferVoiceGender(''), 'unknown');
});

test('matches preview languages by locale family', () => {
  assert.equal(voiceSupportsLanguage('en-IN', 'en'), true);
  assert.equal(voiceSupportsLanguage('en-US', 'en'), true);
  assert.equal(voiceSupportsLanguage('en-GB', 'hinglish'), true);
  assert.equal(voiceSupportsLanguage('hi-IN', 'hi'), true);
  assert.equal(voiceSupportsLanguage('hi-IN', 'en'), false);
  assert.equal(voiceSupportsLanguage('en-IN', 'hi'), false);
  assert.equal(voiceSupportsLanguage('fr-FR', 'en'), false);
});

test('exposes a non-empty shared sample sentence per preview language', () => {
  assert.ok(SAVI_SAMPLE_SENTENCES.en.trim().length > 0);
  assert.ok(SAVI_SAMPLE_SENTENCES.hi.trim().length > 0);
  assert.ok(SAVI_SAMPLE_SENTENCES.hinglish.trim().length > 0);
});

test('persists the selected voice through the shared store', () => {
  const original = getSavedSaviVoiceURI();
  const seen: string[] = [];
  const unsubscribe = subscribeSaviVoice((uri) => seen.push(uri));

  setSavedSaviVoiceURI('urn:voice:test-female');
  assert.equal(getSavedSaviVoiceURI(), 'urn:voice:test-female');
  assert.deepEqual(seen, ['urn:voice:test-female']);

  setSavedSaviVoiceURI('');
  assert.equal(getSavedSaviVoiceURI(), '');
  assert.deepEqual(seen, ['urn:voice:test-female', '']);

  unsubscribe();
  setSavedSaviVoiceURI('urn:voice:after-unsubscribe');
  assert.deepEqual(seen, ['urn:voice:test-female', '']);

  // Restore whatever the environment started with.
  setSavedSaviVoiceURI(original);
});
