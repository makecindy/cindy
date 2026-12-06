import { createOrcaTeamEnd } from '../orcaTeamEnd.js';
import { admitTaskAction, captureTaskActionGuard } from '../taskActionAuthorization.js';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {readFileSync} from 'node:fs';
import ts from 'typescript';
import { CONTINUE_AFTER_APP_EXIT_PROMPT } from '@cindy/maker-shared/synthetic-trigger';
import { AcceptedCallbackDispatchCancelled, runAcceptedCallback } from '../acceptedCallbackRunner';
import { dispatchFactsForTurn, resetDispatchClaimState } from '../orcaDispatchClaims';
import { AgentInputCoordinator } from '../agent-input-coordinator.js';
import { createOrcaInterAgentDispatcher } from '../orcaInterAgentDispatcher.js';

import type { AgentInputQueuedMessage } from '../../../shared/agentInputQueue';
import type { OrcaStructuredWorkerReport } from '@cindy/orca-workflow';
import {
  captureOrcaDeliveryBaselines,
  createOrcaTeamService,
  evaluateOrcaDeliveryScope,
  findFocusTargetWorker,
  type DispatchWorkerMessageResult,
  type OrcaTeamServiceDeps,
  type OrcaWorkerRecordSnapshot,
  type OrcaWorkerStatus,
  type SendToWorkerResult,
} from '../orcaTeamService';

function createWorker(overrides: Partial<OrcaWorkerRecordSnapshot> = {}): OrcaWorkerRecordSnapshot {
  return {
    id: 'worker-1',
    teamId: 'team-1',
    leadSessionId: 'lead-1',
    sessionId: 'worker-session-1',
    status: 'idle',
    label: 'research',
    role: 'Researcher',
    focused: false,
    idleSince: null,
    session: {
      title: 'Worker',
      agentKind: 'codex',
      model: 'gpt-5.4',
      effort: 'medium',
      permissionMode: 'bypassPermissions',
      fastMode: false,
    },
    ...overrides,
  };
}

