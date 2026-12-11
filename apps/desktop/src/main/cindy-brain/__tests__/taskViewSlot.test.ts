import { describe, expect, it, vi } from 'vitest';

import type { InstalledGhost } from '../../../shared/ghost';
import type { PluginViewUsageActivation } from '../../../shared/pluginUsage';
import { broadcastTaskViewOpen, GhostTaskViewSlot, type TaskViewSlotDeps } from '../taskViewSlot';
import { GhostErrandSlot } from '../errandSlot';

function taskGhost(options: { taskView?: boolean; enabled?: boolean; instanceKey?: string } = {}): InstalledGhost {
  return {
    manifest: {
      schemaVersion: 3,
      id: 'sim',
      name: 'Simulator',
      version: '1.0.0',
      kind: 'chip',
      entry: 'main.js',
      ...(options.taskView !== false ? { taskView: { html: 'task.html' } } : {}),
    },
    dir: '/fake/sim',
    enabled: options.enabled ?? true,
    ...(options.instanceKey ? { instanceKey: options.instanceKey } : {}),
  } as InstalledGhost;
}

function makeSlot(overrides: Partial<TaskViewSlotDeps> = {}) {
  const pushes: unknown[] = [];
  const deps: TaskViewSlotDeps = {
    getGhost: () => taskGhost(),
    broadcast: vi.fn((payload) => {
      pushes.push(payload);
      return true;
    }),
    focusedSessionId: () => 'focused-session',
    consumeUserGesture: () => true,
    ...overrides,
  };
  return { slot: new GhostTaskViewSlot(deps), pushes };
}

