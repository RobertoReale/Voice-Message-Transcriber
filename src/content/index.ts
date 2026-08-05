import {
  initPanel,
  togglePanel,
  addTranscription,
  showStatusInPanel,
  notifyModelLoaded,
  notifyModelDeleted,
  notifyModelLoadFailed,
  notifyDownloadProgress,
  setTranscribing,
  showLanguagePromptInPanel,
  addPendingEntry,
  updatePendingEntry,
  removePendingEntry,
} from '../ui/panel';
import { S } from '../shared/strings';
import {
  STORAGE_KEYS,
  transcriptionKey,
  type CachedTranscription,
  type ExtensionMessage,
} from '../shared/types';
import { float32ToBase64 } from '../shared/pcm';
import { trimToSpeech } from '../shared/vad';

// ── Double-injection guard ─────────────────────────────────────────────
// The manifest injects this script when a page loads; the service worker also
// injects it via chrome.scripting into tabs that were already open at install
// time. Both paths can fire for the same frame if the page finishes loading
// mid-injection. The marker lives on the isolated world's window, which every
// copy of this script in the frame shares, so the second copy stays inert.
declare global {
  interface Window {
    __waTranscriberLoaded?: boolean;
  }
}

if (!window.__waTranscriberLoaded) {
  window.__waTranscriberLoaded = true;
  main();
}

