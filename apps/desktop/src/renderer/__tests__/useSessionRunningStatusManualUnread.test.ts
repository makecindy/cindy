// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionStatusInfo } from '@/lib/makerChatStore';
import {
  sessionDoneEvent,
  clearSessionAttention,
  clearSessionAttentionMany,
  clearSystemSessionAttention,
  getSessionAttentionKind,
  hasSessionAttention,
  isManualUnreadHeld,
  markSessionUnread,
  registerActiveViewedSession,
  registerViewedSessionSource,
} from '@/lib/sessionAttentionStore';
import { getDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useSessionRunningStatus } from '@/hooks/useSessionRunningStatus';

const storeMock = vi.hoisted(() => ({
  listeners: new Set<() => void>(),
  snapshot: new Map<string, SessionStatusInfo>(),
}));

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: {
    subscribeAll: (listener: () => void) => {
      storeMock.listeners.add(listener);
      return () => {
        storeMock.listeners.delete(listener);
      };
    },
    getRunningSnapshot: () => storeMock.snapshot,
    hasSessionTerminalError: () => false,
    hasSessionRecoveryPending: () => false,
    wasLastStopQuietCompletion: () => false,
    wasLastStopGroupLane: () => false,
    wasLastStopSideTask: () => false,
    hasPausedQueue: () => false,
    getLastGroupTaskReply: () => undefined,
  },
}));

vi.mock('@/hooks/usePendingAlertAttention', () => ({
  noteSessionTurnStartedForAlerts: vi.fn(),
  refreshPendingAlerts: vi.fn(async () => {}),
}));

vi.mock('@/state/agentIslandActivity', () => ({
  ensureAgentIslandActivitySubscribed: vi.fn(),
  isSessionCompletionHeldByAgentIsland: () => false,
}));

function runningInfo(isRunning: boolean): SessionStatusInfo {
  return {
    isRunning,
    hasError: false,
    hasPendingAskUser: false,
    hasPendingPermission: false,
    hasPendingPlanReview: false,
    hasPendingPluginSetup: false,
  };
}

async function emitStatus(snapshot: ReadonlyMap<string, SessionStatusInfo>): Promise<void> {
  await act(async () => {
    storeMock.snapshot = new Map(snapshot);
    for (const listener of storeMock.listeners) listener();
  });
}

describe('useSessionRunningStatus manual unread lifecycle', () => {
  const ipcClearMock = vi.fn(() => Promise.resolve());
  const ipcMarkMock = vi.fn(() => Promise.resolve());

  beforeEach(() => {
    storeMock.snapshot = new Map();
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      notificationClearSessionAttention: ipcClearMock,
      notificationMarkSessionAttention: ipcMarkMock,
    };
  });

  afterEach(() => {
    clearSessionAttentionMany(['s-open', 's-other'], { intent: 'explicit' });
    vi.clearAllMocks();
  });

  it('uses only a stamped completion and keeps unstamped replays unidentifiable', async () => {
    vi.useFakeTimers();
    const hook = renderHook(() => useSessionRunningStatus('s-open'));
    try {
      for (const seq of [1, 1, 2, undefined, undefined]) {
        await emitStatus(new Map([['s-other', runningInfo(true)]]));
        await emitStatus(new Map([['s-other', { ...runningInfo(false),
          completionTurn: seq ? { runtime: 'host', seq } : undefined }]]));
        act(() => { vi.advanceTimersByTime(600); });
        expect(getSessionAttentionKind('s-other')).toBe('done');
        expect(sessionDoneEvent('s-other')).toBe(seq ? JSON.stringify(['turn', 'host', seq]) : undefined);
      }
    } finally {
      hook.unmount();
      vi.useRealTimers();
    }
  });

  it('keeps an open session unread after manual mark, preserves it on switch away, and clears on reopen', () => {
    const view = renderHook(
      ({ activeId }: { activeId: string | undefined }) => useSessionRunningStatus(activeId),
      { initialProps: { activeId: 's-open' as string | undefined } },
    );

    act(() => {
      expect(markSessionUnread('s-open')).toBe(true);
    });
    expect(view.result.current.notifications.has('s-open')).toBe(true);
    expect(getSessionAttentionKind('s-open')).toBe('done');
    ipcClearMock.mockClear();

    act(() => {
      clearSystemSessionAttention('s-open', 'passive');
      view.result.current.clearNotification('s-open');
    });
    expect(view.result.current.notifications.has('s-open')).toBe(true);
    expect(ipcClearMock).not.toHaveBeenCalled();

    view.rerender({ activeId: 's-other' });
    expect(view.result.current.notifications.has('s-open')).toBe(true);

    view.rerender({ activeId: 's-open' });
    expect(view.result.current.notifications.has('s-open')).toBe(false);
    expect(hasSessionAttention('s-open')).toBe(false);
    expect(ipcClearMock).toHaveBeenCalledWith('s-open', 'passive');
  });

  it('clears held manual unread when a new turn starts in the currently open session', async () => {
    const view = renderHook(() => useSessionRunningStatus('s-open'));

    act(() => {
      expect(markSessionUnread('s-open')).toBe(true);
    });
    expect(view.result.current.notifications.has('s-open')).toBe(true);

    await emitStatus(new Map([['s-open', runningInfo(true)]]));
    expect(view.result.current.notifications.has('s-open')).toBe(false);
    expect(hasSessionAttention('s-open')).toBe(false);
  });

  it('releases manual-unread hold when right-sidebar detail view hides while helper hooks stay mounted', () => {
    const helperHook = renderHook(() =>
      useSessionRunningStatus('s-open', { registerViewed: false }),
    );
    const owner = getDataOwnerGeneration();
    const stopActive = registerActiveViewedSession('s-open');
    const stopVisibleSource = registerViewedSessionSource('s-open', 'desktop', owner, {
      visible: true,
    });

    act(() => {
      expect(markSessionUnread('s-open')).toBe(true);
    });
    expect(isManualUnreadHeld('s-open')).toBe(true);
    expect(clearSessionAttention('s-open', { intent: 'passive' })).toBe(false);

    let stopHiddenSource: () => void = () => undefined;
    act(() => {
      stopActive();
      stopVisibleSource();
      stopHiddenSource = registerViewedSessionSource('s-open', 'desktop', owner, {
        visible: false,
      });
    });

    expect(isManualUnreadHeld('s-open')).toBe(false);
    act(() => {
      expect(clearSessionAttention('s-open', { intent: 'passive' })).toBe(true);
    });
    expect(hasSessionAttention('s-open')).toBe(false);

    act(() => {
      stopHiddenSource();
    });
    helperHook.unmount();
  });
});
