import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MobileVoiceCallSnapshot } from '../MobileVoiceCallController';
import { mobileVoiceCallStore } from '../mobileVoiceCallStore';

const TARGET = {
  deviceId: 'pc',
  deviceName: 'Studio Mac',
  botId: 'cindy-default',
  botName: 'Cindy',
  kind: 'companion' as const,
  sessionId: 'sess-1',
  origin: 'watch' as const,
  watchAudioMode: 'watch_audio' as const,
};

function liveSnapshot(level: number, transcript = ''): MobileVoiceCallSnapshot {
  return {
    phase: 'listening',
    callId: 'call-1',
    muted: false,
    level,
    transcript,
    callRecord: null,
    modelName: 'Cindy Realtime',
    voice: 'alloy',
    reconnecting: null,
    speakerFiltered: false,
    exitCountdown: null,
    error: null,
  };
}

describe('mobileVoiceCallStore level channel', () => {
  beforeEach(() => {
    mobileVoiceCallStore.reset();
  });

  it('does not notify general subscribers for level-only snapshot updates', () => {
    mobileVoiceCallStore.setTargetAndSnapshot(TARGET, liveSnapshot(0));
    const mainListener = vi.fn();
    const unsubscribe = mobileVoiceCallStore.subscribe(mainListener);
    mobileVoiceCallStore.setTargetAndSnapshot(TARGET, liveSnapshot(0.42));
    mobileVoiceCallStore.setTargetAndSnapshot(TARGET, liveSnapshot(0.77));
    expect(mainListener).not.toHaveBeenCalled();
    unsubscribe();
  });

  it('notifies level subscribers and keeps getState().level current for level-only updates', () => {
    mobileVoiceCallStore.setTargetAndSnapshot(TARGET, liveSnapshot(0));
    const levelListener = vi.fn();
    const unsubscribe = mobileVoiceCallStore.subscribeLevel(levelListener);
    mobileVoiceCallStore.setTargetAndSnapshot(TARGET, liveSnapshot(0.42));
    mobileVoiceCallStore.setTargetAndSnapshot(TARGET, liveSnapshot(0.77));
    expect(levelListener).toHaveBeenCalledTimes(2);
    expect(mobileVoiceCallStore.getLevel()).toBe(0.77);
    expect(mobileVoiceCallStore.getState().snapshot.level).toBe(0.77);
    unsubscribe();
  });

  it('notifies both channels once when a non-level field changes alongside level', () => {
    mobileVoiceCallStore.setTargetAndSnapshot(TARGET, liveSnapshot(0));
    const mainListener = vi.fn();
    const levelListener = vi.fn();
    const unsubscribeMain = mobileVoiceCallStore.subscribe(mainListener);
    const unsubscribeLevel = mobileVoiceCallStore.subscribeLevel(levelListener);
    mobileVoiceCallStore.setTargetAndSnapshot(TARGET, liveSnapshot(0.5, '帮我看看'));
    expect(mainListener).toHaveBeenCalledTimes(1);
    expect(levelListener).toHaveBeenCalledTimes(1);
    mobileVoiceCallStore.setTargetAndSnapshot(TARGET, liveSnapshot(0.5, '帮我看看'));
    expect(mainListener).toHaveBeenCalledTimes(1);
    expect(levelListener).toHaveBeenCalledTimes(1);
    unsubscribeMain();
    unsubscribeLevel();
  });

  it('notifies general subscribers when a snapshot field outside the current type changes', () => {
    const withExtra = (id: string) => ({ ...liveSnapshot(0.5), question: { id } }) as MobileVoiceCallSnapshot & { question: { id: string } };
    mobileVoiceCallStore.setTargetAndSnapshot(TARGET, withExtra('q1'));
    const mainListener = vi.fn();
    const levelListener = vi.fn();
    const unsubscribeMain = mobileVoiceCallStore.subscribe(mainListener);
    const unsubscribeLevel = mobileVoiceCallStore.subscribeLevel(levelListener);
    mobileVoiceCallStore.setTargetAndSnapshot(TARGET, withExtra('q2'));
    expect(mainListener).toHaveBeenCalledTimes(1);
    expect(levelListener).not.toHaveBeenCalled();
    unsubscribeMain();
    unsubscribeLevel();
  });

  it('resets the level channel back to zero and notifies level subscribers', () => {
    mobileVoiceCallStore.setTargetAndSnapshot(TARGET, liveSnapshot(0.6));
    const levelListener = vi.fn();
    const unsubscribe = mobileVoiceCallStore.subscribeLevel(levelListener);
    mobileVoiceCallStore.reset();
    expect(levelListener).toHaveBeenCalledTimes(1);
    expect(mobileVoiceCallStore.getLevel()).toBe(0);
    unsubscribe();
  });
});

function erroredSnapshot(): MobileVoiceCallSnapshot {
  return {
    ...liveSnapshot(0, '上一段转写'),
    phase: 'error',
    error: 'connection',
  };
}

