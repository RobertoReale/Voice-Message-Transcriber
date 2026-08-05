import {
  type ModelId,
  MODEL_CONFIGS,
  MODEL_IDS,
  DEFAULT_MODEL,
  DEFAULT_LANGUAGE,
  STORAGE_KEYS,
  modelDesc,
} from '../shared/types';
import { S } from '../shared/strings';
import { isActionable, modelLoadState } from '../shared/model-load-state';

/** Supported transcription languages shown in the dropdown. */
const LANGUAGES: ReadonlyArray<{ value: string; label: string }> = [
  { value: '', label: S.selectLanguagePlaceholder },
  { value: 'auto', label: S.autoDetectLanguage },
  { value: 'italian', label: '🇮🇹 Italiano' },
  { value: 'english', label: '🇬🇧 English' },
  { value: 'spanish', label: '🇪🇸 Español' },
  { value: 'french', label: '🇫🇷 Français' },
  { value: 'german', label: '🇩🇪 Deutsch' },
  { value: 'portuguese', label: '🇵🇹 Português' },
  { value: 'dutch', label: '🇳🇱 Nederlands' },
  { value: 'russian', label: '🇷🇺 Русский' },
  { value: 'polish', label: '🇵🇱 Polski' },
  { value: 'turkish', label: '🇹🇷 Türkçe' },
  { value: 'arabic', label: '🇸🇦 العربية' },
  { value: 'japanese', label: '🇯🇵 日本語' },
  { value: 'chinese', label: '🇨🇳 中文' },
];

export interface SettingsArea {
  /** The container element to insert into the panel DOM. */
  element: HTMLElement;
  /** Toggle visibility. Returns `true` if now visible, `false` if hidden. */
  toggle(forceShow?: boolean): boolean;
  /** Show the language selection prompt banner. */
  showLanguagePrompt(): void;
  /** Called when a model finishes loading — updates the download button state. */
  onModelLoaded(modelId: string): void;
  /** Called with download progress (0-100) so the settings panel shows feedback. */
  onDownloadProgress(pct: number): void;
  /** Called when a model has been deleted from cache — resets download button. */
  onModelDeleted(modelId: string): void;
  /** Called when a model fails to load — re-enables the download button. */
  onModelLoadFailed(modelId: string): void;
}

export interface SettingsCallbacks {
  onExport: () => void;
  onClearCache: () => void;
}

/**
 * Create the settings panel with model selector, language selector,
 * and a download button. Self-contained — manages its own state.
 */
