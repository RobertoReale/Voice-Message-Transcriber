// ── Model configuration ────────────────────────────────────────────────

export type ModelId =
  | 'onnx-community/whisper-tiny'
  | 'onnx-community/whisper-base'
  | 'onnx-community/whisper-small'
  | 'onnx-community/whisper-large-v3-turbo';

/**
 * Per-module quantization. Whisper is an encoder-decoder model, and the
 * transformers.js docs are explicit that it is "extremely sensitive to
 * quantization settings, especially of the encoder" — hence a dtype per module
 * rather than one flat setting.
 *
 * These are the only two modules transformers.js instantiates for Whisper, so
 * the pair also determines the download size (see `sizeMb`).
 */
export type Dtype = 'fp32' | 'fp16' | 'int8' | 'uint8' | 'q8' | 'q4' | 'q4f16' | 'bnb4';

// A type alias rather than an interface: transformers.js types the option as
// Record<string, DataType>, and only aliases get TypeScript's implicit index
// signature.
export type DtypeSpec = Record<'encoder_model' | 'decoder_model_merged', Dtype>;

export interface ModelConfig {
  dtype: DtypeSpec;
  label: string;
  badge: string;
  /**
   * Download size in MB: encoder_model + decoder_model_merged at the dtypes
   * above, taken from the file listing of the model repo. Kept next to `dtype`
   * because the two must move together — the previous flat `desc` string had
   * drifted to less than half the real figure.
   */
  sizeMb: number;
  /** Speed/accuracy note shown after the size in the model button. */
  note: string;
  /**
   * Whether this model is worth running on the GPU when WebGPU is available.
   * Measured per model rather than assumed: on a 25.7 s clip, tiny is faster on
   * WASM on both an Intel Iris Xe and a discrete GPU (1.7 s vs 2.4 s at steady
   * state), because the dispatch overhead outweighs the compute at that size.
   * Small and large-v3-turbo are 1.5x and 2.8x faster on WebGPU.
   *
   * A speed preference, not the final word: whisper.ts overrides it to WASM for
   * any model with a q8 module, which on WebGPU returns gibberish rather than
   * speech. Small carries `true` here because the timing above is real and the
   * flag should keep saying so — but with a q8 encoder it will run on WASM
   * regardless, and the GPU only becomes reachable if that dtype changes.
   */
  webgpu: boolean;
}

/**
 * Dtype policy, applied uniformly below:
 *
 *  - The encoder never goes below int8 (`q8`). int8 was the transformers.js v2
 *    default for Whisper and is well proven; 4-bit is block-wise and far more
 *    aggressive, and it is the encoder the docs warn about. The one exception is
 *    large-v3-turbo, whose int8 encoder is 645 MB against 425 MB for q4 — at
 *    that size the extra 220 MB is not a trade this extension can make by
 *    default.
 *  - The decoder is `q4` where the model runs on WebGPU (MatMulNBits is well
 *    served there) and `q8` on WASM, where int8 kernels are the mature path.
 *
 * Note that on the small models 4-bit is *larger* than 8-bit, not smaller:
 * `MatMulNBits` carries scales and zero-points and leaves the embedding tables
 * in fp32, which dominate at this scale. Whisper Tiny at q4 was 96 MB; the same
 * model at q8 is 41 MB.
 */
export const MODEL_CONFIGS: Record<ModelId, ModelConfig> = {
  'onnx-community/whisper-tiny': {
    dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
    label: 'Whisper Tiny',
    badge: '🚀',
    sizeMb: 41,
    note: 'fastest · lowest accuracy',
    webgpu: false,
  },
  'onnx-community/whisper-base': {
    dtype: { encoder_model: 'q8', decoder_model_merged: 'q8' },
    label: 'Whisper Base',
    badge: '🏃',
    sizeMb: 77,
    note: 'fast · light',
    webgpu: false,
  },
  'onnx-community/whisper-small': {
    dtype: { encoder_model: 'q8', decoder_model_merged: 'q4' },
    label: 'Whisper Small',
    badge: '⚡',
    sizeMb: 325,
    note: 'accurate · lighter download',
    webgpu: true,
  },
  'onnx-community/whisper-large-v3-turbo': {
    dtype: { encoder_model: 'q4', decoder_model_merged: 'q4' },
    label: 'Whisper Large v3 Turbo',
    badge: '🎯',
    sizeMb: 759,
    note: 'most accurate · default',
    webgpu: true,
  },
};

/**
 * The modules `config` quantizes to int8, by name. Empty for a model that uses
 * none.
 */
export function q8Modules(config: ModelConfig): string[] {
  return Object.entries(config.dtype)
    .filter(([, dtype]) => dtype === 'q8')
    .map(([module]) => module);
}

/**
 * Whether `config` may run on the GPU at all.
 *
 * The `webgpu` flag is a speed preference; this is the correctness gate over it.
 * q8 has never been measured on the ONNX Runtime Web WebGPU backend, and running
 * it there unmeasured does not fail loudly — it returns gibberish, because the
 * encoder emits meaningless hidden states (see docs/webgpu-onnxruntime-fix.md).
 *
 * Every module counts. The damage came from reading "q8 is excluded" as a claim
 * about the decoder, which put Small's q8 encoder on the GPU in a configuration
 * that had never been run on any backend.
 */
