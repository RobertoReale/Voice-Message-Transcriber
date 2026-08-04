// ── Model configuration ────────────────────────────────────────────────

export type ModelId =
  | 'onnx-community/whisper-tiny'
  | 'onnx-community/whisper-small'
  | 'onnx-community/whisper-large-v3-turbo';

export interface ModelConfig {
  dtype: string;
  label: string;
  badge: string;
  desc: string;
  /**
   * Whether to run this model on the GPU when WebGPU is available.
   * Measured per model rather than assumed: on a 25.7 s clip, tiny is faster on
   * WASM on both an Intel Iris Xe and a discrete GPU (1.7 s vs 2.4 s at steady
   * state), because the dispatch overhead outweighs the compute at that size.
   * Small and large-v3-turbo are 1.5x and 2.8x faster on WebGPU.
   */
  webgpu: boolean;
}

export const MODEL_CONFIGS: Record<ModelId, ModelConfig> = {
  'onnx-community/whisper-tiny': {
    dtype: 'q4',
    label: 'Whisper Tiny',
    badge: '🚀',
    desc: '~40 MB · fastest',
    webgpu: false,
  },
  'onnx-community/whisper-small': {
    dtype: 'q4',
    label: 'Whisper Small',
    badge: '⚡',
    desc: '~130 MB · fast · recommended',
    webgpu: true,
  },
  'onnx-community/whisper-large-v3-turbo': {
    dtype: 'q4',
    label: 'Whisper Large v3 Turbo',
    badge: '🎯',
    desc: '~800 MB · more accurate',
    webgpu: true,
  },
};

export const MODEL_IDS = Object.keys(MODEL_CONFIGS) as ModelId[];

export const DEFAULT_MODEL: ModelId = 'onnx-community/whisper-small';
export const DEFAULT_LANGUAGE = '';

// ── Storage keys (avoids magic strings) ────────────────────────────────

export const STORAGE_KEYS = {
  selectedModel: 'selectedModel',
  selectedLanguage: 'selectedLanguage',
  /** Array of model IDs that have been successfully loaded at least once. */
  downloadedModels: 'downloadedModels',
  /** Last known panel position { left: string, top: string } in CSS px values. */
  panelPosition: 'panelPosition',
  enableTimestamps: 'enableTimestamps',
  silentMode: 'silentMode',
  isPaused: 'isPaused',
} as const;

// ── Transcription cache ────────────────────────────────────────────────
//
// Cached transcriptions live in the same chrome.storage.local namespace as the
// preferences above, keyed by the SHA-256 of the audio. The prefix keeps the
// two apart so the cache can be pruned without touching the user's settings.

export const TRANSCRIPTION_KEY_PREFIX = 'tx:';

/** Storage key for the cached transcription of a given audio hash. */
export function transcriptionKey(hash: string): string {
  return TRANSCRIPTION_KEY_PREFIX + hash;
}

export function isTranscriptionKey(key: string): boolean {
  return key.startsWith(TRANSCRIPTION_KEY_PREFIX);
}

/** Keys written by versions ≤1.1.1, which used the bare hash. */
export function isLegacyTranscriptionKey(key: string): boolean {
  return /^[0-9a-f]{64}$/.test(key);
}

export interface CachedTranscription {
  text: string;
  /** Epoch ms of the last write — used to evict the oldest entries first. */
  ts: number;
}

/** Upper bound on cached transcriptions; the oldest are evicted past this. */
export const MAX_CACHED_TRANSCRIPTIONS = 500;

// ── Extension messages (discriminated union) ───────────────────────────

export type ExtensionMessage =
  | { type: 'TOGGLE_PANEL' }
  /** Liveness probe: only a content script with a valid extension context replies. */
  | { type: 'PING' }
  | { type: 'TRANSCRIBE'; pcmBase64: string; hash: string; returnTimestamps?: boolean }
  | { type: 'WHISPER_TRANSCRIBE'; pcmBase64: string; model: string; language?: string; returnTimestamps?: boolean }
  | { type: 'WHISPER_PRELOAD'; model: string }
  | { type: 'WHISPER_STOP' }
  | { type: 'WHISPER_UNLOAD'; modelId: string }
  | { type: 'STOP_TRANSCRIPTION' }
  /** Broadcast to all WA tabs when user clicks Stop — lets content script suppress the "no text" fallback. */
  | { type: 'TRANSCRIPTION_STOPPED' }
  | { type: 'MODEL_DOWNLOAD_PROGRESS'; progress: number }
  | { type: 'STATUS_UPDATE'; status: string; hash?: string }
  /**
   * Ask the offscreen document to load a model. `modelId` is carried explicitly
   * rather than read back from storage: the panel writes the new selection and
   * sends this in the same tick, so a reader could still see the old value.
   */
  | { type: 'PRELOAD_MODEL'; modelId?: ModelId }
  /** Sent by offscreen when a model finishes loading (downloaded + in memory). */
  | { type: 'MODEL_LOADED'; modelId: string }
  /** Sent by content script to request model deletion from cache. */
  | { type: 'DELETE_MODEL'; modelId: string }
  /** Broadcast to all WA tabs after a model has been deleted from cache. */
  | { type: 'MODEL_DELETED'; modelId: string }
  /** Broadcast to all WA tabs when a model fails to load (download error, etc.). */
  | { type: 'MODEL_LOAD_FAILED'; modelId: string };