describe('model Orca cleanup authority', () => {
  // #11060 P2: unit, archiveWorker's normal close refusal without a native probe
  // must preserve the caller's expired completion stamp, not report ordinary busy.
  it('preserves archive authority errors after an idle close normally refuses', async () => {
    let allowed = true;
    const revoked = Object.assign(new Error('completion stamp expired'), { code: 'STALE_REVISION' });
    const { service, deps, setWorker, getWorker } = createDeps({
      getLiveSession: () => ({ isTurnRunning: () => false }),
      closeWorkerSessionIfIdle: vi.fn(async () => { allowed = false; return false; }),
    });
    setWorker(createWorker({ status: 'done' }));
    await expect(service.archiveWorker({ callerLeadSessionId: 'lead-1', workerId: 'worker-1', onlyIfIdle: true,
      beforeArchive: async () => { if (!allowed) throw revoked; },
    })).rejects.toBe(revoked);
    expect(getWorker().status).toBe('done');
    expect(deps.closeWorkerSession).not.toHaveBeenCalled();
    expect(deps.archiveWorkerSession).not.toHaveBeenCalled();
  });
  // #11060: unit, real idleWorker -> terminal retry. Probe rejection coverage
  // misses a normal false close and the asynchronous rollback/capture afterward.
  // Revoking the original guard at any boundary must not install a fresh retry.
  it.each(['close', 'rollback', 'capture'] as const)(
    'does not renew a refused close after authority expires during %s', async (phase) => {
      let allowed = true;
      const revoked = Object.assign(new Error('authority expired'), { code: 'STALE_REVISION' });
      const guard = async () => { if (!allowed) throw revoked; };
      const captureDeliveryAuthority = vi.fn(async () => {
        if (phase === 'capture') allowed = false;
        return async () => {};
      });
      const close = vi.fn(async () => {
        if (phase === 'close') allowed = false;
        return false;
      });
      const { service, deps, setWorker, getWorker } = createDeps({
        getLiveSession: () => null, closeWorkerSessionIfIdle: close, captureDeliveryAuthority,
      });
      const restore = deps.restoreWorkerDoneIfIdle;
      deps.restoreWorkerDoneIfIdle = async (id) => {
        const restored = await restore(id);
        if (phase === 'rollback') allowed = false;
        return restored;
      };
      setWorker(createWorker({ status: 'done' }));
      await expect(service.idleWorker({ callerLeadSessionId: 'lead-1', workerId: 'worker-1', expectedStatus: 'done' },
        { assertCurrent: guard })).rejects.toBe(revoked);
      expect(getWorker().status).toBe('done');
      expect(captureDeliveryAuthority).toHaveBeenCalledTimes(phase === 'capture' ? 1 : 0);
      close.mockResolvedValue(true);
      await service.handleWorkerTerminalTurn({ sessionId: 'worker-session-1', status: 'done', finalText: 'complete' });
      expect(close).toHaveBeenCalledOnce();
      expect(getWorker().status).toBe('done');
    },
  );
  // Unit #11060 review: a guard rejected after the native probe must preserve
  // its error and roll back done, without acquiring fresh deferred authority.
  it.each([
    { action: 'idle', probe: 'idle' }, { action: 'archive', probe: 'idle' },
    { action: 'idle', probe: 'busy' }, { action: 'idle', probe: 'failed' },
  ] as const)('propagates $action authority revocation during the $probe background probe', async ({ action, probe }) => {
    let allowed = true;
    const revoked = Object.assign(new Error('authority expired'), {
      code: action === 'idle' ? 'PERMISSION_DENIED' : 'STALE_REVISION',
    });
    const guard = async () => { if (!allowed) throw revoked; };
    const runtime = {
      isTurnRunning: () => false, getTurnGeneration: () => 1,
      hasLiveBackgroundWork: async () => {
        allowed = false;
        if (probe === 'failed') throw new Error('probe failed');
        return probe === 'busy';
      },
    };
    const captureDeliveryAuthority = vi.fn(async () => async () => {});
    const { service, deps, setWorker, getWorker } = createDeps({
      getLiveSession: () => runtime, captureDeliveryAuthority,
    });
    setWorker(createWorker({ status: 'done' }));
    const result = action === 'idle'
      ? service.idleWorker({ callerLeadSessionId: 'lead-1', workerId: 'worker-1', expectedStatus: 'done' }, { assertCurrent: guard })
      : service.archiveWorker({ callerLeadSessionId: 'lead-1', workerId: 'worker-1', onlyIfIdle: true, beforeArchive: guard });
    await expect(result).rejects.toBe(revoked);
    expect(getWorker().status).toBe('done');
    expect(captureDeliveryAuthority).not.toHaveBeenCalled();
    await service.handleWorkerTerminalTurn({ sessionId: 'worker-session-1', status: 'done', finalText: 'complete' });
    expect(deps.closeWorkerSessionIfIdle).not.toHaveBeenCalled();
    expect(deps.archiveWorkerSession).not.toHaveBeenCalled();
    expect(getWorker().status).toBe('done');
  });
  const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
  const callbacks = source.slice(source.indexOf('    switchFocus: async ('), source.indexOf('    listAvailableModels: async ('));
  const disable = source.slice(source.indexOf('  async function clearLeadOrcaRoleState('), source.indexOf('  setSideChatArchiveCleanup('));
  function compile(bindings: Record<string, unknown>, text = `return ({${callbacks}});`) {
    return new Function('createOrcaTeamEnd', ...Object.keys(bindings), ts.transpileModule(text, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText)(createOrcaTeamEnd, ...Object.values(bindings));
  }

  it('leaves the team retryable when strict close fails after draining a Worker delivery', async () => {
    const events: string[] = [];
    let releaseDelivery!: () => void;
    const delivery = new Promise<void>(resolve => { releaseDelivery = resolve; });
    const closeSession = vi.fn(async () => { events.push('close'); }).mockRejectedValueOnce(new Error('close failed'));
    const archiveWorkersByTeam = vi.fn(async (_team, beforeWrite: () => Promise<void>) => {
      await delivery;
      events.push('worker locks held');
      await beforeWrite();
      events.push('workers archived');
      return [];
    });
    const revokeLeadBriefing = vi.fn();
    const run = compile({
      acpLeadBriefings: { revoke: revokeLeadBriefing },
      getActiveTeamByLead: async () => ({ id: 'team-1' }),
      getSessionOrcaRole: async () => 'lead',
      listWorkersByLead: async () => [createWorker()],
      maker: { getSession: () => ({ isTurnRunning: () => false, setVendorOptions: vi.fn() }), closeSession },
      orcaTeamService: { clearAutoBridgeState: vi.fn() },
      orcaWorkerResumeScheduler: { cancel: vi.fn() },
      cleanupPendingInteractionsForSession: vi.fn(), forgetKnownOrcaWorkerSession: vi.fn(),
      captureSessionRecycleScope: vi.fn(), archiveWorkersByTeam,
      reconcileInactiveTeamWorkersForLead: vi.fn(), recycleSessionWorktreeForStatusChange: vi.fn(),
      markTeamEnded: async () => { events.push('team ended'); },
      markWorkersStatusByTeam: vi.fn(), orcaRemoteWorkers: { releaseEnded: vi.fn() },
      setSessionOrcaRole: vi.fn(), knownNonOrcaSessionIds: new Set(),
      log: { warn: vi.fn(), info: vi.fn() },
    }, `${disable}\nreturn disableOrcaInternal;`);
    const first = run('lead-1', undefined, true);
    await vi.waitFor(() => expect(archiveWorkersByTeam).toHaveBeenCalledTimes(1));
    expect(closeSession).not.toHaveBeenCalled();
    releaseDelivery();
    await expect(first).rejects.toThrow('close failed');
    expect(events).toEqual(['worker locks held']);
    expect(revokeLeadBriefing).not.toHaveBeenCalled();
    await expect(run('lead-1', undefined, true)).resolves.toEqual({ ok: true });
    expect(events).toEqual(['worker locks held', 'worker locks held', 'close', 'team ended', 'workers archived']);
    expect(revokeLeadBriefing).toHaveBeenCalledExactlyOnceWith('lead-1');
  });
  it.each(['idleWorker', 'archiveWorker'].flatMap(action => ['revoked', 'close-error', 'healthy'].map(outcome => ({ action, outcome }))))(
    'preserves $action close semantics after abort: $outcome', async ({ action, outcome }) => {
      let allowed = true;
      const assertCurrent = async () => { if (!allowed) throw Error('Revoked'); };
      const from = source.indexOf('    closeWorkerSession: async (sessionId, beforeClose)');
      const to = source.indexOf('    closeWorkerSessionIfIdle:', from);
      expect(from).toBeGreaterThan(0); expect(to).toBeGreaterThan(from);
      const closeSession = vi.fn(async () => { if (outcome === 'close-error') throw Error('ordinary close error'); });
      const adapter = compile({ maker: {
        getSession: () => ({ abort: async () => { allowed = outcome !== 'revoked'; } }), closeSession,
      } }, `return ({${source.slice(from, to)}});`);
      const { deps, service, setWorker } = createDeps(adapter);
      setWorker(createWorker({ status: 'running' }));
      const result = action === 'idleWorker'
        ? service.idleWorker({ callerLeadSessionId: 'lead-1', workerId: 'worker-1' }, { assertCurrent })
        : service.archiveWorker({ callerLeadSessionId: 'lead-1', workerId: 'worker-1', beforeArchive: assertCurrent });
      if (outcome === 'revoked') {
        await expect(result).rejects.toThrow('Revoked');
        expect(closeSession).not.toHaveBeenCalled();
        expect(deps.archiveWorkerSession).not.toHaveBeenCalled();
      } else {
        await expect(result).resolves.toMatchObject({ ok: true });
        expect(closeSession).toHaveBeenCalledOnce();
        expect(deps.archiveWorkerSession).toHaveBeenCalledTimes(action === 'archiveWorker' ? 1 : 0);
      }
    },
  );
  it.each(['turn', 'send'].flatMap(reason => ['guarded', 'guarded-user', 'user-guarded', 'healthy'].map(order => ({ reason, order }))))(
    'retains $reason deferred acknowledgement authority for $order', async ({ reason, order }) => {
      let busy = true, allowed = true;
      const assertCurrent = async () => { if (!allowed) throw Error('Revoked'); };
      const { service, deps, setWorker, getWorker } = createDeps({
        getLiveSession: () => ({ isTurnRunning: () => reason === 'turn' && busy }),
        hasSendToSessionLock: () => reason === 'send' && busy,
      });
      setWorker(createWorker({ status: 'done' }));
      for (const caller of order.split('-')) {
        await service.idleWorker({ callerLeadSessionId: 'lead-1', workerId: 'worker-1', expectedStatus: 'done' }, caller === 'user' ? undefined : { assertCurrent });
      }
      busy = false; allowed = order === 'healthy';
      await service.handleWorkerTerminalTurn({ sessionId: 'worker-session-1', status: 'done', finalText: 'finished' });
      expect(getWorker().status).toBe(order === 'guarded' ? 'done' : 'idle');
      const closes = vi.mocked(deps.closeWorkerSessionIfIdle).mock.calls.length;
      await service.handleWorkerTerminalTurn({ sessionId: 'worker-session-1', status: 'done', finalText: 'finished' });
      expect(deps.closeWorkerSessionIfIdle).toHaveBeenCalledTimes(closes);
    },
  );
  it('restores done when authority is revoked during the acknowledgement write', async () => {
    let allowed = true;
    const { deps, service, setWorker, getWorker } = createDeps();
    setWorker(createWorker({ status: 'done' }));
    const mark = deps.markWorkerIdleIfStatus;
    deps.markWorkerIdleIfStatus = async (...args) => { const result = await mark(...args); allowed = false; return result; };
    await expect(service.idleWorker({ callerLeadSessionId: 'lead-1', workerId: 'worker-1', expectedStatus: 'done' },
      { assertCurrent: async () => { if (!allowed) throw Error('Revoked'); } })).rejects.toThrow('Revoked');
    expect(getWorker().status).toBe('done');
    expect(deps.closeWorkerSessionIfIdle).not.toHaveBeenCalled();
  });

  it.each(['idleWorker', 'archiveWorker', 'switchFocus'].flatMap(action => ['admission', 'lookup', 'after-write', 'healthy'].map(phase => ({ action, phase }))))(
    'guards model $action at $phase', async ({ action, phase }) => {
      let allowed = phase !== 'admission';
      const assertCurrent = async () => { if (!allowed) throw Error('Revoked'); };
      const { deps, service, setWorker } = createDeps();
      setWorker(createWorker({ status: action === 'switchFocus' ? 'idle' : 'running' }));
      const list = deps.listWorkersByLead;
      deps.listWorkersByLead = vi.fn(async id => { const result = await list(id); if (phase === 'lookup') allowed = false; return result; });
      const mark = deps.markWorkerIdle;
      deps.markWorkerIdle = vi.fn(async id => { await mark(id); if (phase === 'after-write') allowed = false; });
      const forget = deps.forgetWorkerSession;
      deps.forgetWorkerSession = vi.fn(id => { forget?.(id); if (phase === 'after-write') allowed = false; });
      const focus = vi.fn(async () => { if (phase === 'after-write') allowed = false; });
      const resume = vi.fn(async () => undefined);
      // switch_focus 的冷启预热现在走共享调度器（MCP 与 renderer 两条路径一致）：
      // 权威校验留在同步路径（撤销则整个 switchFocus 失败，与上游一致），调度器
      // 只负责不阻塞。这里同步触发 resume 保持断言确定性，错误交给 onError。
      const orcaWorkerResumeScheduler = {
        requestInBackground: (
          _target: unknown,
          onError: (error: unknown) => void,
          opts?: { assertCurrent?: () => Promise<void> },
        ) => {
          void opts?.assertCurrent?.().catch(onError);
          void resume().catch(onError);
        },
      };
      const api = compile({
        captureOrcaTaskAuthority: async () => { await assertCurrent(); return { assertCurrent }; },
        orcaTeamService: service, listWorkersByLead: deps.listWorkersByLead, findFocusTargetWorker,
        setWorkerFocus: focus, resumeOrcaWorkerSessionIfMissing: resume,
        orcaWorkerResumeScheduler, log: { warn: vi.fn() },
        broadcastToAllWindows: vi.fn(), MAKER_PUSH: { ORCA_WORKER_CHANGED: 'changed' },
      });
      const result = await api[action]({ callerLeadSessionId: 'lead-1', leadSessionId: 'lead-1', workerId: 'worker-1', workerIdOrLabel: 'worker-1' });
      expect(result.ok).toBe(phase === 'healthy');
      const effect = action === 'switchFocus' ? resume : deps.closeWorkerSession;
      expect(effect).toHaveBeenCalledTimes(phase === 'healthy' ? 1 : 0);
      if (phase !== 'healthy') expect(deps.archiveWorkerSession).not.toHaveBeenCalled();
    },
  );

  it.each([true, false].flatMap(team => ['admission', 'lookup', 'before-close', 'healthy', 'user'].map(phase => ({ team, phase }))))(
    'guards model endTeam with team=$team at $phase, preserving direct user cleanup', async ({ team, phase }) => {
      let allowed = phase !== 'admission' && phase !== 'user';
      const assertCurrent = async () => { if (!allowed) throw Error('Revoked'); };
      const close = vi.fn(async () => undefined), archive = vi.fn(async () => []);
      const bindings = {
        captureOrcaTaskAuthority: async () => { await assertCurrent(); return { assertCurrent }; },
        getActiveTeamByLead: async () => team ? { id: 'team-1' } : null,
        getSessionOrcaRole: async () => { if (phase === 'lookup') allowed = false; return 'lead'; },
        listWorkersByLead: async () => { if (phase === 'lookup') allowed = false; return [createWorker()]; },
        maker: { getSession: () => ({ isTurnRunning: () => false, setVendorOptions: vi.fn() }), closeSession: close },
        orcaTeamService: { clearAutoBridgeState: vi.fn(() => { if (phase === 'before-close') allowed = false; }) },
        setSessionOrcaRole: vi.fn(), knownNonOrcaSessionIds: new Set(),
        acpLeadBriefings: { revoke: vi.fn() },
        reconcileInactiveTeamWorkersForLead: vi.fn(async () => { if (phase === 'before-close') allowed = false; return ['worker-session-1']; }),
        recycleSessionWorktreeForStatusChange: vi.fn(), captureSessionRecycleScope: vi.fn(),
        cleanupPendingInteractionsForSession: vi.fn(), forgetKnownOrcaWorkerSession: vi.fn(),
        markTeamEnded: vi.fn(), markWorkersStatusByTeam: vi.fn(), archiveWorkersByTeam: archive,
        // 关闭协同会先取消未落地的后台预热（review P1）。
        orcaWorkerResumeScheduler: { cancel: vi.fn() },
        broadcastToAllWindows: vi.fn(), MAKER_PUSH: { ORCA_WORKER_CHANGED: 'changed' }, log: { info: vi.fn(), warn: vi.fn() },
        orcaRemoteWorkers: { releaseEnded: vi.fn(async () => undefined) },
      };
      const api = compile(bindings, `${disable}\nreturn { api: {${callbacks}}, disableOrcaInternal };`);
      const result = phase === 'user' ? await api.disableOrcaInternal('lead-1') : await api.api.endTeam({ leadSessionId: 'lead-1' });
      expect(result.ok).toBe(['healthy', 'user'].includes(phase));
      if (!['healthy', 'user'].includes(phase)) {
        expect(close).not.toHaveBeenCalled();
        expect(archive).not.toHaveBeenCalled();
        expect(bindings.setSessionOrcaRole).not.toHaveBeenCalled();
      }
    },
  );
});

describe('findFocusTargetWorker', () => {
  const a = createWorker({ id: 'wid-a', sessionId: 'sid-a', label: 'tester' });
  const b = createWorker({ id: 'wid-b', sessionId: 'sid-b', label: 'dev' });
  const workers = [a, b];

  it('matches by worker_id', () => {
    expect(findFocusTargetWorker(workers, 'wid-b')).toBe(b);
  });

  it('matches by session_id', () => {
    expect(findFocusTargetWorker(workers, 'sid-a')).toBe(a);
  });

  it('matches by label as fallback', () => {
    expect(findFocusTargetWorker(workers, 'dev')).toBe(b);
  });

  it('matches the canonical worker label case-insensitively', () => {
    expect(findFocusTargetWorker(workers, 'DEV')).toBe(b);
  });

  it('prefers id/session_id over a colliding label', () => {
    // label of `a` happens to equal worker_id of `b` → id match wins, no wrong focus.
    const collide = createWorker({ id: 'wid-x', sessionId: 'sid-x', label: 'wid-a' });
    expect(findFocusTargetWorker([a, collide], 'wid-a')).toBe(a);
  });

  it('returns null when nothing matches', () => {
    expect(findFocusTargetWorker(workers, 'nope')).toBeNull();
  });

  it('ignores null labels', () => {
    const noLabel = createWorker({ id: 'wid-c', sessionId: 'sid-c', label: null });
    expect(findFocusTargetWorker([noLabel], 'wid-c')).toBe(noLabel);
    expect(findFocusTargetWorker([noLabel], 'whatever')).toBeNull();
  });
});

describe('OrcaTeamService updateWorker', () => {
  it('normalizes role/label, writes once, and broadcasts to the lead', async () => {
    const { deps, service, getWorker } = createDeps();
    const result = await service.updateWorker({
      callerLeadSessionId: 'lead-1',
      workerId: 'worker-1',
      role: '  Reviewer  ',
      label: ' Backend-2 ',
    });
    expect(result).toEqual({ ok: true, workerId: 'worker-1', role: 'Reviewer', label: 'backend-2' });
    expect(deps.updateWorkerIdentity).toHaveBeenCalledWith({
      workerId: 'worker-1',
      role: 'Reviewer',
      label: 'backend-2',
      previousRole: 'Researcher',
      previousLabel: 'research',
    });
    expect(deps.broadcastOrcaWorkerChanged).toHaveBeenCalledWith('lead-1');
    expect(getWorker()).toMatchObject({ role: 'Reviewer', label: 'backend-2' });
  });

  it('is idempotent when nothing changes', async () => {
    const { deps, service } = createDeps();
    const result = await service.updateWorker({
      callerLeadSessionId: 'lead-1',
      workerId: 'worker-1',
      role: 'Researcher',
      label: 'research',
    });
    expect(result).toEqual({ ok: true, workerId: 'worker-1', role: 'Researcher', label: 'research' });
    expect(deps.updateWorkerIdentity).not.toHaveBeenCalled();
    expect(deps.broadcastOrcaWorkerChanged).not.toHaveBeenCalled();
  });

  it('rejects cross-lead refs, invalid input, and an empty patch', async () => {
    const { deps, service } = createDeps();
    await expect(service.updateWorker({
      callerLeadSessionId: 'lead-2',
      workerId: 'worker-1',
      role: 'Reviewer',
    })).resolves.toMatchObject({ ok: false, errorCode: 'WORKER_NOT_FOUND' });
    await expect(service.updateWorker({
      callerLeadSessionId: 'lead-1',
      workerId: 'worker-1',
    })).resolves.toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    await expect(service.updateWorker({
      callerLeadSessionId: 'lead-1',
      workerId: 'worker-1',
      role: '   ',
    })).resolves.toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    await expect(service.updateWorker({
      callerLeadSessionId: 'lead-1',
      workerId: 'worker-1',
      label: '前端',
    })).resolves.toMatchObject({ ok: false, errorCode: 'INVALID_PARAMS' });
    expect(deps.updateWorkerIdentity).not.toHaveBeenCalled();
  });

  it('maps the store duplicate-label result without broadcasting', async () => {
    const { deps, service } = createDeps({
      updateWorkerIdentity: vi.fn(async () => ({ ok: false as const, errorCode: 'DUPLICATE_LABEL' as const })),
    });
    await expect(service.updateWorker({
      callerLeadSessionId: 'lead-1',
      workerId: 'worker-1',
      label: 'reviewer',
    })).resolves.toMatchObject({ ok: false, errorCode: 'DUPLICATE_LABEL' });
    expect(deps.broadcastOrcaWorkerChanged).not.toHaveBeenCalled();
  });

  it('serializes concurrent partial renames so the later one merges the earlier result', async () => {
    const { deps, service, getWorker } = createDeps();
    const original = deps.updateWorkerIdentity;
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let writes = 0;
    deps.updateWorkerIdentity = vi.fn(async (input) => {
      writes += 1;
      if (writes === 1) await firstGate;
      return original(input);
    });

    const roleOnly = service.updateWorker({
      callerLeadSessionId: 'lead-1',
      workerId: 'worker-1',
      role: 'Reviewer',
    });
    const labelOnly = service.updateWorker({
      callerLeadSessionId: 'lead-1',
      workerId: 'worker-1',
      label: 'backend-2',
    });

    releaseFirst();
    await expect(Promise.all([roleOnly, labelOnly])).resolves.toEqual([
      { ok: true, workerId: 'worker-1', role: 'Reviewer', label: 'research' },
      { ok: true, workerId: 'worker-1', role: 'Reviewer', label: 'backend-2' },
    ]);
    expect(getWorker()).toMatchObject({ role: 'Reviewer', label: 'backend-2' });
  });


});


function createDeps(overrides: Partial<OrcaTeamServiceDeps> = {}) {
  const calls: string[] = [];
  let workers = [createWorker()];
  let manualInterrupt: { reason: string; markedAt: number } | null = null;
  const findWorkerBySessionId = (sessionId: string) =>
    workers.find((item) => item.sessionId === sessionId);
  const findWorkerById = (workerId: string) => workers.find((item) => item.id === workerId);

  const deps: OrcaTeamServiceDeps = {
    getWorkerLinkBySessionId: vi.fn(async (workerSessionId: string) => {
      const worker = findWorkerBySessionId(workerSessionId);
      return worker
        ? {
            workerId: worker.id,
            teamId: worker.teamId,
            workerSessionId: worker.sessionId,
            leadSessionId: worker.leadSessionId,
          }
        : null;
    }),
    getWorkerLinkByWorkerId: vi.fn(async (workerId: string) => {
      const worker = findWorkerById(workerId);
      return worker
        ? {
            workerId: worker.id,
            teamId: worker.teamId,
            workerSessionId: worker.sessionId,
            leadSessionId: worker.leadSessionId,
          }
        : null;
    }),
    listWorkersByLead: vi.fn(async (leadSessionId: string) =>
      workers.filter((worker) => worker.leadSessionId === leadSessionId),
    ),

    getLiveSession: vi.fn(() => null),
    resumeWorkerSession: vi.fn(async () => {}),
    // 与真实 store 同语义：只改回报，不动状态。
    setWorkerLatestReport: vi.fn(async (workerId: string, latestReport: OrcaStructuredWorkerReport | null) => {
      workers = workers.map((worker) =>
        worker.id === workerId ? { ...worker, latestReport } : worker,
      );
    }),
    updateWorkerStatus: vi.fn(async (workerId, status, latestReport?: OrcaStructuredWorkerReport | null) => {
      calls.push(`updateWorkerStatus:${status}`);
      workers = workers.map((worker) =>
        worker.id === workerId
          ? {
              ...worker,
              status,
              idleSince: status === 'running' ? null : worker.idleSince,
              // 与真实 store 同语义：显式传 third arg 才改回报（含传 null 清空）。
              ...(latestReport === undefined ? {} : { latestReport }),
            }
          : worker,
      );
    }),
    markWorkerIdle: vi.fn(async (workerId) => {
      calls.push('markWorkerIdle');
      workers = workers.map((worker) =>
        worker.id === workerId
          ? {
              ...worker,
              status: 'idle',
            }
          : worker,
      );
    }),
    markWorkerIdleIfStatus: vi.fn(async (workerId, expectedStatus) => {
      const worker = workers.find((item) => item.id === workerId);
      if (!worker || worker.status !== expectedStatus) return false;
      calls.push('markWorkerIdleIfStatus');
      workers = workers.map((item) =>
        item.id === workerId
          ? {
              ...item,
              status: 'idle',
            }
          : item,
      );
      return true;
    }),
    restoreWorkerDoneIfIdle: vi.fn(async (workerId) => {
      const worker = workers.find((item) => item.id === workerId);
      if (!worker || worker.status !== 'idle') return false;
      calls.push('restoreWorkerDoneIfIdle');
      workers = workers.map((item) =>
        item.id === workerId
          ? {
              ...item,
              status: 'done',
              idleSince: null,
            }
          : item,
      );
      return true;
    }),
    closeWorkerSession: vi.fn(async (sessionId) => {
      calls.push(`closeWorkerSession:${sessionId}`);
    }),
    closeWorkerSessionIfIdle: vi.fn(async (sessionId) => {
      calls.push(`closeWorkerSessionIfIdle:${sessionId}`);
      return true;
    }),
    hasPendingWorkerInput: vi.fn(async () => false),
    hasSendToSessionLock: vi.fn(() => false),
    withSessionSendLock: async (_id, operation) => operation(),
    archiveWorkerSession: vi.fn(async (sessionId) => {
      calls.push(`archiveWorkerSession:${sessionId}`);
    }),
    getManualInterrupt: vi.fn(() => manualInterrupt),
    clearManualInterrupt: vi.fn(() => {
      manualInterrupt = null;
    }),
    restoreManualInterrupt: vi.fn((_sessionId, snapshot) => {
      manualInterrupt = snapshot;
    }),
    updateWorkerIdentity: vi.fn(async (input) => {
      calls.push(`updateWorkerIdentity:${input.role}:${input.label}`);
      workers = workers.map((worker) =>
        worker.id === input.workerId
          ? { ...worker, role: input.role, label: input.label }
          : worker,
      );
      return { ok: true as const };
    }),
    broadcastOrcaWorkerChanged: vi.fn(() => {
      calls.push('broadcastOrcaWorkerChanged');
    }),
    dispatchWorkerMessage: vi.fn(async (params) => {
      calls.push(`dispatchWorkerMessage:${params.workerId}`);
      await params.onAccepted?.();
      return {
        ok: true,
        mode: 'dispatched',
        clientId: 'client-1',
        dispatchOutcome: {
          kind: 'session-dispatch',
          source: params.dispatchMeta.source,
          dispatched: true,
        },
        targetTitle: 'Worker',
        targetLastUserSendAt: null,
      } satisfies DispatchWorkerMessageResult;
    }),
    reserveWorkerMessage: vi.fn(async (params) => {
      params.onReserved?.();
      return {
        ok: true,
        mode: 'queued',
        clientId: 'interrupt-client-1',
        dispatchOutcome: {
          kind: 'session-dispatch',
          source: params.dispatchMeta.source,
          dispatched: true,
          wakeKind: 'queued',
        },
        targetTitle: 'Worker',
        targetLastUserSendAt: null,
      } satisfies DispatchWorkerMessageResult;
    }),
    requestWorkerInterrupt: vi.fn(async () => ({
      stopOutcome: 'requested' as const,
      queuePaused: false,
    })),
    getWorkerQueuePaused: vi.fn(() => false),
    getWorkerQueueHeld: vi.fn(() => false),
    sendAutoBridgeToLead: vi.fn(async () => ({ accepted: true })),
    getSessionQueueSnapshot: vi.fn(async () => ({
      pendingQueue: [],
      steeringClientIds: [],
      consumingClientIds: [],
      isWorking: false,
      willQueue: false,
      queuePaused: false,
    })),
    ensureWorkerQueueRestored: vi.fn(async () => true),
    removeQueuedMessage: vi.fn(() => true),
    replaceQueuedMessage: vi.fn(() => true),
    mergeQueuedMessages: vi.fn(() => true),
    steerStoredQueuedMessage: vi.fn(async () => ({ kind: 'steered' as const })),
    moveQueuedMessage: vi.fn(() => 0),
    holdQueuedMessage: vi.fn(),
    releaseQueueHold: vi.fn(),
    log: {
      warn: vi.fn(),
      info: vi.fn(),
    },
    ...overrides,
  };
  // Acceptance may settle after the caller's turn: default the delivery guard to the same
  // authority the caller wired, so a revocation still cancels unless a test splits them.
  deps.captureDeliveryAuthority = overrides.captureDeliveryAuthority
    ?? (deps.captureControlAuthority
      ? async (leadSessionId) => deps.captureControlAuthority!(leadSessionId)
      : undefined);

  return {
    calls,
    deps,
    getWorker: () => workers[0]!,
    setWorker: (next: OrcaWorkerRecordSnapshot) => {
      workers = [next];
    },
    setWorkers: (next: OrcaWorkerRecordSnapshot[]) => {
      workers = next;
    },
    setManualInterrupt: (reason: string) => {
      manualInterrupt = { reason, markedAt: Date.now() };
    },
    service: createOrcaTeamService(deps),
  };
}

const AUTO_BRIDGED_NO_STATE = '[Auto-bridged: 回合结束，未带状态]';

/** 自动回传没有结构化 report：标题直说未申报，正文保持原样，宿主不猜状态。 */
function autoBridged(text: string): string {
  return `${AUTO_BRIDGED_NO_STATE}\n\n${text}`;
}

describe('OrcaTeamService', () => {
  const receiptAgentKinds = ['claude-code', 'codex', 'pi'] as const;
  const receiptCases = receiptAgentKinds.flatMap((from) =>
    receiptAgentKinds.filter((to) => to !== from).flatMap((to) =>
      (['dispatched', 'queued'] as const).map((mode) => ({ from, to, mode })),
    ),
  );
  it.each(receiptCases)('maps the $mode Agent receipt for $from → $to without reporting an uncommitted switch', async ({ from, to, mode }) => {
    const { deps, service, setWorker } = createDeps();
    const worker = createWorker();
    setWorker({ ...worker, session: { ...worker.session, agentKind: from } });
    vi.mocked(deps.dispatchWorkerMessage).mockImplementation(async (params) => {
      if (mode === 'dispatched') await params.onAccepted?.();
      return {
        ok: true, mode, agentKind: to, clientId: 'receipt-input',
        dispatchOutcome: {
          kind: 'session-dispatch', source: params.dispatchMeta.source, dispatched: true,
          ...(mode === 'queued' ? { wakeKind: 'queued' as const } : {}),
        },
        targetTitle: 'Worker', targetLastUserSendAt: null,
      };
    });
    const result = await service.sendToWorker({
      callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: 'Continue on the selected Agent',
    });
    expect(result).toMatchObject({ ok: true, agentKind: mode === 'dispatched' ? to : from });
    if (mode === 'queued') {
      expect(result).toMatchObject({ wakeKind: 'queued', queuedMessageId: 'receipt-input' });
      expect(deps.updateWorkerStatus).not.toHaveBeenCalled();
    }
  });

  it('retains the snapshot Agent for dispatch adapters without an Agent receipt', async () => {
    const { service, setWorker } = createDeps();
    const worker = createWorker();
    setWorker({ ...worker, session: { ...worker.session, agentKind: 'pi' } });
    await expect(service.dispatchWorkerTask({
      targetSessionId: 'worker-session-1', message: 'Continue',
      dispatchMeta: { source: 'orca', context: 'legacy-agent-receipt' },
    })).resolves.toMatchObject({ dispatched: true, agentKind: 'pi' });
  });

  it.each(['send', 'interrupt'] as const)('rechecks task action authorization during public %s', async action => {
    let allowed = true;
    const { deps, service, getWorker } = createDeps({
      captureControlAuthority: async () => {
        const guard = captureTaskActionGuard();
        await guard?.();
        return async () => { await guard?.(); };
      },
    });
    const list = deps.listWorkersByLead;
    deps.listWorkersByLead = vi.fn(async id => { const workers = await list(id); allowed = false; return workers; });
    const admitted = await admitTaskAction({
      sessionId: 'lead-1', server: 'cindy_orca', tool: action === 'send' ? 'send_to_worker' : 'interrupt_worker', args: {},
    }, { key: 'owner', ownerInput: true, delegated: false,
      assertCurrent: async () => { if (!allowed) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED'); } });
    if (!admitted.ok || !admitted.run) throw new Error('missing admission');
    const params = { callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: 'Evaluate' };
    if (action === 'send') {
      await expect(admitted.run(() => service.sendToWorker(params)))
        .resolves.toMatchObject({ ok: false, errorCode: 'AGENT_NOT_READY', message: 'TASK_ACTION_AUTHORIZATION_EXPIRED' });
    } else {
      await expect(admitted.run(() => service.interruptWorker(params)))
        .resolves.toMatchObject({ ok: false, errorCode: 'AGENT_NOT_READY', message: 'TASK_ACTION_AUTHORIZATION_EXPIRED' });
    }
    expect(getWorker().status).toBe('idle');
    expect(deps.dispatchWorkerMessage).not.toHaveBeenCalled();
    expect(deps.reserveWorkerMessage).not.toHaveBeenCalled();
  });
  it.each(['lookup', 'resume', 'send', 'accepted-list', 'status-update', 'queued', 'healthy'])(
    'rechecks Host creation provenance at acceptance after %s', async phase => {
      let allowed = true, nativeCalls = 0;
      let delayed: (() => void | Promise<void>) | undefined;
      const { deps, service, getWorker } = createDeps();
      const mutate = (point: string) => { if (point === phase) allowed = false; };
      const list = deps.listWorkersByLead;
      let reads = 0;
      deps.listWorkersByLead = vi.fn(async id => { const result = await list(id); mutate(++reads === 1 ? 'lookup' : 'accepted-list'); return result; });
      deps.resumeWorkerSession = vi.fn(async () => { mutate('resume'); });
      const update = deps.updateWorkerStatus;
      deps.updateWorkerStatus = vi.fn(async (id, status) => { await update(id, status); if (status === 'running') mutate('status-update'); });
      deps.dispatchWorkerMessage = vi.fn(async (params): Promise<DispatchWorkerMessageResult> => {
        const accept = async () => { await runAcceptedCallback(params.onAccepted, params.targetSessionId, 'client-test', deps.log); nativeCalls++; };
        if (phase === 'queued') delayed = accept;
        else { mutate('send'); await accept(); }
        return { ok: true, mode: phase === 'queued' ? 'queued' : 'dispatched', clientId: 'client-test',
          dispatchOutcome: { kind: 'session-dispatch', source: 'test', dispatched: true, ...(phase === 'queued' ? { wakeKind: 'queued' as const } : {}) },
          targetTitle: 'Worker', targetLastUserSendAt: null };
      });
      const result = await service.dispatchWorkerTask({ targetSessionId: 'worker-session-1', message: 'Evaluate', dispatchMeta: { source: 'test', context: 'initial' } }, async () => {
        if (!allowed) throw new Error('Host authorization revoked');
      });
      if (phase === 'queued') {
        expect(result).toMatchObject({ queued: true }); allowed = false;
        await expect(delayed!()).rejects.toBeInstanceOf(AcceptedCallbackDispatchCancelled);
      } else expect(result.dispatched).toBe(phase === 'healthy');
      expect(nativeCalls).toBe(phase === 'healthy' ? 1 : 0);
      expect(getWorker().status).toBe(phase === 'healthy' ? 'running' : 'idle');
      expect(deps.closeWorkerSession).not.toHaveBeenCalled();
      expect(deps.archiveWorkerSession).not.toHaveBeenCalled();
    },
  );

  // A startup continuation is still the Lead's dispatch: running, broadcast and the report back stay.
  it.each([false, true] as const)('dispatches worker task through shared primitive after accepted updates running, broadcast, and pending (host continuation: %s)', async (startup) => {
    const hostContinuation = startup ? vi.fn(() => true) : undefined;
    const leadMessages: string[] = [];
    const { calls, deps, service } = createDeps({
      sendAutoBridgeToLead: vi.fn(async (_leadSessionId, message) => {
        leadMessages.push(message);
        return { accepted: true };
      }),
    });

    await expect(
      service.dispatchWorkerTask({
        targetSessionId: 'worker-session-1',
        message: '实现需求',
        ...(hostContinuation ? { hostContinuation } : {}),
        dispatchMeta: { source: 'test-source', context: 'test-context' },
      }),
    ).resolves.toMatchObject({
      dispatched: true,
      dispatchOutcome: { kind: 'session-dispatch', source: 'test-source', dispatched: true },
    });

    expect(calls).toEqual([
      'dispatchWorkerMessage:worker-1',
      'updateWorkerStatus:running',
      'broadcastOrcaWorkerChanged',
    ]);
    expect(deps.dispatchWorkerMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        workerId: 'worker-1',
        ...(hostContinuation ? { hostContinuation } : {}),
        dispatchMeta: { source: 'test-source', context: 'test-context' },
      }),
    );

    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '完成了',
    });

    expect(leadMessages).toEqual([autoBridged('完成了')]);
  });

  it.each(['available', 'superseded', 'held'] as const)('lets the startup queue own a cold Worker continuation (%s)', async (state) => {
    const sessionId = 'worker-session-1';
    let turnRunning = false;
    let ownerCurrent = true;
    const resumeWorkerSession = vi.fn(async () => { turnRunning = true; });
    const directSend = vi.fn();
    const normalEnqueue = vi.fn();
    const dispatcher = createOrcaInterAgentDispatcher({
      createId: () => 'startup-continue',
      getSessionMeta: async () => ({}),
      getSessionRowSnapshot: async () => ({ title: 'Worker', status: 'active', userSendAt: null }),
      getLiveSession: () => null,
      shouldQueueNewTurn: () => false,
      hasSendToSessionLock: () => false,
      buildCreateOptsForQueuedSession: async (_id, _meta, inheritTargetPlanMode) => {
        if (state === 'superseded') ownerCurrent = false;
        return { agentKind: 'codex', model: 'gpt-5.4', workingDir: '/project', orcaRole: 'worker',
          planMode: inheritTargetPlanMode === true };
      },
      enqueueQueuedMessage: normalEnqueue,
      reserveNextQueuedMessage: vi.fn(),
      sendToSessionInternal: directSend,
      createDbMessage: vi.fn(),
      beginDirectTurnChangeSet: vi.fn(),
      abortDirectTurnChangeSet: vi.fn(),
      resolveWorkerSenderLabel: async (_id, fallback) => fallback,
      isSessionRunningError: () => false,
    });
    const delivered = vi.fn();
    const coordinator = new AgentInputCoordinator({
      sendToAgent: async (id, message, createOpts, sendOpts) => {
        await sendOpts.persistUserMessage?.onPersisted?.(sendOpts.signal);
        const outcome = { kind: 'session-dispatch', source: 'test', dispatched: true } as const;
        await dispatcher.settleQueuedOrcaInterAgentAcceptedCallback(id, sendOpts, outcome);
        delivered(message, createOpts);
        return outcome;
      },
      onAcceptedQueuedMessage: async (id, item) => {
        await dispatcher.runQueuedOrcaInterAgentAcceptedCallback(id, item);
      },
      isTurnRunning: () => turnRunning,
      hasPendingInteraction: () => false,
      getAgentKind: () => 'codex',
      getSdkSessionId: async () => undefined,
      emitProjection: vi.fn(),
      touchUserSend: vi.fn(),
      createUserMessage: vi.fn(),
      steerToAgent: vi.fn(),
      abortSession: vi.fn(),
    });
    const leadReport = vi.fn(async () => ({ accepted: true }));
    const { service, getWorker } = createDeps({
      resumeWorkerSession,
      sendAutoBridgeToLead: leadReport,
      dispatchWorkerMessage: async ({ message, dispatchMeta, ...params }) => {
        const result = await dispatcher.dispatchOrEnqueueOrcaInterAgentMessage({
          ...params, rawContent: message, source: 'lead', senderLabel: 'Lead', meta: dispatchMeta,
        });
        return result.ok ? {
          ...result,
          targetTitle: result.targetTitle ?? null,
          targetLastUserSendAt: result.targetLastUserSendAt ?? null,
        } : result;
      },
    });
    await coordinator.ensureQueueRestored(sessionId);
    if (state === 'held') coordinator.setExecutionPaused(sessionId, true);

    const result = await service.dispatchWorkerTask({
      targetSessionId: sessionId,
      message: CONTINUE_AFTER_APP_EXIT_PROMPT,
      hostContinuation: item => ownerCurrent && coordinator.enqueueStartupInterruptedContinuation(sessionId, item),
      dispatchMeta: { source: 'test', context: 'startup-worker' },
    });

    if (state === 'available') {
      expect(result).toMatchObject({ queued: true });
      await vi.waitFor(() => expect(delivered).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ content: CONTINUE_AFTER_APP_EXIT_PROMPT }),
        expect.objectContaining({ planMode: true, orcaRole: 'worker' }),
      ));
      expect(getWorker().status).toBe('running');
      await service.handleWorkerTerminalTurn({ sessionId, status: 'done', finalText: '完成了' });
      expect(leadReport).toHaveBeenCalledOnce();
    } else {
      expect(result).toMatchObject({ dispatched: false });
      expect(result.queued).not.toBe(true);
      expect(delivered).not.toHaveBeenCalled();
      expect(getWorker().status).toBe('idle');
    }
    expect(resumeWorkerSession).not.toHaveBeenCalled();
    expect(directSend).not.toHaveBeenCalled();
    expect(normalEnqueue).not.toHaveBeenCalled();
  });

  it('forwards imagePaths through dispatchWorkerTask to the shared primitive', async () => {
    const { deps, service } = createDeps();

    await expect(
      service.dispatchWorkerTask({
        targetSessionId: 'worker-session-1',
        message: '看截图',
        imagePaths: ['C:/tmp/a.png'],
        dispatchMeta: { source: 'test-source', context: 'images' },
      }),
    ).resolves.toMatchObject({ dispatched: true });

    expect(deps.dispatchWorkerMessage).toHaveBeenCalledWith(
      expect.objectContaining({ imagePaths: ['C:/tmp/a.png'] }),
    );
  });

  it('resumes a stale running worker before dispatching the next task', async () => {
    const { deps, service, setWorker } = createDeps();
    setWorker(
      createWorker({
        status: 'running',
        session: {
          title: 'Worker',
          agentKind: 'codex',
          model: 'gpt-5.4',
          effort: 'medium',
          permissionMode: 'auto',
          fastMode: false,
        },
      }),
    );

    await expect(
      service.dispatchWorkerTask({
        targetSessionId: 'worker-session-1',
        message: '继续任务',
        dispatchMeta: { source: 'test-source', context: 'stale-running-worker' },
      }),
    ).resolves.toMatchObject({ dispatched: true });

    expect(deps.resumeWorkerSession).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'running',
        session: expect.objectContaining({ permissionMode: 'auto' }),
      }),
      expect.objectContaining({ workerSessionId: 'worker-session-1' }),
    );
    expect(vi.mocked(deps.resumeWorkerSession).mock.invocationCallOrder[0]).toBeLessThan(
      vi.mocked(deps.dispatchWorkerMessage).mock.invocationCallOrder[0]!,
    );
  });

  // 2026-11-17: a Lead staged a new source for Workers stopped at their Claude subscription
  // usage limit, then send_to_worker failed with SUBSCRIPTION_ACCOUNT_LIMITED: the dormant
  // Worker was woken on its old route before delivery applied the staged choice. Delivery owns
  // that start when a choice is staged. Tier: unit (injected deps, production send entry).
  it('lets delivery start a dormant worker on its staged route instead of waking the old one', async () => {
    const { deps, service, setWorker } = createDeps({
      hasPendingAgentSwitch: vi.fn((sessionId: string) => sessionId === 'worker-session-1'),
    });
    setWorker(createWorker({ status: 'error' }));

    await expect(
      service.sendToWorker({
        callerLeadSessionId: 'lead-1',
        targetSessionId: 'worker-1',
        message: '继续',
      }),
    ).resolves.toMatchObject({ ok: true });

    expect(deps.resumeWorkerSession).not.toHaveBeenCalled();
    expect(deps.dispatchWorkerMessage).toHaveBeenCalledWith(
      expect.objectContaining({ targetSessionId: 'worker-session-1', message: '继续' }),
    );
  });

  it('does not resume a running worker that still has a live session', async () => {
    const { deps, service, setWorker } = createDeps({
      getLiveSession: vi.fn(() => ({ isTurnRunning: () => false })),
    });
    setWorker(createWorker({ status: 'running' }));

    await expect(
      service.dispatchWorkerTask({
        targetSessionId: 'worker-session-1',
        message: '继续任务',
        dispatchMeta: { source: 'test-source', context: 'live-running-worker' },
      }),
    ).resolves.toMatchObject({ dispatched: true });

    expect(deps.resumeWorkerSession).not.toHaveBeenCalled();
    expect(deps.dispatchWorkerMessage).toHaveBeenCalledOnce();
  });

  it('clears prior report on direct turn start regardless of persisted status', async () => {
    const { calls, deps, getWorker, service, setWorker } = createDeps();
    setWorker(createWorker({ status: 'done' }));

    await service.handleWorkerTurnStarted('worker-session-1');

    expect(getWorker().status).toBe('running');
    expect(calls).toEqual(['updateWorkerStatus:running', 'broadcastOrcaWorkerChanged']);

    setWorker(createWorker({ status: 'running', latestReport: { state: 'dropped' } as OrcaStructuredWorkerReport }));
    calls.length = 0;
    vi.mocked(deps.updateWorkerStatus).mockClear();
    vi.mocked(deps.broadcastOrcaWorkerChanged).mockClear();

    // 新轮启动对 running 行同样清屏：终态被拒为陈旧或终态仍在途时行可能仍是
    // running，残留的旧 latest_report 会随新轮 done 投影压制未读提示。
    await service.handleWorkerTurnStarted('worker-session-1');

    expect(calls).toEqual(['updateWorkerStatus:running', 'broadcastOrcaWorkerChanged']);
    expect(deps.updateWorkerStatus).toHaveBeenCalledWith('worker-1', 'running', null);

    vi.mocked(deps.getWorkerLinkBySessionId).mockResolvedValueOnce(null);
    vi.mocked(deps.updateWorkerStatus).mockClear();
    vi.mocked(deps.broadcastOrcaWorkerChanged).mockClear();
    calls.length = 0;
    await service.handleWorkerTurnStarted('regular-session-1');

    expect(calls).toEqual([]);
    expect(deps.updateWorkerStatus).not.toHaveBeenCalled();
    expect(deps.broadcastOrcaWorkerChanged).not.toHaveBeenCalled();
  });

  it('resolves sendToWorker worker id to session id before dispatching', async () => {
    const { calls, deps, getWorker, service, setWorker } = createDeps();
    setWorker(createWorker({ status: 'idle', idleSince: '2026-07-21T10:00:00.000Z' }));

    await expect(
      service.sendToWorker({
        callerLeadSessionId: 'lead-1',
        targetSessionId: 'worker-1',
        message: '继续',
      }),
    ).resolves.toMatchObject({
      ok: true,
      wakeKind: 'resumed',
    } satisfies Partial<Extract<SendToWorkerResult, { ok: true }>>);

    expect(deps.getWorkerLinkBySessionId).not.toHaveBeenCalled();
    expect(deps.resumeWorkerSession).toHaveBeenCalledOnce();
    expect(getWorker().idleSince).toBeNull();
    expect(deps.dispatchWorkerMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        targetSessionId: 'worker-session-1',
        workerId: 'worker-1',
        dispatchMeta: {
          source: 'maker-ipc/collab',
          context: 'send_to_worker/worker-session-1/dispatch-worker-message',
        },
      }),
    );
    expect(calls).toEqual([
      'dispatchWorkerMessage:worker-1',
      'updateWorkerStatus:running',
      'broadcastOrcaWorkerChanged',
    ]);
  });

  it('passes an explicit steer choice through and reports steered or queued receipts', async () => {
    const { deps, service, setWorker } = createDeps();
    setWorker(createWorker({ status: 'running' }));
    vi.mocked(deps.dispatchWorkerMessage).mockImplementationOnce(async (params) => {
      await params.onAccepted?.();
      return {
        ok: true,
        mode: 'steered',
        clientId: 'client-1',
        dispatchOutcome: { kind: 'session-dispatch', source: params.dispatchMeta.source, dispatched: true },
        targetTitle: 'Worker',
        targetLastUserSendAt: null,
      };
    });
    const base = { callerLeadSessionId: 'lead-1', targetSessionId: 'worker-1', message: '改用方案 B' };
    await expect(service.sendToWorker({ ...base, delivery: 'steer' }))
      .resolves.toMatchObject({ ok: true, wakeKind: 'steered' });
    expect(deps.dispatchWorkerMessage).toHaveBeenLastCalledWith(expect.objectContaining({ delivery: 'steer' }));

    vi.mocked(deps.dispatchWorkerMessage).mockImplementationOnce(async (params) => ({
      ok: true,
      mode: 'queued',
      clientId: 'client-2',
      dispatchOutcome: { kind: 'session-dispatch', source: params.dispatchMeta.source, dispatched: true, wakeKind: 'queued' },
      targetTitle: 'Worker',
      targetLastUserSendAt: null,
      steerFallbackReason: 'STEER_UNSUPPORTED',
    }));
    await expect(service.sendToWorker({ ...base, delivery: 'steer' })).resolves.toMatchObject({
      ok: true,
      wakeKind: 'queued',
      queuedMessageId: 'client-2',
      steerFallbackReason: 'STEER_UNSUPPORTED',
    });

    await service.sendToWorker(base);
    expect(vi.mocked(deps.dispatchWorkerMessage).mock.calls.at(-1)?.[0]).not.toHaveProperty('delivery');
  });

  it('routes normal and interrupt tools through the shared ownership boundary with distinct modes', async () => {
    const order: string[] = [];
    const reserveWorkerMessage = vi.fn(async (params) => {
      order.push('reserve-head');
      params.onReserved?.();
      order.push('after-stop-request');
      await params.onAccepted?.();
      return {
        ok: true,
        mode: 'queued',
        clientId: 'replacement-1',
        dispatchOutcome: {
          kind: 'session-dispatch',
          source: params.dispatchMeta.source,
          dispatched: true,
          wakeKind: 'queued',
        },
        targetTitle: 'Worker',
        targetLastUserSendAt: null,
      } satisfies DispatchWorkerMessageResult;
    });
    const requestWorkerInterrupt = vi.fn(async () => {
      order.push('request-stop');
      return { stopOutcome: 'requested' as const, queuePaused: false };
    });
    const { deps, service } = createDeps({ reserveWorkerMessage, requestWorkerInterrupt });

    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-1',
      message: 'append',
    });
    await expect(
      service.interruptWorker({
        callerLeadSessionId: 'lead-1',
        targetSessionId: 'worker-1',
        message: 'replace',
      }),
    ).resolves.toEqual({
      ok: true,
      agentKind: 'codex',
      queuedMessageId: 'replacement-1',
      stopOutcome: 'requested',
      queuePaused: false,
    });

    expect(deps.listWorkersByLead).toHaveBeenCalledWith('lead-1');
    expect(deps.dispatchWorkerMessage).toHaveBeenCalledTimes(1);
    expect(reserveWorkerMessage).toHaveBeenCalledTimes(1);
    expect(order).toEqual(['reserve-head', 'request-stop', 'after-stop-request']);
    expect(deps.updateWorkerStatus).toHaveBeenCalledTimes(2);
    expect(deps.updateWorkerStatus).toHaveBeenNthCalledWith(1, 'worker-1', 'running');
    expect(deps.updateWorkerStatus).toHaveBeenNthCalledWith(2, 'worker-1', 'running');
    expect(deps.setWorkerLatestReport).toHaveBeenCalledWith('worker-1', null);
    expect(deps.broadcastOrcaWorkerChanged).toHaveBeenCalledTimes(2);
  });

  it.each([
    ['no-active-turn', false],
    ['unsupported', false],
    ['unconfirmed', false],
    ['waiting-for-safe-point', true],
  ] as const)(
    'keeps the replacement queued for %s and reports the existing pause state',
    async (stopOutcome, queuePaused) => {
      const { service } = createDeps({
        requestWorkerInterrupt: vi.fn(async () => ({ stopOutcome, queuePaused })),
      });

      await expect(
        service.interruptWorker({
          callerLeadSessionId: 'lead-1',
          targetSessionId: 'worker-session-1',
          message: 'replacement',
        }),
      ).resolves.toMatchObject({
        ok: true,
        queuedMessageId: 'interrupt-client-1',
        stopOutcome,
        queuePaused,
      });
    },
  );

  it('keeps the reserved replacement when the stop adapter throws synchronously', async () => {
    const { deps, service } = createDeps({
      requestWorkerInterrupt: vi.fn(() => {
        throw new Error('stop adapter failed');
      }),
    });

    await expect(
      service.interruptWorker({
        callerLeadSessionId: 'lead-1',
        targetSessionId: 'worker-session-1',
        message: 'replacement',
      }),
    ).resolves.toMatchObject({
      ok: true,
      queuedMessageId: 'interrupt-client-1',
      stopOutcome: 'unconfirmed',
    });
    expect(deps.log.warn).toHaveBeenCalledWith(
      'orca lead interrupt stop request could not be confirmed',
      expect.objectContaining({ workerId: 'worker-1', err: 'stop adapter failed' }),
    );
  });

  it('keeps a paused replacement at the queue head when the stop adapter rejects', async () => {
    const queue: string[] = ['older'];
    const reserveWorkerMessage = vi.fn(async (params) => {
      queue.unshift(params.message);
      params.onReserved?.();
      return {
        ok: true,
        mode: 'queued',
        clientId: 'paused-replacement',
        dispatchOutcome: {
          kind: 'session-dispatch',
          source: params.dispatchMeta.source,
          dispatched: true,
          wakeKind: 'queued',
        },
        targetTitle: 'Worker',
        targetLastUserSendAt: null,
      } satisfies DispatchWorkerMessageResult;
    });
    const { service } = createDeps({
      reserveWorkerMessage,
      requestWorkerInterrupt: vi.fn(async () => {
        throw new Error('stop rejected');
      }),
      getWorkerQueuePaused: vi.fn(() => true),
      getWorkerQueueHeld: vi.fn(() => false),
    });

    await expect(
      service.interruptWorker({
        callerLeadSessionId: 'lead-1',
        targetSessionId: 'worker-session-1',
        message: 'replacement',
      }),
    ).resolves.toMatchObject({
      ok: true,
      queuedMessageId: 'paused-replacement',
      stopOutcome: 'unconfirmed',
      queuePaused: true,
    });
    expect(queue).toEqual(['replacement', 'older']);
  });

  it('rolls back the shared accepted lifecycle when an interrupt reservation fails', async () => {
    const failure = {
      kind: 'session-dispatch' as const,
      source: 'maker-ipc/collab',
      dispatched: false as const,
      reason: 'cancelled-before-dispatch' as const,
      context: 'interrupt-failure',
      message: 'interrupt reservation failed after accepted',
    };
    const { calls, deps, getWorker, service } = createDeps({
      reserveWorkerMessage: vi.fn(async (params) => {
        params.onReserved?.();
        await params.onAccepted?.();
        return { ok: false, dispatchOutcome: failure } satisfies DispatchWorkerMessageResult;
      }),
    });

    await expect(
      service.interruptWorker({
        callerLeadSessionId: 'lead-1',
        targetSessionId: 'worker-session-1',
        message: 'replacement',
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'INTERNAL' });
    expect(getWorker().status).toBe('idle');
    expect(calls).toEqual([
      'updateWorkerStatus:running',
      'broadcastOrcaWorkerChanged',
      'updateWorkerStatus:idle',
      'broadcastOrcaWorkerChanged',
    ]);
    expect(deps.requestWorkerInterrupt).toHaveBeenCalledOnce();
  });

  it.each([false, true])('provides a reserved stop settlement ticket and preserves the stop result (fails=%s)', async fails => {
    let settleStop!: () => void;
    let rejectStop!: (err: Error) => void;
    let reserved!: () => void;
    const stop = new Promise<{ stopOutcome: 'requested'; queuePaused: false }>((resolve, reject) => {
      settleStop = () => resolve({ stopOutcome: 'requested', queuePaused: false }); rejectStop = reject;
    });
    const entered = new Promise<void>(resolve => { reserved = resolve; });
    const requestWorkerInterrupt = vi.fn(() => stop);
    const reserveWorkerMessage: OrcaTeamServiceDeps['reserveWorkerMessage'] = async params => {
      const ticket = params.onReserved?.();
      expect(ticket).toBeInstanceOf(Promise);
      reserved();
      await ticket;
      await params.onAccepted?.();
      await params.onAcceptedCommit?.();
      return { ok: true, mode: 'queued', clientId: 'replacement-1',
        dispatchOutcome: { kind: 'session-dispatch', source: params.dispatchMeta.source,
          dispatched: true, wakeKind: 'queued' }, targetTitle: null, targetLastUserSendAt: null };
    };
    const { deps, service } = createDeps({ requestWorkerInterrupt, reserveWorkerMessage });
    const interrupt = service.interruptWorker({ callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1', message: 'replacement' });
    try {
      await entered;
      expect(requestWorkerInterrupt).toHaveBeenCalledOnce();
      expect(deps.updateWorkerStatus).not.toHaveBeenCalled();
      if (fails) rejectStop(new Error('stop failed')); else settleStop();
      await expect(interrupt).resolves.toMatchObject({ ok: true,
        stopOutcome: fails ? 'unconfirmed' : 'requested', queuePaused: false });
      expect(requestWorkerInterrupt).toHaveBeenCalledOnce();
    } finally { settleStop(); await interrupt; }
  });

  it('keeps done acknowledgement mutually exclusive with an in-flight interrupt dispatch', async () => {
    let settleStop!: (value: { stopOutcome: 'requested'; queuePaused: false }) => void;
    const stopPending = new Promise<{ stopOutcome: 'requested'; queuePaused: false }>((resolve) => {
      settleStop = resolve;
    });
    const requestWorkerInterrupt = vi.fn(() => stopPending);
    const { service } = createDeps({ requestWorkerInterrupt });

    const interrupt = service.interruptWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: 'replacement',
    });
    await vi.waitFor(() => expect(requestWorkerInterrupt).toHaveBeenCalledOnce());

    await expect(
      service.idleWorker({
        callerLeadSessionId: 'lead-1',
        workerId: 'worker-1',
        expectedStatus: 'done',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'WORKER_STATE_CHANGED',
      message: 'worker worker-1 has a dispatch in progress',
    });

    settleStop({ stopOutcome: 'requested', queuePaused: false });
    await expect(interrupt).resolves.toMatchObject({ ok: true, stopOutcome: 'requested' });
  });

  it('rejects cross-lead interrupts before reserving or stopping', async () => {
    const { deps, service } = createDeps();
    await expect(
      service.interruptWorker({
        callerLeadSessionId: 'other-lead',
        targetSessionId: 'worker-session-1',
        message: 'replacement',
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'NOT_FOUND' });
    expect(deps.reserveWorkerMessage).not.toHaveBeenCalled();
    expect(deps.requestWorkerInterrupt).not.toHaveBeenCalled();
  });

  it('rejects ambiguous sendToWorker worker references before resume or dispatch', async () => {
    const { calls, deps, service, setWorkers } = createDeps();
    setWorkers([
      createWorker({
        id: 'ambiguous-ref',
        sessionId: 'worker-session-a',
        status: 'running',
      }),
      createWorker({
        id: 'worker-b',
        sessionId: 'ambiguous-ref',
        status: 'running',
      }),
    ]);

    await expect(
      service.sendToWorker({
        callerLeadSessionId: 'lead-1',
        targetSessionId: 'ambiguous-ref',
        message: '继续',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'INTERNAL',
      message: 'worker reference ambiguous-ref matched multiple workers',
    });

    expect(calls).toEqual([]);
    expect(deps.resumeWorkerSession).not.toHaveBeenCalled();
    expect(deps.dispatchWorkerMessage).not.toHaveBeenCalled();
  });

  it('sends to worker by session id and broadcasts after dispatch is accepted', async () => {
    const { calls, deps, service } = createDeps();

    await expect(
      service.sendToWorker({
        callerLeadSessionId: 'lead-1',
        targetSessionId: 'worker-session-1',
        message: '继续',
      }),
    ).resolves.toMatchObject({
      ok: true,
      wakeKind: 'resumed',
    } satisfies Partial<Extract<SendToWorkerResult, { ok: true }>>);

    expect(deps.dispatchWorkerMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        targetSessionId: 'worker-session-1',
        workerId: 'worker-1',
        dispatchMeta: {
          source: 'maker-ipc/collab',
          context: 'send_to_worker/worker-session-1/dispatch-worker-message',
        },
      }),
    );
    expect(calls).toEqual([
      'dispatchWorkerMessage:worker-1',
      'updateWorkerStatus:running',
      'broadcastOrcaWorkerChanged',
    ]);
  });

  it.each([
    ['worker id', 'worker-1'],
    ['worker session id', 'worker-session-1'],
  ] as const)(
    'treats cross-lead sendToWorker by %s as not found at the external caller boundary',
    async (_label, targetSessionId) => {
      const { calls, deps, service } = createDeps();

      await expect(
        service.sendToWorker({
          callerLeadSessionId: 'lead-other',
          targetSessionId,
          message: '继续',
        }),
      ).resolves.toMatchObject({
        ok: false,
        errorCode: 'NOT_FOUND',
      });

      expect(calls).toEqual([]);
      expect(deps.resumeWorkerSession).not.toHaveBeenCalled();
      expect(deps.dispatchWorkerMessage).not.toHaveBeenCalled();
    },
  );

  it('returns NOT_FOUND for unknown sendToWorker target before resume or dispatch', async () => {
    const { calls, deps, service } = createDeps();

    await expect(
      service.sendToWorker({
        callerLeadSessionId: 'lead-1',
        targetSessionId: 'missing-worker-session',
        message: '继续',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'NOT_FOUND',
    });

    expect(calls).toEqual([]);
    expect(deps.resumeWorkerSession).not.toHaveBeenCalled();
    expect(deps.dispatchWorkerMessage).not.toHaveBeenCalled();
  });

  it('normalizes resume failures to AGENT_NOT_READY for sendToWorker', async () => {
    const { deps, service } = createDeps({
      resumeWorkerSession: vi.fn(async () => {
        throw new Error('rehydrate failed');
      }),
    });

    await expect(
      service.sendToWorker({
        callerLeadSessionId: 'lead-1',
        targetSessionId: 'worker-session-1',
        message: '继续',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'AGENT_NOT_READY',
      message: 'rehydrate failed',
    });

    expect(deps.dispatchWorkerMessage).not.toHaveBeenCalled();
    expect(deps.updateWorkerStatus).not.toHaveBeenCalled();
    expect(deps.broadcastOrcaWorkerChanged).not.toHaveBeenCalled();
  });

  // 2026-11-17: the Lead only saw AGENT_NOT_READY with the raw account code and could not
  // tell that another route continues the same Worker. Unit: production send entry; the code
  // stays AGENT_NOT_READY, the original message is kept after the explanation.
  it('explains a subscription usage limit on sendToWorker and how to continue the same worker', async () => {
    const original = '[SUBSCRIPTION_ACCOUNT_LIMITED] The task subscription account is waiting for its usage window to reset\nresetAtMs=1794878999000';
    const { service } = createDeps({
      resumeWorkerSession: vi.fn(async () => { throw new Error(original); }),
    });

    const result = await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '继续',
    });

    expect(result).toMatchObject({ ok: false, errorCode: 'AGENT_NOT_READY' });
    const message = result.ok ? '' : result.message;
    expect(message).toContain(`until ${new Date(1794878999000).toISOString()}`);
    expect(message).toContain('set_worker_runtime');
    expect(message).toContain('Keep the selected model when changing accounts');
    expect(message.endsWith(original)).toBe(true);
  });

  it.each([
    ['SESSION_RUNNING', 'BUSY'],
    ['SEND_FAILED', 'AGENT_NOT_READY'],
  ] as const)(
    'normalizes host dispatch failure %s to public %s for sendToWorker',
    async (hostCode, publicCode) => {
      const { service } = createDeps({
        dispatchWorkerMessage: vi.fn(
          async (params) =>
            ({
              ok: false,
              dispatchOutcome: {
                kind: 'host-send',
                accepted: false,
                code: hostCode,
                message: `${hostCode} failure`,
                source: params.dispatchMeta.source,
                context: params.dispatchMeta.context,
              },
            }) satisfies DispatchWorkerMessageResult,
        ),
      });

      await expect(
        service.sendToWorker({
          callerLeadSessionId: 'lead-1',
          targetSessionId: 'worker-session-1',
          message: '继续',
        }),
      ).resolves.toMatchObject({
        ok: false,
        errorCode: publicCode,
      });
    },
  );

  it('does not auto-bridge a queued worker task until dispatch is accepted', async () => {
    const acceptedCallback: { current: (() => void | Promise<void>) | null } = { current: null };
    const committedCallback: { current: (() => void | Promise<void>) | null } = { current: null };
    const leadMessages: string[] = [];
    const { service } = createDeps({
      dispatchWorkerMessage: vi.fn(async (params) => {
        acceptedCallback.current = params.onAccepted ?? null;
        committedCallback.current = params.onAcceptedCommit ?? null;
        return {
          ok: true,
          mode: 'queued',
          clientId: 'client-queued-1',
          dispatchOutcome: {
            kind: 'session-dispatch',
            source: params.dispatchMeta.source,
            dispatched: true,
            wakeKind: 'queued',
          },
          targetTitle: 'Worker',
          targetLastUserSendAt: null,
        } satisfies DispatchWorkerMessageResult;
      }),
      sendAutoBridgeToLead: vi.fn(async (_leadSessionId, message) => {
        leadMessages.push(message);
        return { accepted: true };
      }),
    });

    await expect(
      service.dispatchWorkerTask({
        targetSessionId: 'worker-session-1',
        message: '分析 issue',
        dispatchMeta: { source: 'test-source', context: 'queued-test' },
      }),
    ).resolves.toMatchObject({
      dispatched: false,
      queued: true,
      dispatchOutcome: {
        kind: 'session-dispatch',
        source: 'test-source',
        dispatched: true,
        wakeKind: 'queued',
      },
    });

    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '完成了',
    });

    expect(leadMessages).toEqual([]);

    const accept = acceptedCallback.current;
    if (!accept) throw new Error('accepted callback was not captured');
    await accept();
    await committedCallback.current?.();
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '完成了',
    });

    expect(leadMessages).toEqual([autoBridged('完成了')]);
  });

  it('rolls back running status and pending auto-bridge when accepted dispatch returns failure', async () => {
    const leadMessages: string[] = [];
    const failure = {
      kind: 'session-dispatch' as const,
      source: 'test-source',
      dispatched: false as const,
      reason: 'cancelled-before-dispatch' as const,
      context: 'failure-test',
      message: 'Session send was cancelled before vendor dispatch: failure-test',
    };
    const { calls, getWorker, service } = createDeps({
      dispatchWorkerMessage: vi.fn(async (params) => {
        calls.push(`dispatchWorkerMessage:${params.workerId}`);
        await params.onAccepted?.();
        return {
          ok: false,
          dispatchOutcome: failure,
        } satisfies DispatchWorkerMessageResult;
      }),
      sendAutoBridgeToLead: vi.fn(async (_leadSessionId, message) => {
        leadMessages.push(message);
        return { accepted: true };
      }),
    });

    await expect(
      service.dispatchWorkerTask({
        targetSessionId: 'worker-session-1',
        message: '会失败',
        dispatchMeta: { source: 'test-source', context: 'failure-test' },
      }),
    ).resolves.toEqual({
      dispatched: false,
      dispatchOutcome: failure,
    });

    expect(getWorker().status).toBe('idle');
    expect(calls).toEqual([
      'dispatchWorkerMessage:worker-1',
      'updateWorkerStatus:running',
      'broadcastOrcaWorkerChanged',
      'updateWorkerStatus:idle',
      'broadcastOrcaWorkerChanged',
    ]);

    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '不应 bridge',
    });
    expect(leadMessages).toEqual([]);
  });

  it('rolls back running status and pending auto-bridge when accepted dispatch throws', async () => {
    const leadMessages: string[] = [];
    const { calls, getWorker, service } = createDeps({
      dispatchWorkerMessage: vi.fn(async (params) => {
        calls.push(`dispatchWorkerMessage:${params.workerId}`);
        await params.onAccepted?.();
        throw new Error('dispatch exploded');
      }),
      sendAutoBridgeToLead: vi.fn(async (_leadSessionId, message) => {
        leadMessages.push(message);
        return { accepted: true };
      }),
    });

    await expect(
      service.dispatchWorkerTask({
        targetSessionId: 'worker-session-1',
        message: '会抛错',
        dispatchMeta: { source: 'test-source', context: 'throw-test' },
      }),
    ).resolves.toMatchObject({
      dispatched: false,
      dispatchOutcome: {
        kind: 'host-send',
        source: 'test-source',
        context: 'throw-test',
        code: 'SEND_FAILED',
      },
    });

    expect(getWorker().status).toBe('idle');
    expect(calls).toEqual([
      'dispatchWorkerMessage:worker-1',
      'updateWorkerStatus:running',
      'broadcastOrcaWorkerChanged',
      'updateWorkerStatus:idle',
      'broadcastOrcaWorkerChanged',
    ]);

    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '不应 bridge',
    });
    expect(leadMessages).toEqual([]);
  });

  it.each(['status update', 'broadcast'] as const)(
    'cancels vendor dispatch and restores accepted state when the running %s fails',
    async (failurePoint) => {
      const h = createDeps();
      const updateWorkerStatus = h.deps.updateWorkerStatus;
      const broadcast = h.deps.broadcastOrcaWorkerChanged;
      h.setManualInterrupt('lead_interrupt');
      if (failurePoint === 'status update') {
        h.deps.updateWorkerStatus = vi.fn(async (workerId, status) => {
          if (status === 'running') throw new Error('status write failed');
          await updateWorkerStatus(workerId, status);
        });
      } else {
        h.deps.broadcastOrcaWorkerChanged = vi.fn(() => {
          throw new Error('broadcast failed');
        });
      }

      await expect(
        h.service.sendToWorker({
          callerLeadSessionId: 'lead-1',
          targetSessionId: 'worker-session-1',
          message: 'must not dispatch with partial lifecycle state',
        }),
      ).resolves.toMatchObject({ ok: false, errorCode: 'AGENT_NOT_READY' });

      expect(h.getWorker().status).toBe('idle');
      expect(h.service.captureWorkerTerminalTurn('worker-session-1').manualInterrupt).toMatchObject(
        { reason: 'lead_interrupt' },
      );
      if (failurePoint === 'broadcast') {
        expect(broadcast).not.toHaveBeenCalled();
      }
    },
  );

  it('delivers a queued dispatch after the issuing turn is gone', async () => {
    let delayed: (() => void | Promise<void>) | undefined;
    let turnAlive = true;
    const roundGuard = vi.fn(async () => {
      if (!turnAlive) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
    });
    const deliveryGuard = vi.fn(async () => {});
    const h = createDeps({
      captureControlAuthority: async () => roundGuard,
      captureDeliveryAuthority: async () => deliveryGuard,
      dispatchWorkerMessage: vi.fn(async (params) => {
        delayed = () =>
          runAcceptedCallback(params.onAccepted, params.targetSessionId, 'queued-input', h.deps.log);
        return {
          ok: true as const,
          mode: 'queued' as const,
          clientId: 'queued-input',
          dispatchOutcome: {
            kind: 'session-dispatch' as const,
            source: params.dispatchMeta.source,
            dispatched: true as const,
            wakeKind: 'queued' as const,
          },
          targetTitle: 'Worker',
          targetLastUserSendAt: null,
        };
      }),
    });

    await expect(
      h.service.sendToWorker({
        callerLeadSessionId: 'lead-1',
        targetSessionId: 'worker-session-1',
        message: 'queued while the worker was busy',
      }),
    ).resolves.toMatchObject({ wakeKind: 'queued' });

    // The worker drains its queue much later: the issuing turn is long over.
    turnAlive = false;
    await expect(delayed!()).resolves.toBeUndefined();

    expect(deliveryGuard).toHaveBeenCalled();
    expect(h.getWorker().status).toBe('running');
  });

  it('cancels an accepted queue item when its linked Lead is archived before the team ends', async () => {
    let delayed: (() => void | Promise<void>) | undefined;
    const row = { status: 'active', sideChatClosePending: false,
      clearedAt: null, permissionMode: 'auto', planModeEnabled: false };
    const baselines = captureOrcaDeliveryBaselines({ row, live: null });
    const h = createDeps({
      captureControlAuthority: async () => async () => {},
      captureDeliveryAuthority: async () => async () => {
        if (evaluateOrcaDeliveryScope({ ...baselines, row, live: null }) !== 'ok')
          throw new Error('Orca task is no longer deliverable');
      },
      dispatchWorkerMessage: vi.fn(async (params) => {
        delayed = () =>
          runAcceptedCallback(params.onAccepted, params.targetSessionId, 'queued-input', h.deps.log);
        return {
          ok: true as const,
          mode: 'queued' as const,
          clientId: 'queued-input',
          dispatchOutcome: {
            kind: 'session-dispatch' as const,
            source: params.dispatchMeta.source,
            dispatched: true as const,
            wakeKind: 'queued' as const,
          },
          targetTitle: 'Worker',
          targetLastUserSendAt: null,
        };
      }),
    });

    await h.service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: 'queued before the team ended',
    });
    row.status = 'archived';
    row.sideChatClosePending = true;

    await expect(delayed!()).rejects.toBeInstanceOf(AcceptedCallbackDispatchCancelled);
    expect(h.getWorker().status).toBe('idle');
  });

  it('retries a deferred done acknowledgement after the issuing turn ended', async () => {
    let turnRunning = true;
    let roundAlive = true;
    let deliverable = true;
    const deliveryGuard = vi.fn(async () => {
      if (!deliverable) throw new Error('Orca task is no longer deliverable');
    });
    const h = createDeps({
      getLiveSession: vi.fn(() => ({ isTurnRunning: () => turnRunning })),
      captureDeliveryAuthority: async () => deliveryGuard,
    });
    h.setWorker(createWorker({ status: 'done' }));

    await expect(
      h.service.idleWorker(
        { callerLeadSessionId: 'lead-1', workerId: 'worker-1', expectedStatus: 'done' },
        {
          assertCurrent: async () => {
            if (!roundAlive) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED');
          },
          assertDeliveryCurrent: deliveryGuard,
        },
      ),
    ).resolves.toMatchObject({ ok: false, errorCode: 'WORKER_STATE_CHANGED' });

    // The issuing turn ends before the worker's terminal boundary.
    turnRunning = false;
    roundAlive = false;
    await h.service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: 'finished',
    });

    expect(deliveryGuard).toHaveBeenCalled();
    expect(h.getWorker().status).toBe('idle');
  });

  it('does not acquire delivery authority for an independent UI acknowledgement', async () => {
    let turnRunning = true;
    const captureDeliveryAuthority = vi.fn(async () => async () => {
      throw new Error('Orca task is no longer deliverable');
    });
    const h = createDeps({
      getLiveSession: vi.fn(() => ({ isTurnRunning: () => turnRunning })),
      captureDeliveryAuthority,
    });
    h.setWorker(createWorker({ status: 'done' }));

    // A renderer confirmation carries no caller guard, so it keeps the no-credential semantics.
    await expect(
      h.service.idleWorker({ callerLeadSessionId: 'lead-1', workerId: 'worker-1', expectedStatus: 'done' }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'WORKER_STATE_CHANGED' });

    turnRunning = false;
    await h.service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: 'finished',
    });

    expect(captureDeliveryAuthority).not.toHaveBeenCalled();
    expect(h.getWorker().status).toBe('idle');
  });

  it('does not let an older provisional rollback overwrite a newer manual interrupt', async () => {
    let accepted: (() => void | Promise<void>) | undefined;
    let rollback: (() => void | Promise<void>) | undefined;
    const h = createDeps({
      dispatchWorkerMessage: vi.fn(async (params) => {
        accepted = params.onAccepted;
        rollback = params.onAcceptedRollback;
        return {
          ok: true,
          mode: 'queued',
          clientId: 'manual-cas',
          dispatchOutcome: {
            kind: 'session-dispatch',
            source: params.dispatchMeta.source,
            dispatched: true,
            wakeKind: 'queued',
          },
          targetTitle: 'Worker',
          targetLastUserSendAt: null,
        } satisfies DispatchWorkerMessageResult;
      }),
    });
    h.setManualInterrupt('lead_interrupt');
    await h.service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: 'queued replacement',
    });
    await accepted?.();
    h.setManualInterrupt('user_stop');

    await rollback?.();

    expect(h.getWorker().status).toBe('idle');
    expect(h.service.captureWorkerTerminalTurn('worker-session-1').manualInterrupt).toMatchObject({
      reason: 'user_stop',
    });
  });

  it('rolls back queued dispatch from accepted-boundary state instead of enqueue-time pending', async () => {
    const queuedAccepted: { current: (() => void | Promise<void>) | null } = { current: null };
    const queuedRollback: { current: (() => void | Promise<void>) | null } = { current: null };
    const leadMessages: string[] = [];
    let dispatchCount = 0;
    const { getWorker, service, setWorker } = createDeps({
      dispatchWorkerMessage: vi.fn(async (params) => {
        dispatchCount += 1;
        if (dispatchCount === 1) {
          await params.onAccepted?.();
          return {
            ok: true,
            mode: 'dispatched',
            clientId: 'client-a',
            dispatchOutcome: {
              kind: 'session-dispatch',
              source: params.dispatchMeta.source,
              dispatched: true,
            },
            targetTitle: 'Worker',
            targetLastUserSendAt: null,
          } satisfies DispatchWorkerMessageResult;
        }

        queuedAccepted.current = params.onAccepted ?? null;
        queuedRollback.current = params.onAcceptedRollback ?? null;
        return {
          ok: true,
          mode: 'queued',
          clientId: 'client-b',
          dispatchOutcome: {
            kind: 'session-dispatch',
            source: params.dispatchMeta.source,
            dispatched: true,
            wakeKind: 'queued',
          },
          targetTitle: 'Worker',
          targetLastUserSendAt: null,
        } satisfies DispatchWorkerMessageResult;
      }),
      sendAutoBridgeToLead: vi.fn(async (_leadSessionId, message) => {
        leadMessages.push(message);
        return { accepted: true };
      }),
    });

    await service.dispatchWorkerTask({
      targetSessionId: 'worker-session-1',
      message: '任务 A',
      dispatchMeta: { source: 'test-source', context: 'task-a' },
    });
    await expect(
      service.dispatchWorkerTask({
        targetSessionId: 'worker-session-1',
        message: '任务 B',
        dispatchMeta: { source: 'test-source', context: 'task-b' },
      }),
    ).resolves.toMatchObject({ dispatched: false, queued: true });

    service.clearAutoBridgeState('worker-session-1');
    setWorker({ ...getWorker(), status: 'done' });

    const accept = queuedAccepted.current;
    const rollback = queuedRollback.current;
    if (!accept || !rollback) throw new Error('queued callbacks were not captured');
    await accept();
    await rollback();

    expect(getWorker().status).toBe('done');

    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '不应复活旧 pending',
    });
    expect(leadMessages).toEqual([]);
  });

  it('keeps pending auto-bridge state when lead delivery is not accepted', async () => {
    const leadMessages: string[] = [];
    const sendAutoBridgeToLead = vi.fn(async (_leadSessionId: string, message: string) => {
      leadMessages.push(message);
      return { accepted: leadMessages.length > 1 };
    });
    const { service } = createDeps({ sendAutoBridgeToLead });

    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '分析 issue',
    });

    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '第一次结果',
    });
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '第二次结果',
    });

    expect(sendAutoBridgeToLead).toHaveBeenCalledTimes(2);
    expect(leadMessages).toEqual([
      autoBridged('第一次结果'),
      autoBridged('第二次结果'),
    ]);
  });

  // 六态只有 Worker 能声明：无结构化回报的投递一律 open，宿主绝不补第七态。
  it('routes a bridged delivery without a report state to open', async () => {
    const leadMessages: string[] = [];
    const sendAutoBridgeToLead = vi.fn(async (_leadSessionId: string, message: string) => {
      leadMessages.push(message);
      return { accepted: true };
    });
    const { service } = createDeps({ sendAutoBridgeToLead });

    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '分析 issue',
    });
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '没有交报告',
    });

    expect(leadMessages).toHaveLength(1);
    expect(leadMessages[0]!.startsWith(AUTO_BRIDGED_NO_STATE)).toBe(true);
  });

  // 自动回传按定义不带状态：一旦存在「带状态」的头部，就意味着宿主开始替 Worker 推断状态。
  it('exposes no state-carrying auto-bridge header', async () => {
    const mod = await import('../orcaTeamService.js');

    expect(mod).not.toHaveProperty('ORCA_AUTO_BRIDGE_STATE_HEADER');
    expect(mod).toHaveProperty('ORCA_AUTO_BRIDGE_NO_STATE_HEADER');
  });

  // 漏报是偶发而不是惯例：让它在发生地可见，而不是每单都贴在正文里。
  it('reminds a worker about its missed report once on the next dispatch', async () => {
    const leadMessages: string[] = [];
    const sendAutoBridgeToLead = vi.fn(async (_leadSessionId: string, message: string) => {
      leadMessages.push(message);
      return { accepted: true };
    });
    const { service, deps } = createDeps({ sendAutoBridgeToLead });

    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '第一单',
    });
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '忘了交报告',
    });
    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '第二单',
    });
    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '第三单',
    });

    const payloads = vi.mocked(deps.dispatchWorkerMessage).mock.calls.map(
      (call) => (call[0] as { message: string }).message,
    );
    // 第一单不带提醒（此前没有漏报），第二单带一次，第三单不再带。
    expect(payloads[0]).not.toContain('没有调用 send_to_lead(report)');
    const second = payloads.find((text) => text.includes('第二单')) ?? '';
    const third = payloads.find((text) => text.includes('第三单')) ?? '';
    expect(second).toContain('没有调用 send_to_lead(report)');
    expect(third).not.toContain('没有调用 send_to_lead(report)');
    expect(payloads.filter((text) => text.includes('没有调用 send_to_lead(report)'))).toHaveLength(
      1,
    );
  });

  // 2026-11-10 Super-agent 结构化回报：六态映射到现有 worker 状态机，且不改变结算不变量。
  // 生产入口：service.captureLocalWorkerReport 回执 → handleWorkerTerminalTurn（与主进程事件
  // 适配器同一路径）；unit tier 同本文件其余用例。
  it.each([
    { state: 'waiting' as const, turn: 'done' as const, status: 'idle' as const },
    { state: 'ready' as const, turn: 'done' as const, status: 'done' as const },
    { state: 'dropped' as const, turn: 'done' as const, status: 'done' as const },
    // 一轮干净结束、只是在等人回答：不是执行异常，落 done 让用户看到，问题由面板标记与通知承载。
    { state: 'blocked' as const, turn: 'done' as const, status: 'done' as const },
    { state: 'failed' as const, turn: 'error' as const, status: 'error' as const },
  ])('maps a $state report to a $status worker without a text bridge', async ({ state, turn, status }) => {
    const leadMessages: string[] = [];
    const { deps, getWorker, service } = createDeps({
      sendAutoBridgeToLead: vi.fn(async (_lead: string, message: string) => {
        leadMessages.push(message);
        return { accepted: true };
      }),
    });
    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '干活',
    });
    const report = {
      state,
      summary: '已完成登录修复',
      ...(state === 'blocked' || state === 'failed' ? { question: '选方案 A 还是 B' } : {}),
    };
    await service.captureLocalWorkerReport('worker-session-1')(true, { delivered: true, report });

    // 非 progress 的状态都当场结算欠回报，Lead 不会永远等一个已到达的回报。
    expect(service.hasPendingWorkerReports('lead-1')).toBe(false);

    await service.handleWorkerTerminalTurn({ sessionId: 'worker-session-1', status: turn, finalText: '文本' });

    expect(getWorker().status).toBe(status);
    if (state === 'waiting') {
      expect(deps.markWorkerIdle).toHaveBeenCalledWith('worker-1');
      expect(deps.updateWorkerStatus).not.toHaveBeenCalledWith('worker-1', expect.anything(), expect.anything());
    } else {
      expect(deps.updateWorkerStatus).toHaveBeenCalledWith('worker-1', status, expect.objectContaining({ state }));
    }
    // 结构化回报已送达 Lead：本轮不再补发一段自由文本。
    expect(leadMessages).toEqual([]);
  });

  // 终态先到、回报后到（真实竞态）：回报侧必须补做映射，否则 waiting / blocked 会永久停在 done。
  it('maps an in-flight report that lands after the terminal turn', async () => {
    const { deps, getWorker, service } = createDeps();
    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '干活',
    });
    // 回执在终态前捕获、在终态之后落地：真实竞态，不能停在 done。
    const finish = service.captureLocalWorkerReport('worker-session-1');
    const terminal = service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '文本',
    });
    await finish(true, {
      delivered: true,
      report: { state: 'waiting', summary: '这一轮做完了，没有遗留问题' },
    });
    await terminal;

    expect(getWorker().status).toBe('idle');
    expect(deps.setWorkerLatestReport).toHaveBeenCalledWith('worker-1', expect.objectContaining({ state: 'waiting' }));
  });

  // 跨设备回报（P2 codex-connector 2026-12-07）：跨设备路径（manageWorkerStatus:false）
  // 之前只渲染不落库——waiting/failed 不映射、dropped 不清未读。persistWorkerReportOutcome
  // 与本地回执同一条数据路径，但不结算欠回报：结算权在远程运行时（runReportDelivery 的
  // settleTeam），它持有已回报派活输入。
  it('persists a cross-device report outcome without settling the lead obligation', async () => {
    const { deps, getWorker, service } = createDeps();
    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '干活',
    });
    await service.persistWorkerReportOutcome('worker-session-1')(true, {
      delivered: true,
      report: { state: 'waiting', summary: '做完了，等人工确认' },
    });

    // 六态映射照常生效：waiting 落 idle，latest_report 带上结构化回报。
    expect(getWorker().status).toBe('idle');
    expect(deps.setWorkerLatestReport).toHaveBeenCalledWith('worker-1', expect.objectContaining({ state: 'waiting' }));
    // 只落结论：欠回报仍未结算（对照 captureLocalWorkerReport 路径的当场结算）。
    expect(service.hasPendingWorkerReports('lead-1')).toBe(true);
  });

  // 会话终结回收（P2 codex-connector 2026-12-07）：forgetSessionMemoryState 不能只清
  // Lead 键的派活主张账，本会话的三张回报账（auto-bridge / 报告来源 / 直轮结论）也要
  // 一起走，否则长驻进程里已关会话仍可通过服务地图触达（含整段回报原文）。
  it('forgetSessionMemoryState sweeps the worker-side report maps for the session', async () => {
    // 带活 runtime（同一实例）：派活与回执要做轮次身份核对。
    const runtime = { isTurnRunning: () => false, getTurnGeneration: () => 1, hasLiveBackgroundWork: async () => false };
    const { deps, service } = createDeps({ getLiveSession: () => runtime });
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '干活' });
    // 排队回报把整段原文挂进可触达面：改写保护按来源 id 命中，投影落 worker 行。
    await service.captureLocalWorkerReport('worker-session-1')(true, {
      delivered: false,
      queuedMessageId: 'queued-1',
      report: { state: 'ready', summary: '做完了：三张图核对通过' },
    });
    expect(service.workerReportWithdrawalStanding('worker-session-1', 'queued-1')).toBe('last');
    expect(deps.setWorkerLatestReport).toHaveBeenCalledWith('worker-1', expect.objectContaining({ state: 'ready' }));

    // 会话终结回收：三张回报账随会话销毁，改写保护与投影来源一并不可达。
    service.forgetSessionMemoryState('worker-session-1');
    expect(service.workerReportWithdrawalStanding('worker-session-1', 'queued-1')).toBe('untracked');
  });


  // A 轮派活的回执在途时用户又发了新消息（直连轮 B）：行已被 B 改回 running，
  // A 的旧回执落地时不得按 A 保存的终态把 B 的 running 覆盖成 done，也不得写 latest_report。
  it('does not let an in-flight dispatch report overwrite a newer direct turn', async () => {
    let generation = 1;
    const runtime = {
      isTurnRunning: () => false,
      getTurnGeneration: () => generation,
      hasLiveBackgroundWork: async () => false,
    };
    const { deps, getWorker, service } = createDeps({ getLiveSession: () => runtime });
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '干活' });
    // A 轮的 send_to_lead 回执在途（终态还没到）。
    const finish = service.captureLocalWorkerReport('worker-session-1');
    // A 轮终态：真实终态记在 A 的账上，随后在锁外等在途回执落地。
    const terminal = service.handleWorkerTerminalTurn({ sessionId: 'worker-session-1', status: 'done', finalText: '文本' });
    await vi.waitFor(() => expect(getWorker().status).toBe('done'));
    // 用户又发了一条：直连轮 B 开始，行改回 running（派活条目 A 仍在注册表里）。
    generation = 2;
    await service.handleWorkerTurnStarted('worker-session-1');
    expect(getWorker().status).toBe('running');
    // A 轮的回执这时才落地：行属于 B，A 的结论不得写进来。
    await finish(true, { delivered: true, report: { state: 'ready', summary: 'A 轮的结论' } });
    await terminal;
    expect(getWorker().status).toBe('running');
    expect(deps.setWorkerLatestReport).not.toHaveBeenCalledWith('worker-1', expect.objectContaining({ state: 'ready' }));
  });

  // 派活轮的在途 progress 同样要复核轮次身份：换轮后行属于新轮，旧进度不得写进去。
  it('does not let an in-flight dispatch progress overwrite a newer direct turn', async () => {
    let generation = 1;
    const runtime = {
      isTurnRunning: () => false,
      getTurnGeneration: () => generation,
      hasLiveBackgroundWork: async () => false,
    };
    const { deps, getWorker, service } = createDeps({ getLiveSession: () => runtime });
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '干活' });
    // progress 的归属查询卡住：A 轮的进度还在路上。
    let releaseLink!: () => void;
    const linkGate = new Promise<void>((resolve) => { releaseLink = resolve; });
    const originalLink = deps.getWorkerLinkBySessionId;
    let linkCalls = 0;
    deps.getWorkerLinkBySessionId = async (sessionId: string) => {
      linkCalls += 1;
      if (linkCalls === 1) await linkGate;
      return originalLink(sessionId);
    };
    const pending = service.recordWorkerReport('worker-session-1', { state: 'progress', summary: 'A 轮旧进度' });
    // 用户又发了一条：直连轮 B 开始（行改回 running，派活条目 A 仍在）。
    generation = 2;
    await service.handleWorkerTurnStarted('worker-session-1');
    releaseLink();
    await pending;
    expect(getWorker().latestReport).toBeNull();
    expect(deps.setWorkerLatestReport).not.toHaveBeenCalledWith('worker-1', expect.objectContaining({ state: 'progress' }));
  });
  // 终态先到、回执后落时，投影写进了 worker 行，来源也必须一起登记：
  // 终态收尾会清掉派活条目，来源丢了就再也没法在队列内容被改写时作废这份投影。
  it('keeps the queued report source after the terminal observed the turn', async () => {
    // 稳定的运行实例：终态收尾会清掉派活条目，来源只剩独立登记这一份。
    const runtime = { isTurnRunning: () => false, getTurnGeneration: () => 1, hasLiveBackgroundWork: async () => false };
    const { deps, getWorker, service } = createDeps({ getLiveSession: () => runtime });
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '干活' });
    const finish = service.captureLocalWorkerReport('worker-session-1');
    // 终态先到：这一轮已被终态观察到，回执还在路上。
    // 终态临界区里的广播发生在 terminalObserved 置位之后，用它做同步点。
    const broadcastsBefore = vi.mocked(deps.broadcastOrcaWorkerChanged).mock.calls.length;
    const terminal = service.handleWorkerTerminalTurn({ sessionId: 'worker-session-1', status: 'done', finalText: '文本' });
    await vi.waitFor(() => expect(vi.mocked(deps.broadcastOrcaWorkerChanged).mock.calls.length).toBeGreaterThan(broadcastsBefore));
    // 回执这时落地：走终态已观察分支，投影写进 worker 行。
    await finish(true, { delivered: true, queuedMessageId: 'queued-1', report: { state: 'dropped', summary: '没做' } });
    await terminal;
    // 回执落地后，投影在 worker 行上。
    expect(getWorker().latestReport?.state).toBe('dropped');
    // 终态收尾清掉了派活条目；队列内容随后被改写时，仍要能作废这份投影。
    await service.workerReportQueuedContentMutated('worker-session-1', ['queued-1']);
    expect(getWorker().latestReport).toBeNull();
  });
  // 排队回报被改写/撤回/合并后，latest_report 投影必须失效（否则面板继续声称旧「等回复」）。
  it('invalidates the projected report when its queued message is rewritten', async () => {
    const { deps, getWorker, service } = createDeps();
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '干活' });
    // 回报进 Lead 队列（带 queuedMessageId），投影来源即该条。
    await service.captureLocalWorkerReport('worker-session-1')(true, {
      delivered: false,
      queuedMessageId: 'queued-1',
      report: { state: 'blocked', question: '选 A 还是 B' },
    });
    expect(getWorker().latestReport).toMatchObject({ state: 'blocked' });

    // Worker 改写了这条排队回报：投影不再描述真实内容，清空而不是继续显示。
    await service.workerReportQueuedContentMutated('worker-session-1', ['queued-1']);
    expect(getWorker().latestReport).toBeNull();
    expect(deps.setWorkerLatestReport).toHaveBeenLastCalledWith('worker-1', null);

    // 与投影无关的队列条目改写不触发失效。
    await service.captureLocalWorkerReport('worker-session-1')(true, {
      delivered: false,
      queuedMessageId: 'queued-2',
      report: { state: 'blocked', question: '另一个问题' },
    });
    await service.workerReportQueuedContentMutated('worker-session-1', ['queued-other']);
    expect(getWorker().latestReport).toMatchObject({ state: 'blocked', question: '另一个问题' });
  });

  // 直发/插话回报（无 queued id）写入后，上一轮排队来源作废；改写旧排队消息不再误清新回报。
  it('ignores rewrite of a stale queued report once a direct report replaced it', async () => {
    const { deps, getWorker, service } = createDeps();
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '第一轮' });
    // 第一轮回报 A 进队列。
    await service.captureLocalWorkerReport('worker-session-1')(true, {
      delivered: false,
      queuedMessageId: 'queued-1',
      report: { state: 'blocked', question: '旧问题' },
    });

    // 第二轮回报 B 直发送达（无 queuedMessageId），取代第一轮成为当前投影。
    await service.captureLocalWorkerReport('worker-session-1')(true, {
      delivered: true,
      report: { state: 'blocked', question: '当前问题' },
    });
    expect(getWorker().latestReport).toMatchObject({ question: '当前问题' });

    // 改写第一轮的排队消息 A：不得误清第二轮的当前回报。
    await service.workerReportQueuedContentMutated('worker-session-1', ['queued-1']);
    expect(getWorker().latestReport).toMatchObject({ question: '当前问题' });
  });

  // 终态已清 autoBridge 条目后，改写排队回报仍须把面板上挂着的旧问题清掉。
  it('invalidates the projected report via source tracking after runtime state was cleared', async () => {
    const { deps, getWorker, service } = createDeps();
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '干活' });
    await service.captureLocalWorkerReport('worker-session-1')(true, {
      delivered: false,
      queuedMessageId: 'queued-1',
      report: { state: 'blocked', question: '选 A 还是 B' },
    });
    expect(getWorker().latestReport).toMatchObject({ state: 'blocked' });

    // 终态结算会清掉 autoBridge 条目；来源追踪独立于它存活。
    await service.handleWorkerTerminalTurn({ sessionId: 'worker-session-1', status: 'done', finalText: '结果' });
    service.clearAutoBridgeState('worker-session-1');

    // 改写仍命中：面板不再挂着已失效的旧「等回复」。
    await service.workerReportQueuedContentMutated('worker-session-1', ['queued-1']);
    expect(getWorker().latestReport).toBeNull();
  });

  // 改写在 link await 上挂起期间，直连轮 progress 已消费同一来源并写入更新的投影：
  // 无 AutoBridgeState 时复核不得短路，旧队列改写不得清掉这份新投影。
  it('does not let a queued rewrite clear a direct progress report that landed mid-await', async () => {
    const { deps, getWorker, service } = createDeps();
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '干活' });
    await service.captureLocalWorkerReport('worker-session-1')(true, {
      delivered: false,
      queuedMessageId: 'queued-1',
      report: { state: 'blocked', question: '选 A 还是 B' },
    });
    // 终局清理 autoBridge 条目后，来源 map 是唯一线索。
    await service.handleWorkerTerminalTurn({ sessionId: 'worker-session-1', status: 'done', finalText: '结果' });
    service.clearAutoBridgeState('worker-session-1');

    // 改写先过守卫、再挂在 link await 上；期间直连 progress 完成并消费来源。
    let gateRewrite = false;
    let releaseRewrite!: () => void;
    const rewriteGate = new Promise<void>((resolve) => { releaseRewrite = resolve; });
    const originalLink = deps.getWorkerLinkBySessionId;
    deps.getWorkerLinkBySessionId = async (sessionId: string) => {
      const link = await originalLink(sessionId);
      if (gateRewrite) await rewriteGate;
      return link;
    };
    gateRewrite = true;
    const rewrite = service.workerReportQueuedContentMutated('worker-session-1', ['queued-1']);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    gateRewrite = false;
    await service.recordWorkerReport('worker-session-1', { state: 'progress', summary: '新进度' });
    expect(getWorker().latestReport).toMatchObject({ state: 'progress' });

    releaseRewrite();
    await rewrite;
    expect(getWorker().latestReport).toMatchObject({ state: 'progress' });
  });

  // 迟到的旧派活回执只在旧 state 上记账，不得覆盖新一轮派活的面板。
  it('does not let a late old-dispatch receipt overwrite the new round panel', async () => {
    const { deps, getWorker, service } = createDeps();
    // 第一轮派活，回报回执悬而未决。
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '第一轮' });
    const finish = service.captureLocalWorkerReport('worker-session-1');
    // 新一轮派活已开始（清回报、置 running）。
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '第二轮' });
    // 旧回执迟到落地。
    await finish(true, {
      delivered: false,
      queuedMessageId: 'queued-old',
      report: { state: 'blocked', question: '第一轮的旧问题' },
    });

    // 面板保持新一轮的空标记，不被旧回报洗回旧结论。
    expect(getWorker().latestReport).toBeNull();
  });

  // progress 只是进度，不是本轮结论：终态不得拿它做映射，否则后续报的结论会被跳过。
  it('never maps a progress report into the worker status at the terminal', async () => {
    const { deps, getWorker, service } = createDeps();
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '长任务' });
    await service.recordWorkerReport('worker-session-1', { state: 'progress', summary: '做到一半' });
    expect(getWorker().latestReport).toMatchObject({ state: 'progress' });

    await service.handleWorkerTerminalTurn({ sessionId: 'worker-session-1', status: 'done', finalText: '结果' });

    // 守卫：没有任何状态写入携带 progress 回报（否则 reportApplied 会吃掉本轮结论）。
    const progressWrites = (deps.updateWorkerStatus as unknown as { mock: { calls: unknown[][] } })
      .mock.calls.filter((call) => {
        const report = call[2] as { state?: string } | null | undefined;
        return report?.state === 'progress';
      });
    expect(progressWrites).toEqual([]);
  });

  // 结论已入档（send_to_lead 被接受）后，迟到的 progress 不得覆盖结论：
  // 否则终端回合按 progress 跳过结算，已判定的结论语义退化回 raw 状态。
  it('ignores a late progress report after a settling report was accepted', async () => {
    const { deps, getWorker, service } = createDeps();
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '长任务' });
    await service.captureLocalWorkerReport('worker-session-1')(true, {
      delivered: true,
      report: { state: 'ready', summary: '已完成' },
    });
    expect(getWorker().latestReport).toMatchObject({ state: 'ready' });

    await service.recordWorkerReport('worker-session-1', { state: 'progress', summary: '迟到进度' });

    expect(getWorker().latestReport).toMatchObject({ state: 'ready' });
    expect(deps.setWorkerLatestReport).not.toHaveBeenCalledWith(
      'worker-1', expect.objectContaining({ summary: '迟到进度' }),
    );
  });

  // 直连 Worker 轮的 progress：捕获时无派活（captured=undefined），await 期间新派活装上
  // 新 identity 并清空 latest_report —— 旧进度必须被拒，无条件身份复核。
  it('rejects a no-assignment progress report when a dispatch lands mid-await', async () => {
    const { deps, service } = createDeps();
    let releaseLink!: () => void;
    const linkGate = new Promise<void>((resolve) => { releaseLink = resolve; });
    const originalLink = deps.getWorkerLinkBySessionId;
    deps.getWorkerLinkBySessionId = async (sessionId: string) => {
      await linkGate;
      return originalLink(sessionId);
    };
    // 没有先 sendToWorker：直连场景，autoBridge 里没有该 session 的身份。
    const pending = service.recordWorkerReport('worker-session-1', { state: 'progress', summary: '直连进度' });
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '新派活' });
    releaseLink();
    await pending;

    expect(deps.setWorkerLatestReport).not.toHaveBeenCalledWith(
      'worker-1', expect.objectContaining({ summary: '直连进度' }),
    );
  });

  // 派活会清空上一轮回报；发送失败回滚必须把它还回去，否则用户看过的结论消失。
  it('restores the previous report when a dispatch fails after acceptance', async () => {
    let calls = 0;
    const { deps, getWorker, service } = createDeps({
      // 第一轮正常投递，第二轮被接受后发送失败，恰好落在回滚窗口。
      dispatchWorkerMessage: vi.fn(async (params) => {
        calls += 1;
        await params.onAccepted?.();
        if (calls === 1) {
          return {
            ok: true,
            mode: 'dispatched',
            clientId: 'first',
            dispatchOutcome: {
              kind: 'session-dispatch',
              source: 'test-source',
              dispatched: true,
            },
            targetTitle: 'Worker',
            targetLastUserSendAt: null,
          } satisfies DispatchWorkerMessageResult;
        }
        return {
          ok: false,
          dispatchOutcome: {
            kind: 'session-dispatch',
            source: 'test-source',
            dispatched: false,
            reason: 'cancelled-before-dispatch',
            context: 'rollback-report',
            message: 'cancelled',
          },
        } satisfies DispatchWorkerMessageResult;
      }),
    });
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '第一轮' });
    await service.captureLocalWorkerReport('worker-session-1')(true, {
      delivered: true,
      report: { state: 'blocked', question: '选 A 还是 B' },
    });
    await service.handleWorkerTerminalTurn({ sessionId: 'worker-session-1', status: 'done', finalText: '问题' });
    expect(getWorker().status).toBe('done');
    expect(getWorker().latestReport).toMatchObject({ state: 'blocked' });

    // 第二轮派活被接受后发送失败：清空回报发生在 accepted，回滚必须恢复上一轮。
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '第二轮' });

    expect(getWorker().status).toBe('done');
    expect(getWorker().latestReport).toMatchObject({ state: 'blocked', question: '选 A 还是 B' });
  });

  // 派活回滚时，排队回报的来源也要还回去：否则改写那条排队消息会跳过清理，面板继续显示失效的「等回复」。
  it('restores the queued report source when a dispatch fails after acceptance', async () => {
    let calls = 0;
    const { deps, getWorker, service } = createDeps({
      dispatchWorkerMessage: vi.fn(async (params) => {
        calls += 1;
        await params.onAccepted?.();
        if (calls === 1) {
          return {
            ok: true,
            mode: 'dispatched',
            clientId: 'first',
            dispatchOutcome: {
              kind: 'session-dispatch',
              source: 'test-source',
              dispatched: true,
            },
            targetTitle: 'Worker',
            targetLastUserSendAt: null,
          } satisfies DispatchWorkerMessageResult;
        }
        return {
          ok: false,
          dispatchOutcome: {
            kind: 'session-dispatch',
            source: 'test-source',
            dispatched: false,
            reason: 'cancelled-before-dispatch',
            context: 'rollback-source',
            message: 'cancelled',
          },
        } satisfies DispatchWorkerMessageResult;
      }),
    });
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '第一轮' });
    // 第一轮回报进队列，来源即这条排队消息。
    await service.captureLocalWorkerReport('worker-session-1')(true, {
      delivered: false,
      queuedMessageId: 'queued-1',
      report: { state: 'blocked', question: '选 A 还是 B' },
    });
    expect(getWorker().latestReport).toMatchObject({ state: 'blocked' });

    // 结束第一轮：终态结算会清掉 autoBridge 条目，来源只能靠独立保存的映射找回。
    await service.handleWorkerTerminalTurn({ sessionId: 'worker-session-1', status: 'done', finalText: '结果' });

    // 第二轮派活被接受后发送失败：回滚恢复上一轮状态与来源。
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '第二轮' });
    expect(getWorker().latestReport).toMatchObject({ state: 'blocked', question: '选 A 还是 B' });

    // 改写那条排队消息：回滚后来源仍在，投影必须失效。
    await service.workerReportQueuedContentMutated('worker-session-1', ['queued-1']);
    expect(getWorker().latestReport).toBeNull();
  });

  // progress 在 await 期间被新派活替换时，不能把旧进度写进新一轮。
  it('drops a progress report whose assignment was replaced mid-await', async () => {
    const { deps, service } = createDeps();
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '第一轮' });
    let releaseLink!: () => void;
    const linkGate = new Promise<void>((resolve) => { releaseLink = resolve; });
    const originalLink = deps.getWorkerLinkBySessionId;
    deps.getWorkerLinkBySessionId = async (sessionId: string) => {
      await linkGate;
      return originalLink(sessionId);
    };
    const pending = service.recordWorkerReport('worker-session-1', { state: 'progress', summary: '旧进度' });
    // 新派活在 await 期间替换旧派活身份（真实路径同样会清空 latest_report）。
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '第二轮' });
    releaseLink();
    await pending;

    expect(deps.setWorkerLatestReport).not.toHaveBeenCalledWith(
      'worker-1', expect.objectContaining({ summary: '旧进度' }),
    );
  });

  // 回滚恢复旧 assignment 槽位时必须同步还原 epoch（greptile 4817158130）：
  // 否则旧 assignment 卡在 link 等待中的回执会被误拒。
  // greptile 4817529552：变异敏感版——两轮派活都走 accepted 边界，回执等待前
  // 捕获身份传入 recordWorkerReport；删掉 epoch 还原本用例必须红。
  it('restores the assignment epoch on dispatch rollback so the live report still lands', async () => {
    const acceptedCalls: Array<(() => void | Promise<void>) | undefined> = [];
    const rollbackCalls: Array<(() => void | Promise<void>) | undefined> = [];
    const { deps, service } = createDeps({
      dispatchWorkerMessage: vi.fn(async (params) => {
        acceptedCalls.push(params.onAccepted);
        rollbackCalls.push(params.onAcceptedRollback);
        return {
          ok: true,
          mode: 'queued',
          clientId: params.message === '第二轮' ? 'client-b' : 'client-a',
          dispatchOutcome: {
            kind: 'session-dispatch',
            source: params.dispatchMeta.source,
            dispatched: true,
            wakeKind: 'queued',
          },
          targetTitle: 'Worker',
          targetLastUserSendAt: null,
        } satisfies DispatchWorkerMessageResult;
      }),
    });

    // A：accepted 边界建 A_state（epoch 0）。
    await service.dispatchWorkerTask({
      targetSessionId: 'worker-session-1',
      message: '第一轮',
      dispatchMeta: { source: 'test-source', context: 'task-a' },
    });
    await acceptedCalls[0]?.();

    // link 查询仅拦 record 这一次（第 1 次替换后调用）：构造「捕获身份 → 换槽
    // 回滚 → 落账」的在途窗口，dispatch 链自己的 link 调用（第 2 次）直通。
    let linkCalls = 0;
    let releaseLink!: () => void;
    const linkGate = new Promise<void>((resolve) => { releaseLink = resolve; });
    const originalLink = deps.getWorkerLinkBySessionId;
    deps.getWorkerLinkBySessionId = async (sessionId: string) => {
      linkCalls += 1;
      if (linkCalls === 1) await linkGate;
      return originalLink(sessionId);
    };
    // 身份在等待之前捕获（真实路径：handler 入口捕获），带着换槽前的 epoch。
    const identityA = service.captureWorkerTurnIdentity('worker-session-1');
    const pending = service.recordWorkerReport('worker-session-1', { state: 'progress', summary: '旧进度' }, identityA);

    // B：排队被接受换槽（epoch+1，A_state 存档）→ 投递失败回滚（epoch 必须还原）。
    const second = service.dispatchWorkerTask({
      targetSessionId: 'worker-session-1',
      message: '第二轮',
      dispatchMeta: { source: 'test-source', context: 'task-b' },
    });
    await second;
    await acceptedCalls[1]?.();
    await rollbackCalls[1]?.();
    releaseLink();
    await pending;

    // 回滚还原了 epoch：A 的迟到回执（identity epoch=0）必须仍然落账。
    expect(deps.setWorkerLatestReport).toHaveBeenCalledWith(
      'worker-1', expect.objectContaining({ summary: '旧进度' }),
    );
  });

  // fresh 槽护栏（codex 4817377253）：报告跨设备在途时 B 排队接受换槽，入口
  // 捕获到的是 fresh 槽位。fresh assignment 没开跑不得接受非 progress 结论——
  // 改道落到存档的旧 assignment，且不得把结论写进新槽位账本（否则 B 开跑后的
  // progress 会被「迟到不得覆盖结论」规则压制成遥测）。
  it('reroutes a fresh-slot non-progress report to the archived assignment', async () => {
    const acceptedCalls: Array<() => Promise<void>> = [];
    const { deps, service } = createDeps({
      dispatchWorkerMessage: vi.fn(async (params) => {
        acceptedCalls.push(params.onAccepted);
        return {
          ok: true,
          mode: 'queued',
          clientId: params.message === '第二轮' ? 'client-b' : 'client-a',
          dispatchOutcome: {
            kind: 'session-dispatch',
            source: params.dispatchMeta.source,
            dispatched: true,
            wakeKind: 'queued',
          },
          targetTitle: 'Worker',
          targetLastUserSendAt: null,
        } satisfies DispatchWorkerMessageResult;
      }),
    });

    // A 派活（accepted 边界建 A_state）、开跑（turnStarted 证据）、发过一次
    // progress（槽位账本活跃）——存档的旧 assignment 因此带有可落账的结论。
    await service.dispatchWorkerTask({
      targetSessionId: 'worker-session-1',
      message: '第一轮',
      dispatchMeta: { source: 'test-source', context: 'task-a' },
    });
    await acceptedCalls[0]!();
    await service.handleWorkerTurnStarted('worker-session-1');
    await service.recordWorkerReport('worker-session-1', { state: 'progress', summary: 'A 的进度' });

    // B 排队并被接受：换槽，A 的 state 存档为 previousPendingIdentity。
    await service.dispatchWorkerTask({
      targetSessionId: 'worker-session-1',
      message: '第二轮',
      dispatchMeta: { source: 'test-source', context: 'task-b' },
    });
    const accept = acceptedCalls[1];
    if (!accept) throw new Error('queued accepted callback was not captured');
    await accept();

    // 远程形态回执（无身份对账）到达，落进入口捕获的 fresh 槽位。
    await service.recordWorkerReport('worker-session-1', { state: 'ready', summary: 'A 的结论' });

    // 改道后不得落投影（worker 行属于 B 的 running）。
    expect(deps.setWorkerLatestReport).not.toHaveBeenCalledWith(
      'worker-1', expect.objectContaining({ summary: 'A 的结论' }),
    );

    // B 开跑后其 progress 必须正常落行：若 A 的结论被误写进 B 的账本，
    // 「迟到不得覆盖结论」会把这条 progress 压制成遥测、不落行。
    await service.handleWorkerTurnStarted('worker-session-1');
    await service.recordWorkerReport('worker-session-1', { state: 'progress', summary: 'B 的进度' });
    expect(deps.setWorkerLatestReport).toHaveBeenCalledWith(
      'worker-1', expect.objectContaining({ summary: 'B 的进度' }),
    );
  });

  it('keeps an error terminal when a late ready report arrives', async () => {
    const { getWorker, service } = createDeps();
    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '干活',
    });
    const finish = service.captureLocalWorkerReport('worker-session-1');
    const terminal = service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'error',
      finalText: 'worker 崩了',
    });
    await finish(true, { delivered: true, report: { state: 'ready', summary: '其实完成了' } });
    await terminal;

    expect(getWorker().status).toBe('error');
  });

  // 新派活开始即作废上一轮回报：否则上一轮 dropped 会把新一轮的完成判成「无需处理」。
  it('clears the previous round report when a new turn starts', async () => {
    const { deps, service } = createDeps();
    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '第一轮',
    });
    await service.captureLocalWorkerReport('worker-session-1')(true, {
      delivered: true,
      report: { state: 'dropped', summary: '无需处理' },
    });
    expect(deps.setWorkerLatestReport).toHaveBeenCalledWith('worker-1', expect.objectContaining({ state: 'dropped' }));

    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '第二轮',
    });
    // 新派活（新一轮的开始）清回报走 setWorkerLatestReport(null)：旧 dropped 不再挡住新轮的完成判定。
    expect(deps.setWorkerLatestReport).toHaveBeenCalledWith('worker-1', null);
  });

  it('persists the latest report so the panel never shows a stale question', async () => {
    const { deps, service } = createDeps();
    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '干活',
    });
    await service.captureLocalWorkerReport('worker-session-1')(true, {
      delivered: true,
      report: { state: 'blocked', question: '选方案 A 还是 B' },
    });
    expect(service.hasPendingWorkerReports('lead-1')).toBe(false);
    expect(deps.setWorkerLatestReport).toHaveBeenCalledWith('worker-1', expect.objectContaining({ question: '选方案 A 还是 B' }));

    // 之后一轮干净结束必须覆盖旧的「等回复」，而不是继续显示旧问题。
    await service.captureLocalWorkerReport('worker-session-1')(true, {
      delivered: true,
      report: { state: 'waiting', summary: '已按方案 A 完成' },
    });
    expect(deps.setWorkerLatestReport).toHaveBeenLastCalledWith('worker-1', expect.objectContaining({ state: 'waiting' }));
  });

  // 同一派活轮的多条已接受回报不能被一次性旗标吞掉（Codex P2）：终态先到时，
  // 第二条结论同样要落库并映射，面板不能停在第一条结论上。
  it('applies each accepted report in one assignment turn, not just the first', async () => {
    const { deps, getWorker, service } = createDeps();
    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '干活',
    });
    const finish1 = service.captureLocalWorkerReport('worker-session-1');
    const terminal = service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '结束',
    });
    await finish1(true, { delivered: true, report: { state: 'failed', summary: '第一结论：失败' } });
    const finish2 = service.captureLocalWorkerReport('worker-session-1');
    await finish2(true, { delivered: true, report: { state: 'waiting', summary: '第二结论：改完了' } });
    await terminal;

    expect(deps.setWorkerLatestReport).toHaveBeenLastCalledWith('worker-1', expect.objectContaining({ state: 'waiting' }));
    expect(deps.updateWorkerStatus).toHaveBeenCalledWith('worker-1', 'error', expect.objectContaining({ state: 'failed' }));
    expect(getWorker().status).toBe('idle');
  });

  // 队列回执是投影的事实源：消息被改写，投影就不能继续宣称旧状态。
  it('records a progress report without settling the assignment or bridging text', async () => {
    const leadMessages: string[] = [];
    const { deps, service } = createDeps({
      sendAutoBridgeToLead: vi.fn(async (_lead: string, message: string) => {
        leadMessages.push(message);
        return { accepted: true };
      }),
    });
    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '长任务',
    });
    await service.captureLocalWorkerReport('worker-session-1')(true, {
      delivered: true,
      report: { state: 'progress', summary: '已完成一半' },
    });

    // progress 只是内部进度：欠回报仍在，Lead 的完成不被提前解除。
    expect(service.hasPendingWorkerReports('lead-1')).toBe(true);
    expect(deps.updateWorkerStatus).not.toHaveBeenCalledWith('worker-1', expect.anything(), expect.anything());

    await service.handleWorkerTerminalTurn({ sessionId: 'worker-session-1', status: 'done', finalText: '阶段结果' });
    expect(leadMessages).toEqual([autoBridged('阶段结果')]);
  });

  it('keeps the lead report outstanding until every worker report is delivered', async () => {    const onLeadWorkerReportsSettled = vi.fn();
    const { service, setWorkers } = createDeps({ onLeadWorkerReportsSettled });
    setWorkers([
      createWorker(),
      createWorker({ id: 'worker-2', sessionId: 'worker-session-2', label: 'review' }),
    ]);

    expect(service.hasPendingWorkerReports('lead-1')).toBe(false);
    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '实现',
    });
    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-2',
      message: '复核',
    });
    expect(service.hasPendingWorkerReports('lead-1')).toBe(true);

    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '实现完成',
    });
    expect(service.hasPendingWorkerReports('lead-1')).toBe(true);
    expect(onLeadWorkerReportsSettled).not.toHaveBeenCalled();

    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-2',
      status: 'done',
      finalText: '复核完成',
    });
    expect(service.hasPendingWorkerReports('lead-1')).toBe(false);
    expect(onLeadWorkerReportsSettled).toHaveBeenCalledTimes(1);
    expect(onLeadWorkerReportsSettled).toHaveBeenCalledWith('lead-1');
  });

  // A real mid-turn send_to_lead used to write done while the runtime kept working.
  // Report ownership must survive until product terminal without generating a second report.
  it.each(['done', 'error', 'input_stop', 'abort_session', 'lead_interrupt'] as const)(
    'keeps a reported local turn running until %s', async outcome => {
      const onLeadWorkerReportsSettled = vi.fn();
      const h = createDeps({ onLeadWorkerReportsSettled });
      await h.service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: 'A' });
      const capture = h.service.captureWorkerTerminalTurn('worker-session-1');
      const finish = h.service.captureLocalWorkerReport('worker-session-1');
      await finish(true);
      await finish(true);
      await h.service.captureLocalWorkerReport('worker-session-1')(true);
      expect(h.getWorker().status).toBe('running');
      expect(h.service.hasPendingWorkerReports('lead-1')).toBe(false);
      expect(h.service.captureWorkerTerminalTurn('worker-session-1').autoBridgeIdentity).toBe(capture.autoBridgeIdentity);
      expect(onLeadWorkerReportsSettled).toHaveBeenCalledExactlyOnceWith('lead-1');
      const stopped = outcome !== 'done' && outcome !== 'error';
      if (stopped) h.setManualInterrupt(outcome);
      await h.service.handleWorkerTerminalTurn({ sessionId: 'worker-session-1', status: outcome === 'error' ? 'error' : 'done', finalText: 'finished' });
      expect(h.getWorker().status).toBe(stopped ? 'idle' : outcome);
      expect(h.deps.sendAutoBridgeToLead).not.toHaveBeenCalled();
      expect(h.service.captureWorkerTerminalTurn('worker-session-1').autoBridgeIdentity).toBeNull();
      expect(onLeadWorkerReportsSettled).toHaveBeenCalledTimes(1);
    },
  );

  it('settles a report captured before dispatch ready without resurrecting deferred auto-bridge', async () => {
    const h = createDeps();
    const update = h.deps.updateWorkerStatus;
    let finished: Promise<void> | undefined;
    h.deps.updateWorkerStatus = async (id, status) => {
      await update(id, status);
      if (status === 'running') finished = h.service.captureLocalWorkerReport('worker-session-1')(true);
    };
    await h.service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: 'fast A' });
    await finished;
    expect(h.getWorker().status).toBe('running');
    expect(h.service.hasPendingWorkerReports('lead-1')).toBe(false);
    await h.service.handleWorkerTerminalTurn({ sessionId: 'worker-session-1', status: 'done', finalText: 'A' });
    expect(h.deps.sendAutoBridgeToLead).not.toHaveBeenCalled();
  });

  it('notifies Lead completion only when its last manual report settles, even before Worker terminal', async () => {
    const onLeadWorkerReportsSettled = vi.fn();
    const h = createDeps({ onLeadWorkerReportsSettled });
    h.setWorkers([createWorker(), createWorker({ id: 'worker-2', sessionId: 'worker-session-2' })]);
    for (const sessionId of ['worker-session-1', 'worker-session-2']) {
      await h.service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: sessionId, message: 'A' });
    }
    await h.service.captureLocalWorkerReport('worker-session-1')(true);
    expect(onLeadWorkerReportsSettled).not.toHaveBeenCalled();
    expect(h.service.hasPendingWorkerReports('lead-1')).toBe(true);
    await h.service.captureLocalWorkerReport('worker-session-2')(true);
    expect(h.getWorker().status).toBe('running');
    expect(h.service.hasPendingWorkerReports('lead-1')).toBe(false);
    expect(onLeadWorkerReportsSettled).toHaveBeenCalledExactlyOnceWith('lead-1');
  });

  // Rule: orca-team-architecture.md「消息派发与 auto-bridge」#12. Accepting a report, even into
  // the Lead's queue, settles the assignment's duty to report, so withdrawing the assignment's
  // only report would leave the Lead uninformed with nothing auto-bridged later. Review case:
  // an earlier assignment's report still queued must not make the current one look covered.
  // Unit tier, public service calls.
  it('scopes report withdrawal to the Worker\'s current assignment', async () => {
    const h = createDeps();
    const sid = 'worker-session-1';
    const send = () => h.service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: sid, message: 'A' });
    const report = (receipt: { delivered: boolean; queuedMessageId?: string }, accepted = true) =>
      h.service.captureLocalWorkerReport(sid)(accepted, receipt);
    const standing = (id: string) => h.service.workerReportWithdrawalStanding(sid, id);

    expect(standing('r1')).toBe('untracked'); // no Lead assignment is running
    await send();
    await report({ delivered: false, queuedMessageId: 'rejected' }, false);
    await report({ delivered: false, queuedMessageId: 'r1' });
    expect(standing('rejected')).toBe('other-assignment'); // a refused send is not a report
    expect(standing('r1')).toBe('last');
    await report({ delivered: false, queuedMessageId: 'r2' });
    expect(standing('r1')).toBe('covered');
    // r2 left the Lead's queue undelivered (withdrawn, merged away, Stop): r1 is the only one again.
    h.service.forgetWorkerQueuedReports(sid, ['r2']);
    expect(standing('r1')).toBe('last');
    await report({ delivered: true });
    expect(standing('r1')).toBe('covered');

    // Next assignment: its own single queued report is not covered by the previous one's.
    await send();
    await report({ delivered: false, queuedMessageId: 'r3' });
    expect(standing('r3')).toBe('last');
    expect(standing('r1')).toBe('other-assignment');

    // Review finding (#9594): merging r1 (earlier assignment) with r3 keeps r1 and drops r3. The
    // survivor takes over this assignment's report, so it can no longer be withdrawn.
    h.service.forgetWorkerQueuedReports(sid, ['r3']);
    h.service.adoptWorkerQueuedReport(sid, 'r1');
    expect(standing('r1')).toBe('last');
  });

  it.each([true, false])('waits outside the transition lock for an in-flight manual report: accepted=%s', async accepted => {
    let generation = 1;
    const runtime = { isTurnRunning: () => true, getTurnGeneration: () => generation };
    const h = createDeps({ getLiveSession: () => runtime });
    await h.service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: 'A' });
    // A vendor failure is captured but suppressed; auto-resume is still A's product turn.
    h.service.captureWorkerTerminalTurn('worker-session-1');
    generation++;
    await h.service.handleWorkerTurnStarted('worker-session-1');
    const finish = h.service.captureLocalWorkerReport('worker-session-1');
    const terminal = h.service.handleWorkerTerminalTurn({ sessionId: 'worker-session-1', status: 'done', finalText: 'finished' });
    // Observe the durable product terminal, not a timing delay or an implementation promise.
    await vi.waitFor(() => expect(h.getWorker().status).toBe('done'));
    expect(h.deps.sendAutoBridgeToLead).not.toHaveBeenCalled();
    await finish(accepted);
    await terminal;
    expect(h.deps.sendAutoBridgeToLead).toHaveBeenCalledTimes(accepted ? 0 : 1);
    expect(h.service.hasPendingWorkerReports('lead-1')).toBe(false);
  });

  it.each(['commit', 'late-commit', 'rollback', 'rollback-stop'] as const)(
    'settles A while B is provisional without reviving A or clearing B: %s', async outcome => {
      const onLeadWorkerReportsSettled = vi.fn();
      const h = createDeps({ onLeadWorkerReportsSettled });
      const input = { callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: 'A' };
      await h.service.sendToWorker(input);
      const captureA = h.service.captureWorkerTerminalTurn(input.targetSessionId);
      const finishA = h.service.captureLocalWorkerReport(input.targetSessionId);
      const dispatch = h.deps.dispatchWorkerMessage;
      h.deps.dispatchWorkerMessage = async params => {
        await params.onAccepted?.();
        if (outcome !== 'late-commit') await finishA(true);
        expect(h.service.hasPendingWorkerReports('lead-1')).toBe(true);
        if (outcome === 'commit' || outcome === 'late-commit') {
          await params.onAcceptedCommit?.();
          return { ok: true, mode: 'dispatched', clientId: 'B', targetTitle: 'Worker', targetLastUserSendAt: null,
            dispatchOutcome: { kind: 'session-dispatch', source: params.dispatchMeta.source, dispatched: true } };
        }
        if (outcome === 'rollback-stop') h.setManualInterrupt('input_stop');
        await params.onAcceptedRollback?.();
        return { ok: false, dispatchOutcome: { kind: 'host-send', accepted: false, code: 'SEND_FAILED', message: 'B rejected', source: params.dispatchMeta.source, context: params.dispatchMeta.context } };
      };
      await h.service.sendToWorker({ ...input, message: 'B' });
      h.deps.dispatchWorkerMessage = dispatch;
      if (outcome === 'late-commit') await finishA(true);
      const committed = outcome === 'commit' || outcome === 'late-commit';
      expect(h.service.hasPendingWorkerReports('lead-1')).toBe(committed);
      await h.service.handleWorkerTerminalTurn({ sessionId: input.targetSessionId, status: 'done', finalText: 'A',
        capture: outcome === 'rollback-stop' ? h.service.captureWorkerTerminalTurn(input.targetSessionId) : captureA });
      expect(h.getWorker().status).toBe(committed ? 'running' : outcome === 'rollback-stop' ? 'idle' : 'done');
      expect(h.deps.sendAutoBridgeToLead).not.toHaveBeenCalled();
      expect(onLeadWorkerReportsSettled).toHaveBeenCalledTimes(committed ? 0 : 1);
    },
  );

  it('does not let an unassigned direct-user report settle a later Lead assignment', async () => {
    let generation = 1;
    const runtime = { isTurnRunning: () => true, getTurnGeneration: () => generation };
    const h = createDeps({ getLiveSession: () => runtime });
    h.setWorker(createWorker({ status: 'running' }));
    const finish = h.service.captureLocalWorkerReport('worker-session-1');
    const capture = h.service.captureWorkerTerminalTurn('worker-session-1');
    await finish(true);
    expect(h.getWorker().status).toBe('running');
    generation++;
    await h.service.handleWorkerTerminalTurn({ sessionId: 'worker-session-1', status: 'done', finalText: 'old direct turn', capture });
    expect(h.getWorker().status).toBe('running');
    await h.service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: 'B' });
    await finish(true);
    expect(h.service.hasPendingWorkerReports('lead-1')).toBe(true);
  });

  // PR #7309: a direct-user B does not replace A's auto-bridge identity. Its generation
  // must protect the visible status and Stop mark without losing A's outstanding report.
  it.each([
    { reported: true, stopB: false, stopA: false },
    { reported: false, stopB: false, stopA: false },
    { reported: true, stopB: true, stopA: false },
    { reported: false, stopB: true, stopA: false },
    { reported: false, stopB: true, stopA: true },
  ])('settles old A without ending direct-user B: %j', async ({ reported, stopB, stopA }) => {
    let generation = 1;
    const runtime = { isTurnRunning: () => true, getTurnGeneration: () => generation };
    const h = createDeps({ getLiveSession: () => runtime });
    const sessionId = 'worker-session-1';
    await h.service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: sessionId, message: 'A' });
    if (reported) await h.service.captureLocalWorkerReport(sessionId)(true);
    if (stopA) h.setManualInterrupt('input_stop');
    const capture = h.service.captureWorkerTerminalTurn(sessionId);
    generation++;
    await h.service.handleWorkerTurnStarted(sessionId);
    if (stopB) h.setManualInterrupt('input_stop');
    const stopMark = h.deps.getManualInterrupt(sessionId);
    vi.mocked(h.deps.updateWorkerStatus).mockClear();
    vi.mocked(h.deps.broadcastOrcaWorkerChanged).mockClear();
    vi.mocked(h.deps.clearManualInterrupt).mockClear();
    const oldTerminal = { sessionId, status: 'done' as const, finalText: 'A result', capture };
    await h.service.handleWorkerTerminalTurn(oldTerminal);
    await h.service.handleWorkerTerminalTurn(oldTerminal);
    expect(h.getWorker().status).toBe('running');
    expect(h.deps.updateWorkerStatus).not.toHaveBeenCalled();
    expect(h.deps.broadcastOrcaWorkerChanged).not.toHaveBeenCalled();
    expect(h.deps.clearManualInterrupt).not.toHaveBeenCalled();
    expect(h.deps.getManualInterrupt(sessionId)).toBe(stopMark);
    expect(h.deps.sendAutoBridgeToLead).toHaveBeenCalledTimes(reported || stopA ? 0 : 1);
    if (!reported && !stopA) expect(h.deps.sendAutoBridgeToLead).toHaveBeenCalledWith('lead-1', expect.stringContaining('A result'), 'worker-1');
    expect(h.service.captureWorkerTerminalTurn(sessionId).autoBridgeIdentity).toBeNull();
    await h.service.handleWorkerTerminalTurn({ sessionId, status: 'done', finalText: 'B result' });
    expect(h.getWorker().status).toBe(stopB ? 'idle' : 'done');
    expect(h.deps.sendAutoBridgeToLead).toHaveBeenCalledTimes(reported || stopA ? 0 : 1);
  });

  // PR #7309 second review: an unchanged report object must not let direct-user B
  // pay A's debt. The old generation tests never sent a manual report from B.
  // Unit: pause the real terminal handler at its first async read, then report from B.
  it('keeps A outstanding when direct-user B reports before A terminal handling resumes', async () => {
    let generation = 1;
    const runtime = { isTurnRunning: () => true, getTurnGeneration: () => generation };
    const h = createDeps({ getLiveSession: () => runtime });
    const sessionId = 'worker-session-1';
    await h.service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: sessionId, message: 'A' });
    const capture = h.service.captureWorkerTerminalTurn(sessionId);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const getLink = h.deps.getWorkerLinkBySessionId;
    vi.mocked(getLink).mockImplementationOnce(async () => {
      await gate;
      return { workerId: 'worker-1', leadSessionId: 'lead-1', teamId: 'team-1', workerSessionId: sessionId };
    });
    const terminal = { sessionId, status: 'done' as const, finalText: 'A real result', capture };
    const handling = h.service.handleWorkerTerminalTurn(terminal);
    generation++;
    await h.service.handleWorkerTurnStarted(sessionId);
    await h.service.captureLocalWorkerReport(sessionId)(true);
    const stillPendingAfterBReport = h.service.hasPendingWorkerReports('lead-1');
    release();
    await handling;
    await h.service.handleWorkerTerminalTurn(terminal);
    expect(stillPendingAfterBReport).toBe(true);
    expect(h.deps.sendAutoBridgeToLead).toHaveBeenCalledExactlyOnceWith(
      'lead-1', expect.stringContaining('A real result'), 'worker-1',
    );
    expect(h.getWorker().status).toBe('running');
  });

  it('keeps an in-flight auto-report pending across duplicate terminal delivery', async () => {
    let release!: (result: { accepted: boolean }) => void;
    let started!: () => void;
    const began = new Promise<void>(resolve => { started = resolve; });
    const h = createDeps({ sendAutoBridgeToLead: vi.fn(() => {
      started();
      return new Promise<{ accepted: boolean }>(resolve => { release = resolve; });
    }) });
    await h.service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: 'A' });
    const payload = { sessionId: 'worker-session-1', status: 'done' as const, finalText: 'A' };
    const first = h.service.handleWorkerTerminalTurn(payload);
    await began;
    await h.service.handleWorkerTerminalTurn(payload);
    expect(h.service.hasPendingWorkerReports('lead-1')).toBe(true);
    release({ accepted: false });
    await first;
    expect(h.service.hasPendingWorkerReports('lead-1')).toBe(true);
    await h.service.captureLocalWorkerReport(payload.sessionId)(true);
    expect(h.service.hasPendingWorkerReports('lead-1')).toBe(false);
    expect(h.deps.sendAutoBridgeToLead).toHaveBeenCalledTimes(1);
  });

  it('releases the transition lock while auto-bridge acceptance immediately dispatches B', async () => {
    const h = createDeps();
    const input = { callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: 'A' };
    await h.service.sendToWorker(input);
    h.deps.sendAutoBridgeToLead = vi.fn(async () => {
      await h.service.sendToWorker({ ...input, message: 'B' });
      return { accepted: true };
    });
    await h.service.handleWorkerTerminalTurn({ sessionId: input.targetSessionId, status: 'done', finalText: 'A' });
    expect(h.getWorker().status).toBe('running');
    expect(h.service.hasPendingWorkerReports('lead-1')).toBe(true);
    expect(h.deps.sendAutoBridgeToLead).toHaveBeenCalledTimes(1);
  });

  it('does not retry a rejected auto-report after a successful manual report', async () => {
    const h = createDeps({ sendAutoBridgeToLead: vi.fn(async () => ({ accepted: false })) });
    await h.service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: 'A' });
    const terminal = { sessionId: 'worker-session-1', status: 'error' as const, finalText: 'failed' };
    await h.service.handleWorkerTerminalTurn(terminal);
    await h.service.captureLocalWorkerReport(terminal.sessionId)(true);
    await h.service.handleWorkerTerminalTurn(terminal);
    expect(h.deps.sendAutoBridgeToLead).toHaveBeenCalledTimes(1);
    expect(h.getWorker().status).toBe('error');
    expect(h.service.hasPendingWorkerReports('lead-1')).toBe(false);
  });

  // Cross-device manual reporting settles the same TeamService identity as auto-bridge.
  // Existing local/manual status tests did not cover a report arriving before the first poll.
  it('settles an attested remote report once and leaves a newer assignment pending', async () => {
    const { service, deps, getWorker } = createDeps();
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: 'first' });
    const first = service.captureWorkerTerminalTurn('worker-session-1');
    await service.settleReportedWorker(first);
    expect(getWorker().status).toBe('done');
    expect(service.hasPendingWorkerReports('lead-1')).toBe(false);
    await service.handleWorkerTerminalTurn({ sessionId: 'worker-session-1', status: 'done', finalText: 'reported', capture: first });
    expect(deps.sendAutoBridgeToLead).not.toHaveBeenCalled();
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: 'second' });
    await service.settleReportedWorker(first);
    expect(service.hasPendingWorkerReports('lead-1')).toBe(true);
    expect(getWorker().status).toBe('running');
  });

  // 类 A 守卫（codex 7ASlgi 2026-12-07）：handler 入口捕获的轮次身份在持久化前
  // 对账——worker 已进入下一轮时，上一轮的迟到回执既不投影也不结算新派单。
  it('drops a receipt whose worker turn advanced after the handler captured its identity', async () => {
    let generation = 5;
    const runtime = {
      isTurnRunning: () => false,
      getTurnGeneration: () => generation,
      hasLiveBackgroundWork: async () => false,
    };
    const { deps, getWorker, service } = createDeps({ getLiveSession: () => runtime });
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '干活' });
    const identity = service.captureWorkerTurnIdentity('worker-session-1');
    expect(identity?.turnGeneration).toBe(5);

    generation = 6; // 轮次 B 已开跑，回执迟到
    await service.captureLocalWorkerReport('worker-session-1', identity)(true, {
      delivered: true,
      report: { state: 'ready', summary: 'turn-A conclusion' },
    });
    expect(getWorker().status).toBe('running');
    // 派发本身会清屏旧报告：只断言迟到回执没有新增写入。
    const writesAfterDispatch = vi.mocked(deps.setWorkerLatestReport).mock.calls.length;
    expect(service.hasPendingWorkerReports('lead-1')).toBe(true);

    // 同一回执换新身份后正常投影与结算（终态先行，与在途语义一致）。
    const fresh = service.captureWorkerTurnIdentity('worker-session-1');
    const terminal = service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '文本',
    });
    await service.captureLocalWorkerReport('worker-session-1', fresh)(true, {
      delivered: true,
      report: { state: 'ready', summary: 'turn-A conclusion' },
    });
    await terminal;
    expect(getWorker().status).toBe('done');
    expect(vi.mocked(deps.setWorkerLatestReport).mock.calls.length).toBeGreaterThan(writesAfterDispatch);
    expect(service.hasPendingWorkerReports('lead-1')).toBe(false);
  });
  // Assignment epoch（codex 4817149691 2026-12-07）：排队派活被接受换槽不推进
  // runtime turnGeneration。A 的回执闭包若在等待期间被 B 的装载换掉槽位，
  // 迟到回执不许把 A 的结论结算进 B 的槽——epoch 对账整条拒收。
  it('rejects a late receipt whose assignment was replaced by a queued dispatch', async () => {
    const runtime = {
      isTurnRunning: () => false,
      getTurnGeneration: () => 5,
      hasLiveBackgroundWork: async () => false,
    };
    const { deps, getWorker, service } = createDeps({ getLiveSession: () => runtime });
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: 'A 干活' });
    const identityA = service.captureWorkerTurnIdentity('worker-session-1');

    // B 排队投递被接受：换槽（setPending）+ 行清屏，runtime 轮次代号不动。
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: 'B 排队' });
    const identityB = service.captureWorkerTurnIdentity('worker-session-1');
    expect(identityB?.assignment).toBe((identityA?.assignment ?? 0) + 1);
    expect(identityB?.turnGeneration).toBe(identityA?.turnGeneration);

    const writesBefore = vi.mocked(deps.setWorkerLatestReport).mock.calls.length;
    await service.captureLocalWorkerReport('worker-session-1', identityA)(true, {
      delivered: true,
      report: { state: 'ready', summary: 'turn-A conclusion' },
    });
    // A 的迟到回执：不投影、不映射、不结算。
    expect(vi.mocked(deps.setWorkerLatestReport).mock.calls.length).toBe(writesBefore);
    expect(service.hasPendingWorkerReports('lead-1')).toBe(true);

    // B 自己的回执照常投影（identityB 的 epoch 是当前槽位）。
    await service.captureLocalWorkerReport('worker-session-1', identityB)(true, {
      delivered: true,
      report: { state: 'ready', summary: 'turn-B conclusion' },
    });
    const latest = getWorker().latestReport;
    expect(latest && 'summary' in latest ? latest.summary : undefined).toBe('turn-B conclusion');
  });


  // 类 D 守卫（codex 7ASlge + 7ASo5B 2026-12-07）：结算写回通用 done 之后，
  // 已映射的结构化结论（waiting→idle 等）必须保留，不得被洗掉。
  it('settles with the applied report conclusion instead of a generic done', async () => {
    const { deps, getWorker, service } = createDeps();
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '干活' });
    const finish = service.captureLocalWorkerReport('worker-session-1');
    const terminal = service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '文本',
    });
    await finish(true, {
      delivered: true,
      report: { state: 'waiting', summary: 'blocked on credentials', question: 'which account?' },
    });
    await terminal;
    expect(getWorker().status).toBe('idle');
    expect(deps.setWorkerLatestReport).toHaveBeenCalledWith(
      'worker-1',
      expect.objectContaining({ state: 'waiting' }),
    );

    const identity = service.captureWorkerTerminalTurn('worker-session-1');
    await service.settleReportedWorker(identity);
    expect(getWorker().status).toBe('idle');
    expect(deps.updateWorkerStatus).not.toHaveBeenCalledWith('worker-1', 'done', expect.anything());
  });

  it('keeps the lead report outstanding while delivery is rejected', async () => {
    const onLeadWorkerReportsSettled = vi.fn();
    const sendAutoBridgeToLead = vi.fn(async () => ({ accepted: false }));
    const { service } = createDeps({ onLeadWorkerReportsSettled, sendAutoBridgeToLead });

    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '分析 issue',
    });
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '结果',
    });

    expect(service.hasPendingWorkerReports('lead-1')).toBe(true);
    expect(onLeadWorkerReportsSettled).not.toHaveBeenCalled();
  });

  it('restores a report for an already done Worker and retries until Lead accepts it', async () => {
    const send = vi.fn(async () => ({ accepted: true })).mockResolvedValueOnce({ accepted: false });
    const { service, setWorker } = createDeps({ sendAutoBridgeToLead: send });
    setWorker(createWorker({ status: 'done' }));
    service.restoreWorkerPendingReport('worker-session-1', { workerId: 'worker-1', leadSessionId: 'lead-1' });
    const capture = service.captureWorkerTerminalTurn('worker-session-1');
    service.restoreWorkerPendingReport('worker-session-1', { workerId: 'worker-1', leadSessionId: 'lead-1' });
    expect(service.captureWorkerTerminalTurn('worker-session-1').autoBridgeIdentity).toBe(capture.autoBridgeIdentity);
    await service.handleWorkerTerminalTurn({ sessionId: 'worker-session-1', status: 'done', finalText: 'Recovered result', capture });
    expect(service.hasPendingWorkerReports('lead-1')).toBe(true);
    await service.handleWorkerTerminalTurn({ sessionId: 'worker-session-1', status: 'done', finalText: 'Recovered result', capture });
    expect(send).toHaveBeenCalledTimes(2);
    expect(service.hasPendingWorkerReports('lead-1')).toBe(false);
  });

  it('settles the lead report when a manual stop discards it', async () => {
    const onLeadWorkerReportsSettled = vi.fn();
    const { deps, service, setManualInterrupt } = createDeps({ onLeadWorkerReportsSettled });

    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '分析 issue',
    });
    setManualInterrupt('input_stop');
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '被停下',
    });

    expect(deps.sendAutoBridgeToLead).not.toHaveBeenCalled();
    expect(service.hasPendingWorkerReports('lead-1')).toBe(false);
    expect(onLeadWorkerReportsSettled).toHaveBeenCalledWith('lead-1');
  });

  it('does not auto-bridge when there is no worker link', async () => {
    const leadMessages: string[] = [];
    const { deps, service } = createDeps({
      getWorkerLinkBySessionId: vi.fn(async () => null),
      sendAutoBridgeToLead: vi.fn(async (_leadSessionId, message) => {
        leadMessages.push(message);
        return { accepted: true };
      }),
    });

    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '完成了',
    });

    expect(deps.listWorkersByLead).not.toHaveBeenCalled();
    expect(deps.updateWorkerStatus).not.toHaveBeenCalled();
    expect(deps.broadcastOrcaWorkerChanged).not.toHaveBeenCalled();
    expect(leadMessages).toEqual([]);
  });

  it('clears pending runtime state when the worker row is missing', async () => {
    const leadMessages: string[] = [];
    const { deps, service } = createDeps({
      sendAutoBridgeToLead: vi.fn(async (_leadSessionId, message) => {
        leadMessages.push(message);
        return { accepted: true };
      }),
    });

    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '分析 issue',
    });
    vi.mocked(deps.listWorkersByLead).mockResolvedValueOnce([]);

    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '不应 bridge',
    });
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '仍不应 bridge',
    });

    expect(deps.clearManualInterrupt).toHaveBeenCalledWith('worker-session-1');
    expect(leadMessages).toEqual([]);
  });

  it.each(['done', 'error', 'idle'] satisfies OrcaWorkerStatus[])(
    'skips auto-bridge when the worker is already %s',
    async (status) => {
      const leadMessages: string[] = [];
      const { deps, service, setWorker } = createDeps({
        sendAutoBridgeToLead: vi.fn(async (_leadSessionId, message) => {
          leadMessages.push(message);
          return { accepted: true };
        }),
      });

      await service.sendToWorker({
        callerLeadSessionId: 'lead-1',
        targetSessionId: 'worker-session-1',
        message: '分析 issue',
      });
      setWorker(createWorker({ status }));
      await service.handleWorkerTerminalTurn({
        sessionId: 'worker-session-1',
        status: 'done',
        finalText: '不应 bridge',
      });
      setWorker(createWorker({ status: 'running' }));
      await service.handleWorkerTerminalTurn({
        sessionId: 'worker-session-1',
        status: 'done',
        finalText: '仍不应 bridge',
      });

      expect(deps.clearManualInterrupt).toHaveBeenCalledWith('worker-session-1');
      expect(leadMessages).toEqual([]);
    },
  );

  it.each(['input_stop', 'abort_session', 'lead_interrupt'])(
    'keeps %s manual interrupt silent and marks the worker idle',
    async (reason) => {
      const leadMessages: string[] = [];
      const { calls, deps, service, setManualInterrupt } = createDeps({
        sendAutoBridgeToLead: vi.fn(async (_leadSessionId, message) => {
          leadMessages.push(message);
          return { accepted: true };
        }),
      });

      await service.sendToWorker({
        callerLeadSessionId: 'lead-1',
        targetSessionId: 'worker-session-1',
        message: '分析 issue',
      });
      service.captureWorkerText('worker-session-1', '部分输出');
      setManualInterrupt(reason);
      await service.handleWorkerTerminalTurn({
        sessionId: 'worker-session-1',
        status: 'done',
        finalText: '',
      });

      expect(calls).toEqual([
        'dispatchWorkerMessage:worker-1',
        'updateWorkerStatus:running',
        'broadcastOrcaWorkerChanged',
        'markWorkerIdle',
        'broadcastOrcaWorkerChanged',
      ]);
      expect(deps.clearManualInterrupt).toHaveBeenCalledWith('worker-session-1');
      expect(deps.log.info).toHaveBeenCalledWith(
        'worker manual interrupt: suppressed auto-bridge',
        {
          workerId: 'worker-1',
          leadSessionId: 'lead-1',
          sessionId: 'worker-session-1',
          reason,
          status: 'done',
        },
      );
      expect(leadMessages).toEqual([]);
    },
  );

  it('does not let an interrupted terminal overwrite a replacement accepted during terminal lookup', async () => {
    let replacementAccepted: (() => void | Promise<void>) | undefined;
    let replacementCommitted: (() => void | Promise<void>) | undefined;
    const { deps, getWorker, service, setManualInterrupt } = createDeps({
      reserveWorkerMessage: vi.fn(async (params) => {
        replacementAccepted = params.onAccepted;
        replacementCommitted = params.onAcceptedCommit;
        params.onReserved?.();
        return {
          ok: true,
          mode: 'queued',
          clientId: 'replacement-race',
          dispatchOutcome: {
            kind: 'session-dispatch',
            source: params.dispatchMeta.source,
            dispatched: true,
            wakeKind: 'queued',
          },
          targetTitle: 'Worker',
          targetLastUserSendAt: null,
        } satisfies DispatchWorkerMessageResult;
      }),
    });
    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: 'old turn',
    });
    await service.interruptWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: 'replacement',
    });
    setManualInterrupt('lead_interrupt');
    const capture = service.captureWorkerTerminalTurn('worker-session-1');
    await replacementAccepted?.();
    await replacementCommitted?.();
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: 'old partial output',
      capture,
    });

    expect(getWorker().status).toBe('running');
    expect(deps.markWorkerIdle).not.toHaveBeenCalled();
    expect(deps.sendAutoBridgeToLead).not.toHaveBeenCalled();
  });

  it('waits for provisional replacement rollback before closing the interrupted terminal', async () => {
    let replacementAccepted: (() => void | Promise<void>) | undefined;
    let replacementRolledBack: (() => void | Promise<void>) | undefined;
    const { deps, getWorker, service, setManualInterrupt } = createDeps({
      reserveWorkerMessage: vi.fn(async (params) => {
        replacementAccepted = params.onAccepted;
        replacementRolledBack = params.onAcceptedRollback;
        params.onReserved?.();
        return {
          ok: true,
          mode: 'queued',
          clientId: 'replacement-rollback-race',
          dispatchOutcome: {
            kind: 'session-dispatch',
            source: params.dispatchMeta.source,
            dispatched: true,
            wakeKind: 'queued',
          },
          targetTitle: 'Worker',
          targetLastUserSendAt: null,
        } satisfies DispatchWorkerMessageResult;
      }),
    });
    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: 'old turn',
    });
    await service.interruptWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: 'replacement',
    });
    setManualInterrupt('lead_interrupt');
    const oldCapture = service.captureWorkerTerminalTurn('worker-session-1');

    await replacementAccepted?.();
    let terminalSettled = false;
    const terminal = service
      .handleWorkerTerminalTurn({
        sessionId: 'worker-session-1',
        status: 'done',
        finalText: 'old partial output',
        capture: oldCapture,
      })
      .then(() => {
        terminalSettled = true;
      });
    await Promise.resolve();
    await Promise.resolve();
    expect(terminalSettled).toBe(false);

    await replacementRolledBack?.();
    await terminal;

    expect(getWorker().status).toBe('idle');
    expect(deps.markWorkerIdle).toHaveBeenCalledWith('worker-1');
    expect(deps.sendAutoBridgeToLead).not.toHaveBeenCalled();
  });

  // Batch-next-turn 1d: multiple accepted callbacks are provisional until the
  // shared vendor send. An old terminal must survive rollback of both members.
  // The one-replacement race above cannot catch a lost predecessor; unit tier.
  it('preserves the old terminal when two queued assignments roll back together', async () => {
    const h = createDeps();
    const input = { callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: 'old assignment' };
    await h.service.sendToWorker(input);
    const old = h.service.captureWorkerTerminalTurn(input.targetSessionId);
    const queued: Array<Parameters<typeof h.deps.dispatchWorkerMessage>[0]> = [];
    h.deps.dispatchWorkerMessage = vi.fn(async (params: Parameters<typeof h.deps.dispatchWorkerMessage>[0]): Promise<DispatchWorkerMessageResult> => {
      queued.push(params);
      return { ok: true, mode: 'queued', clientId: 'queued-' + queued.length,
        dispatchOutcome: { kind: 'session-dispatch', source: params.dispatchMeta.source, dispatched: true, wakeKind: 'queued' },
        targetTitle: 'Worker', targetLastUserSendAt: null };
    });
    await h.service.sendToWorker({ ...input, message: 'first' });
    await h.service.sendToWorker({ ...input, message: 'second' });
    for (const params of queued) await params.onAccepted?.();
    // Start the old terminal with both replacements provisional.
    const terminal = h.service.handleWorkerTerminalTurn({ sessionId: input.targetSessionId,
      status: 'done', finalText: 'old completed', capture: old });
    for (let i = 0; i < 16; ++i) await Promise.resolve();
    for (const params of [...queued].reverse()) await params.onAcceptedRollback?.();
    await terminal;
    expect(h.getWorker().status).toBe('done');
    expect(h.deps.sendAutoBridgeToLead).toHaveBeenCalledOnce();
  });

  it('does not let a stale done snapshot clear a replacement accepted during worker lookup', async () => {
    let replacementAccepted: (() => void | Promise<void>) | undefined;
    let replacementCommitted: (() => void | Promise<void>) | undefined;
    let releaseOldLookup!: (workers: OrcaWorkerRecordSnapshot[]) => void;
    let markOldLookupStarted!: () => void;
    const oldLookupStarted = new Promise<void>((resolve) => {
      markOldLookupStarted = resolve;
    });
    const oldLookup = new Promise<OrcaWorkerRecordSnapshot[]>((resolve) => {
      releaseOldLookup = resolve;
    });
    const leadMessages: string[] = [];
    const { deps, getWorker, service, setManualInterrupt } = createDeps({
      reserveWorkerMessage: vi.fn(async (params) => {
        replacementAccepted = params.onAccepted;
        replacementCommitted = params.onAcceptedCommit;
        params.onReserved?.();
        return {
          ok: true,
          mode: 'queued',
          clientId: 'replacement-after-done',
          dispatchOutcome: {
            kind: 'session-dispatch',
            source: params.dispatchMeta.source,
            dispatched: true,
            wakeKind: 'queued',
          },
          targetTitle: 'Worker',
          targetLastUserSendAt: null,
        } satisfies DispatchWorkerMessageResult;
      }),
      sendAutoBridgeToLead: vi.fn(async (_leadSessionId, message) => {
        leadMessages.push(message);
        return { accepted: true };
      }),
    });
    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: 'old turn',
    });
    await service.interruptWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: 'replacement',
    });
    setManualInterrupt('lead_interrupt');
    const oldCapture = service.captureWorkerTerminalTurn('worker-session-1');

    let blockNextLookup = true;
    vi.mocked(deps.listWorkersByLead).mockImplementation(async () => {
      if (blockNextLookup) {
        blockNextLookup = false;
        markOldLookupStarted();
        return oldLookup;
      }
      return [getWorker()];
    });
    const oldTerminal = service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: 'old output',
      capture: oldCapture,
    });
    await oldLookupStarted;

    await replacementAccepted?.();
    await replacementCommitted?.();
    releaseOldLookup([createWorker({ status: 'done' })]);
    await oldTerminal;

    expect(getWorker().status).toBe('running');
    expect(leadMessages).toEqual([]);

    const replacementCapture = service.captureWorkerTerminalTurn('worker-session-1');
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: 'replacement output',
      capture: replacementCapture,
    });
    expect(leadMessages).toEqual([
      autoBridged('replacement output'),
    ]);
  });

  it('uses auto-bridge identity alone to protect a normally queued follow-up', async () => {
    let followUpAccepted: (() => void | Promise<void>) | undefined;
    let followUpCommitted: (() => void | Promise<void>) | undefined;
    let releaseOldLookup!: (workers: OrcaWorkerRecordSnapshot[]) => void;
    let markOldLookupStarted!: () => void;
    const oldLookupStarted = new Promise<void>((resolve) => {
      markOldLookupStarted = resolve;
    });
    const oldLookup = new Promise<OrcaWorkerRecordSnapshot[]>((resolve) => {
      releaseOldLookup = resolve;
    });
    const leadMessages: string[] = [];
    let dispatchCount = 0;
    const { deps, getWorker, service } = createDeps({
      dispatchWorkerMessage: vi.fn(async (params) => {
        dispatchCount += 1;
        if (dispatchCount === 1) await params.onAccepted?.();
        else {
          followUpAccepted = params.onAccepted;
          followUpCommitted = params.onAcceptedCommit;
        }
        return {
          ok: true,
          mode: dispatchCount === 1 ? 'dispatched' : 'queued',
          clientId: `normal-${dispatchCount}`,
          dispatchOutcome: {
            kind: 'session-dispatch',
            source: params.dispatchMeta.source,
            dispatched: true,
            ...(dispatchCount === 1 ? {} : { wakeKind: 'queued' as const }),
          },
          targetTitle: 'Worker',
          targetLastUserSendAt: null,
        } satisfies DispatchWorkerMessageResult;
      }),
      sendAutoBridgeToLead: vi.fn(async (_leadSessionId, message) => {
        leadMessages.push(message);
        return { accepted: true };
      }),
    });
    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: 'old turn',
    });
    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: 'follow-up',
    });
    const oldCapture = service.captureWorkerTerminalTurn('worker-session-1');
    expect(oldCapture.manualInterrupt).toBeNull();

    let blockNextLookup = true;
    vi.mocked(deps.listWorkersByLead).mockImplementation(async () => {
      if (blockNextLookup) {
        blockNextLookup = false;
        markOldLookupStarted();
        return oldLookup;
      }
      return [getWorker()];
    });
    const oldTerminal = service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: 'old output',
      capture: oldCapture,
    });
    await oldLookupStarted;
    await followUpAccepted?.();
    await followUpCommitted?.();
    releaseOldLookup([createWorker({ status: 'done' })]);
    await oldTerminal;

    expect(getWorker().status).toBe('running');
    expect(leadMessages).toEqual([]);

    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: 'follow-up output',
      capture: service.captureWorkerTerminalTurn('worker-session-1'),
    });
    expect(leadMessages).toEqual([
      autoBridged('follow-up output'),
    ]);
  });

  // Regression: unexpected stream EOF closes the crashing runtime immediately before
  // handleWorkerTerminalTurn finishes its async lookups; with no replacement runtime,
  // the closed runtime still owns this terminal and must settle worker status to error.
  it('settles worker status to error when the captured runtime closes without replacement', async () => {
    const leadMessages: string[] = [];
    let live: { isTurnRunning(): boolean; getTurnGeneration(): number } | null = {
      isTurnRunning: () => true,
      getTurnGeneration: () => 1,
    };
    const { getWorker, service } = createDeps({
      getLiveSession: vi.fn(() => live),
      sendAutoBridgeToLead: vi.fn(async (_leadSessionId, message) => {
        leadMessages.push(message);
        return { accepted: true };
      }),
    });
    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: 'run task before stream eof',
    });
    const capture = service.captureWorkerTerminalTurn('worker-session-1');
    // Simulate runtime closing immediately after emitting session_event_loop_crashed.
    live = null;
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'error',
      finalText: '',
      diagnostic: 'Session event loop stopped unexpectedly without a terminal event',
      capture,
    });
    expect(getWorker().status).toBe('error');
    expect(leadMessages).toHaveLength(1);
    expect(leadMessages[0]).toContain('异常终止');
  });

  it.each(['done', 'error'] as const)(
    'updates worker %s status, broadcasts, and auto-bridges pending output',
    async (status) => {
      const leadMessages: string[] = [];
      const { calls, getWorker, service } = createDeps({
        sendAutoBridgeToLead: vi.fn(async (_leadSessionId, message) => {
          leadMessages.push(message);
          return { accepted: true };
        }),
      });

      await service.sendToWorker({
        callerLeadSessionId: 'lead-1',
        targetSessionId: 'worker-session-1',
        message: '分析 issue',
      });
      await service.handleWorkerTerminalTurn({
        sessionId: 'worker-session-1',
        status,
        finalText: '完成了',
      });

      expect(getWorker().status).toBe(status);
      expect(calls).toEqual([
        'dispatchWorkerMessage:worker-1',
        'updateWorkerStatus:running',
        'broadcastOrcaWorkerChanged',
        `updateWorkerStatus:${status}`,
        'broadcastOrcaWorkerChanged',
      ]);
      expect(leadMessages).toHaveLength(1);
      if (status === 'done') {
        expect(leadMessages[0]).toBe(autoBridged('完成了'));
      } else {
        // 出错的 Worker 原样保留：回报末尾告诉 Lead 如何原地继续，而不是归档重建
        // （2026-11-10 现场：五个撞上用量上限的 Worker 被全部归档重建）。
        expect(leadMessages[0]).toMatch(/^\[Auto-bridged: worker 异常终止\]\n\n完成了\n\n\(Host note: /);
        expect(leadMessages[0]).toContain('let its provider group try another account');
        expect(leadMessages[0]).toContain('session_id: worker-session-1');
        expect(leadMessages[0]).toContain('send_to_worker');
        expect(leadMessages[0]).toContain('set_worker_runtime');
      }
    },
  );

  it.each(['done', 'error'] as const)(
    'updates worker %s status and broadcasts without auto-bridge when no pending bridge exists',
    async (status) => {
      const sendAutoBridgeToLead = vi.fn(async () => ({ accepted: true }));
      const { calls, getWorker, service, setWorker } = createDeps({ sendAutoBridgeToLead });
      setWorker(createWorker({ status: 'running' }));

      await service.handleWorkerTerminalTurn({
        sessionId: 'worker-session-1',
        status,
        finalText: '完成了',
      });

      expect(getWorker().status).toBe(status);
      expect(calls).toEqual([`updateWorkerStatus:${status}`, 'broadcastOrcaWorkerChanged']);
      expect(sendAutoBridgeToLead).not.toHaveBeenCalled();
    },
  );

  it('does not inherit captured text into the next dispatch', async () => {
    const leadMessages: string[] = [];
    const { service } = createDeps({
      sendAutoBridgeToLead: vi.fn(async (_leadSessionId, message) => {
        leadMessages.push(message);
        return { accepted: true };
      }),
    });

    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '第一次',
    });
    service.captureWorkerText('worker-session-1', '旧输出');
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '',
    });

    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '第二次',
    });
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '',
    });

    expect(leadMessages).toEqual([
      autoBridged('旧输出'),
      autoBridged('(no output captured)'),
    ]);
  });

  it('uses final text chunks as captured fallback instead of appending duplicate deltas', async () => {
    const leadMessages: string[] = [];
    const { service } = createDeps({
      sendAutoBridgeToLead: vi.fn(async (_leadSessionId, message) => {
        leadMessages.push(message);
        return { accepted: true };
      }),
    });

    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '分析 issue',
    });
    service.captureWorkerText('worker-session-1', '部分', { isFinal: false });
    service.captureWorkerText('worker-session-1', '部分输出', { isFinal: true });
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '',
    });

    expect(leadMessages).toEqual([autoBridged('部分输出')]);
  });

  it('never attaches a worker report state to auto-bridged output', async () => {
    // 自动回传时 Worker 没有申报状态，宿主无权替它挑一个：既不能写「已完成」，
    // 也不能编一个 [Orca Worker report: ready]。结构化六态只有 Worker 自己能声明。
    const leadMessages: string[] = [];
    const { service } = createDeps({
      sendAutoBridgeToLead: vi.fn(async (_leadSessionId, message) => {
        leadMessages.push(message);
        return { accepted: true };
      }),
    });

    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '做这个',
    });
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '做完了',
    });

    expect(leadMessages).toHaveLength(1);
    expect(leadMessages[0]).toContain(AUTO_BRIDGED_NO_STATE);
    expect(leadMessages[0]).not.toContain('[Orca Worker report:');
    expect(leadMessages[0]).not.toContain('已完成');
  });

  it('keeps the no-state header even when the delivery carries remote dispatch metadata', async () => {
    const leadMessages: string[] = [];
    const sendAutoBridgeToLead = vi.fn(async (_leadSessionId: string, message: string) => {
      leadMessages.push(message);
      return { accepted: true };
    });
    const { service } = createDeps({ sendAutoBridgeToLead });

    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '做这个',
    });
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '做完了',
      remoteReport: { proxySessionId: 'proxy-1', inputClientIds: ['client-1'] },
    } as never);

    // 远端投递信息只描述消息怎么送来的,不代表这一轮交了结构化回报。
    expect(leadMessages).toHaveLength(1);
    expect(leadMessages[0]!.startsWith(AUTO_BRIDGED_NO_STATE)).toBe(true);
    expect(leadMessages[0]).not.toContain('[Orca Worker report:');
  });

  it('bridges the terminal diagnostic when an errored worker produced no output', async () => {
    const leadMessages: string[] = [];
    const { service } = createDeps({
      sendAutoBridgeToLead: vi.fn(async (_leadSessionId, message) => {
        leadMessages.push(message);
        return { accepted: true };
      }),
    });

    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '只读审计',
    });
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'error',
      finalText: '',
      diagnostic: 'Claude session exited before producing a result',
    });

    expect(leadMessages).toHaveLength(1);
    expect(leadMessages[0]).toMatch(
      /^\[Auto-bridged: worker 异常终止\]\n\nClaude session exited before producing a result\n\n\(Host note: /,
    );
  });

  it('marks worker idle and clears bridge state before closing its session', async () => {
    const { calls, service, setWorker } = createDeps();
    setWorker(createWorker({ status: 'running' }));

    await expect(
      service.idleWorker({ callerLeadSessionId: 'lead-1', workerId: 'worker-1' }),
    ).resolves.toEqual({
      ok: true,
      workerId: 'worker-1',
    });

    expect(calls).toEqual([
      'markWorkerIdle',
      'closeWorkerSession:worker-session-1',
      'broadcastOrcaWorkerChanged',
    ]);
  });

  it('marks a done worker idle when the caller confirms the viewed status', async () => {
    const { calls, service, setWorker } = createDeps();
    setWorker(createWorker({ status: 'done' }));

    await expect(
      service.idleWorker({
        callerLeadSessionId: 'lead-1',
        workerId: 'worker-1',
        expectedStatus: 'done',
      }),
    ).resolves.toEqual({ ok: true, workerId: 'worker-1' });

    expect(calls).toEqual([
      'markWorkerIdleIfStatus',
      'closeWorkerSessionIfIdle:worker-session-1',
      'broadcastOrcaWorkerChanged',
    ]);
  });

  // #11042 (unit): done acknowledgement previously ignored native background
  // work and lost the retry after closeIfIdle refused tracked work/continuations.
  it.each(['native-work', 'probe-failed', 'close-refused'] as const)(
    'defers done acknowledgement for %s until a later terminal', async (kind) => {
      const runtime = {
        isTurnRunning: () => false,
        getTurnGeneration: () => 1,
        hasLiveBackgroundWork: vi.fn(async () => false),
      };
      const { deps, service, setWorker, getWorker } = createDeps({ getLiveSession: () => runtime });
      setWorker(createWorker({ status: 'done' }));
      if (kind === 'native-work') runtime.hasLiveBackgroundWork.mockResolvedValueOnce(true);
      if (kind === 'probe-failed') runtime.hasLiveBackgroundWork.mockRejectedValueOnce(new Error('unknown'));
      if (kind === 'close-refused') vi.mocked(deps.closeWorkerSessionIfIdle).mockResolvedValueOnce(false);
      await expect(service.idleWorker({ callerLeadSessionId: 'lead-1', workerId: 'worker-1', expectedStatus: 'done' }))
        .resolves.toMatchObject({ ok: false, errorCode: 'WORKER_STATE_CHANGED' });
      expect(getWorker()?.status).toBe('done');
      expect(deps.closeWorkerSession).not.toHaveBeenCalled();
      await service.handleWorkerTerminalTurn({ sessionId: 'worker-session-1', status: 'done', finalText: 'complete' });
      expect(getWorker()?.status).toBe('idle');
    },
  );

  it.each(['generation', 'runtime', 'queue'] as const)(
    'does not close a worker changed during the native probe: %s', async (change) => {
      let generation = 1;
      let queued = false;
      const runtime = {
        isTurnRunning: () => false,
        getTurnGeneration: () => generation,
        hasLiveBackgroundWork: async () => {
          if (change === 'generation') generation++;
          if (change === 'runtime') current = { ...runtime };
          if (change === 'queue') queued = true;
          return false;
        },
      };
      let current = runtime;
      const { deps, service, setWorker, getWorker } = createDeps({
        getLiveSession: () => current,
        hasPendingWorkerInput: async () => queued,
      });
      setWorker(createWorker({ status: 'done' }));
      await expect(service.idleWorker({ callerLeadSessionId: 'lead-1', workerId: 'worker-1', expectedStatus: 'done' }))
        .resolves.toMatchObject({ ok: false });
      expect(getWorker().status).toBe('done');
      expect(deps.closeWorkerSessionIfIdle).not.toHaveBeenCalled();
    },
  );

  it('does not clear runtime or close a done worker when the conditional idle update loses a race', async () => {
    const { calls, deps, service, setWorker } = createDeps({
      markWorkerIdleIfStatus: vi.fn(async () => false),
    });
    setWorker(createWorker({ status: 'done' }));

    await expect(
      service.idleWorker({
        callerLeadSessionId: 'lead-1',
        workerId: 'worker-1',
        expectedStatus: 'done',
      }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'WORKER_STATE_CHANGED',
      message: 'worker worker-1 is no longer done',
    });

    expect(calls).toEqual([]);
    expect(deps.closeWorkerSession).not.toHaveBeenCalled();
    expect(deps.closeWorkerSessionIfIdle).not.toHaveBeenCalled();
    expect(deps.markWorkerIdle).not.toHaveBeenCalled();
  });

  it('does not acknowledge or close a done worker while a new dispatch is in flight', async () => {
    let releaseDispatch!: () => void;
    let markDispatchStarted!: () => void;
    const dispatchStarted = new Promise<void>((resolve) => {
      markDispatchStarted = resolve;
    });
    const { calls, deps, service, setWorker } = createDeps({
      dispatchWorkerMessage: vi.fn(async (params) => {
        markDispatchStarted();
        await new Promise<void>((resolve) => {
          releaseDispatch = resolve;
        });
        await params.onAccepted?.();
        return {
          ok: true,
          mode: 'dispatched',
          clientId: 'client-race',
          dispatchOutcome: {
            kind: 'session-dispatch',
            source: params.dispatchMeta.source,
            dispatched: true,
          },
          targetTitle: 'Worker',
          targetLastUserSendAt: null,
        } satisfies DispatchWorkerMessageResult;
      }),
    });
    setWorker(createWorker({ status: 'done' }));

    const dispatch = service.dispatchWorkerTask({
      targetSessionId: 'worker-session-1',
      message: 'new task',
      dispatchMeta: { source: 'test-source', context: 'done-ack-race' },
    });
    await dispatchStarted;

    await expect(
      service.idleWorker({
        callerLeadSessionId: 'lead-1',
        workerId: 'worker-1',
        expectedStatus: 'done',
      }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'WORKER_STATE_CHANGED',
      message: 'worker worker-1 has a dispatch in progress',
    });
    expect(deps.markWorkerIdleIfStatus).not.toHaveBeenCalled();
    expect(deps.closeWorkerSession).not.toHaveBeenCalled();
    expect(deps.closeWorkerSessionIfIdle).not.toHaveBeenCalled();

    releaseDispatch();
    await expect(dispatch).resolves.toMatchObject({ dispatched: true });
    expect(calls).toContain('updateWorkerStatus:running');
  });

  it('does not acknowledge a done worker while a resumed send-to-session lock is active', async () => {
    const { calls, deps, service, setWorker } = createDeps({
      hasSendToSessionLock: vi.fn(() => true),
    });
    setWorker(createWorker({ status: 'done' }));

    await expect(
      service.idleWorker({
        callerLeadSessionId: 'lead-1',
        workerId: 'worker-1',
        expectedStatus: 'done',
      }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'WORKER_STATE_CHANGED',
      message: 'worker worker-1 has a send in progress',
    });

    expect(deps.hasSendToSessionLock).toHaveBeenCalledWith('worker-session-1');
    expect(deps.markWorkerIdleIfStatus).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  it('does not acknowledge or close a done worker while its live session has a direct turn', async () => {
    const { calls, deps, service, setWorker } = createDeps({
      getLiveSession: vi.fn(() => ({ isTurnRunning: () => true })),
    });
    setWorker(createWorker({ status: 'done' }));

    await expect(
      service.idleWorker({
        callerLeadSessionId: 'lead-1',
        workerId: 'worker-1',
        expectedStatus: 'done',
      }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'WORKER_STATE_CHANGED',
      message: 'worker worker-1 has an active turn',
    });

    expect(deps.getLiveSession).toHaveBeenCalledWith('worker-session-1');
    expect(deps.markWorkerIdleIfStatus).not.toHaveBeenCalled();
    expect(deps.closeWorkerSession).not.toHaveBeenCalled();
    expect(deps.closeWorkerSessionIfIdle).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  });

  // (#3153) 回报 settle 先落库、worker 自己的 turn 还在收尾时,renderer 的
  // 「看到 done 即 ack」会被 active-turn 守卫拒绝;terminal 边界必须补一次收口,
  // 否则 worker 永久停在 done(runtime/attention 悬置)。
  it('retries a skipped done acknowledgement at the worker terminal boundary', async () => {
    let turnRunning = true;
    const { calls, getWorker, service, setWorker } = createDeps({
      getLiveSession: vi.fn(() => ({ isTurnRunning: () => turnRunning })),
    });
    setWorker(createWorker({ status: 'done' }));

    await expect(
      service.idleWorker({
        callerLeadSessionId: 'lead-1',
        workerId: 'worker-1',
        expectedStatus: 'done',
      }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'WORKER_STATE_CHANGED',
      message: 'worker worker-1 has an active turn',
    });
    expect(getWorker().status).toBe('done');

    // worker 的 turn 终止:此时补确认应当成功。
    turnRunning = false;
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: 'finished',
    });

    expect(getWorker().status).toBe('idle');
    expect(calls).toEqual([
      'markWorkerIdleIfStatus',
      'closeWorkerSessionIfIdle:worker-session-1',
      'broadcastOrcaWorkerChanged',
    ]);
  });

  it('does not auto-acknowledge a done worker at the terminal boundary without a skipped attempt', async () => {
    const { calls, getWorker, service, setWorker } = createDeps();
    setWorker(createWorker({ status: 'done' }));

    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: 'finished',
    });

    // done 的语义是「保持到用户看到为止」:用户从未确认过的 done 不能被 terminal 收口。
    expect(getWorker().status).toBe('done');
    expect(calls).toEqual([]);
  });

  it('does not retry a deferred acknowledgement after a new turn started and re-finished', async () => {
    let turnRunning = true;
    const { calls, getWorker, service, setWorker } = createDeps({
      getLiveSession: vi.fn(() => ({ isTurnRunning: () => turnRunning })),
    });
    setWorker(createWorker({ status: 'done' }));

    await expect(
      service.idleWorker({
        callerLeadSessionId: 'lead-1',
        workerId: 'worker-1',
        expectedStatus: 'done',
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'WORKER_STATE_CHANGED' });

    // 新 turn 开始:旧 done 被取代,悬置的补确认必须作废。
    await service.handleWorkerTurnStarted('worker-session-1');
    expect(getWorker().status).toBe('running');

    // 新 turn 结束且再次 settle 为 done(模拟下一次 send_to_lead):不应触发旧补确认。
    turnRunning = false;
    setWorker(createWorker({ status: 'done' }));
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: 'finished',
    });

    expect(getWorker().status).toBe('done');
    expect(calls).toEqual(['updateWorkerStatus:running', 'broadcastOrcaWorkerChanged']);
  });

  it('consumes a deferred acknowledgement even when the terminal retry is rejected', async () => {
    let turnRunning = true;
    let queuedInput = false;
    const { deps, getWorker, service, setWorker } = createDeps({
      getLiveSession: vi.fn(() => ({ isTurnRunning: () => turnRunning })),
      hasPendingWorkerInput: vi.fn(async () => queuedInput),
    });
    setWorker(createWorker({ status: 'done' }));

    await expect(
      service.idleWorker({
        callerLeadSessionId: 'lead-1',
        workerId: 'worker-1',
        expectedStatus: 'done',
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'WORKER_STATE_CHANGED' });

    // terminal 边界重试时已有新排队输入:确认被拒(fire-once,不重登记),worker 保持 done。
    turnRunning = false;
    queuedInput = true;
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: 'finished',
    });

    expect(getWorker().status).toBe('done');
    expect(deps.markWorkerIdleIfStatus).not.toHaveBeenCalled();
    expect(deps.log.info).toHaveBeenCalledWith(
      'orca deferred done acknowledgement skipped',
      expect.objectContaining({ workerId: 'worker-1', errorCode: 'WORKER_STATE_CHANGED' }),
    );
  });

  // terminal 补收口重试若被 active-turn 守卫拒绝,守卫不得把 worker 重新登记——
  // 否则 fire-once 被打破,且该 terminal 边界之后未必还有下一个 terminal 事件,
  // worker 会带着悬置登记卡回 done(本机制要修的状态复发)。
  // turn-start 的登记作废必须在 running 提交之后:旧 done 的 ack 若与
  // turn-start 并发(它在 transition 队列上排队,轮到时观察到旧 done + 新
  // active turn),守卫拒绝后的登记会残留;running 提交后的清理必须把它清掉,
  // 否则脏 entry 存活到新 turn 的 terminal 边界被消费,绕过用户可见性语义。
  it('invalidates a deferred acknowledgement re-registered after the turn-start transition commits', async () => {
    let turnRunning = false;
    let startedRunning = false;
    const { getWorker, service, setWorker } = createDeps({
      getLiveSession: vi.fn(() => ({ isTurnRunning: () => turnRunning })),
      listWorkersByLead: vi.fn(async (leadSessionId: string) => {
        if (startedRunning) {
          // turn-start 已提交 running(测试 mock 状态已推进):此刻与 turn-start
          // 并发排队的旧 done ack 开始执行——它读到的 worker 行若是 done(mock
          // 已是 running,这里临时换回 done 模拟其读到旧快照),守卫拒绝并登记。
          const saved = getWorker().status;
          setWorker(createWorker({ status: 'done' }));
          const result = await service.idleWorker({
            callerLeadSessionId: leadSessionId,
            workerId: 'worker-1',
            expectedStatus: 'done',
          });
          setWorker(createWorker({ status: saved }));
          expect(result).toMatchObject({ ok: false, errorCode: 'WORKER_STATE_CHANGED' });
          startedRunning = false;
        }
        return [getWorker()];
      }),
    });
    setWorker(createWorker({ status: 'done' }));

    turnRunning = true;
    await service.handleWorkerTurnStarted('worker-session-1');
    // turn-start 完成:状态 running,且其后临界区外插队的登记已被清理。
    expect(getWorker().status).toBe('running');

    // 新 turn 结束 settle 为 done:terminal 边界不得消费插队登记(用户从未见过)。
    turnRunning = false;
    setWorker(createWorker({ status: 'done' }));
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: 'finished',
    });

    expect(getWorker().status).toBe('done');
  });

  it('does not re-register a deferred acknowledgement when the terminal retry itself hits the active-turn guard', async () => {
    const { deps, getWorker, service, setWorker } = createDeps({
      getLiveSession: vi.fn(() => ({ isTurnRunning: () => true })),
    });
    setWorker(createWorker({ status: 'done' }));

    await expect(
      service.idleWorker({
        callerLeadSessionId: 'lead-1',
        workerId: 'worker-1',
        expectedStatus: 'done',
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'WORKER_STATE_CHANGED' });

    // terminal 边界:live session 仍报 running,重试被拒——但不得重新登记。
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: 'finished',
    });
    expect(getWorker().status).toBe('done');
    expect(deps.markWorkerIdleIfStatus).not.toHaveBeenCalled();
    expect(deps.log.info).toHaveBeenCalledWith(
      'orca deferred done acknowledgement skipped',
      expect.objectContaining({ workerId: 'worker-1', errorCode: 'WORKER_STATE_CHANGED' }),
    );

    // 后续再来的 terminal 事件(无新登记来源)也不得触发重试:fire-once 契约成立。
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: 'finished',
    });
    expect(deps.markWorkerIdleIfStatus).not.toHaveBeenCalled();
    expect(deps.log.info).toHaveBeenCalledTimes(1);
  });

  it('does not close a direct send that wins the atomic idle-close reservation after the CAS', async () => {
    const { calls, deps, getWorker, service, setWorker } = createDeps({
      getLiveSession: vi.fn(() => ({ isTurnRunning: () => false })),
      closeWorkerSessionIfIdle: vi.fn(async () => false),
    });
    setWorker(createWorker({ status: 'done' }));

    await expect(
      service.idleWorker({
        callerLeadSessionId: 'lead-1',
        workerId: 'worker-1',
        expectedStatus: 'done',
      }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'WORKER_STATE_CHANGED',
      message: 'worker worker-1 has an active turn',
    });

    expect(deps.getLiveSession).toHaveBeenCalledWith('worker-session-1');
    expect(deps.closeWorkerSessionIfIdle).toHaveBeenCalledWith('worker-session-1');
    expect(deps.closeWorkerSession).not.toHaveBeenCalled();
    expect(deps.restoreWorkerDoneIfIdle).toHaveBeenCalledWith('worker-1');
    expect(deps.broadcastOrcaWorkerChanged).toHaveBeenCalledTimes(1);
    expect(getWorker().status).toBe('done');
    expect(calls).toContain('restoreWorkerDoneIfIdle');
  });

  it('preserves queued worker input before acknowledging a done worker', async () => {
    const { deps, service, setWorker } = createDeps({
      hasPendingWorkerInput: vi.fn(async () => true),
    });
    setWorker(createWorker({ status: 'done' }));

    await expect(
      service.idleWorker({
        callerLeadSessionId: 'lead-1',
        workerId: 'worker-1',
        expectedStatus: 'done',
      }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'WORKER_STATE_CHANGED',
      message: 'worker worker-1 has queued input',
    });

    expect(deps.markWorkerIdleIfStatus).not.toHaveBeenCalled();
    expect(deps.closeWorkerSessionIfIdle).not.toHaveBeenCalled();
  });

  it('preserves worker input queued while the done-status CAS is awaiting I/O', async () => {
    let queueChecks = 0;
    const { deps, getWorker, service, setWorker } = createDeps({
      hasPendingWorkerInput: vi.fn(async () => {
        queueChecks += 1;
        return queueChecks === 2;
      }),
    });
    setWorker(createWorker({ status: 'done' }));

    await expect(
      service.idleWorker({
        callerLeadSessionId: 'lead-1',
        workerId: 'worker-1',
        expectedStatus: 'done',
      }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'WORKER_STATE_CHANGED',
      message: 'worker worker-1 has queued input',
    });

    expect(deps.markWorkerIdleIfStatus).toHaveBeenCalledWith('worker-1', 'done');
    expect(deps.restoreWorkerDoneIfIdle).toHaveBeenCalledWith('worker-1');
    expect(deps.closeWorkerSessionIfIdle).not.toHaveBeenCalled();
    expect(deps.broadcastOrcaWorkerChanged).toHaveBeenCalledTimes(1);
    expect(getWorker().status).toBe('done');
  });

  it('rejects a viewed-status idle request when the worker became running', async () => {
    const { calls, service, setWorker } = createDeps();
    setWorker(createWorker({ status: 'running' }));

    await expect(
      service.idleWorker({
        callerLeadSessionId: 'lead-1',
        workerId: 'worker-1',
        expectedStatus: 'done',
      }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'WORKER_STATE_CHANGED',
      message: 'worker worker-1 is running, expected done',
    });

    expect(calls).toEqual([]);
  });

  it.each([
    ['worker id', 'worker-1'],
    ['worker session id', 'worker-session-1'],
  ] as const)('marks worker idle when addressed by %s', async (_label, workerRef) => {
    const { calls, deps, service, setWorker } = createDeps();
    setWorker(createWorker({ status: 'running' }));

    await expect(
      service.idleWorker({ callerLeadSessionId: 'lead-1', workerId: workerRef }),
    ).resolves.toEqual({
      ok: true,
      workerId: 'worker-1',
    });

    expect(deps.markWorkerIdle).toHaveBeenCalledWith('worker-1');
    expect(calls).toEqual([
      'markWorkerIdle',
      'closeWorkerSession:worker-session-1',
      'broadcastOrcaWorkerChanged',
    ]);
  });

  it('rejects ambiguous idleWorker references before side effects', async () => {
    const { calls, deps, service, setWorkers } = createDeps();
    setWorkers([
      createWorker({ id: 'ambiguous-ref', sessionId: 'worker-session-a', status: 'running' }),
      createWorker({ id: 'worker-b', sessionId: 'ambiguous-ref', status: 'running' }),
    ]);

    await expect(
      service.idleWorker({ callerLeadSessionId: 'lead-1', workerId: 'ambiguous-ref' }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'INTERNAL',
      message: 'worker reference ambiguous-ref matched multiple workers',
    });

    expect(calls).toEqual([]);
    expect(deps.markWorkerIdle).not.toHaveBeenCalled();
    expect(deps.closeWorkerSession).not.toHaveBeenCalled();
  });

  it('treats cross-lead idleWorker as not found at the external caller boundary', async () => {
    const { calls, deps, service, setWorker } = createDeps();
    setWorker(createWorker({ status: 'running' }));

    await expect(
      service.idleWorker({ callerLeadSessionId: 'lead-other', workerId: 'worker-1' }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'WORKER_NOT_FOUND',
      message: 'worker worker-1 not found',
    });

    expect(calls).toEqual([]);
    expect(deps.markWorkerIdle).not.toHaveBeenCalled();
    expect(deps.closeWorkerSession).not.toHaveBeenCalled();
  });

  it('treats cross-lead idleWorker by session id as not found at the external caller boundary', async () => {
    const { calls, deps, service, setWorker } = createDeps();
    setWorker(createWorker({ status: 'running' }));

    await expect(
      service.idleWorker({ callerLeadSessionId: 'lead-other', workerId: 'worker-session-1' }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'WORKER_NOT_FOUND',
      message: 'worker worker-session-1 not found',
    });

    expect(calls).toEqual([]);
    expect(deps.markWorkerIdle).not.toHaveBeenCalled();
    expect(deps.closeWorkerSession).not.toHaveBeenCalled();
  });

  it('returns WORKER_NOT_FOUND for unknown idleWorker refs before side effects', async () => {
    const { calls, deps, service, setWorker } = createDeps();
    setWorker(createWorker({ status: 'running' }));

    await expect(
      service.idleWorker({ callerLeadSessionId: 'lead-1', workerId: 'missing-worker-ref' }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'WORKER_NOT_FOUND',
      message: 'worker missing-worker-ref not found',
    });

    expect(calls).toEqual([]);
    expect(deps.markWorkerIdle).not.toHaveBeenCalled();
    expect(deps.closeWorkerSession).not.toHaveBeenCalled();
  });

  it('returns ALREADY_IDLE without closing the session when the worker is already idle', async () => {
    const { calls, service, setWorker } = createDeps();
    setWorker(createWorker({ status: 'idle' }));

    await expect(
      service.idleWorker({ callerLeadSessionId: 'lead-1', workerId: 'worker-1' }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'ALREADY_IDLE',
      message: 'worker worker-1 is already idle',
    });

    expect(calls).toEqual([]);
  });

  it('keeps idle successful when closing its session fails', async () => {
    const { calls, deps, service, setWorker } = createDeps({
      closeWorkerSession: vi.fn(async (sessionId) => {
        calls.push(`closeWorkerSession:${sessionId}`);
        throw new Error('close failed');
      }),
    });
    setWorker(createWorker({ status: 'running' }));

    await expect(
      service.idleWorker({ callerLeadSessionId: 'lead-1', workerId: 'worker-1' }),
    ).resolves.toEqual({
      ok: true,
      workerId: 'worker-1',
    });

    expect(calls).toEqual([
      'markWorkerIdle',
      'closeWorkerSession:worker-session-1',
      'broadcastOrcaWorkerChanged',
    ]);
    expect(deps.log.warn).toHaveBeenCalledWith('idleWorker: close worker session failed', {
      sessionId: 'worker-session-1',
      err: 'close failed',
    });
  });

  it('clears bridge state and archives worker session before marking worker done', async () => {
    const { calls, service, setWorker } = createDeps();
    setWorker(createWorker({ status: 'running' }));

    await expect(
      service.archiveWorker({ callerLeadSessionId: 'lead-1', workerId: 'worker-1' }),
    ).resolves.toEqual({
      ok: true,
      workerId: 'worker-1',
    });

    expect(calls).toEqual([
      'closeWorkerSession:worker-session-1',
      'archiveWorkerSession:worker-session-1',
      'updateWorkerStatus:done',
      'broadcastOrcaWorkerChanged',
    ]);
  });

  it.each([
    ['worker id', 'worker-1'],
    ['worker session id', 'worker-session-1'],
  ] as const)('archives worker when addressed by %s', async (_label, workerRef) => {
    const { calls, deps, service, setWorker } = createDeps();
    setWorker(createWorker({ status: 'running' }));

    await expect(
      service.archiveWorker({ callerLeadSessionId: 'lead-1', workerId: workerRef }),
    ).resolves.toEqual({
      ok: true,
      workerId: 'worker-1',
    });

    expect(deps.updateWorkerStatus).toHaveBeenCalledWith('worker-1', 'done');
    expect(calls).toEqual([
      'closeWorkerSession:worker-session-1',
      'archiveWorkerSession:worker-session-1',
      'updateWorkerStatus:done',
      'broadcastOrcaWorkerChanged',
    ]);
  });

  it('rejects ambiguous archiveWorker references before side effects', async () => {
    const { calls, deps, service, setWorkers } = createDeps();
    setWorkers([
      createWorker({ id: 'ambiguous-ref', sessionId: 'worker-session-a', status: 'running' }),
      createWorker({ id: 'worker-b', sessionId: 'ambiguous-ref', status: 'running' }),
    ]);

    await expect(
      service.archiveWorker({ callerLeadSessionId: 'lead-1', workerId: 'ambiguous-ref' }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'INTERNAL',
      message: 'worker reference ambiguous-ref matched multiple workers',
    });

    expect(calls).toEqual([]);
    expect(deps.closeWorkerSession).not.toHaveBeenCalled();
    expect(deps.archiveWorkerSession).not.toHaveBeenCalled();
    expect(deps.updateWorkerStatus).not.toHaveBeenCalled();
  });

  it('treats cross-lead archiveWorker as not found at the external caller boundary', async () => {
    const { calls, deps, service, setWorker } = createDeps();
    setWorker(createWorker({ status: 'running' }));

    await expect(
      service.archiveWorker({ callerLeadSessionId: 'lead-other', workerId: 'worker-1' }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'WORKER_NOT_FOUND',
      message: 'worker worker-1 not found',
    });

    expect(calls).toEqual([]);
    expect(deps.closeWorkerSession).not.toHaveBeenCalled();
    expect(deps.archiveWorkerSession).not.toHaveBeenCalled();
  });

  it('treats cross-lead archiveWorker by session id as not found at the external caller boundary', async () => {
    const { calls, deps, service, setWorker } = createDeps();
    setWorker(createWorker({ status: 'running' }));

    await expect(
      service.archiveWorker({ callerLeadSessionId: 'lead-other', workerId: 'worker-session-1' }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'WORKER_NOT_FOUND',
      message: 'worker worker-session-1 not found',
    });

    expect(calls).toEqual([]);
    expect(deps.closeWorkerSession).not.toHaveBeenCalled();
    expect(deps.archiveWorkerSession).not.toHaveBeenCalled();
  });

  it('returns WORKER_NOT_FOUND for unknown archiveWorker refs before side effects', async () => {
    const { calls, deps, service, setWorker } = createDeps();
    setWorker(createWorker({ status: 'running' }));

    await expect(
      service.archiveWorker({ callerLeadSessionId: 'lead-1', workerId: 'missing-worker-ref' }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'WORKER_NOT_FOUND',
      message: 'worker missing-worker-ref not found',
    });

    expect(calls).toEqual([]);
    expect(deps.closeWorkerSession).not.toHaveBeenCalled();
    expect(deps.archiveWorkerSession).not.toHaveBeenCalled();
    expect(deps.updateWorkerStatus).not.toHaveBeenCalled();
  });

  it('continues archiving when closing its session fails', async () => {
    const { calls, deps, service, setWorker } = createDeps({
      closeWorkerSession: vi.fn(async (sessionId) => {
        calls.push(`closeWorkerSession:${sessionId}`);
        throw new Error('close failed');
      }),
    });
    setWorker(createWorker({ status: 'running' }));

    await expect(
      service.archiveWorker({ callerLeadSessionId: 'lead-1', workerId: 'worker-1' }),
    ).resolves.toEqual({
      ok: true,
      workerId: 'worker-1',
    });

    expect(calls).toEqual([
      'closeWorkerSession:worker-session-1',
      'archiveWorkerSession:worker-session-1',
      'updateWorkerStatus:done',
      'broadcastOrcaWorkerChanged',
    ]);
    expect(deps.log.warn).toHaveBeenCalledWith('archiveWorker: close worker session failed', {
      sessionId: 'worker-session-1',
      err: 'close failed',
    });
  });
});

