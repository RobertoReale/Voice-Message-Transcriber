// build.mjs — custom build script for the WhatsApp Web Transcriber extension
//
// Chrome MV3 content scripts cannot use ES-module `import` statements.
// This script:
//   1. Uses esbuild to bundle content.js + injected.js as self-contained IIFEs.
//   2. Uses Vite (Rollup) to bundle background.js + offscreen.js as ES modules.
//   3. Copies the WASM ORT backend files into dist/wasm/.

import { build } from 'vite';
import { buildSync } from 'esbuild';
import { viteStaticCopy } from 'vite-plugin-static-copy';
import { resolve, dirname } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync } from 'fs';
import { join } from 'path';

const __dirname = dirname(fileURLToPath(import.meta.url));
const outDir = resolve(__dirname, 'dist');

// ── 0. Build-time constants ────────────────────────────────────────────────
//    The extension version has to be readable from the offscreen document,
//    whose `chrome.runtime` exposes only the messaging surface — no
//    getManifest(). Substituting it here is the one way to have it in every
//    context, and it comes from the manifest that actually ships.
const readJson = (p) => JSON.parse(readFileSync(resolve(__dirname, p), 'utf8'));
const manifest = readJson('public/manifest.json');
const pkg = readJson('package.json');
if (manifest.version !== pkg.version) {
  console.error(
    `[build] ✗ version mismatch: manifest.json ${manifest.version} vs package.json ${pkg.version}`
  );
  process.exit(1);
}
const define = { __EXT_VERSION__: JSON.stringify(manifest.version) };
console.log(`[build] version ${manifest.version}`);

// ── 1. Clean dist ──────────────────────────────────────────────────────────
rmSync(outDir, { recursive: true, force: true });
mkdirSync(outDir, { recursive: true });
console.log('[build] dist/ cleaned');

// ── 2. Bundle content + injected as self-contained IIFEs via esbuild ───────
//    esbuild resolves TypeScript imports and tree-shakes without needing
//    @rollup/plugin-typescript; it bundles everything into one file per entry.
const iifeBundles = [
  { in: 'src/injected/interceptor.ts', out: 'dist/injected.js' },
  { in: 'src/content/index.ts',        out: 'dist/content.js'  },
];

for (const { in: entry, out: outFile } of iifeBundles) {
  buildSync({
    entryPoints: [resolve(__dirname, entry)],
    outfile: resolve(__dirname, outFile),
    bundle: true,
    format: 'iife',
    target: 'es2022',
    define,
    // .wasm files are runtime-loaded via chrome.runtime.getURL; exclude them.
    external: ['*.wasm'],
    platform: 'browser',
    sourcemap: false,
  });
  console.log(`[esbuild] ${outFile} written (IIFE, self-contained)`);
}

// ── 3. Bundle background + offscreen as ES modules via Vite ───────────────
await build({
  publicDir: 'public',
  define,
  build: {
    outDir: 'dist',
    emptyOutDir: false,        // keep injected.js + content.js from step 2
    target: 'es2022',
    assetsInlineLimit: 0,
    rollupOptions: {
      input: {
        background: resolve(__dirname, 'src/background/service-worker.ts'),
        offscreen:  resolve(__dirname, 'src/offscreen/whisper.ts'),
      },
      output: {
        entryFileNames: '[name].js',
        chunkFileNames: 'chunks/[name]-[hash].js',
        format: 'es',
      },
      external: (id) => id.endsWith('.wasm'),
    },
  },
  plugins: [
    viteStaticCopy({
      targets: [
        {
          src: 'node_modules/onnxruntime-web/dist/ort-wasm-simd-threaded.{mjs,wasm,jsep.mjs,jsep.wasm}',
          dest: 'wasm',
          // vite-plugin-static-copy ≥2 always mirrors the matched path under
          // `dest` — without this the files land in
          // dist/wasm/node_modules/onnxruntime-web/dist/, ORT's fetch of
          // wasm/ort-wasm-simd-threaded.jsep.mjs 404s, and *both* backends die
          // with "no available backend found". Step 5 below guards the regression.
          rename: { stripBase: true },
        },
      ],
    }),
  ],
});

