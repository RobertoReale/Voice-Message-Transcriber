import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_VAD_OPTIONS,
  detectSpeechRegions,
  extractRegions,
  frameEnergies,
  regionsLength,
  trimToSpeech,
} from '../src/shared/vad.ts';

const SR = 16000;

/** Deterministic pseudo-random noise, so failures are reproducible. */
function noise(n: number, amplitude: number, seed = 1): Float32Array {
  const out = new Float32Array(n);
  let s = seed;
  for (let i = 0; i < n; i++) {
    s = (s * 1103515245 + 12345) & 0x7fffffff;
    out[i] = ((s / 0x7fffffff) * 2 - 1) * amplitude;
  }
  return out;
}

/** Silence, then `speechS` seconds of loud audio, then silence again. */
function clip(leadS: number, speechS: number, tailS: number, speechAmp = 0.4): Float32Array {
  const out = noise(Math.round((leadS + speechS + tailS) * SR), 0.002, 7);
  const start = Math.round(leadS * SR);
  const end = start + Math.round(speechS * SR);
  const loud = noise(end - start, speechAmp, 99);
  out.set(loud, start);
  return out;
}

// ── frameEnergies ──────────────────────────────────────────────────────

test('frameEnergies covers every sample, including a partial last frame', () => {
  const energies = frameEnergies(new Float32Array(1000), 512);
  assert.equal(energies.length, 2);
});

test('frameEnergies returns the RMS of each frame', () => {
  const samples = new Float32Array(8);
  samples.fill(0.5, 0, 4);
  samples.fill(0, 4, 8);
  const energies = frameEnergies(samples, 4);
  assert.equal(energies.length, 2);
  assert.ok(Math.abs(energies[0] - 0.5) < 1e-6);
  assert.equal(energies[1], 0);
});

// ── detectSpeechRegions ────────────────────────────────────────────────

test('finds the speech in a clip padded with silence', () => {
  const regions = detectSpeechRegions(clip(2, 3, 2));
  assert.ok(regions, 'expected the clip to be segmentable');
  assert.equal(regions.length, 1);

  // The region must cover the speech; padding may extend it either way.
  const speechStart = 2 * SR;
  const speechEnd = 5 * SR;
  assert.ok(regions[0].start <= speechStart, 'start of speech was cut off');
  assert.ok(regions[0].end >= speechEnd, 'end of speech was cut off');
});

test('two utterances separated by a long pause become two regions', () => {
  const samples = noise(10 * SR, 0.002, 3);
  samples.set(noise(2 * SR, 0.4, 11), 1 * SR); // 1s–3s
  samples.set(noise(2 * SR, 0.4, 13), 7 * SR); // 7s–9s
  const regions = detectSpeechRegions(samples);
  assert.ok(regions);
  assert.equal(regions.length, 2);
});

test('a short pause inside one utterance does not split it', () => {
  const samples = noise(6 * SR, 0.002, 3);
  samples.set(noise(2 * SR, 0.4, 11), 1 * SR);
  samples.set(noise(2 * SR, 0.4, 13), 3.2 * SR); // 200 ms gap
  const regions = detectSpeechRegions(samples);
  assert.ok(regions);
  assert.equal(regions.length, 1);
});

test('regions never run past the end of the buffer', () => {
  // Padding would push past both ends here: speech starts 200 ms in and stops
  // 100 ms before the end, against 200 ms of padding on each side.
  const samples = clip(0.2, 4, 0.1);
  const regions = detectSpeechRegions(samples);
  assert.ok(regions);
  for (const r of regions) {
    assert.ok(r.start >= 0);
    assert.ok(r.end <= samples.length);
    assert.ok(r.start < r.end);
  }
});

test('regions are ordered and never overlap', () => {
  const samples = noise(20 * SR, 0.002, 5);
  for (const at of [1, 5, 9, 13, 17]) {
    samples.set(noise(1.5 * SR, 0.4, at * 31), at * SR);
  }
  const regions = detectSpeechRegions(samples);
  assert.ok(regions);
  for (let i = 1; i < regions.length; i++) {
    assert.ok(regions[i].start > regions[i - 1].end, 'regions overlap or are unsorted');
  }
});

// ── The refusals. These matter more than the detections: a false negative
// here deletes someone's words. ────────────────────────────────────────

test('refuses a clip with no dynamic range', () => {
  assert.equal(detectSpeechRegions(noise(5 * SR, 0.2, 21)), null);
});

test('refuses pure silence', () => {
  assert.equal(detectSpeechRegions(new Float32Array(5 * SR)), null);
});

