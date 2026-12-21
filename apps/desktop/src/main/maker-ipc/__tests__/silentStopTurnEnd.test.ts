import { describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@cindy/maker-core';
import { bindPeerInboxTurnOutcome, observePeerInboxReply } from '../../peer-inbox/peerInboxTurn.js';
import * as imRuntimePorts from '../../im/shared/runtimePorts.js';
import { isSharedGuestMemoryBlocked } from '../../maker-host/sharedGuestMemoryGuard.js';
import { isSharedGuestTurnActive, markSharedGuestSteer, withSharedGuestTurn } from '../../maker-host/sharedGuestTurnRegistry.js';
import { SilentStopAutoResumeGuard } from '../silentStopAutoResume.js';
import { SilentStopTurnLeaseGate } from '../sessionTurnLease.js';
import { handleSilentStopTurnEndWithPorts, type SilentStopTurnEndPorts } from '../silentStopTurnEnd.js';
import { surfaceSilentStopFailureWithPorts } from '../silentStopFailure.js';

function harness(mode: 'accepted' | 'rejected' | 'throw' = 'accepted') {
  let now = 1_000_000;
  const log = { debug: vi.fn(), info: vi.fn(), warn: vi.fn() };
  const guard = new SilentStopAutoResumeGuard({ isEnabled: () => true, now: () => now, log });
  const gate = new SilentStopTurnLeaseGate();
  gate.schedule('s', {}, 'lease');
  const broadcast = vi.fn();
  const createDbMessage = vi.fn<SilentStopTurnEndPorts['createDbMessage']>()
    .mockResolvedValue({} as Awaited<ReturnType<SilentStopTurnEndPorts['createDbMessage']>>);
  const discardActivity = vi.fn();
  const coordinator = {
    hasPendingQueuedWork: vi.fn(() => false),
    noteHostTurnContinuation: vi.fn(),
    noteHostTurnContinuationFailed: vi.fn(),
  };
  type Session = Parameters<typeof handleSilentStopTurnEndWithPorts>[0];
  let generation = 1;
  let terminal: 'none' | 'done' = 'none';
  const listeners = new Set<(event: AgentEvent) => void>();
  const send = vi.fn<Session['sendHostTurnContinuation']>(async (_message, opts) => {
    generation += 1;
    terminal = 'none';
    opts?.onTurnReserved?.(generation);
    await opts?.afterTurnReserved?.();
    if (mode === 'throw') throw new Error('synthetic dispatch failure');
    if (mode === 'rejected') return { accepted: false, reason: 'provider-rejected-before-dispatch' };
    await opts?.onAccepted?.();
    return { accepted: true };
  });
  const session = {
    id: 's',
    instanceId: 'inst-s',
    getTurnGeneration: () => generation,
    getObservedCurrentTurnTerminal: () => ({ kind: terminal, generation }),
    onStatusChange: () => () => {},
    beginTurnContinuationWait: () => null,
    onTurnContinuationChange: () => () => {},
    onEvent: (listener: (event: AgentEvent) => void) => { listeners.add(listener); return () => listeners.delete(listener); },
    sendHostTurnContinuation: send,
  } as unknown as Session;
  const settle = vi.fn<SilentStopTurnEndPorts['settleSilentStopDone']>(async (_sessionId, _outcome, leaseId) => gate.settle('s', leaseId));
  const ports: SilentStopTurnEndPorts = {
    silentStopTurnLeaseGate: gate,
    agentInputCoordinatorHolder: coordinator,
    silentStopAutoResumeGuard: guard,
    sessionListActivityTracker: { captureContinuation: () => discardActivity },
    productTurnWallClockTracker: { preserveForContinuation: vi.fn() },
    advanceRuntimeRecoveryNotice: vi.fn(),
    createDbMessage,
    settleSilentStopDone: settle,
    surfaceSilentStopExhaustedBanner: (id, cause) => surfaceSilentStopFailureWithPorts(id, cause, {
      createDbMessage, broadcast, log,
    }),
    log,
  };
  return {
    guard, send, broadcast, createDbMessage, settle, coordinator, discardActivity, log, gate, session,
    tick: () => { now += 60_000; },
    decide: () => guard.onSilentStop('s', now),
    run: (leaseId: string = 'lease') => handleSilentStopTurnEndWithPorts(session, now, leaseId, undefined, ports),
    async sendAsGuest() {
      const reserve = async (options: { afterTurnReserved?: () => void | Promise<void> }) => {
        generation += 1;
        await options.afterTurnReserved?.();
        return { accepted: true } as never;
      };
      await withSharedGuestTurn(session, reserve)({});
    },
    steerAsGuest: () => markSharedGuestSteer(session),
    startOwnerTurn() {
      generation += 1;
      terminal = 'none';
    },
    emit(type: AgentEvent['type'], data: unknown) {
      const event = { type, source: 'claude-code', sessionInstanceId: 'inst-s', sessionTurnGeneration: generation, data } as const;
      if (type === 'done') terminal = 'done';
      for (const listener of [...listeners]) listener(event);
    },
    finishTurn() {
      this.emit('done', {});
    },
  };
}

describe('silent-stop termination diagnostics', () => {
  it.each([
    ['budget', '本次自动续跑次数已用完'],
    ['rate-limit', '频率保护'],
    ['session-breaker', '累计自动续跑次数已达上限'],
  ] as const)('persists and broadcasts the actual %s cause without another dispatch', async (cause, detail) => {
    const h = harness();
    if (cause !== 'budget') {
      const attempts = cause === 'session-breaker' ? 6 : 1;
      for (let i = 0; i < attempts; i++) {
        h.tick();
        h.guard.noteUserSend('s');
        h.guard.noteTurnStarted('s');
        expect(h.decide().action).toBe('resume');
      }
      h.guard.noteTurnStarted('s');
    }
    await h.run();
    await h.run();
    expect(h.send).not.toHaveBeenCalled();
    expect(h.broadcast).toHaveBeenCalledOnce();
    const data = h.broadcast.mock.calls[0][0];
    expect(data).toMatchObject({ reason: 'silent-stop-exhausted', isTerminal: true, silentStopFailureCause: cause });
    expect(data.message).toContain(detail);
    expect(data.message).not.toContain('连续多次');
    expect(h.createDbMessage).toHaveBeenCalledOnce();
    expect(h.createDbMessage.mock.calls[0][1]).toMatchObject({ role: 'error', content: data });
    expect(h.log.warn).toHaveBeenCalledWith(expect.any(String), { sessionId: 's', silentStopFailureCause: cause });
    expect(h.settle).toHaveBeenCalledOnce();
  });

  it.each([
    ['rejected', 'dispatch-not-accepted', '自动续跑请求未派发'],
    ['throw', 'dispatch-error', '派发自动续跑请求时发生错误'],
  ] as const)('reports a first empty response followed by dispatch %s without replaying side effects', async (mode, cause, detail) => {
    const h = harness(mode);
    h.guard.noteUserSend('s');
    await h.run();
    await h.run();
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.broadcast).toHaveBeenCalledOnce();
    const data = h.broadcast.mock.calls[0][0];
    expect(data.silentStopFailureCause).toBe(cause);
    expect(data.message).toContain(detail);
    expect(data.message).not.toContain('连续多次');
    expect(h.createDbMessage.mock.calls.map(call => call[1].role)).toEqual(['error']);
    expect(h.coordinator.noteHostTurnContinuationFailed).toHaveBeenCalledWith('s', 2);
    expect(h.discardActivity).not.toHaveBeenCalled();
    h.tick();
    expect(h.decide().action).toBe('resume');
    h.guard.noteResumeSendFailed('s');
    h.tick();
    expect(h.decide()).toEqual({ action: 'exhausted', cause: 'budget' });
  });

  it('dispatches a successful continuation once without surfacing a failure', async () => {
    const h = harness();
    h.guard.noteUserSend('s');
    await h.run();
    await h.run();
    expect(h.send).toHaveBeenCalledOnce();
    expect(h.broadcast).not.toHaveBeenCalled();
    expect(h.createDbMessage.mock.calls.map(call => call[1].role)).toEqual(['user']);
    expect(h.discardActivity).toHaveBeenCalledOnce();
    expect(h.coordinator.noteHostTurnContinuationFailed).not.toHaveBeenCalled();
  });

  it.each([true, false])('settles an inbox reply only after the same turn resumes (%s)', async resumed => {
    const h = harness();
    const outcome = vi.fn();
    const unbind = bindPeerInboxTurnOutcome(outcome);
    const read = vi.spyOn(imRuntimePorts, 'readImRuntimePorts').mockReturnValue({
      maker: () => ({ getSession: () => h.session }),
      sessionControl: { onSilentStopSettled: () => () => {} },
    } as unknown as ReturnType<typeof imRuntimePorts.readImRuntimePorts>);
    const dispose = observePeerInboxReply('s', 'inbox-message', 'inbox-input')(h.session);
    try {
      h.emit('done', { silentStop: true });
      expect(outcome).not.toHaveBeenCalled();
      if (resumed) {
        h.guard.noteUserSend('s');
        await h.run();
        expect(h.send.mock.calls[0]?.[1]?.turnPermissionPolicy?.autoReviewContext?.requesterAuthority).toBe('guest');
      } else {
        h.startOwnerTurn();
      }
      h.emit('text', { text: 'Only for the intended recipient' });
      h.finishTurn();
      if (resumed) {
        await vi.waitFor(() => expect(outcome).toHaveBeenCalledExactlyOnceWith('inbox-message', 's',
          { kind: 'reply', text: 'Only for the intended recipient' }, 'inbox-input'));
      } else {
        await Promise.resolve();
        expect(outcome).not.toHaveBeenCalled();
      }
    } finally {
      dispose?.();
      unbind();
      read.mockRestore();
    }
  });

  it('keeps guest restrictions on the continuation of a guest turn', async () => {
    const h = harness();
    h.guard.noteUserSend('s');
    await h.sendAsGuest();
    h.finishTurn();
    expect(isSharedGuestTurnActive('s')).toBe(false);
    await h.run();
    expect(h.send).toHaveBeenCalledOnce();
    expect(isSharedGuestTurnActive('s')).toBe(true);
    expect(isSharedGuestMemoryBlocked('s')).toBe(true);
    h.finishTurn();
    expect(isSharedGuestTurnActive('s')).toBe(false);
    expect(isSharedGuestMemoryBlocked('s')).toBe(false);
  });

  it('does not restrict the continuation of a later owner turn', async () => {
    const h = harness();
    h.guard.noteUserSend('s');
    await h.sendAsGuest();
    h.finishTurn();
    h.startOwnerTurn();
    h.finishTurn();
    await h.run();
    expect(h.send).toHaveBeenCalledOnce();
    expect(isSharedGuestTurnActive('s')).toBe(false);
    expect(isSharedGuestMemoryBlocked('s')).toBe(false);
  });

  it('does not treat an owner turn with a withdrawn guest steer as a guest turn', async () => {
    const h = harness();
    h.guard.noteUserSend('s');
    h.startOwnerTurn();
    h.steerAsGuest()();
    h.finishTurn();
    await h.run();
    expect(h.send).toHaveBeenCalledOnce();
    expect(isSharedGuestTurnActive('s')).toBe(false);
    expect(isSharedGuestMemoryBlocked('s')).toBe(false);
  });

  it('still broadcasts the bounded cause when writing the error row fails', async () => {
    const h = harness();
    h.createDbMessage.mockRejectedValueOnce(new Error('synthetic storage failure'));
    await h.run();
    expect(h.broadcast).toHaveBeenCalledWith(expect.objectContaining({ silentStopFailureCause: 'budget' }));
    expect(h.settle).toHaveBeenCalledOnce();
    expect(h.send).not.toHaveBeenCalled();
  });

  it('suppresses the repeat breaker banner after the first one', async () => {
    const h = harness();
    for (let i = 0; i < 6; i++) {
      h.tick();
      h.guard.noteUserSend('s');
      h.guard.noteTurnStarted('s');
      expect(h.decide().action).toBe('resume');
    }
    h.guard.noteTurnStarted('s');
    await h.run();
    expect(h.broadcast).toHaveBeenCalledOnce();
    h.guard.noteTurnStarted('s');
    h.tick();
    h.gate.schedule('s', {}, 'lease2');
    await h.run('lease2');
    expect(h.broadcast).toHaveBeenCalledOnce();
    expect(h.settle).toHaveBeenLastCalledWith('s', 'exhausted', 'lease2', expect.anything(), 1);
    expect(h.log.debug).toHaveBeenCalledWith(
      'silent-stop breaker already surfaced — suppressing repeat banner',
      expect.objectContaining({ sessionId: 's' }),
    );
  });
});
