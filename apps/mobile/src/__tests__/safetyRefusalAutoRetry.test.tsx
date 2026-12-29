// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import ts from 'typescript';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as safetyRefusal from '@cindy/maker-shared/safety-refusal-ui-state';

const page = readFileSync(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8');
const start = page.indexOf('  const triggerPendingSafetySwitchRetry = ');
const compiled = ts.transpileModule(page.slice(start, page.indexOf('  const openSafetySwitchModelPicker = ', start)), {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;

const active: safetyRefusal.SafetyRefusalActiveIdentity = { surface: 'tail', liveInstanceId: null, persistedMessageId: 'error-1' };
const steady = {
  currentSession: { id: 'task' }, maker: {}, t: (key: string) => key, tailBannerState: { kind: 'error-tail' },
  inputProjection: {}, isHistoryRecoveryPending: () => false, invalidateHistoryRecoveryNavigation: () => undefined,
};
const continueTail = vi.fn();
const checkSwitched = vi.fn(safetyRefusal.hasSwitchedSafetyRefusalModel);
let root: Root;
let refresh!: () => void;
let update!: (updater: (episode: safetyRefusal.SafetyRefusalEpisodeState | null) => safetyRefusal.SafetyRefusalEpisodeState | null) => void;

function Screen({ model, sheetOpen, state = {} }: { model: string; sheetOpen: boolean; state?: Record<string, unknown> }) {
  const [, redraw] = useState(0);
  refresh = () => redraw((count) => count + 1);
  const [safetyRefusalEpisode, setEpisode] = useState<safetyRefusal.SafetyRefusalEpisodeState | null>(null);
  const safetyRefusalEpisodeRef = useRef(safetyRefusalEpisode);
  const updateSafetyRefusalEpisode = useCallback((updater: Parameters<typeof update>[0]) => {
    const next = updater(safetyRefusalEpisodeRef.current);
    if (next !== safetyRefusalEpisodeRef.current) setEpisode(safetyRefusalEpisodeRef.current = next);
    return next;
  }, []);
  update = updateSafetyRefusalEpisode;
  const env = {
    ...safetyRefusal, ...steady, hasSwitchedSafetyRefusalModel: checkSwitched, useCallback, useEffect,
    sessionId: 'task', activeSafetyRefusal: active, activeSafetyRefusalRef: { current: active },
    safetyRefusalEpisode, safetyRefusalEpisodeRef, updateSafetyRefusalEpisode,
    fallbackEffectiveSafetyModelIdRef: { current: model }, currentSafetyCanonicalModel: model,
    canonicalSafetyModelId: (id: string | null) => id, refusedCanonicalModel: 'refused',
    sessionPersistedSafetyCanonicalModel: 'refused', stagedSafetySelectionKey: null,
    safetySwitchInFlightCountRef: { current: 0 }, safetySwitchSettledSeq: 0,
    controlBusy: false, isSessionStreaming: false, tailContinuationInFlight: false,
    modelSheetOpen: sheetOpen, setModelSheetOpen: () => undefined,
    currentRecoveryClientId: null, canContinueError: false, queueAvailabilityReason: null,
    queueBusy: false, tailBannerBusy: false, outboxConnectionDispatchBlocked: false,
    continueTailBanner: async () => { continueTail(); },
    retryQueueErrorWithRecovery: () => undefined, continueQueueError: () => undefined,
    ...state,
  };
  new Function(...Object.keys(env), compiled)(...Object.values(env));
  return null;
}

const show = (model: string, sheetOpen: boolean, state?: Record<string, unknown>) =>
  act(() => root.render(<Screen model={model} sheetOpen={sheetOpen} state={state} />));
const arm = () => act(() => {
  update((episode) => safetyRefusal.armSafetyRefusalAutoRetry(episode, {
    sessionId: 'task', active, fallbackRefusedCanonicalModel: 'refused', capturedRecoveryClientId: null,
  }));
});

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  continueTail.mockClear();
  checkSwitched.mockClear();
  root = createRoot(document.createElement('div'));
});
afterEach(() => act(() => root.unmount()));

it('does not check for a pending retry again when an unrelated redraw changes nothing it uses', () => {
  show('refused', true);
  arm();
  const checks = checkSwitched.mock.calls.length;
  expect(checks).toBeGreaterThan(0);
  for (let redraws = 0; redraws < 5; redraws += 1) act(refresh);
  expect(checkSwitched).toHaveBeenCalledTimes(checks);
});

it.each([
  ['the error banner', { tailBannerState: { kind: 'interrupted' } }],
  ['the task', { currentSession: { id: 'task' } }],
  ['the banner being busy', { tailBannerBusy: true }],
  ['the queue being available', { queueAvailabilityReason: 'syncing' }],
])('still checks again when %s changes', (_name, state) => {
  show('refused', true);
  arm();
  const checks = checkSwitched.mock.calls.length;
  show('refused', true, state);
  expect(checkSwitched.mock.calls.length).toBeGreaterThan(checks);
});

it('retries once after the model is switched, however often the page redraws', () => {
  show('refused', true);
  arm();
  expect(continueTail).not.toHaveBeenCalled();
  show('another-model', true);
  expect(continueTail).toHaveBeenCalledOnce();
  for (let redraws = 0; redraws < 5; redraws += 1) act(refresh);
  show('another-model', false);
  expect(continueTail).toHaveBeenCalledOnce();
});
