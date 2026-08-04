// PCM ↔ base64 conversion.
//
// chrome.runtime messages are JSON-serialised (not structured-cloned), so a
// Float32Array cannot be sent as-is between the content script, the service
// worker and the offscreen document. We ship the raw bytes as base64 instead.

// String.fromCharCode.apply is limited by the JS engine's argument count; 32 K
// bytes per call stays well inside it while keeping the loop short.
const CHUNK_SIZE = 0x8000;

/** Encode the raw bytes of a Float32Array as base64. */
export function float32ToBase64(float32: Float32Array): string {
  const uint8 = new Uint8Array(float32.buffer, float32.byteOffset, float32.byteLength);
  const parts: string[] = [];
  for (let i = 0; i < uint8.length; i += CHUNK_SIZE) {
    // subarray() is a view, not a copy — no extra allocation per chunk.
    parts.push(String.fromCharCode(...uint8.subarray(i, i + CHUNK_SIZE)));
  }
  return btoa(parts.join(''));
}

/** Decode base64 produced by float32ToBase64() back into a Float32Array. */
export function base64ToFloat32(base64: string): Float32Array {
  const binary = atob(base64);
  const len = binary.length;
  // A Float32Array view requires a byte length that is a multiple of 4.
  const usable = len - (len % 4);
  const uint8 = new Uint8Array(usable);
  for (let i = 0; i < usable; i++) {
    uint8[i] = binary.charCodeAt(i);
  }
  return new Float32Array(uint8.buffer);
}
