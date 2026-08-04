import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  STORAGE_KEYS,
  isLegacyTranscriptionKey,
  isTranscriptionKey,
  transcriptionKey,
} from '../src/shared/types.ts';

const HASH = 'a'.repeat(64);

test('a transcription key is recognised as one', () => {
  assert.equal(isTranscriptionKey(transcriptionKey(HASH)), true);
});

test('no preference key looks like a transcription key', () => {
  // This is the invariant that keeps "clear cache" from wiping the settings.
  for (const key of Object.values(STORAGE_KEYS)) {
    assert.equal(isTranscriptionKey(key), false, `${key} must not be pruned as cache`);
    assert.equal(isLegacyTranscriptionKey(key), false, `${key} must not be pruned as cache`);
  }
});

test('bare SHA-256 keys are recognised as the pre-1.2.0 format', () => {
  assert.equal(isLegacyTranscriptionKey(HASH), true);
  assert.equal(isLegacyTranscriptionKey('0123456789abcdef'.repeat(4)), true);
});

test('near-misses are not treated as legacy keys', () => {
  assert.equal(isLegacyTranscriptionKey(HASH.toUpperCase()), false);
  assert.equal(isLegacyTranscriptionKey(HASH.slice(0, 63)), false);
  assert.equal(isLegacyTranscriptionKey(HASH + 'a'), false);
  assert.equal(isLegacyTranscriptionKey('z'.repeat(64)), false);
});

test('the prefixed form is not also matched as legacy', () => {
  assert.equal(isLegacyTranscriptionKey(transcriptionKey(HASH)), false);
});
