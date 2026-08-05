import {
  type CachedTranscription,
  type ExtensionMessage,
  type ModelId,
  DEFAULT_MODEL,
  DEFAULT_LANGUAGE,
  STORAGE_KEYS,
  MODEL_IDS,
  MAX_CACHED_TRANSCRIPTIONS,
  isLegacyTranscriptionKey,
  isStaleModelFile,
  isTranscriptionKey,
  transcriptionKey,
} from '../shared/types';

/** Must stay in sync with the content_scripts matches in manifest.json. */
const SUPPORTED_TAB_URLS = [
  'https://web.whatsapp.com/*',
  'https://web.telegram.org/*',
  'https://discord.com/*',
];

/**
 * Same set as SUPPORTED_TAB_URLS, as a test on a concrete tab URL. The
 * `activeTab` permission grants scripting access to whatever tab the user
 * clicked the toolbar icon on, so injection has to be gated explicitly —
 * otherwise a click on any page would drop the panel into it.
 */
const SUPPORTED_URL_RE = /^https:\/\/(web\.whatsapp\.com|web\.telegram\.org|discord\.com)\//;

// ── Cache helpers ─────────────────────────────────────────────────────────

/**
 * On fresh install, the browser cache (transformers-cache) may still contain
 * model files from a previous install. Scan the cache and reconcile the
 * downloadedModels storage key so the UI reflects what's actually on-device.
 */
async function reconcileModelCache(): Promise<void> {
  try {
    const cache = await caches.open('transformers-cache');
    const keys = await cache.keys();

    // Evict cached files for model IDs no longer in the supported list so
    // stale q4 onnx-community entries can't be loaded by a downlevel build,
    // plus weights a still-supported model no longer loads: changing a dtype
    // changes the filename, so without this the old files sit in the cache for
    // good — 96 MB for Tiny alone, for a model the user believes is 41 MB.
    const obsolete = keys.filter(
      req =>
        !MODEL_IDS.some(id => req.url.includes(id)) ||
        MODEL_IDS.some(id => isStaleModelFile(req.url, id))
    );
    if (obsolete.length > 0) {
      await Promise.all(obsolete.map(req => cache.delete(req)));
      console.log('[WA Transcriber] Evicted', obsolete.length, 'obsolete cache entries');
    }

    // Require at least one ONNX file to *survive* the eviction above — a model
    // whose only cached weights were the previous dtype has to be re-downloaded,
    // and reporting it as ready would strand the panel on a model that isn't there.
    const obsoleteUrls = new Set(obsolete.map(r => r.url));
    const urls = keys.map(r => r.url).filter(url => !obsoleteUrls.has(url));
    const cached = MODEL_IDS.filter(id => {
      const modelUrls = urls.filter(url => url.includes(id));
      return modelUrls.some(url => url.includes('.onnx'));
    });
    await chrome.storage.local.set({ [STORAGE_KEYS.downloadedModels]: cached });

    // Reset selectedModel if it's no longer a valid model ID (e.g. after
    // onnx-community models were removed from the supported list).
    const prefs = await chrome.storage.local.get(STORAGE_KEYS.selectedModel);
    const raw = prefs[STORAGE_KEYS.selectedModel] as string | undefined;
    if (raw && !MODEL_IDS.includes(raw as ModelId)) {
      await chrome.storage.local.set({ [STORAGE_KEYS.selectedModel]: DEFAULT_MODEL });
      console.log('[WA Transcriber] Reset invalid selectedModel from', raw, 'to', DEFAULT_MODEL);
    }

    console.log('[WA Transcriber] Reconciled model cache:', cached);
  } catch (e) {
    console.warn('[WA Transcriber] Cache reconciliation failed:', e);
  }
}

async function deleteModelFromCache(modelId: string): Promise<void> {
  try {
    const cache = await caches.open('transformers-cache');
    const keys = await cache.keys();
    await Promise.all(
      keys.filter(req => req.url.includes(modelId)).map(req => cache.delete(req))
    );
    console.log('[WA Transcriber] Deleted model from cache:', modelId);
  } catch (e) {
    console.warn('[WA Transcriber] Failed to delete model from cache:', e);
  }
}

// ── Transcription cache ───────────────────────────────────────────────────

/**
 * Store a transcription and keep the cache bounded. Entries are prefixed so
 * they can be pruned without touching the user's preferences, which live in the
 * same chrome.storage.local namespace.
 */
