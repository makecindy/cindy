import { admitTaskAction, captureTaskActionGuard } from '../taskActionAuthorization.js';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { PluginTaskError } from '../pluginTaskService.js';
import type { AgentKind } from '@cindy/maker-core';
import { AcceptedCallbackDispatchCancelled, runAcceptedCallback } from '../acceptedCallbackRunner';
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../maker-host/codex-credential-switch.js', () => ({isCredentialModeSwitchBusyError: () => false}));

import {
  createOrcaLifecycleService,
  ORCA_WORKER_READY_MESSAGE,
  type OrcaLifecycleDeps,
} from '../orcaLifecycleService';
import { createOrcaMemberCommands } from '../orcaMemberCommandsCore';
import { orcaWorkerReadyInput, sendDirectTurn } from '../directTurnSend';
import { throwOrcaServiceFailure } from '../orcaServiceFailure';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context';
import type { DispatchWorkerTaskResult } from '../orcaTeamService';
import { applyLeadVendorOptions, createAcpLeadBriefingHandoff } from '../orcaSessionStartOptions';
import type {
  OrcaTeamSnapshot,
  OrcaWorkerCreationResult,
} from '../orcaWorkerCreationService';

function activeTeam(): OrcaTeamSnapshot {
  return { id: 'team-existing', leadSessionId: 'lead-1' };
}

function createdWorker(overrides: Partial<Extract<OrcaWorkerCreationResult, { ok: true }>> = {}): Extract<OrcaWorkerCreationResult, { ok: true }> {
  return {
    ok: true,
    teamId: 'team-1',
    workerId: 'worker-1',
    workerSessionId: 'worker-session-1',
    workingDir: '/repo',
    softLimitExceeded: false,
    resolved: {
      agent: 'codex',
      model: 'gpt-5.5',
      effort: 'medium',
      fastMode: false,
      providerId: null,
      role: 'reviewer',
      label: 'reviewer',
    },
    ...overrides,
  };
}

function createDeps(overrides: Partial<OrcaLifecycleDeps> = {}) {
  const calls: string[] = [];
  const deps: OrcaLifecycleDeps = {
    getActiveTeamByLead: vi.fn(async () => null),
    getTeamByLeadSession: vi.fn(async leadSessionId => ({ id: 'team-1', leadSessionId, status: 'failed' })),
    createActiveTeam: vi.fn(async (leadSessionId) => {
      calls.push(`createActiveTeam:${leadSessionId}`);
      return { id: 'team-1', leadSessionId };
    }),
    isOrphanedTeamInit: vi.fn(async () => false),
    setTeamWorkerPermissionMode: vi.fn(async () => undefined),
    getWorkerPermissionMode: vi.fn(() => 'auto' as const),
    setWorkerPermissionMode: vi.fn((workerPermissionMode) => {
      calls.push(`setWorkerPermissionMode:${workerPermissionMode}`);
    }),
    createWorkerInTeam: vi.fn(async (params) => {
      calls.push(`createWorkerInTeam:${params.teamId}:${params.label}`);
      return createdWorker({
        teamId: params.teamId,
        resolved: {
          agent: params.agent,
          model: params.model ?? 'gpt-5.5',
          effort: params.effort ?? 'medium',
          fastMode: params.fast ?? false,
          providerId: null,
          role: params.role,
          label: params.label,
        },
      });
    }),
    dispatchWorkerTask: vi.fn(async (params) => {
      calls.push(`dispatchWorkerTask:${params.dispatchMeta.context}`);
      return {
        dispatched: true,
        queued: false,
        dispatchOutcome: {
          kind: 'session-dispatch',
          source: params.dispatchMeta.source,
          dispatched: true,
        },
        agentKind: 'codex',
        wakeKind: 'resumed',
        targetTitle: 'Worker',
        targetLastUserSendAt: null,
      } satisfies DispatchWorkerTaskResult;
    }),
    markTeamEnded: vi.fn(async (teamId, status) => {
      calls.push(`markTeamEnded:${teamId}:${status}`);
    }),
    setSessionOrcaRole: vi.fn(async (sessionId, role) => {
      calls.push(`setSessionOrcaRole:${sessionId}:${role ?? 'null'}`);
    }),
    clearKnownNonOrcaSession: vi.fn((sessionId) => {
      calls.push(`clearKnownNonOrcaSession:${sessionId}`);
    }),
    setLeadVendorOptions: vi.fn(async (params) => {
      calls.push(`setLeadVendorOptions:${params.leadSessionId}:${params.workerSessionId}`);
    }),
    clearLeadVendorOptions: vi.fn(async (leadSessionId) => {
      calls.push(`clearLeadVendorOptions:${leadSessionId}`);
    }),
    sendWorkerReadyPlaceholder: vi.fn(async (params) => {
      calls.push(`sendWorkerReadyPlaceholder:${params.entrypoint}:${params.context}`);
    }),
    rollbackCreatedWorker: vi.fn(async ({ workerId, workerSessionId }) => {
      calls.push(`rollbackCreatedWorker:${workerId}:${workerSessionId}`);
      return true;
    }),
    broadcastSessionCreated: vi.fn((sessionId) => {
      calls.push(`broadcastSessionCreated:${sessionId}`);
    }),
    broadcastOrcaWorkerChanged: vi.fn((leadSessionId) => {
      calls.push(`broadcastOrcaWorkerChanged:${leadSessionId}`);
    }),
    ...overrides,
  };
  return {
    calls,
    deps,
    service: createOrcaLifecycleService(deps),
  };
}

it('does not dispatch a first task again when recovering a committed Worker registration', async () => {
  const recovered = createdWorker({ recovered: true, executionDeviceId: 'worker-computer' });
  const { service, deps } = createDeps({
    getActiveTeamByLead: async () => activeTeam(),
    createWorkerInTeam: async () => recovered,
  });
  await expect(service.createWorker({
    leadSessionId: 'lead-1', label: 'reviewer', role: 'reviewer', agent: 'codex',
    executionDeviceId: 'worker-computer', worktree: {}, initialTask: 'Review the changes',
  })).resolves.toEqual(recovered);
  expect(deps.dispatchWorkerTask).not.toHaveBeenCalled();
  expect(deps.sendWorkerReadyPlaceholder).not.toHaveBeenCalled();
});

it.each(['create', 'enable'])('forwards the original creation lease for %s', async action => {
  const check = vi.fn();
  const { deps, service } = createDeps({ getActiveTeamByLead: async () => action === 'create' ? activeTeam() : null });
  const result = action === 'create'
    ? await service.createWorker({ leadSessionId: 'lead-1', label: 'tail', role: 'reviewer', agent: 'codex' }, check)
    : await service.enableTeam({ leadSessionId: 'lead-1', workerAgent: 'codex' }, check);
  expect(result.ok).toBe(true);
  expect(deps.createWorkerInTeam).toHaveBeenCalledWith(expect.objectContaining({ assertLease: check }), expect.any(Function), expect.any(Function));
});

