import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentIslandSessionActivity } from '../../shared/agentIsland';
import { SessionActivityRelay } from '../../main/agent-island/sessionActivityRelay';

import {
  applyRemoteSessionActivity,
  clearRemoteSessionActivity,
  dropStaleRemoteTerminalActivity,
  getRemoteLiveGeneration,
  getRemoteRunningActivityAtByRow,
  getRemoteSessionActivity,
  isRemoteSessionActivityActive,
  removeRemoteSessionActivityEntry,
  removeRemoteSessionActivityForDevice,
  remoteLiveGenerationStatsForTests,
} from '../features/device-link/remoteSessionActivityStore';

describe('remoteSessionActivityStore', () => {
  beforeEach(() => clearRemoteSessionActivity());

  it('keeps active phases and unread terminal phases, drops read terminals', () => {
    applyRemoteSessionActivity('dev-1', {
      sessionId: 's1',
      phase: 'running',
      compactDetail: 'run tests',
    });
    expect(getRemoteSessionActivity('s1', 'dev-1')).toMatchObject({
      phase: 'running',
      attention: false,
    });

    applyRemoteSessionActivity('dev-1', {
      sessionId: 's1',
      phase: 'needs-interaction',
      compactDetail: '',
      interactionKind: 'ask_user_question',
      attention: true,
    });
    expect(getRemoteSessionActivity('s1', 'dev-1')).toMatchObject({
      phase: 'needs-interaction',
      interactionKind: 'ask_user_question',
    });

    applyRemoteSessionActivity('dev-1', {
      sessionId: 's1',
      phase: 'completed',
      compactDetail: '',
      attention: true,
    });
    expect(getRemoteSessionActivity('s1', 'dev-1')).toMatchObject({
      phase: 'completed',
      attention: true,
    });

    applyRemoteSessionActivity('dev-1', {
      sessionId: 's1',
      phase: 'error',
      compactDetail: '',
      attention: true,
    });
    expect(getRemoteSessionActivity('s1', 'dev-1')).toMatchObject({
      phase: 'error',
      attention: true,
    });

    applyRemoteSessionActivity('dev-1', {
      sessionId: 's1',
      phase: 'completed',
      compactDetail: '',
      attention: false,
    });
    expect(getRemoteSessionActivity('s1', 'dev-1')).toBeUndefined();
  });

  it('classifies only in-flight phases as active turns', () => {
    expect(
      isRemoteSessionActivityActive({
        sessionId: 's1',
        phase: 'running',
        compactDetail: '',
        attention: false,
      }),
    ).toBe(true);
    expect(
      isRemoteSessionActivityActive({
        sessionId: 's1',
        phase: 'needs-interaction',
        compactDetail: '',
        attention: true,
      }),
    ).toBe(true);
    expect(
      isRemoteSessionActivityActive({
        sessionId: 's1',
        phase: 'completed',
        compactDetail: '',
        attention: true,
      }),
    ).toBe(false);
    expect(
      isRemoteSessionActivityActive({
        sessionId: 's1',
        phase: 'error',
        compactDetail: '',
        attention: true,
      }),
    ).toBe(false);
    expect(isRemoteSessionActivityActive(undefined)).toBe(false);
  });

  it('ignores malformed payloads', () => {
    applyRemoteSessionActivity('dev-1', null);
    applyRemoteSessionActivity('dev-1', { phase: 'running' });
    applyRemoteSessionActivity('dev-1', { sessionId: 's1', phase: 'nope' });
    expect(getRemoteSessionActivity('s1', 'dev-1')).toBeUndefined();
  });

  it('sweeps entries per device and per session', () => {
    applyRemoteSessionActivity('dev-1', { sessionId: 's1', phase: 'running', compactDetail: '' });
    applyRemoteSessionActivity('dev-2', { sessionId: 's2', phase: 'running', compactDetail: '' });

    removeRemoteSessionActivityForDevice('dev-1');
    expect(getRemoteSessionActivity('s1', 'dev-1')).toBeUndefined();
    expect(getRemoteSessionActivity('s2', 'dev-2')).toMatchObject({ phase: 'running' });

    removeRemoteSessionActivityEntry('s2', 'dev-2');
    expect(getRemoteSessionActivity('s2', 'dev-2')).toBeUndefined();
  });

  it('drops unread completed/error mirrors but keeps an in-flight remote turn', () => {
    applyRemoteSessionActivity('dev-1', {
      sessionId: 'done',
      phase: 'completed',
      compactDetail: '',
      attention: true,
    });
    applyRemoteSessionActivity('dev-1', {
      sessionId: 'err',
      phase: 'error',
      compactDetail: '',
      attention: true,
    });
    applyRemoteSessionActivity('dev-1', {
      sessionId: 'run',
      phase: 'running',
      compactDetail: '',
    });
    dropStaleRemoteTerminalActivity('done', 'dev-1');
    dropStaleRemoteTerminalActivity('err', 'dev-1');
    dropStaleRemoteTerminalActivity('run', 'dev-1');
    expect(getRemoteSessionActivity('done', 'dev-1')).toBeUndefined();
    expect(getRemoteSessionActivity('err', 'dev-1')).toBeUndefined();
    expect(getRemoteSessionActivity('run', 'dev-1')).toMatchObject({ phase: 'running' });
  });

  it('keeps snapshot reference stable when payload content is unchanged', () => {
    applyRemoteSessionActivity('dev-1', { sessionId: 's1', phase: 'running', compactDetail: 'x' });
    const first = getRemoteSessionActivity('s1', 'dev-1');
    applyRemoteSessionActivity('dev-1', { sessionId: 's1', phase: 'running', compactDetail: 'x' });
    expect(getRemoteSessionActivity('s1', 'dev-1')).toBe(first);
  });
  it('issues a fresh generation when a device first stores live data and keeps it for entry removals', () => {
    const device = 'gen-dev';
    expect(getRemoteLiveGeneration(device)).toBe(0);
    expect(getRemoteLiveGeneration(null)).toBe(0);
    applyRemoteSessionActivity(device, { sessionId: 's1', phase: 'running' });
    const first = getRemoteLiveGeneration(device);
    expect(first).toBeGreaterThan(0);
    applyRemoteSessionActivity(device, { sessionId: 's1', phase: 'completed', attention: true });
    expect(getRemoteLiveGeneration(device)).toBe(first);
    removeRemoteSessionActivityEntry('s1', device);
    expect(getRemoteLiveGeneration(device)).toBe(first);
    applyRemoteSessionActivity(device, { sessionId: 's1', phase: 'error', attention: true });
    dropStaleRemoteTerminalActivity('s1', device);
    expect(getRemoteLiveGeneration(device)).toBe(first);
    applyRemoteSessionActivity(device, { sessionId: 's1', phase: 'running' });
    expect(getRemoteLiveGeneration(device)).toBe(first);
  });

  it('drops the device registration when a device is dropped whole and hands out a never-used generation next', () => {
    const device = 'gen-reset-dev';
    applyRemoteSessionActivity(device, { sessionId: 's1', phase: 'running' });
    const first = getRemoteLiveGeneration(device);
    expect(first).toBeGreaterThan(0);
    removeRemoteSessionActivityForDevice(device);
    expect(getRemoteLiveGeneration(device)).toBe(0);
    applyRemoteSessionActivity(device, { sessionId: 's1', phase: 'running' });
    const second = getRemoteLiveGeneration(device);
    expect(second).toBeGreaterThan(first);

    clearRemoteSessionActivity((deviceId) => deviceId === device);
    expect(getRemoteLiveGeneration(device)).toBe(0);
    applyRemoteSessionActivity(device, { sessionId: 's1', phase: 'running' });
    const third = getRemoteLiveGeneration(device);
    expect(third).toBeGreaterThan(second);

    clearRemoteSessionActivity();
    expect(getRemoteLiveGeneration(device)).toBe(0);
    applyRemoteSessionActivity(device, { sessionId: 's1', phase: 'running' });
    expect(getRemoteLiveGeneration(device)).toBeGreaterThan(third);
  });

  it('releases a registration whose entries were removed one by one only when the device follows', () => {
    const device = 'gen-empty-dev';
    removeRemoteSessionActivityForDevice('gen-never-dev');
    expect(getRemoteLiveGeneration('gen-never-dev')).toBe(0);
    applyRemoteSessionActivity(device, { sessionId: 's', phase: 'running' });
    const first = getRemoteLiveGeneration(device);
    removeRemoteSessionActivityEntry('s', device);
    expect(getRemoteLiveGeneration(device)).toBe(first);
    removeRemoteSessionActivityForDevice(device);
    expect(getRemoteLiveGeneration(device)).toBe(0);
    applyRemoteSessionActivity(device, { sessionId: 's', phase: 'running' });
    const second = getRemoteLiveGeneration(device);
    expect(second).toBeGreaterThan(first);
    removeRemoteSessionActivityEntry('s', device);
    clearRemoteSessionActivity((deviceId) => deviceId === device);
    expect(getRemoteLiveGeneration(device)).toBe(0);
    applyRemoteSessionActivity(device, { sessionId: 's', phase: 'running' });
    expect(getRemoteLiveGeneration(device)).toBeGreaterThan(second);
    clearRemoteSessionActivity();
    expect(getRemoteLiveGeneration(device)).toBe(0);
    expect(getRemoteLiveGeneration('gen-never-dev')).toBe(0);
  });

  it('tracks live generations per device', () => {
    const first = 'gen-a';
    const second = 'gen-b';
    applyRemoteSessionActivity(first, { sessionId: 's', phase: 'running' });
    applyRemoteSessionActivity(second, { sessionId: 's', phase: 'running' });
    const firstGeneration = getRemoteLiveGeneration(first);
    const secondGeneration = getRemoteLiveGeneration(second);
    expect(firstGeneration).toBeGreaterThan(0);
    expect(secondGeneration).toBeGreaterThan(0);
    expect(secondGeneration).not.toBe(firstGeneration);
    removeRemoteSessionActivityForDevice(first);
    expect(getRemoteLiveGeneration(first)).toBe(0);
    expect(getRemoteLiveGeneration(second)).toBe(secondGeneration);
  });

  it('keeps the registration table sized by live devices instead of device history', () => {
    for (let index = 0; index < 100; index += 1) {
      const device = `churn-${index}`;
      applyRemoteSessionActivity(device, { sessionId: 's', phase: 'running' });
      expect(remoteLiveGenerationStatsForTests().registered).toBe(1);
      if (index % 2 === 0) removeRemoteSessionActivityForDevice(device);
      else clearRemoteSessionActivity((deviceId) => deviceId === device);
      expect(remoteLiveGenerationStatsForTests().registered).toBe(0);
    }
    applyRemoteSessionActivity('churn-final-a', { sessionId: 's', phase: 'running' });
    applyRemoteSessionActivity('churn-final-b', { sessionId: 's', phase: 'running' });
    expect(remoteLiveGenerationStatsForTests().registered).toBe(2);
    clearRemoteSessionActivity();
    expect(remoteLiveGenerationStatsForTests().registered).toBe(0);
    applyRemoteSessionActivity('churn-final-a', { sessionId: 's', phase: 'running' });
    expect(remoteLiveGenerationStatsForTests().registered).toBe(1);
    removeRemoteSessionActivityEntry('s', 'churn-final-a');
    expect(remoteLiveGenerationStatsForTests().registered).toBe(1);
    removeRemoteSessionActivityForDevice('churn-final-a');
    expect(remoteLiveGenerationStatsForTests().registered).toBe(0);
  });

  it('isolates local tasks and identical session IDs on different devices', () => {
    applyRemoteSessionActivity('a', { sessionId: 'same', phase: 'running' });
    applyRemoteSessionActivity('b', { sessionId: 'same', phase: 'error', attention: true });
    expect(getRemoteSessionActivity('same', undefined)).toBeUndefined();
    expect(getRemoteSessionActivity('same', null)).toBeUndefined();
    expect(getRemoteSessionActivity('same', 'a')?.phase).toBe('running');
    expect(getRemoteSessionActivity('same', 'b')?.phase).toBe('error');
    expect(getRemoteSessionActivity('same', 'unknown')).toBeUndefined();

    applyRemoteSessionActivity('b', { sessionId: 'same', phase: 'completed', attention: false });
    expect(getRemoteSessionActivity('same', 'b')).toBeUndefined();
    expect(getRemoteSessionActivity('same', 'a')?.phase).toBe('running');
    removeRemoteSessionActivityEntry('same', 'b');
    expect(getRemoteSessionActivity('same', 'a')?.phase).toBe('running');
  });

  it('scopes starting cleanup and device removal to the matching device', () => {
    for (const deviceId of ['a', 'b']) {
      applyRemoteSessionActivity(deviceId, {
        sessionId: 'same',
        phase: 'completed',
        attention: true,
      });
    }
    dropStaleRemoteTerminalActivity('same', undefined);
    expect(getRemoteSessionActivity('same', 'a')).toBeDefined();
    dropStaleRemoteTerminalActivity('same', 'a');
    expect(getRemoteSessionActivity('same', 'a')).toBeUndefined();
    expect(getRemoteSessionActivity('same', 'b')).toBeDefined();
    applyRemoteSessionActivity('a', { sessionId: 'same', phase: 'running' });
    removeRemoteSessionActivityForDevice('b');
    expect(getRemoteSessionActivity('same', 'a')?.phase).toBe('running');
    expect(getRemoteSessionActivity('same', 'b')).toBeUndefined();
    clearRemoteSessionActivity();
    expect(getRemoteSessionActivity('same', 'a')).toBeUndefined();
  });

  it('uses host lastActivityAtMs across same-summary progress and disconnect replay, falls back when omitted, and clears on stop or disconnect', () => {
    vi.useFakeTimers();
    const relay = new SessionActivityRelay(
      (payload) => applyRemoteSessionActivity('dev-a', payload),
      { minIntervalMs: 1_500 },
    );
    const runningSnapshot = (lastActivityAtMs: number): AgentIslandSessionActivity => ({
      sessionId: 'same',
      phase: 'running',
      recordStatus: 'active',
      workingPhase: 'thinking',
      compactDetail: 'Step 1',
      startedAtMs: 1_000,
      lastActivityAtMs,
      currentActionSummary: 'Step 1',
      attention: false,
      workflow: null,
      turnGeneration: null,
      gracefulStopState: 'none',
      source: 'live',
    });
    try {
      vi.setSystemTime(1_000);
      relay.publish([runningSnapshot(1_000)]);
      expect(getRemoteRunningActivityAtByRow().get('dev-a:same')).toBe(1_000);

      vi.advanceTimersByTime(2_000);
      relay.publish([runningSnapshot(3_000)]);
      const afterProgress = getRemoteRunningActivityAtByRow();
      expect(afterProgress.get('dev-a:same')).toBe(3_000);

      vi.setSystemTime(9_000);
      applyRemoteSessionActivity('dev-a', {
        sessionId: 'same',
        phase: 'running',
        workingPhase: 'thinking',
        compactDetail: 'Step 1',
        lastActivityAtMs: 3_000,
      });
      expect(getRemoteRunningActivityAtByRow()).toBe(afterProgress);
      expect(getRemoteRunningActivityAtByRow().get('dev-a:same')).toBe(3_000);

      removeRemoteSessionActivityForDevice('dev-a');
      expect(getRemoteRunningActivityAtByRow().has('dev-a:same')).toBe(false);
      relay.replay([runningSnapshot(3_000)]);
      expect(getRemoteRunningActivityAtByRow().get('dev-a:same')).toBe(3_000);

      applyRemoteSessionActivity('dev-legacy', {
        sessionId: 'legacy-running',
        phase: 'running',
        workingPhase: 'thinking',
        compactDetail: 'Legacy host',
      });
      expect(getRemoteSessionActivity('legacy-running', 'dev-legacy')?.phase).toBe('running');
      expect(getRemoteRunningActivityAtByRow().has('dev-legacy:legacy-running')).toBe(false);

      applyRemoteSessionActivity('dev-b', {
        sessionId: 'same',
        phase: 'running',
        workingPhase: 'thinking',
        compactDetail: 'Other',
        lastActivityAtMs: 25_000,
      });
      expect(getRemoteRunningActivityAtByRow().get('dev-a:same')).toBe(3_000);
      expect(getRemoteRunningActivityAtByRow().get('dev-b:same')).toBe(25_000);

      applyRemoteSessionActivity('dev-a', {
        sessionId: 'same',
        phase: 'completed',
        attention: true,
        compactDetail: 'Done',
      });
      expect(getRemoteRunningActivityAtByRow().has('dev-a:same')).toBe(false);
      expect(getRemoteRunningActivityAtByRow().get('dev-b:same')).toBe(25_000);

      removeRemoteSessionActivityForDevice('dev-b');
      expect(getRemoteRunningActivityAtByRow().size).toBe(0);
    } finally {
      relay.dispose();
      vi.useRealTimers();
    }
  });
});
