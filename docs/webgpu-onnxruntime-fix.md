# WebGPU re-enablement — tracking microsoft/onnxruntime#29599

## Status: waiting on upstream merge

WebGPU is currently force-disabled for q4/q8 models in
[`src/offscreen/whisper.ts`](../src/offscreen/whisper.ts) (see the comment above
`useWebGPU`). This doc tracks the upstream fix that removes the need for that
workaround, and records the local validation already done so the re-enable is a
five-minute change once the fix ships.

## The bug

`onnxruntime-web`'s WebGPU backend accumulates MatMul/MatMulNBits dot products in
the output element type. For fp16/q4f16 models (Whisper q4 included) that's `f16`,
whose max value is ~65504. With hidden dimensions ≥ 2048 the accumulated sum
routinely overflows to `+Inf`, which propagates as `NaN` through LayerNorm/Softmax.
Symptom: Whisper hallucinates `[Music]`/garbage instead of transcribing.
CPU/WASM is unaffected (MLAS accumulates in f32 internally).

Upstream issue: [microsoft/onnxruntime#26732](https://github.com/microsoft/onnxruntime/issues/26732)
(auto-closed by stale-bot without a runtime fix — still reproducible).

## The fix

[microsoft/onnxruntime#29599](https://github.com/microsoft/onnxruntime/pull/29599) —
promotes the MatMul/MatMulNBits accumulators from `f16` to `f32` in the JSEP
(`js/web/lib/wasm/jsep/webgpu/ops/`) shader generators. This is the exact code path
`onnxruntime-web` uses in the browser (JSEP generates WGSL from TypeScript and runs
it via the WebGPU API directly — no wasm binary rebuild needed for this fix).
Zero bandwidth regression: weights/activations stay in their original dtype;
only register/workgroup-level accumulators become f32.

Status as of 2026-07-07: **open, not merged**.

## Local validation already done

Because JSEP is pure TypeScript, the fix could be validated without a full
onnxruntime C++/Emscripten build:

1. Sparse-cloned `microsoft/onnxruntime` (`js/web` + `js/common` only) and checked
   out `refs/pull/29599/head`.
2. Built `onnxruntime-web` from that source (`node ./script/build.ts`, via
   `ts-node --transpile-only`; pulled prebuilt wasm binaries with
   `script/pull-prebuilt-wasm-artifacts.ts` since the fix doesn't touch the wasm
   binary itself).
3. Swapped the resulting `dist/` into a local copy's
   `node_modules/onnxruntime-web/dist` (the version `@huggingface/transformers`
   resolves to), keeping a backup of the original.
4. Temporarily removed the `q4`/`q8` exclusion in `whisper.ts` to force WebGPU on,
   rebuilt the extension, and ran a same-audio A/B test in Chrome (whisper-small, q4):

| Device | Time | Output |
|---|---|---|
| WASM (baseline) | 26.7s | correct, full transcript |
| WebGPU (patched onnxruntime-web) | 13.2s | **identical text**, correct |

No `[Music]`/garbage output, no crash, ~2x speedup. Console confirmed
`Model ready (webgpu): onnx-community/whisper-small` with no fallback to WASM.

Only whisper-small (q4) was tested this way. The fix itself is generic (patches the
shared MatMul/MatMulNBits kernels, not a whisper-small-specific path), so tiny and
large-v3-turbo (both also q4) are expected to benefit equally — worth re-running the
same A/B once re-enabling for real, as a regression check across all three models.

## What to do once #29599 is merged and released

1. Bump `onnxruntime-web` (transitively via `@huggingface/transformers`) to a
   version that includes the fix.
2. In `src/offscreen/whisper.ts`, remove the `!['q4', 'q8'].includes(config.dtype)`
   exclusion (and the associated comment) so WebGPU is attempted for all dtypes,
   same as today's non-q4/q8 path.
3. Re-run the A/B test above (WASM vs WebGPU, same cached-then-cleared audio) for
   all three models before shipping, using `chrome.storage.local` cache-clear
   between runs so each device actually re-transcribes instead of hitting cache.
4. Update the README note in the Models section that currently explains why
   WebGPU is disabled.