describe('OrcaLifecycleService', () => {
  function leaseScenario(options: { revokeAfterCreate?: boolean } = {}) {
    const lease = { revoked: false };
    const error = new Error('lease revoked');
    const check = () => { if (lease.revoked) throw error; };
    const releaseCreatedSession = vi.fn(async () => undefined);
    const { service, deps } = createDeps();
    vi.mocked(deps.createWorkerInTeam).mockImplementationOnce(async (params, _assertCurrent, onCreated) => {
      onCreated?.(async () => { check(); }, releaseCreatedSession);
      if (options.revokeAfterCreate) lease.revoked = true;
      return createdWorker({ teamId: params.teamId });
    });
    return { lease, error, check, releaseCreatedSession, service, deps };
  }

  it.each(['created', 'placeholder'])('only releases its own session handle when the Worker lease is lost at %s', async stage => {
    const { lease, error, check, releaseCreatedSession, service, deps } = leaseScenario({ revokeAfterCreate: stage === 'created' });
    deps.getActiveTeamByLead = async () => activeTeam();
    if (stage === 'placeholder') {
      vi.mocked(deps.sendWorkerReadyPlaceholder).mockImplementationOnce(async (_params, assertCurrent) => {
        lease.revoked = true;
        await assertCurrent?.();
      });
    }
    await expect(service.createWorker({ leadSessionId: 'lead-1', role: 'reviewer', label: 'reviewer', agent: 'codex' }, check)).rejects.toBe(error);
    expect(releaseCreatedSession).toHaveBeenCalledTimes(1);
    expect(deps.rollbackCreatedWorker).not.toHaveBeenCalled();
    expect(deps.markTeamEnded).not.toHaveBeenCalled();
    expect(deps.broadcastSessionCreated).not.toHaveBeenCalled();
    expect(deps.broadcastOrcaWorkerChanged).not.toHaveBeenCalled();
  });

  it('leaves the shared team and Lead state untouched when the team lease is lost before the ready turn', async () => {
    const { lease, error, check, releaseCreatedSession, service, deps } = leaseScenario();
    vi.mocked(deps.sendWorkerReadyPlaceholder).mockImplementationOnce(async (_params, assertCurrent) => {
      lease.revoked = true;
      await assertCurrent?.();
    });
    await expect(service.enableTeam({ leadSessionId: 'lead-1', workerAgent: 'codex' }, check)).rejects.toBe(error);
    expect(releaseCreatedSession).toHaveBeenCalledTimes(1);
    expect(deps.rollbackCreatedWorker).not.toHaveBeenCalled();
    expect(deps.markTeamEnded).not.toHaveBeenCalled();
    expect(deps.setSessionOrcaRole).not.toHaveBeenCalledWith('lead-1', null);
    expect(deps.clearLeadVendorOptions).not.toHaveBeenCalled();
    expect(deps.broadcastSessionCreated).not.toHaveBeenCalled();
  });

  it('stops team compensation as soon as the lease is lost during the Worker rollback', async () => {
    const { lease, error, check, releaseCreatedSession, service, deps } = leaseScenario();
    vi.mocked(deps.sendWorkerReadyPlaceholder).mockRejectedValueOnce(new Error('ready turn rejected'));
    vi.mocked(deps.rollbackCreatedWorker).mockImplementationOnce(async () => { lease.revoked = true; return true; });
    await expect(service.enableTeam({ leadSessionId: 'lead-1', workerAgent: 'codex' }, check)).rejects.toBe(error);
    expect(deps.rollbackCreatedWorker).toHaveBeenCalledWith(
      { workerId: 'worker-1', workerSessionId: 'worker-session-1', releaseCreatedSession }, check);
    expect(deps.markTeamEnded).not.toHaveBeenCalled();
    expect(deps.setSessionOrcaRole).not.toHaveBeenCalledWith('lead-1', null);
    expect(deps.clearLeadVendorOptions).not.toHaveBeenCalled();
  });

  it('compensates the team under the held lease with the created session handle', async () => {
    const { check, releaseCreatedSession, service, deps } = leaseScenario();
    vi.mocked(deps.sendWorkerReadyPlaceholder).mockRejectedValueOnce(new Error('ready turn rejected'));
    await expect(service.enableTeam({ leadSessionId: 'lead-1', workerAgent: 'codex' }, check))
      .resolves.toMatchObject({ ok: false, errorCode: 'INTERNAL', message: 'ready turn rejected' });
    expect(deps.rollbackCreatedWorker).toHaveBeenCalledWith(
      { workerId: 'worker-1', workerSessionId: 'worker-session-1', releaseCreatedSession }, check);
    expect(releaseCreatedSession).not.toHaveBeenCalled();
    expect(deps.markTeamEnded).toHaveBeenCalledWith('team-1', 'failed');
    expect(deps.setSessionOrcaRole).toHaveBeenLastCalledWith('lead-1', null);
    expect(deps.clearLeadVendorOptions).toHaveBeenCalledWith('lead-1');
  });

  it.each(['create', 'enable'].flatMap(action => ['promotion', 'notice'].map(stage => ({ action, stage }))))(
    'returns the committed $action without publication or rollback when the lease is lost during $stage',
    async ({ action, stage }) => {
      const { lease, check, releaseCreatedSession, service, deps } = leaseScenario();
      if (action === 'create') deps.getActiveTeamByLead = async () => activeTeam();
      deps.promoteSideChatLead = vi.fn(async (_lead, _team, _worker, assertCurrent, assertCommit) => {
        await Promise.resolve();
        await assertCurrent?.();
        if (stage === 'promotion') lease.revoked = true;
        assertCommit?.();
      });
      deps.notifyBotJoinedCollab = vi.fn(async (_info, assertCurrent) => {
        await Promise.resolve();
        lease.revoked = true;
        assertCurrent?.();
      });
      const result = action === 'create'
        ? service.createWorker({ leadSessionId: 'lead-1', role: 'reviewer', label: 'reviewer', agent: 'codex', botId: 'buddy' }, check)
        : service.enableTeam({ leadSessionId: 'lead-1', workerAgent: 'codex', botId: 'buddy' }, check);

      await expect(result).resolves.toMatchObject({ ok: true, workerId: 'worker-1', workerSessionId: 'worker-session-1' });
      expect(deps.promoteSideChatLead).toHaveBeenCalledWith(
        'lead-1', action === 'create' ? 'team-existing' : 'team-1', 'worker-1', expect.any(Function), check);
      expect(deps.notifyBotJoinedCollab).toHaveBeenCalledTimes(stage === 'notice' ? 1 : 0);
      expect(deps.broadcastSessionCreated).not.toHaveBeenCalled();
      expect(deps.broadcastOrcaWorkerChanged).not.toHaveBeenCalled();
      expect(deps.rollbackCreatedWorker).not.toHaveBeenCalled();
      expect(deps.markTeamEnded).not.toHaveBeenCalled();
      expect(releaseCreatedSession).not.toHaveBeenCalled();
    },
  );

  it.each(['archive', 'remove', 'worktree'])('fences local rollback writes after the %s wait', async stage => {
    const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
    const lifecycle = source.indexOf('  const orcaLifecycleService = createOrcaLifecycleService(');
    const start = source.indexOf('    rollbackCreatedWorker:', lifecycle);
    const adapter = source.slice(start, source.indexOf('    broadcastSessionCreated,', start));
    const { lease, error, check } = leaseScenario();
    const write = vi.fn();
    const afterWait = async (target: string, beforeWrite?: () => unknown) => {
      await Promise.resolve();
      if (target === stage) lease.revoked = true;
      await beforeWrite?.();
      write(target);
    };
    const bindings = {
      orcaRemoteWorkers: { rollbackCreatedWorker: async () => false },
      maker: { getSession: () => undefined },
      forgetKnownOrcaWorkerSession: vi.fn(),
      archiveSingleWorkerSession: (_id: string, beforeMutation?: () => Promise<void>) => afterWait('archive', beforeMutation),
      removeWorker: vi.fn(async (_id: string, assertCurrent?: () => void) => {
        await Promise.resolve();
        if (stage === 'remove') lease.revoked = true;
        assertCurrent?.();
      }),
      worktreeManager: { getForSession: () => ({}) },
      discardWorkerWorktree: (_id: string, assertCurrent?: () => void) => afterWait('worktree', assertCurrent),
    };
    const js = ts.transpileModule(
      `return ({${adapter}}).rollbackCreatedWorker;`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
    ).outputText;
    const rollback: OrcaLifecycleDeps['rollbackCreatedWorker'] = new Function(...Object.keys(bindings), js)(...Object.values(bindings));

    await expect(rollback({ workerId: 'worker-1', workerSessionId: 'worker-session-1' }, check)).rejects.toBe(error);
    expect(write.mock.calls).toEqual(stage === 'archive' ? [] : [['archive']]);
    expect(bindings.removeWorker).toHaveBeenCalledTimes(stage === 'archive' ? 0 : 1);
    expect(bindings.forgetKnownOrcaWorkerSession).toHaveBeenCalledTimes(stage === 'worktree' ? 1 : 0);
  });

  it.each([false, true])('publishes a companion entry only after committing the team (failure=%s)', async failure => {
    const notifyBotJoinedCollab = vi.fn(async () => {});
    const { service, deps } = createDeps({ notifyBotJoinedCollab });
    if (failure) vi.mocked(deps.setLeadVendorOptions).mockRejectedValueOnce(new Error('lead setup failed'));
    const result = await service.enableTeam({
      leadSessionId: 'lead-1', workerAgent: 'codex', botId: 'buddy',
      role: 'reviewer', label: 'reviewer', delegateTask: 'Review',
    });
    expect(result.ok).toBe(!failure);
    if (failure) expect(notifyBotJoinedCollab).not.toHaveBeenCalled();
    else expect(notifyBotJoinedCollab).toHaveBeenCalledWith({
      botId: 'buddy', leadSessionId: 'lead-1', workerSessionId: 'worker-session-1',
    });
  });

  it('starts a dormant built-in Lead without a second engine or role lookup', async () => {
    const readUnavailable = vi.fn(async () => { throw new Error('session metadata unavailable'); });
    const handoff = createAcpLeadBriefingHandoff({
      currentOwner: () => 'owner', readActiveTeamId: readUnavailable, readRole: readUnavailable,
    });
    const clearHydrated = vi.fn();
    const { service, deps } = createDeps({
      setLeadVendorOptions: input => applyLeadVendorOptions(handoff, input, undefined, clearHydrated),
    });
    await expect(service.startTeam({ leadSessionId: 'lead-1', admittedLeadAgentKind: 'codex' }))
      .resolves.toMatchObject({ ok: true, teamId: 'team-1' });
    expect(deps.setSessionOrcaRole).toHaveBeenCalledWith('lead-1', 'lead');
    expect(deps.markTeamEnded).not.toHaveBeenCalled();
    expect(readUnavailable).not.toHaveBeenCalled();
    expect(clearHydrated).not.toHaveBeenCalled();
    expect(handoff.hasPending('lead-1')).toBe(false);
  });
  it.each(['create-task', 'create-placeholder', 'enable-task', 'enable-placeholder', 'enable-deferred'].flatMap(action => [true, false].flatMap(revoked => ['source', 'directory'].map(scope => ({ action, revoked, scope }))))) (
    'guards $action $scope at acceptance, revoked=$revoked, and cleans up outside dispatch', async ({ action, revoked, scope }) => {
      let allowed = true, insideSend = false, nativeCalls = 0;
      const promoteSideChatLead = vi.fn(async () => undefined);
      const { deps, service } = createDeps({
        getActiveTeamByLead: async () => action.startsWith('create') ? activeTeam() : null,
        getWorkerPermissionModeOverride: async () => ({ permissionMode: 'auto', assertCurrent: async () => { if (scope === 'source' && !allowed) throw new Error('Revoked'); } }),
        promoteSideChatLead,
      });
      const create = deps.createWorkerInTeam;
      deps.createWorkerInTeam = async (params, assertCurrent, onCreated) => {
        const result = await create(params, assertCurrent);
        onCreated?.(async () => { await assertCurrent?.(); if (scope === 'directory' && !allowed) throw Error('Revoked'); });
        return result;
      };
      deps.dispatchWorkerTask = vi.fn(async (params, assertCurrent): Promise<DispatchWorkerTaskResult> => {
        insideSend = true; allowed = !revoked;
        try {
          try { await assertCurrent?.(); } catch { return { dispatched: false, dispatchOutcome: { kind: 'host-send', code: 'SEND_FAILED', accepted: false, message: 'Revoked', source: 'test', context: 'initial' } }; }
          nativeCalls++;
          return { dispatched: true, dispatchOutcome: { kind: 'session-dispatch', source: params.dispatchMeta.source, dispatched: true }, agentKind: 'codex', wakeKind: 'resumed', targetTitle: 'Worker', targetLastUserSendAt: null };
        } finally { insideSend = false; }
      });
      const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
      const lifecycleFrom = source.indexOf('  const orcaLifecycleService = createOrcaLifecycleService(');
      expect(lifecycleFrom).toBeGreaterThan(-1);
      const dispatchFrom = source.indexOf('    dispatchWorkerTask: (', lifecycleFrom);
      const dispatchAdapter = source.slice(dispatchFrom, source.indexOf('    markTeamEnded,', dispatchFrom));
      const dispatchJs = ts.transpileModule(`return ({${dispatchAdapter}}).dispatchWorkerTask;`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
      deps.dispatchWorkerTask = new Function('orcaTeamService', dispatchJs)({ dispatchWorkerTask: deps.dispatchWorkerTask });
      const from = source.indexOf('    sendWorkerReadyPlaceholder: async (');
      const callback = source.slice(from, source.indexOf('    rollbackCreatedWorker:', from));
      const bindings = { maker: { getSession: () => ({ id: 'worker-session-1', send: async (_message: unknown, opts: { onAccepted?: () => Promise<void> }) => {
        insideSend = true; allowed = !revoked;
        try { await runAcceptedCallback(opts.onAccepted, 'worker-session-1', 'placeholder'); nativeCalls++; return { dispatched: true }; }
        finally { insideSend = false; }
      } }) }, ORCA_WORKER_READY_MESSAGE, orcaWorkerReadyInput, sendDirectTurn, inputCoordinator: undefined, AcceptedCallbackDispatchCancelled, assertDesktopSendDispatched: vi.fn(), log: { info: vi.fn() }, orcaRemoteWorkers: { runtime: { isRemote: () => false } } };
      const js = ts.transpileModule(`return ({${callback}}).sendWorkerReadyPlaceholder;`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
      deps.sendWorkerReadyPlaceholder = new Function(...Object.keys(bindings), js)(...Object.values(bindings));
      deps.rollbackCreatedWorker = vi.fn(async () => { expect(insideSend).toBe(false); return true; });
      const result = action.startsWith('create')
        ? await service.createWorker({ leadSessionId: 'lead-1', agent: 'codex', role: 'reviewer', label: 'reviewer', ...(action.endsWith('task') ? { initialTask: 'Evaluate' } : {}) })
        : await service.enableTeam({ leadSessionId: 'lead-1', workerAgent: 'codex', ...(action === 'enable-task' || action === 'enable-deferred' ? { delegateTask: 'Evaluate' } : {}), deferDelegateTask: action === 'enable-deferred' });
      expect(result.ok).toBe(!revoked);
      expect(nativeCalls).toBe(revoked ? 0 : 1);
      expect(promoteSideChatLead).toHaveBeenCalledTimes(revoked ? 0 : 1);
      expect(deps.rollbackCreatedWorker).toHaveBeenCalledTimes(revoked ? 1 : 0);
      expect(deps.markTeamEnded).toHaveBeenCalledTimes(revoked && action.startsWith('enable') ? 1 : 0);
    },
  );

  it.each((['createWorker', 'enableTeam'] as const).flatMap(action => ['source', 'directory'].map(scope => ({ action, scope }))))(
    'keeps the Worker when queued $scope acceptance rejects before $action returns', async ({ action, scope }) => {
      let allowed = true;
      const { deps, service } = createDeps({
        getActiveTeamByLead: async () => action === 'createWorker' ? activeTeam() : null,
        getWorkerPermissionModeOverride: async () => ({
          permissionMode: 'auto',
          assertCurrent: async () => { if (scope === 'source' && !allowed) throw new Error('Revoked'); },
        }),
        dispatchWorkerTask: vi.fn(async (_params, assertCurrent): Promise<DispatchWorkerTaskResult> => {
          allowed = false;
          await expect(assertCurrent!()).rejects.toThrow('Revoked');
          return {
            dispatched: false,
            queued: true,
            dispatchOutcome: { kind: 'session-dispatch', dispatched: true, source: 'test', wakeKind: 'queued' },
            agentKind: 'codex',
            wakeKind: 'queued',
            targetTitle: 'Worker',
            targetLastUserSendAt: null,
            queuedMessageId: 'queued-1',
          };
        }),
      });
      const create = deps.createWorkerInTeam;
      deps.createWorkerInTeam = async (params, assertCurrent, onCreated) => {
        const result = await create(params, assertCurrent);
        onCreated?.(async () => { await assertCurrent?.(); if (scope === 'directory' && !allowed) throw Error('Revoked'); });
        return result;
      };
      const result = action === 'createWorker'
        ? await service.createWorker({ leadSessionId: 'lead-1', agent: 'codex', role: 'reviewer', label: 'reviewer', initialTask: 'Evaluate' })
        : await service.enableTeam({ leadSessionId: 'lead-1', workerAgent: 'codex', delegateTask: 'Evaluate' });
      expect(result).toMatchObject({ ok: true, dispatched: false, dispatchOutcome: { wakeKind: 'queued' } });
      expect(deps.rollbackCreatedWorker).not.toHaveBeenCalled();
      expect(deps.markTeamEnded).not.toHaveBeenCalled();
    },
  );

  it('starts a team without creating a worker and refreshes lead state', async () => {
    const { calls, service } = createDeps();

    await expect(service.startTeam({ leadSessionId: 'lead-1' })).resolves.toEqual({
      ok: true,
      teamId: 'team-1',
      workerPermissionMode: 'auto',
    });

    expect(calls).toEqual([
      'createActiveTeam:lead-1',
      'setSessionOrcaRole:lead-1:lead',
      'clearKnownNonOrcaSession:lead-1',
      'setLeadVendorOptions:lead-1:undefined',
    ]);
  });

  it('reuses an existing team and refreshes lead state for MCP start_team', async () => {
    const { calls, service } = createDeps({
      getActiveTeamByLead: vi.fn(async () => activeTeam()),
    });

    await expect(service.startTeam({ leadSessionId: 'lead-1' })).resolves.toEqual({
      ok: true,
      teamId: 'team-existing',
      workerPermissionMode: 'auto',
      reused: true,
    });

    expect(calls).toEqual([
      'setSessionOrcaRole:lead-1:lead',
      'clearKnownNonOrcaSession:lead-1',
      'setLeadVendorOptions:lead-1:undefined',
    ]);
  });

  it('persists an explicit Full access Worker creation preference when start_team creates the team', async () => {
    const { deps, service } = createDeps();

    await expect(
      service.startTeam({
        leadSessionId: 'lead-1',
        workerPermissionMode: 'bypassPermissions',
      }),
    ).resolves.toEqual({
      ok: true,
      teamId: 'team-1',
      workerPermissionMode: 'bypassPermissions',
    });

    expect(deps.createActiveTeam).toHaveBeenCalledWith('lead-1');
    expect(deps.setWorkerPermissionMode).toHaveBeenCalledWith('bypassPermissions');
  });

  it('switches the shared Worker creation preference when start_team explicitly specifies it', async () => {
    const { calls, deps, service } = createDeps({
      getActiveTeamByLead: vi.fn(async () => activeTeam()),
    });

    await expect(
      service.startTeam({
        leadSessionId: 'lead-1',
        workerPermissionMode: 'bypassPermissions',
      }),
    ).resolves.toMatchObject({
      ok: true,
      teamId: 'team-existing',
      workerPermissionMode: 'bypassPermissions',
      reused: true,
    });

    expect(deps.setWorkerPermissionMode).toHaveBeenCalledWith('bypassPermissions');
    expect(calls).toContain('setWorkerPermissionMode:bypassPermissions');
  });

  it('uses the saved Full access preference when start_team omits the mode', async () => {
    const { deps, service } = createDeps({
      getActiveTeamByLead: vi.fn(async () => activeTeam()),
      getWorkerPermissionMode: vi.fn(() => 'bypassPermissions' as const),
    });

    await expect(service.startTeam({ leadSessionId: 'lead-1' })).resolves.toMatchObject({
      ok: true,
      teamId: 'team-existing',
      workerPermissionMode: 'bypassPermissions',
      reused: true,
    });
    expect(deps.setWorkerPermissionMode).not.toHaveBeenCalled();
  });

  it('fails a newly created team when start_team lead activation fails', async () => {
    const { calls, service } = createDeps({
      setSessionOrcaRole: vi.fn(async (sessionId, role) => {
        calls.push(`setSessionOrcaRole:${sessionId}:${role ?? 'null'}`);
        if (role === 'lead') throw new Error('lead role failed');
      }),
    });

    await expect(service.startTeam({ leadSessionId: 'lead-1' })).resolves.toEqual({
      ok: false,
      errorCode: 'INTERNAL',
      message: 'lead role failed',
    });

    expect(calls).toEqual([
      'createActiveTeam:lead-1',
      'setSessionOrcaRole:lead-1:lead',
      'markTeamEnded:team-1:failed',
      'setSessionOrcaRole:lead-1:null',
      'clearLeadVendorOptions:lead-1',
    ]);
  });

  it('fails a newly created team when start_team live lead refresh fails', async () => {
    const { calls, service } = createDeps({
      setLeadVendorOptions: vi.fn(async (params) => {
        calls.push(`setLeadVendorOptions:${params.leadSessionId}:${params.workerSessionId}`);
        throw new Error('vendor refresh failed');
      }),
    });

    await expect(service.startTeam({ leadSessionId: 'lead-1' })).resolves.toEqual({
      ok: false,
      errorCode: 'INTERNAL',
      message: 'vendor refresh failed',
    });

    expect(calls).toEqual([
      'createActiveTeam:lead-1',
      'setSessionOrcaRole:lead-1:lead',
      'clearKnownNonOrcaSession:lead-1',
      'setLeadVendorOptions:lead-1:undefined',
      'markTeamEnded:team-1:failed',
      'setSessionOrcaRole:lead-1:null',
      'clearLeadVendorOptions:lead-1',
    ]);
  });

  it('requires an active team before creating a worker', async () => {
    const { deps, service } = createDeps();

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex' as AgentKind,
        label: 'reviewer',
      }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'NOT_FOUND',
      message: 'no active team for this lead',
    });

    expect(deps.createWorkerInTeam).not.toHaveBeenCalled();
  });

  it('creates a worker in an existing team and dispatches the initial task before broadcasting', async () => {
    const { calls, deps, service } = createDeps({
      getActiveTeamByLead: vi.fn(async () => activeTeam()),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex' as AgentKind,
        label: 'reviewer',
        initialTask: 'review PR',
        workingDir: '/remote/explicit-project',
      }),
    ).resolves.toMatchObject({
      ok: true,
      workerId: 'worker-1',
      workerSessionId: 'worker-session-1',
      dispatched: true,
    });

    expect(deps.createActiveTeam).not.toHaveBeenCalled();
    expect(deps.createWorkerInTeam).toHaveBeenCalledWith(expect.objectContaining({ workingDir: '/remote/explicit-project' }), undefined, expect.any(Function));
    expect(calls).toEqual([
      'createWorkerInTeam:team-existing:reviewer',
      'dispatchWorkerTask:create_worker/worker-session-1/initial_task',
      'broadcastSessionCreated:worker-session-1',
      'broadcastOrcaWorkerChanged:lead-1',
    ]);
  });

  it.each(['missing', 'failed'])('does not change the ordinary preference when team lookup is %s', async outcome => {
    const { deps, service } = createDeps({
      getWorkerPermissionModeOverride: async () => ({ assertCurrent: async () => undefined }),
      getActiveTeamByLead: async () => { if (outcome === 'failed') throw new Error('storage'); return null; },
    });
    const result = await service.createWorker({ leadSessionId: 'lead-1', agent: 'codex', role: 'eval', label: 'sample', workerPermissionMode: 'bypassPermissions' }).catch(() => ({ ok: false }));
    expect(result.ok).toBe(false);
    expect(deps.setWorkerPermissionMode).not.toHaveBeenCalled();
    expect(deps.createWorkerInTeam).not.toHaveBeenCalled();
  });

  it('uses the saved Worker creation preference for later create_worker calls', async () => {
    const { deps, service } = createDeps({
      getActiveTeamByLead: vi.fn(async () => activeTeam()),
      getWorkerPermissionMode: vi.fn(() => 'bypassPermissions' as const),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex' as AgentKind,
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({ ok: true });

    expect(deps.createWorkerInTeam).toHaveBeenCalledWith(
      expect.objectContaining({ workerPermissionMode: 'bypassPermissions' }),
      undefined, expect.any(Function));
  });

  it('finishes twelve slow creations after MCP timeout and retries only a confirmed first-task rejection', async () => {
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const { createOrcaMcpServer, createWorkerBatchStore } = await import('../../../../../../packages/lizi-mcps/src/orca/index.js');
    const { deps, service } = createDeps({ getActiveTeamByLead: async () => activeTeam() });
    const labels = Array.from({ length: 12 }, (_, index) => `worker-${index}`);
    vi.useFakeTimers();
    const admission: string[] = [];
    deps.createWorkerInTeam = async params => {
      admission.push(params.label);
      await new Promise(resolve => setTimeout(resolve, 20_000));
      return createdWorker({ workerId: params.label, workerSessionId: params.label });
    };
    const deliver = deps.dispatchWorkerTask;
    const attempts = new Map<string, number>();
    deps.dispatchWorkerTask = async (params, guard) => {
      const id = params.targetSessionId;
      const count = (attempts.get(id) ?? 0) + 1;
      attempts.set(id, count);
      expect(params.message).toBe(`task for ${id}`);
      if (id === labels[3]) throw new Error('response channel closed');
      if ((id === labels[0] && count === 1) || id === labels[2]) {
        return { dispatched: false, dispatchOutcome: { ...params.dispatchMeta,
          kind: 'host-send', accepted: false, code: id === labels[2] ? 'DELIVERY_UNKNOWN' : 'HOST_NOT_READY', message: 'fixture' } };
      }
      if (id === labels[1]) {
        return { dispatched: false, queued: true, queuedMessageId: 'queued-first', agentKind: 'codex',
          wakeKind: 'queued', targetTitle: null, targetLastUserSendAt: null,
          dispatchOutcome: { source: params.dispatchMeta.source, kind: 'session-dispatch', dispatched: true, wakeKind: 'queued' } };
      }
      return deliver(params, guard);
    };
    const owner = {};
    let currentOwner = owner;
    const getWorkerBatchStore = createWorkerBatchStore(() => currentOwner);
    async function connect(lead: string, agentKind: 'codex' | 'claude-code' | 'pi', loseToolReply = false) {
      const host = { getWorkerBatchStore, createWorker: service.createWorker.bind(service), listWorkers: async () => ({ ok: true, workers: [] }) };
      const server = createOrcaMcpServer(host as unknown as Parameters<typeof createOrcaMcpServer>[0],
        { sessionId: lead, agentKind, workingDir: '/fixture' });
      const client = new Client({ name: 'fixture', version: '1' });
      const [left, right] = InMemoryTransport.createLinkedPair();
      await Promise.all([server.connect(left), client.connect(right)]);
      if (loseToolReply) {
        const send = left.send.bind(left);
        left.send = async (...args) => {
          const [message] = args;
          if ('result' in message && 'content' in message.result) return;
          await send(...args);
        };
      }
      return client;
    }
    const client = await connect('lead-1', 'codex', true);
    const inspector = await connect('lead-1', 'claude-code');
    const finalReader = await connect('lead-1', 'pi');
    const other = await connect('other-lead', 'claude-code');
    const list = async (connection: typeof client) => {
      const reply = await connection.callTool({ name: 'list_workers', arguments: {} });
      return JSON.parse((reply.content as { text: string }[])[0]!.text).creation_batches;
    };
    try {
      const call = client.callTool({ name: 'create_workers', arguments: {
        workers: labels.map(label => ({ role: 'developer', agent: 'codex', label, initial_task: `task for ${label}` })),
      } }, undefined, { timeout: 180_000 });
      const lost = expect(call).rejects.toThrow(/timed out/i);
      await vi.advanceTimersByTimeAsync(180_000);
      await lost;
      await client.close();
      expect(await list(other)).toBeUndefined();
      currentOwner = {};
      expect(await list(inspector)).toBeUndefined();
      currentOwner = owner;
      expect((await list(inspector))[0].results.slice(9)).toMatchObject([
        { status: 'creating' }, { status: 'pending' }, { status: 'pending' },
      ]);
      await vi.advanceTimersByTimeAsync(60_000);
      expect((await list(finalReader))[0]).toMatchObject({ status: 'completed', success_count: 12,
        results: labels.map((label, i) => ({ label, status: 'created', worker_id: label,
          initial_task_state: i === 1 ? 'queued' : (i === 2 || i === 3) ? 'unknown' : 'delivered' })) });
      expect(admission).toEqual(labels);
      expect(labels.map(id => attempts.get(id))).toEqual([2, ...Array(11).fill(1)]);
    } finally {
      vi.useRealTimers();
      await Promise.all([client.close(), inspector.close(), finalReader.close(), other.close()]);
    }
  });

  it('keeps a created worker when initial task dispatch throws before vendor dispatch', async () => {
    const { calls, service } = createDeps({
      getActiveTeamByLead: vi.fn(async () => activeTeam()),
      dispatchWorkerTask: vi.fn(async (params) => {
        calls.push(`dispatchWorkerTask:${params.dispatchMeta.context}`);
        throw new Error('dispatch failed');
      }),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex' as AgentKind,
        label: 'reviewer',
        initialTask: 'review PR',
      }),
    ).resolves.toMatchObject({
      ok: true,
      workerId: 'worker-1',
      workerSessionId: 'worker-session-1',
      dispatched: false,
      dispatchOutcome: {
        kind: 'host-send',
        accepted: false,
        code: 'SEND_FAILED',
        source: 'maker-ipc/collab',
        context: 'create_worker/worker-session-1/initial_task',
      },
    });

    expect(calls).toEqual([
      'createWorkerInTeam:team-existing:reviewer',
      'dispatchWorkerTask:create_worker/worker-session-1/initial_task',
      'broadcastSessionCreated:worker-session-1',
      'broadcastOrcaWorkerChanged:lead-1',
    ]);
  });

  it('sends the shared ready placeholder when create_worker has no initial task', async () => {
    const { calls, deps, service } = createDeps({
      getActiveTeamByLead: vi.fn(async () => activeTeam()),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex' as AgentKind,
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({
      ok: true,
      workerId: 'worker-1',
      workerSessionId: 'worker-session-1',
    });

    expect(deps.dispatchWorkerTask).not.toHaveBeenCalled();
    expect(deps.sendWorkerReadyPlaceholder).toHaveBeenCalledWith({
      workerSessionId: 'worker-session-1',
      agentKind: 'codex',
      entrypoint: 'create_worker',
      context: 'create_worker/worker-session-1/worker-ready-placeholder',
    }, undefined);
    expect(ORCA_WORKER_READY_MESSAGE).toBe(
      '[系统] Orca Worker 已就绪，当前没有待执行任务。不要调用任何工具来等待、观察或轮询 Lead。只回复一句简短确认并立即结束本轮；Lead 后续会主动发送任务。',
    );
    expect(calls).toEqual([
      'createWorkerInTeam:team-existing:reviewer',
      'sendWorkerReadyPlaceholder:create_worker:create_worker/worker-session-1/worker-ready-placeholder',
      'broadcastSessionCreated:worker-session-1',
      'broadcastOrcaWorkerChanged:lead-1',
    ]);
  });

  it('treats blank create_worker initial task as empty and does not dispatch whitespace', async () => {
    const { deps, service } = createDeps({
      getActiveTeamByLead: vi.fn(async () => activeTeam()),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex' as AgentKind,
        label: 'reviewer',
        initialTask: '   ',
      }),
    ).resolves.toMatchObject({
      ok: true,
      workerId: 'worker-1',
    });

    expect(deps.dispatchWorkerTask).not.toHaveBeenCalled();
    expect(deps.sendWorkerReadyPlaceholder).toHaveBeenCalledWith({
      workerSessionId: 'worker-session-1',
      agentKind: 'codex',
      entrypoint: 'create_worker',
      context: 'create_worker/worker-session-1/worker-ready-placeholder',
    }, undefined);
  });

  it('rolls back create_worker when the ready placeholder is not accepted', async () => {
    const { calls, service } = createDeps({
      getActiveTeamByLead: vi.fn(async () => activeTeam()),
      sendWorkerReadyPlaceholder: vi.fn(async (params) => {
        calls.push(`sendWorkerReadyPlaceholder:${params.entrypoint}:${params.context}`);
        throw new Error('ready placeholder cancelled');
      }),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex' as AgentKind,
        label: 'reviewer',
      }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'INTERNAL',
      message: 'ready placeholder cancelled',
    });

    expect(calls).toEqual([
      'createWorkerInTeam:team-existing:reviewer',
      'sendWorkerReadyPlaceholder:create_worker:create_worker/worker-session-1/worker-ready-placeholder',
      'rollbackCreatedWorker:worker-1:worker-session-1',
    ]);
  });

  it('rolls back create_worker when the ready placeholder start fails', async () => {
    const { calls, service } = createDeps({
      getActiveTeamByLead: vi.fn(async () => activeTeam()),
      sendWorkerReadyPlaceholder: vi.fn(async (params) => {
        calls.push(`sendWorkerReadyPlaceholder:${params.entrypoint}:${params.context}`);
        throw new Error('ready placeholder start failed');
      }),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex' as AgentKind,
        label: 'reviewer',
      }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'INTERNAL',
      message: 'ready placeholder start failed',
    });

    expect(calls).toEqual([
      'createWorkerInTeam:team-existing:reviewer',
      'sendWorkerReadyPlaceholder:create_worker:create_worker/worker-session-1/worker-ready-placeholder',
      'rollbackCreatedWorker:worker-1:worker-session-1',
    ]);
  });

  it('keeps an explicit create_worker initial task unchanged instead of replacing it with the ready placeholder', async () => {
    const { deps, service } = createDeps({
      getActiveTeamByLead: vi.fn(async () => activeTeam()),
    });

    await expect(
      service.createWorker({
        leadSessionId: 'lead-1',
        role: 'reviewer',
        agent: 'codex' as AgentKind,
        label: 'reviewer',
        initialTask: '  review PR  ',
      }),
    ).resolves.toMatchObject({
      ok: true,
      dispatched: true,
    });

    expect(deps.sendWorkerReadyPlaceholder).not.toHaveBeenCalled();
    expect(deps.dispatchWorkerTask).toHaveBeenCalledWith(expect.objectContaining({
      message: '  review PR  ',
      dispatchMeta: expect.objectContaining({
        context: 'create_worker/worker-session-1/initial_task',
      }),
    }), undefined);
  });

  it('enables a team through the same worker creation boundary and sends the ready placeholder when no delegate task exists', async () => {
    const { calls, service } = createDeps();

    await expect(
      service.enableTeam({
        leadSessionId: 'lead-1',
        workerAgent: 'codex',
        role: 'reviewer',
        label: 'reviewer',
      }),
    ).resolves.toMatchObject({
      teamId: 'team-1',
      workerId: 'worker-1',
      workerSessionId: 'worker-session-1',
      dispatched: false,
    });

    expect(calls).toEqual([
      'createActiveTeam:lead-1',
      'createWorkerInTeam:team-1:reviewer',
      'setSessionOrcaRole:lead-1:lead',
      'clearKnownNonOrcaSession:lead-1',
      'setLeadVendorOptions:lead-1:worker-session-1',
      'sendWorkerReadyPlaceholder:enable_collab_mode:enable_collab_mode/worker-session-1/worker-ready-placeholder',
      'broadcastSessionCreated:worker-session-1',
      'broadcastOrcaWorkerChanged:lead-1',
    ]);
  });

  it('keeps the route task effort separate from fallback effort through Desktop enable', async () => {
    const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
    const start = source.indexOf('async function enableOrcaInternal(');
    const adapter = source.slice(start, source.indexOf('async function assertLeadCollabProjectEnabled(', start));
    const js = ts.transpileModule(`${adapter}\nreturn enableOrcaInternal;`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const bind = new Function('orcaLifecycleService', 'assertLeadCollabProjectEnabled', 'log', js);

    for (const [modelGroup, routeTaskEffort] of [
      ['coding', 'low'], ['coding', null], ['coding', undefined], ['coding', 'future-tier'], [undefined, 'low'],
    ] as const) {
      const { service, deps } = createDeps();
      const commands = createOrcaMemberCommands({
        projectOptions: async () => ({ fields: {}, remember: vi.fn() }),
        enableOrca: bind(service, async () => 'pi', { info: vi.fn() }),
        assertLead: vi.fn(), disableOrca: vi.fn(), createWorker: service.createWorker,
        sendToWorker: vi.fn(), captureAuthority: vi.fn(), waitForLeadHistory: vi.fn(), runAssignmentOnce: vi.fn(),
      });
      await commands.enable({}, 'lead-1', {
        workerAgent: 'pi', model: 'fallback', providerId: 'custom', effort: 'high', modelGroup, routeTaskEffort,
      });
      expect(deps.createWorkerInTeam).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
        model: 'fallback', effort: 'high', modelGroup, routeTaskEffort: modelGroup ? routeTaskEffort : undefined,
      }), undefined, expect.any(Function));
    }
  });

  it('forwards the first Worker project and worktree to the same creation boundary', async () => {
    const { deps, service } = createDeps();
    const fields = { workingDir: '/project', worktree: { sourceBranch: 'feature' } };
    await expect(service.enableTeam({ leadSessionId: 'lead-1', workerAgent: 'codex', ...fields })).resolves.toMatchObject({ ok: true });
    expect(deps.createWorkerInTeam).toHaveBeenCalledWith(expect.objectContaining(fields), undefined, expect.any(Function));
  });

  it('uses and saves the explicitly selected preference for the first UI-created Worker', async () => {
    const { deps, service } = createDeps();

    await expect(
      service.enableTeam({
        leadSessionId: 'lead-1',
        workerAgent: 'codex',
        role: 'reviewer',
        label: 'reviewer',
        workerPermissionMode: 'bypassPermissions',
      }),
    ).resolves.toMatchObject({
      ok: true,
      workerPermissionMode: 'bypassPermissions',
    });

    expect(deps.createActiveTeam).toHaveBeenCalledWith('lead-1');
    expect(deps.setWorkerPermissionMode).toHaveBeenCalledWith('bypassPermissions');
    expect(deps.createWorkerInTeam).toHaveBeenCalledWith(
      expect.objectContaining({ workerPermissionMode: 'bypassPermissions' }),
      undefined, expect.any(Function));
  });

  it('uses the worker role slug as the default label when enabling a team', async () => {
    const { calls, service } = createDeps();

    await expect(
      service.enableTeam({
        leadSessionId: 'lead-1',
        workerAgent: 'codex',
        role: 'Code Review',
      }),
    ).resolves.toMatchObject({
      ok: true,
      workerId: 'worker-1',
      dispatched: false,
      uiAssignmentSnapshotBeforeMs: expect.any(Number),
    });

    expect(calls).toEqual([
      'createActiveTeam:lead-1',
      'createWorkerInTeam:team-1:code-review',
      'setSessionOrcaRole:lead-1:lead',
      'clearKnownNonOrcaSession:lead-1',
      'setLeadVendorOptions:lead-1:worker-session-1',
      'sendWorkerReadyPlaceholder:enable_collab_mode:enable_collab_mode/worker-session-1/worker-ready-placeholder',
      'broadcastSessionCreated:worker-session-1',
      'broadcastOrcaWorkerChanged:lead-1',
    ]);
  });

  it('passes the explicit independent dialogue intent through the first Worker lifecycle', async () => {
    const { deps, service } = createDeps();
    await expect(service.enableTeam({
      leadSessionId: 'lead-1', workerAgent: 'codex', role: 'reader', workerDialogue: true,
    })).resolves.toMatchObject({ ok: true });
    expect(deps.createWorkerInTeam).toHaveBeenCalledWith(expect.objectContaining({ workerDialogue: true }), undefined, expect.any(Function));
    expect(vi.mocked(deps.createWorkerInTeam).mock.calls[0]![0]).not.toHaveProperty('workingDir');
  });

  it('places the first worker on another computer and sends its task as plain text', async () => {
    const { deps, service } = createDeps();
    const create = vi.mocked(deps.createWorkerInTeam);
    const base = create.getMockImplementation()!;
    create.mockImplementation(async (params, ...rest) => {
      const created = await base(params, ...rest);
      return created.ok ? { ...created, executionDeviceId: params.executionDeviceId } : created;
    });

    await expect(
      service.enableTeam({
        leadSessionId: 'lead-1',
        workerAgent: 'codex',
        role: 'reader',
        delegateTask: '读取 notes.txt 第二行',
        executionDeviceId: 'mac-mini',
        workingDir: '/Users/demo/Interviews',
      }),
    ).resolves.toMatchObject({ ok: true, dispatched: true });

    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ executionDeviceId: 'mac-mini', workingDir: '/Users/demo/Interviews' }),
      undefined,
      expect.any(Function),
    );
    expect(vi.mocked(deps.dispatchWorkerTask).mock.calls[0]?.[0].message).toBe('读取 notes.txt 第二行');
  });

  it('keeps the worker role slug as the default label when a delegate task exists', async () => {
    const { calls, deps, service } = createDeps();

    await expect(
      service.enableTeam({
        leadSessionId: 'lead-1',
        workerAgent: 'codex',
        role: 'Code Review',
        delegateTask: 'Review PR #42 now',
      }),
    ).resolves.toMatchObject({
      ok: true,
      workerId: 'worker-1',
      dispatched: true,
    });

    expect(calls).toEqual([
      'createActiveTeam:lead-1',
      'createWorkerInTeam:team-1:code-review',
      'setSessionOrcaRole:lead-1:lead',
      'clearKnownNonOrcaSession:lead-1',
      'setLeadVendorOptions:lead-1:worker-session-1',
      'dispatchWorkerTask:enable_collab_mode/worker-session-1/delegate_task',
      'broadcastSessionCreated:worker-session-1',
      'broadcastOrcaWorkerChanged:lead-1',
    ]);
    expect(deps.dispatchWorkerTask).toHaveBeenCalledWith(
      expect.objectContaining({
        message: expect.stringContaining('[Orca UI Assignment]'),
        dispatchMeta: expect.objectContaining({
          context: 'enable_collab_mode/worker-session-1/delegate_task',
        }),
      }),
      undefined,
    );
    const dispatchedMessage = vi.mocked(deps.dispatchWorkerTask).mock.calls[0]?.[0].message;
    expect(dispatchedMessage).toContain('Task:\nReview PR #42 now');
    expect(dispatchedMessage).toContain('Lead session id: "lead-1"');
    expect(dispatchedMessage).toContain('orca_worker_bridge.read_lead_history');
    expect(dispatchedMessage).toContain('If the task is self-contained, proceed directly');
    expect(dispatchedMessage).toContain('order="desc", limit=8');
    expect(dispatchedMessage).toContain('only while the context you need is missing');
    expect(dispatchedMessage).toContain(
      "do not assume the process cwd is the Lead's active worktree",
    );
  });

  it('initializes a deferred-task Worker with the ready placeholder without dispatching the task', async () => {
    const { calls, deps, service } = createDeps();

    await expect(
      service.enableTeam({
        leadSessionId: 'lead-1',
        workerAgent: 'codex',
        role: 'Code Review',
        delegateTask: 'Review the attached spec',
        deferDelegateTask: true,
      }),
    ).resolves.toMatchObject({
      ok: true,
      workerId: 'worker-1',
      dispatched: false,
    });

    expect(calls).toEqual([
      'createActiveTeam:lead-1',
      'createWorkerInTeam:team-1:code-review',
      'setSessionOrcaRole:lead-1:lead',
      'clearKnownNonOrcaSession:lead-1',
      'setLeadVendorOptions:lead-1:worker-session-1',
      'sendWorkerReadyPlaceholder:enable_collab_mode:enable_collab_mode/worker-session-1/worker-ready-placeholder',
      'broadcastSessionCreated:worker-session-1',
      'broadcastOrcaWorkerChanged:lead-1',
    ]);
    expect(deps.dispatchWorkerTask).not.toHaveBeenCalled();
    expect(deps.sendWorkerReadyPlaceholder).toHaveBeenCalledOnce();
  });

  it('falls back to worker when the worker role cannot produce a label slug', async () => {
    const { calls, service } = createDeps();

    await expect(
      service.enableTeam({
        leadSessionId: 'lead-1',
        workerAgent: 'codex',
        role: '评审',
      }),
    ).resolves.toMatchObject({
      ok: true,
      workerId: 'worker-1',
      dispatched: false,
    });

    expect(calls).toEqual([
      'createActiveTeam:lead-1',
      'createWorkerInTeam:team-1:worker',
      'setSessionOrcaRole:lead-1:lead',
      'clearKnownNonOrcaSession:lead-1',
      'setLeadVendorOptions:lead-1:worker-session-1',
      'sendWorkerReadyPlaceholder:enable_collab_mode:enable_collab_mode/worker-session-1/worker-ready-placeholder',
      'broadcastSessionCreated:worker-session-1',
      'broadcastOrcaWorkerChanged:lead-1',
    ]);
  });

  it('rejects invalid explicit worker labels before creating an enabled team', async () => {
    const { deps, service } = createDeps();

    await expect(
      service.enableTeam({
        leadSessionId: 'lead-1',
        workerAgent: 'codex',
        role: 'reviewer',
        label: 'bad label',
      }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'INVALID_PARAMS',
      message: 'label may only contain letters, numbers, hyphens and underscores',
    });

    expect(deps.createActiveTeam).not.toHaveBeenCalled();
    expect(deps.createWorkerInTeam).not.toHaveBeenCalled();
  });

  it('rolls back a created worker when enable_collab_mode live lead refresh fails', async () => {
    const { calls, service } = createDeps({
      setLeadVendorOptions: vi.fn(async (params) => {
        calls.push(`setLeadVendorOptions:${params.leadSessionId}:${params.workerSessionId}`);
        throw new Error('vendor refresh failed');
      }),
    });

    await expect(
      service.enableTeam({
        leadSessionId: 'lead-1',
        workerAgent: 'codex',
        role: 'reviewer',
        label: 'reviewer',
      }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'INTERNAL',
      message: 'vendor refresh failed',
    });

    expect(calls).toEqual([
      'createActiveTeam:lead-1',
      'createWorkerInTeam:team-1:reviewer',
      'setSessionOrcaRole:lead-1:lead',
      'clearKnownNonOrcaSession:lead-1',
      'setLeadVendorOptions:lead-1:worker-session-1',
      'rollbackCreatedWorker:worker-1:worker-session-1',
      'markTeamEnded:team-1:failed',
      'setSessionOrcaRole:lead-1:null',
    ]);
  });

  it.each(['confirmed', 'worker', 'release', 'team', 'role', 'options', 'replacement', 'active', 'other lead', 'missing', 'lookup', 'authority'] as const)(
    'only reports a confirmed first Worker rollback to the local enable caller (%s)', async stage => {
      const error = new Error('ready failed');
      const { service, deps } = createDeps();
      vi.mocked(deps.sendWorkerReadyPlaceholder).mockRejectedValueOnce(error);
      if (stage === 'worker') vi.mocked(deps.rollbackCreatedWorker).mockRejectedValueOnce(error);
      if (stage === 'release') vi.mocked(deps.rollbackCreatedWorker).mockResolvedValueOnce(false);
      if (stage === 'team') vi.mocked(deps.markTeamEnded).mockRejectedValueOnce(error);
      if (stage === 'role') vi.mocked(deps.setSessionOrcaRole).mockResolvedValueOnce().mockRejectedValueOnce(error);
      if (stage === 'options') vi.mocked(deps.clearLeadVendorOptions).mockRejectedValueOnce(error);
      const latest = vi.mocked(deps.getTeamByLeadSession);
      if (stage === 'replacement') latest.mockResolvedValue({ ...activeTeam(), status: 'failed' });
      if (stage === 'active') latest.mockResolvedValue({ id: 'team-1', leadSessionId: 'lead-1', status: 'active' });
      if (stage === 'other lead') latest.mockResolvedValue({ id: 'team-1', leadSessionId: 'lead-2', status: 'failed' });
      if (stage === 'missing') latest.mockResolvedValue(null);
      if (stage === 'lookup') latest.mockRejectedValue(error);
      if (stage === 'authority') deps.getWorkerPermissionModeOverride = async () => ({
        assertCurrent: async () => { if (vi.mocked(deps.clearLeadVendorOptions).mock.calls.length) throw error; },
      });
      const result = await service.enableTeam({ leadSessionId: 'lead-1', workerAgent: 'codex' });
      if (result.ok) throw new Error('Expected enable failure');
      expect(deps.clearLeadVendorOptions).toHaveBeenCalledWith('lead-1');
      expect(deps.broadcastSessionCreated).not.toHaveBeenCalled();
      expect(() => throwOrcaServiceFailure(result)).toThrow(expect.objectContaining({
        code: stage === 'confirmed' ? 'ORCA_ENABLE_ROLLED_BACK' : 'INTERNAL',
      }));
      expect(() => runDeviceLinkInvokeContext({ controllerDeviceId: 'peer', channel: 'maker:session:enable-orca' },
        () => throwOrcaServiceFailure(result))).toThrow(expect.objectContaining({ code: 'INTERNAL' }));
    },
  );

  it('rolls back a newly enabled team and clears lead options when the ready placeholder is not accepted', async () => {
    const { calls, service } = createDeps({
      sendWorkerReadyPlaceholder: vi.fn(async (params) => {
        calls.push(`sendWorkerReadyPlaceholder:${params.entrypoint}:${params.context}`);
        throw new Error('ready placeholder cancelled');
      }),
    });

    await expect(
      service.enableTeam({
        leadSessionId: 'lead-1',
        workerAgent: 'codex',
        role: 'reviewer',
        label: 'reviewer',
      }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'INTERNAL',
      message: 'ready placeholder cancelled',
      teamEnableRolledBack: true,
    });

    expect(calls).toEqual([
      'createActiveTeam:lead-1',
      'createWorkerInTeam:team-1:reviewer',
      'setSessionOrcaRole:lead-1:lead',
      'clearKnownNonOrcaSession:lead-1',
      'setLeadVendorOptions:lead-1:worker-session-1',
      'sendWorkerReadyPlaceholder:enable_collab_mode:enable_collab_mode/worker-session-1/worker-ready-placeholder',
      'rollbackCreatedWorker:worker-1:worker-session-1',
      'markTeamEnded:team-1:failed',
      'setSessionOrcaRole:lead-1:null',
      'clearLeadVendorOptions:lead-1',
    ]);
  });

  it('keeps the enabled team when delegate task dispatch throws before vendor dispatch', async () => {
    const { calls, service } = createDeps({
      dispatchWorkerTask: vi.fn(async (params) => {
        calls.push(`dispatchWorkerTask:${params.dispatchMeta.context}`);
        throw new Error('dispatch failed');
      }),
    });

    await expect(
      service.enableTeam({
        leadSessionId: 'lead-1',
        workerAgent: 'codex',
        role: 'reviewer',
        label: 'reviewer',
        delegateTask: 'review PR',
      }),
    ).resolves.toMatchObject({
      ok: true,
      teamId: 'team-1',
      workerId: 'worker-1',
      workerSessionId: 'worker-session-1',
      dispatched: false,
      dispatchOutcome: {
        kind: 'host-send',
        accepted: false,
        code: 'SEND_FAILED',
        source: 'maker-ipc/collab',
        context: 'enable_collab_mode/worker-session-1/delegate_task',
      },
    });

    expect(calls).toEqual([
      'createActiveTeam:lead-1',
      'createWorkerInTeam:team-1:reviewer',
      'setSessionOrcaRole:lead-1:lead',
      'clearKnownNonOrcaSession:lead-1',
      'setLeadVendorOptions:lead-1:worker-session-1',
      'dispatchWorkerTask:enable_collab_mode/worker-session-1/delegate_task',
      'broadcastSessionCreated:worker-session-1',
      'broadcastOrcaWorkerChanged:lead-1',
    ]);
  });

  it('marks a newly created team failed when worker creation is rejected', async () => {
    const { calls, service } = createDeps({
      createWorkerInTeam: vi.fn(async () => ({
        ok: false as const,
        errorCode: 'BUDGET_MODEL_REQUIRES_API_MODE' as const,
        message: 'budget unavailable',
      })),
    });

    await expect(
      service.enableTeam({
        leadSessionId: 'lead-1',
        workerAgent: 'codex',
        role: 'reviewer',
        label: 'reviewer',
      }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'BUDGET_MODEL_REQUIRES_API_MODE',
      message: 'budget unavailable',
    });

    expect(calls).toEqual([
      'createActiveTeam:lead-1',
      'markTeamEnded:team-1:failed',
      'setSessionOrcaRole:lead-1:null',
    ]);
  });

  it('removes the created worker and fails the team when lead role persistence fails', async () => {
    const { calls, service } = createDeps({
      setSessionOrcaRole: vi.fn(async (sessionId, role) => {
        calls.push(`setSessionOrcaRole:${sessionId}:${role ?? 'null'}`);
        if (role === 'lead') throw new Error('lead role failed');
      }),
    });

    await expect(
      service.enableTeam({
        leadSessionId: 'lead-1',
        workerAgent: 'codex',
        role: 'reviewer',
        label: 'reviewer',
      }),
    ).resolves.toEqual({
      ok: false,
      errorCode: 'INTERNAL',
      message: 'lead role failed',
    });

    expect(calls).toEqual([
      'createActiveTeam:lead-1',
      'createWorkerInTeam:team-1:reviewer',
      'setSessionOrcaRole:lead-1:lead',
      'rollbackCreatedWorker:worker-1:worker-session-1',
      'markTeamEnded:team-1:failed',
      'setSessionOrcaRole:lead-1:null',
    ]);
  });
});

