import { pipeline, env, Tensor, WhisperTextStreamer } from '@huggingface/transformers';
import {
  type ModelId,
  MODEL_CONFIGS,
  DEFAULT_MODEL,
  NO_REPEAT_NGRAM_SIZE,
  mayUseWebGpu,
  q8Modules,
} from '../shared/types';
import { S } from '../shared/strings';
import { languageLabel } from '../shared/language';
import { base64ToFloat32 } from '../shared/pcm';
import { deduplicateRepetitions, extractText, isNonSpeech } from '../shared/text';

window.addEventListener('unhandledrejection', (event) => {
  console.error('[WA Transcriber] Unhandled Rejection Caught:', event.reason);
  // Prevent Chrome from terminating the offscreen document due to the uncaught error
  event.preventDefault(); 
});

const wasmBase = chrome.runtime.getURL('wasm/');
(env as any).backends.onnx.wasm.wasmPaths = wasmBase;
(env as any).backends.onnx.logLevel = 'fatal';
// transformers.js sets webgpu.powerPreference = 'high-performance' by default, which
// triggers a native Chromium warning on Windows ("currently ignored", crbug.com/369219127).
// Clear it so requestAdapter() is called without the option and the warning never fires.
if ((env as any).backends?.onnx?.webgpu) {
  (env as any).backends.onnx.webgpu.powerPreference = undefined;
}

function isOnnxNoise(msg: string): boolean {
  return msg.includes('VerifyEachNodeIsAssignedToAnEp')
    || msg.includes('Unable to determine content-length')
    || msg.includes('The powerPreference option is currently ignored');
}

const originalWarn = console.warn;
console.warn = (...args) => {
  if (typeof args[0] === 'string' && isOnnxNoise(args[0])) return;
  originalWarn(...args);
};

const originalError = console.error;
console.error = (...args) => {
  if (typeof args[0] === 'string' && isOnnxNoise(args[0])) return;
  originalError(...args);
};

// Use as many threads as available when SharedArrayBuffer is accessible
// (Chrome extension offscreen documents are cross-origin isolated).
// Fall back to 1 thread if SharedArrayBuffer is unavailable for any reason.
const wasmThreads = typeof SharedArrayBuffer !== 'undefined'
  ? Math.min(navigator.hardwareConcurrency || 2, 4)
  : 1;
(env as any).backends.onnx.wasm.numThreads = wasmThreads;
console.log('[WA Transcriber] WASM threads:', wasmThreads);

type TranscriberPipeline = any;
let transcriber: TranscriberPipeline | null = null;
let loadedModelId: ModelId | null = null;
// Tracks an in-progress model load so concurrent calls for the same model share one promise.
let loadingPromise: Promise<TranscriberPipeline> | null = null;
let loadingForModelId: ModelId | null = null;

// ── WebGPU crash tracking ──────────────────────────────────────────────
//
// A hard WebGPU crash tears down the offscreen document without running any
// catch block, so the only way to notice is a marker written before the load
// and cleared after it. A *count* rather than a flag matters here: the document
// can also be torn down mid-load for perfectly benign reasons (Chrome reclaiming
// it, the user closing the last tab), and a single stray marker used to disable
// WebGPU for that model permanently and silently.
const WEBGPU_FAILURE_LIMIT = 2;

// The count is scoped to the extension version, because reaching the limit is
// otherwise permanent: at the limit WebGPU is never attempted again, and only an
// attempt can clear the count. Failures caused by a bug the user has since
// updated past would keep the GPU switched off forever, silently — which is
// exactly what the missing-WASM build did, since a load that cannot find any
// backend also cannot reach the line that clears the marker. A version bump is
// the one signal available here that the cause may be gone.
//
// The version is a build-time constant rather than chrome.runtime.getManifest():
// the `chrome.runtime` an offscreen document sees carries only the messaging
// surface, so getManifest is not a function there, and calling it threw a
// TypeError out of recordWebgpuAttempt that aborted the first WebGPU-eligible
// transcription outright. See the `define` map in build.mjs.
const EXTENSION_VERSION = __EXT_VERSION__;

function webgpuFailKey(modelId: ModelId): string {
  return `webgpu_fail:${modelId}`;
}

