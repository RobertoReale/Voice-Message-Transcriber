/**
 * Silence trimming ahead of Whisper.
 *
 * Voice messages routinely carry two or three seconds of room tone before the
 * first word and the thump of a finger leaving the record button after the
 * last. Whisper does not simply ignore that: silence is the input that makes it
 * hallucinate, which is why `isNonSpeech` in text.ts exists at all. Cutting the
 * non-speech regions before inference attacks the same problem from the other
 * end, and shortens the clip the model has to process.
 *
 * This is an energy detector with hysteresis, not a neural VAD. It borrows
 * Silero's framing (32 ms frames at 16 kHz) and its two-threshold structure —
 * a higher bar to enter speech than to leave it — but decides on frame RMS
 * against a noise floor estimated from the clip itself, rather than on a
 * learned speech probability. `detectSpeechRegions` returning `null` means
 * "this clip cannot be segmented confidently"; callers must then use the audio
 * unchanged. Swapping in Silero later means replacing that one function.
 */

export interface SpeechRegion {
  /** Inclusive start sample index. */
  start: number;
  /** Exclusive end sample index. */
  end: number;
}

export interface VadOptions {
  sampleRate: number;
  /** Frame size in samples. 512 @ 16 kHz = 32 ms, matching Silero's window. */
  frameSamples: number;
  /** Fraction of the floor→peak range at which a frame counts as speech. */
  enterFraction: number;
  /** Lower fraction at which an ongoing speech region ends. */
  exitFraction: number;
  /** Regions shorter than this are discarded as clicks or taps. */
  minSpeechMs: number;
  /** Gaps shorter than this do not split a region — they are pauses in speech. */
  minSilenceMs: number;
  /** Context kept on each side of a region, so words are not clipped. */
  paddingMs: number;
  /**
   * Minimum peak-to-floor ratio for the clip to be considered segmentable. A
   * recording with no clear separation between speech and background (constant
   * traffic noise, heavy clipping) is left alone rather than cut badly.
   */
  minDynamicRange: number;
}

export const DEFAULT_VAD_OPTIONS: VadOptions = {
  sampleRate: 16000,
  frameSamples: 512,
  enterFraction: 0.3,
  exitFraction: 0.15,
  minSpeechMs: 150,
  minSilenceMs: 300,
  paddingMs: 200,
  minDynamicRange: 3,
};

/** RMS of every frame, in order. The last partial frame is included. */
export function frameEnergies(samples: Float32Array, frameSamples: number): Float32Array {
  const count = Math.ceil(samples.length / frameSamples);
  const out = new Float32Array(count);
  for (let f = 0; f < count; f++) {
    const start = f * frameSamples;
    const end = Math.min(start + frameSamples, samples.length);
    let sumSq = 0;
    for (let i = start; i < end; i++) sumSq += samples[i] * samples[i];
    out[f] = Math.sqrt(sumSq / (end - start));
  }
  return out;
}

/**
 * Value at `q` (0..1) of the sorted input. Percentiles rather than min/max:
 * a single click would otherwise set the peak and a single digital-zero frame
 * the floor, and both are common in re-encoded voice messages.
 */
function percentile(sorted: Float32Array, q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.round(q * (sorted.length - 1))));
  return sorted[idx];
}

/**
 * Locate the speech regions in `samples`.
 *
 * Returns `null` when the clip should be left untouched: too short to segment,
 * too little contrast between speech and background, or no speech found at all.
 * That is a deliberate refusal, not an error — a false negative here silently
 * deletes someone's words, so the detector only commits when the clip clearly
 * separates.
 */