describe('enableTeam — 孤儿空团队自动回收 (#3555)', () => {
  const enableParams = {
    leadSessionId: 'lead-1',
    workerAgent: 'codex',
    role: 'reviewer',
    label: 'reviewer',
  } as const;

  it('active 空团队(零 worker 且无存活 reservation)→ 按 failed 收口后继续启用', async () => {
    const { calls, deps, service } = createDeps({
      getActiveTeamByLead: vi.fn(async () => activeTeam()),
      isOrphanedTeamInit: vi.fn(async () => true),
    });
    await expect(service.enableTeam(enableParams)).resolves.toMatchObject({
      teamId: 'team-1',
      workerId: 'worker-1',
    });
    expect(deps.isOrphanedTeamInit).toHaveBeenCalledWith('team-existing');
    expect(deps.markTeamEnded).toHaveBeenCalledWith('team-existing', 'failed');
    expect(calls).toContain('createActiveTeam:lead-1');
  });

  it('非孤儿 → 维持 ALREADY_EXISTS,不动既有 team', async () => {
    const { deps, service } = createDeps({
      getActiveTeamByLead: vi.fn(async () => activeTeam()),
      isOrphanedTeamInit: vi.fn(async () => false),
    });
    await expect(service.enableTeam(enableParams)).resolves.toMatchObject({
      ok: false,
      errorCode: 'ALREADY_EXISTS',
    });
    expect(deps.markTeamEnded).not.toHaveBeenCalled();
  });

  it('孤儿判定抛错 → 保守维持 ALREADY_EXISTS,绝不误收可能有内容的 team', async () => {
    const { deps, service } = createDeps({
      getActiveTeamByLead: vi.fn(async () => activeTeam()),
      isOrphanedTeamInit: vi.fn(async () => {
        throw new Error('db down');
      }),
    });
    await expect(service.enableTeam(enableParams)).resolves.toMatchObject({
      ok: false,
      errorCode: 'ALREADY_EXISTS',
    });
    expect(deps.markTeamEnded).not.toHaveBeenCalled();
  });

  it('并发 enableTeam:in-flight 初始化中的 team 不会被误判孤儿收口(review P1)', async () => {
    let releaseCreate!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const { deps, service } = createDeps({
      isOrphanedTeamInit: vi.fn(async () => true),
    });
    let activeTeam: OrcaTeamSnapshot | null = null;
    vi.mocked(deps.getActiveTeamByLead).mockImplementation(async () => activeTeam);
    vi.mocked(deps.createActiveTeam).mockImplementation(async (leadSessionId) => {
      activeTeam = { id: 'team-a', leadSessionId };
      return activeTeam;
    });
    vi.mocked(deps.createWorkerInTeam).mockImplementation(async (params) => {
      await gate;
      return createdWorker({ teamId: params.teamId });
    });

    const first = service.enableTeam({
      leadSessionId: 'lead-1',
      workerAgent: 'codex',
      role: 'reviewer',
      label: 'reviewer',
    });
    await vi.waitFor(() => expect(deps.createWorkerInTeam).toHaveBeenCalled());

    const second = await service.enableTeam({
      leadSessionId: 'lead-1',
      workerAgent: 'codex',
      role: 'reviewer',
      label: 'reviewer-2',
    });
    expect(second).toMatchObject({ ok: false, errorCode: 'ALREADY_EXISTS' });
    expect(deps.isOrphanedTeamInit).not.toHaveBeenCalled();
    expect(deps.markTeamEnded).not.toHaveBeenCalled();

    releaseCreate();
    await expect(first).resolves.toMatchObject({ teamId: 'team-a' });
  });
});


