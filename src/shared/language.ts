/**
 * Human-readable name for a Whisper language code — `'it'` → `'Italian'`.
 *
 * Whisper can return any of ~99 codes, so a hand-written table would either be
 * long or incomplete; `Intl.DisplayNames` covers all of them and ships with the
 * browser. When it has no name for a code it echoes the code back, which reads
 * as a name but isn't one — that case falls through to the uppercased code so
 * the status line never claims a language called "yue".
 */
export function languageLabel(code: string): string {
  try {
    const name = new Intl.DisplayNames(['en'], { type: 'language' }).of(code);
    if (name && name.toLowerCase() !== code.toLowerCase()) return name;
  } catch {
    // Unsupported locale data or a malformed code — the fallback below is fine.
  }
  return code.toUpperCase();
}
