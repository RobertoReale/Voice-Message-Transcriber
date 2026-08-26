import { test } from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_MODEL,
  MODEL_CONFIGS,
  MODEL_IDS,
  expectedOnnxFiles,
  isStaleModelFile,
  mayUseWebGpu,
  modelDesc,
  q8Modules,
  type ModelId,
} from '../src/shared/types.ts';

const HF = 'https://huggingface.co';
const url = (id: string, file: string) => `${HF}/${id}/resolve/main/onnx/${file}`;

// ── Dtype policy ───────────────────────────────────────────────────────

test('every model declares a dtype for both modules transformers.js loads', () => {
  for (const id of MODEL_IDS) {
    const { dtype } = MODEL_CONFIGS[id];
    assert.ok(dtype.encoder_model, `${id} has no encoder dtype`);
    assert.ok(dtype.decoder_model_merged, `${id} has no decoder dtype`);
  }
});

test('every declared dtype maps to a real ONNX filename suffix', () => {
  for (const id of MODEL_IDS) {
    assert.notEqual(
      expectedOnnxFiles(MODEL_CONFIGS[id]),
      null,
      `${id} uses a dtype transformers.js has no suffix for`
    );
  }
});

// The encoder is the module the transformers.js docs single out as sensitive to
// quantization. 4-bit is block-wise and far more aggressive than int8, so it is
// only acceptable where the alternative is unaffordable — see the note in
// MODEL_CONFIGS about large-v3-turbo's 645 MB int8 encoder.
test('only large-v3-turbo quantizes its encoder to 4 bits', () => {
  for (const id of MODEL_IDS) {
    if (MODEL_CONFIGS[id].dtype.encoder_model !== 'q4') continue;
    assert.equal(
      id,
      'onnx-community/whisper-large-v3-turbo',
      `${id} quantizes its encoder to q4 without the size justification`
    );
  }
});

test('4-bit decoders are only used where the model runs on the GPU', () => {
  for (const id of MODEL_IDS) {
    const cfg = MODEL_CONFIGS[id];
    if (cfg.dtype.decoder_model_merged !== 'q4') continue;
    assert.equal(cfg.webgpu, true, `${id} pairs a q4 decoder with a WASM-only model`);
  }
});

// ── WebGPU eligibility ─────────────────────────────────────────────────
//
// q8 on the ONNX Runtime Web WebGPU backend has never been measured, and it does
// not fail loudly when it is wrong — whisper-small shipped with a q8 encoder on
// the GPU and returned gibberish. See docs/webgpu-onnxruntime-fix.md.

test('no model reaches the GPU with a module at an unmeasured dtype', () => {
  for (const id of MODEL_IDS) {
    const cfg = MODEL_CONFIGS[id];
    if (!mayUseWebGpu(cfg)) continue;
    assert.deepEqual(q8Modules(cfg), [], `${id} would run q8 modules on the GPU`);
  }
});

test('a q8 module blocks the GPU whichever module it is', () => {
  const base = MODEL_CONFIGS['onnx-community/whisper-large-v3-turbo'];
  assert.equal(mayUseWebGpu(base), true, 'the all-q4 model is the control');

  for (const module of ['encoder_model', 'decoder_model_merged'] as const) {
    const cfg = { ...base, dtype: { ...base.dtype, [module]: 'q8' as const } };
    assert.equal(mayUseWebGpu(cfg), false, `a q8 ${module} was allowed on the GPU`);
    assert.deepEqual(q8Modules(cfg), [module]);
  }
});

test('the speed preference still wins when nothing is quantized to int8', () => {
  const cfg = { ...MODEL_CONFIGS['onnx-community/whisper-large-v3-turbo'], webgpu: false };
  assert.equal(mayUseWebGpu(cfg), false, 'webgpu:false must remain decisive');
});

// ── Labels ─────────────────────────────────────────────────────────────

test('the button caption is derived from the size, so it cannot drift', () => {
  assert.equal(modelDesc(MODEL_CONFIGS['onnx-community/whisper-tiny']), '~41 MB · fastest · lowest accuracy');
});

test('sizes are quoted in GB once they pass a thousand megabytes', () => {
  const desc = modelDesc({ ...MODEL_CONFIGS[DEFAULT_MODEL], sizeMb: 1200 });
  assert.ok(desc.startsWith('~1.2 GB'), desc);
});

test('models are listed smallest first', () => {
  const sizes = MODEL_IDS.map((id) => MODEL_CONFIGS[id].sizeMb);
  assert.deepEqual(sizes, [...sizes].sort((a, b) => a - b));
});

// The default is the largest model on purpose (see DEFAULT_MODEL), so size is
// not the property to assert on. What must hold is that it can reach the GPU:
// a ~759 MB model that quietly falls back to WASM for every user is the one
// configuration that would make this default indefensible.
test('the default model exists and may run on the GPU', () => {
  assert.ok(MODEL_IDS.includes(DEFAULT_MODEL));
  assert.equal(mayUseWebGpu(MODEL_CONFIGS[DEFAULT_MODEL]), true);
});

// ── Stale-weight eviction ──────────────────────────────────────────────

const TINY: ModelId = 'onnx-community/whisper-tiny';

test('the files a model currently loads are never evicted', () => {
  for (const id of MODEL_IDS) {
    for (const file of expectedOnnxFiles(MODEL_CONFIGS[id])!) {
      assert.equal(
        isStaleModelFile(url(id, file), id),
        false,
        `${id} would evict the weights it is about to load: ${file}`
      );
    }
  }
});

test('weights from the previous dtype are evicted', () => {
  // v1.2.1 shipped Tiny at q4; it now loads _quantized.
  assert.equal(isStaleModelFile(url(TINY, 'encoder_model_q4.onnx'), TINY), true);
  assert.equal(isStaleModelFile(url(TINY, 'decoder_model_merged_q4.onnx'), TINY), true);
});

test('external-data files follow the weights they belong to', () => {
  const kept = expectedOnnxFiles(MODEL_CONFIGS[TINY])![0];
  assert.equal(isStaleModelFile(url(TINY, `${kept}_data`), TINY), false);
  assert.equal(isStaleModelFile(url(TINY, 'encoder_model_q4.onnx_data'), TINY), true);
});

test('non-weight files are left alone', () => {
  for (const file of ['config.json', 'tokenizer.json', 'preprocessor_config.json']) {
    assert.equal(isStaleModelFile(`${HF}/${TINY}/resolve/main/${file}`, TINY), false, file);
  }
});

test('a URL for a different model is never judged against this one', () => {
  const other: ModelId = 'onnx-community/whisper-small';
  assert.equal(isStaleModelFile(url(other, 'encoder_model_q4.onnx'), TINY), false);
});
