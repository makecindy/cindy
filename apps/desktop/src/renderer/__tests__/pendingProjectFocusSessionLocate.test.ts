// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mockListSessions = vi.hoisted(() => vi.fn());
vi.mock('@/lib/sessionService', () => ({ list: mockListSessions }));

import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { sessionsStore } from '@/lib/sessionsStore';
import type { Session } from '@/lib/ccAgent.types';
import {
  cancelSupersededSessionLocate,
  consumeAutomaticSessionRouteRestore,
  consumePendingProjectFocus,
  consumeSessionLinkActivation,
  consumeSidebarSessionNavigation,
  createSessionNavigationSuppression,
  getPendingProjectFocus,
  locateDirectSessionRoute,
  markAutomaticSessionRouteRestore,
  markSessionLinkActivation,
  markSidebarSessionNavigation,
  ordinarySessionTargetFromRoute,
  pendingFocusMatchesSession,
  requestProjectFocus,
  shouldLocateDirectSessionRoute,
  usePendingProjectFocus,
} from '@/state/pendingProjectFocus';

afterEach(() => {
  consumePendingProjectFocus();
  sessionsStore.reset();
  mockListSessions.mockReset();
});

function localSession(id: string, extra?: Partial<Session>): Session {
  return {
    id,
    title: id,
    agentKind: 'cc',
    status: 'active',
    workingDir: null,
    createdAt: '2026-07-30T00:00:00.000Z',
    updatedAt: '2026-07-30T00:00:00.000Z',
    ...extra,
  } as Session;
}

function remoteSession(id: string, extra?: Partial<Session>): Session {
  return {
    id,
    title: id,
    status: 'active',
    workingDir: '/remote/project',
    ...extra,
  } as Session;
}

describe('session-only project focus requests', () => {
  it('records a locate request that carries only a session id', () => {
    requestProjectFocus('', { sessionId: 'session-1' });
    const pending = getPendingProjectFocus();
    expect(pending?.workingDir).toBe('');
    expect(pending?.sessionId).toBe('session-1');
    const firstNonce = pending?.nonce;
    requestProjectFocus('', { sessionId: 'session-1' });
    expect(getPendingProjectFocus()?.nonce).toBeGreaterThan(firstNonce ?? 0);
  });

  it('ignores requests with neither a working dir nor a session id', () => {
    requestProjectFocus('/some/project');
    const before = getPendingProjectFocus();
    requestProjectFocus('');
    expect(getPendingProjectFocus()).toBe(before);
  });

  it('delivers a request made before any subscriber mounts, once consumed it stays cleared', () => {
    requestProjectFocus('', { sessionId: 'pre-mount-1' });
    const first = renderHook(() => usePendingProjectFocus());
    expect(first.result.current?.sessionId).toBe('pre-mount-1');
    act(() => {
      consumePendingProjectFocus();
    });
    expect(first.result.current).toBeNull();
    first.unmount();
    const second = renderHook(() => usePendingProjectFocus());
    expect(second.result.current).toBeNull();
    second.unmount();
  });

  it('delivers a request made while unmounted to the next mount', () => {
    const first = renderHook(() => usePendingProjectFocus());
    first.unmount();
    requestProjectFocus('', { sessionId: 'while-unmounted-1' });
    const second = renderHook(() => usePendingProjectFocus());
    expect(second.result.current?.sessionId).toBe('while-unmounted-1');
    second.unmount();
  });

  it('keeps working-dir requests working', () => {
    requestProjectFocus('/some/project', { sessionId: 'session-2' });
    expect(getPendingProjectFocus()?.workingDir).toBe('/some/project');
    expect(getPendingProjectFocus()?.sessionId).toBe('session-2');
  });
});