async function cacheTranscription(hash: string, text: string): Promise<void> {
  try {
    const entry: CachedTranscription = { text, ts: Date.now() };
    await chrome.storage.local.set({ [transcriptionKey(hash)]: entry });

    // Counting the entries means reading the whole storage area, so amortise it
    // over several writes rather than paying for it on every transcription.
    // MAX_CACHED_TRANSCRIPTIONS is a soft cap; overshooting it by a few dozen
    // short strings costs nothing.
    if (++writesSincePrune < PRUNE_EVERY_N_WRITES) return;
    writesSincePrune = 0;
    await pruneTranscriptionCache();
  } catch (e) {
    console.warn('[WA Transcriber] Failed to cache transcription:', e);
  }
}

const PRUNE_EVERY_N_WRITES = 25;
let writesSincePrune = 0;

async function pruneTranscriptionCache(): Promise<void> {
  const all = await chrome.storage.local.get(null);
  const keys = Object.keys(all).filter(isTranscriptionKey);
  if (keys.length <= MAX_CACHED_TRANSCRIPTIONS) return;

  // Oldest first, then drop everything past the cap.
  keys.sort((a, b) => {
    const ta = (all[a] as CachedTranscription | undefined)?.ts ?? 0;
    const tb = (all[b] as CachedTranscription | undefined)?.ts ?? 0;
    return ta - tb;
  });
  const evict = keys.slice(0, keys.length - MAX_CACHED_TRANSCRIPTIONS);
  await chrome.storage.local.remove(evict);
  console.log('[WA Transcriber] Evicted', evict.length, 'cached transcriptions');
}

/**
 * Versions ≤1.1.1 stored transcriptions under the bare SHA-256 hash, sharing a
 * namespace with the preference keys. Drop those orphans on update.
 */
async function migrateLegacyTranscriptionKeys(): Promise<void> {
  try {
    const all = await chrome.storage.local.get(null);
    const legacy = Object.keys(all).filter(isLegacyTranscriptionKey);
    if (legacy.length === 0) return;
    await chrome.storage.local.remove(legacy);
    console.log('[WA Transcriber] Removed', legacy.length, 'legacy cache entries');
  } catch (e) {
    console.warn('[WA Transcriber] Legacy cache migration failed:', e);
  }
}

// ── Content script injection ──────────────────────────────────────────────

/**
 * Make sure a live content script is running in the tab.
 *
 * Content scripts declared in the manifest are only injected into pages loaded
 * *after* the extension is installed or updated, so a tab that was already open
 * has none and the toolbar icon appears to do nothing. PING is a liveness probe
 * rather than a presence check: a script orphaned by an update still runs, but
 * its extension context is invalidated, so it can never reply.
 */
async function ensureContentScript(tabId: number): Promise<void> {
  try {
    const pong = (await chrome.tabs.sendMessage(tabId, { type: 'PING' })) as
      | { alive?: boolean }
      | undefined;
    if (pong?.alive) return;
  } catch {
    // No receiver, or only a dead orphan — fall through and inject.
  }

  try {
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['injected.js'],
      world: 'MAIN',
    });
    await chrome.scripting.executeScript({
      target: { tabId },
      files: ['content.js'],
      world: 'ISOLATED',
    });
    console.log('[WA Transcriber] Injected content script into tab', tabId);
  } catch (e) {
    console.warn('[WA Transcriber] Could not inject into tab', tabId, e);
  }
}

/** Inject into every already-open supported tab (install/update time). */
async function injectIntoOpenTabs(): Promise<void> {
  try {
    const tabs = await chrome.tabs.query({ url: SUPPORTED_TAB_URLS });
    await Promise.all(tabs.map(tab => (tab.id ? ensureContentScript(tab.id) : undefined)));
  } catch (e) {
    console.warn('[WA Transcriber] Injecting into open tabs failed:', e);
  }
}

// On fresh install, carry over any model files left in the browser cache
// from a previous installation so the user doesn't have to re-download.
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install' || reason === 'update') {
    void reconcileModelCache();
    void migrateLegacyTranscriptionKeys();
    // Tabs open at this moment never received the manifest-declared scripts.
    void injectIntoOpenTabs();
  }
});

// Toggle the transcription panel in the active WhatsApp tab when the user
// clicks the extension icon in the Chrome toolbar.
chrome.action.onClicked.addListener((tab) => {
  if (!tab.id || !tab.url || !SUPPORTED_URL_RE.test(tab.url)) return;
  const tabId = tab.id;
  void (async () => {
    await ensureContentScript(tabId);
    try {
      await chrome.tabs.sendMessage(tabId, { type: 'TOGGLE_PANEL' });
    } catch (e) {
      console.warn('[WA Transcriber] TOGGLE_PANEL not delivered — reload the tab.', e);
    }
  })();
});

let creatingOffscreen: Promise<void> | null = null;