// Bookkeeping, not a step of the load: nothing here may take a transcription
// down with it. The getManifest TypeError above did exactly that from inside
// recordWebgpuAttempt, and localStorage can throw on its own too (blocked by
// policy, quota exhausted). A miss costs at most one wrong device choice.
function webgpuFailCount(modelId: ModelId): number {
  try {
    const raw = localStorage.getItem(webgpuFailKey(modelId));
    if (!raw) return 0;
    const { n, v } = JSON.parse(raw) as { n?: unknown; v?: unknown };
    if (v !== EXTENSION_VERSION) return 0;
    return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    // Either localStorage is unavailable, or the value is in the older format —
    // a bare number with no version attached. Every count written in that format
    // predates this fix, so it is discarded rather than migrated.
    return 0;
  }
}

function recordWebgpuAttempt(modelId: ModelId): void {
  try {
    localStorage.setItem(
      webgpuFailKey(modelId),
      JSON.stringify({ n: webgpuFailCount(modelId) + 1, v: EXTENSION_VERSION })
    );
  } catch (e) {
    console.warn('[WA Transcriber] Could not record WebGPU attempt:', e);
  }
}

function clearWebgpuMarker(modelId: ModelId): void {
  try {
    localStorage.removeItem(webgpuFailKey(modelId));
  } catch { /* see recordWebgpuAttempt — never fatal */ }
}

/**
 * Tell the panel a model is usable. The settings button waits on MODEL_LOADED
 * to leave its "Loading…" state, so this has to be sent on *every* path that
 * ends with a usable pipeline — including the one where the model was already
 * in memory and nothing had to be loaded at all.
 */
function announceReady(modelId: ModelId): void {
  void chrome.runtime.sendMessage({ type: 'MODEL_LOADED', modelId });
  void chrome.runtime.sendMessage({ type: 'STATUS_UPDATE', status: S.modelReady });
}

// Bumped on every load. A load that finishes after a newer one started must not
// install itself as the active pipeline — otherwise switching A → B while A is
// still downloading leaves whichever finished last in memory, regardless of
// what the user selected.
let loadGeneration = 0;