/**
 * 测试价值
 * - 生产入口与可观察结果：OrcaTeamService.captureLocalWorkerReport 的直连轮（无 autoBridge
 *   条目）回调；worker 行的 latest_report 与六态映射。
 * - Bug 依据：Greptile 2026-11-18 复审发现——直连轮的空回调让 send_to_lead 的结构化结论
 *   （waiting/failed/dropped）不落库，terminal 统一写 done，面板丢掉 Worker 自己报的结论。
 * - 现有覆盖缺口：此前所有回报用例都从 Lead 派活轮出发，没有任何直连轮回报落库用例。
 * - 最小失败输入：不 setPending 直接把 send_to_lead 回执喂给 captureLocalWorkerReport。
 * - tier：unit（内存 fake 的行状态与 spy）。
 */
describe('OrcaTeamService direct-turn report outcomes', () => {
  it('persists a direct-turn report without settling Lead obligations', async () => {
    const { deps, getWorker, service } = createDeps();
    await service.captureLocalWorkerReport('worker-session-1')(true, {
      delivered: true,
      report: { state: 'failed', summary: '直连轮失败', question: '选 A 还是 B' },
    });
    expect(deps.setWorkerLatestReport).toHaveBeenCalledWith(
      'worker-1',
      expect.objectContaining({ state: 'failed' }),
    );
    // turn 未终：结论先落库，状态映射等真实终态，不预写 done/error。
    expect(deps.updateWorkerStatus).not.toHaveBeenCalled();
    expect(getWorker().status).toBe('idle');
    // 直连轮没有 Lead 派活，不存在可结算的欠回报。
    expect(service.hasPendingWorkerReports('lead-1')).toBe(false);
  });

  it('drops the prior direct-turn outcome at the next turn start so new progress lands', async () => {
    const { deps, service } = createDeps();
    // 轮 1:结论先落账(turn 未终,状态映射等真实终态),面板可见。
    await service.handleWorkerTurnStarted('worker-session-1');
    const finish1 = service.captureLocalWorkerReport('worker-session-1');
    await finish1(true, { delivered: true, report: { state: 'failed', summary: '第一轮失败' } });
    expect(deps.setWorkerLatestReport).toHaveBeenLastCalledWith(
      'worker-1',
      expect.objectContaining({ state: 'failed' }),
    );
    // running 结束路径:terminal 不消费直连账,记录残留到下一轮。
    await service.handleWorkerTerminalTurn({ sessionId: 'worker-session-1', status: 'done', finalText: 'done' });
    // 轮 2 开始:上一轮结论作废,新 progress 不再被旧结论拦住。
    await service.handleWorkerTurnStarted('worker-session-1');
    await service.recordWorkerReport('worker-session-1', { state: 'progress', summary: '第二轮进度' });
    expect(deps.setWorkerLatestReport).toHaveBeenLastCalledWith(
      'worker-1',
      expect.objectContaining({ state: 'progress' }),
    );
  });

  it('does not apply a stale direct-turn receipt to a newer direct turn', async () => {
    const { deps, service } = createDeps();
    let live: { getTurnGeneration: () => number } | null = null;
    (deps.getLiveSession as ReturnType<typeof vi.fn>).mockImplementation(() => live);
    live = { getTurnGeneration: () => 1 };
    const finish = service.captureLocalWorkerReport('worker-session-1');
    // 旧轮被停止、新直连轮开始：运行实例换新、代号递增,回执才迟到。
    live = { getTurnGeneration: () => 2 };
    await finish(true, { delivered: true, report: { state: 'failed', summary: '旧结论' } });
    expect(deps.setWorkerLatestReport).not.toHaveBeenCalledWith(
      'worker-1',
      expect.objectContaining({ state: 'failed' }),
    );
  });

  it('drops a late direct-turn report once a new Lead assignment owns the session', async () => {
    const { deps, service } = createDeps();
    const deliver = service.captureLocalWorkerReport('worker-session-1');
    await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '新活',
    });
    await deliver(true, { delivered: true, report: { state: 'dropped', summary: '直连结论' } });
    // 回调执行时新派活已认领该会话：本轮归属检查放弃写入，不干扰新派活的状态机。
    expect(deps.setWorkerLatestReport).not.toHaveBeenCalledWith(
      'worker-1',
      expect.objectContaining({ state: 'dropped' }),
    );
    expect(deps.updateWorkerStatus).not.toHaveBeenCalledWith(
      'worker-1',
      'done',
      expect.objectContaining({ state: 'dropped' }),
    );
  });

  // ready 回报先到时 turn 未终：结论先落库保证可见，但状态映射必须等真实终态，
  // 否则 error 终态会被 ready 预写的 done 洗掉（Codex P2）。
  it('maps a direct-turn ready report with the real terminal status, not done', async () => {
    const { deps, getWorker, service } = createDeps();
    const finish = service.captureLocalWorkerReport('worker-session-1');
    await finish(true, { delivered: true, report: { state: 'ready', summary: '完成' } });
    expect(deps.setWorkerLatestReport).toHaveBeenLastCalledWith(
      'worker-1',
      expect.objectContaining({ state: 'ready' }),
    );
    expect(deps.updateWorkerStatus).not.toHaveBeenCalled();
    expect(getWorker().status).not.toBe('done');

    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'error',
      finalText: '出错了',
    });
    expect(deps.updateWorkerStatus).toHaveBeenLastCalledWith(
      'worker-1',
      'error',
      expect.objectContaining({ state: 'ready' }),
    );
    expect(getWorker().status).toBe('error');
  });

  // 真实终态先到、回执后到：ready 回报按已判定的 error 映射，不得把行洗回 done（Codex P2）。
  it('keeps a persisted error terminal when a late direct-turn ready report arrives', async () => {
    const { deps, getWorker, service } = createDeps();
    const finish = service.captureLocalWorkerReport('worker-session-1');
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'error',
      finalText: '出错了',
    });
    await finish(true, { delivered: true, report: { state: 'ready', summary: '完成' } });
    expect(deps.updateWorkerStatus).toHaveBeenLastCalledWith(
      'worker-1',
      'error',
      expect.objectContaining({ state: 'ready' }),
    );
    expect(getWorker().status).toBe('error');
  });

  // 结论已入档后，迟到/并发的 report_progress 是遥测，不得把 latest_report 退回进度态（Codex P2）。
  it('keeps a direct-turn conclusion when a late report_progress lands', async () => {
    const { deps, service } = createDeps();
    const finish = service.captureLocalWorkerReport('worker-session-1');
    await finish(true, { delivered: true, report: { state: 'dropped', summary: '无需回复' } });
    await service.recordWorkerReport('worker-session-1', { state: 'progress', summary: '又动了' });
    expect(deps.setWorkerLatestReport).toHaveBeenLastCalledWith(
      'worker-1',
      expect.objectContaining({ state: 'dropped' }),
    );
  });

  // 结论已被终态应用后，同轮迟到的 progress 仍只是遥测：结论不得退回进度态（Greptile P2）。
  it('keeps an applied direct-turn conclusion when a late report_progress lands', async () => {
    const { deps, service } = createDeps();
    const finish = service.captureLocalWorkerReport('worker-session-1');
    await finish(true, { delivered: true, report: { state: 'dropped', summary: '无需回复' } });
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '结果',
    });
    await service.recordWorkerReport('worker-session-1', { state: 'progress', summary: '又动了' });
    expect(deps.setWorkerLatestReport).toHaveBeenLastCalledWith(
      'worker-1',
      expect.objectContaining({ state: 'dropped' }),
    );
  });

  // 来源消息被改写后，旧结论不得被终态分支复活（Greptile P2）。
  it('does not revive a rewritten direct-turn conclusion at the terminal', async () => {
    const { deps, service } = createDeps();
    const finish = service.captureLocalWorkerReport('worker-session-1');
    await finish(true, {
      delivered: true,
      queuedMessageId: 'q-direct-2',
      report: { state: 'dropped', summary: '无需回复' },
    });
    // 排队来源被改写：投影失效，旧结论一并作废。
    await service.workerReportQueuedContentMutated('worker-session-1', ['q-direct-2']);
    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '结果',
    });
    expect(deps.updateWorkerStatus).not.toHaveBeenCalledWith(
      'worker-1',
      expect.anything(),
      expect.objectContaining({ state: 'dropped' }),
    );
  });

  // 直连入队回报与派活同款登记排队来源：Lead 空闲后改写/撤回时能复核这份投影（Codex P2）。
  it('tracks the queued source of a direct-turn report for queue mutations', async () => {
    const { deps, service } = createDeps();
    const finish = service.captureLocalWorkerReport('worker-session-1');
    await finish(true, {
      delivered: true,
      queuedMessageId: 'q-direct-1',
      report: { state: 'ready', summary: '完成' },
    });
    // 改写的正是当前来源：投影失效（setWorkerLatestReport(null)）。
    await service.workerReportQueuedContentMutated('worker-session-1', ['q-direct-1']);
    expect(deps.setWorkerLatestReport).toHaveBeenLastCalledWith('worker-1', null);
  });

  // 直连轮的行在 turn 开始时是 running，终态分支不会走 idle/done/error 那条；
  // 若终态只按原始 status 结算，failed 结论会被 done 洗掉、waiting 也不会回到 idle（Codex P2）。
  it('applies the direct-turn report state at the terminal instead of the raw status', async () => {
    const { deps, getWorker, service } = createDeps();
    await service.handleWorkerTurnStarted('worker-session-1');
    const finish = service.captureLocalWorkerReport('worker-session-1');
    await finish(true, { delivered: true, report: { state: 'failed', summary: '直连轮失败' } });

    await service.handleWorkerTerminalTurn({
      sessionId: 'worker-session-1',
      status: 'done',
      finalText: '结果',
    });

    expect(deps.updateWorkerStatus).toHaveBeenLastCalledWith(
      'worker-1',
      'error',
      expect.objectContaining({ state: 'failed' }),
    );
    expect(getWorker().status).toBe('error');
  });

  // 直连轮的 progress 在 await link 期间换了新直连轮：旧 progress 不得写进新轮的投影（Codex P2）。
  it('rejects a direct-turn progress report when a new direct turn starts mid-await', async () => {
    const { deps, service } = createDeps();
    let live: { getTurnGeneration: () => number } | null = { getTurnGeneration: () => 1 };
    (deps.getLiveSession as ReturnType<typeof vi.fn>).mockImplementation(() => live);
    let releaseLink!: () => void;
    const linkGate = new Promise<void>((resolve) => { releaseLink = resolve; });
    const originalLink = deps.getWorkerLinkBySessionId;
    deps.getWorkerLinkBySessionId = async (sessionId: string) => {
      await linkGate;
      return originalLink(sessionId);
    };

    const pending = service.recordWorkerReport('worker-session-1', { state: 'progress', summary: '旧轮进度' });
    // 旧轮停止、新直连轮开始：运行实例换新、代号递增。
    live = { getTurnGeneration: () => 2 };
    releaseLink();
    await pending;

    expect(deps.setWorkerLatestReport).not.toHaveBeenCalledWith(
      'worker-1',
      expect.objectContaining({ summary: '旧轮进度' }),
    );
  });
});

