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
