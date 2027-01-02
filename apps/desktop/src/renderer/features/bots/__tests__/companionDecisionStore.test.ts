import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  refresh: vi.fn<(id: string) => Promise<boolean>>(),
  peek: vi.fn(),
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: { refreshPendingInteractions: mocks.refresh, peekPendingInteractions: mocks.peek },
}));

import {
  beginDecisionSubmission,
  claimDecisionSubmissions,
  DECISION_SETTLE_MS,
  finishDecisionSubmission,
  getDecisionSubmission,
  isDecisionSettling,
  needsOriginalDecisionTopic,
  releaseDecisionChecks,
  releaseDecisionSubmissions,
  resetCompanionDecisionStoreForTests,
  syncDecisionChecks,
  type DecisionCheckTarget,
} from '../companionDecisionStore';
import { projectCompanionDecisions } from '../companionDecisions';

const owner = Symbol('list');
const other = Symbol('chat');
const approval = { key: ':s:p', contentSessionId: 's', deviceId: null, requestId: 'p' };
const question = { key: ':s:q', contentSessionId: 's', deviceId: null, requestId: 'q' };
const target = (extra: Partial<DecisionCheckTarget> = {}): DecisionCheckTarget => ({
  key: ':s', sessionId: 's', waiting: true, hasContent: false, deviceId: null, reachable: true, generation: '0', ...extra,
});

