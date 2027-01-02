import { beforeEach, expect, it, vi } from 'vitest';
import type { VoiceCallStatus } from '../../../shared/voiceConversation.js';
import { VoiceCallCoordinator } from '../callCoordinator.js';

const HOST = 1;
const OTHER = 2;
const status = (open = true): VoiceCallStatus => ({
  open,
  bot: { id: 'bot', name: 'Partner' },
  sessionId: 'session',
  callId: 'call',
  state: {
    phase: 'listening',
    transcript: '',
    unsent: '',
    level: 0,
    error: null,
    muted: false,
    microphonePending: false,
    microphoneError: false,
    speakerFiltered: false,
    exitCountdown: null,
  },
  loading: false,
  blocked: false,
  configurationError: false,
  questionPending: false,
  questionElsewhere: false,
});

const send = vi.fn();
let leaseHeld = false;
const onActiveChange = vi.fn();
const onWakeWordBlockedChange = vi.fn();
let coordinator: VoiceCallCoordinator;
beforeEach(() => {
  vi.clearAllMocks();
  leaseHeld = false;
  coordinator = new VoiceCallCoordinator();
  coordinator.configure({
    hostSender: () => HOST,
    send,
    onActiveChange,
    onWakeWordBlockedChange,
    leaseHeld: () => leaseHeld,
  });
  coordinator.publish(HOST, { ready: true });
});

it('keeps the live call when another window tries to start a second one', () => {
  const start = { type: 'start', sessionId: 'other', bot: { id: 'b2', name: 'Second' } } as const;
  expect(coordinator.command(start)).toBe(true);
  coordinator.publish(HOST, { status: status() });
  send.mockClear();
  expect(coordinator.command(start)).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(coordinator.command({ type: 'mute', sessionId: 'session' })).toBe(true);
  expect(send).toHaveBeenCalledWith(HOST, 'voice-conversation:call-command', {
    type: 'mute',
    sessionId: 'session',
  });
});

it('holds the line from an accepted start through the host bringing the call up', () => {
  vi.useFakeTimers();
  const start = (id: string) =>
    ({ type: 'start', sessionId: id, bot: { id: `b-${id}`, name: id } }) as const;
  expect(coordinator.command(start('first'))).toBe(true);
  expect(coordinator.command(start('second'))).toBe(false);
  coordinator.publish(HOST, { status: status(false) });
  vi.advanceTimersByTime(60_000);
  expect(coordinator.command(start('third'))).toBe(false);
  coordinator.publish(HOST, { level: 0.2 });
  expect(coordinator.command(start('fourth'))).toBe(false);
  coordinator.publish(HOST, { status: status(true) });
  expect(coordinator.command(start('fifth'))).toBe(false);
  coordinator.publish(HOST, { status: status(false) });
  expect(coordinator.command(start('sixth'))).toBe(true);
  coordinator.publish(HOST, { status: null });
  expect(coordinator.command(start('seventh'))).toBe(true);
  vi.useRealTimers();
});

it('refuses a start while the closing call still holds the voice lease', () => {
  const start = { type: 'start', sessionId: 's', bot: { id: 'b', name: 'B' } } as const;
  coordinator.publish(HOST, { status: status(true) });
  coordinator.publish(HOST, { status: status(false) });
  leaseHeld = true;
  expect(coordinator.command(start)).toBe(false);
  leaseHeld = false;
  expect(coordinator.command(start)).toBe(true);
});

it('releases a start the host never reacted to, but not one it acknowledged', () => {
  vi.useFakeTimers();
  const start = { type: 'start', sessionId: 's', bot: { id: 'b', name: 'B' } } as const;
  expect(coordinator.command(start)).toBe(true);
  vi.advanceTimersByTime(10_000);
  expect(coordinator.command(start)).toBe(true);
  vi.useRealTimers();
});

it('refuses a start until the host listens and again after it is gone', () => {
  const start = { type: 'start', sessionId: 's', bot: { id: 'b', name: 'B' } } as const;
  const fresh = new VoiceCallCoordinator();
  fresh.configure({ hostSender: () => HOST, send, onActiveChange, leaseHeld: () => leaseHeld });
  expect(fresh.command(start)).toBe(false);
  expect(send).not.toHaveBeenCalled();
  fresh.publish(HOST, { ready: true });
  expect(fresh.command(start)).toBe(true);
  fresh.windowGone(HOST);
  expect(fresh.command(start)).toBe(false);
});

