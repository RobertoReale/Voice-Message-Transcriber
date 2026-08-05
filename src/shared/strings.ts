/**
 * All user-facing strings, centralised for easy maintenance and future i18n.
 */
export const S = {
  // Panel header
  title: '🎙 Transcriptions',
  titleWithCount: (n: number) => `🎙 Transcriptions (${n})`,

  // Empty state
  emptyTitle: 'No transcriptions yet',
  emptyHint: 'Keep this panel open and play',
  emptyHint2: 'any voice message to transcribe it',

  // Header button tooltips
  tipPause: 'Pause — keep panel open but stop transcribing',
  tipResume: 'Resume transcribing new messages',
  tipCopyAll: 'Copy all transcriptions',
  tipClearList: 'Remove visible transcriptions from the list',
  tipSettings: 'Settings',
  tipClose: 'Hide panel (reopen from extension icon)',
  tipStop: 'Stop current transcription',
  tipSilentOff: 'Silent Mode: OFF — click to mute audio while transcribing',
  tipSilentOn: 'Silent Mode: ON — audio muted while transcribing (click to unmute)',

  // Settings
  labelModel: 'WHISPER MODEL',
  labelLanguage: 'TRANSCRIPTION LANGUAGE',
  labelTimestamps: 'Show timestamps in transcription',
  labelBlockRepetitions: 'Prevent repetition loops (may slightly alter wording)',
  settingsNote: 'ℹ The new model will be used from the next transcription',
  downloadModel: '⬇ Download / load selected model',
  modelDownloaded: '✓ Model ready',
  promptSelectLanguage: 'Please select a language to enable transcriptions.',
  selectLanguagePlaceholder: 'Select a language...',
  autoDetectLanguage: '🌐 Auto-detect',
  autoDetectNote:
    'ℹ Whisper guesses the language from the audio. Short or quiet clips are ' +
    'where it guesses wrong — the language it picked is shown while transcribing.',
  labelExport: '💾 Export transcriptions (.txt)',
  tipExport: 'Download all transcriptions as a text file',
  labelClearCache: '↺ Clear memory (re-transcribe same messages)',
  tipClearCache: 'Clears processed-audio cache — does not delete downloaded AI models',

  // Content-script status messages
  decodingAudio: 'Decoding audio...',
  decodeError: 'Unable to decode audio (unsupported format?)',
  audioTooShort: 'Voice message too short to transcribe',
  audioQuiet: (dur: string) =>
    `Audio is very quiet (${dur}) — transcription may be inaccurate`,
  sendingToWhisper: (dur: string) => `Audio ${dur} — sending to Whisper...`,
  modelNotReady: 'Model not ready — open settings to download it first',
  noTextInVoice: 'Voice message contains no speech.',
  transcriptionFailed: 'Transcription failed',
  downloadingModel: (pct: number) => pct === 100 ? 'Initializing Whisper model...' : `Downloading Whisper model: ${pct}%`,
  /** Shown under the download button once every byte is in and ORT starts compiling. */
  compilingModel: 'Compiling (this may take a minute)...',

  // Whisper offscreen status messages
  loadingModel: (label: string) => `Loading ${label}...`,
  modelReady: 'Model ready ✓',
  downloadError: (msg: string) => `Download error: ${msg}`,
  inQueueBubble: (dur: string) => `⏳ In queue... (${dur})`,
  transcribingBubble: 'Transcribing...',
  transcribing: (label: string) =>
    `Transcribing with ${label} (this may take a minute)...`,
  detectingLanguage: 'Detecting language...',
  transcribingDetected: (label: string, language: string) =>
    `🌐 ${language} detected — transcribing with ${label} (this may take a minute)...`,
  languageDetectFailed: (label: string) =>
    `🌐 Could not detect the language, assuming English — transcribing with ${label}...`,
  noiseOnly: (text: string) =>
    `Whisper detected only noise: "${text}" — try with a clearer voice message`,
  noText: 'No text detected',
  whisperError: (msg: string) => `Whisper error: ${msg}`,
  transcriptionStopped: 'Transcription stopped.',

  // Model deletion / download state
  deleteModel: '🗑 Delete model from device',
  deleteModelTitle: 'Remove downloaded model files from browser cache',
  anotherModelDownloading: '⏳ Another model is downloading…',
  modelLoadStalled: (label: string) =>
    `⚠ ${label} stopped responding while loading — click the button to retry`,

  // Copy interaction
  clickToCopy: 'Click to copy',
  copied: '✓ Copied!',
} as const;