beforeEach(() => {
  vi.useFakeTimers();
  mocks.refresh.mockReset().mockResolvedValue(true);
  mocks.peek.mockReset().mockReturnValue({ pendingPermissionQueue: [{ requestId: 'p' }] });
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
    syncDecisionChecks(owner, [target({ deviceId: 'pc', reachable: false })]);
    expect(mocks.refresh).not.toHaveBeenCalled();
    syncDecisionChecks(owner, [target({ deviceId: 'pc' })]);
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
    expect(beginDecisionSubmission(approval, answer)).toBe(true);
    expect(beginDecisionSubmission(approval, answer)).toBe(false);
    finishDecisionSubmission(':s:p', 'unconfirmed');
    expect(beginDecisionSubmission(approval, answer)).toBe(false);

    mocks.refresh.mockResolvedValue(false);
    syncDecisionChecks(owner, [target({ hasContent: true })]);
    await vi.advanceTimersByTimeAsync(0);
    expect(getDecisionSubmission(':s:p')?.status).toBe('unconfirmed');

    mocks.refresh.mockResolvedValue(true);
    syncDecisionChecks(owner, [target({ hasContent: true, generation: 'focus' })]);
    await vi.advanceTimersByTimeAsync(0);
    expect(getDecisionSubmission(':s:p')?.status).toBe('retry');
    expect(beginDecisionSubmission(approval, answer)).toBe(true);
  });

  it('forgets a settled submission once neither the list nor a panel shows it', () => {
    claimDecisionSubmissions(owner, [':s:p']);
    beginDecisionSubmission(approval, { kind: 'allow' });
    releaseDecisionSubmissions(owner);
    expect(getDecisionSubmission(':s:p')?.status).toBe('submitting');
    finishDecisionSubmission(':s:p', 'accepted');
    expect(getDecisionSubmission(':s:p')).toBeUndefined();
  });

  it('keeps an unconfirmed answer locked while its computer is away, until a check succeeds', async () => {
    const remoteApproval = { ...approval, deviceId: 'pc', key: 'pc:s:p' };
    const remoteTarget = { key: 'pc:s', deviceId: 'pc', hasContent: true };
    syncDecisionChecks(owner, [target(remoteTarget)]);
    beginDecisionSubmission(remoteApproval, { kind: 'allow' });
    finishDecisionSubmission(remoteApproval.key, 'unconfirmed');
    expect(getDecisionSubmission(remoteApproval.key)?.status).toBe('unconfirmed');
    releaseDecisionChecks(owner);
    claimDecisionSubmissions(owner, []);
    expect(beginDecisionSubmission(remoteApproval, { kind: 'allow' })).toBe(false);

    claimDecisionSubmissions(owner, [remoteApproval.key]);
    mocks.refresh.mockClear();
    syncDecisionChecks(owner, [target({ ...remoteTarget, reachable: false })]);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.refresh).not.toHaveBeenCalled();
    expect(beginDecisionSubmission(remoteApproval, { kind: 'allow' })).toBe(false);

    syncDecisionChecks(owner, [target({ ...remoteTarget, generation: 'back' })]);
    await vi.advanceTimersByTimeAsync(0);
    expect(getDecisionSubmission(remoteApproval.key)?.status).toBe('retry');
    claimDecisionSubmissions(owner, []);
    expect(getDecisionSubmission(remoteApproval.key)?.status).toBe('retry');
    mocks.peek.mockReturnValue(null);
    syncDecisionChecks(owner, [target({ ...remoteTarget, waiting: false, generation: 'cancelled' })]);
    await vi.advanceTimersByTimeAsync(0);
    expect(getDecisionSubmission(remoteApproval.key)).toBeUndefined();
  });

  it('retains a remote retry without its answer text or any effect on a same-ID local request', () => {
    const remoteQuestion = { ...question, key: 'pc:s:q', deviceId: 'pc' };
    const text = { kind: 'text', text: 'answer text' } as const;
    claimDecisionSubmissions(owner, [remoteQuestion.key]);
    expect(beginDecisionSubmission(remoteQuestion, text)).toBe(true);
    finishDecisionSubmission(remoteQuestion.key, 'retry');
    releaseDecisionSubmissions(owner);
    expect(getDecisionSubmission(remoteQuestion.key)).toMatchObject({ status: 'retry', answer: { kind: 'text', text: '' } });
    expect(beginDecisionSubmission(question, text)).toBe(true);
    expect(beginDecisionSubmission(remoteQuestion, text)).toBe(true);
  });

  it('keeps the remote safeguards bounded without discarding an unverified request', () => {
    const request = (id: number) => ({ ...approval, deviceId: 'pc', key: `pc:s:p${id}`, requestId: `p${id}` });
    const answer = { kind: 'allow' } as const;
    for (let i = 0; i < 256; i++) {
      expect(beginDecisionSubmission(request(i), answer)).toBe(true);
      finishDecisionSubmission(request(i).key, 'retry');
    }
    expect(needsOriginalDecisionTopic(request(256))).toBe(true);
    expect(beginDecisionSubmission(request(256), answer)).toBe(false);
    expect(getDecisionSubmission(request(0).key)?.status).toBe('retry');
    expect(beginDecisionSubmission(approval, answer)).toBe(true);
    finishDecisionSubmission(request(0).key, 'ended');
    expect(beginDecisionSubmission(request(256), answer)).toBe(true);
  });

  it('uses a fresh snapshot to distinguish an absent request from a still pending request', async () => {
    const otherApproval = { ...approval, key: ':s:other:p', contentSessionId: 's:other' };
    claimDecisionSubmissions(owner, [':s:p', ':s:q', otherApproval.key]);
    beginDecisionSubmission(approval, { kind: 'allow' });
    beginDecisionSubmission(question, { kind: 'text', text: 'Yes' });
    beginDecisionSubmission(otherApproval, { kind: 'allow' });
    finishDecisionSubmission(':s:p', 'unconfirmed');
    finishDecisionSubmission(':s:q', 'unconfirmed');
    finishDecisionSubmission(otherApproval.key, 'unconfirmed');
    mocks.peek.mockReturnValue({ pendingAskUserQueue: [{ requestId: 'q' }], pendingPermission: { requestId: 'other' } });

    syncDecisionChecks(owner, [target({ waiting: false })]);
    await vi.advanceTimersByTimeAsync(0);

    expect(getDecisionSubmission(':s:q')?.status).toBe('retry');
    expect(getDecisionSubmission(':s:p')?.status).toBe('noLongerPending');
    expect(getDecisionSubmission(otherApproval.key)?.status).toBe('unconfirmed');
    expect(beginDecisionSubmission(approval, { kind: 'allow' })).toBe(false);
  });

  it('does not use a check started before the submission became unconfirmed', async () => {
    const check = Promise.withResolvers<boolean>();
    mocks.refresh.mockReturnValueOnce(check.promise);
    claimDecisionSubmissions(owner, [':s:p']);
    syncDecisionChecks(owner, [target()]);
    beginDecisionSubmission(approval, { kind: 'allow' });
    finishDecisionSubmission(':s:p', 'unconfirmed');
    check.resolve(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(getDecisionSubmission(':s:p')?.status).toBe('unconfirmed');
    expect(mocks.peek).not.toHaveBeenCalled();
  });

  it('does not use a stale snapshot to settle a newer attempt of the same request', async () => {
    const read = Promise.withResolvers<boolean>();
    mocks.refresh.mockReturnValueOnce(read.promise);
    mocks.peek.mockReturnValue(null);
    claimDecisionSubmissions(owner, [approval.key]);
    beginDecisionSubmission(approval, { kind: 'allow' });
    finishDecisionSubmission(approval.key, 'retry');
    syncDecisionChecks(owner, [target()]);
    beginDecisionSubmission(approval, { kind: 'deny' });
    read.resolve(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(getDecisionSubmission(approval.key)).toMatchObject({ status: 'submitting', answer: { kind: 'deny' } });
    expect(mocks.peek).not.toHaveBeenCalled();
  });

  it('ignores a successful read from an earlier connection after the current read fails', async () => {
    const earlierRead = Promise.withResolvers<boolean>();
    mocks.refresh.mockReturnValueOnce(earlierRead.promise).mockResolvedValueOnce(false);
    claimDecisionSubmissions(owner, [approval.key]);
    beginDecisionSubmission(approval, { kind: 'allow' });
    finishDecisionSubmission(approval.key, 'unconfirmed');
    syncDecisionChecks(owner, [target({ deviceId: 'pc' })]);
    syncDecisionChecks(owner, [target({ deviceId: 'pc', reachable: false })]);
    syncDecisionChecks(owner, [target({ deviceId: 'pc' })]);
    await vi.advanceTimersByTimeAsync(0);
    earlierRead.resolve(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(mocks.refresh).toHaveBeenCalledTimes(2);
    expect(getDecisionSubmission(approval.key)?.status).toBe('unconfirmed');
    expect(mocks.peek).not.toHaveBeenCalled();
  });
});
