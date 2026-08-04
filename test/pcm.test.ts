import { test } from 'node:test';
import assert from 'node:assert/strict';

import { base64ToFloat32, float32ToBase64 } from '../src/shared/pcm.ts';

test('round-trips an empty buffer', () => {
  const out = base64ToFloat32(float32ToBase64(new Float32Array(0)));
  assert.equal(out.length, 0);
});

test('round-trips exact sample values', () => {
  const input = new Float32Array([0, 1, -1, 0.5, -0.25, 1e-7, -3.4e38]);
  const out = base64ToFloat32(float32ToBase64(input));
  assert.deepEqual(Array.from(out), Array.from(input));
});

test('round-trips a buffer larger than the chunk size', () => {
  // 0x8000 bytes per chunk = 8192 floats; go well past two chunks so the
  // chunked encoder is exercised on a non-aligned tail.
  const input = new Float32Array(20_000);
  for (let i = 0; i < input.length; i++) {
    input[i] = Math.sin(i / 100);
  }
  const out = base64ToFloat32(float32ToBase64(input));
  assert.equal(out.length, input.length);
  assert.deepEqual(Array.from(out), Array.from(input));
});

test('encodes every byte value without corruption', () => {
  // Bytes ≥ 0x80 are where a naive latin-1 encoder goes wrong.
  const bytes = new Uint8Array(1024);
  for (let i = 0; i < bytes.length; i++) bytes[i] = i % 256;
  const input = new Float32Array(bytes.buffer);
  const out = base64ToFloat32(float32ToBase64(input));
  assert.deepEqual(new Uint8Array(out.buffer), bytes);
});

test('encodes a view that does not start at byte 0', () => {
  const backing = new Float32Array([9, 9, 1, 2, 3]);
  const view = backing.subarray(2);
  const out = base64ToFloat32(float32ToBase64(view));
  assert.deepEqual(Array.from(out), [1, 2, 3]);
});

test('produces standard base64', () => {
  const input = new Float32Array([1]);
  const encoded = float32ToBase64(input);
  assert.equal(encoded, Buffer.from(new Uint8Array(input.buffer)).toString('base64'));
});

test('decoding tolerates a byte length that is not a multiple of 4', () => {
  const truncated = Buffer.from([1, 2, 3, 4, 5]).toString('base64');
  const out = base64ToFloat32(truncated);
  assert.equal(out.length, 1);
});
