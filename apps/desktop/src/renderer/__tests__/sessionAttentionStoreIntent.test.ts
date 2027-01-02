// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { act, renderHook } from '@testing-library/react';
import { clearLocalUnread } from '@/components/sidebar/localUnread';
import { useTaskMarks, useVisibleNotifications } from '@/features/cc-agent/sidebar/localTaskMarks';
import { nextAttentionTarget } from '@/features/cc-agent/sidebar/nextAttentionTarget';
import type { Session } from '@/lib/ccAgent.types';
import { sharedTaskHostPeer } from '@cindy/device-link';

import {
  addSessionAttention,
  applyMainSessionAttentionCleared,
  applyMainSessionAttentionMarked,
  clearSessionAttention,
  clearSessionAttentionMany,
  clearSystemSessionAttention,
  flushPendingRemoteReceiptsForDevice,
  getSessionAttentionKind,
  useSessionAttentionSnapshot,
  hasSessionAttention,
  isManualUnreadHeld,
  markSessionUnread,
  noteRemoteSessionSyncCompleted,
  noteRemoteSessionSyncStarted,
  registerActiveViewedSession,
  registerViewedSessionSource,
  releaseManualUnreadHold,
  setRemoteReceiptDisplayReady,
  setRemoteTerminalErrorProbe,
} from '@/lib/sessionAttentionStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { unresponsiveDevicesStore } from '@/features/device-link/unresponsiveDevicesStore';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import {
  applyRemoteSessionActivity,
  getRemoteSessionActivity,
  reconcileRemoteLegacyErrorTurn,
  removeRemoteSessionActivityForDevice,
  removeRemoteSessionActivityEntry,
} from '@/features/device-link/remoteSessionActivityStore';

const ipcClearMock = vi.fn(() => Promise.resolve());
const ipcMarkMock = vi.fn(() => Promise.resolve());
const deviceLinkInvokeMock = vi.fn<(...args: unknown[]) => Promise<unknown>>(() => Promise.resolve());

describe('sessionAttentionStore clear intents', () => {
  beforeEach(() => {
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      notificationClearSessionAttention: ipcClearMock,
      notificationMarkSessionAttention: ipcMarkMock,
      deviceLink: { invoke: deviceLinkInvokeMock },
    };
  });

  afterEach(() => {
    clearSessionAttentionMany(['s1', 's2', 's3', 'rs1'], { intent: 'explicit' });
    remoteProjectsStore.setDeviceSessions('dev1', 'Dev', []);
    vi.clearAllMocks();
  });

  it.each([1, 2])('keeps the next-attention command independent of %i hidden task completions', count => {
    const prior = getDataOwnerGeneration();
    setDataOwnerGeneration('local-sidebar-test');
    const ids = ['s1', 's2'].slice(0, count);
    const sessions = new Map(ids.map(id => [id, { id, status: 'active' } as Session]));
    const empty = new Map();
    for (const id of ids) addSessionAttention(id, 'done', undefined, { eventId: 'first' });
    addSessionAttention('s3', 'awaiting');
    ipcMarkMock.mockClear();
    const view = renderHook(() => {
      const raw = useSessionAttentionSnapshot();
      useTaskMarks(empty, empty, []);
      const dots = useVisibleNotifications(raw, empty, empty, [], empty);
      const target = nextAttentionTarget(sessions, ids, 's1', new Set(), raw, new Set());
      return { target, dots };
    });
    try {
      const expected = ids[1] ?? ids[0];
      expect(view.result.current.target).toBe(expected);
      let batch!: ReturnType<typeof clearLocalUnread>;
      act(() => { batch = clearLocalUnread(); });
      expect(batch.cleared).toBe(count);
      expect(view.result.current.dots.has('s1')).toBe(false);
      expect(view.result.current.dots.has('s3')).toBe(true);
      expect(view.result.current.target).toBe(expected);
      expect(getSessionAttentionKind('s3')).toBe('awaiting');
      expect(ipcClearMock).not.toHaveBeenCalled();
      expect(ipcMarkMock).not.toHaveBeenCalled();
      expect(deviceLinkInvokeMock).not.toHaveBeenCalled();
      act(() => { addSessionAttention('s1', 'done', undefined, { eventId: 'first' }); });
      expect(view.result.current.dots.has('s1')).toBe(false);
      act(() => { addSessionAttention('s1', 'done', undefined, { eventId: 'second' }); });
      expect(view.result.current.dots.has('s1')).toBe(true);
      act(() => { clearSessionAttention('s1'); });
      expect(ipcClearMock).toHaveBeenCalledTimes(1);
      expect(ipcClearMock).toHaveBeenCalledWith('s1', 'passive');
      act(() => batch.undo());
      expect(view.result.current.dots.has('s1')).toBe(false);
      expect(ipcClearMock).toHaveBeenCalledTimes(1);
    } finally {
      view.unmount();
      setDataOwnerGeneration(prior.dataOwnerId, prior.generation);
    }
  });

  it('does not undo a confirmed task read when the same completion is delivered late', () => {
    const prior = getDataOwnerGeneration();
    setDataOwnerGeneration('task-replay');
    const send = () => addSessionAttention('s1', 'done', undefined, { eventId: 'turn-a' });
    send();
    const empty = new Map();
    const hook = renderHook(() => {
      useTaskMarks(empty, empty, []);
      return useVisibleNotifications(useSessionAttentionSnapshot(), empty, empty, [], empty);
    });
    try {
      let batch!: ReturnType<typeof clearLocalUnread>;
      act(() => { batch = clearLocalUnread(); });
      act(() => { clearSessionAttention('s1'); });
      act(send);
      act(() => batch.undo());
      expect(hook.result.current.has('s1')).toBe(false);
      act(() => { addSessionAttention('s1', 'done', undefined, { eventId: 'turn-b' }); });
      expect(hook.result.current.has('s1')).toBe(true);
    } finally {
      hook.unmount();
      setDataOwnerGeneration(prior.dataOwnerId, prior.generation);
    }
  });

  it('isolates the real attention store on owner changes', () => {
    const prior = getDataOwnerGeneration();
    try {
      setDataOwnerGeneration('old');
      addSessionAttention('s1', 'done', undefined, { eventId: 'old' });
      setDataOwnerGeneration('new');
      addSessionAttention('s2', 'done', undefined, { eventId: 'new' });
      expect(getSessionAttentionKind('s1')).toBeUndefined();
      expect(getSessionAttentionKind('s2')).toBe('done');
    } finally {
      setDataOwnerGeneration(prior.dataOwnerId, prior.generation);
    }
  });

  it.each([['run:R', 1, 0], ['independent', 2, 0], [undefined, 1, 1]] as const)(
    'distinguishes completion %s from schedule R', (eventId, cleared, skipped) => {
      const prior = getDataOwnerGeneration();
      setDataOwnerGeneration('task-test');
      const index = new Map([['s1', { scheduleId: 'auto', scheduleName: 'job', hasUnreadRun: true,
        unreadRunIds: ['R'], unreadFailedRunIds: [], hasUnreadFailedRun: false }]]);
      addSessionAttention('s1', 'done', undefined, { eventId });
      const hook = renderHook(() => useTaskMarks(index, new Map(), []));
      try {
        let batch!: ReturnType<typeof clearLocalUnread>;
        act(() => { batch = clearLocalUnread(); });
        expect(batch).toMatchObject({ cleared, skipped });
        act(() => { addSessionAttention('s1', 'done', undefined, { eventId }); });
        act(() => { batch = clearLocalUnread(); });
        expect(batch).toMatchObject({ cleared: 0, skipped });
      } finally {
        hook.unmount();
        setDataOwnerGeneration(prior.dataOwnerId, prior.generation);
      }
    },
  );

  it('passive clear (default) refuses to remove an error badge and sends no IPC', () => {
    addSessionAttention('s1', 'error');
    ipcMarkMock.mockClear();

    expect(clearSessionAttention('s1')).toBe(false);
    expect(hasSessionAttention('s1')).toBe(true);
    expect(getSessionAttentionKind('s1')).toBe('error');
    expect(ipcClearMock).not.toHaveBeenCalled();
  });

  it('passive clear still removes done/awaiting badges and bridges a passive IPC', () => {
    addSessionAttention('s1', 'done');

    expect(clearSessionAttention('s1')).toBe(true);
    expect(hasSessionAttention('s1')).toBe(false);
    expect(ipcClearMock).toHaveBeenCalledWith('s1', 'passive');
  });

  it('explicit clear removes an error badge and bridges an explicit IPC', () => {
    addSessionAttention('s1', 'error');

    expect(clearSessionAttention('s1', { intent: 'explicit' })).toBe(true);
    expect(hasSessionAttention('s1')).toBe(false);
    expect(ipcClearMock).toHaveBeenCalledWith('s1', 'explicit');
  });

  it('explicit clear bridges the IPC even when there is no local badge entry (renderer reload)', () => {
    expect(hasSessionAttention('s1')).toBe(false);

    expect(clearSessionAttention('s1', { intent: 'explicit' })).toBe(false);
    expect(ipcClearMock).toHaveBeenCalledWith('s1', 'explicit');

    ipcClearMock.mockClear();
    expect(clearSessionAttentionMany(['s1', 's2'], { intent: 'explicit' })).toBe(0);
    expect(ipcClearMock).toHaveBeenCalledWith('s1', 'explicit');
    expect(ipcClearMock).toHaveBeenCalledWith('s2', 'explicit');
  });

  it('passive clear with no local entry stays silent (no IPC)', () => {
    expect(clearSessionAttention('s-none')).toBe(false);
    expect(ipcClearMock).not.toHaveBeenCalled();
  });

  it('clearSessionAttentionMany skips error badges when passive and clears them when explicit', () => {
    addSessionAttention('s1', 'done');
    addSessionAttention('s2', 'error');
    addSessionAttention('s3', 'awaiting');

    expect(clearSessionAttentionMany(['s1', 's2', 's3'])).toBe(2);
    expect(hasSessionAttention('s2')).toBe(true);

    expect(clearSessionAttentionMany(['s2'], { intent: 'explicit' })).toBe(1);
    expect(hasSessionAttention('s2')).toBe(false);
  });
});

