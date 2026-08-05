import { test } from 'node:test';
import assert from 'node:assert/strict';

import { languageLabel } from '../src/shared/language.ts';

test('a Whisper language code becomes a readable name', () => {
  assert.equal(languageLabel('it'), 'Italian');
  assert.equal(languageLabel('en'), 'English');
  assert.equal(languageLabel('zh'), 'Chinese');
});

test('an unnamed code falls back to the code itself, not a fake name', () => {
  // Intl echoes unknown codes back unchanged; that must not be shown as if it
  // were a language name.
  assert.equal(languageLabel('qqq'), 'QQQ');
});

test('a malformed code never throws', () => {
  assert.equal(languageLabel('not a language'), 'NOT A LANGUAGE');
  assert.equal(languageLabel(''), '');
});