async function getTranscriber(modelId: ModelId): Promise<TranscriberPipeline> {
  if (transcriber && loadedModelId === modelId) {
    announceReady(modelId);
    return transcriber;
  }

  // If a load for this exact model is already in flight, piggyback on it.
  if (loadingPromise && loadingForModelId === modelId) return loadingPromise;

  // A different model was requested — discard any previous instance.
  transcriber = null;
  loadedModelId = null;
  loadingForModelId = modelId;
  const generation = ++loadGeneration;

  loadingPromise = (async () => {
    const config = MODEL_CONFIGS[modelId] ?? MODEL_CONFIGS[DEFAULT_MODEL];

    let useWebGPU = false;
    try {
      // WebGPU used to be force-disabled for every q4 model, because the ONNX
      // Runtime Web WebGPU backend returned garbage on them ("[Music]" instead of
      // speech). Re-measured on 2026-08-04 against this exact pinned stack
      // (@huggingface/transformers 3.8.1 → onnxruntime-web 1.22.0-dev.20250409,
      // unchanged since the first commit): on all three models WebGPU output is
      // character-identical to WASM, so the exclusion is now per-model and about
      // speed only (see the `webgpu` flag in MODEL_CONFIGS and
      // docs/webgpu-onnxruntime-fix.md). The crash flag below and the WASM
      // fallback in the catch stay as the safety net.
      //
      // q8 is kept off the GPU, and "q8" has to be read per module rather than
      // per model. This check used to look only at decoder_model_merged, on the
      // theory that the exclusion was about the old "Can't perform where op"
      // crash, which is decoder-shaped (Where appears in the decoder's attention
      // masking, not in the encoder). That reasoning was about a *crash*; the q8
      // exclusion is about *output*, and it rests on q8 never having been
      // measured at all — the 2026-08-04 bench ran whisper-small flat at q4, and
      // the doc could still say "no model configured here uses q8" because the
      // per-module dtypes did not exist yet.
      //
      // Narrowing it to the decoder therefore put Small's q8 encoder on the GPU
      // in a configuration nobody had ever run, and it does not crash — it
      // returns gibberish. The encoder produces meaningless hidden states and
      // the decoder wanders the vocabulary, emitting fragments of languages that
      // were never spoken, or no valid token at all ("token_ids must be a
      // non-empty array of integers"). transformers.js warns that Whisper is
      // "extremely sensitive to quantization settings, especially of the
      // encoder"; this is what that warning looks like when it is ignored.
      // The predicate itself lives beside MODEL_CONFIGS, where the dtypes it
      // judges are declared, and is covered by test/model-config.test.ts.
      const blockedModules = q8Modules(config);
      if (config.webgpu && blockedModules.length > 0) {
        console.log(
          '[WA Transcriber] Staying on WASM — q8 is unverified on WebGPU:',
          blockedModules.join(', ')
        );
      }
      if ((navigator as any).gpu && mayUseWebGpu(config)) {
        const adapter = await (navigator as any).gpu.requestAdapter();
        if (adapter) {
          const failures = webgpuFailCount(modelId);
          if (failures >= WEBGPU_FAILURE_LIMIT) {
            console.warn(
              `[WA Transcriber] Skipping WebGPU after ${failures} unfinished attempts for model:`,
              modelId
            );
          } else {
            useWebGPU = true;
          }
        }
      }
    } catch (e) {
      console.warn('[WA Transcriber] WebGPU check failed:', e);
    }
    const deviceType = useWebGPU ? 'webgpu' : 'wasm';

    if (deviceType === 'wasm') {
      // Transformers.js v3 sometimes still tries to compile WebGPU shaders internally 
      // even when device: 'wasm' is passed, crashing the offscreen document.
      // We physically hide navigator.gpu to absolutely guarantee WASM is used.
      try {
        Object.defineProperty(navigator, 'gpu', { get: () => undefined, configurable: true });
      } catch (e) {}
    }

    console.log('[WA Transcriber] Loading model:', { model: modelId, device: deviceType, dtype: config.dtype });
    void chrome.runtime.sendMessage({
      type: 'STATUS_UPDATE',
      status: S.loadingModel(config.label),
    });

    let filesProgress: Record<string, { loaded: number; total: number }> = {};

    const createPipeline = (device: string) => pipeline('automatic-speech-recognition', modelId, {
      device,
      dtype: config.dtype,
      progress_callback: (info: any) => {
        if (info.status === 'progress') {
          filesProgress[info.file] = { loaded: info.loaded, total: info.total };
          let loaded = 0, total = 0;
          for (const s of Object.values(filesProgress)) { loaded += s.loaded; total += s.total; }
          const pct = total > 0 ? Math.round((loaded / total) * 100) : 0;
          void chrome.runtime.sendMessage({ type: 'MODEL_DOWNLOAD_PROGRESS', progress: pct });
        } else if (info.status === 'ready') {
          console.log(`[WA Transcriber] Model ready (${device}):`, modelId);
          void chrome.runtime.sendMessage({ type: 'MODEL_DOWNLOAD_PROGRESS', progress: 100 });
        }
      },
    } as Parameters<typeof pipeline>[2]);

    if (useWebGPU) {
      recordWebgpuAttempt(modelId);
    }

    let result: TranscriberPipeline;
    try {
      result = await createPipeline(deviceType);
      if (useWebGPU) {
        // Reached the end of the load — whatever happened, it wasn't a crash.
        clearWebgpuMarker(modelId);
      }
    } catch (err) {
      if (deviceType === 'webgpu') {
        console.warn('[WA Transcriber] WebGPU pipeline failed, falling back to WASM', err);
        filesProgress = {};
        // A caught failure is handled by the fallback below, so it doesn't count
        // against the crash budget.
        clearWebgpuMarker(modelId);
        result = await createPipeline('wasm');
      } else {
        throw err;
      }
    }

    if (generation === loadGeneration) {
      transcriber = result;
      loadedModelId = modelId;
      scheduleWarmUp(result, modelId, deviceType);
    } else {
      console.log('[WA Transcriber] Model load superseded, not installing:', modelId);
    }

    // Announce either way: the download did complete, and the panel needs to
    // stop showing this model as loading.
    announceReady(modelId);

    return result;
  })().finally(() => {
    if (loadingForModelId === modelId) {
      loadingPromise = null;
      loadingForModelId = null;
    }
  });

  return loadingPromise;
}

// ── Warm-up ────────────────────────────────────────────────────────────
//
// The first inference after a load is much slower than the ones that follow:
// on WebGPU it pays for shader compilation and pipeline creation, on WASM for
// the first pass through the graph. That cost is unavoidable, but it does not
// have to be paid by the user's first voice message. Running one throwaway
// inference right after the load moves it to a moment when nobody is waiting.
//
// It is queued on `transcribeChain` rather than run directly: a real
// transcription may arrive while this is still going, and the pipeline must not
// be entered twice concurrently.
const WARM_UP_SAMPLES = 16000; // 1 s at 16 kHz — one feature-extractor window