function main(): void {
  // ── Orphan handling ──────────────────────────────────────────────────
  // When the extension is reloaded or updated, this script keeps running in the
  // page but loses its extension context: every chrome.* call then throws
  // "Extension context invalidated". Window listeners are ours to clean up, so
  // they are registered against this controller and dropped on the first sign
  // that the context is gone, instead of throwing on every voice message.
  const listeners = new AbortController();
  const listenerOpts = { signal: listeners.signal };

  function contextAlive(): boolean {
    try {
      return chrome.runtime?.id !== undefined;
    } catch {
      return false;
    }
  }

  /** Detach from the page for good. Called once the context is invalidated. */
  function goDormant(): void {
    listeners.abort();
    document.getElementById('wa-transcriber-panel')?.remove();
    console.log('[WA Transcriber] Extension reloaded — this copy is now dormant.');
  }

  // ── Initialise panel (hidden) — the model loads lazily on first transcription ──
  // An orphaned instance (extension updated while this tab stayed open) may have
  // left its panel in the DOM. Its listeners are dead, so drop the node.
  document.getElementById('wa-transcriber-panel')?.remove();
  const panel = initPanel();

  // Sync silent mode to injected script
  void chrome.storage.local.get(STORAGE_KEYS.silentMode).then(res => {
    postToInterceptor(!!res[STORAGE_KEYS.silentMode]);
  }).catch(console.error);

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName === 'local' && changes[STORAGE_KEYS.silentMode]) {
      postToInterceptor(!!changes[STORAGE_KEYS.silentMode].newValue);
    }
  });

  function postToInterceptor(silentMode: boolean): void {
    window.postMessage(
      { source: 'WA_TRANSCRIBER_CONTENT', type: 'SYNC_SILENT_MODE', silentMode },
      window.location.origin
    );
  }

  // ── Helpers ────────────────────────────────────────────────────────────

  const processedBlobs = new Set<string>();

  // When the user clears the transcription cache, also wipe the in-memory
  // blob-URL dedup set so replaying the same voice message re-transcribes it.
  window.addEventListener('wa-transcriber:cache-cleared', () => {
    if (!contextAlive()) return goDormant();
    processedBlobs.clear();
    console.log('[WA Transcriber] Blob dedup cache cleared — next play will re-transcribe');
  }, listenerOpts);

  // ── Per-transcription state ────────────────────────────────────────────
  // Two voice messages can be in flight at once (the offscreen serialises them,
  // so the second waits a long time). State is therefore keyed by audio hash
  // rather than held in module-level booleans, which the two would clobber.

  /** Hashes currently being transcribed (queued or actively running). */
  const inFlight = new Set<string>();
  /**
   * Hashes the offscreen document has actually started work on — i.e. it sent a
   * hash-scoped STATUS_UPDATE, which only happens once a hash reaches the front
   * of its transcribeChain. Distinct from `inFlight`: a second voice message
   * played while the first is still transcribing is `inFlight` from the moment
   * it's queued, but stopRequested in whisper.ts only discards the one actually
   * running. Without this distinction, Stop marked every queued hash as
   * stopped, so a queued message that later turned out to have no speech had
   * its "no text detected" status silently swallowed by the `wasStopped` branch
   * below instead of shown.
   */
  const startedHashes = new Set<string>();
  /** Hashes whose result must be discarded because the user pressed Stop. */
  const stoppedHashes = new Set<string>();

  function beginTranscription(hash: string): void {
    inFlight.add(hash);
    setTranscribing(true);
  }

  function endTranscription(hash: string): void {
    inFlight.delete(hash);
    startedHashes.delete(hash);
    if (inFlight.size === 0) setTranscribing(false);
  }

  function showStatus(msg: string): void {
    showStatusInPanel(panel, msg);
  }

  async function getBufferHash(buffer: ArrayBuffer): Promise<string> {
    const hashBuf = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(hashBuf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  }

  /**
   * Accept only the URLs the interceptor is able to produce. Without this a
   * hostile script on the page could forge an AUDIO_SRC_SET and have the
   * extension fetch and transcribe an arbitrary URL on its behalf.
   */
  function isAllowedAudioUrl(url: string): boolean {
    if (url.startsWith(`blob:${window.location.origin}/`)) return true;
    try {
      const parsed = new URL(url);
      return (
        parsed.protocol === 'https:' &&
        parsed.hostname === 'cdn.discordapp.com' &&
        url.includes('voice-message')
      );
    } catch {
      return false;
    }
  }

  // ── Audio interception ─────────────────────────────────────────────────

  window.addEventListener('message', (event) => {
    // Only trust messages this frame posted to itself — i.e. the MAIN-world
    // interceptor. Anything from another window or origin is not ours.
    if (event.source !== window) return;
    if (!contextAlive()) return goDormant();
    if (event.origin !== window.location.origin) return;
    if (event.data?.source !== 'WA_TRANSCRIBER') return;
    if (event.data?.type !== 'AUDIO_SRC_SET') return;

    // Only transcribe when the user has explicitly opened the panel.
    if (!panel || panel.style.display === 'none') return;

    const { blobUrl } = event.data as { blobUrl: unknown };
    if (typeof blobUrl !== 'string' || !isAllowedAudioUrl(blobUrl)) {
      console.warn('[WA Transcriber] Ignored AUDIO_SRC_SET with unexpected URL');
      return;
    }

    void chrome.storage.local.get(STORAGE_KEYS.isPaused).then(res => {
      if (res[STORAGE_KEYS.isPaused]) {
        console.log('[WA Transcriber] Transcription paused by user.');
        return;
      }

      if (processedBlobs.has(blobUrl)) return;
      processedBlobs.add(blobUrl);
      if (processedBlobs.size > 100) {
        const firstItem = processedBlobs.values().next().value;
        if (firstItem) processedBlobs.delete(firstItem);
      }

      // Fetch immediately — WhatsApp may revoke the blob URL shortly after assigning it
      void handleAudioBlob(blobUrl).catch(console.error);
    }).catch(console.error);
  }, listenerOpts);

  // Decode OGG/Opus to 16 kHz mono Float32 PCM here in the content script rather
  // than in the offscreen document. The content script runs in the WhatsApp Web
  // tab, which has full browser codec support. Chrome MV3 offscreen documents
  // lack OGG/Opus support in AudioContext, causing decodeAudioData to throw.
  async function decodeAudioToFloat32(
    buffer: ArrayBuffer
  ): Promise<{ float32: Float32Array; durationS: number; rms: number } | null> {
    try {
      let audioCtx: AudioContext;
      try {
        audioCtx = new AudioContext({ sampleRate: 16000 });
      } catch (e) {
        console.error('[WA Transcriber] AudioContext creation failed (user interaction might be required):', e);
        return null;
      }
      let audioBuffer;
      try {
        audioBuffer = await audioCtx.decodeAudioData(buffer);
      } finally {
        void audioCtx.close().catch(console.error);
      }
      // .slice() produces an owned Float32Array so its .buffer can be safely transferred
      const float32 = audioBuffer.getChannelData(0).slice();

      const durationS = float32.length / 16000;

      let peak = 0;
      let sumSq = 0;
      for (let i = 0; i < float32.length; i++) {
        const v = Math.abs(float32[i]);
        if (v > peak) peak = v;
        sumSq += float32[i] * float32[i];
      }
      const rms = Math.sqrt(sumSq / float32.length);

      // Normalize quiet recordings so Whisper doesn't mistake low amplitude for silence.
      if (peak > 0 && peak < 0.5) {
        const gain = Math.min(1.0 / peak, 4.0);
        for (let i = 0; i < float32.length; i++) float32[i] *= gain;
        console.log('[WA Transcriber] Audio normalized, gain:', gain.toFixed(2));
      }

      console.log('[WA Transcriber] Audio decoded:', {
        durationS: durationS.toFixed(2),
        samples: float32.length,
        peak: peak.toFixed(4),
        rms: rms.toFixed(4),
      });

      return { float32, durationS, rms };
    } catch (err) {
      console.warn('[WA Transcriber] audio decode failed in content script:', err);
      return null;
    }
  }

  async function handleAudioBlob(blobUrl: string): Promise<void> {
    const prefs = await chrome.storage.local.get([STORAGE_KEYS.selectedLanguage, STORAGE_KEYS.enableTimestamps]);
    const lang = prefs[STORAGE_KEYS.selectedLanguage];
    const returnTimestamps = !!prefs[STORAGE_KEYS.enableTimestamps];
    // 'auto' is a real selection — the offscreen document detects the language
    // itself. Only an empty value means the user has not chosen anything.
    if (!lang) {
      console.warn('[WA Transcriber] Cannot transcribe: language not selected.');
      showLanguagePromptInPanel();
      return;
    }

    let buffer: ArrayBuffer;

    try {
      const response = await fetch(blobUrl);
      buffer = await response.arrayBuffer();
      console.log('[WA Transcriber] Blob fetched:', { byteLength: buffer.byteLength, blobUrl });
    } catch (err) {
      console.warn('[WA Transcriber] fetch blob failed:', err);
      return;
    }

    // Must stay ahead of decodeAudioToFloat32: decodeAudioData *detaches* the
    // ArrayBuffer it is given, so hashing after the decode would digest an empty
    // buffer — every voice message would share one hash and one cache entry.
    const hash = await getBufferHash(buffer);

    // The same audio can arrive twice under different blob URLs (replay after a
    // revoke). Don't run it through the pipeline twice concurrently.
    if (inFlight.has(hash)) {
      console.log('[WA Transcriber] Already transcribing:', hash.slice(0, 8));
      return;
    }

    const key = transcriptionKey(hash);
    const cached = await chrome.storage.local.get(key);
    const entry = cached[key] as CachedTranscription | undefined;
    if (entry?.text) {
      console.log('[WA Transcriber] Cache hit:', hash.slice(0, 8));
      addTranscription(panel, entry.text);
      return;
    }

    showStatus(S.decodingAudio);

    const decoded = await decodeAudioToFloat32(buffer);
    if (!decoded) {
      showStatus(S.decodeError);
      return;
    }

    const { float32, durationS, rms } = decoded;

    if (durationS < 0.5) {
      console.log('[WA Transcriber] Audio too short, skipping:', durationS.toFixed(2), 's');
      // Say so, rather than leaving "Decoding audio…" on screen for good: this
      // is the one early return past that status line that reports nothing, and
      // it reads as a transcription that hung.
      showStatus(S.audioTooShort);
      return;
    }

    const durationLabel = durationS < 60
      ? `${durationS.toFixed(1)}s`
      : `${Math.floor(durationS / 60)}m${Math.floor(durationS % 60)}s`;

    // Cut the silence before sending. Shorter audio is proportionally faster to
    // transcribe, and silence is precisely what Whisper hallucinates on — the
    // "[Musica]" and "Sottotitoli a cura di…" that isNonSpeech has to filter out
    // downstream. Skipped when timestamps are on: removing audio would shift
    // every timestamp away from the recording the user is looking at.
    let pcm = float32;
    if (!returnTimestamps) {
      const trimmed = trimToSpeech(float32);
      if (trimmed.removedS > 0) {
        console.log(
          '[WA Transcriber] Trimmed',
          trimmed.removedS.toFixed(1),
          's of silence →',
          (trimmed.samples.length / 16000).toFixed(1),
          's of speech'
        );
        pcm = trimmed.samples;
      }
    }

    if (rms < 0.001) {
      console.warn('[WA Transcriber] Audio level very low (RMS:', rms, ') — may produce hallucinations');
      showStatus(S.audioQuiet(durationLabel));
    } else {
      showStatus(S.sendingToWhisper(durationLabel));
    }

    const pcmBase64 = float32ToBase64(pcm);
    console.log('[WA Transcriber] Sending PCM base64 to SW:', {
      base64Length: pcmBase64.length,
      hash: hash.slice(0, 8),
    });

    // Use a port instead of sendMessage: an open port keeps the service worker
    // alive for the entire duration of the transcription, preventing the
    // "message channel closed" error that kills long transcriptions in MV3.
    stoppedHashes.delete(hash);
    beginTranscription(hash);
    if (panel) {
      addPendingEntry(panel, hash, S.inQueueBubble(durationLabel));
    }

    let text = '';
    let elapsedMs: number | undefined;
    try {
      ({ text, elapsedMs } = await new Promise<{ text: string; elapsedMs?: number }>((resolve) => {
        let settled = false;
        const settle = (result: { text: string; elapsedMs?: number }) => {
          if (settled) return;
          settled = true;
          try { port.disconnect(); } catch { /* already disconnected */ }
          resolve(result);
        };

        const port = chrome.runtime.connect({ name: 'transcriber' });

        port.onMessage.addListener((msg: { type: string; text?: string; elapsedMs?: number }) => {
          if (msg.type === 'TRANSCRIBE_RESULT') settle({ text: msg.text ?? '', elapsedMs: msg.elapsedMs });
        });

        port.onDisconnect.addListener(() => {
          if (!settled) {
            console.warn('[WA Transcriber] Port disconnected unexpectedly:', chrome.runtime.lastError?.message);
            settle({ text: '' });
          }
        });

        port.postMessage({ type: 'TRANSCRIBE', pcmBase64, hash, returnTimestamps });
      }));
    } finally {
      endTranscription(hash);
    }

    if (panel) {
      removePendingEntry(panel, hash);
    }

    const wasStopped = stoppedHashes.delete(hash);

    if (text) {
      addTranscription(panel, text, elapsedMs);
    } else if (wasStopped) {
      // Status already shows "Transcription stopped." — don't overwrite with "no text".
    } else {
      showStatus(S.noTextInVoice);
    }
  }

  // ── Extension message listener ─────────────────────────────────────────

  chrome.runtime.onMessage.addListener((message: ExtensionMessage, _sender, sendResponse) => {
    if (message.type === 'PING') {
      // Liveness probe from the service worker: an orphaned copy of this script
      // has an invalidated context and can never reach this line.
      sendResponse({ alive: true });
      return false;
    } else if (message.type === 'TOGGLE_PANEL') {
      togglePanel();
    } else if (message.type === 'MODEL_DOWNLOAD_PROGRESS') {
      showStatus(S.downloadingModel(message.progress));
      notifyDownloadProgress(message.progress);
    } else if (message.type === 'STATUS_UPDATE') {
      if (message.hash && panel) {
        // The offscreen only sends a hash-scoped status once this hash reaches
        // the front of the queue and generation actually begins.
        startedHashes.add(message.hash);
        updatePendingEntry(panel, message.hash, message.status);
      } else {
        showStatus(message.status);
      }
    } else if (message.type === 'TRANSCRIPTION_PARTIAL') {
      // Text decoded so far. It replaces the "in queue" placeholder in the same
      // pending bubble, which is removed and re-added as a real entry once the
      // final result arrives.
      if (panel) updatePendingEntry(panel, message.hash, message.text);
    } else if (message.type === 'MODEL_LOADED') {
      notifyModelLoaded(message.modelId);
    } else if (message.type === 'MODEL_DELETED') {
      notifyModelDeleted(message.modelId);
    } else if (message.type === 'MODEL_LOAD_FAILED') {
      notifyModelLoadFailed(message.modelId);
    } else if (message.type === 'TRANSCRIPTION_STOPPED') {
      // Stop discards only whichever hash the offscreen is actually running —
      // see stopRequested in whisper.ts. Flagging every *queued* hash too, not
      // just the started one, used to make a message waiting behind it look
      // stopped even though it goes on to transcribe normally; if that one
      // turned out to have no speech, its real "no text detected" status was
      // then swallowed by the wasStopped branch below instead of shown.
      for (const hash of startedHashes) stoppedHashes.add(hash);
      showStatus(S.transcriptionStopped);
    }
    return false;
  });
}
