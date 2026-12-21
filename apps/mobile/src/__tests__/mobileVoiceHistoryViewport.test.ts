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

it('allows minimize while a viewport lease is active and requires a fresh measure after reopening the same run', () => {
  const onAction = vi.fn();
  const input = { sessionId: 'run-a', tapMode: true, historyScope: owner, minimizeSupported: true, limitSeconds: 180, startedAt: 123, strings, onAction };
  expect(voice.presentMobileVoiceOverlay(input)).toBe(true);
  const old = voice.registerMobileVoiceHistoryViewport(owner, 'run-a')!;
  const previous = old.beginMeasure()!;
  old.publish(previous, viewport);
  voice.chooseMobileVoiceOverlayAction('run-a', 'minimize');
  expect(onAction).toHaveBeenCalledExactlyOnceWith('minimize');
  expect(voice.getMobileVoiceOverlaySnapshot()).toBeNull();
  expect(voice.readMobileVoiceHistoryViewport('run-a')).toBeNull();
  expect(voice.presentMobileVoiceOverlay(input)).toBe(true);
  old.publish(previous, viewport);
  expect(voice.readMobileVoiceHistoryViewport('run-a')).toBeNull();
  const fresh = voice.registerMobileVoiceHistoryViewport(owner, 'run-a')!;
  const resized = { ...viewport, windowHeight: 570 };
  fresh.publish(fresh.beginMeasure()!, resized);
  old.release();
  expect(voice.readMobileVoiceHistoryViewport('run-a')).toEqual(resized);
  expect(voice.getMobileVoiceOverlaySnapshot()?.startedAt).toBe(123);
});

it('does not let hold-to-talk use the minimize action', () => {
  const onAction = vi.fn();
  voice.presentMobileVoiceOverlay({ sessionId: 'hold', tapMode: false, minimizeSupported: true, historyScope: owner, limitSeconds: 180, strings, onAction });
  voice.chooseMobileVoiceOverlayAction('hold', 'minimize');
  expect(onAction).not.toHaveBeenCalled();
  expect(voice.getMobileVoiceOverlaySnapshot()?.sessionId).toBe('hold');
});

it('reserves the part of the history pane covered by the measured tap controls', () => {
  voice.presentMobileVoiceOverlay({ sessionId: 'run-a', tapMode: true, historyScope: owner, limitSeconds: 180, strings, onAction: vi.fn() });
  const lease = voice.registerMobileVoiceHistoryViewport(owner, 'run-a')!;
  lease.publish(lease.beginMeasure()!, viewport);
  const controls = { frame: { x: 0, y: 24, width: 840, height: 640 }, windowWidth: 840, windowHeight: 640, height: 216 };
  expect(voice.getMobileVoiceHistoryBottomInset?.(owner, 840, 640) ?? 0).toBe(0);
  voice.setMobileVoiceHistoryControls?.(owner, 'run-a', controls);
  expect(voice.getMobileVoiceHistoryBottomInset?.(owner, 840, 640) ?? 0).toBe(216);
  voice.setMobileVoiceHistoryControls?.(owner, 'run-a', { ...controls, height: 276 });
  expect(voice.getMobileVoiceHistoryBottomInset?.(owner, 840, 640) ?? 0).toBe(276);
  expect(voice.getMobileVoiceHistoryBottomInset?.(other, 840, 640) ?? 0).toBe(0);
  expect(voice.getMobileVoiceHistoryBottomInset?.(owner, 640, 840) ?? 0).toBe(0);
  voice.dismissMobileVoiceOverlay('run-a');
  expect(voice.getMobileVoiceHistoryBottomInset?.(owner, 840, 640) ?? 0).toBe(0);
});

it('rejects stale measurements after a pane change or an earlier tap recording', () => {
  const controls = { frame: { x: 0, y: 24, width: 840, height: 640 }, windowWidth: 840, windowHeight: 640, height: 216 };
  voice.presentMobileVoiceOverlay({ sessionId: 'run-a', tapMode: true, historyScope: owner, limitSeconds: 180, strings, onAction: vi.fn() });
  const lease = voice.registerMobileVoiceHistoryViewport(owner, 'run-a')!;
  lease.publish(lease.beginMeasure()!, viewport);
  voice.setMobileVoiceHistoryControls?.(owner, 'run-a', controls);
  expect(voice.getMobileVoiceHistoryBottomInset?.(owner, 840, 640) ?? 0).toBe(216);
  lease.publish(lease.beginMeasure()!, { ...viewport, frame: { ...viewport.frame, height: 350 } });
  expect(voice.getMobileVoiceHistoryBottomInset?.(owner, 840, 640) ?? 0).toBe(0);
  voice.dismissMobileVoiceOverlay('run-a');
  voice.presentMobileVoiceOverlay({ sessionId: 'run-b', tapMode: true, historyScope: other, limitSeconds: 180, strings, onAction: vi.fn() });
  const otherLease = voice.registerMobileVoiceHistoryViewport(other, 'run-b')!;
  otherLease.publish(otherLease.beginMeasure()!, viewport);
  voice.setMobileVoiceHistoryControls?.(owner, 'run-a', controls);
  expect(voice.getMobileVoiceHistoryBottomInset?.(other, 840, 640) ?? 0).toBe(0);
  voice.setMobileVoiceHistoryControls?.(other, 'run-b', controls);
  expect(voice.getMobileVoiceHistoryBottomInset?.(other, 840, 640) ?? 0).toBe(216);
});
