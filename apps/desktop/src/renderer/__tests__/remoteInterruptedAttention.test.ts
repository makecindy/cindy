import { describe, expect, it, vi } from 'vitest';
import {
  projectSidebarSessionActivity,
  resolveSidebarRightStatus,
} from '../features/cc-agent/sidebar/sidebarRightStatus';
import { resolveCollapsedAttention } from '../features/cc-agent/sidebar/projectCollapsedAttention';

const awaitingAnswer = vi.hoisted(() => new Set<string>());
vi.mock('@/hooks/usePendingAlertAttention', () => ({
  isInterruptedAwaitingAnswer: (sessionId: string) => awaitingAnswer.has(sessionId),
}));

const interruption = {
  status: 'active',
  activeTurnStartedAt: 1000,
  interruptedTurnStartedAt: 1000,
  lastTurnEndedAt: 900,
};

describe('persisted interruption on remote Desktop', () => {
  it('honors the remote host question without a local card and keeps real errors visible', () => {
    const session = { ...interruption, id: 'remote', deviceLinkDeviceId: 'host', interruptedAwaitingAnswerAt: 1000 };
    expect(resolveSidebarRightStatus(projectSidebarSessionActivity({
      sessionId: session.id,
      interruption: session,
      attentionKind: undefined,
      isUrgentFromContext: false,
      isRunning: false,
      hasAttentionNotification: false,
    }))).toBe('awaiting');
    const input = {
      sessions: [session],
      runningSessionIds: new Set<string>(),
      notifications: new Set<string>(),
      attentionKinds: new Map(),
      urgentSessionIds: new Set<string>(),
      remotePhaseOf: () => undefined,
    };
    expect(resolveCollapsedAttention(input)).toEqual({ tone: null, errorSessionIds: [] });
    expect(resolveCollapsedAttention({ ...input, remotePhaseOf: () => 'error' }))
      .toEqual({ tone: 'error', errorSessionIds: ['remote'] });
  });

  it('keeps the red dot after reading without relying on the local notification store', () => {
    const input = {
      sessionId: 'remote',
      interruption,
      attentionKind: undefined,
      isUrgentFromContext: false,
      isRunning: false,
      hasAttentionNotification: false,
    };
    expect(resolveSidebarRightStatus(projectSidebarSessionActivity(input))).toBe('error');
    expect(
      resolveSidebarRightStatus(
        projectSidebarSessionActivity({
          ...input,
          interruption: { ...interruption, lastTurnEndedAt: 1000 },
        }),
      ),
    ).toBe('time');
  });

  it('exposes an older interrupted child in collapsed projects and automation groups', () => {
    const input = {
      sessions: [{ id: 'old', ...interruption }, { id: 'new' }],
      runningSessionIds: new Set<string>(),
      notifications: new Set<string>(),
      attentionKinds: new Map(),
      urgentSessionIds: new Set<string>(),
      remotePhaseOf: () => undefined,
    };
    expect(resolveCollapsedAttention(input)).toEqual({ tone: 'error', errorSessionIds: ['old'] });
    expect(
      resolveCollapsedAttention({
        ...input,
        sessions: [{ id: 'old', ...interruption, lastTurnEndedAt: 1000 }],
      }),
    ).toEqual({ tone: null, errorSessionIds: [] });
  });

  it('shows an interruption that stopped on an unanswered question as waiting, until a new turn', () => {
    awaitingAnswer.add('asking');
    try {
      const input = {
        sessionId: 'asking',
        interruption,
        attentionKind: undefined,
        isUrgentFromContext: false,
        isRunning: false,
        hasAttentionNotification: false,
      };
      expect(resolveSidebarRightStatus(projectSidebarSessionActivity(input))).toBe('awaiting');
      expect(resolveSidebarRightStatus(projectSidebarSessionActivity({
        ...input,
        interruption: { ...interruption, activeTurnStartedAt: 2000 },
        isRunning: true,
      }))).toBe('running');
      expect(resolveCollapsedAttention({
        sessions: [{ id: 'asking', ...interruption }],
        runningSessionIds: new Set<string>(),
        notifications: new Set<string>(),
        attentionKinds: new Map(),
        urgentSessionIds: new Set<string>(),
        remotePhaseOf: () => undefined,
      })).toEqual({ tone: null, errorSessionIds: [] });
    } finally {
      awaitingAnswer.clear();
    }
  });
});
