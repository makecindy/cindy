import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ refresh: vi.fn<(id: string) => Promise<boolean>>() }));
vi.mock('@/lib/makerChatStore', () => ({ makerChatStore: { refreshPendingInteractions: mocks.refresh } }));

import {
  beginDecisionSubmission,
  claimDecisionSubmissions,
  DECISION_SETTLE_MS,
  finishDecisionSubmission,
  getDecisionSubmission,
  isDecisionSettling,
  releaseDecisionChecks,
  releaseDecisionSubmissions,
  resetCompanionDecisionStoreForTests,
  syncDecisionChecks,
  type DecisionCheckTarget,
} from '../companionDecisionStore';
import { projectCompanionDecisions } from '../companionDecisions';

const owner = Symbol('list');
const other = Symbol('chat');
const target = (extra: Partial<DecisionCheckTarget> = {}): DecisionCheckTarget => ({
  key: ':s', sessionId: 's', waiting: true, hasContent: false, remote: false, reachable: true, generation: '0', ...extra,
});

beforeEach(() => {
  vi.useFakeTimers();
  mocks.refresh.mockReset().mockResolvedValue(true);
  resetCompanionDecisionStoreForTests();
});
afterEach(() => vi.useRealTimers());

describe('decision checks', () => {
  it('reads the content once per waiting episode, shared by the list and the main chat', () => {
    syncDecisionChecks(owner, [target()]);
    syncDecisionChecks(other, [target()]);
    syncDecisionChecks(owner, [target()]);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(60_000);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    syncDecisionChecks(owner, [target({ generation: '1' })]);
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });

  it('never asks a computer it cannot attribute the session to', () => {
    syncDecisionChecks(owner, [target({ remote: true, reachable: false })]);
    expect(mocks.refresh).not.toHaveBeenCalled();
    syncDecisionChecks(owner, [target({ remote: true })]);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
  });

  it('hides a just answered session until the lagging flag drops, then shows it again if it persists', () => {
    const waitingSource = {
      sessionId: 's', contentSessionId: 's', deviceId: null, deviceName: null, title: 's', waiting: true,
    };
    syncDecisionChecks(owner, [target({ hasContent: true })]);
    expect(isDecisionSettling(':s')).toBe(false);
    expect(isDecisionSettling(':s', true)).toBe(false);
    expect(isDecisionSettling(':s', false)).toBe(true);
    expect(projectCompanionDecisions([waitingSource], () => null, isDecisionSettling).decisions).toEqual([]);
    syncDecisionChecks(owner, [target()]);
    expect(isDecisionSettling(':s')).toBe(true);
    expect(isDecisionSettling(':s', false)).toBe(true);
    expect(projectCompanionDecisions([waitingSource], () => null, isDecisionSettling).decisions).toEqual([]);
    vi.advanceTimersByTime(DECISION_SETTLE_MS);
    expect(isDecisionSettling(':s')).toBe(false);
    expect(isDecisionSettling(':s', false)).toBe(false);
    expect(projectCompanionDecisions([waitingSource], () => null, isDecisionSettling).decisions).toHaveLength(1);
  });

  it('forgets a session only when nobody watches it any more', () => {
    syncDecisionChecks(owner, [target()]);
    syncDecisionChecks(other, [target()]);
    releaseDecisionChecks(owner);
    syncDecisionChecks(other, [target()]);
    expect(mocks.refresh).toHaveBeenCalledTimes(1);
    releaseDecisionChecks(other);
    syncDecisionChecks(owner, [target()]);
    expect(mocks.refresh).toHaveBeenCalledTimes(2);
  });
});

describe('decision submissions', () => {
  it('accepts one answer and reopens only after the item is confirmed to be still waiting', async () => {
    const answer = { kind: 'allow' } as const;
    claimDecisionSubmissions(owner, [':s:p']);
    expect(beginDecisionSubmission(':s:p', answer)).toBe(true);
    expect(beginDecisionSubmission(':s:p', answer)).toBe(false);
    finishDecisionSubmission(':s:p', 'unconfirmed');
    expect(beginDecisionSubmission(':s:p', answer)).toBe(false);

    mocks.refresh.mockResolvedValue(false);
    syncDecisionChecks(owner, [target({ hasContent: true })]);
    await vi.advanceTimersByTimeAsync(0);
    expect(getDecisionSubmission(':s:p')?.status).toBe('unconfirmed');

    mocks.refresh.mockResolvedValue(true);
    syncDecisionChecks(owner, [target({ hasContent: true, generation: 'focus' })]);
    await vi.advanceTimersByTimeAsync(0);
    expect(getDecisionSubmission(':s:p')?.status).toBe('retry');
    expect(beginDecisionSubmission(':s:p', answer)).toBe(true);
  });

  it('forgets a settled submission once neither the list nor a panel shows it', () => {
    claimDecisionSubmissions(owner, [':s:p']);
    beginDecisionSubmission(':s:p', { kind: 'allow' });
    releaseDecisionSubmissions(owner);
    expect(getDecisionSubmission(':s:p')?.status).toBe('submitting');
    finishDecisionSubmission(':s:p', 'accepted');
    expect(getDecisionSubmission(':s:p')).toBeUndefined();
  });

  it('keeps an unconfirmed answer locked while its computer is away, until a check succeeds', async () => {
    syncDecisionChecks(owner, [target({ hasContent: true })]);
    beginDecisionSubmission(':s:p', { kind: 'allow' });
    finishDecisionSubmission(':s:p', 'unconfirmed');
    expect(getDecisionSubmission(':s:p')?.status).toBe('unconfirmed');
    releaseDecisionChecks(owner);
    claimDecisionSubmissions(owner, []);
    expect(beginDecisionSubmission(':s:p', { kind: 'allow' })).toBe(false);

    mocks.refresh.mockResolvedValue(false);
    claimDecisionSubmissions(owner, [':s:p']);
    syncDecisionChecks(owner, [target({ hasContent: true })]);
    await vi.advanceTimersByTimeAsync(0);
    expect(beginDecisionSubmission(':s:p', { kind: 'allow' })).toBe(false);

    mocks.refresh.mockResolvedValue(true);
    syncDecisionChecks(owner, [target({ hasContent: true, generation: 'back' })]);
    await vi.advanceTimersByTimeAsync(0);
    expect(getDecisionSubmission(':s:p')?.status).toBe('retry');
    claimDecisionSubmissions(owner, []);
    expect(getDecisionSubmission(':s:p')).toBeUndefined();
  });
});