describe('host-scoped Worker permissions', () => {
  it.each([undefined, 'bypassPermissions'] as const)('keeps plugin Workers Auto despite global or explicit Full access: %s', async (workerPermissionMode) => {
    const { deps, service } = createDeps({
      getActiveTeamByLead: vi.fn(async () => activeTeam()),
      getWorkerPermissionMode: vi.fn(() => 'bypassPermissions' as const),
      getWorkerPermissionModeOverride: vi.fn(async () => ({ permissionMode: 'auto' as const, assertCurrent: async () => undefined })),
    });
    expect(await service.startTeam({leadSessionId: 'lead-1', workerPermissionMode})).toMatchObject({ok: true, workerPermissionMode: 'auto'});
    await service.createWorker({leadSessionId: 'lead-1', role: 'worker', label: 'sample', agent: 'codex', workerPermissionMode});
    expect(deps.createWorkerInTeam).toHaveBeenCalledWith(expect.objectContaining({workerPermissionMode: 'auto'}), expect.any(Function), expect.any(Function));
    expect(deps.setWorkerPermissionMode).not.toHaveBeenCalled();
  });
  it('does not create a Worker after host authorization is revoked', async () => {
    const { deps, service } = createDeps({
      getActiveTeamByLead: vi.fn(async () => activeTeam()),
      getWorkerPermissionModeOverride: vi.fn(async () => { throw new Error('permission revoked'); }),
    });
    await expect(service.createWorker({leadSessionId: 'lead-1', role: 'worker', label: 'sample', agent: 'codex'})).rejects.toThrow('permission revoked');
    expect(deps.createWorkerInTeam).not.toHaveBeenCalled();
    expect(deps.setWorkerPermissionMode).not.toHaveBeenCalled();
  });
});


