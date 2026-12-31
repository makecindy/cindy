import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';

import { createComposerVoiceDictationMarks } from '@/session/composerVoiceDictation';
import { callbackExpression } from './fixtures/callbackExpression';

function readStart(page: string) {
  const source = ts.createSourceFile(page, readFileSync(resolve(process.cwd(), 'app/sessions', page), 'utf8'),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let callback = '';
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'startVoiceRecording') {
      callback = callbackExpression(node.initializer)?.getText(source) ?? callback;
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!callback) throw new Error(`Missing ${page} start callback`);
  const compiled = ts.transpileModule(`return (${callback});`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return (bindings: Record<string, unknown>) =>
    new Function(...Object.keys(bindings), compiled)(...Object.values(bindings)) as () => Promise<void>;
}

function readUnmount(page: string) {
  const source = ts.createSourceFile(page, readFileSync(resolve(process.cwd(), 'app/sessions', page), 'utf8'),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  let cleanup = '';
  function visit(node: ts.Node) {
    if (ts.isReturnStatement(node) && node.expression && ts.isArrowFunction(node.expression)
      && node.expression.getText(source).includes('voiceStartupSeqRef.current += 1')) {
      cleanup = node.expression.getText(source);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  if (!cleanup) throw new Error(`Missing ${page} unmount cleanup`);
  const compiled = ts.transpileModule(`return (${cleanup});`,
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  return (bindings: Record<string, unknown>) =>
    new Function(...Object.keys(bindings), compiled)(...Object.values(bindings)) as () => void;
}

describe.each(['new.tsx', '[sessionId].tsx'])('%s speaker gate startup', page => {
  const start = readStart(page);
  const unmount = readUnmount(page);
  function setup(pendingStart = false, callActive = false, interactionSoundsReady: Promise<void> = Promise.resolve(), soundEnabled = true) {
    let finishGate!: (gate: object | undefined) => void;
    const pendingGate = new Promise<object | undefined>(resolve => { finishGate = resolve; });
    const createGate = vi.fn(() => pendingGate);
    let finishStart!: () => void;
    let failStart!: (error: Error) => void;
    const startReady = pendingStart
      ? new Promise<void>((resolve, reject) => { finishStart = resolve; failStart = reject; })
      : Promise.resolve();
    const permission = vi.fn(async (): Promise<string> => 'granted');
    const stopAfterStart = { current: false };
    const finishRecording = { current: null as null | (() => void) };
    const setVoiceState = vi.fn();
    const controller = { start: vi.fn(() => startReady), cancel: vi.fn(async () => {}) };
    const createController = vi.fn((_options: Record<string, unknown>) => controller);
    const prewarmed = { credential: { settings: {}, asr: {} }, voiceContext: {}, asr: { stop: vi.fn(async () => {}) } };
    const takePrewarmedMobileVoiceAsr = vi.fn(async () => prewarmed);
    const hydrateMobileVoiceInteractionSounds = vi.fn(() => interactionSoundsReady);
    const startupSeq = { current: 0 };
    const setVoiceError = vi.fn();
    const recording = { current: false };
    const currentController = { current: null };
    const bindings: Record<string, unknown> = {
      voiceState: 'idle', voiceIsProcessing: false,
      mobileVoiceCallStore: {
        getState: () => ({ callActive }),
        isActiveOrVisible: (state: { callActive: boolean }) => state.callActive,
      },
      stopReplyForRecording: { current: null },
      voicePermissionRequestInFlightRef: { current: false },
      voicePermissionRequestSeqRef: { current: 0 }, voicePermissionRequestAbortRef: { current: null },
      voiceStartupInFlightRef: { current: false }, voiceStartupSeqRef: startupSeq,
      voiceRetryRunSeqRef: { current: 0 },
      failedVoiceRetry: { clear: vi.fn(), retain: vi.fn() },
      voiceStopInFlightRef: { current: false }, voiceRecordingActiveRef: recording,
      voiceStopAfterStartRef: stopAfterStart, voiceLongPressActiveRef: { current: false },
      voiceControllerSessionRef: currentController, finishVoiceRecordingRef: finishRecording,
      voiceStopGestureSelectionGuardRef: { current: false }, voiceSelectionUserOwnedRef: { current: false },
      voicePendingSelectionEchoesRef: { current: [] },
      deviceId: 'fixture-host', selectedDeviceId: 'fixture-host',
      getLocales: () => [{ languageTag: 'en-NZ' }], i18n: { language: 'en' },
      hydrateMobileSpokenLocale: async () => {}, recordObservedSpokenText: () => {},
      hydrateMobileVoiceInteractionSounds,
      applyMobileVoiceInteractionSoundToCredential: (credential: { settings?: Record<string, unknown> }) => ({
        ...credential,
        settings: { ...credential.settings, playInteractionSound: soundEnabled },
      }),
      resolveMobileOnDeviceSpeechLocale: () => 'en-NZ', warmOnDeviceSpeechAssets: () => {},
      createMobileOnDeviceAsrProvider: () => ({}),
      setVoiceError, setVoiceState, setVoiceReleaseToSendActive: vi.fn(),
      clearVoiceSpeakerFiltered: vi.fn(), showVoiceSpeakerFiltered: vi.fn(),
      isMobileRealtimeAudioAvailable: () => true,
      AppState: { currentState: 'active' },
      getRecordingPermissionsAsync: vi.fn(), requestRecordingPermissionsAsync: vi.fn(),
      resolveMobileVoiceRecordingPermission: permission,
      openLink: async () => {}, refreshMobileVoiceDictionary: async () => {},
      takePrewarmedMobileVoiceAsr,
      getMobileVoiceInputHistoryForHost: async () => [], hydrateMobileVoiceDictionary: async () => {},
      createMobileSpeakerGate: createGate, createMobileVoiceControllerSession: createController,
      playMobileVoiceInputEndCue: vi.fn(),
      draftRef: { current: '' }, composerDocumentRef: { current: {} }, composerInputRef: { current: null },
      firstMessageRef: { current: '' }, firstMessageSelectionRef: { current: { start: 0, end: 0 } },
      takeRefinementContextTail: (value: string) => value,
      buildMobileVoiceSessionRefinementContext: () => ({}), renderItems: [],
      formatRemoteError: String,
      prewarmAgentOnTyping: () => {}, resumeHomeMoveIfIdle: vi.fn(),
      voiceDictationMarks: createComposerVoiceDictationMarks(), voiceDictationScope: () => 'fixture-task',
      NEW_SESSION_VOICE_DICTATION_SCOPE: 'new-session',
      voiceRetryAbortRef: { current: null }, voiceSuppressNextPressRef: { current: false },
      voiceDictionaryLearningTrackerRef: { current: null }, setComposerVoiceHoldArmed: vi.fn(),
      voiceCaretPlacementSeqRef: { current: 0 }, setVoiceCaretPlacementPending: vi.fn(),
      holdToTalkHybridDriverRef: { current: null }, holdToTalkDraftSnapshotRef: { current: null },
      discardPendingPrewarm: vi.fn(),
    };
    return {
      permission, stopAfterStart, finishRecording, setVoiceState, leave: unmount(bindings),
      get failStart() { return failStart; },
      recording, currentController, run: start(bindings), createGate, createController, controller, startupSeq, finishGate, pendingGate,
      finishStart, prewarmed, setVoiceError, takePrewarmedMobileVoiceAsr, hydrateMobileVoiceInteractionSounds,
    };
  }

  it('can record again after a terminal error and ignores a late error from the first recording', async () => {
    const test = setup();
    test.finishGate(undefined);
    await test.run();
    expect(test.recording.current).toBe(true);
    const first = test.createController.mock.calls[0][0] as Pick<
      Parameters<typeof import('@/session/mobileVoiceController').createMobileVoiceControllerSession>[0],
      'onError' | 'onStateChanged'
    >;
    first.onStateChanged?.('error');
    first.onError?.('recognition failed');
    expect(test.setVoiceError).toHaveBeenLastCalledWith('recognition failed');
    expect(test.recording.current).toBe(false);
    expect(test.currentController.current).toBeNull();
    const next = { start: vi.fn(async () => {}), cancel: vi.fn(async () => {}) };
    test.createController.mockReturnValueOnce(next);
    await test.run();
    expect(next.start).toHaveBeenCalledOnce();
    first.onError?.('late failure');
    expect(test.currentController.current).toBe(next);
    expect(test.recording.current).toBe(true);
    expect(test.setVoiceError).toHaveBeenLastCalledWith(null);
    expect(next.cancel).not.toHaveBeenCalled();
  });

  async function failWhileOpening() {
    const test = setup(true);
    test.finishGate(undefined);
    const first = test.run();
    await vi.waitFor(() => expect(test.controller.start).toHaveBeenCalledOnce());
    const options = test.createController.mock.calls[0][0] as { onError(message: string): void };
    options.onError('recognition failed');
    test.setVoiceState.mockClear();
    const next = { start: vi.fn(async () => {}), cancel: vi.fn(async () => {}) };
    test.createController.mockReturnValueOnce(next);
    return { test, first, next };
  }

  function holdPermission(test: ReturnType<typeof setup>) {
    let grant!: () => void;
    test.permission.mockImplementationOnce(() => new Promise<string>(resolve => { grant = () => resolve('granted'); }));
    return () => grant();
  }

  it.each(['rejects', 'resolves'] as const)(
    'ignores the failed startup when it %s while the retry is still checking permission', async outcome => {
      const { test, first, next } = await failWhileOpening();
      const grant = holdPermission(test);
      const retry = test.run();
      const finish = vi.fn();
      test.finishRecording.current = finish;
      test.stopAfterStart.current = true;
      if (outcome === 'rejects') test.failStart(new Error('recognition failed'));
      else test.finishStart();
      await first;
      expect(test.setVoiceError).toHaveBeenLastCalledWith(null);
      expect(test.setVoiceState).not.toHaveBeenCalledWith('error');
      expect(test.controller.cancel).toHaveBeenCalledOnce();
      grant();
      await retry;
      expect(next.start).toHaveBeenCalledOnce();
      expect(next.cancel).not.toHaveBeenCalled();
      expect(test.currentController.current).toBe(next);
      expect(test.recording.current).toBe(true);
      expect(test.setVoiceError).toHaveBeenLastCalledWith(null);
      if (page === '[sessionId].tsx') expect(finish).toHaveBeenCalledOnce();
    },
  );

  it.each(['rejects', 'resolves'] as const)(
    'keeps the retry recording when the failed startup %s after it', async outcome => {
      const { test, first, next } = await failWhileOpening();
      await test.run();
      if (outcome === 'rejects') test.failStart(new Error('recognition failed'));
      else test.finishStart();
      await first;
      expect(test.controller.cancel).toHaveBeenCalledOnce();
      expect(next.cancel).not.toHaveBeenCalled();
      expect(test.currentController.current).toBe(next);
      expect(test.recording.current).toBe(true);
      expect(test.setVoiceError).toHaveBeenLastCalledWith(null);
    },
  );

  it('keeps the recognition message and releases the microphone without a retry', async () => {
    const { test, first } = await failWhileOpening();
    test.failStart(new Error('recognition failed'));
    await first;
    expect(test.controller.cancel).toHaveBeenCalledOnce();
    expect(test.recording.current).toBe(false);
    expect(test.currentController.current).toBeNull();
    expect(test.setVoiceError).toHaveBeenLastCalledWith('recognition failed');
  });

  it('starts only one recording when retry is tapped twice', async () => {
    const { test, first, next } = await failWhileOpening();
    const grant = holdPermission(test);
    const retry = test.run();
    const again = test.run();
    grant();
    await Promise.all([retry, again]);
    test.finishStart();
    await first;
    expect(test.permission).toHaveBeenCalledTimes(2);
    expect(test.createController).toHaveBeenCalledTimes(2);
    expect(next.start).toHaveBeenCalledOnce();
    expect(next.cancel).not.toHaveBeenCalled();
    expect(test.controller.cancel).toHaveBeenCalledOnce();
    expect(test.currentController.current).toBe(next);
  });

  it('opens nothing when the page is left during the retry', async () => {
    const { test, first, next } = await failWhileOpening();
    const grant = holdPermission(test);
    const retry = test.run();
    test.leave();
    test.finishStart();
    await first;
    grant();
    await retry;
    expect(test.controller.cancel).toHaveBeenCalledOnce();
    expect(test.createController).toHaveBeenCalledOnce();
    expect(next.start).not.toHaveBeenCalled();
    expect(test.recording.current).toBe(false);
    expect(test.currentController.current).toBeNull();
    expect(test.setVoiceError).toHaveBeenLastCalledWith(null);
  });

  it('starts the first controller with pending hydration instead of waiting for it', async () => {
    const test = setup();
    const pending = test.run();
    await vi.waitFor(() => expect(test.createGate).toHaveBeenCalledOnce());
    expect(test.createController).toHaveBeenCalledWith(expect.objectContaining({ audioGate: test.pendingGate }));
    expect(test.controller.start).toHaveBeenCalledOnce();
    const gate = { fixture: 'saved speaker gate' };
    test.finishGate(gate);
    await pending;
    await expect(test.pendingGate).resolves.toBe(gate);
    expect(test.setVoiceError).toHaveBeenCalledExactlyOnceWith(null);
  });

  it('cancels the opened controller when the page abandons startup during hydration', async () => {
    const test = setup(true);
    const pending = test.run();
    await vi.waitFor(() => expect(test.controller.start).toHaveBeenCalledOnce());
    test.startupSeq.current += 1;
    test.finishGate({});
    test.finishStart();
    await pending;
    expect(test.controller.cancel).toHaveBeenCalledOnce();
    expect(test.setVoiceError).toHaveBeenCalledExactlyOnceWith(null);
  });

  if (page === '[sessionId].tsx') {
    it('leaves microphone capture with the active voice call', async () => {
      const test = setup(false, true);
      await test.run();
      expect(test.createGate).not.toHaveBeenCalled();
      expect(test.createController).not.toHaveBeenCalled();
    });
  }

  it('still records when the gate is disabled or unavailable', async () => {
    const test = setup();
    test.finishGate(undefined);
    await test.run();
    expect(test.createController).toHaveBeenCalledWith(expect.objectContaining({ audioGate: test.pendingGate }));
    await expect(test.pendingGate).resolves.toBeUndefined();
    expect(test.controller.start).toHaveBeenCalledOnce();
    expect(test.setVoiceError).toHaveBeenCalledExactlyOnceWith(null);
  });

  it('leaves prewarm available for cancellation and skips the claim after startup is abandoned', async () => {
    let finishSounds!: () => void;
    const pendingSounds = new Promise<void>(resolve => { finishSounds = resolve; });
    const test = setup(false, false, pendingSounds);
    const pending = test.run();
    await vi.waitFor(() => expect(test.hydrateMobileVoiceInteractionSounds).toHaveBeenCalledOnce());
    expect(test.takePrewarmedMobileVoiceAsr).not.toHaveBeenCalled();
    test.startupSeq.current += 1;
    finishSounds();
    await pending;
    expect(test.takePrewarmedMobileVoiceAsr).not.toHaveBeenCalled();
    expect(test.createController).not.toHaveBeenCalled();
  });

  it('waits for interaction sound hydration before building the controller', async () => {
    let finishSounds!: () => void;
    const pendingSounds = new Promise<void>(resolve => { finishSounds = resolve; });
    const test = setup(false, false, pendingSounds, false);
    test.finishGate(undefined);
    const pending = test.run();
    await Promise.resolve();
    await Promise.resolve();
    expect(test.createController).not.toHaveBeenCalled();
    finishSounds();
    await pending;
    expect(test.createController).toHaveBeenCalledWith(expect.objectContaining({
      credential: expect.objectContaining({
        settings: expect.objectContaining({ playInteractionSound: false }),
      }),
      onReadyForEndCue: undefined,
    }));
  });
});