/**
 * 测试价值
 * - 生产入口与可观察结果：OrcaTeamService.archiveWorker / sendToWorker；Lead 队列里该 Worker 的
 *   异常终止回报是否被撤下，回执是否带回正文。
 * - Bug 依据：2026-11-10 协同任务里，五个撞上用量上限的 Worker 已被处理，剩余四条异常终止回报仍
 *   逐条唤醒 Lead，各跑一轮只为确认「旧通知，忽略」。
 * - 现有覆盖缺口：此前没有任何路径会在 Lead 采取行动后清理它自己队列里的过期回报。
 * - 最小失败输入：Lead 队列里排着 worker-session-1 的一条异常终止回报时归档或重新派活。
 * - tier：unit（内存 fake 的队列快照与 remove）。
 */
describe('OrcaTeamService superseded worker failure notices', () => {
  const failureText = '[Auto-bridged: worker 异常终止]\n\nYou have reached your usage limit.';
  function leadQueueItem(clientId: string, senderSessionId: string, displayText: string): AgentInputQueuedMessage {
    return {
      clientId,
      text: `[From Orca Worker dev]\n${displayText}`,
      persistedContent: displayText,
      model: 'gpt-5.4',
      effort: 'medium',
      permissionMode: 'bypassPermissions',
      workingDir: '/repo',
      chatMessage: { clientId, role: 'user', content: displayText, createdAt: '2026-11-10T00:00:00.000Z' },
      createOpts: { agentKind: 'codex', workingDir: '/repo', model: 'gpt-5.4' },
      origin: { kind: 'orca', senderLabel: 'dev', displayText, senderSessionId },
    } as AgentInputQueuedMessage;
  }
  function leadQueue(items: AgentInputQueuedMessage[], consumingClientIds: string[] = []) {
    const queue = [...items];
    return {
      getSessionQueueSnapshot: vi.fn(async () => ({
        pendingQueue: [...queue],
        steeringClientIds: [],
        consumingClientIds,
        isWorking: true,
        willQueue: true,
        queuePaused: false,
      })),
      removeQueuedMessage: vi.fn((_sessionId: string, clientId: string) => {
        const index = queue.findIndex((item) => item.clientId === clientId);
        if (index < 0) return false;
        queue.splice(index, 1);
        return true;
      }),
      push: (item: AgentInputQueuedMessage) => { queue.push(item); },
      ids: () => queue.map((item) => item.clientId),
    };
  }

  it('withdraws only the archived worker\'s unread failure notices and keeps every other report', async () => {
    const queue = leadQueue([
      leadQueueItem('own-failure', 'worker-session-1', failureText),
      leadQueueItem('own-result', 'worker-session-1', '基准测量完成，结果见下。'),
      leadQueueItem('other-failure', 'worker-session-2', failureText),
      leadQueueItem('own-failure-delivering', 'worker-session-1', failureText),
    ], ['own-failure-delivering']);
    const { deps, service, setWorker } = createDeps(queue);
    setWorker(createWorker({ status: 'error' }));

    await expect(
      service.archiveWorker({ callerLeadSessionId: 'lead-1', workerId: 'worker-1' }),
    ).resolves.toEqual({ ok: true, workerId: 'worker-1', withdrawnFailureNotices: 1 });

    // 成果、其他 Worker 的回报与正在投递的条目都必须留下。
    expect(queue.ids()).toEqual(['own-result', 'other-failure', 'own-failure-delivering']);
    expect(deps.removeQueuedMessage).toHaveBeenCalledWith('lead-1', 'own-failure', expect.objectContaining({ clientId: 'own-failure' }));
  });

  it('still archives when the lead queue cannot be read', async () => {
    const { service, setWorker, getWorker } = createDeps({
      getSessionQueueSnapshot: vi.fn(async () => { throw new Error('queue unavailable'); }),
    });
    setWorker(createWorker({ status: 'error' }));

    await expect(
      service.archiveWorker({ callerLeadSessionId: 'lead-1', workerId: 'worker-1' }),
    ).resolves.toEqual({ ok: true, workerId: 'worker-1' });
    expect(getWorker().status).toBe('done');
  });

  it('hands the stale failure notice back in the receipt when the lead re-dispatches an errored worker', async () => {
    const queue = leadQueue([leadQueueItem('stale-failure', 'worker-session-1', failureText)]);
    const { service, setWorker } = createDeps({
      ...queue,
      dispatchWorkerMessage: vi.fn(async (params) => {
        // 新派发的这一轮立刻又失败：它的回报在派发之后才进队列，属于新一轮，不能被当成旧回报撤下。
        queue.push(leadQueueItem('fresh-failure', 'worker-session-1', failureText));
        return {
          ok: true,
          mode: 'dispatched',
          clientId: 'dispatch-1',
          dispatchOutcome: { kind: 'session-dispatch', source: params.dispatchMeta.source, dispatched: true },
          targetTitle: 'Worker',
          targetLastUserSendAt: null,
        } satisfies DispatchWorkerMessageResult;
      }),
    });
    setWorker(createWorker({ status: 'error' }));

    const result = await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '换了模型，请从上次停下的地方继续。',
    });

    expect(result).toMatchObject({
      ok: true,
      supersededFailureNotices: [{ queuedMessageId: 'stale-failure', text: failureText }],
    });
    expect(queue.ids()).toEqual(['fresh-failure']);
  });

  it('leaves the queue alone when the dispatch fails or the worker was not in error', async () => {
    const queue = leadQueue([leadQueueItem('stale-failure', 'worker-session-1', failureText)]);
    const { deps, service, setWorker } = createDeps({
      ...queue,
      dispatchWorkerMessage: vi.fn(async (params) => ({
        ok: false,
        dispatchOutcome: {
          kind: 'session-dispatch', source: params.dispatchMeta.source, dispatched: false,
          reason: 'cancelled-before-dispatch', message: 'not ready', context: params.dispatchMeta.context,
        },
      } satisfies DispatchWorkerMessageResult)),
    });
    setWorker(createWorker({ status: 'error' }));
    await expect(service.sendToWorker({
      callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '继续',
    })).resolves.toMatchObject({ ok: false });
    expect(queue.ids()).toEqual(['stale-failure']);

    const healthy = createDeps(queue);
    healthy.setWorker(createWorker({ status: 'idle' }));
    const sent = await healthy.service.sendToWorker({
      callerLeadSessionId: 'lead-1', targetSessionId: 'worker-session-1', message: '新任务',
    });
    expect(sent).toMatchObject({ ok: true });
    expect(sent).not.toHaveProperty('supersededFailureNotices');
    expect(queue.ids()).toEqual(['stale-failure']);
    expect(deps.removeQueuedMessage).not.toHaveBeenCalled();
  });
});

