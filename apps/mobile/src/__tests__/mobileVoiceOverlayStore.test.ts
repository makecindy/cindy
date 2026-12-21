import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __testing,
  chooseMobileVoiceOverlayAction,
  getMobileVoiceOverlaySnapshot,
  presentMobileVoiceOverlay,
  subscribeMobileVoiceOverlay,
  updateMobileVoiceOverlay,
} from '@/session/mobileVoiceOverlayStore';

const sessionId = 'store-bailout';

const strings = {
  releaseToSend: 'Release to send',
  releaseToCancel: 'Release to cancel',
  releaseToEdit: 'Release to edit',
  secondsLeft: '{count}s left',
  tapToSend: 'Tap send',
  tapLimitReached: '{count}s limit reached',
  cancel: 'Cancel',
  edit: 'Edit',
  send: 'Send',
  listening: 'Listening',
  preparing: 'Preparing',
};

function present(onAction = vi.fn()): ReturnType<typeof vi.fn> {
  expect(presentMobileVoiceOverlay({ sessionId, tapMode: true, limitSeconds: 180, strings, onAction })).toBe(true);
  return onAction;
}

beforeEach(() => {
  __testing.reset();
});

afterEach(() => {
  __testing.reset();
});

describe('mobileVoiceOverlayStore stable snapshot', () => {
  it('ignores twenty identical updates without emitting or rebuilding the snapshot', () => {
    present();
    const before = getMobileVoiceOverlaySnapshot();
    const listener = vi.fn();
    const unsubscribe = subscribeMobileVoiceOverlay(listener);
    for (let index = 0; index < 20; index += 1) {
      updateMobileVoiceOverlay(sessionId, { settled: '', pending: '', level: 0, phase: 'preparing' });
    }
    unsubscribe();
    expect(listener).not.toHaveBeenCalled();
    expect(getMobileVoiceOverlaySnapshot()).toBe(before);
  });

  it('emits once with a new snapshot when the level changes', () => {
    present();
    const before = getMobileVoiceOverlaySnapshot();
    const listener = vi.fn();
    const unsubscribe = subscribeMobileVoiceOverlay(listener);
    updateMobileVoiceOverlay(sessionId, { settled: '', pending: '', level: 0.5, phase: 'preparing' });
    unsubscribe();
    expect(listener).toHaveBeenCalledTimes(1);
    const after = getMobileVoiceOverlaySnapshot();
    expect(after).not.toBe(before);
    expect(after?.level).toBe(0.5);
  });

  it('emits once with a new snapshot when the pending text changes', () => {
    present();
    const before = getMobileVoiceOverlaySnapshot();
    const listener = vi.fn();
    const unsubscribe = subscribeMobileVoiceOverlay(listener);
    updateMobileVoiceOverlay(sessionId, { settled: '', pending: 'wor', level: 0, phase: 'preparing' });
    unsubscribe();
    expect(listener).toHaveBeenCalledTimes(1);
    const after = getMobileVoiceOverlaySnapshot();
    expect(after).not.toBe(before);
    expect(after?.pending).toBe('wor');
  });

  it('emits once with a new snapshot when the phase changes', () => {
    present();
    const before = getMobileVoiceOverlaySnapshot();
    const listener = vi.fn();
    const unsubscribe = subscribeMobileVoiceOverlay(listener);
    updateMobileVoiceOverlay(sessionId, { settled: '', pending: '', level: 0, phase: 'listening' });
    unsubscribe();
    expect(listener).toHaveBeenCalledTimes(1);
    const after = getMobileVoiceOverlaySnapshot();
    expect(after).not.toBe(before);
    expect(after?.phase).toBe('listening');
  });

  it('emits once when the held limit flips and keeps held pushes silent', () => {
    const onAction = present();
    const before = getMobileVoiceOverlaySnapshot();
    const listener = vi.fn();
    const unsubscribe = subscribeMobileVoiceOverlay(listener);
    chooseMobileVoiceOverlayAction(sessionId, 'limitReached');
    expect(listener).toHaveBeenCalledTimes(1);
    expect(onAction).toHaveBeenCalledTimes(1);
    const held = getMobileVoiceOverlaySnapshot();
    expect(held).not.toBe(before);
    expect(held?.held).toBe(true);
    updateMobileVoiceOverlay(sessionId, { settled: '', pending: '', level: 0.75, phase: 'listening' });
    expect(listener).toHaveBeenCalledTimes(2);
    const listening = getMobileVoiceOverlaySnapshot();
    expect(listening).not.toBe(held);
    expect(listening?.phase).toBe('listening');
    expect(listening?.level).toBe(0);
    listener.mockClear();
    updateMobileVoiceOverlay(sessionId, { settled: '', pending: '', level: 0.9, phase: 'listening' });
    expect(listener).not.toHaveBeenCalled();
    expect(getMobileVoiceOverlaySnapshot()).toBe(listening);
    unsubscribe();
  });

  it('ignores an update whose level normalises onto the current value', () => {
    present();
    const before = getMobileVoiceOverlaySnapshot();
    const listener = vi.fn();
    const unsubscribe = subscribeMobileVoiceOverlay(listener);
    updateMobileVoiceOverlay(sessionId, { settled: '', pending: '', level: Number.NaN, phase: 'preparing' });
    unsubscribe();
    expect(listener).not.toHaveBeenCalled();
    expect(getMobileVoiceOverlaySnapshot()).toBe(before);
  });

  it('ignores updates for a different session', () => {
    present();
    const before = getMobileVoiceOverlaySnapshot();
    const listener = vi.fn();
    const unsubscribe = subscribeMobileVoiceOverlay(listener);
    updateMobileVoiceOverlay('other-run', { settled: 'done', pending: 'partial', level: 1, phase: 'finishing' });
    unsubscribe();
    expect(listener).not.toHaveBeenCalled();
    expect(getMobileVoiceOverlaySnapshot()).toBe(before);
  });
});