export function createSettings(callbacks: SettingsCallbacks): SettingsArea {
  const container = document.createElement('div');
  container.className = 'wa-tr-settings';
  container.hidden = true;

  // ── Language Prompt Banner ───────────────────────────────────────
  const langPromptBanner = document.createElement('div');
  langPromptBanner.className = 'wa-tr-lang-prompt-banner';
  langPromptBanner.textContent = S.promptSelectLanguage;
  langPromptBanner.hidden = true;
  langPromptBanner.style.backgroundColor = '#fff3cd';
  langPromptBanner.style.color = '#856404';
  langPromptBanner.style.padding = '8px';
  langPromptBanner.style.marginBottom = '12px';
  langPromptBanner.style.borderRadius = '4px';
  langPromptBanner.style.fontSize = '13px';
  langPromptBanner.style.fontWeight = '500';

  // ── Model label ──────────────────────────────────────────────────
  const modelLabel = document.createElement('div');
  modelLabel.className = 'wa-tr-settings-label';
  modelLabel.textContent = S.labelModel;

  // ── Model buttons ────────────────────────────────────────────────
  const modelRow = document.createElement('div');
  modelRow.className = 'wa-tr-model-row';

  const modelBtns: Array<{ btn: HTMLButtonElement; id: ModelId }> = [];

  let currentModelId: ModelId = DEFAULT_MODEL;
  const downloadedModelIds = new Set<string>();
  // Populated only when MODEL_LOADED is received in the current session.
  // Prevents stale storage flags from showing "ready" when the browser cache was cleared.
  const sessionReadyModelIds = new Set<string>();

  // ── Load state ───────────────────────────────────────────────────
  // Which model, if any, has a load in flight right now. This used to be a bare
  // boolean, which could not tell "this model is loading" apart from "a
  // different one is", and the button was left showing a disabled "Loading…"
  // for any model that was on disk but not yet in memory — even though nothing
  // had been asked to load it. Switching between two installed models therefore
  // hung on "Loading…" forever.
  let loadingModelId: ModelId | null = null;

  // A load reports back through MODEL_DOWNLOAD_PROGRESS / MODEL_LOADED. If the
  // offscreen document dies mid-load nothing ever arrives, so the button would
  // stay disabled for the rest of the session. Give up after a period of total
  // silence and hand control back to the user.
  const LOAD_SILENCE_TIMEOUT_MS = 120_000;
  let loadWatchdog: ReturnType<typeof setTimeout> | null = null;

  function armWatchdog(): void {
    stopWatchdog();
    loadWatchdog = setTimeout(() => {
      loadWatchdog = null;
      const stalled = loadingModelId;
      if (!stalled) return;
      console.warn('[WA Transcriber] Model load timed out:', stalled);
      loadingModelId = null;
      downloadProgress.textContent = S.modelLoadStalled(MODEL_CONFIGS[stalled].label);
      downloadProgress.hidden = false;
      updateDownloadButton();
    }, LOAD_SILENCE_TIMEOUT_MS);
  }

  function stopWatchdog(): void {
    if (loadWatchdog !== null) {
      clearTimeout(loadWatchdog);
      loadWatchdog = null;
    }
  }

  function finishLoading(modelId: string): void {
    if (loadingModelId !== modelId) return;
    loadingModelId = null;
    stopWatchdog();
  }

  /** Ask the offscreen document to load `id` and reflect that in the button. */
  function beginLoading(id: ModelId): void {
    loadingModelId = id;
    armWatchdog();
    downloadProgress.hidden = true;
    updateDownloadButton();
    void chrome.runtime.sendMessage({ type: 'PRELOAD_MODEL', modelId: id }).catch((err) => {
      console.warn('[WA Transcriber] Preload request failed:', err);
      finishLoading(id);
      updateDownloadButton();
    });
  }

  function updateDownloadButton(): void {
    const state = modelLoadState({ currentModelId, loadingModelId, sessionReady: sessionReadyModelIds });

    switch (state.kind) {
      case 'ready':
        downloadBtn.textContent = S.modelDownloaded;
        break;
      case 'loading':
        downloadBtn.textContent = S.loadingModel(MODEL_CONFIGS[currentModelId].label);
        break;
      case 'otherLoading':
        downloadBtn.textContent = S.anotherModelDownloading;
        break;
      case 'idle':
        // Nothing in flight. Whether or not the files are already on disk, the
        // button has to be clickable: a disabled "Loading…" with no load behind
        // it is a dead end. The label covers both cases ("Download / load").
        downloadBtn.textContent = S.downloadModel;
        break;
    }

    downloadBtn.disabled = !isActionable(state);
    downloadBtn.classList.toggle('wa-tr-download-btn--ready', state.kind === 'ready');

    deleteBtn.hidden = state.kind !== 'ready' && !downloadedModelIds.has(currentModelId);
    deleteBtn.disabled = false;
  }

  function setActiveModel(selected: ModelId): void {
    currentModelId = selected;
    for (const { btn, id } of modelBtns) {
      btn.classList.toggle('wa-tr-model-btn--active', id === selected);
    }
    updateDownloadButton();
  }

  const settingsNote = document.createElement('div');
  settingsNote.className = 'wa-tr-settings-note';
  settingsNote.textContent = S.settingsNote;
  settingsNote.hidden = true;

  for (const id of MODEL_IDS) {
    const cfg = MODEL_CONFIGS[id];
    const btn = document.createElement('button');
    btn.className = 'wa-tr-model-btn';
    const badgeSpan = document.createElement('span');
    badgeSpan.className = 'wa-tr-model-badge';
    badgeSpan.textContent = cfg.badge;

    const nameStrong = document.createElement('strong');
    nameStrong.className = 'wa-tr-model-name';
    nameStrong.textContent = cfg.label;

    const descSpan = document.createElement('span');
    descSpan.className = 'wa-tr-model-desc';
    descSpan.textContent = modelDesc(cfg);

    btn.append(badgeSpan, ' ', nameStrong, descSpan);

    btn.addEventListener('click', () => {
      const switching = id !== currentModelId;
      void chrome.storage.local.set({ [STORAGE_KEYS.selectedModel]: id });
      setActiveModel(id);
      if (switching) settingsNote.hidden = false;
      // Start the load for every model that isn't already live in this session,
      // including ones already on disk. Skipping that step was what left the
      // button waiting on a MODEL_LOADED nobody was going to send.
      if (!sessionReadyModelIds.has(id) && !loadingModelId) {
        beginLoading(id);
      }
    });

    modelBtns.push({ btn, id });
    modelRow.appendChild(btn);
  }

  // ── Download button ──────────────────────────────────────────────
  const downloadBtn = document.createElement('button');
  downloadBtn.className = 'wa-tr-download-btn';
  downloadBtn.textContent = S.downloadModel;
  downloadBtn.addEventListener('click', () => {
    if (downloadBtn.disabled) return;
    beginLoading(currentModelId);
  });

  // ── Delete button ────────────────────────────────────────────────
  const deleteBtn = document.createElement('button');
  deleteBtn.className = 'wa-tr-delete-model-btn';
  deleteBtn.textContent = S.deleteModel;
  deleteBtn.title = S.deleteModelTitle;
  deleteBtn.hidden = true;
  deleteBtn.addEventListener('click', () => {
    deleteBtn.disabled = true;
    void chrome.runtime.sendMessage({ type: 'DELETE_MODEL', modelId: currentModelId });
  });

  const downloadProgress = document.createElement('div');
  downloadProgress.className = 'wa-tr-download-progress';
  downloadProgress.hidden = true;

  // ── Export button ────────────────────────────────────────────────
  const settingsExportBtn = document.createElement('button');
  settingsExportBtn.className = 'wa-tr-delete-model-btn';
  settingsExportBtn.textContent = S.labelExport;
  settingsExportBtn.title = S.tipExport;
  settingsExportBtn.style.marginTop = '8px';
  settingsExportBtn.addEventListener('click', () => callbacks.onExport());

  // ── Clear cache button ───────────────────────────────────────────
  const settingsClearCacheBtn = document.createElement('button');
  settingsClearCacheBtn.className = 'wa-tr-delete-model-btn';
  settingsClearCacheBtn.textContent = S.labelClearCache;
  settingsClearCacheBtn.title = S.tipClearCache;
  settingsClearCacheBtn.addEventListener('click', () => {
    callbacks.onClearCache();
    const orig = settingsClearCacheBtn.textContent!;
    settingsClearCacheBtn.textContent = '✓ Cleared!';
    setTimeout(() => { settingsClearCacheBtn.textContent = orig; }, 1800);
  });

  // ── Language label ───────────────────────────────────────────────
  const langLabel = document.createElement('div');
  langLabel.className = 'wa-tr-lang-label';
  langLabel.textContent = S.labelLanguage;

  // ── Language select ──────────────────────────────────────────────
  const langSelect = document.createElement('select');
  langSelect.className = 'wa-tr-lang-select';

  for (const { value, label } of LANGUAGES) {
    const opt = document.createElement('option');
    opt.value = value;
    opt.textContent = label;
    if (value === '') opt.disabled = true;
    langSelect.appendChild(opt);
  }

  // Shown only under "Auto-detect": the guess is silent unless the user is told
  // it is a guess, and a wrong one reads as a broken transcription.
  const langNote = document.createElement('div');
  langNote.className = 'wa-tr-settings-note';
  langNote.textContent = S.autoDetectNote;
  langNote.hidden = true;

  langSelect.addEventListener('change', () => {
    void chrome.storage.local.set({
      [STORAGE_KEYS.selectedLanguage]: langSelect.value,
    });
    langPromptBanner.hidden = true;
    langNote.hidden = langSelect.value !== 'auto';
  });

  // ── Toggles (Timestamps & Silent Mode) ───────────────────────────
  const togglesContainer = document.createElement('div');
  togglesContainer.className = 'wa-tr-settings-toggles';
  togglesContainer.style.marginTop = '16px';
  togglesContainer.style.marginBottom = '16px';
  togglesContainer.style.display = 'flex';
  togglesContainer.style.flexDirection = 'column';
  togglesContainer.style.gap = '8px';

  function createToggle(label: string, key: string): HTMLInputElement {
    const labelEl = document.createElement('label');
    labelEl.style.display = 'flex';
    labelEl.style.alignItems = 'center';
    labelEl.style.gap = '8px';
    labelEl.style.fontSize = '13px';
    labelEl.style.cursor = 'pointer';

    const checkbox = document.createElement('input');
    checkbox.type = 'checkbox';
    checkbox.addEventListener('change', () => {
      void chrome.storage.local.set({ [key]: checkbox.checked });
    });

    labelEl.append(checkbox, label);
    togglesContainer.appendChild(labelEl);
    return checkbox;
  }

  const timestampsToggle = createToggle(S.labelTimestamps, STORAGE_KEYS.enableTimestamps);
  const blockRepetitionsToggle = createToggle(
    S.labelBlockRepetitions,
    STORAGE_KEYS.blockRepetitions
  );

  // ── Load persisted state ─────────────────────────────────────────
  void chrome.storage.local.get([
    STORAGE_KEYS.selectedModel,
    STORAGE_KEYS.selectedLanguage,
    STORAGE_KEYS.downloadedModels,
    STORAGE_KEYS.enableTimestamps,
    STORAGE_KEYS.blockRepetitions,
  ]).then((res) => {
    const rawModel = res[STORAGE_KEYS.selectedModel] as string | undefined;
    const savedModel: ModelId = MODEL_IDS.includes(rawModel as ModelId)
      ? (rawModel as ModelId)
      : DEFAULT_MODEL;
    const savedLang = (res[STORAGE_KEYS.selectedLanguage] as string | undefined) ?? DEFAULT_LANGUAGE;
    const downloaded = (res[STORAGE_KEYS.downloadedModels] as string[] | undefined) ?? [];

    for (const id of downloaded) downloadedModelIds.add(id);
    langSelect.value = savedLang;
    langNote.hidden = savedLang !== 'auto';
    timestampsToggle.checked = !!res[STORAGE_KEYS.enableTimestamps];
    blockRepetitionsToggle.checked = !!res[STORAGE_KEYS.blockRepetitions];
    setActiveModel(savedModel); // also calls updateDownloadButton
  });

  // ── Assemble ─────────────────────────────────────────────────────
  container.append(
    langPromptBanner,
    langLabel,          // language first — required field
    langSelect,
    langNote,
    modelLabel,         // model second — optional to change
    modelRow,
    settingsNote,
    downloadBtn,
    deleteBtn,
    downloadProgress,
    togglesContainer,   // optional tweaks
    settingsExportBtn,  // secondary actions
    settingsClearCacheBtn,
  );

  return {
    element: container,
    toggle(forceShow?: boolean): boolean {
      if (forceShow !== undefined) {
        container.hidden = !forceShow;
      } else {
        container.hidden = !container.hidden;
      }
      return !container.hidden;
    },
    showLanguagePrompt(): void {
      langPromptBanner.hidden = false;
      langSelect.focus();
    },
    onModelLoaded(modelId: string): void {
      finishLoading(modelId);
      downloadedModelIds.add(modelId);
      sessionReadyModelIds.add(modelId);
      downloadProgress.hidden = true;
      updateDownloadButton(); // always refresh — this may unblock other models
    },
    onDownloadProgress(pct: number): void {
      // Progress is proof of life: push the stall timeout back.
      if (loadingModelId) armWatchdog();
      downloadProgress.textContent = pct === 100 ? S.compilingModel : `${pct}%`;
      downloadProgress.hidden = false;
      // Only relabel the button when the progress belongs to the selected model.
      if (!loadingModelId || loadingModelId === currentModelId) {
        downloadBtn.disabled = true;
        downloadBtn.textContent = S.downloadingModel(pct);
      }
    },
    onModelDeleted(modelId: string): void {
      finishLoading(modelId);
      downloadedModelIds.delete(modelId);
      sessionReadyModelIds.delete(modelId);
      updateDownloadButton();
    },
    onModelLoadFailed(modelId: string): void {
      finishLoading(modelId);
      // Also remove from downloadedModels in case reconciliation added it (e.g. incomplete cache)
      downloadedModelIds.delete(modelId);
      downloadProgress.hidden = true;
      updateDownloadButton();
    },
  };
}