// ── 4. Drop WASM binaries Vite emitted into dist/assets/ ──────────────────
//    onnxruntime-web resolves its .wasm via `new URL(..., import.meta.url)`,
//    which Rollup turns into an emitted asset — a byte-identical second copy of
//    a file viteStaticCopy already placed in dist/wasm/ (20.6 MB for the jsep
//    build alone). At runtime ORT only ever loads from wasmPaths, which
//    src/offscreen/whisper.ts pins to chrome.runtime.getURL('wasm/'), so the
//    dist/assets/ copies are dead weight in the packaged extension.
const wasmDir = resolve(outDir, 'wasm');
const assetsDir = resolve(outDir, 'assets');

// ── 4a. Verify the ORT backend actually landed where ORT looks for it ─────
//    whisper.ts pins wasmPaths to chrome.runtime.getURL('wasm/'), so these four
//    files must sit *flat* in dist/wasm/. A miss here is invisible until a user
//    tries to transcribe, so fail the build instead.
const REQUIRED_WASM = [
  'ort-wasm-simd-threaded.mjs',
  'ort-wasm-simd-threaded.wasm',
  'ort-wasm-simd-threaded.jsep.mjs',
  'ort-wasm-simd-threaded.jsep.wasm',
];
const missing = REQUIRED_WASM.filter((f) => !existsSync(join(wasmDir, f)));
if (missing.length > 0) {
  console.error(`[build] ✗ missing from dist/wasm/: ${missing.join(', ')}`);
  console.error('[build]   ORT would fail with "no available backend found" at runtime.');
  process.exit(1);
}
console.log(`[build] ✓ ${REQUIRED_WASM.length} ORT backend files present in dist/wasm/`);

// ── 4b. Verify offscreen.js only touches APIs an offscreen document has ───
//    The `chrome` object inside an offscreen document carries the messaging
//    surface and nothing else — no getManifest, no storage, no tabs. Anything
//    beyond the list below is not a missing permission, it is a TypeError at
//    the call site, and it surfaces only when a user tries to transcribe:
//    chrome.runtime.getManifest() shipped this way and broke every
//    transcription on a WebGPU-eligible model. Read the value through the
//    service worker, or bake it in via the `define` map above.
const OFFSCREEN_CHROME_API = new Set([
  'chrome.runtime.sendMessage',
  'chrome.runtime.onMessage',
  'chrome.runtime.connect',
  'chrome.runtime.onConnect',
  'chrome.runtime.getURL',
  'chrome.runtime.id',
  'chrome.runtime.lastError',
]);
const offscreenApis = new Set(
  readFileSync(join(outDir, 'offscreen.js'), 'utf8').match(/chrome\.[A-Za-z_$]+\.[A-Za-z_$]+/g) ?? []
);
const forbidden = [...offscreenApis].filter((api) => !OFFSCREEN_CHROME_API.has(api));
if (forbidden.length > 0) {
  console.error(`[build] ✗ offscreen.js calls APIs an offscreen document lacks: ${forbidden.join(', ')}`);
  console.error('[build]   Each one is a TypeError the moment it runs.');
  process.exit(1);
}
console.log(`[build] ✓ offscreen.js stays within the offscreen chrome API (${offscreenApis.size} used)`);

/** Basenames shipped in dist/wasm/, minus Rollup's `-HASH` suffix. */
const shipped = new Set(
  readdirSync(wasmDir)
    .filter((f) => f.endsWith('.wasm'))
    .map((f) => f.replace(/\.wasm$/, ''))
);

let reclaimed = 0;
for (const file of existsSync(assetsDir) ? readdirSync(assetsDir, { withFileTypes: true }) : []) {
  if (!file.isFile() || !file.name.endsWith('.wasm')) continue;
  // "ort-wasm-simd-threaded.jsep-B0T3yYHD.wasm" → "ort-wasm-simd-threaded.jsep"
  const base = file.name.replace(/-[A-Za-z0-9_-]{8}\.wasm$/, '');
  if (!shipped.has(base)) continue;
  const full = join(assetsDir, file.name);
  reclaimed += statSync(full).size;
  rmSync(full);
  console.log(`[build] removed duplicate ${file.name} (already in wasm/)`);
}
if (reclaimed > 0) {
  console.log(`[build] reclaimed ${(reclaimed / 1024 / 1024).toFixed(1)} MB`);
}

console.log('[build] ✓ all done');