function scheduleWarmUp(t: TranscriberPipeline, modelId: ModelId, device: string): void {
  transcribeChain = transcribeChain.then(async () => {
    // A newer load may have replaced this pipeline while it sat in the queue.
    if (transcriber !== t) return;
    try {
      const startMs = Date.now();
      await t(new Float32Array(WARM_UP_SAMPLES), {
        task: 'transcribe',
        // Any language will do for one token on a buffer of silence, but naming
        // one keeps transformers.js from logging "No language specified —
        // defaulting to English", which surfaces on chrome://extensions as an
        // error and reads like a real transcription lost the user's setting.
        language: 'en',
        max_new_tokens: 1,
        num_beams: 1,
        temperature: 0,
        return_timestamps: false,
      } as Parameters<TranscriberPipeline>[1]);
      console.log(
        `[WA Transcriber] Warm-up done (${device}):`,
        modelId,
        `${Date.now() - startMs}ms`
      );
    } catch (err) {
      // Never fatal: the model is already announced as ready, and the next real
      // transcription simply pays the cost this was meant to absorb.
      console.warn('[WA Transcriber] Warm-up failed (harmless):', err);
    }
  });
}

// ── Language auto-detection ────────────────────────────────────────────
//
// Leaving `language` unset does *not* make transformers.js auto-detect. Its
// `_retrieve_init_tokens` still carries a `// TODO: Implement language
// detection` and, when no language is given, logs "No language specified -
// defaulting to English (en)" and transcribes as English. So "omit the option"
// would not be auto-detect, it would be English under another name — an Italian
// clip coming back as English-sounding nonsense, with nothing on screen to say
// why.
//
// Detection is therefore done here, the way Whisper itself does it: encode the
// audio, run a single decoder step from `<|startoftranscript|>`, and take the
// highest-scoring of the model's own `<|xx|>` language tokens. The winning code
// is then passed to the pipeline as a normal `language`, so every chunk of a
// long clip decodes in the same language rather than re-guessing per window.
const DETECT_SAMPLES = 30 * 16000; // the encoder never sees more than 30 s

async function detectLanguage(
  t: TranscriberPipeline,
  float32: Float32Array
): Promise<string | null> {
  try {
    const generationConfig = t.model?.generation_config;
    const langToId = generationConfig?.lang_to_id as Record<string, number> | undefined;
    const startToken = generationConfig?.decoder_start_token_id;
    if (!langToId || typeof startToken !== 'number') {
      console.warn('[WA Transcriber] Model exposes no language tokens — cannot auto-detect.');
      return null;
    }

    // A copy rather than a subarray: the feature extractor is free to treat the
    // buffer it is handed as its own.
    const window = float32.length > DETECT_SAMPLES ? float32.slice(0, DETECT_SAMPLES) : float32;
    const { input_features } = await t.processor(window);
    const outputs = await t.model.forward({
      input_features,
      decoder_input_ids: new Tensor('int64', new BigInt64Array([BigInt(startToken)]), [1, 1]),
    });

    // dims are [1, 1, vocab] — one step, so the scores start at index 0.
    const logits = outputs.logits.data as Float32Array;
    let bestToken = '';
    let bestScore = -Infinity;
    for (const [token, id] of Object.entries(langToId)) {
      const score = logits[id];
      if (score !== undefined && score > bestScore) {
        bestScore = score;
        bestToken = token;
      }
    }
    // Read first, release after: this runs once per clip, and the decoder also
    // hands back a full set of key/value tensors nobody is going to reuse.
    for (const value of Object.values(outputs)) {
      try { (value as { dispose?: () => void })?.dispose?.(); } catch { /* already gone */ }
    }

    const code = /^<\|([a-z]{2,3}(?:-[a-z]+)?)\|>$/i.exec(bestToken)?.[1];
    if (!code) {
      console.warn('[WA Transcriber] Unrecognised language token:', bestToken);
      return null;
    }
    console.log('[WA Transcriber] Detected language:', code);
    return code;
  } catch (err) {
    // Never fatal — the caller falls back to English and says so.
    console.warn('[WA Transcriber] Language detection failed:', err);
    return null;
  }
}

function logFloat32Stats(float32: Float32Array): void {
  let min = Infinity, max = -Infinity, sumSq = 0;
  for (let i = 0; i < float32.length; i++) {
    const v = float32[i];
    if (v < min) min = v;
    if (v > max) max = v;
    sumSq += v * v;
  }
  const rms = Math.sqrt(sumSq / float32.length);
  console.log('[WA Transcriber] Float32 stats:', {
    samples: float32.length,
    durationS: (float32.length / 16000).toFixed(2),
    min: min.toFixed(4),
    max: max.toFixed(4),
    rms: rms.toFixed(4),
    isSilent: rms < 0.001,
  });
}

