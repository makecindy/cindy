import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __testing,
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
  tapToSend: 'Tap send',
  cancel: 'Cancel',
  edit: 'Edit',
  send: 'Send',
  listening: 'Listening',
  preparing: 'Preparing',
};

function present(onAction = vi.fn()): ReturnType<typeof vi.fn> {
  expect(presentMobileVoiceOverlay({ sessionId, tapMode: true, strings, onAction })).toBe(true);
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