export function detectSpeechRegions(
  samples: Float32Array,
  options: Partial<VadOptions> = {}
): SpeechRegion[] | null {
  const opt = { ...DEFAULT_VAD_OPTIONS, ...options };
  const { sampleRate, frameSamples } = opt;

  const energies = frameEnergies(samples, frameSamples);
  if (energies.length < 4) return null;

  const sorted = Float32Array.from(energies).sort();
  // 5th rather than 10th percentile for the floor: in a real voice message the
  // silence is a couple of seconds against twenty of speech, so a 10th
  // percentile already lands inside speech and collapses the range.
  const floor = percentile(sorted, 0.05);
  const peak = percentile(sorted, 0.95);

  // An all-but-silent clip has nothing to find; a flat one cannot be split.
  if (peak <= 0) return null;
  if (peak / Math.max(floor, 1e-6) < opt.minDynamicRange) return null;

  const enter = floor + opt.enterFraction * (peak - floor);
  const exit = floor + opt.exitFraction * (peak - floor);

  const framesPerMs = sampleRate / 1000 / frameSamples;
  const minSpeechFrames = Math.max(1, Math.round(opt.minSpeechMs * framesPerMs));
  const minSilenceFrames = Math.max(1, Math.round(opt.minSilenceMs * framesPerMs));

  // ── Hysteresis scan ──────────────────────────────────────────────────
  const regions: SpeechRegion[] = [];
  let inSpeech = false;
  let speechStart = 0;
  let silenceRun = 0;

  for (let f = 0; f < energies.length; f++) {
    const e = energies[f];
    if (!inSpeech) {
      if (e >= enter) {
        inSpeech = true;
        speechStart = f;
        silenceRun = 0;
      }
      continue;
    }
    if (e >= exit) {
      silenceRun = 0;
      continue;
    }
    silenceRun++;
    if (silenceRun < minSilenceFrames) continue;
    // The gap is long enough to be a real break: close the region before it.
    const speechEnd = f - silenceRun + 1;
    if (speechEnd - speechStart >= minSpeechFrames) {
      regions.push({ start: speechStart, end: speechEnd });
    }
    inSpeech = false;
    silenceRun = 0;
  }
  if (inSpeech && energies.length - speechStart >= minSpeechFrames) {
    regions.push({ start: speechStart, end: energies.length });
  }

  if (regions.length === 0) return null;

  // ── Frames → samples, with padding, then merge what the padding joined ──
  const padFrames = Math.round(opt.paddingMs * framesPerMs);
  const merged: SpeechRegion[] = [];
  for (const region of regions) {
    const start = Math.max(0, (region.start - padFrames) * frameSamples);
    const end = Math.min(samples.length, (region.end + padFrames) * frameSamples);
    const last = merged[merged.length - 1];
    if (last && start <= last.end) {
      last.end = Math.max(last.end, end);
    } else {
      merged.push({ start, end });
    }
  }

  return merged;
}

/** Total number of samples covered by `regions`. */
export function regionsLength(regions: readonly SpeechRegion[]): number {
  let total = 0;
  for (const r of regions) total += r.end - r.start;
  return total;
}

/** Concatenate the given regions of `samples` into a new buffer. */
export function extractRegions(
  samples: Float32Array,
  regions: readonly SpeechRegion[]
): Float32Array {
  const out = new Float32Array(regionsLength(regions));
  let offset = 0;
  for (const r of regions) {
    out.set(samples.subarray(r.start, r.end), offset);
    offset += r.end - r.start;
  }
  return out;
}

export interface TrimResult {
  samples: Float32Array;
  /** Seconds of audio removed. Zero when the clip was left as-is. */
  removedS: number;
}

/**
 * Trim `samples` down to its speech, or return it unchanged.
 *
 * The trim is only accepted when it is worth the risk: it has to save at least
 * `minSavingS` seconds *and* leave enough audio behind to still be a voice
 * message. Anything else keeps the original, because a marginal saving is not
 * worth the chance of clipping a first syllable.
 */
export function trimToSpeech(
  samples: Float32Array,
  options: Partial<VadOptions> & { minSavingS?: number; minKeptS?: number } = {}
): TrimResult {
  const sampleRate = options.sampleRate ?? DEFAULT_VAD_OPTIONS.sampleRate;
  const minSavingS = options.minSavingS ?? 1;
  const minKeptS = options.minKeptS ?? 0.5;

  const regions = detectSpeechRegions(samples, options);
  if (!regions) return { samples, removedS: 0 };

  const keptSamples = regionsLength(regions);
  const keptS = keptSamples / sampleRate;
  const removedS = (samples.length - keptSamples) / sampleRate;

  if (keptS < minKeptS) return { samples, removedS: 0 };
  if (removedS < minSavingS) return { samples, removedS: 0 };

  return { samples: extractRegions(samples, regions), removedS };
}
