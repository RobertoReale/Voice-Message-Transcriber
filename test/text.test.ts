import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  deduplicateRepetitions,
  extractText,
  formatTimestamp,
  isNonSpeech,
} from '../src/shared/text.ts';

// ── isNonSpeech ────────────────────────────────────────────────────────

test('isNonSpeech: empty and whitespace-only text carries no speech', () => {
  assert.equal(isNonSpeech(''), true);
  assert.equal(isNonSpeech('   \n\t '), true);
});

test('isNonSpeech: punctuation and musical notes only', () => {
  assert.equal(isNonSpeech('...'), true);
  assert.equal(isNonSpeech('♪♪♪'), true);
  assert.equal(isNonSpeech('- - -'), true);
});

test('isNonSpeech: bracketed caption tags in every supported language', () => {
  const tags = [
    '[Music]', '(Applause)', '[ Laughter ]', '[BLANK_AUDIO]',
    '[Musica]', '(applausi)', '[silenzio]',
    '[Música]', '(Aplausos)',
    '[Musique]', '(Applaudissements)',
    '[Musik]', '(Applaus)', '[Geräusche]',
    '[Muziek]', '(Gelach)',
    '[Muzyka]', '(Śmiech)',
    '[Музыка]', '(Смех)',
    '[Müzik]', '(Kahkaha)',
    '[音楽]', '(拍手)', '[音乐]', '(笑声)', '[음악]',
    '[موسيقى]',
  ];
  for (const tag of tags) {
    assert.equal(isNonSpeech(tag), true, `expected ${tag} to be non-speech`);
  }
});

test('isNonSpeech: bare terms without brackets', () => {
  assert.equal(isNonSpeech('Music'), true);
  assert.equal(isNonSpeech('musica.'), true);
  assert.equal(isNonSpeech('  SILENZIO  '), true);
});

test('isNonSpeech: a tag repeated several times is still no speech', () => {
  assert.equal(isNonSpeech('[Music] [Music] [Music]'), true);
  assert.equal(isNonSpeech('(applausi) (applausi)'), true);
});

test('isNonSpeech: real speech is kept', () => {
  assert.equal(isNonSpeech('Ciao, come stai?'), false);
  assert.equal(isNonSpeech('Ok'), false);
  assert.equal(isNonSpeech('Mi piace questa musica'), false);
  assert.equal(isNonSpeech('Привет, как дела?'), false);
});

test('isNonSpeech: speech alongside a caption tag is kept', () => {
  assert.equal(isNonSpeech('[Music] Ciao a tutti'), false);
  assert.equal(isNonSpeech('Allora [applausi] grazie'), false);
});

test('isNonSpeech: an unrecognised bracketed tag does not swallow real words', () => {
  assert.equal(isNonSpeech('[Marco] Ciao'), false);
});

// ── formatTimestamp ────────────────────────────────────────────────────

test('formatTimestamp: pads minutes and seconds to two digits', () => {
  assert.equal(formatTimestamp(0), '00:00');
  assert.equal(formatTimestamp(5), '00:05');
  assert.equal(formatTimestamp(65), '01:05');
  assert.equal(formatTimestamp(3599), '59:59');
});

test('formatTimestamp: truncates fractional seconds', () => {
  assert.equal(formatTimestamp(9.99), '00:09');
});

test('formatTimestamp: minutes are not wrapped at 60', () => {
  assert.equal(formatTimestamp(3600), '60:00');
});

// ── extractText ────────────────────────────────────────────────────────

test('extractText: plain result object', () => {
  assert.equal(extractText({ text: '  ciao  ' }, false), 'ciao');
});

test('extractText: array of results is joined', () => {
  assert.equal(extractText([{ text: 'uno' }, { text: 'due' }], false), 'uno due');
});