// Serialize transcriptions: if two voice messages arrive before the first finishes,
// the second waits in this chain rather than calling the pipeline concurrently.
let transcribeChain: Promise<unknown> = Promise.resolve();

// ── Live partial results ───────────────────────────────────────────────
//
// Whisper decodes token by token, so the text exists long before the pipeline
// returns. Forwarding it as it appears turns a 40-second wait on a spinner into
// a transcript that fills itself in. The final text still comes from the
// pipeline's own result — this only drives the preview.
//
// Tokens arrive far faster than the panel can usefully repaint, and each update
// is a cross-context message, so they are coalesced into one send per interval.
const PARTIAL_INTERVAL_MS = 150;

function makePartialStreamer(t: TranscriberPipeline, hash: string): WhisperTextStreamer {
  // Text finalised by an earlier generate() call. With chunk_length_s the
  // pipeline calls generate() once per audio window, and the streamer is ended
  // after each; `committed` is what survives across those boundaries. Windows
  // overlap by the stride, so a preview of a long clip can repeat a word or two
  // across a seam — the pipeline's own result is the one that gets de-overlapped.
  let committed = '';
  let current = '';
  let lastSentAt = 0;
  let lastSentText = '';

  const send = (force: boolean): void => {
    if (stopRequested) return;
    const now = Date.now();
    if (!force && now - lastSentAt < PARTIAL_INTERVAL_MS) return;
    const text = (committed + current).trim();
    if (!text || text === lastSentText) return;
    lastSentAt = now;
    lastSentText = text;
    // Swallowed rather than left to the global unhandledrejection handler: this
    // fires several times a second, and a preview that failed to arrive is not
    // worth a console line — the final result comes back over the port anyway.
    void chrome.runtime
      .sendMessage({ type: 'TRANSCRIPTION_PARTIAL', hash, text })
      .catch(() => {});
  };

  return new WhisperTextStreamer(t.tokenizer, {
    skip_prompt: true,
    callback_function: (text: string) => {
      current += text;
      send(false);
    },
    on_finalize: () => {
      committed += current;
      current = '';
      send(true);
    },
  });
}

// Set to true by WHISPER_STOP; reset at the start of each new transcription.
// Allows the pipeline to finish its current forward pass while discarding the result,
// so the loaded model stays in memory for the next use.
let stopRequested = false;