async function setupOffscreenDocument() {
  const exists = await chrome.offscreen.hasDocument();
  if (exists) return;
  if (creatingOffscreen) {
    await creatingOffscreen;
    return;
  }
  creatingOffscreen = chrome.offscreen.createDocument({
    url: chrome.runtime.getURL('offscreen.html'),
    reasons: [chrome.offscreen.Reason.BLOBS],
    justification: 'Running transformers.js for local Whisper transcription',
  }).finally(() => {
    creatingOffscreen = null;
  });
  await creatingOffscreen;
}

/** Forward a message to every open tab on a supported platform. */
async function broadcastToWaTabs(message: ExtensionMessage): Promise<void> {
  const tabs = await chrome.tabs.query({ url: SUPPORTED_TAB_URLS });
  for (const tab of tabs) {
    if (tab.id) void chrome.tabs.sendMessage(tab.id, message).catch(() => {});
  }
}

async function sendToOffscreen(
  pcmBase64: string,
  modelId: ModelId,
  language: string,
  returnTimestamps?: boolean,
  hash?: string,
  blockRepetitions?: boolean
): Promise<{ text: string; elapsedMs?: number }> {
  // Retry a few times in case the offscreen document's listener isn't
  // registered yet (race window right after createDocument resolves).
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = (await chrome.runtime.sendMessage({
        type: 'WHISPER_TRANSCRIBE',
        pcmBase64,
        model: modelId,
        language,
        returnTimestamps,
        hash,
        blockRepetitions,
      })) as { text?: string; elapsedMs?: number } | undefined;
      return { text: response?.text ?? '', elapsedMs: response?.elapsedMs };
    } catch (err) {
      const msg = String(err);
      if (msg.includes('Receiving end does not exist') && attempt < 2) {
        await new Promise(r => setTimeout(r, 400 * (attempt + 1)));
        await setupOffscreenDocument();
        continue;
      }
      throw err;
    }
  }
  return { text: '' };
}

/**
 * Ask the offscreen document to load a model, retrying while its message
 * listener is still registering (the race window right after createDocument
 * resolves). Throws if the request could not be delivered at all.
 */
async function sendPreloadToOffscreen(modelId: ModelId): Promise<void> {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await chrome.runtime.sendMessage({ type: 'WHISPER_PRELOAD', model: modelId });
      return;
    } catch (err) {
      if (!String(err).includes('Receiving end does not exist') || attempt === 2) throw err;
      await new Promise(r => setTimeout(r, 400 * (attempt + 1)));
      await setupOffscreenDocument();
    }
  }
}

// ── Port-based transcription handler ─────────────────────────────────────
// Using a port (instead of sendMessage) keeps the service worker alive for
// the entire duration of the transcription. Chrome guarantees the SW is not
// killed while at least one port is connected.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== 'transcriber') return;

  port.onMessage.addListener(async (message: { type: string; pcmBase64?: string; hash?: string; returnTimestamps?: boolean }) => {
    if (message.type !== 'TRANSCRIBE') return;

    await setupOffscreenDocument();

    console.log('[WA Transcriber SW] Forwarding to offscreen, pcmBase64.length:', message.pcmBase64?.length);

    const prefs = await chrome.storage.local.get([
      STORAGE_KEYS.selectedModel,
      STORAGE_KEYS.selectedLanguage,
      STORAGE_KEYS.blockRepetitions,
    ]);
    const blockRepetitions = !!prefs[STORAGE_KEYS.blockRepetitions];
    const rawModel = (prefs[STORAGE_KEYS.selectedModel] as string | undefined) || DEFAULT_MODEL;
    const modelId: ModelId = MODEL_IDS.includes(rawModel as ModelId) ? (rawModel as ModelId) : DEFAULT_MODEL;
    const language =
      (prefs[STORAGE_KEYS.selectedLanguage] as string | undefined) || DEFAULT_LANGUAGE;

    // 'auto' passes straight through: whisper.ts turns it into a detected
    // language. Only an empty selection blocks the transcription.
    if (!language) {
      console.warn('[WA Transcriber SW] Transcription blocked: no language selected.');
      try { port.postMessage({ type: 'TRANSCRIBE_RESULT', text: '' }); } catch {}
      return;
    }

    let text = '';
    let elapsedMs: number | undefined;
    try {
      ({ text, elapsedMs } = await sendToOffscreen(message.pcmBase64!, modelId, language, message.returnTimestamps, message.hash, blockRepetitions));
      console.log('[WA Transcriber SW] Offscreen response:', JSON.stringify(text), elapsedMs ? `(${elapsedMs}ms)` : '');
    } catch (err) {
      if (String(err).includes('message channel closed')) {
        console.log('[WA Transcriber SW] Transcription stopped by user.');
      } else {
        console.error('[WA Transcriber SW] offscreen transcription error:', err);
      }
    }

    if (message.hash && text) {
      await cacheTranscription(message.hash, text);
    }

    try {
      port.postMessage({ type: 'TRANSCRIBE_RESULT', text, elapsedMs });
    } catch {
      // Port was disconnected (tab closed, etc.) — nothing to do.
    }
  });
});