describe('OrcaTeamService worker queued message control', () => {
  function queuedItem(
    clientId: string,
    origin?: AgentInputQueuedMessage['origin'],
    text = `text-${clientId}`,
  ): AgentInputQueuedMessage {
    return {
      clientId,
      text,
      persistedContent: text,
      model: 'gpt-5.4',
      effort: 'medium',
      permissionMode: 'bypassPermissions',
      workingDir: '/repo',
      chatMessage: {
        clientId,
        role: 'user',
        content: text,
        createdAt: '2026-07-21T00:00:00.000Z',
      },
      createOpts: {
        agentKind: 'codex',
        workingDir: '/repo',
        model: 'gpt-5.4',
      },
      ...(origin ? { origin } : {}),
    };
  }

  const leadOrigin = { kind: 'orca' as const, senderLabel: 'Lead', displayText: '原始任务' };

  it.each(['update','cancel','merge'].flatMap(action=>['admission','restore','healthy'].map(phase=>({action,phase}))))('guards $action queue mutation at $phase',async({action,phase})=>{
    let allowed=phase!=='admission';
    const assertCurrent=async()=>{if(!allowed)throw new Error('Revoked');};
    const {deps,service}=createDeps({
      captureControlAuthority:async()=>{await assertCurrent();return assertCurrent;},
      getSessionQueueSnapshot:vi.fn(async()=>{if(phase==='restore')allowed=false;return {pendingQueue:[queuedItem('q1',leadOrigin),queuedItem('q2',leadOrigin)],steeringClientIds:[],consumingClientIds:[],isWorking:false,willQueue:true,queuePaused:false};}),
      ensureWorkerQueueRestored:vi.fn(async()=>{if(phase==='restore')allowed=false;return true;}),
    });
    const params={callerLeadSessionId:'lead-1',workerRef:'worker-1',queuedMessageId:'q1',queuedMessageIds:['q1','q2'],message:'Changed'};
    const run=()=>action==='update'?service.updateWorkerQueuedMessage(params):action==='cancel'?service.cancelWorkerQueuedMessage(params):service.mergeWorkerQueuedMessages(params);
    if(phase==='healthy')await expect(run()).resolves.toMatchObject({ok:true});
    else await expect(run()).rejects.toThrow('Revoked');
    const mutations=[deps.replaceQueuedMessage,deps.removeQueuedMessage,deps.mergeQueuedMessages].reduce((n,fn)=>n+vi.mocked(fn).mock.calls.length,0);
    expect(mutations).toBe(phase==='healthy'?1:0);
  });

  it('lists queue with content for all sources and marks consuming', async () => {
    const { deps, service } = createDeps({
      getSessionQueueSnapshot: vi.fn(async () => ({
        pendingQueue: [
          queuedItem('q-lead', leadOrigin),
          queuedItem('q-user'),
          queuedItem('q-sched', { kind: 'scheduler', scheduleId: 's1', scheduleName: 'beat' }),
        ],
        steeringClientIds: ['q-user'],
        consumingClientIds: ['q-user'],
        isWorking: true,
        willQueue: true,
        queuePaused: false,
      })),
    });

    const result = await service.listWorkerQueuedMessages({
      callerLeadSessionId: 'lead-1',
      workerRef: 'worker-1',
    });

    expect(result).toMatchObject({
      ok: true,
      workerId: 'worker-1',
      workerSessionId: 'worker-session-1',
      status: 'idle',
      isWorking: true,
      willQueue: true,
      queuePaused: false,
    });
    if (!result.ok) throw new Error('unreachable');
    // 口径「看得全、只能动自己的」:lead 条目回 displayText 原始正文,用户 /
    // scheduler 条目回排队正文;可操作性由 update/cancel 的 NOT_LEAD_MESSAGE 把关。
    expect(result.messages).toEqual([
      {
        queuedMessageId: 'q-lead',
        position: 0,
        source: 'lead',
        content: '原始任务',
        consuming: false,
        held: false,
      },
      {
        queuedMessageId: 'q-user',
        position: 1,
        source: 'user',
        content: 'text-q-user',
        consuming: true,
        held: false,
      },
      {
        queuedMessageId: 'q-sched',
        position: 2,
        source: 'scheduler',
        content: 'text-q-sched',
        consuming: false,
        held: false,
      },
    ]);
    expect(deps.getSessionQueueSnapshot).toHaveBeenCalledWith('worker-session-1');
  });

  it('rejects queue access for a worker outside the caller lead scope', async () => {
    const { service } = createDeps();
    await expect(
      service.listWorkerQueuedMessages({
        callerLeadSessionId: 'other-lead',
        workerRef: 'worker-1',
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'WORKER_NOT_FOUND' });
    await expect(
      service.updateWorkerQueuedMessage({
        callerLeadSessionId: 'other-lead',
        workerRef: 'worker-1',
        queuedMessageId: 'q-lead',
        message: '新内容',
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'WORKER_NOT_FOUND' });
  });

  it('lists pre-dispatch active rows from the full inspection as consuming', async () => {
    const { service } = createDeps({
      getSessionQueueSnapshot: vi.fn(async () => ({
        pendingQueue: [queuedItem('pending', leadOrigin)],
        steeringClientIds: [],
        consumingClientIds: ['active'],
        inspectionMessages: [
          {
            queuedMessageId: 'active',
            position: 0,
            source: 'lead' as const,
            content: 'active dispatch',
            consuming: true,
            held: false,
          },
          {
            queuedMessageId: 'pending',
            position: 1,
            source: 'lead' as const,
            content: 'pending',
            consuming: false,
            held: false,
          },
        ],
        isWorking: true,
        willQueue: true,
        queuePaused: false,
      })),
    });

    const result = await service.listWorkerQueuedMessages({
      callerLeadSessionId: 'lead-1',
      workerRef: 'worker-1',
    });
    expect(result).toMatchObject({
      ok: true,
      messages: [
        { queuedMessageId: 'active', position: 0, consuming: true },
        { queuedMessageId: 'pending', position: 1, consuming: false },
      ],
    });
  });

  it('updates a lead queued entry by rebuilding dispatch-format content in place', async () => {
    const replaceQueuedMessage = vi.fn(() => true);
    const { service } = createDeps({
      getSessionQueueSnapshot: vi.fn(async () => ({
        pendingQueue: [queuedItem('q-lead', leadOrigin)],
        steeringClientIds: [],
        consumingClientIds: [],
        isWorking: false,
        willQueue: true,
        queuePaused: false,
      })),
      replaceQueuedMessage,
    });

    await expect(
      service.updateWorkerQueuedMessage({
        callerLeadSessionId: 'lead-1',
        workerRef: 'worker-1',
        queuedMessageId: 'q-lead',
        message: '改后的任务',
      }),
    ).resolves.toEqual({ ok: true, workerId: 'worker-1', queuedMessageId: 'q-lead' });

    expect(replaceQueuedMessage).toHaveBeenCalledTimes(1);
    const [sessionId, clientId, next] = replaceQueuedMessage.mock.calls[0] as unknown as [
      string,
      string,
      AgentInputQueuedMessage,
    ];
    expect(sessionId).toBe('worker-session-1');
    expect(clientId).toBe('q-lead');
    // 派发格式重建:text 走 formatAgentMessage(lead + workerId 桥注),持久化走
    // formatOrcaCommunicationMessage(JSON),displayText 是原始正文;身份字段锚定原条目。
    expect(next.clientId).toBe('q-lead');
    expect(next.text).toContain('[From Orca Lead]');
    expect(next.text).toContain('改后的任务');
    expect(next.text).toContain('worker-1');
    expect(JSON.parse(next.persistedContent)).toEqual({
      orcaSource: 'lead',
      content: '改后的任务',
    });
    expect(next.chatMessage.content).toBe(next.persistedContent);
    expect(next.chatMessage.createdAt).toBe('2026-07-21T00:00:00.000Z');
    expect(next.origin).toEqual({ kind: 'orca', senderLabel: 'Lead', displayText: '改后的任务' });
  });

  it('refuses to touch entries that are missing, non-lead, or consuming', async () => {
    const removeQueuedMessage = vi.fn(() => true);
    const replaceQueuedMessage = vi.fn(() => true);
    const { service } = createDeps({
      getSessionQueueSnapshot: vi.fn(async () => ({
        pendingQueue: [queuedItem('q-user'), queuedItem('q-consuming', leadOrigin)],
        steeringClientIds: ['q-consuming'],
        consumingClientIds: ['q-consuming'],
        isWorking: true,
        willQueue: true,
        queuePaused: false,
      })),
      removeQueuedMessage,
      replaceQueuedMessage,
    });
    const base = { callerLeadSessionId: 'lead-1', workerRef: 'worker-1' };

    await expect(
      service.updateWorkerQueuedMessage({ ...base, queuedMessageId: 'q-gone', message: 'x' }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'QUEUED_MESSAGE_NOT_FOUND' });
    await expect(
      service.updateWorkerQueuedMessage({ ...base, queuedMessageId: 'q-user', message: 'x' }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'NOT_LEAD_MESSAGE' });
    await expect(
      service.updateWorkerQueuedMessage({ ...base, queuedMessageId: 'q-consuming', message: 'x' }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'MESSAGE_CONSUMING' });
    await expect(
      service.updateWorkerQueuedMessage({ ...base, queuedMessageId: 'q-user', message: '   ' }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });

    await expect(
      service.cancelWorkerQueuedMessage({ ...base, queuedMessageId: 'q-user' }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'NOT_LEAD_MESSAGE' });
    await expect(
      service.cancelWorkerQueuedMessage({ ...base, queuedMessageId: 'q-consuming' }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'MESSAGE_CONSUMING' });

    expect(removeQueuedMessage).not.toHaveBeenCalled();
    expect(replaceQueuedMessage).not.toHaveBeenCalled();
  });

  it('cancels a lead queued entry via coordinator remove and reports consumed races', async () => {
    const removeQueuedMessage = vi.fn(() => true);
    const { service } = createDeps({
      getSessionQueueSnapshot: vi.fn(async () => ({
        pendingQueue: [queuedItem('q-lead', leadOrigin)],
        steeringClientIds: [],
        consumingClientIds: [],
        isWorking: false,
        willQueue: true,
        queuePaused: false,
      })),
      removeQueuedMessage,
    });

    await expect(
      service.cancelWorkerQueuedMessage({
        callerLeadSessionId: 'lead-1',
        workerRef: 'worker-1',
        queuedMessageId: 'q-lead',
      }),
    ).resolves.toEqual({ ok: true, workerId: 'worker-1', queuedMessageId: 'q-lead' });
    expect(removeQueuedMessage).toHaveBeenCalledWith('worker-session-1', 'q-lead', expect.objectContaining({clientId:'q-lead',origin:leadOrigin}));

    // resolve 与 remove 之间的窄竞态:条目已被 drain 取走 → 明确报已消费。
    removeQueuedMessage.mockReturnValueOnce(false);
    await expect(
      service.cancelWorkerQueuedMessage({
        callerLeadSessionId: 'lead-1',
        workerRef: 'worker-1',
        queuedMessageId: 'q-lead',
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'QUEUED_MESSAGE_NOT_FOUND' });
  });

  it('steers or moves lead entries in a worker queue and reports why a steer stayed queued', async () => {
    const steerStoredQueuedMessage = vi.fn(async () => ({ kind: 'steered' as const }));
    const moveQueuedMessage = vi.fn(() => 0);
    const { service } = createDeps({
      getSessionQueueSnapshot: vi.fn(async () => ({
        pendingQueue: [queuedItem('q-user'), queuedItem('q-lead', leadOrigin)],
        steeringClientIds: [],
        consumingClientIds: [],
        isWorking: true,
        willQueue: true,
        queuePaused: false,
      })),
      steerStoredQueuedMessage,
      moveQueuedMessage,
    });
    const base = { callerLeadSessionId: 'lead-1', workerRef: 'worker-1' };

    await expect(service.steerWorkerQueuedMessage({ ...base, queuedMessageId: 'q-lead' }))
      .resolves.toEqual({ ok: true, workerId: 'worker-1', queuedMessageId: 'q-lead', delivery: 'steered' });
    expect(steerStoredQueuedMessage).toHaveBeenCalledWith('worker-session-1', 'q-lead');
    steerStoredQueuedMessage.mockResolvedValueOnce({ kind: 'queued', reason: 'STEER_UNSUPPORTED' } as never);
    await expect(service.steerWorkerQueuedMessage({ ...base, queuedMessageId: 'q-lead' }))
      .resolves.toMatchObject({ ok: true, delivery: 'queued', reason: 'STEER_UNSUPPORTED' });
    await expect(service.moveWorkerQueuedMessage({ ...base, queuedMessageId: 'q-lead', position: 0 }))
      .resolves.toEqual({ ok: true, workerId: 'worker-1', queuedMessageId: 'q-lead', position: 0 });
    expect(moveQueuedMessage).toHaveBeenCalledWith('worker-session-1', 'q-lead', 0);

    await expect(service.steerWorkerQueuedMessage({ ...base, queuedMessageId: 'q-user' }))
      .resolves.toMatchObject({ ok: false, errorCode: 'NOT_LEAD_MESSAGE' });
    await expect(service.moveWorkerQueuedMessage({ ...base, queuedMessageId: 'q-user', position: 1 }))
      .resolves.toMatchObject({ ok: false, errorCode: 'NOT_LEAD_MESSAGE' });
    expect(steerStoredQueuedMessage).toHaveBeenCalledTimes(2);
    expect(moveQueuedMessage).toHaveBeenCalledOnce();
  });

  it('reads and steers collaboration messages in the caller\'s own queue when worker_id is omitted', async () => {
    const workerReport = { kind: 'orca' as const, senderLabel: 'reviewer', displayText: '回报' };
    const steerStoredQueuedMessage = vi.fn(async () => ({ kind: 'steered' as const }));
    const { deps, service } = createDeps({
      getSessionQueueSnapshot: vi.fn(async () => ({
        pendingQueue: [queuedItem('q-report', workerReport), queuedItem('q-user')],
        steeringClientIds: [],
        consumingClientIds: [],
        isWorking: true,
        willQueue: true,
        queuePaused: false,
      })),
      steerStoredQueuedMessage,
    });

    const listed = await service.listWorkerQueuedMessages({ callerLeadSessionId: 'lead-1' });
    expect(listed).toMatchObject({ ok: true, workerId: null, workerSessionId: 'lead-1', status: 'lead' });
    if (!listed.ok) throw new Error('unreachable');
    expect(listed.messages.map((entry) => entry.source)).toEqual(['worker', 'user']);
    expect(deps.getSessionQueueSnapshot).toHaveBeenCalledWith('lead-1');

    await expect(service.steerWorkerQueuedMessage({ callerLeadSessionId: 'lead-1', queuedMessageId: 'q-report' }))
      .resolves.toEqual({ ok: true, workerId: null, queuedMessageId: 'q-report', delivery: 'steered' });
    expect(steerStoredQueuedMessage).toHaveBeenCalledWith('lead-1', 'q-report');
    await expect(service.steerWorkerQueuedMessage({ callerLeadSessionId: 'lead-1', queuedMessageId: 'q-user' }))
      .resolves.toMatchObject({ ok: false, errorCode: 'NOT_ORCA_MESSAGE' });
  });

  it('merges consecutive lead messages through one atomic coordinator call', async () => {
    let queue = [
      queuedItem('q1', leadOrigin, 'one'),
      queuedItem('q2', leadOrigin, 'two'),
      queuedItem('q3', leadOrigin, 'three'),
    ];
    const mergeQueuedMessages = vi.fn((_sessionId, ids, buildReplacement) => {
      const targets = queue.slice(0, ids.length);
      const replacement = buildReplacement(targets);
      if (!replacement) return false;
      queue = [replacement, ...queue.slice(ids.length)];
      return true;
    });
    const { service } = createDeps({
      getSessionQueueSnapshot: vi.fn(async () => ({
        pendingQueue: queue,
        steeringClientIds: [],
        consumingClientIds: [],
        isWorking: true,
        willQueue: true,
        queuePaused: false,
      })),
      mergeQueuedMessages,
    });

    const result = await service.mergeWorkerQueuedMessages({
      callerLeadSessionId: 'lead-1',
      workerRef: 'worker-1',
      queuedMessageIds: ['q1', 'q2'],
      message: 'merged task',
    });

    expect(result).toMatchObject({ ok: true, workerId: 'worker-1', queuedMessageId: 'q1' });
    expect(mergeQueuedMessages).toHaveBeenCalledTimes(1);
    expect(queue.map((item) => item.clientId)).toEqual(['q1', 'q3']);
    expect(queue[0]?.origin).toEqual({
      kind: 'orca',
      senderLabel: 'Lead',
      displayText: 'merged task',
    });
  });

  it('keeps merged items images on the survivor in queue order', async () => {
    const imageFile = (name: string) => ({
      id: `file-${name}`,
      name,
      path: `/tmp/${name}`,
      ext: '.png',
      size: 10,
      category: 'image' as const,
      mimeType: 'image/png',
    });
    let queue = [
      { ...queuedItem('q1', leadOrigin, 'one'), files: [imageFile('a.png')] },
      { ...queuedItem('q2', leadOrigin, 'two'), files: [imageFile('b.png'), imageFile('c.png')] },
      queuedItem('q3', leadOrigin, 'three'),
    ];
    const mergeQueuedMessages = vi.fn((_sessionId, ids, buildReplacement) => {
      const targets = queue.slice(0, ids.length);
      const replacement = buildReplacement(targets);
      if (!replacement) return false;
      queue = [replacement, ...queue.slice(ids.length)];
      return true;
    });
    const { service } = createDeps({
      getSessionQueueSnapshot: vi.fn(async () => ({
        pendingQueue: queue,
        steeringClientIds: [],
        consumingClientIds: [],
        isWorking: true,
        willQueue: true,
        queuePaused: false,
      })),
      mergeQueuedMessages,
    });

    await expect(
      service.mergeWorkerQueuedMessages({
        callerLeadSessionId: 'lead-1',
        workerRef: 'worker-1',
        queuedMessageIds: ['q1', 'q2'],
        message: 'merged task',
      }),
    ).resolves.toMatchObject({ ok: true, queuedMessageId: 'q1' });

    expect(queue[0]?.files?.map((file) => file.name)).toEqual(['a.png', 'b.png', 'c.png']);
  });

  it('returns QUEUE_CHANGED with the latest full queue and no partial mutation', async () => {
    const latestQueue = [queuedItem('q1', leadOrigin), queuedItem('user')];
    const mergeQueuedMessages = vi.fn(() => false);
    const { service } = createDeps({
      getSessionQueueSnapshot: vi.fn(async () => ({
        pendingQueue: latestQueue,
        steeringClientIds: [],
        consumingClientIds: [],
        isWorking: true,
        willQueue: true,
        queuePaused: false,
      })),
      mergeQueuedMessages,
    });

    await expect(
      service.mergeWorkerQueuedMessages({
        callerLeadSessionId: 'lead-1',
        workerRef: 'worker-1',
        queuedMessageIds: ['q1', 'q2'],
        message: 'merged task',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'QUEUE_CHANGED',
      messages: [
        { queuedMessageId: 'q1', source: 'lead' },
        { queuedMessageId: 'user', source: 'user' },
      ],
    });
    expect(mergeQueuedMessages).toHaveBeenCalledTimes(1);
    expect(latestQueue.map((item) => item.clientId)).toEqual(['q1', 'user']);
  });

  it('does not enter the atomic merge when durable queue restoration is incomplete', async () => {
    const mergeQueuedMessages = vi.fn(() => true);
    const { service } = createDeps({
      ensureWorkerQueueRestored: vi.fn(async () => false),
      mergeQueuedMessages,
    });

    await expect(
      service.mergeWorkerQueuedMessages({
        callerLeadSessionId: 'lead-1',
        workerRef: 'worker-1',
        queuedMessageIds: ['q1', 'q2'],
        message: 'merged task',
      }),
    ).resolves.toMatchObject({
      ok: false,
      errorCode: 'INTERNAL',
    });
    expect(mergeQueuedMessages).not.toHaveBeenCalled();
  });

  it('threads queuedMessageId through queued dispatch results', async () => {
    const { service } = createDeps({
      getLiveSession: vi.fn(() => ({ isTurnRunning: () => true })),
      dispatchWorkerMessage: vi.fn(
        async (params) =>
          ({
            ok: true,
            mode: 'queued',
            clientId: 'client-queued-9',
            dispatchOutcome: {
              kind: 'session-dispatch',
              source: params.dispatchMeta.source,
              dispatched: true,
              wakeKind: 'queued',
            },
            targetTitle: 'Worker',
            targetLastUserSendAt: null,
          }) satisfies DispatchWorkerMessageResult,
      ),
    });

    await expect(
      service.sendToWorker({
        callerLeadSessionId: 'lead-1',
        targetSessionId: 'worker-session-1',
        message: '排队任务',
      }),
    ).resolves.toMatchObject({
      ok: true,
      wakeKind: 'queued',
      queuedMessageId: 'client-queued-9',
    });
  });
});

it('idle-only archive preserves queued input',async()=>{const {deps,service,setWorker}=createDeps();setWorker(createWorker({status:'done'}));vi.mocked(deps.hasPendingWorkerInput).mockResolvedValue(true);expect((await service.archiveWorker({callerLeadSessionId:'lead-1',workerId:'worker-1',onlyIfIdle:true})).ok).toBe(false);expect(deps.archiveWorkerSession).not.toHaveBeenCalled();});
it('idle-only archive preserves active runtime',async()=>{const {deps,service,setWorker}=createDeps();setWorker(createWorker({status:'done'}));vi.mocked(deps.closeWorkerSessionIfIdle!).mockResolvedValue(false);expect((await service.archiveWorker({callerLeadSessionId:'lead-1',workerId:'worker-1',onlyIfIdle:true})).ok).toBe(false);expect(deps.archiveWorkerSession).not.toHaveBeenCalled();});

it('idle-only archive rechecks the execution stamp after waiting for the send fence',async()=>{
 const {deps,service,setWorker}=createDeps();setWorker(createWorker({status:'done'}));
 let current=true;
 deps.withSessionSendLock=async (_id,operation)=>{current=false;return operation();};
 const beforeArchive=async()=>{if(!current)throw new Error('stale completion');};
 await expect(service.archiveWorker({callerLeadSessionId:'lead-1',workerId:'worker-1',onlyIfIdle:true,beforeArchive})).rejects.toThrow('stale completion');
 expect(deps.archiveWorkerSession).not.toHaveBeenCalled();
});

it('release refuses an occupied send fence without waiting for it',async()=>{
 const {deps,service,setWorker}=createDeps();setWorker(createWorker({status:'done'}));
 vi.mocked(deps.hasSendToSessionLock).mockReturnValue(true);
 deps.withSessionSendLock=vi.fn(async (_id,operation)=>operation());
 expect((await service.archiveWorker({callerLeadSessionId:'lead-1',workerId:'worker-1',onlyIfIdle:true})).ok).toBe(false);
 expect(deps.withSessionSendLock).not.toHaveBeenCalled();expect(deps.archiveWorkerSession).not.toHaveBeenCalled();
});
it('release closes under its own send fence and fails closed on close error',async()=>{
 const {deps,service,setWorker}=createDeps();setWorker(createWorker({status:'done'}));
 await service.archiveWorker({callerLeadSessionId:'lead-1',workerId:'worker-1',onlyIfIdle:true});
 expect(deps.closeWorkerSessionIfIdle).toHaveBeenCalledWith('worker-session-1',true,{ intent: 'explicit-release' });
 vi.mocked(deps.archiveWorkerSession).mockClear();vi.mocked(deps.closeWorkerSessionIfIdle).mockRejectedValue(new Error('close failed'));
 expect((await service.archiveWorker({callerLeadSessionId:'lead-1',workerId:'worker-1',onlyIfIdle:true})).ok).toBe(false);
 expect(deps.archiveWorkerSession).not.toHaveBeenCalled();
});

describe('Orca worker queue stop point', () => {
  const leadOrigin = { kind: 'orca' as const, senderLabel: 'Lead', displayText: '原始任务' };

  function queuedItem(clientId: string, origin?: AgentInputQueuedMessage['origin']) {
    const text = `text-${clientId}`;
    return {
      clientId,
      text,
      persistedContent: text,
      model: 'gpt-5.4',
      effort: 'medium',
      permissionMode: 'bypassPermissions',
      workingDir: '/repo',
      chatMessage: { clientId, role: 'user' as const, content: text, createdAt: '2026-07-21T00:00:00.000Z' },
      createOpts: { agentKind: 'codex' as const, workingDir: '/repo', model: 'gpt-5.4' },
      ...(origin ? { origin } : {}),
    } satisfies AgentInputQueuedMessage;
  }

  function heldItem(clientId: string, origin?: AgentInputQueuedMessage['origin']) {
    return { ...queuedItem(clientId, origin), held: true as const };
  }

  it('reports held rows and queue_held without changing the queue count', async () => {
    const { service } = createDeps({
      getSessionQueueSnapshot: vi.fn(async () => ({
        pendingQueue: [heldItem('q-held', leadOrigin), queuedItem('q-after', leadOrigin)],
        steeringClientIds: [],
        consumingClientIds: [],
        isWorking: false,
        willQueue: true,
        queuePaused: false,
        queueHeld: true,
      })),
    });

    const result = await service.listWorkerQueuedMessages({
      callerLeadSessionId: 'lead-1',
      workerRef: 'worker-1',
    });

    expect(result).toMatchObject({ ok: true, queueHeld: true });
    if (!result.ok) throw new Error('unreachable');
    expect(result.messages.map((entry) => [entry.queuedMessageId, entry.held])).toEqual([
      ['q-held', true],
      ['q-after', false],
    ]);
  });

  it('refuses to steer or merge across the stop point', async () => {
    const steerStoredQueuedMessage = vi.fn(async () => ({ kind: 'steered' as const }));
    const mergeQueuedMessages = vi.fn(() => true);
    const queue = [heldItem('q-held', leadOrigin), queuedItem('q-next', leadOrigin)];
    const { service } = createDeps({
      getSessionQueueSnapshot: vi.fn(async () => ({
        pendingQueue: queue,
        steeringClientIds: [],
        consumingClientIds: [],
        isWorking: false,
        willQueue: true,
        queuePaused: false,
      })),
      steerStoredQueuedMessage,
      mergeQueuedMessages,
      ensureWorkerQueueRestored: vi.fn(async () => true),
    });

    await expect(
      service.steerWorkerQueuedMessage({
        callerLeadSessionId: 'lead-1',
        workerRef: 'worker-1',
        queuedMessageId: 'q-held',
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'MESSAGE_HELD' });
    expect(steerStoredQueuedMessage).not.toHaveBeenCalled();

    await expect(
      service.mergeWorkerQueuedMessages({
        callerLeadSessionId: 'lead-1',
        workerRef: 'worker-1',
        queuedMessageIds: ['q-held', 'q-next'],
        message: '合并后',
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'QUEUE_HAS_HELD' });
    expect(mergeQueuedMessages).not.toHaveBeenCalled();
  });

  it('stops a merge that discovers the stop point inside the synchronous replacement', async () => {
    // 权限复核前的快照里还没有停点;等复核回来时用户已经挂了停点。
    // 合并必须在同一个无 await 临界区里按最新条目再判一次,否则会把停点删掉并当场发出。
    let heldAtCheck = false;
    const mergeQueuedMessages = vi.fn(
      (_sessionId: string, _ids: string[], build: (targets: AgentInputQueuedMessage[]) => AgentInputQueuedMessage | null) =>
        build([
          queuedItem('q-a', leadOrigin),
          { ...queuedItem('q-b', leadOrigin), held: true as const },
        ]) !== null,
    );
    const { service } = createDeps({
      getSessionQueueSnapshot: vi.fn(async () => ({
        pendingQueue: [queuedItem('q-a', leadOrigin), queuedItem('q-b', leadOrigin)],
        steeringClientIds: [],
        consumingClientIds: [],
        isWorking: false,
        willQueue: true,
        queuePaused: false,
      })),
      captureControlAuthority: async () => async () => {
        heldAtCheck = true;
      },
      mergeQueuedMessages,
    });

    const result = await service.mergeWorkerQueuedMessages({
      callerLeadSessionId: 'lead-1',
      workerRef: 'worker-1',
      queuedMessageIds: ['q-a', 'q-b'],
      message: '合并后',
    });

    expect(heldAtCheck).toBe(true);
    expect(mergeQueuedMessages).toHaveBeenCalledOnce();
    expect(result.ok).toBe(false);
  });

  it('rejects moves across the stop point but keeps ordering on each side', async () => {
    const moveQueuedMessage = vi.fn(() => 2);
    const { service } = createDeps({
      getSessionQueueSnapshot: vi.fn(async () => ({
        pendingQueue: [
          queuedItem('q-first', leadOrigin),
          heldItem('q-held', leadOrigin),
          queuedItem('q-after', leadOrigin),
          queuedItem('q-last', leadOrigin),
        ],
        steeringClientIds: [],
        consumingClientIds: [],
        isWorking: false,
        willQueue: true,
        queuePaused: false,
      })),
      moveQueuedMessage,
    });
    const move = (queuedMessageId: string, position: number) =>
      service.moveWorkerQueuedMessage({
        callerLeadSessionId: 'lead-1',
        workerRef: 'worker-1',
        queuedMessageId,
        position,
      });

    // position 是移动后的最终下标:[first, held, after, last] 里把 first 移到 1,
    // 落点是 [held, first, after, last] —— first 跑到停点之后,拒绝。
    await expect(move('q-first', 1)).resolves.toMatchObject({
      ok: false,
      errorCode: 'QUEUE_HELD_BOUNDARY',
    });
    // 从停点之后移到停点之前:同样跨侧。
    await expect(move('q-after', 0)).resolves.toMatchObject({
      ok: false,
      errorCode: 'QUEUE_HELD_BOUNDARY',
    });
    expect(moveQueuedMessage).not.toHaveBeenCalled();

    // 停点之后区间内的排序不受影响(在停点后的两条之间互换)。
    await expect(move('q-last', 2)).resolves.toMatchObject({ ok: true });
    // 停点条目自身可以移动。
    await expect(move('q-held', 3)).resolves.toMatchObject({ ok: true, position: 2 });
  });

  it('keeps prefix ordering that does not cross the stop point', async () => {
    const moveQueuedMessage = vi.fn(() => 0);
    const { service } = createDeps({
      getSessionQueueSnapshot: vi.fn(async () => ({
        pendingQueue: [
          queuedItem('q-first', leadOrigin),
          queuedItem('q-second', leadOrigin),
          heldItem('q-held', leadOrigin),
        ],
        steeringClientIds: [],
        consumingClientIds: [],
        isWorking: false,
        willQueue: true,
        queuePaused: false,
      })),
      moveQueuedMessage,
    });

    // [first, second, held] 里把 second 移到 0:仍在停点之前,不跨侧。
    await expect(
      service.moveWorkerQueuedMessage({
        callerLeadSessionId: 'lead-1',
        workerRef: 'worker-1',
        queuedMessageId: 'q-second',
        position: 0,
      }),
    ).resolves.toMatchObject({ ok: true });
    expect(moveQueuedMessage).toHaveBeenCalledOnce();
  });

  it('rejects a move that would cross a stop point set during the authority check', async () => {
    let settled = false;
    const moveQueuedMessage = vi.fn(() => 0);
    const { service } = createDeps({
      // 复核前的快照还没有停点;复核返回时用户已经挂起了 q-second。
      getSessionQueueSnapshot: vi.fn(async () => ({
        pendingQueue: settled
          ? [queuedItem('q-first', leadOrigin), heldItem('q-second', leadOrigin), queuedItem('q-third', leadOrigin)]
          : [queuedItem('q-first', leadOrigin), queuedItem('q-second', leadOrigin), queuedItem('q-third', leadOrigin)],
        steeringClientIds: [],
        consumingClientIds: [],
        isWorking: false,
        willQueue: true,
        queuePaused: false,
      })),
      captureControlAuthority: async () => async () => {
        settled = true;
      },
      moveQueuedMessage,
    });

    await expect(
      service.moveWorkerQueuedMessage({
        callerLeadSessionId: 'lead-1',
        workerRef: 'worker-1',
        queuedMessageId: 'q-third',
        position: 0,
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'QUEUE_HELD_BOUNDARY' });
    expect(moveQueuedMessage).not.toHaveBeenCalled();
  });

  it('marks a queued dispatch receipt when the target queue has a stop point', async () => {
    const { deps, service } = createDeps({
      getWorkerQueueHeld: vi.fn(() => true),
    });
    vi.mocked(deps.dispatchWorkerMessage).mockImplementationOnce(async (params) => ({
      ok: true,
      mode: 'queued',
      clientId: 'q-receipt',
      dispatchOutcome: {
        kind: 'session-dispatch',
        source: params.dispatchMeta.source,
        dispatched: true,
        wakeKind: 'queued',
      },
      targetTitle: 'Worker',
      targetLastUserSendAt: null,
    }));

    const result = await service.sendToWorker({
      callerLeadSessionId: 'lead-1',
      targetSessionId: 'worker-session-1',
      message: '任务',
    });

    expect(result).toMatchObject({ ok: true, wakeKind: 'queued', queueHeld: true });
  });

  it('lets the Lead set a stop point on its own dispatch and release its own queue', async () => {
    let queue: AgentInputQueuedMessage[] = [queuedItem('q-mine', leadOrigin)];
    const holdQueuedMessage = vi.fn(() => {
      queue = [{ ...queue[0]!, held: true }];
    });
    const releaseQueueHold = vi.fn();
    const { service } = createDeps({
      getSessionQueueSnapshot: vi.fn(async () => ({
        pendingQueue: queue,
        steeringClientIds: [],
        consumingClientIds: [],
        isWorking: false,
        willQueue: true,
        queuePaused: false,
        queueHeld: queue.some((entry) => entry.held === true),
      })),
      holdQueuedMessage,
      releaseQueueHold,
    });

    await expect(
      service.holdWorkerQueuedMessage({ callerLeadSessionId: 'lead-1', queuedMessageId: 'q-mine' }),
    ).resolves.toEqual({ ok: true, workerId: null, queuedMessageId: 'q-mine' });
    expect(holdQueuedMessage).toHaveBeenCalledWith('lead-1', 'q-mine', { assertAuthorized: undefined });

    await expect(service.releaseOwnQueueHold({ callerLeadSessionId: 'lead-1' }))
      .resolves.toEqual({ ok: true, released: true });
    expect(releaseQueueHold).toHaveBeenCalledWith('lead-1', { assertAuthorized: undefined });
  });

  it('refuses a stop point on a worker row the Lead did not send', async () => {
    const holdQueuedMessage = vi.fn();
    const { service } = createDeps({
      getSessionQueueSnapshot: vi.fn(async () => ({
        pendingQueue: [queuedItem('q-user')],
        steeringClientIds: [],
        consumingClientIds: [],
        isWorking: false,
        willQueue: true,
        queuePaused: false,
        queueHeld: false,
      })),
      holdQueuedMessage,
    });

    await expect(
      service.holdWorkerQueuedMessage({
        callerLeadSessionId: 'lead-1',
        workerRef: 'worker-1',
        queuedMessageId: 'q-user',
      }),
    ).resolves.toMatchObject({ ok: false, errorCode: 'NOT_LEAD_MESSAGE' });
    expect(holdQueuedMessage).not.toHaveBeenCalled();
  });
});

describe('Orca delivery scope', () => {
  const permission = (mode: string, planEnabled = false) => ({ mode, planEnabled });
  const row = (overrides: Partial<NonNullable<Parameters<typeof evaluateOrcaDeliveryScope>[0]['row']>> = {}) => ({
    status: 'active',
    clearedAt: 100,
    permissionMode: 'bypassPermissions',
    planModeEnabled: false,
    ...overrides,
  });
  const live = (mode: string, planEnabled = false) => ({
    stablePermissionModeState: { mode },
    stablePlanModeState: { enabled: planEnabled },
  });
  const evaluate = (
    overrides: Partial<Parameters<typeof evaluateOrcaDeliveryScope>[0]> = {},
  ) => evaluateOrcaDeliveryScope({
    clearedAtAtCapture: 100,
    persistedAtCapture: permission('bypassPermissions'),
    liveAtCapture: permission('bypassPermissions'),
    row: row(),
    live: live('bypassPermissions'),
    ...overrides,
  });

  it('accepts a rehydrated runtime and a released one', () => {
    // Idle release + rehydrate keeps the same semantics; in-memory generation counters are
    // intentionally not part of the comparison.
    expect(evaluate({ live: live('bypassPermissions') })).toBe('ok');
    expect(evaluate({ live: null })).toBe('ok');
  });

  it('captures the two permission baselines from their own sources', () => {
    expect(captureOrcaDeliveryBaselines({
      row: row({ permissionMode: 'ask' }),
      live: live('bypassPermissions'),
    })).toEqual({
      clearedAtAtCapture: 100,
      persistedAtCapture: { mode: 'ask', planEnabled: false },
      liveAtCapture: { mode: 'bypassPermissions', planEnabled: false },
    });
  });

  it('keeps a resumed runtime mode that the persisted row does not carry', () => {
    // Cold resume can run a mode the row never recorded; releasing the runtime must not turn
    // that into a revocation.
    expect(evaluate({
      row: row({ permissionMode: 'ask' }),
      persistedAtCapture: permission('ask'),
      liveAtCapture: permission('bypassPermissions'),
      live: null,
    })).toBe('ok');
  });

  it('rejects a switch in flight or a changed permission', () => {
    expect(evaluate({
      live: { stablePermissionModeState: null, stablePlanModeState: { enabled: false } },
    })).toBe('permissions-changing');
    expect(evaluate({ live: live('ask') })).toBe('permissions-changed');
    expect(evaluate({ live: live('bypassPermissions', true) })).toBe('permissions-changed');
  });

  it('compares the persisted mode when the runtime is gone', () => {
    expect(evaluate({ live: null, row: row({ permissionMode: 'ask' }) })).toBe('permissions-changed');
    expect(evaluate({ live: null, row: row({ planModeEnabled: true }) })).toBe('permissions-changed');
    expect(evaluate({ live: null, persistedAtCapture: null })).toBe('permissions-changed');
  });

  it('keeps delivering for an archived task', () => {
    // Archived is reversible sidebar storage: it neither ends the team nor revokes the dispatch.
    expect(evaluate({ row: row({ status: 'archived' }) })).toBe('ok');
  });

  it('revokes queued delivery at the durable linked follow-up archive', () => {
    expect(evaluate({ row: row({ status: 'archived', sideChatClosePending: false }) })).toBe('ok');
    expect(evaluate({ row: row({ status: 'archived', sideChatClosePending: true }) })).toBe('task-gone');
  });

  it('rejects a task that was cleared, deleted or removed', () => {
    expect(evaluate({ row: row({ clearedAt: 200 }) })).toBe('task-gone');
    expect(evaluate({ row: row({ status: 'deleted' }) })).toBe('task-gone');
    expect(evaluate({ row: null })).toBe('task-gone');
  });
});

describe('dispatch claim ledger wiring through the production entry', () => {
  // P1（2026-12-06 评审）：记账/扣账此前只有实现没有断言。用例全部从生产入口
  // createOrcaTeamService 走，锁住「成功才记账、失败不记、取消/合并按同键扣」的契约。
  // 账本是模块级全局，本文件前面几百个用例也往 lead-1 记过账，每个用例前先清场。
  beforeEach(() => {
    resetDispatchClaimState();
  });
  afterEach(() => {
    resetDispatchClaimState();
  });

  function queuedEntry(clientId: string): AgentInputQueuedMessage {
    const text = `text-${clientId}`;
    return {
      clientId,
      text,
      persistedContent: text,
      model: 'gpt-5.4',
      effort: 'medium',
      permissionMode: 'bypassPermissions',
      workingDir: '/repo',
      chatMessage: {
        clientId,
        role: 'user',
        content: text,
        createdAt: '2026-07-21T00:00:00.000Z',
      },
      createOpts: {
        agentKind: 'codex',
        workingDir: '/repo',
        model: 'gpt-5.4',
      },
      origin: { kind: 'orca', senderLabel: 'Lead', displayText: text },
    };
  }

  function queueSnapshot(...clientIds: string[]) {
    return {
      pendingQueue: clientIds.map((id) => queuedEntry(id)),
      steeringClientIds: [],
      consumingClientIds: [],
      isWorking: false,
      willQueue: clientIds.length > 0,
      queuePaused: false,
    };
  }

  it('records a claim fact only after a successful dispatch', async () => {
    const { service } = createDeps();
    await service.sendToWorker({
      callerLeadSessionId: 'lead-1', targetSessionId: 'worker-1', message: '继续',
    });
    expect(dispatchFactsForTurn('lead-1', 0)).toEqual([
      expect.objectContaining({
        dispatchId: 'client-1',
        workerId: 'worker-1',
        workerLabel: 'research',
        delivery: 'direct',
      }),
    ]);
  });

  it('records nothing when the vendor dispatch reports failure', async () => {
    const { service } = createDeps({
      dispatchWorkerMessage: vi.fn(async (params): Promise<DispatchWorkerMessageResult> => ({
        ok: false,
        dispatchOutcome: {
          kind: 'host-send',
          accepted: false,
          code: 'DELIVERY_UNKNOWN',
          message: 'delivery unknown',
          source: params.dispatchMeta.source,
          context: params.dispatchMeta.context,
        },
      })),
    });
    await expect(service.sendToWorker({
      callerLeadSessionId: 'lead-1', targetSessionId: 'worker-1', message: '继续',
    })).resolves.toMatchObject({ ok: false });
    expect(dispatchFactsForTurn('lead-1', 0)).toEqual([]);
  });

  it('records nothing when the vendor dispatch throws', async () => {
    const { service } = createDeps({
      dispatchWorkerMessage: vi.fn(async () => {
        throw new Error('vendor socket reset');
      }),
    });
    // 生产入口把 vendor 抛错归一成 ok:false（AGENT_NOT_READY），两形态都不得记账。
    await expect(service.sendToWorker({
      callerLeadSessionId: 'lead-1', targetSessionId: 'worker-1', message: '继续',
    })).resolves.toMatchObject({ ok: false });
    expect(dispatchFactsForTurn('lead-1', 0)).toEqual([]);
  });

  it('drops the queued fact on cancel using the shared dispatch-id/queued-message-id key', async () => {
    const { deps, service } = createDeps({
      getSessionQueueSnapshot: vi.fn(async () => queueSnapshot('qm-1', 'qm-2')),
      dispatchWorkerMessage: vi.fn(async (params): Promise<DispatchWorkerMessageResult> => {
        await params.onAccepted?.();
        return {
          ok: true, mode: 'queued', clientId: 'qm-1',
          dispatchOutcome: {
            kind: 'session-dispatch', source: params.dispatchMeta.source, dispatched: true,
            wakeKind: 'queued',
          },
          targetTitle: 'Worker', targetLastUserSendAt: null,
        };
      }),
    });
    await service.sendToWorker({
      callerLeadSessionId: 'lead-1', targetSessionId: 'worker-1', message: '继续',
    });
    expect(dispatchFactsForTurn('lead-1', 0)).toHaveLength(1);
    await expect(service.cancelWorkerQueuedMessage({
      callerLeadSessionId: 'lead-1', workerRef: 'worker-1', queuedMessageId: 'qm-1',
    })).resolves.toMatchObject({ ok: true, queuedMessageId: 'qm-1' });
    expect(dispatchFactsForTurn('lead-1', 0)).toEqual([]);
  });

  it('drops the merged-away facts but keeps the survivor after a queue merge', async () => {
    const queuedIds = ['qm-1', 'qm-2'];
    const { service } = createDeps({
      getSessionQueueSnapshot: vi.fn(async () => queueSnapshot(...queuedIds)),
      dispatchWorkerMessage: vi.fn(async (params): Promise<DispatchWorkerMessageResult> => {
        const clientId = queuedIds.shift()!;
        await params.onAccepted?.();
        return {
          ok: true, mode: 'queued', clientId,
          dispatchOutcome: {
            kind: 'session-dispatch', source: params.dispatchMeta.source, dispatched: true,
            wakeKind: 'queued',
          },
          targetTitle: 'Worker', targetLastUserSendAt: null,
        };
      }),
    });
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-1', message: 'A' });
    await service.sendToWorker({ callerLeadSessionId: 'lead-1', targetSessionId: 'worker-1', message: 'B' });
    expect(dispatchFactsForTurn('lead-1', 0).map((fact) => fact.dispatchId)).toEqual(['qm-1', 'qm-2']);
    await expect(service.mergeWorkerQueuedMessages({
      callerLeadSessionId: 'lead-1', workerRef: 'worker-1',
      queuedMessageIds: ['qm-1', 'qm-2'], message: 'AB',
    })).resolves.toMatchObject({ ok: true, queuedMessageId: 'qm-1' });
    // 幸存条目（targets[0]=qm-1）继续代表整次合并，被并掉的 qm-2 凭据当场扣掉。
    expect(dispatchFactsForTurn('lead-1', 0).map((fact) => fact.dispatchId)).toEqual(['qm-1']);
  });

  it('forgets the whole ledger when the lead session is torn down (shared lifecycle)', async () => {
    const { service } = createDeps();
    await service.sendToWorker({
      callerLeadSessionId: 'lead-1', targetSessionId: 'worker-1', message: '继续',
    });
    expect(dispatchFactsForTurn('lead-1', 0)).toHaveLength(1);
    // Desktop 在 finalizeClosedSession、Host 在 session:closed 都走这一个入口。
    service.forgetSessionMemoryState('lead-1');
    expect(dispatchFactsForTurn('lead-1', 0)).toEqual([]);
  });
});