test('extractText: chunks are rendered with a timestamp range', () => {
  const result = {
    text: 'ignored',
    chunks: [
      { timestamp: [0, 2.5], text: ' primo ' },
      { timestamp: [2.5, 61], text: ' secondo ' },
    ],
  };
  assert.equal(
    extractText(result, true),
    '[00:00 - 00:02] primo\n[00:02 - 01:01] secondo'
  );
});

test('extractText: an open-ended chunk renders as "..."', () => {
  const result = { chunks: [{ timestamp: [3, null], text: 'coda' }] };
  assert.equal(extractText(result, true), '[00:03 - ...] coda');
});

test('extractText: chunks are ignored when timestamps are off', () => {
  const result = { text: 'intero', chunks: [{ timestamp: [0, 1], text: 'parte' }] };
  assert.equal(extractText(result, false), 'intero');
});

// ── deduplicateRepetitions ─────────────────────────────────────────────

test('deduplicateRepetitions: text without a loop is untouched', () => {
  const text = 'Ciao. Come stai? Tutto bene.';
  assert.equal(deduplicateRepetitions(text), text);
});

test('deduplicateRepetitions: cuts a run of three identical segments', () => {
  const text = 'Ciao a tutti. Grazie mille. Grazie mille. Grazie mille. Grazie mille.';
  assert.equal(deduplicateRepetitions(text), 'Ciao a tutti. Grazie mille.');
});

test('deduplicateRepetitions: matching ignores case and inner whitespace', () => {
  const text = 'Inizio. grazie  mille. Grazie mille. GRAZIE MILLE. grazie mille.';
  assert.equal(deduplicateRepetitions(text), 'Inizio. grazie  mille.');
});

test('deduplicateRepetitions: two repeats are not a loop', () => {
  const text = 'Uno. Due. Due. Tre.';
  assert.equal(deduplicateRepetitions(text), text);
});

test('deduplicateRepetitions: very short segments are not treated as a loop', () => {
  const text = 'ah. ah. ah. ah.';
  assert.equal(deduplicateRepetitions(text), text);
});

test('deduplicateRepetitions: too few segments to analyse', () => {
  assert.equal(deduplicateRepetitions('Ciao'), 'Ciao');
  assert.equal(deduplicateRepetitions('Ciao. Come va?'), 'Ciao. Come va?');
});

test('deduplicateRepetitions: collapses a loop that carries no sentence punctuation', () => {
  const loop = 'il modulo tre di '.repeat(100);
  const text = `Allora il modulo tre di ottobre, ${loop}e adesso passiamo al punto successivo.`;
  assert.equal(
    deduplicateRepetitions(text),
    'Allora il modulo tre di ottobre, il modulo tre di e adesso passiamo al punto successivo.'
  );
});

test('deduplicateRepetitions: speech after a loop survives', () => {
  const text = 'Uno due tre uno due tre uno due tre uno due tre e poi finalmente altro.';
  assert.equal(deduplicateRepetitions(text), 'Uno due tre e poi finalmente altro.');
});

test('deduplicateRepetitions: a single repeated word needs four occurrences', () => {
  const three = 'Senti bene bene bene adesso.';
  assert.equal(deduplicateRepetitions(three), three);
  assert.equal(
    deduplicateRepetitions('Senti bene bene bene bene adesso.'),
    'Senti bene adesso.'
  );
});

test('deduplicateRepetitions: finds the shortest repeating unit', () => {
  // The run is also a valid repeat of the 6-word "ecco qua ecco qua ecco qua";
  // collapsing on that would leave a stray duplicate behind.
  assert.equal(
    deduplicateRepetitions('Allora ecco qua ecco qua ecco qua ecco qua ecco qua fine.'),
    'Allora ecco qua fine.'
  );
});

test('deduplicateRepetitions: line breaks in untouched text are preserved', () => {
  const text = '[00:00 - 00:05] Ciao a tutti.\n[00:05 - 00:09] Come state?';
  assert.equal(deduplicateRepetitions(text), text);
});
