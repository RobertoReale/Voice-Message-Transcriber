// Post-processing of Whisper output. Pure functions, no browser or chrome
// APIs — kept out of the offscreen module so they can be unit tested directly.

// ── Non-speech ("hallucination") detection ─────────────────────────────
//
// On silence or pure background noise Whisper emits a caption-style tag instead
// of a transcript. The tag is written in the target language, so the list has
// to cover every language the user can pick, not just English and Italian.
const NON_SPEECH_TERMS = [
  // English
  'music', 'applause', 'laughter', 'laughs', 'silence', 'noise', 'background noise',
  'blank_audio', 'blank audio', 'inaudible', 'sighs', 'coughs', 'clears throat',
  'no speech', 'sound', 'sounds', 'beep',
  // Italian
  'musica', 'applausi', 'risate', 'silenzio', 'rumore', 'rumori', 'sfondo',
  'sottofondo', 'musica di sottofondo', 'incomprensibile', 'sospira', 'tossisce',
  // Spanish
  'música', 'aplausos', 'risas', 'silencio', 'ruido', 'inaudible',
  // Portuguese
  'aplausos', 'risos', 'silêncio', 'ruído',
  // French
  'musique', 'applaudissements', 'rires', 'bruit', 'silence', 'inaudible',
  // German
  'musik', 'applaus', 'beifall', 'lachen', 'stille', 'geräusch', 'geräusche',
  'unverständlich',
  // Dutch
  'muziek', 'applaus', 'gelach', 'stilte', 'geluid',
  // Polish
  'muzyka', 'brawa', 'oklaski', 'śmiech', 'cisza', 'szum',
  // Russian / Ukrainian
  'музыка', 'аплодисменты', 'смех', 'тишина', 'шум', 'музика', 'оплески', 'сміх',
  // Turkish
  'müzik', 'alkış', 'kahkaha', 'sessizlik', 'gürültü',
  // Scandinavian
  'musikk', 'musik', 'applåder', 'skratt', 'tystnad',
  // Japanese / Chinese / Korean
  '音楽', '拍手', '笑い', '無音', '雑音',
  '音乐', '掌声', '笑声', '静音', '噪音', '字幕',
  '음악', '박수', '웃음', '침묵',
  // Arabic / Hebrew
  'موسيقى', 'تصفيق', 'ضحك', 'صمت',
  'מוזיקה', 'מחיאות כפיים', 'צחוק',
  // Hindi
  'संगीत', 'तालियाँ', 'हंसी',
];

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const TERMS_ALT = NON_SPEECH_TERMS.map(escapeRe).join('|');

// Brackets, quotes, musical notes and punctuation — everything that can decorate
// a tag without carrying meaning.
const DECORATION = '\\s\\[\\](){}<>«»"\'’“”♪♫*_~.,;:!?…\\-–—';

/** The whole string is a single non-speech term, however decorated. */
const BARE_NON_SPEECH_RE = new RegExp(`^[${DECORATION}]*(?:${TERMS_ALT})[${DECORATION}]*$`, 'i');

/** One bracketed tag whose entire contents are a non-speech term. */
const NON_SPEECH_TAG_RE = new RegExp(`^[\\[({<]\\s*(?:${TERMS_ALT})\\s*[\\])}>]$`, 'i');

/** Nothing but punctuation, brackets and musical notes — no actual words. */
const DECORATION_ONLY_RE = new RegExp(`^[${DECORATION}]*$`);

/**
 * True when the text carries no speech: empty, punctuation only, or made up
 * entirely of caption tags such as "[Music]", "(applausi)" or "♪♪".
 */
export function isNonSpeech(text: string): boolean {
  const t = text.trim();
  if (!t) return true;
  if (DECORATION_ONLY_RE.test(t)) return true;
  if (BARE_NON_SPEECH_RE.test(t)) return true;

  // Whisper often repeats the same tag ("[Music] [Music] [Music]"). Strip every
  // recognised tag and see whether any real words are left.
  const stripped = t.replace(/[[({<][^\])}>]*[\])}>]/g, (tag) =>
    NON_SPEECH_TAG_RE.test(tag) ? ' ' : tag
  );
  return DECORATION_ONLY_RE.test(stripped);
}

// ── Formatting ─────────────────────────────────────────────────────────

export function formatTimestamp(seconds: number): string {
  const m = Math.floor(seconds / 60);
  const s = Math.floor(seconds % 60);
  return `${m.toString().padStart(2, '0')}:${s.toString().padStart(2, '0')}`;
}

