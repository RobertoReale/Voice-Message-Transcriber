// Constants substituted by the bundler (see the `define` map in build.mjs).
// They exist in every bundle — content script, background and offscreen alike —
// which is what makes them usable from the offscreen document, where the
// `chrome.runtime` binding carries only the messaging API.

/** The shipping extension version, taken from public/manifest.json at build time. */
declare const __EXT_VERSION__: string;