describe('device-aware session locate requests', () => {
  it('records a remote device identity and normalizes an explicit local device away', () => {
    requestProjectFocus('', { sessionId: 'session-1', deviceId: 'device-1' });
    expect(getPendingProjectFocus()).toMatchObject({ sessionId: 'session-1', deviceId: 'device-1' });
    requestProjectFocus('', { sessionId: 'session-1', deviceId: 'local' });
    expect(getPendingProjectFocus()?.deviceId).toBeUndefined();
    requestProjectFocus('/some/project');
    expect(getPendingProjectFocus()?.deviceId).toBeUndefined();
  });

  it('matches a session only when both its id and its device identity agree', () => {
    expect(pendingFocusMatchesSession({ sessionId: 's1' }, { id: 's1', deviceLinkDeviceId: null })).toBe(true);
    expect(pendingFocusMatchesSession({ sessionId: 's1' }, { id: 's1' })).toBe(true);
    expect(pendingFocusMatchesSession({ sessionId: 's1', deviceId: 'dev' }, { id: 's1', deviceLinkDeviceId: 'dev' })).toBe(true);
    expect(pendingFocusMatchesSession({ sessionId: 's1', deviceId: 'dev' }, { id: 's1', deviceLinkDeviceId: null })).toBe(false);
    expect(pendingFocusMatchesSession({ sessionId: 's1' }, { id: 's1', deviceLinkDeviceId: 'dev' })).toBe(false);
    expect(pendingFocusMatchesSession({ sessionId: 's1', deviceId: 'dev' }, { id: 's1', deviceLinkDeviceId: 'other' })).toBe(false);
    expect(pendingFocusMatchesSession({ sessionId: 's1', deviceId: 'dev' }, { id: 's2', deviceLinkDeviceId: 'dev' })).toBe(false);
    const directoryFocus: { sessionId?: string; deviceId?: string } = {};
    expect(pendingFocusMatchesSession(directoryFocus, { id: 's1' })).toBe(false);
    expect(pendingFocusMatchesSession(null, { id: 's1' })).toBe(false);
  });

  it('reads the target session and device from ordinary session routes', () => {
    expect(ordinarySessionTargetFromRoute('/cc-agent/session-1')).toEqual({ sessionId: 'session-1' });
    expect(ordinarySessionTargetFromRoute('/cc-agent/orca/session-1')).toEqual({ sessionId: 'session-1' });
    expect(ordinarySessionTargetFromRoute('/cc-agent/lead-1?worker=worker-1')).toEqual({ sessionId: 'lead-1' });
    expect(ordinarySessionTargetFromRoute('/cc-agent/session-1?device=device-1')).toEqual({
      sessionId: 'session-1',
      deviceId: 'device-1',
    });
    expect(ordinarySessionTargetFromRoute('/cc-agent/session-1?device=local')).toEqual({ sessionId: 'session-1' });
    expect(ordinarySessionTargetFromRoute('/cc-agent/new')).toBeNull();
    expect(ordinarySessionTargetFromRoute('/cc-agent/scheduled')).toBeNull();
    expect(ordinarySessionTargetFromRoute('/cc-agent/files/session-1')).toBeNull();
    expect(ordinarySessionTargetFromRoute('/cc-agent/orca/new')).toBeNull();
    expect(ordinarySessionTargetFromRoute('/bots/bot-a')).toBeNull();
    expect(ordinarySessionTargetFromRoute('/settings')).toBeNull();
  });

  it('cancels a superseded session locate when another route or device commits', () => {
    requestProjectFocus('', { sessionId: 'session-1', deviceId: 'device-1' });
    cancelSupersededSessionLocate('/cc-agent/session-1?device=device-1');
    expect(getPendingProjectFocus()?.sessionId).toBe('session-1');
    cancelSupersededSessionLocate('/cc-agent/session-2?device=device-1');
    expect(getPendingProjectFocus()).toBeNull();

    requestProjectFocus('', { sessionId: 'session-1', deviceId: 'device-1' });
    cancelSupersededSessionLocate('/cc-agent/session-1');
    expect(getPendingProjectFocus()).toBeNull();

    requestProjectFocus('', { sessionId: 'session-1', deviceId: 'device-1' });
    cancelSupersededSessionLocate('/cc-agent/session-1?device=device-2');
    expect(getPendingProjectFocus()).toBeNull();

    requestProjectFocus('', { sessionId: 'session-1' });
    cancelSupersededSessionLocate('/cc-agent/session-1?device=local');
    expect(getPendingProjectFocus()?.sessionId).toBe('session-1');
    cancelSupersededSessionLocate('/settings');
    expect(getPendingProjectFocus()).toBeNull();
  });

  it('keeps a lead session locate when its route with worker query commits', () => {
    requestProjectFocus('', { sessionId: 'lead-1' });
    cancelSupersededSessionLocate('/cc-agent/lead-1?worker=worker-1');
    expect(getPendingProjectFocus()?.sessionId).toBe('lead-1');
  });

  it('resolves an implicit remote origin for routes without a device query', () => {
    remoteProjectsStore.setDeviceSessions('device-1', 'Remote device', [
      remoteSession('remote-session-1'),
    ]);
    try {
      locateDirectSessionRoute('/cc-agent/remote-session-1');
      expect(getPendingProjectFocus()).toMatchObject({
        workingDir: '',
        sessionId: 'remote-session-1',
        deviceId: 'device-1',
      });
      expect(pendingFocusMatchesSession(getPendingProjectFocus(), {
        id: 'remote-session-1',
        deviceLinkDeviceId: 'device-1',
      })).toBe(true);
      expect(pendingFocusMatchesSession(getPendingProjectFocus(), {
        id: 'remote-session-1',
        deviceLinkDeviceId: null,
      })).toBe(false);
      consumePendingProjectFocus();

      locateDirectSessionRoute('/cc-agent/remote-session-1?device=device-2');
      expect(getPendingProjectFocus()).toMatchObject({
        sessionId: 'remote-session-1',
        deviceId: 'device-2',
      });
      consumePendingProjectFocus();

      locateDirectSessionRoute('/cc-agent/remote-session-1?device=local');
      expect(getPendingProjectFocus()?.sessionId).toBe('remote-session-1');
      expect(getPendingProjectFocus()?.deviceId).toBeUndefined();
      consumePendingProjectFocus();

      locateDirectSessionRoute('/cc-agent/local-session-1');
      expect(getPendingProjectFocus()?.sessionId).toBe('local-session-1');
      expect(getPendingProjectFocus()?.deviceId).toBeUndefined();
      consumePendingProjectFocus();

      requestProjectFocus('', { sessionId: 'remote-session-1' });
      expect(getPendingProjectFocus()).toMatchObject({
        sessionId: 'remote-session-1',
        deviceId: 'device-1',
      });
      consumePendingProjectFocus();

      requestProjectFocus('', { sessionId: 'remote-session-1', deviceId: 'local' });
      expect(getPendingProjectFocus()?.sessionId).toBe('remote-session-1');
      expect(getPendingProjectFocus()?.deviceId).toBeUndefined();    } finally {
      remoteProjectsStore.removeDevice('device-1');
    }
  });

  it('refreshes an implicit remote origin when the remote catalog loads after the request', () => {
    requestProjectFocus('', { sessionId: 'late-remote-1' });
    expect(getPendingProjectFocus()).toMatchObject({ sessionId: 'late-remote-1' });
    expect(getPendingProjectFocus()?.deviceId).toBeUndefined();
    try {
      remoteProjectsStore.setDeviceSessions('device-late-1', 'Late device', [
        remoteSession('late-remote-1'),
      ]);
      expect(getPendingProjectFocus()).toMatchObject({
        sessionId: 'late-remote-1',
        deviceId: 'device-late-1',
      });
      expect(pendingFocusMatchesSession(getPendingProjectFocus(), {
        id: 'late-remote-1',
        deviceLinkDeviceId: 'device-late-1',
      })).toBe(true);
      consumePendingProjectFocus();
      expect(getPendingProjectFocus()).toBeNull();
    } finally {
      remoteProjectsStore.removeDevice('device-late-1');
    }
  });

  it('refreshes an implicit direct session route when the remote catalog loads later', () => {
    locateDirectSessionRoute('/cc-agent/late-remote-2');
    expect(getPendingProjectFocus()).toMatchObject({ sessionId: 'late-remote-2' });
    expect(getPendingProjectFocus()?.deviceId).toBeUndefined();
    try {
      remoteProjectsStore.setDeviceSessions('device-late-2', 'Late device', [
        remoteSession('late-remote-2'),
      ]);
      expect(getPendingProjectFocus()).toMatchObject({
        sessionId: 'late-remote-2',
        deviceId: 'device-late-2',
      });
      consumePendingProjectFocus();
    } finally {
      remoteProjectsStore.removeDevice('device-late-2');
    }
  });

  it('retargets an implicit locate from a cached remote origin when the local row hydrates', async () => {
    remoteProjectsStore.setDeviceSessions('device-hydrate-1', 'Cached device', [
      remoteSession('shared-hydrate-1'),
    ]);
    const { result } = renderHook(() => usePendingProjectFocus());
    try {
      act(() => {
        requestProjectFocus('', { sessionId: 'shared-hydrate-1' });
      });
      expect(result.current).toMatchObject({
        sessionId: 'shared-hydrate-1',
        deviceId: 'device-hydrate-1',
      });
      mockListSessions.mockResolvedValue([localSession('shared-hydrate-1')]);
      await act(async () => {
        await sessionsStore.ensureByFilter('active');
      });
      expect(result.current?.sessionId).toBe('shared-hydrate-1');
      expect(result.current?.deviceId).toBeUndefined();
      expect(pendingFocusMatchesSession(result.current, {
        id: 'shared-hydrate-1',
        deviceLinkDeviceId: null,
      })).toBe(true);
      expect(pendingFocusMatchesSession(result.current, {
        id: 'shared-hydrate-1',
        deviceLinkDeviceId: 'device-hydrate-1',
      })).toBe(false);
    } finally {
      remoteProjectsStore.removeDevice('device-hydrate-1');
    }
  });

  it('keeps watching a late-resolved remote origin until local hydration arrives', async () => {
    requestProjectFocus('', { sessionId: 'late-hydrate-2' });
    try {
      act(() => {
        remoteProjectsStore.setDeviceSessions('device-hydrate-2', 'Late device', [
          remoteSession('late-hydrate-2'),
        ]);
      });
      expect(getPendingProjectFocus()).toMatchObject({
        sessionId: 'late-hydrate-2',
        deviceId: 'device-hydrate-2',
      });
      mockListSessions.mockResolvedValue([localSession('late-hydrate-2')]);
      await act(async () => {
        await sessionsStore.ensureByFilter('active');
      });
      expect(getPendingProjectFocus()?.sessionId).toBe('late-hydrate-2');
      expect(getPendingProjectFocus()?.deviceId).toBeUndefined();
    } finally {
      remoteProjectsStore.removeDevice('device-hydrate-2');
    }
  });

  it('notifies usePendingProjectFocus subscribers when the implicit origin resolves', () => {
    const { result } = renderHook(() => usePendingProjectFocus());
    act(() => {
      requestProjectFocus('', { sessionId: 'late-remote-3' });
    });
    expect(result.current?.deviceId).toBeUndefined();
    try {
      act(() => {
        remoteProjectsStore.setDeviceSessions('device-late-3', 'Late device', [
          remoteSession('late-remote-3'),
        ]);
      });
      expect(result.current).toMatchObject({ sessionId: 'late-remote-3', deviceId: 'device-late-3' });
      act(() => {
        consumePendingProjectFocus();
      });
      expect(result.current).toBeNull();
    } finally {
      remoteProjectsStore.removeDevice('device-late-3');
    }
  });

  it('keeps explicit local requests local when a remote session with the same id loads', () => {
    locateDirectSessionRoute('/cc-agent/shared-1?device=local');
    try {
      remoteProjectsStore.setDeviceSessions('device-late-4', 'Late device', [
        remoteSession('shared-1'),
      ]);
      expect(getPendingProjectFocus()).toMatchObject({ sessionId: 'shared-1' });
      expect(getPendingProjectFocus()?.deviceId).toBeUndefined();
      consumePendingProjectFocus();

      requestProjectFocus('', { sessionId: 'shared-1', deviceId: 'local' });
      expect(getPendingProjectFocus()?.deviceId).toBeUndefined();
      consumePendingProjectFocus();
    } finally {
      remoteProjectsStore.removeDevice('device-late-4');
    }
  });

  it('keeps an explicit local request local when a same-id remote session is already cached', () => {
    remoteProjectsStore.setDeviceSessions('device-cached-local', 'Cached device', [
      remoteSession('shared-cached'),
    ]);
    try {
      requestProjectFocus('', { sessionId: 'shared-cached', deviceId: 'local' });
      expect(getPendingProjectFocus()).toMatchObject({ sessionId: 'shared-cached' });
      expect(getPendingProjectFocus()?.deviceId).toBeUndefined();
      cancelSupersededSessionLocate('/cc-agent/shared-cached?device=local');
      expect(getPendingProjectFocus()?.sessionId).toBe('shared-cached');
      consumePendingProjectFocus();

      requestProjectFocus('', { sessionId: 'shared-cached' });
      expect(getPendingProjectFocus()).toMatchObject({
        sessionId: 'shared-cached',
        deviceId: 'device-cached-local',
      });
    } finally {
      remoteProjectsStore.removeDevice('device-cached-local');
    }
  });

  it('locates the displayed lead row for a worker route', () => {
    remoteProjectsStore.setDeviceSessions('device-1', 'Remote device', [
      remoteSession('remote-lead-1', { orcaRole: 'lead' }),
      remoteSession('remote-worker-1', { orcaRole: 'worker', orcaLeadSessionId: 'remote-lead-1' }),
    ]);
    try {
      locateDirectSessionRoute('/cc-agent/remote-lead-1?worker=remote-worker-1');
      expect(getPendingProjectFocus()).toMatchObject({
        sessionId: 'remote-lead-1',
        deviceId: 'device-1',
      });
      expect(pendingFocusMatchesSession(getPendingProjectFocus(), {
        id: 'remote-lead-1',
        deviceLinkDeviceId: 'device-1',
      })).toBe(true);
      expect(pendingFocusMatchesSession(getPendingProjectFocus(), {
        id: 'remote-worker-1',
        deviceLinkDeviceId: 'device-1',
      })).toBe(false);
    } finally {
      remoteProjectsStore.removeDevice('device-1');
    }
  });

  it('leaves working-directory requests untouched when the route changes', () => {
    requestProjectFocus('/some/project');
    cancelSupersededSessionLocate('/settings');
    expect(getPendingProjectFocus()?.workingDir).toBe('/some/project');
  });

  it('locates a direct session route only when no other focus request is pending', () => {
    locateDirectSessionRoute('/cc-agent/session-1?device=device-1');
    expect(getPendingProjectFocus()).toMatchObject({
      workingDir: '',
      sessionId: 'session-1',
      deviceId: 'device-1',
    });
    locateDirectSessionRoute('/cc-agent/session-2');
    expect(getPendingProjectFocus()?.sessionId).toBe('session-1');
    consumePendingProjectFocus();
    locateDirectSessionRoute('/cc-agent/new');
    expect(getPendingProjectFocus()).toBeNull();
    requestProjectFocus('/some/project');
    locateDirectSessionRoute('/cc-agent/session-1');
    expect(getPendingProjectFocus()?.workingDir).toBe('/some/project');
  });
});