export function extractText(result: any, returnTimestamps: boolean): string {
  if (returnTimestamps && result.chunks) {
    return result.chunks
      .map((c: any) => {
        const start = formatTimestamp(c.timestamp[0] ?? 0);
        const end =
          c.timestamp[1] !== null && c.timestamp[1] !== undefined
            ? formatTimestamp(c.timestamp[1])
            : '...';
        return `[${start} - ${end}] ${c.text.trim()}`;
      })
      .join('\n');
  }

  const raw = Array.isArray(result)
    ? (result as { text: string }[]).map((r) => r.text).join(' ')
    : (result as { text: string }).text;
  return raw.trim();
}

// ── Loop removal ───────────────────────────────────────────────────────
//
// Greedy decoding sometimes drops Whisper into a loop: the same phrase repeated
// until the window runs out. This used to be detected between sentences, by
// splitting on [.!?;] and looking for identical adjacent segments — which misses
// the common case, because a loop emits no sentence punctuation at all. A real
// example, from a 22-minute voice message:
//
//   "...prima lezione di settembre, prima lezione di prima lezione di prima
//    lezione di [×100] vi era la stessa lezione, che palle, allora provo..."
//
// The whole loop lives inside one sentence-level segment, so the old scan saw a
// single unique segment and passed it through untouched. Matching on *words*
// finds it. The unit is whatever phrase actually repeats, discovered per run
// rather than assumed, since it can be a single word or a whole clause.
//
// Note this collapses the run in place instead of truncating the transcript at
// it. The example above is exactly why: a loop can happen in the middle of the
// audio, and the minutes of speech that follow it are perfectly good.

/** Longest phrase, in words, that a loop is searched for. */
const MAX_LOOP_WORDS = 12;

/** A single word must repeat more before it counts: "no, no, no" is real speech. */
const MIN_REPEATS_SINGLE_WORD = 4;
const MIN_REPEATS_PHRASE = 3;

/** Letters and digits only, so "mille." and "MILLE" compare equal. */
function loopKey(word: string): string {
  return word.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '');
}

export function deduplicateRepetitions(text: string): string {
  // Words plus the whitespace that follows each, so the text can be rebuilt
  // exactly from any subset of them — including its original line breaks.
  const words: string[] = [];
  const gaps: string[] = [];
  for (const m of text.matchAll(/(\S+)(\s*)/g)) {
    words.push(m[1]);
    gaps.push(m[2]);
  }
  if (words.length < 2) return text;

  const keys = words.map(loopKey);
  const kept: number[] = [];
  let collapsedAny = false;

  let i = 0;
  while (i < words.length) {
    let collapsed = false;
    const maxPhrase = Math.min(MAX_LOOP_WORDS, words.length - i);

    // Shortest repeating unit first: "prima lezione di" ×100 should be found as
    // a 3-word unit, not as a 6- or 9-word multiple of itself.
    for (let phrase = 1; phrase <= maxPhrase; phrase++) {
      // Guard against verbal tics — "ah. ah. ah. ah." is not a decoding loop.
      let unitChars = 0;
      for (let k = 0; k < phrase; k++) unitChars += keys[i + k].length;
      if (unitChars <= 2) continue;

      let repeats = 1;
      for (;;) {
        const next = i + repeats * phrase;
        if (next + phrase > words.length) break;
        let same = true;
        for (let k = 0; k < phrase; k++) {
          if (keys[next + k] !== keys[i + k]) { same = false; break; }
        }
        if (!same) break;
        repeats++;
      }

      if (repeats < (phrase === 1 ? MIN_REPEATS_SINGLE_WORD : MIN_REPEATS_PHRASE)) continue;

      // Keep the first occurrence — it is usually the one the speaker said —
      // and drop the rest of the run.
      for (let k = 0; k < phrase; k++) kept.push(i + k);
      i += repeats * phrase;
      collapsedAny = true;
      collapsed = true;
      break;
    }

    if (!collapsed) kept.push(i++);
  }

  // Nothing looped: hand back the original string rather than a rebuilt copy.
  if (!collapsedAny) return text;

  let result = '';
  for (let n = 0; n < kept.length; n++) {
    const idx = kept[n];
    result += words[idx];
    // The gap after a word that ends a dropped run is the one that preceded the
    // run, which is exactly the separator the next surviving word needs.
    if (n < kept.length - 1) result += gaps[idx] || ' ';
  }
  return result.trim();
}
