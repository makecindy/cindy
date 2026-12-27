import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { isMobileVoiceBusyState, shouldArmComposerVoiceHold } from '@/session/composerVoiceHold';
import type { MobileVoiceState } from '@/session/mobileVoiceInput';
import * as shortcutIntent from '@/shortcuts/shortcutIntent';

function readCallbacks(page: string) {
  const source = ts.createSourceFile(page,
    readFileSync(resolve(process.cwd(), 'app/sessions', page), 'utf8'),
    ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const callbacks = new Map<string, string>();
  let cardActive = '';
  function visit(node: ts.Node) {
    if (ts.isPropertyAssignment(node) && node.name.getText(source) === 'hasPendingAction') {
      callbacks.set('hasPendingAction', node.initializer.getText(source));
    }
    if (ts.isVariableDeclaration(node) && node.name.getText(source) === 'composerCardActive' && node.initializer) {
      cardActive = node.initializer.getText(source);
    }
    if (ts.isCallExpression(node) && node.expression.getText(source) === 'createMobileVoiceControllerSession') {
      const options = node.arguments[0];
      if (ts.isObjectLiteralExpression(options)) {
        for (const prop of options.properties) {
          if (ts.isPropertyAssignment(prop) && ['onStateChanged', 'onError'].includes(prop.name.getText(source))) {
            callbacks.set(prop.name.getText(source), prop.initializer.getText(source));
          }
        }
      }
    }
    if (ts.isVariableDeclaration(node) && node.initializer
      && ts.isCallExpression(node.initializer)
      && node.initializer.expression.getText(source) === 'useCallback') {
      callbacks.set(node.name.getText(source), node.initializer.arguments[0].getText(source));
    }
    if (ts.isCallExpression(node) && node.expression.getText(source) === 'useEffect') {
      const effect = node.arguments[0]?.getText(source);
      if (effect?.includes('peekShortcutAutoVoice()')) callbacks.set('shortcutAutoVoice', effect);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return (bindings: Record<string, unknown>) => {
    const names = ['handleVoiceButtonPressIn', 'setVoiceState', 'onStateChanged', 'onError'];
    if (page === 'new.tsx') names.push('shortcutAutoVoice');
    else names.push('hasPendingAction');
    const compiled = ts.transpileModule(
      `return { ${names.map((name) => {
        if (!callbacks.has(name)) throw new Error(`Missing ${page} callback: ${name}`);
        return `${name}: ${callbacks.get(name)}`;
      }).join(',')}, cardActive: (voiceStartPending, voiceIsBusy) => {
        const canUseComposer = true;
        const composerFocused = false, firstMessageInputFocused = false;
        const modelSheetOpen = false, permissionSheetOpen = false, composerVoiceHoldActive = false;
        const composerImageHoldActive = false;
        const voiceBubbleShown = false;
        // 收起胶囊点开的过渡期(useComposerPillOpen)不在本用例范围:语音按下前后都未点胶囊。
        const composerPillOpen = { opening: false };
        const composerDragOpen = false;
        const holdToTalk = { minimized: null, keepCardOpen: false };
        const draft = '', firstMessage = '';
        return ${cardActive};
      } };`,
      { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    ).outputText;
    return new Function(...Object.keys(bindings), compiled)(...Object.values(bindings)) as {
      hasPendingAction(): boolean;
      handleVoiceButtonPressIn(): void;
      shortcutAutoVoice?(): void;
      setVoiceState(state: MobileVoiceState): void;
      onStateChanged(state: MobileVoiceState): void;
      onError(message: string): void;
      cardActive(pending: boolean, busy: boolean): boolean;
    };
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

async function settleCallbacks() {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}

function testShortcutRecording(callbacks: ReturnType<typeof readCallbacks>) {
  beforeEach(shortcutIntent.resetShortcutIntentStateForTests);

  function setup(voiceState: MobileVoiceState, route: { voiceId?: string } = { voiceId: 'shortcut' }) {
    const startup = deferred<boolean>();
    const pressIn = vi.fn(() => startup.promise);
    const tick = vi.fn();
    const startupInFlight = { current: false };
    const { shortcutAutoVoice } = callbacks({
      ...shortcutIntent,
      handleVoiceButtonPressIn: pressIn,
      isShareTargetFocused: true, pluginAppActive: true,
      selectedDeviceId: 'host', creating: false, voiceIsProcessing: false, voiceState,
      shortcutVoiceId: route.voiceId,
      voicePermissionRequestInFlightRef: { current: false },
      voiceStartupInFlightRef: startupInFlight,
      voiceStopInFlightRef: { current: false },
      voiceRecordingActiveRef: { current: false },
      voiceStartedOnPressInRef: { current: false },
      voiceOverlayAvailableRef: { current: false },
      openVoiceOverlayRef: { current: null },
      setShortcutAutoVoiceTick: tick,
    });
    return { runEffect: shortcutAutoVoice!, startup, pressIn, tick, startupInFlight };
  }

  it.each([{}, { voiceId: 'previous-shortcut' }])('only lets the target page claim this voice request (%j)', async (route) => {
    const previous = setup('idle', route);
    const target = setup('idle');
    const ticket = shortcutIntent.armShortcutAutoVoice({ id: 'shortcut', deviceId: 'host' });
    previous.runEffect();
    expect(previous.pressIn).not.toHaveBeenCalled();
    expect(shortcutIntent.peekShortcutAutoVoice()).toBe(ticket);
    target.runEffect();
    expect(target.pressIn).toHaveBeenCalledOnce();
    target.startup.resolve(true);
    await settleCallbacks();
    expect(shortcutIntent.peekShortcutAutoVoice()).toBeNull();
  });

  it.each(['idle', 'done', 'error'] as const)('starts from %s and only clears its ticket after startup succeeds', async (voiceState) => {
    const run = setup(voiceState);
    const ticket = shortcutIntent.armShortcutAutoVoice({ id: 'shortcut', deviceId: 'host' });
    run.runEffect();
    expect(run.pressIn).toHaveBeenCalledOnce();
    expect(shortcutIntent.peekShortcutAutoVoice()).toBe(ticket);
    run.startup.resolve(true);
    await settleCallbacks();
    expect(shortcutIntent.peekShortcutAutoVoice()).toBeNull();
  });

  it('leaves a failed ticket pending without opening the mic again on rerender', async () => {
    const run = setup('idle');
    const ticket = shortcutIntent.armShortcutAutoVoice({ id: 'shortcut' });
    run.runEffect();
    run.startup.resolve(false);
    await settleCallbacks();
    run.runEffect();
    const remount = setup('error');
    remount.runEffect();
    expect(shortcutIntent.peekShortcutAutoVoice()).toBe(ticket);
    expect(run.pressIn).toHaveBeenCalledOnce();
    expect(remount.pressIn).not.toHaveBeenCalled();
  });

  it('reevaluates a replacement ticket after startup without consuming it', async () => {
    const run = setup('idle');
    const options = { id: 'shortcut', now: Date.now() };
    shortcutIntent.armShortcutAutoVoice(options);
    run.runEffect();
    run.startupInFlight.current = true;
    const replacement = shortcutIntent.armShortcutAutoVoice(options);
    run.runEffect();
    expect(run.pressIn).toHaveBeenCalledOnce();
    run.startupInFlight.current = false;
    run.startup.resolve(true);
    await settleCallbacks();
    expect(shortcutIntent.peekShortcutAutoVoice()).toBe(replacement);
    expect(run.tick).toHaveBeenCalledOnce();
    const next = setup('done');
    next.runEffect();
    next.startup.resolve(true);
    await settleCallbacks();
    expect(shortcutIntent.peekShortcutAutoVoice()).toBeNull();
  });
}

describe.each(['new.tsx', '[sessionId].tsx'])('%s voice startup feedback', (page) => {
  const callbacks = readCallbacks(page);
  if (page === 'new.tsx') describe('Shortcut recording', () => testShortcutRecording(callbacks));
  if (page === '[sessionId].tsx') it('keeps the live voice owner through startup, ASR and retry even without a draft', () => {
    const voiceStateTransitionRef = { current: 'idle' as MobileVoiceState };
    const voicePermissionRequestInFlightRef = { current: false };
    const voiceStartupInFlightRef = { current: false };
    const voiceRecordingActiveRef = { current: false };
    const voiceStopInFlightRef = { current: false };
    const holdToTalkActiveRef = { current: false };
    let retained = false;
    const failedVoiceRetry = { hasRetainedAudio: () => retained };
    const read = (voiceStartPending = false) => callbacks({
      attachmentsRef: { current: [] }, sendInFlightRef: { current: false }, sending: false,
      queueEditingRef: { current: null }, messageEditingRef: { current: null },
      voicePermissionRequestInFlightRef, voiceStartupInFlightRef, voiceRecordingActiveRef, voiceStopInFlightRef,
      voiceStateTransitionRef, voiceStartPending, failedVoiceRetry, holdToTalkActiveRef, isMobileVoiceBusyState,
    }).hasPendingAction;
    const pending = read();
    expect(pending()).toBe(false);
    expect(read(true)()).toBe(true);
    for (const ref of [voicePermissionRequestInFlightRef, voiceStartupInFlightRef, voiceRecordingActiveRef,
      voiceStopInFlightRef, holdToTalkActiveRef]) {
      ref.current = true;
      expect(pending()).toBe(true);
      ref.current = false;
    }
    for (const state of ['listening', 'submitting', 'refining'] as const) {
      voiceStateTransitionRef.current = state;
      expect(pending()).toBe(true);
    }
    voiceStateTransitionRef.current = 'error';
    retained = true;
    expect(pending()).toBe(true);
    retained = false;
    for (const state of ['error', 'done', 'idle'] as const) {
      voiceStateTransitionRef.current = state;
      expect(pending()).toBe(false);
    }
  });

  function setup() {
    let pending = false;
    let state: MobileVoiceState = 'idle';
    let startup = deferred();
    const recording = { current: false };
    const pendingSeq = { current: 0 };
    const startupSeq = { current: 1 };
    const setVoiceError = vi.fn();
    const playHaptic = vi.fn();
    const run = callbacks({
      startupSeq: 1, voiceStartupSeqRef: startupSeq, setVoiceError, playHaptic,
      voiceControllerSessionRef: { current: null }, voiceLongPressActiveRef: { current: false },
      voiceStopAfterStartRef: { current: false }, setVoiceReleaseToSendActive: vi.fn(),
      setVoiceState: (value: MobileVoiceState) => run.setVoiceState(value),
      creating: false, voiceIsProcessing: false, voiceState: 'idle',
      selectedDeviceId: 'host', deviceId: 'host',
      isMobileRealtimeAudioAvailable: () => true,
      prewarmMobileRealtimeAudio: vi.fn(), prewarmMobileVoiceStart: vi.fn(),
      warmMobileSpeakerFilter: vi.fn(),
      auth: { apiFetch: vi.fn() },
      voiceStartedOnPressInRef: { current: false },
      voiceOverlayAvailableRef: { current: false },
      voiceRecordingActiveRef: recording,
      voiceStartupInFlightRef: { current: false }, voiceStopInFlightRef: { current: false },
      voiceStartPendingSeqRef: pendingSeq,
      setVoiceStartPending: (value: boolean) => { pending = value; },
      startVoiceRecording: () => startup.promise,
      voiceStateTransitionRef: { current: 'idle' },
      shouldArmComposerVoiceHold, setComposerVoiceHoldArmed: vi.fn(),
      setVoiceStateInternal: (value: MobileVoiceState) => { state = value; },
    });
    return {
      press: run.handleVoiceButtonPressIn, state: run.setVoiceState, recording,
      controllerState: run.onStateChanged, controllerError: run.onError, startupSeq, setVoiceError, playHaptic,
      startup: () => startup,
      nextStartup: () => { startup = deferred(); },
      cardExpanded: () => run.cardActive(pending, state === 'listening' || state === 'submitting' || state === 'refining'),
      view: () => ({ expanded: pending || state === 'listening', counting: state === 'listening', pending }),
    };
  }

  it.each([false, true])('stays expanded across startup and first PCM (PCM first=%s)', async (pcmFirst) => {
    const run = setup();
    run.press();
    expect(run.view()).toEqual({ expanded: true, counting: false, pending: true });
    run.recording.current = true;
    if (pcmFirst) run.state('listening');
    run.startup().resolve();
    await settleCallbacks();
    expect(run.view().expanded).toBe(true);
    expect(run.view().counting).toBe(pcmFirst);
    run.state('listening');
    expect(run.view()).toEqual({ expanded: true, counting: true, pending: false });
  });

  it('expands a collapsed composer with the capsule on press, before the first PCM', async () => {
    const run = setup();
    expect(run.cardExpanded()).toBe(false);
    run.press();
    expect(run.cardExpanded()).toBe(true);
    expect(run.view()).toEqual({ expanded: true, counting: false, pending: true });
    run.recording.current = true;
    run.startup().resolve();
    await settleCallbacks();
    expect(run.cardExpanded()).toBe(true);
    expect(run.view().expanded).toBe(true);
    run.state('listening');
    expect(run.cardExpanded()).toBe(true);
    expect(run.view()).toEqual({ expanded: true, counting: true, pending: false });
    run.state('idle');
    expect(run.cardExpanded()).toBe(false);
  });

  it.each(['idle', 'error', 'submitting', 'done'] as const)(
    'clears startup feedback on %s before the first PCM', async (state) => {
      const run = setup();
      run.press();
      run.recording.current = true;
      run.startup().resolve();
      await settleCallbacks();
      run.state(state);
      expect(run.view()).toEqual({ expanded: false, counting: false, pending: false });
    },
  );

  it.each([false, true])('clears feedback if startup creates no recording (reject=%s)', async (reject) => {
    const run = setup();
    run.press();
    if (reject) run.startup().reject(new Error('permission/startup failed'));
    else run.startup().resolve();
    await settleCallbacks();
    expect(run.view()).toEqual({ expanded: false, counting: false, pending: false });
  });

  it('does not let an old startup completion collapse a new pending press', async () => {
    const run = setup();
    run.press();
    const oldStartup = run.startup();
    run.state('idle');
    run.nextStartup();
    run.press();
    oldStartup.resolve();
    await settleCallbacks();
    expect(run.view()).toEqual({ expanded: true, counting: false, pending: true });
    run.startup().resolve();
    await settleCallbacks();
    expect(run.view().expanded).toBe(false);
  });

  it('ignores late controller states and errors after a new startup claims the page', () => {
    const run = setup();
    run.press();
    run.controllerState('listening');
    expect(run.playHaptic.mock.calls).toEqual([['commit']]);
    expect(run.view()).toEqual({ expanded: true, counting: true, pending: false });
    run.state('idle');
    run.startupSeq.current += 1;
    run.nextStartup();
    run.press();
    for (const state of ['done', 'error', 'listening'] as const) run.controllerState(state);
    run.controllerError('old capture failed during cancellation');
    expect(run.view()).toEqual({ expanded: true, counting: false, pending: true });
    expect(run.setVoiceError).not.toHaveBeenCalled();
    expect(run.playHaptic).toHaveBeenCalledTimes(1);
  });

  it('still surfaces an error from the current controller', () => {
    const run = setup();
    run.press();
    run.controllerError('capture failed');
    expect(run.view()).toEqual({ expanded: false, counting: false, pending: false });
    expect(run.setVoiceError).toHaveBeenCalledWith('capture failed');
  });
});