describe('main 广播的会话已读消费(applyMainSessionAttentionCleared)', () => {
  beforeEach(() => {
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      notificationClearSessionAttention: ipcClearMock,
      notificationMarkSessionAttention: ipcMarkMock,
      deviceLink: { invoke: deviceLinkInvokeMock },
    };
  });

  afterEach(() => {
    clearSessionAttentionMany(['s1'], { intent: 'explicit' });
    vi.clearAllMocks();
  });

  it('removes the local badge without bridging IPC back (no echo loop)', () => {
    addSessionAttention('s1', 'done');
    ipcClearMock.mockClear();
    deviceLinkInvokeMock.mockClear();

    applyMainSessionAttentionCleared('s1', 'passive');

    expect(hasSessionAttention('s1')).toBe(false);
    expect(ipcClearMock).not.toHaveBeenCalled();
    expect(deviceLinkInvokeMock).not.toHaveBeenCalled();
  });

  it('passive push keeps error badges (double-layer immunity with main)', () => {
    addSessionAttention('s1', 'error');

    applyMainSessionAttentionCleared('s1', 'passive');
    expect(hasSessionAttention('s1')).toBe(true);

    applyMainSessionAttentionCleared('s1', 'explicit');
    expect(hasSessionAttention('s1')).toBe(false);
  });
});