// ── sendMessage handler (status relay, model events, preload, stop) ───────
chrome.runtime.onMessage.addListener(
  (
    message: ExtensionMessage,
    _sender,
    sendResponse
  ) => {
    // ── Relay progress / status / partial text to WhatsApp tabs ───────
    if (
      message.type === 'MODEL_DOWNLOAD_PROGRESS' ||
      message.type === 'STATUS_UPDATE' ||
      message.type === 'TRANSCRIPTION_PARTIAL'
    ) {
      void broadcastToWaTabs(message);
      return false;
    }

    // ── Model load failed: broadcast to tabs so UI can re-enable button ──
    if (message.type === 'MODEL_LOAD_FAILED') {
      void broadcastToWaTabs(message);
      return false;
    }

    // ── Model loaded: persist to storage + broadcast to tabs ──────────
    if (message.type === 'MODEL_LOADED') {
      void (async () => {
        const res = await chrome.storage.local.get(STORAGE_KEYS.downloadedModels);
        const downloaded = (res[STORAGE_KEYS.downloadedModels] as string[]) ?? [];
        if (!downloaded.includes(message.modelId)) {
          downloaded.push(message.modelId);
          await chrome.storage.local.set({ [STORAGE_KEYS.downloadedModels]: downloaded });
        }
        await broadcastToWaTabs(message);
      })();
      return false;
    }

    // ── Preload model (triggered by the settings panel) ────────────────
    if (message.type === 'PRELOAD_MODEL') {
      void (async () => {
        let modelId: ModelId = DEFAULT_MODEL;
        try {
          await setupOffscreenDocument();
          // Prefer the id the panel sent; it wrote the new selection to storage
          // in the same tick, so reading it back here could still return the old
          // model and load the wrong one behind a correct-looking "Loading…".
          if (message.modelId && MODEL_IDS.includes(message.modelId)) {
            modelId = message.modelId;
          } else {
            const res = await chrome.storage.local.get(STORAGE_KEYS.selectedModel);
            const rawModel = (res[STORAGE_KEYS.selectedModel] as string) || DEFAULT_MODEL;
            modelId = MODEL_IDS.includes(rawModel as ModelId) ? (rawModel as ModelId) : DEFAULT_MODEL;
          }
          // Delivery must be confirmed: the panel shows "Loading…" until the
          // offscreen document reports back, so a request that was never
          // received would leave the button stuck for the rest of the session.
          // Progress and completion are reported by the offscreen itself.
          await sendPreloadToOffscreen(modelId);
        } catch (err) {
          console.error('[WA Transcriber SW] Preload could not be started:', err);
          await broadcastToWaTabs({ type: 'MODEL_LOAD_FAILED', modelId });
        }
        sendResponse(null);
      })();
      return true;
    }

    if (message.type === 'STOP_TRANSCRIPTION') {
      void (async () => {
        // Signal the offscreen to discard the current result without unloading the model.
        if (await chrome.offscreen.hasDocument()) {
          void chrome.runtime.sendMessage({ type: 'WHISPER_STOP' });
        }
        // Notify all WA tabs so the content script can suppress the "no text" fallback.
        await broadcastToWaTabs({ type: 'TRANSCRIPTION_STOPPED' });
      })();
      return false;
    }

    if (message.type === 'DELETE_MODEL') {
      void (async () => {
        // Evict from offscreen memory if the model is currently loaded.
        if (await chrome.offscreen.hasDocument()) {
          void chrome.runtime.sendMessage({ type: 'WHISPER_UNLOAD', modelId: message.modelId });
        }
        await deleteModelFromCache(message.modelId);
        const res = await chrome.storage.local.get(STORAGE_KEYS.downloadedModels);
        const downloaded = (res[STORAGE_KEYS.downloadedModels] as string[]) ?? [];
        await chrome.storage.local.set({
          [STORAGE_KEYS.downloadedModels]: downloaded.filter(id => id !== message.modelId),
        });
        await broadcastToWaTabs({ type: 'MODEL_DELETED', modelId: message.modelId });
      })();
      return false;
    }

    return false;
  }
);