test('refuses a clip too short to frame', () => {
  assert.equal(detectSpeechRegions(new Float32Array(500)), null);
});

test('refuses constant background noise with no speech above it', () => {
  // Traffic-like noise: loud, but uniformly so.
  assert.equal(detectSpeechRegions(noise(8 * SR, 0.15, 41)), null);
});

test('refuses a clip that is speech almost end to end', () => {
  // Nothing to gain, and with barely any silence to measure, the floor estimate
  // would come from speech itself. Leaving it alone is the correct outcome.
  assert.equal(detectSpeechRegions(clip(0.02, 12, 0.02)), null);
});

// A realistic voice message: a couple of seconds of room tone, then speech.
// This is the case the whole module exists for, so it is asserted end to end.
test('handles the shape of a real voice message', () => {
  const samples = clip(2, 20, 1);
  const { samples: out, removedS } = trimToSpeech(samples);
  assert.ok(removedS > 2, `expected the lead-in and tail to go, got ${removedS}s`);
  const keptS = out.length / SR;
  assert.ok(keptS >= 20, `speech was clipped: kept only ${keptS}s`);
  assert.ok(keptS < 23, 'nothing was actually removed');
});

// ── extractRegions ─────────────────────────────────────────────────────

test('extractRegions concatenates exactly the requested samples', () => {
  const samples = Float32Array.from({ length: 100 }, (_, i) => i);
  const out = extractRegions(samples, [{ start: 10, end: 15 }, { start: 90, end: 100 }]);
  assert.equal(out.length, 15);
  assert.deepEqual(Array.from(out.subarray(0, 5)), [10, 11, 12, 13, 14]);
  assert.equal(out[5], 90);
  assert.equal(out[14], 99);
});

test('regionsLength matches what extractRegions produces', () => {
  const regions = [{ start: 0, end: 7 }, { start: 20, end: 33 }];
  const samples = new Float32Array(100);
  assert.equal(regionsLength(regions), extractRegions(samples, regions).length);
});

// ── trimToSpeech ───────────────────────────────────────────────────────

test('trims the silence off a padded clip', () => {
  const samples = clip(3, 4, 3);
  const { samples: out, removedS } = trimToSpeech(samples);
  assert.ok(removedS > 3, `expected several seconds removed, got ${removedS}`);
  assert.ok(out.length < samples.length);
  // The speech plus its padding survives.
  assert.ok(out.length / SR >= 4, 'speech itself was cut');
});

test('leaves the audio untouched when there is little to gain', () => {
  const samples = clip(0.2, 5, 0.2);
  const { samples: out, removedS } = trimToSpeech(samples);
  assert.equal(removedS, 0);
  assert.equal(out, samples, 'the original buffer should be passed through by identity');
});

test('leaves the audio untouched when it cannot segment it', () => {
  const samples = noise(8 * SR, 0.15, 41);
  const { samples: out, removedS } = trimToSpeech(samples);
  assert.equal(removedS, 0);
  assert.equal(out, samples);
});

test('never returns less than minKeptS of audio', () => {
  // A single click in a long silence: detectable, but not worth keeping alone.
  const samples = new Float32Array(10 * SR);
  samples.set(noise(0.05 * SR, 0.5, 3), 5 * SR);
  const { samples: out, removedS } = trimToSpeech(samples);
  assert.equal(removedS, 0);
  assert.equal(out, samples);
});

test('a trimmed clip is always shorter and never empty', () => {
  for (const lead of [1, 2, 4]) {
    for (const speech of [1, 3, 8]) {
      const samples = clip(lead, speech, lead);
      const { samples: out, removedS } = trimToSpeech(samples);
      assert.ok(out.length > 0, 'produced an empty buffer');
      assert.ok(out.length <= samples.length, 'produced a longer buffer');
      if (removedS > 0) {
        assert.ok(
          Math.abs((samples.length - out.length) / SR - removedS) < 1e-3,
          'removedS does not match the samples actually dropped'
        );
      }
    }
  }
});

test('the default options describe Silero-style 32 ms framing at 16 kHz', () => {
  assert.equal(DEFAULT_VAD_OPTIONS.sampleRate, 16000);
  assert.equal(DEFAULT_VAD_OPTIONS.frameSamples, 512);
  assert.ok(
    DEFAULT_VAD_OPTIONS.exitFraction < DEFAULT_VAD_OPTIONS.enterFraction,
    'leaving speech must be easier than entering it, or the detector chatters'
  );
});
