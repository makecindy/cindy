import { describe, expect, it } from 'vitest';

import {
  getSessionArchivedActivityAt,
  getSessionInboxActivityAt,
  isSessionErrorAttentionExpired,
  projectSessionActivity,
  SESSION_ERROR_ATTENTION_TTL_MS,
  sessionErrorAttentionCutoffMs,
  sessionWorkflowFromTitle,
} from '../sessionActivity.js';

describe('session activity projection', () => {
  it('uses the lifecycle priority error > waiting > running > completed > idle', () => {
    expect(projectSessionActivity({ sessionId: 's', running: true })).toMatchObject({
      phase: 'running',
      currentTurnActive: true,
    });
    expect(
      projectSessionActivity({ sessionId: 's', running: true, waitingForUser: true }).phase,
    ).toBe('needs-interaction');
    expect(projectSessionActivity({
      sessionId: 's',
      running: true,
      waitingForUser: true,
      terminal: 'error',
    })).toMatchObject({
      phase: 'error',
      currentTurnActive: true,
    });
    expect(projectSessionActivity({
      sessionId: 's',
      livePhase: 'running',
      terminal: 'error',
    })).toMatchObject({
      phase: 'error',
      currentTurnActive: true,
    });
    expect(projectSessionActivity({ sessionId: 's', terminal: 'error' }).phase).toBe('error');
    expect(projectSessionActivity({ sessionId: 's', terminal: 'completed' }).phase).toBe(
      'completed',
    );
    expect(projectSessionActivity({ sessionId: 's' }).phase).toBe('idle');
    expect(projectSessionActivity({ sessionId: 's' }).currentTurnActive).toBe(false);
  });

  it('projects an interrupted unanswered question as waiting and keeps plain interruptions as errors', () => {
    const interruption = {
      status: 'active',
      activeTurnStartedAt: 1000,
      interruptedTurnStartedAt: 1000,
      lastTurnEndedAt: 900,
    };
    expect(projectSessionActivity({ sessionId: 's', interruption })).toMatchObject({
      phase: 'error',
      attention: true,
    });
    expect(projectSessionActivity({
      sessionId: 's',
      interruption: { ...interruption, interruptedAwaitingAnswer: true },
    })).toMatchObject({ phase: 'needs-interaction', attention: false });
    expect(projectSessionActivity({
      sessionId: 's',
      interruption: { ...interruption, interruptedAwaitingAnswer: true, lastTurnEndedAt: 1000 },
    })).toMatchObject({ phase: 'idle', attention: false });
    expect(projectSessionActivity({
      sessionId: 's',
      interruption: { ...interruption, interruptedAwaitingAnswer: true },
      running: true,
    })).toMatchObject({ phase: 'needs-interaction' });
  });

  it('lifts known and unknown title workflow states without rewriting the title', () => {
    expect(sessionWorkflowFromTitle('🔴#2804 会话控制面 · 等拍板')).toEqual({
      key: 'awaiting-user-decision',
      label: '等拍板',
      source: 'title',
      waitingOn: 'user',
    });
    expect(sessionWorkflowFromTitle('🚧#2804 会话控制面 · 待bot')).toEqual({
      key: 'awaiting-bot',
      label: '待bot',
      source: 'title',
      waitingOn: 'automation',
    });
    expect(sessionWorkflowFromTitle('任务 · 等待外部系统')).toEqual({
      key: 'title:等待外部系统',
      label: '等待外部系统',
      source: 'title',
    });
  });

  it('preserves timing, action and graceful-stop control facets', () => {
    expect(
      projectSessionActivity({
        sessionId: 's',
        source: 'live',
        livePhase: 'running',
        startedAtMs: 10,
        lastActivityAtMs: 20,
        currentActionSummary: '  正在测试  ',
        turnGeneration: 3,
        gracefulStopState: 'waiting-for-safe-point',
      }),
    ).toMatchObject({
      phase: 'running',
      startedAtMs: 10,
      lastActivityAtMs: 20,
      currentActionSummary: '正在测试',
      turnGeneration: 3,
      gracefulStopState: 'waiting-for-safe-point',
      source: 'live',
    });
  });

  it('prefers archivedAt over regular activity timestamps and falls back for legacy rows', () => {
    const base = {
      archivedAt: '2026-11-27T10:00:00.000Z',
      lastActivityAt: '2026-11-26T10:00:00.000Z',
      userSendAt: '2026-11-25T10:00:00.000Z',
      updatedAt: '2026-11-24T10:00:00.000Z',
    };
    expect(getSessionArchivedActivityAt(base)).toBe(base.archivedAt);
    expect(getSessionArchivedActivityAt({ ...base, archivedAt: null })).toBe(base.lastActivityAt);
    expect(getSessionArchivedActivityAt({ ...base, archivedAt: undefined, lastActivityAt: null })).toBe(base.userSendAt);
    expect(getSessionArchivedActivityAt({ updatedAt: base.updatedAt })).toBe(base.updatedAt);
    expect(getSessionArchivedActivityAt({ updatedAt: undefined })).toBeUndefined();
  });

  it('orders inbox tasks by delivery, user message, then creation, and ignores background row updates', () => {
    const base = { lastActivityAt: 40, userSendAt: 30, createdAt: 10, updatedAt: 99 };
    expect(getSessionInboxActivityAt(base)).toBe(40);
    expect(getSessionInboxActivityAt({ ...base, lastActivityAt: null })).toBe(30);
    expect(getSessionInboxActivityAt({ ...base, lastActivityAt: null, userSendAt: null })).toBe(10);
    expect(getSessionInboxActivityAt({ ...base, lastActivityAt: undefined, userSendAt: null })).toBe(99);
  });

  it('expires error attention at the shared 4-hour boundary', () => {
    const now = 1_700_000_000_000;
    expect(SESSION_ERROR_ATTENTION_TTL_MS).toBe(4 * 60 * 60 * 1_000);
    expect(sessionErrorAttentionCutoffMs(now)).toBe(now - SESSION_ERROR_ATTENTION_TTL_MS);
    expect(isSessionErrorAttentionExpired(now - SESSION_ERROR_ATTENTION_TTL_MS + 1, now)).toBe(false);
    expect(isSessionErrorAttentionExpired(now - SESSION_ERROR_ATTENTION_TTL_MS, now)).toBe(true);
    expect(isSessionErrorAttentionExpired(now - SESSION_ERROR_ATTENTION_TTL_MS - 1_000, now)).toBe(true);
    expect(isSessionErrorAttentionExpired(null, now)).toBe(false);
    expect(isSessionErrorAttentionExpired(undefined, now)).toBe(false);
    expect(isSessionErrorAttentionExpired(Number.NaN, now)).toBe(false);
  });
});