describe('clearSystemSessionAttention 的远程路由', () => {
  beforeEach(() => {
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      notificationClearSessionAttention: ipcClearMock,
      notificationMarkSessionAttention: ipcMarkMock,
      deviceLink: { invoke: deviceLinkInvokeMock },
    };
  });

  afterEach(() => {
    setRemoteReceiptDisplayReady('rs1', true);
    noteRemoteSessionSyncCompleted('rs1', noteRemoteSessionSyncStarted('rs1'));
    setRemoteReceiptDisplayReady('rs1', false);
    remoteProjectsStore.setDeviceSessions('dev1', 'Dev', []);
    vi.clearAllMocks();
  });

  const seedRemote = () => {
    remoteProjectsStore.setDeviceSessions('dev1', 'Dev', [
      { id: 'rs1' } as never,
    ]);
  };

  it('local sessions only bridge the local IPC', () => {
    clearSystemSessionAttention('local-s', 'passive');

    expect(ipcClearMock).toHaveBeenCalledWith('local-s', 'passive');
    expect(deviceLinkInvokeMock).not.toHaveBeenCalled();
  });

  it('holds a passive receipt until a sync that started after the enqueue completes', () => {
    seedRemote();
    setRemoteReceiptDisplayReady('rs1', true);

    clearSystemSessionAttention('rs1', 'passive');
    expect(ipcClearMock).toHaveBeenCalledWith('rs1', 'passive');
    expect(deviceLinkInvokeMock).not.toHaveBeenCalled();

    const token = noteRemoteSessionSyncStarted('rs1');
    noteRemoteSessionSyncCompleted('rs1', token);
    expect(deviceLinkInvokeMock).toHaveBeenCalledWith(
      'dev1',
      'notification:clear-session-attention',
      ['rs1', 'passive'],
    );
  });

  it('consumes shared completion locally after display and fresh sync, without clearing the host', () => {
    const peer = sharedTaskHostPeer('shared-task', 'host-device');
    const id = 'shared-session';
    remoteProjectsStore.setDeviceSessions(peer, 'Host', [{ id } as never]);
    const completed = { sessionId: id, phase: 'completed', attention: true, compactDetail: 'Done', completionToken: 'turn-1' };
    try {
      applyRemoteSessionActivity(peer, completed);
      clearSystemSessionAttention(id);
      expect(getRemoteSessionActivity(id, peer)?.attention).toBe(true);
      setRemoteReceiptDisplayReady(id, true);
      noteRemoteSessionSyncCompleted(id, noteRemoteSessionSyncStarted(id));
      expect(getRemoteSessionActivity(id, peer)?.attention ?? false).toBe(false);
      expect(deviceLinkInvokeMock).not.toHaveBeenCalled();
      applyRemoteSessionActivity(peer, completed);
      expect(getRemoteSessionActivity(id, peer)?.attention ?? false).toBe(false);
      applyRemoteSessionActivity(peer, { ...completed, completionNotification: 'silent', compactDetail: 'Final summary' });
      expect(getRemoteSessionActivity(id, peer)?.attention ?? false).toBe(false);
      applyRemoteSessionActivity(peer, { ...completed, completionToken: 'turn-2' });
      expect(getRemoteSessionActivity(id, peer)?.attention).toBe(true);
      clearSystemSessionAttention(id);
      noteRemoteSessionSyncCompleted(id, noteRemoteSessionSyncStarted(id));
      applyRemoteSessionActivity(peer, { ...completed, completionToken: undefined, phase: 'running' });
      clearSystemSessionAttention(id);
      noteRemoteSessionSyncCompleted(id, noteRemoteSessionSyncStarted(id));
      expect(getRemoteSessionActivity(id, peer)?.phase).toBe('running');
      applyRemoteSessionActivity(peer, { ...completed, completionToken: undefined });
      expect(getRemoteSessionActivity(id, peer)?.attention).toBe(true);
      for (const phase of ['needs-interaction', 'error']) {
        applyRemoteSessionActivity(peer, { ...completed, phase });
        clearSystemSessionAttention(id);
        noteRemoteSessionSyncCompleted(id, noteRemoteSessionSyncStarted(id));
        expect(getRemoteSessionActivity(id, peer)).toMatchObject({ phase, attention: true });
      }
      expect(deviceLinkInvokeMock).not.toHaveBeenCalled();
    } finally {
      clearSystemSessionAttention(id, 'explicit');
      setRemoteReceiptDisplayReady(id, false);
      remoteProjectsStore.setDeviceSessions(peer, 'Host', []);
      removeRemoteSessionActivityForDevice(peer);
    }
  });

  it('explicit receipts release on display-ready without waiting for a fresh sync', () => {
    seedRemote();
    setRemoteReceiptDisplayReady('rs1', true);

    clearSystemSessionAttention('rs1', 'explicit');

    expect(deviceLinkInvokeMock).toHaveBeenCalledWith(
      'dev1',
      'notification:clear-session-attention',
      ['rs1', 'explicit'],
    );
  });

  it('preserves explicit receipts across a temporarily missing origin window', () => {
    seedRemote();
    setRemoteReceiptDisplayReady('rs1', true);
    remoteProjectsStore.setDeviceSessions('dev1', 'Dev', []);

    clearSystemSessionAttention('rs1', 'explicit');
    expect(deviceLinkInvokeMock).not.toHaveBeenCalled();

    seedRemote();
    clearSystemSessionAttention('rs1', 'passive');
    expect(deviceLinkInvokeMock).toHaveBeenCalledTimes(1);
    expect(deviceLinkInvokeMock).toHaveBeenCalledWith(
      'dev1',
      'notification:clear-session-attention',
      ['rs1', 'explicit'],
    );
  });

  it('restores explicit receipts to the queue when the tunnel fails transiently', async () => {
    vi.useFakeTimers();
    try {
      seedRemote();
      setRemoteReceiptDisplayReady('rs1', true);
      deviceLinkInvokeMock.mockRejectedValue(new Error('[DEVICE_OFFLINE] target offline'));

      clearSystemSessionAttention('rs1', 'explicit');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(deviceLinkInvokeMock.mock.calls.length).toBeGreaterThanOrEqual(2);

      deviceLinkInvokeMock.mockClear();
      deviceLinkInvokeMock.mockResolvedValue(undefined as never);
      noteRemoteSessionSyncCompleted('rs1', noteRemoteSessionSyncStarted('rs1'));
      expect(deviceLinkInvokeMock).toHaveBeenCalledWith(
        'dev1',
        'notification:clear-session-attention',
        ['rs1', 'explicit'],
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['backoff', 'queued'] as const)('keeps a new explicit clear separate from a %s receipt during device reindexing', async stage => {
    vi.useFakeTimers();
    try {
      seedRemote();
      deviceLinkInvokeMock.mockRejectedValue(new Error('[DEVICE_OFFLINE] target offline'));
      clearSystemSessionAttention('rs1', 'explicit');
      expect(deviceLinkInvokeMock).toHaveBeenCalledTimes(1);
      if (stage === 'queued') await vi.advanceTimersByTimeAsync(30_000);

      remoteProjectsStore.setDeviceSessions('dev1', 'Dev', []);
      deviceLinkInvokeMock.mockClear();
      deviceLinkInvokeMock.mockResolvedValue(undefined);
      clearSystemSessionAttention('rs1', 'explicit');
      await vi.advanceTimersByTimeAsync(30_000);
      expect(deviceLinkInvokeMock).not.toHaveBeenCalled();

      remoteProjectsStore.setDeviceSessions('dev2', 'Other device', [{ id: 'rs1' } as never]);
      flushPendingRemoteReceiptsForDevice('dev2');
      expect(deviceLinkInvokeMock).toHaveBeenCalledExactlyOnceWith('dev2', 'notification:clear-session-attention', ['rs1', 'explicit']);
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      remoteProjectsStore.setDeviceSessions('dev2', 'Other device', []);
      vi.useRealTimers();
    }
  });

  it.each(['dev1', 'dev2'])('suspends backoff without a device and only resumes for the original device (%s)', async nextDevice => {
    vi.useFakeTimers();
    try {
      seedRemote();
      deviceLinkInvokeMock.mockRejectedValue(new Error('[DEVICE_OFFLINE] target offline'));
      clearSystemSessionAttention('rs1', 'explicit');
      remoteProjectsStore.setDeviceSessions('dev1', 'Dev', []);
      deviceLinkInvokeMock.mockClear();
      deviceLinkInvokeMock.mockResolvedValue(undefined);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(deviceLinkInvokeMock).not.toHaveBeenCalled();

      remoteProjectsStore.setDeviceSessions(nextDevice, nextDevice, [{ id: 'rs1' } as never]);
      flushPendingRemoteReceiptsForDevice(nextDevice);
      if (nextDevice === 'dev1') {
        expect(deviceLinkInvokeMock).toHaveBeenCalledExactlyOnceWith('dev1', 'notification:clear-session-attention', ['rs1', 'explicit']);
      } else {
        expect(deviceLinkInvokeMock).not.toHaveBeenCalled();
      }
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      remoteProjectsStore.setDeviceSessions(nextDevice, nextDevice, []);
      vi.useRealTimers();
    }
  });

  it('explicit receipts never wait on sync freshness (no display-sourced tier)', () => {
    seedRemote();
    setRemoteReceiptDisplayReady('rs1', true);
    noteRemoteSessionSyncStarted('rs1');

    clearSystemSessionAttention('rs1', 'explicit');
    expect(deviceLinkInvokeMock).toHaveBeenCalledWith(
      'dev1',
      'notification:clear-session-attention',
      ['rs1', 'explicit'],
    );
  });

  it('downgrades stale explicit receipts when new unread arrives while pending', () => {
    seedRemote();
    setRemoteReceiptDisplayReady('rs1', true);
    remoteProjectsStore.setDeviceSessions('dev1', 'Dev', []);

    clearSystemSessionAttention('rs1', 'explicit');
    expect(deviceLinkInvokeMock).not.toHaveBeenCalled();

    applyRemoteSessionActivity('dev1', {
      sessionId: 'rs1',
      phase: 'completed',
      attention: true,
      compactDetail: '',
    });

    seedRemote();
    noteRemoteSessionSyncCompleted('rs1', noteRemoteSessionSyncStarted('rs1'));
    expect(deviceLinkInvokeMock).toHaveBeenCalledTimes(1);
    expect(deviceLinkInvokeMock).toHaveBeenCalledWith(
      'dev1',
      'notification:clear-session-attention',
      ['rs1', 'passive'],
    );
    removeRemoteSessionActivityEntry('rs1', 'dev1');
  });

  it.each(['backoff', 'queued'] as const)('never sends a stale %s receipt for a new completion', async stage => {
    vi.useFakeTimers();
    try {
      seedRemote();
      setRemoteReceiptDisplayReady('rs1', true);
      const completed = { sessionId: 'rs1', phase: 'completed', attention: true, compactDetail: 'Done', completionToken: 'first' };
      applyRemoteSessionActivity('dev1', completed);
      deviceLinkInvokeMock.mockRejectedValue(new Error('[DEVICE_OFFLINE] target offline'));

      clearSystemSessionAttention('rs1', 'explicit');
      expect(deviceLinkInvokeMock).toHaveBeenCalledTimes(1);

      if (stage === 'queued') await vi.advanceTimersByTimeAsync(30_000);
      applyRemoteSessionActivity('dev1', { ...completed, completionToken: 'second' });
      deviceLinkInvokeMock.mockClear();
      deviceLinkInvokeMock.mockResolvedValue(undefined as never);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(deviceLinkInvokeMock).not.toHaveBeenCalled();

      noteRemoteSessionSyncCompleted('rs1', noteRemoteSessionSyncStarted('rs1'));
      flushPendingRemoteReceiptsForDevice('dev1');
      expect(deviceLinkInvokeMock).not.toHaveBeenCalled();
      expect(getRemoteSessionActivity('rs1', 'dev1')).toMatchObject({ attention: true, completionToken: 'second' });

      clearSystemSessionAttention('rs1', 'explicit');
      expect(deviceLinkInvokeMock).toHaveBeenCalledExactlyOnceWith('dev1', 'notification:clear-session-attention', ['rs1', 'explicit', 'second']);
      await vi.advanceTimersByTimeAsync(0);
    } finally {
      removeRemoteSessionActivityEntry('rs1', 'dev1');
      vi.useRealTimers();
    }
  });

  it('falls back to the terminal-error probe when the activity mirror is missing', () => {
    seedRemote();
    setRemoteReceiptDisplayReady('rs1', true);
    setRemoteTerminalErrorProbe(() => true);
    try {
      clearSystemSessionAttention('rs1', 'passive');
      noteRemoteSessionSyncCompleted('rs1', noteRemoteSessionSyncStarted('rs1'));
      expect(deviceLinkInvokeMock).not.toHaveBeenCalled();

      clearSystemSessionAttention('rs1', 'explicit');
      expect(deviceLinkInvokeMock).toHaveBeenCalledWith(
        'dev1',
        'notification:clear-session-attention',
        ['rs1', 'explicit'],
      );
    } finally {
      setRemoteTerminalErrorProbe(null);
    }
  });

  it('withholds passive receipts while the host session shows unread error', () => {
    seedRemote();
    setRemoteReceiptDisplayReady('rs1', true);
    applyRemoteSessionActivity('dev1', {
      sessionId: 'rs1',
      phase: 'error',
      attention: true,
      compactDetail: '',
    });

    clearSystemSessionAttention('rs1', 'passive');
    noteRemoteSessionSyncCompleted('rs1', noteRemoteSessionSyncStarted('rs1'));
    expect(deviceLinkInvokeMock).not.toHaveBeenCalled();

    clearSystemSessionAttention('rs1', 'explicit');
    expect(deviceLinkInvokeMock).toHaveBeenCalledWith(
      'dev1',
      'notification:clear-session-attention',
      ['rs1', 'explicit'],
    );

    removeRemoteSessionActivityEntry('rs1', 'dev1');
  });

  it('a sync already in flight at enqueue time does not release the receipt', () => {
    seedRemote();
    setRemoteReceiptDisplayReady('rs1', true);

    const inflight = noteRemoteSessionSyncStarted('rs1');
    clearSystemSessionAttention('rs1', 'passive');
    noteRemoteSessionSyncCompleted('rs1', inflight);
    expect(deviceLinkInvokeMock).not.toHaveBeenCalled();

    const fresh = noteRemoteSessionSyncStarted('rs1');
    noteRemoteSessionSyncCompleted('rs1', fresh);
    expect(deviceLinkInvokeMock).toHaveBeenCalledTimes(1);
    expect(deviceLinkInvokeMock).toHaveBeenCalledWith(
      'dev1',
      'notification:clear-session-attention',
      ['rs1', 'passive'],
    );
  });

  it('explicit receipts bypass display-ready (mark-read targets unopened sessions); passive stays gated', () => {
    seedRemote();

    clearSystemSessionAttention('rs1', 'explicit');
    expect(deviceLinkInvokeMock).toHaveBeenCalledTimes(1);
    expect(deviceLinkInvokeMock).toHaveBeenCalledWith(
      'dev1',
      'notification:clear-session-attention',
      ['rs1', 'explicit'],
    );

    deviceLinkInvokeMock.mockClear();
    clearSystemSessionAttention('rs1', 'passive');
    noteRemoteSessionSyncCompleted('rs1', noteRemoteSessionSyncStarted('rs1'));
    expect(deviceLinkInvokeMock).not.toHaveBeenCalled();

    setRemoteReceiptDisplayReady('rs1', true);
    expect(deviceLinkInvokeMock).toHaveBeenCalledTimes(1);
    expect(deviceLinkInvokeMock).toHaveBeenCalledWith(
      'dev1',
      'notification:clear-session-attention',
      ['rs1', 'passive'],
    );
    setRemoteReceiptDisplayReady('rs1', false);
  });

  it.each(['reject', 'host-read', 'new-completion', 'legacy'] as const)('settles desktop attention only for the original unread completion (%s)', async scenario => {
    seedRemote();
    const completed = { sessionId: 'rs1', phase: 'completed', attention: true, compactDetail: 'Turn 1', completionToken: 'tok-1' };
    applyRemoteSessionActivity('dev1', completed);
    let reject!: (error: Error) => void;
    deviceLinkInvokeMock.mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
    clearSystemSessionAttention('rs1', 'explicit');
    expect(getRemoteSessionActivity('rs1', 'dev1')).toBeUndefined();
    if (scenario === 'host-read') applyRemoteSessionActivity('dev1', { ...completed, attention: false });
    if (scenario === 'new-completion') applyRemoteSessionActivity('dev1', { ...completed, completionToken: 'tok-2' });
    reject(new Error(scenario === 'legacy' ? 'CHANNEL_NOT_ALLOWED' : 'PERMISSION_DENIED'));
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(getRemoteSessionActivity('rs1', 'dev1')?.completionToken).toBe(
      scenario === 'reject' ? 'tok-1' : scenario === 'new-completion' ? 'tok-2' : undefined,
    );
    removeRemoteSessionActivityEntry('rs1', 'dev1');
  });

  it('clears remote terminal dots optimistically at 0ms, suppresses stale replays, and flushes offline failures on device reconnect', async () => {
    vi.useFakeTimers();
    try {
      seedRemote();
      const completed = {
        sessionId: 'rs1',
        phase: 'completed',
        attention: true,
        compactDetail: 'Turn 1 done',
        completionToken: 'tok-1',
      };
      applyRemoteSessionActivity('dev1', completed);
      expect(getRemoteSessionActivity('rs1', 'dev1')?.attention).toBe(true);

      deviceLinkInvokeMock.mockRejectedValue(new Error('[DEVICE_OFFLINE] target offline'));
      clearSystemSessionAttention('rs1', 'explicit');
      expect(getRemoteSessionActivity('rs1', 'dev1')).toBeUndefined();

      applyRemoteSessionActivity('dev1', completed);
      expect(getRemoteSessionActivity('rs1', 'dev1')).toBeUndefined();

      await vi.advanceTimersByTimeAsync(30_000);
      deviceLinkInvokeMock.mockClear();
      deviceLinkInvokeMock.mockResolvedValue(undefined as never);

      flushPendingRemoteReceiptsForDevice('dev1');
      expect(deviceLinkInvokeMock).toHaveBeenCalledWith(
        'dev1',
        'notification:clear-session-attention',
        ['rs1', 'explicit', 'tok-1'],
      );

      applyRemoteSessionActivity('dev1', { ...completed, completionToken: 'tok-2', compactDetail: 'Turn 2 done' });
      expect(getRemoteSessionActivity('rs1', 'dev1')).toMatchObject({
        phase: 'completed',
        attention: true,
        completionToken: 'tok-2',
      });
    } finally {
      removeRemoteSessionActivityEntry('rs1', 'dev1');
      vi.useRealTimers();
    }
  });

  it.each(['explicit', 'passive'] as const)('coalesces repeated clears of the same completion (%s first)', async intent => {
    seedRemote();
    const completed = { sessionId: 'rs1', phase: 'completed', attention: true, compactDetail: 'Done', completionToken: 'overlap' };
    applyRemoteSessionActivity('dev1', completed);
    let resolveFirst!: () => void;
    deviceLinkInvokeMock
      .mockImplementationOnce(() => new Promise<void>(resolve => { resolveFirst = resolve; }))
      .mockRejectedValueOnce(new Error('PERMISSION_DENIED'));
    try {
      setRemoteReceiptDisplayReady('rs1', true);
      clearSystemSessionAttention('rs1', intent);
      noteRemoteSessionSyncCompleted('rs1', noteRemoteSessionSyncStarted('rs1'));
      clearSystemSessionAttention('rs1', 'explicit');
      expect(deviceLinkInvokeMock).toHaveBeenCalledExactlyOnceWith('dev1', 'notification:clear-session-attention', ['rs1', intent, 'overlap']);
      expect(getRemoteSessionActivity('rs1', 'dev1')).toBeUndefined();
      resolveFirst();
      await new Promise(resolve => setTimeout(resolve, 0));
      applyRemoteSessionActivity('dev1', completed);
      expect(getRemoteSessionActivity('rs1', 'dev1')).toBeUndefined();
    } finally {
      resolveFirst?.();
      deviceLinkInvokeMock.mockReset().mockResolvedValue(undefined);
      removeRemoteSessionActivityEntry('rs1', 'dev1');
    }
  });

  it('keeps an admitted passive receipt queued when another passive clear arrives without an origin', async () => {
    vi.useFakeTimers();
    try {
      seedRemote();
      setRemoteReceiptDisplayReady('rs1', true);
      deviceLinkInvokeMock.mockRejectedValue(new Error('[DEVICE_OFFLINE] target offline'));
      clearSystemSessionAttention('rs1');
      noteRemoteSessionSyncCompleted('rs1', noteRemoteSessionSyncStarted('rs1'));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(deviceLinkInvokeMock).toHaveBeenCalledWith('dev1', 'notification:clear-session-attention', ['rs1', 'passive']);
      remoteProjectsStore.setDeviceSessions('dev1', 'Dev', []);
      clearSystemSessionAttention('rs1');
      setRemoteReceiptDisplayReady('rs1', false);
      deviceLinkInvokeMock.mockClear();
      deviceLinkInvokeMock.mockResolvedValue(undefined);
      seedRemote();
      flushPendingRemoteReceiptsForDevice('dev1');
      expect(deviceLinkInvokeMock).toHaveBeenCalledExactlyOnceWith('dev1', 'notification:clear-session-attention', ['rs1', 'passive']);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps optimistic suppression and queues replay on DEVICE_UNRESPONSIVE without hammering or replaying while unresponsive', async () => {
    try {
      seedRemote();
      const completed = {
        sessionId: 'rs1',
        phase: 'completed' as const,
        attention: true,
        compactDetail: 'Turn 1 done',
        completionToken: 'tok-unresp',
      };
      applyRemoteSessionActivity('dev1', completed);
      deviceLinkInvokeMock.mockRejectedValue(
        new Error('[DEVICE_LINK_DEVICE_UNRESPONSIVE] target device dev1 is unresponsive (circuit open)'),
      );

      clearSystemSessionAttention('rs1', 'explicit');
      await Promise.resolve();
      await Promise.resolve();
      expect(deviceLinkInvokeMock).toHaveBeenCalledTimes(1);
      expect(getRemoteSessionActivity('rs1', 'dev1')).toBeUndefined();

      deviceLinkInvokeMock.mockClear();
      unresponsiveDevicesStore.apply('dev1', true);
      flushPendingRemoteReceiptsForDevice('dev1');
      noteRemoteSessionSyncCompleted('rs1', noteRemoteSessionSyncStarted('rs1'));
      expect(deviceLinkInvokeMock).not.toHaveBeenCalled();

      unresponsiveDevicesStore.apply('dev1', false);
      deviceLinkInvokeMock.mockResolvedValue(undefined as never);
      flushPendingRemoteReceiptsForDevice('dev1');
      expect(deviceLinkInvokeMock).toHaveBeenCalledExactlyOnceWith(
        'dev1',
        'notification:clear-session-attention',
        ['rs1', 'explicit', 'tok-unresp'],
      );
    } finally {
      unresponsiveDevicesStore.clearAll();
      removeRemoteSessionActivityEntry('rs1', 'dev1');
    }
  });

  it('drains a late-rejected DEVICE_UNRESPONSIVE receipt if a recovery flush already ran while in flight', async () => {
    try {
      seedRemote();
      const completed = {
        sessionId: 'rs1',
        phase: 'completed' as const,
        attention: true,
        compactDetail: 'Turn 1 done',
        completionToken: 'tok-late',
      };
      applyRemoteSessionActivity('dev1', completed);
      let rejectFirst!: (err: Error) => void;
      deviceLinkInvokeMock
        .mockImplementationOnce(() => new Promise<void>((_resolve, reject) => { rejectFirst = reject; }))
        .mockResolvedValue(undefined as never);

      clearSystemSessionAttention('rs1', 'explicit');
      expect(deviceLinkInvokeMock).toHaveBeenCalledTimes(1);

      flushPendingRemoteReceiptsForDevice('dev1');
      rejectFirst(new Error('[DEVICE_LINK_DEVICE_UNRESPONSIVE] circuit open'));
      await Promise.resolve();
      await Promise.resolve();

      expect(deviceLinkInvokeMock).toHaveBeenCalledTimes(2);
      expect(getRemoteSessionActivity('rs1', 'dev1')).toBeUndefined();
    } finally {
      unresponsiveDevicesStore.clearAll();
      removeRemoteSessionActivityEntry('rs1', 'dev1');
    }
  });
});

describe('sessionAttentionStore restart persistence (done only)', () => {
  beforeEach(() => {
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      notificationClearSessionAttention: ipcClearMock,
      notificationMarkSessionAttention: ipcMarkMock,
      deviceLink: { invoke: deviceLinkInvokeMock },
    };
    window.localStorage.clear();
  });
  afterEach(() => {
    clearSessionAttentionMany(['p-done', 'p-wait', 'p-err', 'p-seen'], { intent: 'explicit' });
    setDataOwnerGeneration(null);
    window.localStorage.clear();
    vi.clearAllMocks();
  });

  it('restores unread completions for the same account without replaying reminders', async () => {
    setDataOwnerGeneration('att-alice', 1);
    addSessionAttention('p-done', 'done');
    addSessionAttention('p-wait', 'awaiting');
    addSessionAttention('p-err', 'done');
    addSessionAttention('p-err', 'error');
    addSessionAttention('p-seen', 'done');
    clearSessionAttention('p-seen');

    // reset-modules: sessionAttentionStore 的内存角标表与已读回账号集合（模拟应用重启）
    vi.resetModules();
    const fresh = await import('@/lib/sessionAttentionStore');
    ipcMarkMock.mockClear();
    fresh.hydrateSessionAttentionForOwner('att-bob');
    expect(fresh.getSessionAttentionKind('p-done')).toBeUndefined();
    fresh.hydrateSessionAttentionForOwner('att-alice');
    expect(fresh.getSessionAttentionKind('p-done')).toBe('done');
    expect(fresh.getSessionAttentionKind('p-wait')).toBeUndefined();
    expect(fresh.getSessionAttentionKind('p-err')).toBeUndefined();
    expect(fresh.getSessionAttentionKind('p-seen')).toBeUndefined();
    expect(ipcMarkMock).not.toHaveBeenCalled();
  });

  it('explicit mark-as-read drops a persisted dot this window never loaded', async () => {
    setDataOwnerGeneration('att-alice', 1);
    addSessionAttention('p-done', 'done');

    // reset-modules: 模拟另一个窗口(内存里没有 p-done,也未读回)
    vi.resetModules();
    const other = await import('@/lib/sessionAttentionStore');
    (await import('@/contexts/dataOwnerGeneration')).setDataOwnerGeneration('att-alice', 1);
    other.clearSessionAttention('p-done', { intent: 'explicit' });

    // reset-modules: 模拟应用重启后读回
    vi.resetModules();
    const fresh = await import('@/lib/sessionAttentionStore');
    fresh.hydrateSessionAttentionForOwner('att-alice');
    expect(fresh.getSessionAttentionKind('p-done')).toBeUndefined();
  });

  it('a read broadcast from main drops a persisted dot this window never loaded', async () => {
    setDataOwnerGeneration('att-alice', 1);
    addSessionAttention('p-done', 'done');

    // reset-modules: 模拟另一个窗口(内存里没有 p-done,也未读回)
    vi.resetModules();
    const other = await import('@/lib/sessionAttentionStore');
    (await import('@/contexts/dataOwnerGeneration')).setDataOwnerGeneration('att-alice', 1);
    other.applyMainSessionAttentionCleared('p-done', 'passive');

    // reset-modules: 模拟应用重启后读回
    vi.resetModules();
    const fresh = await import('@/lib/sessionAttentionStore');
    fresh.hydrateSessionAttentionForOwner('att-alice');
    expect(fresh.getSessionAttentionKind('p-done')).toBeUndefined();
  });
});

describe('sessionAttentionStore and remoteSessionActivityStore 4-hour error TTL', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      notificationClearSessionAttention: ipcClearMock,
      notificationMarkSessionAttention: ipcMarkMock,
      deviceLink: { invoke: deviceLinkInvokeMock },
    };
  });

  afterEach(() => {
    clearSessionAttentionMany(['exp-1', 'exp-2', 'exp-done'], { intent: 'explicit' });
    removeRemoteSessionActivityForDevice('dev-exp');
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it('auto-clears local error attention after 4 hours without extending on idempotent re-marks', async () => {
    const { SESSION_ERROR_ATTENTION_TTL_MS } = await import('@cindy/maker-shared/session-activity');
    addSessionAttention('exp-1', 'error');
    expect(getSessionAttentionKind('exp-1')).toBe('error');

    vi.advanceTimersByTime(SESSION_ERROR_ATTENTION_TTL_MS / 2);
    addSessionAttention('exp-1', 'error');
    expect(getSessionAttentionKind('exp-1')).toBe('error');

    vi.advanceTimersByTime(SESSION_ERROR_ATTENTION_TTL_MS / 2 - 1);
    expect(getSessionAttentionKind('exp-1')).toBe('error');

    ipcClearMock.mockClear();
    vi.advanceTimersByTime(1);
    expect(getSessionAttentionKind('exp-1')).toBeUndefined();
    expect(ipcClearMock).toHaveBeenCalledWith('exp-1', 'explicit');
  });

  it('refreshes the 4-hour error deadline when a newer occurredAtMs is supplied and cancels timer on non-error transition', async () => {
    const { SESSION_ERROR_ATTENTION_TTL_MS } = await import('@cindy/maker-shared/session-activity');
    addSessionAttention('exp-2', 'error');
    addSessionAttention('exp-done', 'error');

    vi.advanceTimersByTime(SESSION_ERROR_ATTENTION_TTL_MS / 2);
    addSessionAttention('exp-2', 'error', undefined, { occurredAtMs: Date.now() });
    addSessionAttention('exp-done', 'done');

    vi.advanceTimersByTime(SESSION_ERROR_ATTENTION_TTL_MS / 2);
    expect(getSessionAttentionKind('exp-2')).toBe('error');
    expect(getSessionAttentionKind('exp-done')).toBe('done');

    vi.advanceTimersByTime(SESSION_ERROR_ATTENTION_TTL_MS / 2);
    expect(getSessionAttentionKind('exp-2')).toBeUndefined();
    expect(getSessionAttentionKind('exp-done')).toBe('done');
  });

  it('keeps interruption attention after a terminal error deadline would have elapsed', async () => {
    const { SESSION_ERROR_ATTENTION_TTL_MS } = await import('@cindy/maker-shared/session-activity');
    addSessionAttention('exp-1', 'error');
    addSessionAttention('exp-1', 'error', undefined, { expires: false });
    addSessionAttention('exp-1', 'error');
    ipcClearMock.mockClear();

    vi.advanceTimersByTime(SESSION_ERROR_ATTENTION_TTL_MS);
    expect(getSessionAttentionKind('exp-1')).toBe('error');
    expect(ipcClearMock).not.toHaveBeenCalled();
  });

  it.each(['legacy', 'timestamp', 'future'])('expires remote errors at the original deadline without a remote clear frame (%s)', async (source) => {
    const { SESSION_ERROR_ATTENTION_TTL_MS } = await import('@cindy/maker-shared/session-activity');
    const remainingMs = source === 'timestamp' ? 60_000 : SESSION_ERROR_ATTENTION_TTL_MS;
    const firstTurnStartedAt = Date.now() - 1000;
    const activity = {
      sessionId: 'rs-exp',
      phase: 'error',
      attention: true,
      compactDetail: 'boom',
      ...(source === 'timestamp' ? { lastActivityAtMs: Date.now() - SESSION_ERROR_ATTENTION_TTL_MS + remainingMs } : {}),
      ...(source === 'future' ? { lastActivityAtMs: Date.now() + 5 * 60 * 60 * 1000 } : {}),
    };
    applyRemoteSessionActivity('dev-exp', activity, firstTurnStartedAt);
    expect(getRemoteSessionActivity('rs-exp', 'dev-exp')?.phase).toBe('error');

    vi.advanceTimersByTime(remainingMs - 1);
    applyRemoteSessionActivity('dev-exp', { ...activity, compactDetail: 'replayed error' }, firstTurnStartedAt);
    expect(getRemoteSessionActivity('rs-exp', 'dev-exp')?.phase).toBe('error');

    vi.advanceTimersByTime(1);
    expect(getRemoteSessionActivity('rs-exp', 'dev-exp')).toBeUndefined();
    applyRemoteSessionActivity('dev-exp', activity, firstTurnStartedAt);
    expect(getRemoteSessionActivity('rs-exp', 'dev-exp')).toBeUndefined();

    if (source === 'legacy') {
      reconcileRemoteLegacyErrorTurn('dev-exp', {
        id: 'rs-exp', activeTurnStartedAt: firstTurnStartedAt, lastTurnEndedAt: firstTurnStartedAt + 1,
      });
      expect(getRemoteSessionActivity('rs-exp', 'dev-exp')).toBeUndefined();
      reconcileRemoteLegacyErrorTurn('dev-exp', {
        id: 'rs-exp', activeTurnStartedAt: Date.now() - 1000, lastTurnEndedAt: Date.now(),
      });
      expect(getRemoteSessionActivity('rs-exp', 'dev-exp')?.phase).toBe('error');
    }

    applyRemoteSessionActivity('dev-exp', { ...activity, phase: 'running', attention: false });
    applyRemoteSessionActivity('dev-exp', { ...activity, lastActivityAtMs: undefined });
    expect(getRemoteSessionActivity('rs-exp', 'dev-exp')?.phase).toBe('error');
  });
});