describe('session navigation suppression markers', () => {
  it('suppresses the matching target commit once and expires afterwards', () => {
    const suppression = createSessionNavigationSuppression();
    suppression.markTarget('/cc-agent/start', '/cc-agent/one');
    expect(suppression.consumeCommit('/cc-agent/one')).toBe(true);
    expect(suppression.consumeCommit('/cc-agent/one')).toBe(false);
  });

  it('leaves no marker for a same-path message jump', () => {
    const suppression = createSessionNavigationSuppression();
    suppression.markTarget('/cc-agent/one', '/cc-agent/one');
    expect(suppression.consumeCommit('/cc-agent/one')).toBe(false);
    expect(suppression.consumeCommit('/settings')).toBe(false);
    expect(suppression.consumeCommit('/cc-agent/one')).toBe(false);
  });

  it('expires stale markers when another location commits', () => {
    const suppression = createSessionNavigationSuppression();
    suppression.markTarget('/cc-agent/start', '/cc-agent/one');
    expect(suppression.consumeCommit('/settings')).toBe(false);
    expect(suppression.consumeCommit('/cc-agent/one')).toBe(false);
  });
});

describe('automatic session route restoration suppression', () => {
  afterEach(() => {
    consumeAutomaticSessionRouteRestore('__reset__');
  });

  it('does not locate the initial route committed on renderer reload', () => {
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: null,
      committedPath: '/cc-agent/session-1',
    })).toBe(false);
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: null,
      committedPath: '/cc-agent/session-1?device=device-1',
    })).toBe(false);
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: null,
      committedPath: '/cc-agent/orca/session-1',
    })).toBe(false);
  });

  it('does not locate routes restored from the cc-agent index or marked as automatic restores', () => {
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: '/cc-agent',
      committedPath: '/cc-agent/session-1',
    })).toBe(false);
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: '/cc-agent',
      committedPath: '/cc-agent/session-1?device=device-1',
    })).toBe(false);
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: '/cc-agent',
      committedPath: '/cc-agent/lead-1?worker=worker-1',
    })).toBe(false);
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: '/settings',
      committedPath: '/cc-agent/session-1',
      restored: true,
    })).toBe(false);
  });

  it('still locates explicit session-route navigation', () => {
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: '/settings',
      committedPath: '/cc-agent/session-1',
    })).toBe(true);
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: '/cc-agent/session-0',
      committedPath: '/cc-agent/session-1',
    })).toBe(true);
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: '/cc-agent/new',
      committedPath: '/cc-agent/session-1?device=device-1',
    })).toBe(true);
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: '/cc-agent/session-1',
      committedPath: '/cc-agent/session-1?device=device-1',
    })).toBe(true);
  });

  it('does not re-locate the same session when the route canonicalizes', () => {
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: '/cc-agent/session-1',
      committedPath: '/cc-agent/session-1',
    })).toBe(false);
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: '/cc-agent/orca/lead-1?worker=worker-1',
      committedPath: '/cc-agent/lead-1?worker=worker-1',
    })).toBe(false);
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: '/cc-agent/orca/lead-1',
      committedPath: '/cc-agent/lead-1',
    })).toBe(false);
  });

  it('locates the same session again when an explicit link activation re-enters its route', () => {
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: '/cc-agent/session-1',
      committedPath: '/cc-agent/session-1',
      linkActivated: true,
    })).toBe(true);
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: '/cc-agent/session-1?device=device-1',
      committedPath: '/cc-agent/session-1?device=device-1',
      linkActivated: true,
    })).toBe(true);
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: '/cc-agent/session-1',
      committedPath: '/cc-agent/session-1',
      restored: true,
      linkActivated: true,
    })).toBe(false);
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: '/settings',
      committedPath: '/settings',
      linkActivated: true,
    })).toBe(false);
  });

  it('consumes a link activation marker only for the matching commit', () => {
    markSessionLinkActivation('/cc-agent/session-1');
    expect(consumeSessionLinkActivation('/cc-agent/session-2')).toBe(false);
    expect(consumeSessionLinkActivation('/cc-agent/session-1')).toBe(false);
    markSessionLinkActivation('/cc-agent/session-1');
    expect(consumeSessionLinkActivation('/cc-agent/session-1')).toBe(true);
    expect(consumeSessionLinkActivation('/cc-agent/session-1')).toBe(false);
  });

  it('consumes an automatic restore marker only for the matching commit', () => {
    markAutomaticSessionRouteRestore('/cc-agent/session-1');
    expect(consumeAutomaticSessionRouteRestore('/cc-agent/session-2')).toBe(false);
    expect(consumeAutomaticSessionRouteRestore('/cc-agent/session-1')).toBe(false);
    markAutomaticSessionRouteRestore('/cc-agent/session-1');
    expect(consumeAutomaticSessionRouteRestore('/cc-agent/session-1')).toBe(true);
    expect(consumeAutomaticSessionRouteRestore('/cc-agent/session-1')).toBe(false);
  });

  it('ignores non-session routes when deciding to locate', () => {
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: '/settings',
      committedPath: '/cc-agent/new',
    })).toBe(false);
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: '/settings',
      committedPath: '/cc-agent/scheduled',
    })).toBe(false);
  });

  it('does not locate a direct task switch that originated in the sidebar', () => {
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: '/cc-agent/session-1',
      committedPath: '/cc-agent/session-2',
      sidebarNavigation: true,
    })).toBe(false);
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: '/cc-agent/session-1?device=device-1',
      committedPath: '/cc-agent/session-2?device=device-1',
      sidebarNavigation: true,
    })).toBe(false);
    expect(shouldLocateDirectSessionRoute({
      previousCommittedPath: '/cc-agent/session-1',
      committedPath: '/cc-agent/session-2',
    })).toBe(true);
  });

  it('consumes a sidebar navigation marker only for the matching commit', () => {
    markSidebarSessionNavigation('/cc-agent/session-1');
    expect(consumeSidebarSessionNavigation('/cc-agent/session-2')).toBe(false);
    expect(consumeSidebarSessionNavigation('/cc-agent/session-1')).toBe(false);
    markSidebarSessionNavigation('/cc-agent/session-1');
    expect(consumeSidebarSessionNavigation('/cc-agent/session-1')).toBe(true);
    expect(consumeSidebarSessionNavigation('/cc-agent/session-1')).toBe(false);
  });
});