describe('Orca task authority is independent of task creator', () => {
  const source = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
  const helper = source.slice(source.indexOf('  const captureOrcaTaskAuthority ='), source.indexOf('  const captureOrcaDeliveryAuthority ='));
  const js = ts.transpileModule(`${helper}\nreturn captureOrcaTaskAuthority;`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

  function capture(currentEpoch: () => object) {
    return new Function('captureTaskActionGuard', 'getCurrentDbClientSnapshot', 'PluginTaskError', js)(
      captureTaskActionGuard, currentEpoch, PluginTaskError,
    ) as (sessionId: string) => Promise<{ assertCurrent: () => Promise<void> }>;
  }

  it.each(['startTeam', 'createWorker'] as const)('rechecks ordinary task action authority during %s', async action => {
    let current = true;
    const epoch = { client: {} };
    const { deps, service } = createDeps({
      getWorkerPermissionModeOverride: id => capture(() => epoch)(id),
      getActiveTeamByLead: vi.fn(async () => { current = false; return action === 'createWorker' ? activeTeam() : null; }),
    });
    const decision = await admitTaskAction({
      sessionId: 'lead-1', server: 'cindy_orca', tool: action === 'startTeam' ? 'start_team' : 'create_worker', args: {},
    }, { key: 'owner', ownerInput: true, delegated: false,
      assertCurrent: async () => { if (!current) throw new Error('TASK_ACTION_AUTHORIZATION_EXPIRED'); } });
    if (!decision.ok || !decision.run) throw new Error('missing admission');
    if (action === 'startTeam') {
      await expect(decision.run(() => service.startTeam({ leadSessionId: 'lead-1' })))
        .rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
    } else {
      await expect(decision.run(() => service.createWorker({ leadSessionId: 'lead-1', agent: 'codex', role: 'worker', label: 'sample' })))
        .rejects.toThrow('TASK_ACTION_AUTHORIZATION_EXPIRED');
    }
    expect(deps.createWorkerInTeam).not.toHaveBeenCalled();
    expect(deps.createActiveTeam).not.toHaveBeenCalled();
  });

  it('uses task preferences for Worker creation', async () => {
    const epoch = { client: {} };
    const { deps, service } = createDeps({
      getWorkerPermissionModeOverride: id => capture(() => epoch)(id),
      getWorkerPermissionMode: () => 'bypassPermissions',
      getActiveTeamByLead: async () => activeTeam(),
    });
    await expect(service.createWorker({ leadSessionId: 'lead-1', agent: 'codex', role: 'worker', label: 'sample' }))
      .resolves.toMatchObject({ ok: true });
    expect(deps.createWorkerInTeam).toHaveBeenCalledWith(
      expect.objectContaining({ workerPermissionMode: 'bypassPermissions' }), expect.any(Function), expect.any(Function),
    );
  });

  it('expires on account change', async () => {
    const epoch = { client: {} };
    let current: object = epoch;
    const authority = await capture(() => current)('lead-1');
    current = { client: {} };
    await expect(authority.assertCurrent()).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  });
});

describe('Full access Lead defaults collaborative Workers to Full access', () => {
  it('defaults startTeam, createWorker and enableTeam to Full access without overwriting global Auto', async () => {
    const { deps, service } = createDeps({
      getWorkerPermissionMode: vi.fn(() => 'auto' as const),
      getLeadPermissionMode: vi.fn(async () => 'bypassPermissions'),
    });

    await expect(service.startTeam({ leadSessionId: 'lead-1' })).resolves.toMatchObject({
      ok: true,
      workerPermissionMode: 'bypassPermissions',
    });
    expect(deps.setWorkerPermissionMode).not.toHaveBeenCalled();

    deps.getActiveTeamByLead = vi.fn(async () => activeTeam());
    await expect(
      service.createWorker({ leadSessionId: 'lead-1', role: 'worker', label: 'w1', agent: 'codex' }),
    ).resolves.toMatchObject({ ok: true });
    expect(deps.createWorkerInTeam).toHaveBeenLastCalledWith(
      expect.objectContaining({ workerPermissionMode: 'bypassPermissions' }),
      undefined,
      expect.any(Function),
    );

    deps.getActiveTeamByLead = vi.fn(async () => null);
    await expect(
      service.enableTeam({ leadSessionId: 'lead-1', workerAgent: 'codex', role: 'developer', label: 'dev' }),
    ).resolves.toMatchObject({ ok: true, workerPermissionMode: 'bypassPermissions' });
    expect(deps.createWorkerInTeam).toHaveBeenLastCalledWith(
      expect.objectContaining({ workerPermissionMode: 'bypassPermissions' }),
      undefined,
      expect.any(Function),
    );
    expect(deps.setWorkerPermissionMode).not.toHaveBeenCalled();
  });

  it('honors an explicit Auto start_team override for that team and lets Full access restore it without writing global prefs', async () => {
    let team: { id: string; leadSessionId: string; workerPermissionMode: 'auto' | 'bypassPermissions' | null } | null = null;
    const { deps, service } = createDeps({
      getActiveTeamByLead: vi.fn(async () => team),
      createActiveTeam: vi.fn(async (leadSessionId: string) => {
        team = { id: 'team-full', leadSessionId, workerPermissionMode: null };
        return team;
      }),
      setTeamWorkerPermissionMode: vi.fn(async (_teamId: string, mode) => {
        if (team) team = { ...team, workerPermissionMode: mode };
      }),
      getWorkerPermissionMode: vi.fn(() => 'auto' as const),
      getLeadPermissionMode: vi.fn(async () => 'bypassPermissions'),
    });

    await expect(
      service.startTeam({ leadSessionId: 'lead-1', workerPermissionMode: 'auto' }),
    ).resolves.toMatchObject({ ok: true, teamId: 'team-full', workerPermissionMode: 'auto' });
    expect(deps.setTeamWorkerPermissionMode).toHaveBeenCalledWith('team-full', 'auto');

    await service.createWorker({ leadSessionId: 'lead-1', role: 'worker', label: 'w-auto', agent: 'codex' });
    expect(deps.createWorkerInTeam).toHaveBeenLastCalledWith(
      expect.objectContaining({ workerPermissionMode: 'auto' }),
      undefined,
      expect.any(Function),
    );

    const restarted = createDeps({
      getActiveTeamByLead: vi.fn(async () => team),
      getWorkerPermissionMode: vi.fn(() => 'auto' as const),
      getLeadPermissionMode: vi.fn(async () => 'bypassPermissions'),
    });
    await restarted.service.createWorker({ leadSessionId: 'lead-1', role: 'worker', label: 'w-after-restart', agent: 'codex' });
    expect(restarted.deps.createWorkerInTeam).toHaveBeenLastCalledWith(
      expect.objectContaining({ workerPermissionMode: 'auto' }),
      undefined,
      expect.any(Function),
    );

    await service.createWorker({ leadSessionId: 'lead-1', role: 'worker', label: 'w-follow-default', agent: 'codex', followsWorkerPermissionDefault: true });
    expect(deps.createWorkerInTeam).toHaveBeenLastCalledWith(
      expect.objectContaining({ workerPermissionMode: 'bypassPermissions' }),
      undefined,
      expect.any(Function),
    );

    (deps.setWorkerPermissionMode as ReturnType<typeof vi.fn>).mockClear();
    await expect(
      service.startTeam({
        leadSessionId: 'lead-1',
        workerPermissionMode: 'bypassPermissions',
        persistWorkerPermissionMode: false,
      }),
    ).resolves.toMatchObject({ ok: true, teamId: 'team-full', workerPermissionMode: 'bypassPermissions', reused: true });
    expect(deps.setWorkerPermissionMode).not.toHaveBeenCalled();

    await service.createWorker({ leadSessionId: 'lead-1', role: 'worker', label: 'w-full', agent: 'codex' });
    expect(deps.createWorkerInTeam).toHaveBeenLastCalledWith(
      expect.objectContaining({ workerPermissionMode: 'bypassPermissions' }),
      undefined,
      expect.any(Function),
    );
  });

  it.each(['auto', 'bypassPermissions'] as const)('creates a Worker with the %s default snapshot without persisting it', async mode => {
    const { deps, service } = createDeps({ getActiveTeamByLead: async () => activeTeam() });

    await expect(service.createWorker({
      leadSessionId: 'lead-1', role: 'worker', label: 'snapshot-worker', agent: 'codex',
      followsWorkerPermissionDefault: true, workerPermissionMode: mode,
    })).resolves.toMatchObject({ ok: true });

    expect(deps.createWorkerInTeam).toHaveBeenCalledWith(
      expect.objectContaining({ workerPermissionMode: mode }), undefined, expect.any(Function),
    );
    expect(deps.setWorkerPermissionMode).not.toHaveBeenCalled();
  });

  it('keeps plugin host override Auto even when Lead permission mode reports Full access', async () => {
    const { deps, service } = createDeps({
      getActiveTeamByLead: vi.fn(async () => activeTeam()),
      getWorkerPermissionMode: vi.fn(() => 'auto' as const),
      getLeadPermissionMode: vi.fn(async () => 'bypassPermissions'),
      getWorkerPermissionModeOverride: vi.fn(async () => ({ permissionMode: 'auto' as const, assertCurrent: async () => undefined })),
    });

    await expect(service.startTeam({ leadSessionId: 'lead-1' })).resolves.toMatchObject({
      ok: true,
      workerPermissionMode: 'auto',
    });
    await service.createWorker({
      leadSessionId: 'lead-1', role: 'worker', label: 'plugin-w', agent: 'codex',
      followsWorkerPermissionDefault: true, workerPermissionMode: 'bypassPermissions',
    });
    expect(deps.createWorkerInTeam).toHaveBeenLastCalledWith(
      expect.objectContaining({ workerPermissionMode: 'auto' }),
      expect.any(Function),
      expect.any(Function),
    );
    deps.getActiveTeamByLead = vi.fn(async () => null);
    await expect(service.enableTeam({
      leadSessionId: 'lead-1', workerAgent: 'codex', role: 'developer', label: 'dev', workerPermissionMode: 'bypassPermissions',
    })).resolves.toMatchObject({ ok: true, workerPermissionMode: 'auto' });
    expect(deps.createWorkerInTeam).toHaveBeenLastCalledWith(
      expect.objectContaining({ workerPermissionMode: 'auto' }),
      expect.any(Function),
      expect.any(Function),
    );
    expect(deps.setWorkerPermissionMode).not.toHaveBeenCalled();
  });

  it('skips broadcastSessionCreated when the created Worker inherits hidden state', async () => {
    const { deps, service } = createDeps({
      getActiveTeamByLead: vi.fn(async () => activeTeam()),
    });
    const create = vi.mocked(deps.createWorkerInTeam);
    const base = create.getMockImplementation()!;
    create.mockImplementation(async (params, ...rest) => {
      const created = await base(params, ...rest);
      return created.ok ? { ...created, hidden: true } : created;
    });

    const created = await service.createWorker({
      leadSessionId: 'lead-1',
      role: 'developer',
      agent: 'codex' as AgentKind,
      label: 'hidden-worker',
    });

    expect(created).toMatchObject({ ok: true, hidden: true });
    expect(deps.broadcastSessionCreated).not.toHaveBeenCalled();
    expect(deps.broadcastOrcaWorkerChanged).toHaveBeenCalledWith('lead-1');
  });
});