chrome.runtime.onMessage.addListener(
  (
    message: { type: string; pcmBase64?: string; model?: string; language?: string; modelId?: string; returnTimestamps?: boolean; hash?: string; blockRepetitions?: boolean },
    _sender,
    sendResponse
  ) => {
    if (message.type === 'WHISPER_STOP') {
      stopRequested = true;
      return false;
    }

    if (message.type === 'WHISPER_UNLOAD') {
      if (loadedModelId === message.modelId) {
        transcriber = null;
        loadedModelId = null;
      }
      return false;
    }

    if (message.type === 'WHISPER_PRELOAD') {
      const modelId: ModelId = (message.model as ModelId | undefined) ?? DEFAULT_MODEL;
      void getTranscriber(modelId)
        .catch((err: unknown) => {
          void chrome.runtime.sendMessage({
            type: 'STATUS_UPDATE',
            status: S.downloadError(err instanceof Error ? err.message : String(err)),
          });
          void chrome.runtime.sendMessage({ type: 'MODEL_LOAD_FAILED', modelId });
        });
      // Acknowledge synchronously so the service worker can tell "the offscreen
      // document took the request" from "there was nobody listening yet".
      sendResponse({ started: true });
      return false;
    }

    if (message.type !== 'WHISPER_TRANSCRIBE') return false;

    const sr = sendResponse;
    const pcmBase64 = message.pcmBase64!;
    const modelId: ModelId = (message.model as ModelId | undefined) ?? DEFAULT_MODEL;
    // `undefined` here means "auto" — the language is worked out below, never
    // left unset, because unset means English to transformers.js.
    const requestedLanguage: string | undefined =
      message.language && message.language !== 'auto' ? message.language : undefined;

    transcribeChain = transcribeChain
      .then(async () => {
        stopRequested = false;
        try {
          const t = await getTranscriber(modelId);
          const config = MODEL_CONFIGS[modelId] ?? MODEL_CONFIGS[DEFAULT_MODEL];

          const float32 = base64ToFloat32(pcmBase64);
          console.log('[WA Transcriber] pcmBase64 received, decoded length:', float32.length);
          logFloat32Stats(float32);

          const durationS = float32.length / 16000;
          const chunked = durationS > 25;
          const chunkingOptions: Record<string, number> =
            chunked ? { chunk_length_s: 30, stride_length_s: 5 } : {};

          let language = requestedLanguage;
          let detected: string | null = null;
          if (!language) {
            void chrome.runtime.sendMessage({
              type: 'STATUS_UPDATE',
              status: S.detectingLanguage,
              hash: message.hash,
            });
            detected = await detectLanguage(t, float32);
            // English either way when detection fails — but named explicitly, so
            // the status line below can admit it was a fallback rather than let
            // transformers.js pick English in silence.
            language = detected ?? 'en';
          }

          void chrome.runtime.sendMessage({
            type: 'STATUS_UPDATE',
            status: requestedLanguage
              ? S.transcribing(config.label)
              : detected
                ? S.transcribingDetected(config.label, languageLabel(detected))
                : S.languageDetectFailed(config.label),
            hash: message.hash,
          });

          const startMs = Date.now();
          const result = await t(float32, {
            language,
            ...chunkingOptions,
            ...(message.hash ? { streamer: makePartialStreamer(t, message.hash) } : {}),
            task: 'transcribe',
            // Chunked clips need timestamp tokens from the model even when the
            // user never asked to see any: transformers.js only trims the ~5 s
            // overlap between windows precisely when it can see where each
            // window's speech starts and ends. Without that, `return_timestamps:
            // false` makes the model emit `<|notimestamps|>` and suppresses those
            // tokens outright (WhisperTimeStampLogitsProcessor never engages), so
            // the merge falls back to a blind longest-common-subsequence match
            // over raw token ids for the whole clip in one shot. That match fails
            // whenever the two windows transcribe the overlap slightly
            // differently — which two independent greedy decodes of the same
            // audio routinely do — and the result is a whole sentence appearing
            // twice, reworded each time, mid-transcript. `result.text` stays the
            // clean, unmarked-up string in every case (transformers.js computes
            // it before deciding whether to attach `.chunks`), so this only
            // unlocks the precise merge; it changes nothing extractText reads.
            return_timestamps: chunked ? true : !!message.returnTimestamps,
            num_beams: 1,
            temperature: 0,
            repetition_penalty: 1.1,
            // Off unless the user asks for it: forbidding an n-gram steers the
            // decoder away from the words it judged most likely, so a
            // transcript that never looped can come back slightly reworded.
            ...(message.blockRepetitions ? { no_repeat_ngram_size: NO_REPEAT_NGRAM_SIZE } : {}),
          } as Parameters<TranscriberPipeline>[1]);

          const elapsedMs = Date.now() - startMs;
          console.log('[WA Transcriber] Whisper raw result:', result, `(${(elapsedMs / 1000).toFixed(1)}s)`);

          if (stopRequested) {
            console.log('[WA Transcriber] Transcription discarded (user stopped).');
            try { sr({ text: '' }); } catch { /* channel already closed */ }
            return;
          }

          const text = message.returnTimestamps
            ? extractText(result, true)
            : deduplicateRepetitions(extractText(result, false));
          console.log('[WA Transcriber] Extracted text:', JSON.stringify(text));

          if (isNonSpeech(text)) {
            console.warn('[WA Transcriber] Hallucination or empty:', JSON.stringify(text));
            void chrome.runtime.sendMessage({
              type: 'STATUS_UPDATE',
              status: text ? S.noiseOnly(text) : S.noText,
            });
            try { sr({ text: '' }); } catch { /* channel already closed */ }
          } else {
            try { sr({ text, elapsedMs }); } catch { /* channel already closed */ }
          }
        } catch (err) {
          const errMsg = err instanceof Error ? err.message : String(err);
          console.error('[WA Transcriber] Whisper error:', err);
          void chrome.runtime.sendMessage({
            type: 'STATUS_UPDATE',
            status: S.whisperError(errMsg),
          });
          try { sr({ text: '' }); } catch { /* channel already closed */ }
        }
      })
      .catch(() => { try { sr({ text: '' }); } catch { /* channel already closed */ } });

    return true;
  }
);
