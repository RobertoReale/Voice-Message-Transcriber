// The state machine behind the settings panel's download/load button.
//
// Kept pure and separate from the DOM so the one invariant that matters can be
// asserted directly: the button is only ever disabled while something is
// genuinely in flight, or when the selected model is already usable. An earlier
// version disabled it whenever the model files were on disk but not yet loaded,
// which made switching between two installed models hang on "Loading…" forever
// — nothing had been asked to load them.

export type ModelLoadState =
  /** Selected model is loaded and usable — nothing to do. */
  | { kind: 'ready' }
  /** Selected model is being loaded right now. */
  | { kind: 'loading' }
  /** A different model is loading; starting a second one would race it. */
  | { kind: 'otherLoading' }
  /** Nothing in flight — the user must be able to start a load. */
  | { kind: 'idle' };

export interface ModelLoadInputs {
  currentModelId: string;
  /** The model with a load in flight, or null when nothing is loading. */
  loadingModelId: string | null;
  /** Models confirmed loaded in this session (MODEL_LOADED was received). */
  sessionReady: ReadonlySet<string>;
}

export function modelLoadState({
  currentModelId,
  loadingModelId,
  sessionReady,
}: ModelLoadInputs): ModelLoadState {
  if (sessionReady.has(currentModelId)) return { kind: 'ready' };
  if (loadingModelId === currentModelId) return { kind: 'loading' };
  if (loadingModelId !== null) return { kind: 'otherLoading' };
  return { kind: 'idle' };
}

/**
 * Whether the button must be clickable. Being stuck is exactly the case where
 * this returns false while nothing is actually loading, so it is derived from
 * the state rather than written out again at the call site.
 */
export function isActionable(state: ModelLoadState): boolean {
  return state.kind === 'idle';
}