export function mayUseWebGpu(config: ModelConfig): boolean {
  return config.webgpu && q8Modules(config).length === 0;
}

/**
 * The model button caption. Derived rather than stored so it cannot drift away
 * from `dtype`/`sizeMb` the way the old hand-written `desc` field did.
 */
export function modelDesc(config: ModelConfig): string {
  const size = config.sizeMb >= 1000
    ? `~${(config.sizeMb / 1000).toFixed(1)} GB`
    : `~${config.sizeMb} MB`;
  return `${size} · ${config.note}`;
}

export const MODEL_IDS = Object.keys(MODEL_CONFIGS) as ModelId[];

/**
 * How transformers.js turns a dtype into an ONNX filename suffix.
 * Mirrors DEFAULT_DTYPE_SUFFIX_MAPPING in @huggingface/transformers.
 */
const DTYPE_SUFFIX: Record<Dtype, string> = {
  fp32: '',
  fp16: '_fp16',
  int8: '_int8',
  uint8: '_uint8',
  q8: '_quantized',
  q4: '_q4',
  q4f16: '_q4f16',
  bnb4: '_bnb4',
};

/**
 * The ONNX filenames a model will actually fetch under its current dtype.
 *
 * Used to evict the files it *used* to fetch: changing a dtype changes the
 * filename, so the previous weights stay in the cache forever, taking up as
 * much space as the model the user thinks they have (Tiny at q4 was 96 MB).
 * Returning `null` means the dtype is unknown and nothing should be evicted.
 */
export function expectedOnnxFiles(config: ModelConfig): string[] | null {
  const encoder = DTYPE_SUFFIX[config.dtype.encoder_model];
  const decoder = DTYPE_SUFFIX[config.dtype.decoder_model_merged];
  if (encoder === undefined || decoder === undefined) return null;
  return [`encoder_model${encoder}.onnx`, `decoder_model_merged${decoder}.onnx`];
}

/**
 * Whether a cached URL is an ONNX weight file for `modelId` that the model no
 * longer loads. External-data files (`.onnx_data`) follow their `.onnx`.
 */
export function isStaleModelFile(url: string, modelId: ModelId): boolean {
  if (!url.includes(`/${modelId}/`)) return false;
  const name = url.split('/').pop() ?? '';
  if (!name.endsWith('.onnx') && !name.endsWith('.onnx_data')) return false;
  const expected = expectedOnnxFiles(MODEL_CONFIGS[modelId]);
  if (!expected) return false;
  return !expected.some((f) => name === f || name === `${f}_data`);
}

/**
 * The largest model, deliberately.
 *
 * The smaller three are kept for metered connections and low-end machines, but
 * they are not what this extension should hand a first-time user: on real voice
 * messages, Large v3 Turbo is the only one that transcribes reliably enough to
 * be worth reading. It is also the fastest of the accurate options, because it
 * is the one model here that runs its whole graph on the GPU (q4 encoder *and*
 * decoder), where it measured 2.8x faster than WASM.
 *
 * The cost is the ~759 MB first download, paid once and cached.
 */
export const DEFAULT_MODEL: ModelId = 'onnx-community/whisper-large-v3-turbo';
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
  /** Forbid the decoder from repeating an n-gram, so loops cannot form. */
  blockRepetitions: 'blockRepetitions',
  silentMode: 'silentMode',
  isPaused: 'isPaused',
} as const;

/**
 * Size of the n-gram the decoder may not repeat when `blockRepetitions` is on.
 *
 * Deliberately generous. Whisper's loops are built from short units — three or
 * four words is typical — but a unit that repeats also repeats every longer
 * n-gram that spans it, so a large n still catches them. What a large n avoids
 * is the false positive: six words recurring verbatim inside a single 30-second
 * window is a loop, whereas four words can be someone circling back on a
 * thought. The decoder is only steered away from the exact repeat, and
 * `deduplicateRepetitions` still cleans up whatever slips through.
 */
export const NO_REPEAT_NGRAM_SIZE = 6;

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
  /** `hash` identifies the transcription so partial results can be routed back to its bubble. */
  | { type: 'WHISPER_TRANSCRIBE'; pcmBase64: string; model: string; language?: string; returnTimestamps?: boolean; hash?: string; blockRepetitions?: boolean }
  | { type: 'WHISPER_PRELOAD'; model: string }
  | { type: 'WHISPER_STOP' }
  | { type: 'WHISPER_UNLOAD'; modelId: string }
  | { type: 'STOP_TRANSCRIPTION' }
  /** Broadcast to all WA tabs when user clicks Stop — lets content script suppress the "no text" fallback. */
  | { type: 'TRANSCRIPTION_STOPPED' }
  | { type: 'MODEL_DOWNLOAD_PROGRESS'; progress: number }
  | { type: 'STATUS_UPDATE'; status: string; hash?: string }
  /**
   * Text decoded so far for the transcription identified by `hash`. Emitted
   * while the model is still generating so the panel can fill in progressively
   * instead of showing a spinner for the whole clip.
   */
  | { type: 'TRANSCRIPTION_PARTIAL'; hash: string; text: string }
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