function makeHost() {
  return {
    start: vi.fn(),
    toggleMute: vi.fn(),
    interrupt: vi.fn(),
    finishUtterance: vi.fn(),
    end: vi.fn(),
    cancelExitCountdown: vi.fn(),
    retry: vi.fn(),
    refreshQuestion: vi.fn(),
  };
}

describe('mobileVoiceCallStore retryCall', () => {
  beforeEach(() => {
    mobileVoiceCallStore.reset();
  });

  it('hands an errored call to the host exactly once, however many times it is asked', () => {
    const host = makeHost();
    mobileVoiceCallStore.setTargetAndSnapshot(TARGET, erroredSnapshot());
    mobileVoiceCallStore.bindHost(host);

    mobileVoiceCallStore.retryCall();
    mobileVoiceCallStore.retryCall();

    expect(host.retry).toHaveBeenCalledTimes(1);
  });

  it('settles an errored call into connecting before the host hears about the retry', () => {
    const host = makeHost();
    const phasesSeenByRetry: string[] = [];
    host.retry.mockImplementation(() => {
      phasesSeenByRetry.push(mobileVoiceCallStore.getState().snapshot.phase);
    });
    const listener = vi.fn();
    mobileVoiceCallStore.setTargetAndSnapshot(TARGET, erroredSnapshot());
    const unsubscribe = mobileVoiceCallStore.subscribe(listener);
    mobileVoiceCallStore.bindHost(host);

    mobileVoiceCallStore.retryCall();

    expect(phasesSeenByRetry).toEqual(['connecting']);
    const { target, snapshot } = mobileVoiceCallStore.getState();
    expect(target).toBe(TARGET);
    expect(snapshot).toMatchObject({
      phase: 'connecting',
      error: null,
      reconnecting: null,
      exitCountdown: null,
    });
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  });

  it('reconnects a paused call the same way', () => {
    const host = makeHost();
    mobileVoiceCallStore.setTargetAndSnapshot(TARGET, {
      ...liveSnapshot(0),
      phase: 'paused',
      exitCountdown: { reason: 'farewell', secondsRemaining: 3 },
    });
    mobileVoiceCallStore.bindHost(host);

    mobileVoiceCallStore.retryCall();

    expect(host.retry).toHaveBeenCalledTimes(1);
    expect(mobileVoiceCallStore.getState().snapshot).toMatchObject({
      phase: 'connecting',
      error: null,
      reconnecting: null,
      exitCountdown: null,
    });
  });

  it.each(['connecting', 'microphone', 'listening', 'thinking', 'preparing', 'speaking'] as const)(
    'does nothing while the call is %s',
    (phase) => {
      const host = makeHost();
      mobileVoiceCallStore.setTargetAndSnapshot(TARGET, { ...liveSnapshot(0), phase });
      const before = mobileVoiceCallStore.getState().snapshot;
      mobileVoiceCallStore.bindHost(host);

      mobileVoiceCallStore.retryCall();

      expect(host.retry).not.toHaveBeenCalled();
      expect(mobileVoiceCallStore.getState().snapshot).toBe(before);
    },
  );

  it('does nothing while the call is idle', () => {
    const host = makeHost();
    mobileVoiceCallStore.bindHost(host);

    mobileVoiceCallStore.retryCall();

    expect(host.retry).not.toHaveBeenCalled();
    expect(mobileVoiceCallStore.getState()).toMatchObject({
      target: null,
      snapshot: { phase: 'idle' },
    });
  });

  it('does nothing when no host is bound, so the call is not left in connecting on its own', () => {
    mobileVoiceCallStore.setTargetAndSnapshot(TARGET, erroredSnapshot());
    const before = mobileVoiceCallStore.getState().snapshot;
    mobileVoiceCallStore.bindHost(null);

    mobileVoiceCallStore.retryCall();

    expect(mobileVoiceCallStore.getState().snapshot).toBe(before);
  });

  it('still ends the call and reaches the host for the other actions once it is connecting', () => {
    const host = makeHost();
    mobileVoiceCallStore.setTargetAndSnapshot(TARGET, erroredSnapshot());
    mobileVoiceCallStore.bindHost(host);
    mobileVoiceCallStore.retryCall();
    mobileVoiceCallStore.cancelExitCountdown();
    mobileVoiceCallStore.toggleMute();
    mobileVoiceCallStore.interrupt();
    mobileVoiceCallStore.finishUtterance();
    mobileVoiceCallStore.endCall();

    expect(host.cancelExitCountdown).toHaveBeenCalledTimes(1);
    expect(host.toggleMute).toHaveBeenCalledTimes(1);
    expect(host.interrupt).toHaveBeenCalledTimes(1);
    expect(host.finishUtterance).toHaveBeenCalledTimes(1);
    expect(host.end).toHaveBeenCalledTimes(1);
  });
});