describe('taskViewSlot', () => {
  it('hands metering to actual task activation and marks a validated gesture separately from an unspecified source', () => {
    const usageActivation: NonNullable<TaskViewSlotDeps['usageActivation']> = (_ghost, instanceId, source) => ({
      eventId: 'host-event', instanceId, kind: 'task-view', source,
      owner: { dataOwnerId: 'owner', ownerGeneration: 1 }, revision: 'revision',
    });
    const { slot, pushes } = makeSlot({ usageActivation });
    slot.setRevealSession(vi.fn());
    expect(slot.handleRequest('sim', { peek: true, focus: true }).ok).toBe(true);
    expect(slot.handleRequest('sim', {}).ok).toBe(true);
    expect(slot.handleRequest('sim', { focus: true }).ok).toBe(true);
    expect((pushes as { usageActivation: PluginViewUsageActivation }[]).map(push => push.usageActivation.source))
      .toEqual(['unspecified', 'user']);
  });
  it('requires a fresh, one-shot host gesture for the requesting plugin instance', () => {
    let now = 0;
    const gestures = new GhostErrandSlot({ getGhost: () => taskGhost(), now: () => now });
    const consumeUserGesture = vi.fn((id: string) => gestures.consumeUserGesture(id));
    const { slot, pushes } = makeSlot({ consumeUserGesture });
    const reveal = vi.fn();
    slot.setRevealSession(reveal);
    const denied = { ok: false, errorCode: 'PERMISSION_DENIED' };
    expect(slot.handleRequest('sim', { focus: true })).toMatchObject(denied);
    gestures.noteUserGesture('other');
    expect(slot.handleRequest('sim', { focus: true })).toMatchObject(denied);
    gestures.noteUserGesture('sim');
    now = 3_000;
    expect(slot.handleRequest('sim', { focus: true })).toMatchObject(denied);
    expect(pushes).toEqual([]);
    expect(reveal).not.toHaveBeenCalled();
    gestures.noteUserGesture('sim');
    const consumed = consumeUserGesture.mock.calls.length;
    slot.handleRequest('sim', { peek: true, focus: true });
    slot.handleRequest('sim', { focus: false });
    expect(consumeUserGesture).toHaveBeenCalledTimes(consumed);
    expect(slot.handleRequest('sim', { focus: true })).toMatchObject({ ok: true, focusRequested: true });
    expect(slot.handleRequest('sim', { focus: true })).toMatchObject(denied);
    expect(reveal).toHaveBeenCalledExactlyOnceWith('focused-session');
  });

  it('focus explicitly reveals the same task, while old requests and peek remain passive', () => {
    const { slot, pushes } = makeSlot();
    const reveal = vi.fn();
    expect(slot.handleRequest('sim', { sessionId: 'task-1', focus: true })).toMatchObject({
      ok: false,
      errorCode: 'HOST_NOT_READY',
    });
    slot.setRevealSession(reveal);
    for (const request of [{}, { focus: false }, { peek: true, focus: true }])
      slot.handleRequest('sim', request);
    expect(reveal).not.toHaveBeenCalled();
    expect(slot.handleRequest('sim', { sessionId: 'task-1', focus: true })).toEqual({
      ok: true,
      sessionId: 'task-1',
      focusRequested: true,
    });
    expect(reveal).toHaveBeenCalledExactlyOnceWith('task-1');
    expect(pushes.at(-1)).toEqual({ instanceId: 'sim', sessionId: 'task-1', focus: true });
    expect(slot.handleRequest('sim', { focus: 'true' })).toMatchObject({
      ok: false,
      errorCode: 'INVALID_REQUEST',
    });
    const failed = makeSlot({ broadcast: () => false }).slot;
    const failedReveal = vi.fn();
    failed.setRevealSession(failedReveal);
    expect(failed.handleRequest('sim', { focus: true })).toMatchObject({
      ok: false,
      errorCode: 'HOST_NOT_READY',
    });
    expect(failedReveal).not.toHaveBeenCalled();
  });

  it.each(['absent', 'loading', 'destroyed-contents', 'crashed', 'closed', 'send-failed', 'ready'] as const)(
    'only reports delivery when a main renderer can consume it: %s',
    (state) => {
      const window = (url: string, main = false) => ({
        isDestroyed: () => main && state === 'closed',
        webContents: {
          getURL: () => url,
          isDestroyed: () => main && state === 'destroyed-contents',
          isLoadingMainFrame: () => main && state === 'loading',
          isCrashed: () => main && state === 'crashed',
        },
      });
      const auxiliary = [
        window('cindy-ghost://sim/__boot__'),
        window('file:///app/index.html?secondaryWindow=1#/cc-agent'),
        window('file:///app/index.html?sidebarWindow=1#/sidebar-window'),
        window('file:///app/index.html?view=voice-input-overlay'),
        window('about:blank'),
      ];
      const main = window('file:///app/index.html#/cc-agent', true);
      const windows = state === 'absent' ? auxiliary : [...auxiliary, main];
      const sent = vi.fn(() => {
        if (state === 'send-failed') throw new Error('window closed during delivery');
      });
      const { slot } = makeSlot({
        broadcast: (payload) => broadcastTaskViewOpen(
          windows as Parameters<typeof broadcastTaskViewOpen>[0], payload, sent,
        ),
      });
      expect(slot.handleRequest('sim', {})).toMatchObject(
        state === 'ready' ? { ok: true, sessionId: 'focused-session' } : { ok: false, errorCode: 'HOST_NOT_READY' },
      );
      expect(sent.mock.calls).toEqual(state === 'ready' || state === 'send-failed'
        ? [[main, { instanceId: 'sim', sessionId: 'focused-session' }]] : []);
    },
  );

  it('opens in the requested task, or the focused task, and reports where it landed', () => {
    const { slot, pushes } = makeSlot();
    expect(slot.handleRequest('sim', { type: 'task-view-request', sessionId: 'task-1' })).toEqual({ ok: true, sessionId: 'task-1' });
    expect(slot.handleRequest('sim', { type: 'task-view-request' })).toEqual({ ok: true, sessionId: 'focused-session' });
    expect(pushes).toEqual([
      { instanceId: 'sim', sessionId: 'task-1' },
      { instanceId: 'sim', sessionId: 'focused-session' },
    ]);
  });

  it('addresses the exact plugin instance, so a namespaced copy opens its own page', () => {
    const { slot, pushes } = makeSlot({ getGhost: () => taskGhost({ instanceKey: '_ns__acme__sim' }) });
    expect(slot.handleRequest('_ns__acme__sim', {}).ok).toBe(true);
    expect(pushes).toEqual([{ instanceId: '_ns__acme__sim', sessionId: 'focused-session' }]);
  });

  it('peek reports where a task page would open without opening one', () => {
    const { slot, pushes } = makeSlot();
    expect(slot.handleRequest('sim', { peek: true })).toEqual({ ok: true, sessionId: 'focused-session' });
    expect(makeSlot({ focusedSessionId: () => null }).slot.handleRequest('sim', { peek: true })).toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
    expect(slot.handleRequest('sim', { peek: 'yes' })).toMatchObject({ ok: false, errorCode: 'INVALID_REQUEST' });
    expect(makeSlot({ getGhost: () => taskGhost({ taskView: false }) }).slot.handleRequest('sim', { peek: true })).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(pushes).toEqual([]);
  });

  it('refuses plugins without a task page, malformed task ids, and having nowhere to land', () => {
    expect(makeSlot({ getGhost: () => taskGhost({ taskView: false }) }).slot.handleRequest('sim', {})).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(makeSlot({ getGhost: () => taskGhost({ enabled: false }) }).slot.handleRequest('sim', {})).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
    expect(makeSlot().slot.handleRequest('sim', { sessionId: '../x' })).toMatchObject({ ok: false, errorCode: 'INVALID_REQUEST' });
    expect(makeSlot({ focusedSessionId: () => null }).slot.handleRequest('sim', {})).toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
    expect(makeSlot({ broadcast: () => false }).slot.handleRequest('sim', {})).toMatchObject({ ok: false, errorCode: 'HOST_NOT_READY' });
  });
});
