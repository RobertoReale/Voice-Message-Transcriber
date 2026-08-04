import { test } from 'node:test';
import assert from 'node:assert/strict';

import { isActionable, modelLoadState } from '../src/shared/model-load-state.ts';
import { MODEL_IDS } from '../src/shared/types.ts';

const [TINY, , SMALL, LARGE] = MODEL_IDS;

test('a model loaded this session reports ready', () => {
  const state = modelLoadState({
    currentModelId: SMALL,
    loadingModelId: null,
    sessionReady: new Set([SMALL]),
  });
  assert.equal(state.kind, 'ready');
});

test('ready wins even while another model is loading', () => {
  const state = modelLoadState({
    currentModelId: SMALL,
    loadingModelId: LARGE,
    sessionReady: new Set([SMALL]),
  });
  assert.equal(state.kind, 'ready');
});

test('the model being loaded reports loading', () => {
  const state = modelLoadState({
    currentModelId: LARGE,
    loadingModelId: LARGE,
    sessionReady: new Set(),
  });
  assert.equal(state.kind, 'loading');
});

test('a load for a different model blocks a second one', () => {
  const state = modelLoadState({
    currentModelId: LARGE,
    loadingModelId: TINY,
    sessionReady: new Set(),
  });
  assert.equal(state.kind, 'otherLoading');
});

test('nothing loaded and nothing in flight is idle', () => {
  const state = modelLoadState({
    currentModelId: LARGE,
    loadingModelId: null,
    sessionReady: new Set(),
  });
  assert.equal(state.kind, 'idle');
});

// This is the regression that produced an endless "Loading Whisper Large v3
// Turbo…": a model already on disk, selected, with no load running. The state
// must be actionable so the user can start one.
test('a downloaded but unloaded model is actionable, never stuck loading', () => {
  const state = modelLoadState({
    currentModelId: LARGE,
    loadingModelId: null,
    sessionReady: new Set([SMALL]), // a *different* model is the loaded one
  });
  assert.equal(state.kind, 'idle');
  assert.equal(isActionable(state), true);
});

test('switching back and forth between two models never disables both', () => {
  const ready = new Set([SMALL]);
  for (const current of MODEL_IDS) {
    const state = modelLoadState({ currentModelId: current, loadingModelId: null, sessionReady: ready });
    const usable = state.kind === 'ready' || isActionable(state);
    assert.equal(usable, true, `${current} left the panel with no way forward`);
  }
});

test('the button is disabled only when something is genuinely in flight or ready', () => {
  for (const current of MODEL_IDS) {
    for (const loading of [null, ...MODEL_IDS]) {
      for (const ready of [new Set<string>(), new Set([current]), new Set(MODEL_IDS)]) {
        const state = modelLoadState({
          currentModelId: current,
          loadingModelId: loading,
          sessionReady: ready,
        });
        if (isActionable(state)) continue;
        const justified = state.kind === 'ready' || loading !== null;
        assert.equal(
          justified,
          true,
          `disabled with nothing loading: current=${current} loading=${loading}`
        );
      }
    }
  }
});
