// @vitest-environment jsdom

import { renderHook, waitFor } from '@testing-library/react';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { dotToneOf } from '@/features/cc-agent/lib/sessionLampAggregation';
import { projectSidebarSessionActivity, resolveSessionRowRightStatus } from '@/features/cc-agent/sidebar/sidebarRightStatus';
import { isRestoredAwaitingQuestion, useRestoredAwaitingQuestions } from '../restoredAwaitingQuestions';

let restored = ['s1'];
let changed: () => void = () => undefined;
const original = window.electronAPI;
window.electronAPI = {
  ...original,
  agentIsland: {
    ...original?.agentIsland,
    listRestoredAwaitingQuestions: vi.fn(() => Promise.resolve(restored)),
    onRestoredAwaitingQuestionsChanged: vi.fn((cb: () => void) => { changed = cb; return () => undefined; }),
  },
} as typeof window.electronAPI;
afterAll(() => { window.electronAPI = original; });

const row = (restoredAwaitingQuestion?: boolean) => resolveSessionRowRightStatus(projectSidebarSessionActivity({
  sessionId: 's1', attentionKind: undefined, isUrgentFromContext: false, isRunning: false, hasAttentionNotification: false,
  ...(restoredAwaitingQuestion === undefined ? {} : { restoredAwaitingQuestion }),
}), false);

describe('restored awaiting questions in the sidebar', () => {
  it('shows the existing waiting dot on the row and the collapsed lamp, without touching other summaries', async () => {
    setDataOwnerGeneration('owner-a', 1);
    expect(row()).toBe(row(false));
    renderHook(() => useRestoredAwaitingQuestions());
    await waitFor(() => expect(isRestoredAwaitingQuestion('s1')).toBe(true));
    expect(row(true)).toBe('awaiting');
    expect(row()).not.toBe('awaiting');
    expect(dotToneOf('s1', new Set(), new Map(), new Set())).toBe('awaiting');
    expect(dotToneOf('s1', new Set(['s1']), new Map(), new Set())).toBe('awaiting');
    expect(dotToneOf('s2', new Set(), new Map(), new Set())).toBeNull();
    expect(dotToneOf('s2', new Set(['s2']), new Map(), new Set())).toBe('done');
  });

  it('shows a running task as running, and the restored dot again once the turn ends unanswered', () => {
    const status = (isRunning: boolean, currentTurnActive = false) => resolveSessionRowRightStatus(projectSidebarSessionActivity({
      sessionId: 's1', attentionKind: undefined, isUrgentFromContext: false, isRunning, hasAttentionNotification: false,
      restoredAwaitingQuestion: true, ...(currentTurnActive ? { liveActivity: { phase: 'running', currentTurnActive } } : {}),
    }), false);
    expect(status(true)).toBe('running');
    expect(status(false, true)).toBe('running');
    expect(status(false)).toBe('awaiting');
  });

  it('follows the main process when the list changes and forgets it on an account switch', async () => {
    restored = [];
    changed();
    await waitFor(() => expect(isRestoredAwaitingQuestion('s1')).toBe(false));
    restored = ['s1'];
    changed();
    await waitFor(() => expect(isRestoredAwaitingQuestion('s1')).toBe(true));
    restored = [];
    setDataOwnerGeneration('owner-b', 2);
    expect(isRestoredAwaitingQuestion('s1')).toBe(false);
  });
});
