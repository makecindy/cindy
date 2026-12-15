// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';

import {
  applyRemoteSessionActivity,
  clearRemoteSessionActivity,
} from '@/features/device-link/remoteSessionActivityStore';
import type { Session } from '@/lib/ccAgent.types';
import {
  addSessionAttention,
  clearSessionAttentionMany,
  getSessionAttentionSnapshot,
} from '@/lib/sessionAttentionStore';
import { worktreeCreationStore } from '@/lib/worktreeCreationStore';
import { __resetAgentIslandActivityForTests } from '@/state/agentIslandActivity';
import { filterSidebarTasks } from '../sidebarTaskFilters';
import { useTaskCreatedHideAttentionSignals } from '../useTaskCreatedHideAttentionSignals';

function makeChildSession(id: string, extra: Partial<Session> = {}): Session {
  return {
    id,
    userId: '',
    title: id,
    workingDir: '/repo',
    projectDir: '/repo',
    workspaceKind: 'project',
    model: 'claude-sonnet-4-6',
    effort: 'high',
    permissionMode: 'ask',
    status: 'active',
    sdkSessionId: null,
    totalTokenUsage: 0,
    totalCostUsd: 0,
    contextTokens: 0,
    contextWindow: 0,
    agentKind: 'cc',
    createdAt: '2026-11-30T10:00:00.000Z',
    updatedAt: '2026-11-30T10:00:00.000Z',
    createdBySession: { kind: 'session', sessionId: 'parent', title: 'Parent' },
    ...extra,
  } as Session;
}

afterEach(() => {
  clearSessionAttentionMany([...getSessionAttentionSnapshot()]);
  clearRemoteSessionActivity();
  worktreeCreationStore.reset();
  __resetAgentIslandActivityForTests();
});

describe('useTaskCreatedHideAttentionSignals', () => {
  it('subscribes to nothing and does not rerender when hideTaskCreated is disabled', () => {
    let renders = 0;
    const { result, unmount } = renderHook(() => {
      renders++;
      return useTaskCreatedHideAttentionSignals(false);
    });
    expect(result.current).toBeUndefined();
    expect(renders).toBe(1);

    act(() => {
      addSessionAttention('s-1', 'done');
      addSessionAttention('s-2', 'awaiting');
      applyRemoteSessionActivity('dev-a', {
        sessionId: 'r-1',
        phase: 'needs-interaction',
        compactDetail: 'Approve',
        attention: true,
      });
      worktreeCreationStore.set('w-1', { status: 'failed', name: 'wt', error: 'boom' });
    });

    expect(result.current).toBeUndefined();
    expect(renders).toBe(1);
    unmount();
  });

  it('ignores non-actionable done and remote streaming ticks while updating immediately on waiting/error signals', () => {
    let renders = 0;
    const { result, unmount } = renderHook(() => {
      renders++;
      return useTaskCreatedHideAttentionSignals(true);
    });
    const baseline = result.current;
    const baselineRenders = renders;
    expect(baseline).toBeDefined();

    act(() => {
      addSessionAttention('done-task', 'done');
      applyRemoteSessionActivity('dev-a', {
        sessionId: 'r-stream',
        phase: 'running',
        compactDetail: 'Token 1',
        attention: false,
      });
      applyRemoteSessionActivity('dev-a', {
        sessionId: 'r-stream',
        phase: 'running',
        compactDetail: 'Token 2',
        attention: false,
      });
      applyRemoteSessionActivity('dev-a', {
        sessionId: 'r-done',
        phase: 'completed',
        compactDetail: 'Finished',
        attention: true,
      });
      worktreeCreationStore.set('wt-creating', { status: 'creating', name: 'wt' });
    });

    expect(result.current).toBe(baseline);
    expect(renders).toBe(baselineRenders);

    act(() => {
      worktreeCreationStore.set('wt-child', { status: 'failed', name: 'wt', error: 'git failed' });
      applyRemoteSessionActivity('dev-a', {
        sessionId: 'r-child',
        phase: 'needs-interaction',
        compactDetail: 'Permission needed',
        attention: true,
      });
    });

    expect(result.current).not.toBe(baseline);
    const kept = filterSidebarTasks(
      [
        makeChildSession('wt-child'),
        makeChildSession('r-child', { deviceLinkDeviceId: 'dev-a' }),
        makeChildSession('r-done', { deviceLinkDeviceId: 'dev-a' }),
        makeChildSession('done-task'),
      ],
      { hideAutomations: false, hideIm: false, hideTaskCreated: true, creators: 'all', lastActivity: 'all' },
      new Map(),
      Date.now(),
      result.current,
    );
    expect(kept.map((s) => s.id)).toEqual(['wt-child', 'r-child']);
    unmount();
  });
});