it('accepts status only from the main window and shows it only to windows that asked', () => {
  coordinator.publish(OTHER, { status: status() });
  expect(coordinator.subscribe(OTHER)).toBeNull();
  coordinator.subscribe(HOST);
  expect(send.mock.calls).toEqual([
    [OTHER, 'voice-conversation:call-status-changed', { status: null }],
  ]);
  send.mockClear();
  coordinator.publish(HOST, { status: status() });
  expect(send.mock.calls.map(([target]) => target)).toEqual([OTHER]);
  coordinator.publish(HOST, { level: 0.5 });
  expect(send).toHaveBeenLastCalledWith(OTHER, 'voice-conversation:call-status-changed', {
    level: 0.5,
  });
  const lateWindow = coordinator.subscribe(3);
  expect(lateWindow?.state.level).toBe(0.5);
  expect(send).toHaveBeenLastCalledWith(3, 'voice-conversation:call-status-changed', {
    status: lateWindow,
  });
  coordinator.subscribe(OTHER);
  expect(send).toHaveBeenLastCalledWith(OTHER, 'voice-conversation:call-status-changed', {
    status: lateWindow,
  });
});

it('clears a call whose main window is gone but not when another window closes', () => {
  coordinator.subscribe(OTHER);
  coordinator.subscribe(3);
  coordinator.publish(HOST, { status: status() });
  expect(onActiveChange).toHaveBeenLastCalledWith(true);
  coordinator.windowGone(3);
  expect(onActiveChange).toHaveBeenCalledTimes(1);
  coordinator.configure({
    hostSender: () => null,
    send,
    onActiveChange,
    leaseHeld: () => leaseHeld,
  });
  coordinator.windowGone(HOST);
  expect(onActiveChange).toHaveBeenLastCalledWith(false);
  expect(send).toHaveBeenLastCalledWith(OTHER, 'voice-conversation:call-status-changed', {
    status: null,
  });
});

it('keeps wake word listening during a sleeping call and pauses it again after waking', () => {
  coordinator.publish(HOST, { status: status() });
  expect(onWakeWordBlockedChange).toHaveBeenLastCalledWith(true);
  coordinator.publish(HOST, {
    status: { ...status(), state: { ...status().state, phase: 'sleeping' } },
  });
  expect(onWakeWordBlockedChange).toHaveBeenLastCalledWith(false);
  coordinator.publish(HOST, { status: status() });
  expect(onWakeWordBlockedChange).toHaveBeenLastCalledWith(true);
  coordinator.publish(HOST, { status: null });
  expect(onWakeWordBlockedChange).toHaveBeenLastCalledWith(false);
});

it('restores wake capture for an ended error while keeping the panel and retry available', () => {
  const failed: VoiceCallStatus = {
    ...status(), callId: null, state: { ...status().state, phase: 'error', error: 'quota' },
  };
  coordinator.publish(HOST, { status: status() });
  coordinator.publish(HOST, { status: { ...failed, callId: 'ending' } });
  coordinator.publish(HOST, { status: { ...failed, blocked: true } });
  coordinator.publish(HOST, { status: { ...failed, state: { ...failed.state, unsent: 'draft' } } });
  coordinator.publish(HOST, { status: { ...failed, state: { ...failed.state, questionDraft: 'draft' } } });
  coordinator.publish(HOST, { status: { ...failed, loading: true } });
  expect(onWakeWordBlockedChange.mock.calls).toEqual([[true]]);
  coordinator.publish(HOST, { status: failed });
  expect(onWakeWordBlockedChange.mock.calls).toEqual([[true], [false]]);
  expect(coordinator.subscribe(HOST)).toEqual(failed);
  expect(onActiveChange.mock.calls).toEqual([[true]]);
  coordinator.publish(HOST, { status: { ...failed, loading: true } });
  expect(onWakeWordBlockedChange).toHaveBeenLastCalledWith(true);
});

it('rechecks the current call when its lease releases after the error was published', () => {
  leaseHeld = true;
  coordinator.publish(HOST, {
    status: { ...status(), callId: null, state: { ...status().state, phase: 'error', error: 'connection' } },
  });
  expect(onWakeWordBlockedChange.mock.calls).toEqual([[true]]);
  leaseHeld = false;
  coordinator.refreshWakeWordBlock();
  expect(onWakeWordBlockedChange.mock.calls).toEqual([[true], [false]]);
  coordinator.publish(HOST, { status: status() });
  coordinator.refreshWakeWordBlock();
  expect(onWakeWordBlockedChange.mock.calls).toEqual([[true], [false], [true]]);
});