describe('markSessionUnread manual unread and active-view hold', () => {
  beforeEach(() => {
    setDataOwnerGeneration('manual-unread-owner', 1);
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      notificationClearSessionAttention: ipcClearMock,
      notificationMarkSessionAttention: ipcMarkMock,
      deviceLink: { invoke: deviceLinkInvokeMock },
    };
  });

  afterEach(() => {
    clearSessionAttentionMany(['mu-closed', 'mu-open', 'mu-remote', 'mu-shared'], { intent: 'explicit' });
    clearSessionAttentionMany(['mu-remote', 'mu-shared'], { intent: 'explicit', deviceId: 'dev-mu' });
    clearSessionAttentionMany(['mu-shared'], { intent: 'explicit', deviceId: 'dev-a' });
    clearSessionAttentionMany(['mu-shared'], { intent: 'explicit', deviceId: 'dev-b' });
    remoteProjectsStore.setDeviceSessions('dev-mu', 'Dev', []);
    vi.clearAllMocks();
  });

  it('marks a non-viewed read session unread and clears it on later passive open', () => {
    expect(markSessionUnread('mu-closed')).toBe(true);
    expect(getSessionAttentionKind('mu-closed')).toBe('done');
    expect(isManualUnreadHeld('mu-closed')).toBe(false);
    expect(ipcMarkMock).toHaveBeenCalledWith('mu-closed');

    expect(markSessionUnread('mu-closed')).toBe(false);

    expect(clearSessionAttention('mu-closed')).toBe(true);
    expect(hasSessionAttention('mu-closed')).toBe(false);
    expect(ipcClearMock).toHaveBeenCalledWith('mu-closed', 'passive');
  });

  it('protects a currently viewed session from passive clears until it is left or explicitly cleared', () => {
    const leaveView = registerActiveViewedSession('mu-open');
    expect(markSessionUnread('mu-open')).toBe(true);
    expect(getSessionAttentionKind('mu-open')).toBe('done');
    expect(isManualUnreadHeld('mu-open')).toBe(true);
    ipcClearMock.mockClear();

    expect(clearSessionAttention('mu-open')).toBe(false);
    expect(clearSessionAttentionMany(['mu-open'])).toBe(0);
    clearSystemSessionAttention('mu-open', 'passive');
    applyMainSessionAttentionCleared('mu-open', 'passive');
    expect(getSessionAttentionKind('mu-open')).toBe('done');
    expect(ipcClearMock).not.toHaveBeenCalled();

    leaveView();
    expect(isManualUnreadHeld('mu-open')).toBe(false);
    expect(getSessionAttentionKind('mu-open')).toBe('done');

    expect(clearSessionAttention('mu-open')).toBe(true);
    expect(hasSessionAttention('mu-open')).toBe(false);
    expect(ipcClearMock).toHaveBeenCalledWith('mu-open', 'passive');
  });

  it('clears a held manual unread on explicit clear or hold release', () => {
    const leaveView = registerActiveViewedSession('mu-open');
    markSessionUnread('mu-open');
    expect(clearSessionAttention('mu-open', { intent: 'explicit' })).toBe(true);
    expect(hasSessionAttention('mu-open')).toBe(false);
    expect(isManualUnreadHeld('mu-open')).toBe(false);

    markSessionUnread('mu-open');
    expect(isManualUnreadHeld('mu-open')).toBe(true);
    releaseManualUnreadHold('mu-open');
    expect(clearSessionAttention('mu-open')).toBe(true);
    expect(hasSessionAttention('mu-open')).toBe(false);

    markSessionUnread('mu-open');
    addSessionAttention('s2', 'error');
    expect(clearSessionAttentionMany(['mu-open', 's2'], { releaseManualHold: true })).toBe(1);
    expect(hasSessionAttention('mu-open')).toBe(false);
    expect(hasSessionAttention('s2')).toBe(true);
    clearSessionAttention('s2', { intent: 'explicit' });
    leaveView();
  });

  it('isolates remote manual unread across devices and syncs via remote RPC with rollback and hold release on running', async () => {
    deviceLinkInvokeMock.mockResolvedValue({ marked: true, completionToken: 'manual:remote-a' });
    expect(markSessionUnread('mu-shared', { deviceId: 'dev-a' })).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(deviceLinkInvokeMock).toHaveBeenCalledWith('dev-a', 'notification:mark-session-unread', ['mu-shared']);
    expect(getRemoteSessionActivity('mu-shared', 'dev-a')).toMatchObject({
      phase: 'completed',
      attention: true,
      completionToken: 'manual:remote-a',
      completionNotification: 'silent',
    });
    expect(getRemoteSessionActivity('mu-shared', 'dev-b')).toBeUndefined();
    expect(getSessionAttentionKind('mu-shared')).toBeUndefined();
    expect(hasSessionAttention('mu-shared')).toBe(false);

    deviceLinkInvokeMock.mockResolvedValueOnce({ marked: true, completionToken: 'manual:remote-b' });
    expect(markSessionUnread('mu-shared', { deviceId: 'dev-b' })).toBe(true);
    expect(markSessionUnread('mu-shared')).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(getRemoteSessionActivity('mu-shared', 'dev-b')?.completionToken).toBe('manual:remote-b');
    expect(getSessionAttentionKind('mu-shared')).toBe('done');

    expect(clearSessionAttention('mu-shared', { deviceId: 'dev-b' })).toBe(true);
    expect(getRemoteSessionActivity('mu-shared', 'dev-b')).toBeUndefined();
    expect(getRemoteSessionActivity('mu-shared', 'dev-a')?.completionToken).toBe('manual:remote-a');
    expect(getSessionAttentionKind('mu-shared')).toBe('done');

    expect(clearSessionAttention('mu-shared')).toBe(true);
    expect(getSessionAttentionKind('mu-shared')).toBeUndefined();
    expect(getRemoteSessionActivity('mu-shared', 'dev-a')?.completionToken).toBe('manual:remote-a');

    expect(clearSessionAttention('mu-shared', { deviceId: 'dev-a' })).toBe(true);
    expect(getRemoteSessionActivity('mu-shared', 'dev-a')).toBeUndefined();

    deviceLinkInvokeMock.mockResolvedValueOnce({ marked: false });
    expect(markSessionUnread('mu-refused', { deviceId: 'dev-a', holdWhileViewed: true })).toBe(true);
    expect(getRemoteSessionActivity('mu-refused', 'dev-a')?.attention).toBe(true);
    expect(isManualUnreadHeld('mu-refused', 'dev-a')).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(getRemoteSessionActivity('mu-refused', 'dev-a')).toBeUndefined();
    expect(isManualUnreadHeld('mu-refused', 'dev-a')).toBe(false);

    const leaveDevA = registerActiveViewedSession('mu-run', 'dev-a');
    const leaveDevB = registerActiveViewedSession('mu-run', 'dev-b');
    deviceLinkInvokeMock.mockResolvedValue({ marked: true, completionToken: 'manual:run' });
    expect(markSessionUnread('mu-run', { deviceId: 'dev-a' })).toBe(true);
    expect(markSessionUnread('mu-run', { deviceId: 'dev-b' })).toBe(true);
    expect(isManualUnreadHeld('mu-run', 'dev-a')).toBe(true);
    expect(isManualUnreadHeld('mu-run', 'dev-b')).toBe(true);
    applyRemoteSessionActivity('dev-a', {
      sessionId: 'mu-run',
      phase: 'running',
      attention: false,
      compactDetail: 'Working',
    });
    expect(isManualUnreadHeld('mu-run', 'dev-a')).toBe(false);
    expect(isManualUnreadHeld('mu-run', 'dev-b')).toBe(true);
    leaveDevA();
    leaveDevB();
    removeRemoteSessionActivityEntry('mu-run', 'dev-a');
    removeRemoteSessionActivityEntry('mu-run', 'dev-b');
    removeRemoteSessionActivityEntry('mu-shared', 'dev-a');
    removeRemoteSessionActivityEntry('mu-shared', 'dev-b');
  });

  it('applies main-originated manual unread without downgrading error or awaiting states', () => {
    const leaveViewed = registerActiveViewedSession('mu-sync-local');
    applyMainSessionAttentionMarked('mu-sync-local');
    expect(getSessionAttentionKind('mu-sync-local')).toBe('done');
    expect(isManualUnreadHeld('mu-sync-local')).toBe(true);
    leaveViewed();
    clearSessionAttention('mu-sync-local', { intent: 'explicit' });

    addSessionAttention('mu-err-guard', 'error');
    applyMainSessionAttentionMarked('mu-err-guard');
    expect(getSessionAttentionKind('mu-err-guard')).toBe('error');
    clearSessionAttention('mu-err-guard', { intent: 'explicit' });
  });

  it('scopes active-view holds by device and releases hold when viewed source becomes hidden', () => {
    const leaveDevA = registerActiveViewedSession('mu-shared', 'dev-a');
    expect(markSessionUnread('mu-shared', { deviceId: 'dev-a' })).toBe(true);
    expect(markSessionUnread('mu-shared', { deviceId: 'dev-b' })).toBe(true);
    expect(isManualUnreadHeld('mu-shared', 'dev-a')).toBe(true);
    expect(isManualUnreadHeld('mu-shared', 'dev-b')).toBe(false);

    expect(clearSessionAttention('mu-shared', { deviceId: 'dev-a' })).toBe(false);
    expect(clearSessionAttention('mu-shared', { deviceId: 'dev-b' })).toBe(true);
    expect(getRemoteSessionActivity('mu-shared', 'dev-a')?.phase).toBe('completed');

    leaveDevA();
    expect(isManualUnreadHeld('mu-shared', 'dev-a')).toBe(false);
    expect(clearSessionAttention('mu-shared', { deviceId: 'dev-a' })).toBe(true);
    removeRemoteSessionActivityEntry('mu-shared', 'dev-a');
    removeRemoteSessionActivityEntry('mu-shared', 'dev-b');

    const owner = getDataOwnerGeneration();
    const stopVisibleSource = registerViewedSessionSource('mu-open', 'desktop', owner, {
      visible: true,
    });
    expect(markSessionUnread('mu-open')).toBe(true);
    expect(isManualUnreadHeld('mu-open')).toBe(true);
    stopVisibleSource();

    const stopHiddenSource = registerViewedSessionSource('mu-open', 'desktop', owner, {
      visible: false,
    });
    expect(isManualUnreadHeld('mu-open')).toBe(false);
    expect(clearSessionAttention('mu-open')).toBe(true);
    stopHiddenSource();
  });

  it('clears an open local task green dot on confirmed cross-device passive clear while keeping local passive protection', async () => {
    const leaveViewedOnA = registerActiveViewedSession('mu-cross-open');
    const markUnreadMock = vi.fn().mockResolvedValueOnce({
      marked: true,
      completionToken: 'manual:a-open-1',
    });
    const prevApi = (window as unknown as { electronAPI?: Record<string, unknown> }).electronAPI;
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      ...prevApi,
      notificationMarkSessionUnread: markUnreadMock,
    };
    try {
      expect(markSessionUnread('mu-cross-open')).toBe(true);
      await Promise.resolve();
      expect(markUnreadMock).toHaveBeenCalledWith('mu-cross-open');
      expect(getSessionAttentionKind('mu-cross-open')).toBe('done');
      expect(isManualUnreadHeld('mu-cross-open')).toBe(true);

      expect(clearSessionAttention('mu-cross-open', { intent: 'passive' })).toBe(false);
      applyMainSessionAttentionCleared('mu-cross-open', 'passive');
      expect(getSessionAttentionKind('mu-cross-open')).toBe('done');
      expect(isManualUnreadHeld('mu-cross-open')).toBe(true);

      applyMainSessionAttentionCleared('mu-cross-open', 'passive', {
        completionToken: 'manual:older',
        fromRemote: true,
      });
      expect(getSessionAttentionKind('mu-cross-open')).toBe('done');
      expect(isManualUnreadHeld('mu-cross-open')).toBe(true);

      applyRemoteSessionActivity('dev-a', {
        sessionId: 'mu-cross-open',
        phase: 'completed',
        attention: true,
        compactDetail: '',
        completionToken: 'manual:a-open-1',
        completionNotification: 'silent',
      });
      deviceLinkInvokeMock.mockResolvedValueOnce(undefined);
      expect(clearSessionAttention('mu-cross-open', { intent: 'passive', deviceId: 'dev-a' })).toBe(true);
      expect(getRemoteSessionActivity('mu-cross-open', 'dev-a')?.attention).toBeFalsy();
      expect(deviceLinkInvokeMock).toHaveBeenCalledWith(
        'dev-a',
        'notification:clear-session-attention',
        ['mu-cross-open', 'passive', 'manual:a-open-1'],
      );

      applyMainSessionAttentionCleared('mu-cross-open', 'passive', {
        completionToken: 'manual:a-open-1',
        fromRemote: true,
      });
      expect(getSessionAttentionKind('mu-cross-open')).toBeUndefined();
      expect(isManualUnreadHeld('mu-cross-open')).toBe(false);
    } finally {
      (window as unknown as { electronAPI: unknown }).electronAPI = prevApi;
      leaveViewedOnA();
      removeRemoteSessionActivityEntry('mu-cross-open', 'dev-a');
    }
  });

  it('restricts local mark-unread rollback and token writes to the originating request', async () => {
    const leaveViewed = registerActiveViewedSession('mu-local-race');
    const firstMark = Promise.withResolvers<{ marked: boolean; completionToken?: string }>();
    const secondMark = Promise.withResolvers<{ marked: boolean; completionToken?: string }>();
    const markUnreadMock = vi
      .fn()
      .mockReturnValueOnce(firstMark.promise)
      .mockReturnValueOnce(secondMark.promise);
    const prevApi = (window as unknown as { electronAPI?: Record<string, unknown> }).electronAPI;
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      ...prevApi,
      notificationMarkSessionUnread: markUnreadMock,
    };
    try {
      expect(markSessionUnread('mu-local-race')).toBe(true);
      expect(clearSessionAttention('mu-local-race', { intent: 'explicit' })).toBe(true);
      expect(markSessionUnread('mu-local-race')).toBe(true);

      secondMark.resolve({ marked: true, completionToken: 'manual:second-ok' });
      await Promise.resolve();
      await Promise.resolve();

      firstMark.resolve({ marked: false });
      await Promise.resolve();
      await Promise.resolve();

      expect(getSessionAttentionKind('mu-local-race')).toBe('done');
      expect(isManualUnreadHeld('mu-local-race')).toBe(true);

      applyMainSessionAttentionCleared('mu-local-race', 'passive', {
        completionToken: 'manual:second-ok',
        fromRemote: true,
      });
      expect(getSessionAttentionKind('mu-local-race')).toBeUndefined();
      expect(isManualUnreadHeld('mu-local-race')).toBe(false);
    } finally {
      (window as unknown as { electronAPI: unknown }).electronAPI = prevApi;
      leaveViewed();
    }
  });

  it('resolves confirmed token from an in-flight remote mark before dispatching an immediate clear', async () => {
    const pendingMark = Promise.withResolvers<{ marked: boolean; completionToken?: string }>();
    deviceLinkInvokeMock.mockReset();
    deviceLinkInvokeMock.mockImplementation((_deviceId, channel) => {
      if (channel === 'notification:mark-session-unread') return pendingMark.promise;
      return Promise.resolve(undefined);
    });

    expect(markSessionUnread('mu-pending-clear', { deviceId: 'dev-a' })).toBe(true);
    expect(clearSessionAttention('mu-pending-clear', { intent: 'explicit', deviceId: 'dev-a' })).toBe(true);

    expect(deviceLinkInvokeMock).toHaveBeenCalledTimes(1);
    expect(deviceLinkInvokeMock).toHaveBeenCalledWith(
      'dev-a',
      'notification:mark-session-unread',
      ['mu-pending-clear'],
    );

    pendingMark.resolve({ marked: true, completionToken: 'manual:remote-confirmed-1' });
    await vi.waitFor(() => {
      expect(deviceLinkInvokeMock).toHaveBeenCalledWith(
        'dev-a',
        'notification:clear-session-attention',
        ['mu-pending-clear', 'explicit', 'manual:remote-confirmed-1'],
      );
    });

    removeRemoteSessionActivityEntry('mu-pending-clear', 'dev-a');

    remoteProjectsStore.setDeviceSessions('dev-a', 'Mac A', [
      { id: 'mu-pending-indexed', title: 'Indexed', updatedAt: '2026-12-12T00:00:00.000Z' } as never,
    ]);
    const pendingIndexedMark = Promise.withResolvers<{ marked: boolean; completionToken?: string }>();
    deviceLinkInvokeMock.mockReset();
    deviceLinkInvokeMock.mockImplementation((_deviceId, channel) => {
      if (channel === 'notification:mark-session-unread') return pendingIndexedMark.promise;
      return Promise.resolve(undefined);
    });
    expect(markSessionUnread('mu-pending-indexed', { deviceId: 'dev-a' })).toBe(true);
    expect(clearSessionAttention('mu-pending-indexed', { intent: 'explicit', deviceId: 'dev-a' })).toBe(true);
    pendingIndexedMark.resolve({ marked: true, completionToken: 'manual:remote-confirmed-2' });
    await vi.waitFor(() => {
      expect(deviceLinkInvokeMock).toHaveBeenCalledWith(
        'dev-a',
        'notification:clear-session-attention',
        ['mu-pending-indexed', 'explicit', 'manual:remote-confirmed-2'],
      );
    });
    removeRemoteSessionActivityEntry('mu-pending-indexed', 'dev-a');
    remoteProjectsStore.setDeviceSessions('dev-a', 'Mac A', []);
  });

  it('dispatches waiting indexed clear when host pushes mark confirmation before RPC resolves, and scopes remote hold rollback to the failed mark', async () => {
    remoteProjectsStore.setDeviceSessions('dev-a', 'Mac A', [
      { id: 'mu-push-first', title: 'Push First', updatedAt: '2026-12-12T00:00:00.000Z' } as never,
    ]);
    const pendingPushMark = Promise.withResolvers<{ marked: boolean; completionToken?: string }>();
    deviceLinkInvokeMock.mockReset();
    deviceLinkInvokeMock.mockImplementation((_deviceId, channel) => {
      if (channel === 'notification:mark-session-unread') return pendingPushMark.promise;
      return Promise.resolve(undefined);
    });

    expect(markSessionUnread('mu-push-first', { deviceId: 'dev-a' })).toBe(true);
    expect(clearSessionAttention('mu-push-first', { intent: 'explicit', deviceId: 'dev-a' })).toBe(true);

    applyRemoteSessionActivity('dev-a', {
      sessionId: 'mu-push-first',
      phase: 'completed',
      attention: true,
      compactDetail: '',
      completionToken: 'manual:pushed-before-reply',
      completionNotification: 'silent',
    });
    expect(getRemoteSessionActivity('mu-push-first', 'dev-a')?.completionToken).toBe(
      'manual:pushed-before-reply',
    );

    pendingPushMark.resolve({ marked: true, completionToken: 'manual:pushed-before-reply' });
    await vi.waitFor(() => {
      expect(deviceLinkInvokeMock).toHaveBeenCalledWith(
        'dev-a',
        'notification:clear-session-attention',
        ['mu-push-first', 'explicit', 'manual:pushed-before-reply'],
      );
    });
    expect(getRemoteSessionActivity('mu-push-first', 'dev-a')?.attention).toBeFalsy();
    removeRemoteSessionActivityEntry('mu-push-first', 'dev-a');
    remoteProjectsStore.setDeviceSessions('dev-a', 'Mac A', []);

    const leaveRemoteViewed = registerActiveViewedSession('mu-remote-hold-race', 'dev-a');
    const firstRemoteMark = Promise.withResolvers<{ marked: boolean; completionToken?: string }>();
    const secondRemoteMark = Promise.withResolvers<{ marked: boolean; completionToken?: string }>();
    let markCall = 0;
    deviceLinkInvokeMock.mockReset();
    deviceLinkInvokeMock.mockImplementation((_deviceId, channel) => {
      if (channel === 'notification:mark-session-unread') {
        markCall += 1;
        return markCall === 1 ? firstRemoteMark.promise : secondRemoteMark.promise;
      }
      return Promise.resolve(undefined);
    });

    expect(markSessionUnread('mu-remote-hold-race', { deviceId: 'dev-a' })).toBe(true);
    expect(clearSessionAttention('mu-remote-hold-race', { intent: 'explicit', deviceId: 'dev-a' })).toBe(true);
    expect(markSessionUnread('mu-remote-hold-race', { deviceId: 'dev-a' })).toBe(true);
    expect(isManualUnreadHeld('mu-remote-hold-race', 'dev-a')).toBe(true);

    firstRemoteMark.resolve({ marked: false });
    await Promise.resolve();
    await Promise.resolve();
    expect(isManualUnreadHeld('mu-remote-hold-race', 'dev-a')).toBe(true);
    expect(getRemoteSessionActivity('mu-remote-hold-race', 'dev-a')?.attention).toBe(true);

    secondRemoteMark.resolve({ marked: true, completionToken: 'manual:second-remote' });
    await Promise.resolve();
    await Promise.resolve();
    expect(clearSessionAttention('mu-remote-hold-race', { intent: 'passive', deviceId: 'dev-a' })).toBe(false);
    expect(isManualUnreadHeld('mu-remote-hold-race', 'dev-a')).toBe(true);

    leaveRemoteViewed();
    removeRemoteSessionActivityEntry('mu-remote-hold-race', 'dev-a');
  });
});

