import { afterEach, expect, it, vi } from 'vitest';

import * as voice from '../session/mobileVoiceOverlayStore';
import { voiceHistoryTouchShields } from '../session/voiceHistoryTouchShields';

const owner = { token: Symbol() };
const other = { token: Symbol() };
const strings = {
  releaseToSend: '', releaseToCancel: '', releaseToEdit: '', secondsLeft: '',
  tapToSend: '', tapLimitReached: '', cancel: '', edit: '', send: '', listening: '', preparing: '',
};
const viewport = {
  frame: { x: 320, y: 24, width: 520, height: 640 },
  topInset: 70, bottomInset: 80, windowWidth: 840, windowHeight: 640,
};

afterEach(() => voice.dismissMobileVoiceOverlay());

it('binds the measured viewport to one tap recording and rejects stale measurements', () => {
  voice.presentMobileVoiceOverlay({ sessionId: 'run-a', tapMode: true, historyScope: owner, limitSeconds: 180, strings, onAction: vi.fn() });
  expect(voice.registerMobileVoiceHistoryViewport?.(other, 'run-a') ?? null).toBeNull();
  const lease = voice.registerMobileVoiceHistoryViewport?.(owner, 'run-a') ?? null;
  expect(lease).not.toBeNull();
  const older = lease!.beginMeasure()!;
  const current = lease!.beginMeasure()!;
  lease!.publish(older, viewport);
  expect(voice.readMobileVoiceHistoryViewport('run-a')).toBeNull();
  lease!.publish(current, viewport);
  expect(voice.readMobileVoiceHistoryViewport('run-a')).toEqual(viewport);
  voice.updateMobileVoiceOverlay('run-a', { settled: 'fixture', pending: '', level: 0.2, phase: 'listening' });
  expect(voice.getMobileVoiceHistoryRun(owner)).toBe('run-a');
  voice.chooseMobileVoiceOverlayAction('run-a', 'send');
  expect(voice.readMobileVoiceHistoryViewport('run-a')).toBeNull();
});

it('ignores a late callback or cleanup after another focused viewport has taken over', () => {
  voice.presentMobileVoiceOverlay({ sessionId: 'run-a', tapMode: true, historyScope: owner, limitSeconds: 180, strings, onAction: vi.fn() });
  const old = voice.registerMobileVoiceHistoryViewport?.(owner, 'run-a') ?? null;
  expect(old).not.toBeNull();
  const oldVersion = old!.beginMeasure()!;
  voice.dismissMobileVoiceOverlay('run-a');
  voice.presentMobileVoiceOverlay({ sessionId: 'run-b', tapMode: true, historyScope: other, limitSeconds: 180, strings, onAction: vi.fn() });
  const next = voice.registerMobileVoiceHistoryViewport(other, 'run-b')!;
  const nextVersion = next.beginMeasure()!;
  next.publish(nextVersion, viewport);
  old!.publish(oldVersion, { ...viewport, topInset: 0 });
  old!.release();
  expect(voice.readMobileVoiceHistoryViewport('run-b')).toEqual(viewport);
});

it('does not register a hold gesture or a new-task overlay with no history owner', () => {
  voice.presentMobileVoiceOverlay({ sessionId: 'hold', tapMode: false, historyScope: owner, limitSeconds: 180, strings, onAction: vi.fn() });
  expect(voice.registerMobileVoiceHistoryViewport?.(owner, 'hold') ?? null).toBeNull();
  voice.dismissMobileVoiceOverlay('hold');
  voice.presentMobileVoiceOverlay({ sessionId: 'new', tapMode: true, limitSeconds: 180, strings, onAction: vi.fn() });
  expect(voice.registerMobileVoiceHistoryViewport?.(owner, 'new') ?? null).toBeNull();
});

it('blocks the other pane, top chrome and controls without exposing a stale rotation frame', () => {
  const root = { x: 0, y: 24, width: 840, height: 640 };
  const shields = [
    { x: 0, y: 0, width: 840, height: 70 },
    { x: 0, y: 424, width: 840, height: 216 },
    { x: 0, y: 70, width: 320, height: 354 },
  ];
  expect(voiceHistoryTouchShields(root, viewport, 840, 640, 216)).toEqual(shields);
  expect(voiceHistoryTouchShields(root, viewport, 840.5, 640.25, 216)).toEqual(shields);
  expect(voiceHistoryTouchShields(root, viewport, 640, 840, 216)).toBeNull();
  expect(voiceHistoryTouchShields(root, viewport, 840, 640, 276)?.[1]).toMatchObject({ y: 364, height: 276 });
  expect(voiceHistoryTouchShields(root, viewport, 840, 640, 600)).toBeNull();
});
