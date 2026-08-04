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

// Whisper loops always manifest as the SAME phrase repeated CONSECUTIVELY.
// We detect runs of ≥3 identical adjacent segments and cut there.
export function deduplicateRepetitions(text: string): string {
  const parts = text.split(/([.!?;]\s+|\s+-\s+)/);
  if (parts.length < 3) return text;

  const segs: string[] = [];
  const puncts: string[] = [];
  for (let i = 0; i < parts.length; i += 2) {
    if (parts[i].trim().length > 0) {
      segs.push(parts[i]);
      puncts.push(parts[i + 1] || '');
    }
  }

  if (segs.length < 3) return text;

  let runKey = '';
  let runCount = 0;
  let loopStart = -1;
  for (let i = 0; i < segs.length; i++) {
    const key = segs[i].toLowerCase().replace(/\s+/g, ' ').trim();
    if (key === runKey && key.length > 2) {
      runCount++;
      if (runCount >= 3) {
        loopStart = i - (runCount - 1) + 1;
        break;
      }
    } else {
      runKey = key;
      runCount = 1;
    }
  }

  if (loopStart < 0) return text;

  let result = '';
  for (let i = 0; i < loopStart; i++) {
    result += segs[i] + puncts[i];
  }
  return result.trim();
}