describe('clearSystemSessionAttention dismissReadCompletions opt-in', () => {
  beforeEach(() => {
    setDataOwnerGeneration('dismiss-read-owner', 1);
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      notificationClearSessionAttention: ipcClearMock,
      notificationMarkSessionAttention: ipcMarkMock,
      deviceLink: { invoke: deviceLinkInvokeMock },
    };
  });

  afterEach(() => {
    vi.useRealTimers();
    clearSessionAttentionMany(['local-view', 'remote-idx', 'held-view', 'exp-focus', 'exp-timer'], { intent: 'explicit' });
    remoteProjectsStore.setDeviceSessions('dev-dismiss', 'Remote', []);
    vi.clearAllMocks();
  });

  it('forwards dismissReadCompletions only for unheld local sessions', () => {
    remoteProjectsStore.setDeviceSessions('dev-dismiss', 'Remote', [
      { id: 'remote-idx', title: 'Remote', updatedAt: 1 } as never,
    ]);
    clearSystemSessionAttention('local-view', 'passive', undefined, { dismissReadCompletions: true });
    expect(ipcClearMock).toHaveBeenCalledWith('local-view', 'passive', undefined, { dismissReadCompletions: true });

    ipcClearMock.mockClear();
    clearSystemSessionAttention('remote-idx', 'passive', undefined, { dismissReadCompletions: true });
    expect(ipcClearMock).toHaveBeenCalledWith('remote-idx', 'passive');

    ipcClearMock.mockClear();
    const leaveView = registerActiveViewedSession('held-view');
    markSessionUnread('held-view');
    clearSystemSessionAttention('held-view', 'passive', undefined, { dismissReadCompletions: true });
    expect(ipcClearMock).not.toHaveBeenCalled();
    leaveView();
  });

  it('omits dismissReadCompletions on stale error expiry triggered by timer or window focus', () => {
    vi.useFakeTimers();
    const now = Date.now();
    addSessionAttention('exp-timer', 'error', undefined, { occurredAtMs: now });
    ipcClearMock.mockClear();
    vi.advanceTimersByTime(4 * 60 * 60 * 1000);
    expect(ipcClearMock).toHaveBeenCalledExactlyOnceWith('exp-timer', 'explicit');

    addSessionAttention('exp-focus', 'error', undefined, { occurredAtMs: Date.now() });
    ipcClearMock.mockClear();
    vi.setSystemTime(Date.now() + 4 * 60 * 60 * 1000);
    window.dispatchEvent(new Event('focus'));
    expect(ipcClearMock).toHaveBeenCalledExactlyOnceWith('exp-focus', 'explicit');
  });

  it('forwards dismissReadCompletions through clearSessionAttention only for unheld local sessions', () => {
    addSessionAttention('local-view', 'done');
    ipcClearMock.mockClear();
    expect(clearSessionAttention('local-view', { intent: 'passive', dismissReadCompletions: true })).toBe(true);
    expect(ipcClearMock).toHaveBeenCalledExactlyOnceWith('local-view', 'passive', undefined, {
      dismissReadCompletions: true,
    });

    addSessionAttention('local-view', 'done');
    ipcClearMock.mockClear();
    expect(clearSessionAttention('local-view', { intent: 'passive' })).toBe(true);
    expect(ipcClearMock).toHaveBeenCalledExactlyOnceWith('local-view', 'passive');

    remoteProjectsStore.setDeviceSessions('dev-dismiss', 'Remote', [
      { id: 'remote-idx', title: 'Remote', updatedAt: 1 } as never,
    ]);
    addSessionAttention('remote-idx', 'done');
    ipcClearMock.mockClear();
    expect(clearSessionAttention('remote-idx', { intent: 'passive', dismissReadCompletions: true })).toBe(true);
    expect(ipcClearMock).toHaveBeenCalledExactlyOnceWith('remote-idx', 'passive');

    ipcClearMock.mockClear();
    expect(clearSessionAttention('local-view', {
      intent: 'passive',
      deviceId: 'dev-dismiss',
      dismissReadCompletions: true,
    })).toBe(false);
    expect(ipcClearMock).not.toHaveBeenCalled();

    const leaveView = registerActiveViewedSession('held-view');
    markSessionUnread('held-view');
    ipcClearMock.mockClear();
    expect(clearSessionAttention('held-view', { intent: 'passive', dismissReadCompletions: true })).toBe(false);
    expect(ipcClearMock).not.toHaveBeenCalled();
    leaveView();
  });
});
