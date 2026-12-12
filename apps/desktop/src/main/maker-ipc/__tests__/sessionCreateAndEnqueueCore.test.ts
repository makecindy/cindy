import { describe, expect, it, vi } from 'vitest';
import {
  createAsyncAutoTitleCommitter,
  createDispatchBackedSessionCreateAndEnqueuePorts,
  runSessionCreateAndEnqueue,
  type SessionCreateAndEnqueuePorts,
} from '../sessionCreateAndEnqueueCore.js';

function baseRequest(overrides: Record<string, unknown> = {}) {
  return {
    id: 'session-atomic-1',
    agentKind: 'claude-code' as const,
    model: 'claude-sonnet-4-6',
    workspaceKind: 'project' as const,
    workingDir: '/workspace/repo',
    firstMessage: {
      clientId: 'client-first-1',
      text: 'hello atomic world',
      persistedContent: JSON.stringify({ text: 'hello atomic world', images: [], files: [] }),
      createOpts: { agentKind: 'claude-code', model: 'claude-sonnet-4-6', workingDir: '/workspace/repo' },
      chatMessage: { clientId: 'client-first-1', role: 'user', content: 'hello atomic world', isStreaming: false, createdAt: '2026-12-11T00:00:00.000Z' },
    },
    ...overrides,
  };
}

function makePorts(overrides: Partial<SessionCreateAndEnqueuePorts> = {}): SessionCreateAndEnqueuePorts {
  return {
    assertOwnerCurrent: vi.fn(),
    getExistingSession: vi.fn(async () => null),
    prepareDeferredSession: vi.fn(async (opts) => ({
      sessionId: String(opts.id),
      agentKind: String(opts.agentKind),
      workDir: String(opts.workingDir || '/dialogue/dir'),
      session: { id: String(opts.id), status: 'active', workingDir: String(opts.workingDir || '/dialogue/dir'), agentKind: opts.agentKind },
    })),
    createSession: vi.fn(async (opts) => ({
      sessionId: String(opts.id),
      agentKind: String(opts.agentKind),
      workDir: String(opts.workingDir || '/fallback/dir'),
      session: { id: String(opts.id), status: 'active', workingDir: String(opts.workingDir || '/fallback/dir') },
    })),
    enqueueInput: vi.fn(async (sessionId) => ({
      sessionId,
      pendingQueue: [],
      steeringQueueClientIds: [],
      queuePaused: false,
      queueExpanded: false,
      queueInteractionLocks: [],
      queueEditLocks: [],
      queueAbortPending: false,
      error: null,
      errorRetryText: null,
      credentialSwitchWait: null,
    })),
    ...overrides,
  };
}

describe('runSessionCreateAndEnqueue', () => {
  it('creates a session via deferred DB path and enqueues atomically with accepted receipt', async () => {
    const ports = makePorts();
    const result = await runSessionCreateAndEnqueue(baseRequest(), ports);

    expect(result.status).toBe('accepted');
    expect(result.sessionId).toBe('session-atomic-1');
    expect(result.projection).toMatchObject({ inputDeliveryVersion: 1, accepted: true });
    expect(ports.prepareDeferredSession).toHaveBeenCalledOnce();
    expect(ports.createSession).not.toHaveBeenCalled();
    expect(ports.enqueueInput).toHaveBeenCalledWith(
      'session-atomic-1',
      expect.objectContaining({
        clientId: 'client-first-1',
        durableDelivery: true,
        workingDir: '/workspace/repo',
      }),
      undefined,
    );
  });

  it('forwards on-demand source and profile with the actual session engine', async () => {
    const beginWorktreeProvisioning = vi.fn(async () => ({ state: 'provisioning' as const }));
    const ports = makePorts({
      detectWorktreeCwd: vi.fn(async () => ({ isGitRepo: true, baseRepo: '/repo' })),
      beginWorktreeProvisioning,
    });
    await runSessionCreateAndEnqueue(baseRequest({
      agentKind: 'claude-code',
      worktree: { workingDir: '/repo', onDemand: true, agentKind: 'pi', sourceBranch: 'topic', sparseProfile: 'client' },
    }), ports);
    expect(beginWorktreeProvisioning).toHaveBeenCalledWith(expect.objectContaining({
      onDemand: true, agentKind: 'claude-code', sourceRef: 'topic', sparseProfile: 'client',
    }));
  });

  it('starts async worktree provisioning without blocking acceptance', async () => {
    const beginWorktreeProvisioning = vi.fn(async () => ({ state: 'provisioning' as const }));
    const ports = makePorts({
      detectWorktreeCwd: vi.fn(async () => ({ isGitRepo: true, baseRepo: '/workspace/repo', defaultBranch: 'main' })),
      getWorktreeBranchPref: vi.fn(async () => ({ sourceBranch: 'develop' })),
      beginWorktreeProvisioning,
    });

    const result = await runSessionCreateAndEnqueue(
      baseRequest({
        worktree: { workingDir: '/workspace/repo', recoveryKey: 'rec-1' },
      }),
      ports,
    );

    expect(result.status).toBe('accepted');
    expect(result.worktreeProvisioning).toBe(true);
    expect(beginWorktreeProvisioning).toHaveBeenCalledWith({
      sessionId: 'session-atomic-1',
      baseRepo: '/workspace/repo',
      workingDir: '/workspace/repo',
      sourceRef: 'develop',
      fastWaitMs: 0,
    });
    expect(ports.enqueueInput).toHaveBeenCalledOnce();
  });

  it('does not fall back to the main directory if the selected project becomes unavailable', async () => {
    const ports = makePorts({
      detectWorktreeCwd: vi.fn(async () => ({ isGitRepo: false })),
      beginWorktreeProvisioning: vi.fn(async () => ({ state: 'provisioning' as const })),
    });
    await expect(runSessionCreateAndEnqueue(baseRequest({
      worktree: { workingDir: '/repo', baseRepo: '/repo', onDemand: true },
    }), ports)).rejects.toThrow('WORKTREE_UNAVAILABLE');
    expect(ports.createSession).not.toHaveBeenCalled();
    expect(ports.enqueueInput).not.toHaveBeenCalled();
  });

  it('falls back to base dir when worktree directory is not a git repo', async () => {
    const ports = makePorts({
      detectWorktreeCwd: vi.fn(async () => ({ isGitRepo: false })),
      beginWorktreeProvisioning: vi.fn(async () => ({ state: 'provisioning' as const })),
    });

    const result = await runSessionCreateAndEnqueue(
      baseRequest({
        worktree: { workingDir: '/workspace/plain-folder', recoveryKey: 'rec-2' },
      }),
      ports,
    );

    expect(result.status).toBe('accepted');
    expect(result.worktreeFallbackToBaseDir).toBe(true);
    expect(ports.beginWorktreeProvisioning).not.toHaveBeenCalled();
    expect(ports.enqueueInput).toHaveBeenCalledWith(
      'session-atomic-1',
      expect.objectContaining({ workingDir: '/workspace/plain-folder' }),
      undefined,
    );
  });

  it('cleans up unsent session row when worktree provisioning fails synchronously', async () => {
    const deleteUnsentSession = vi.fn(async () => undefined);
    const ports = makePorts({
      detectWorktreeCwd: vi.fn(async () => ({ isGitRepo: true, baseRepo: '/workspace/repo', defaultBranch: 'main' })),
      beginWorktreeProvisioning: vi.fn(async () => ({ state: 'failed' as const, message: 'bad ref' })),
      deleteUnsentSession,
    });

    await expect(
      runSessionCreateAndEnqueue(
        baseRequest({ worktree: { workingDir: '/workspace/repo', recoveryKey: 'rec-3' } }),
        ports,
      ),
    ).rejects.toThrow('[WORKTREE_UNAVAILABLE] bad ref');
    expect(deleteUnsentSession).toHaveBeenCalledExactlyOnceWith('session-atomic-1');
    expect(ports.enqueueInput).not.toHaveBeenCalled();
  });

  it('resolves model group route, checks auth, binds model group, and records non-fatal orca errors', async () => {
    const applyModelGroupBinding = vi.fn(async () => undefined);
    const ports = makePorts({
      resolveModelGroup: vi.fn(async () => ({
        outcome: 'routed',
        agentKind: 'codex',
        providerId: 'openai',
        model: 'gpt-5.3-codex',
        effort: 'high',
        decisionId: 'dec-1',
      })),
      applyModelGroupBinding,
      checkProviderAuth: vi.fn(async () => ({ authenticated: true })),
      enableOrca: vi.fn(async () => {
        throw new Error('worker offline');
      }),
    });

    const result = await runSessionCreateAndEnqueue(
      baseRequest({
        modelRoute: { routeId: 'daily', isSourceRoute: false },
        orcaEnable: { workerCount: 1 },
      }),
      ports,
    );

    expect(result.status).toBe('accepted');
    expect(result.agentKind).toBe('codex');
    expect(result.modelRouteApplied).toBe(true);
    expect(result.orcaApplied).toBeUndefined();
    expect(result.orcaError).toBe('worker offline');
    expect(applyModelGroupBinding).toHaveBeenCalledOnce();
    expect(ports.enqueueInput).toHaveBeenCalledWith(
      'session-atomic-1',
      expect.objectContaining({
        model: 'gpt-5.3-codex',
        createOpts: expect.objectContaining({ agentKind: 'codex', model: 'gpt-5.3-codex', providerId: 'openai' }),
      }),
      undefined,
    );
  });

  it('rejects unauthenticated local provider before creating session', async () => {
    const ports = makePorts({
      checkProviderAuth: vi.fn(async () => ({ authenticated: false, message: 'login required' })),
    });

    await expect(runSessionCreateAndEnqueue(baseRequest(), ports)).rejects.toThrow('[AUTH_REQUIRED] login required');
    expect(ports.prepareDeferredSession).not.toHaveBeenCalled();
    expect(ports.enqueueInput).not.toHaveBeenCalled();
  });

  it('handles idempotent retry on existing active, archived, and deleted sessions', async () => {
    const activePorts = makePorts({
      getExistingSession: vi.fn(async () => ({ id: 'session-atomic-1', status: 'active', workingDir: '/workspace/repo', agentKind: 'claude-code' })),
    });
    const activeResult = await runSessionCreateAndEnqueue(baseRequest(), activePorts);
    expect(activeResult.status).toBe('accepted');
    expect(activePorts.prepareDeferredSession).not.toHaveBeenCalled();
    expect(activePorts.enqueueInput).toHaveBeenCalledOnce();

    const archivedPorts = makePorts({
      getExistingSession: vi.fn(async () => ({ id: 'session-atomic-1', status: 'archived', workingDir: '/workspace/repo' })),
    });
    expect((await runSessionCreateAndEnqueue(baseRequest(), archivedPorts)).status).toBe('archived');
    expect(archivedPorts.enqueueInput).not.toHaveBeenCalled();

    const deletedPorts = makePorts({
      getExistingSession: vi.fn(async () => ({ id: 'session-atomic-1', status: 'deleted' })),
    });
    expect((await runSessionCreateAndEnqueue(baseRequest(), deletedPorts)).status).toBe('deleted');
    expect(deletedPorts.enqueueInput).not.toHaveBeenCalled();
  });

  it('rolls back a newly created empty session if enqueueInput throws, without deleting pre-existing sessions', async () => {
    const deleteFresh = vi.fn(async () => undefined);
    const freshPorts = makePorts({
      deleteUnsentSession: deleteFresh,
      enqueueInput: vi.fn(async () => {
        throw new Error('attachment rejected');
      }),
    });
    await expect(runSessionCreateAndEnqueue(baseRequest(), freshPorts)).rejects.toThrow('attachment rejected');
    expect(deleteFresh).toHaveBeenCalledWith('session-atomic-1');

    const deleteExisting = vi.fn(async () => undefined);
    const existingPorts = makePorts({
      deleteUnsentSession: deleteExisting,
      getExistingSession: vi.fn(async () => ({ id: 'session-atomic-1', status: 'active', workingDir: '/workspace/repo' })),
      enqueueInput: vi.fn(async () => {
        throw new Error('attachment rejected');
      }),
    });
    await expect(runSessionCreateAndEnqueue(baseRequest(), existingPorts)).rejects.toThrow('attachment rejected');
    expect(deleteExisting).not.toHaveBeenCalled();
  });

  it('rejects worktree requests with UNSUPPORTED_CAPABILITY when host lacks worktree provisioning ports', async () => {
    const createSession = vi.fn();
    const enqueueInput = vi.fn();
    const hostPorts = makePorts({
      prepareDeferredSession: undefined,
      beginWorktreeProvisioning: undefined,
      createSession,
      enqueueInput,
    });
    await expect(
      runSessionCreateAndEnqueue(
        baseRequest({
          worktree: { workingDir: '/workspace/repo', recoveryKey: 'rk-host' },
        }),
        hostPorts,
      ),
    ).rejects.toMatchObject({ code: 'UNSUPPORTED_CAPABILITY' });
    expect(createSession).not.toHaveBeenCalled();
    expect(enqueueInput).not.toHaveBeenCalled();
  });

  it('invokes worktree:detect-cwd with { cwd }, reads repoRoot, and rejects probe errors without base-dir fallback', async () => {
    const dispatchLocal = vi.fn(async (channel: string, args: unknown[]) => {
      if (channel === 'worktree:detect-cwd') {
        expect(args).toEqual([{ cwd: '/workspace/repo' }]);
        return { isGitRepo: true, repoRoot: '/workspace/repo', currentBranch: 'main' };
      }
      if (channel === 'maker:input:enqueue') {
        return { queue: [], active: null, revision: 1 };
      }
      return null;
    });
    const beginWorktreeProvisioning = vi.fn(async () => ({ state: 'provisioning' as const }));
    const ports = createDispatchBackedSessionCreateAndEnqueuePorts({
      assertOwnerCurrent: vi.fn(),
      getExistingSession: vi.fn(async () => null),
      dispatchLocal,
      prepareDeferredSession: vi.fn(async (opts) => ({
        sessionId: String(opts.id),
        agentKind: String(opts.agentKind),
        workDir: String(opts.workingDir),
        session: { id: opts.id, workingDir: opts.workingDir, projectDir: opts.projectDir },
      })),
      beginWorktreeProvisioning,
    });

    const result = await runSessionCreateAndEnqueue(
      baseRequest({
        worktree: { workingDir: '/workspace/repo', recoveryKey: 'rk-detect' },
      }),
      ports,
    );
    expect(result.status).toBe('accepted');
    expect(result.worktreeProvisioning).toBe(true);
    expect(beginWorktreeProvisioning).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'session-atomic-1',
        baseRepo: '/workspace/repo',
        workingDir: '/workspace/repo',
        sourceRef: 'main',
      }),
    );

    const failingDispatch = vi.fn(async (channel: string) => {
      if (channel === 'worktree:detect-cwd') throw new Error('Worktree directory probe failed');
      return null;
    });
    const failingPorts = createDispatchBackedSessionCreateAndEnqueuePorts({
      assertOwnerCurrent: vi.fn(),
      getExistingSession: vi.fn(async () => null),
      dispatchLocal: failingDispatch,
      prepareDeferredSession: vi.fn(async () => {
        throw new Error('should not create session on probe error');
      }),
      beginWorktreeProvisioning: vi.fn(async () => ({ state: 'provisioning' as const })),
    });
    await expect(
      runSessionCreateAndEnqueue(
        baseRequest({
          worktree: { workingDir: '/workspace/repo', recoveryKey: 'rk-fail' },
        }),
        failingPorts,
      ),
    ).rejects.toThrow('[WORKTREE_UNAVAILABLE]');
  });

  it('preserves non-acp createOpts.agentKind for ordinary mobile ACP tasks during enqueue', async () => {
    const createSession = vi.fn(async (opts: Record<string, unknown>) => ({
      sessionId: String(opts.id),
      agentKind: String(opts.agentKind),
      workDir: String(opts.workingDir),
      session: { id: opts.id, agentKind: opts.agentKind, workingDir: opts.workingDir },
    }));
    const enqueueInput = vi.fn(async () => ({ queue: [], active: null, revision: 1 }));
    const ports = makePorts({ createSession, enqueueInput });

    const result = await runSessionCreateAndEnqueue(
      baseRequest({
        agentKind: 'acp',
        model: 'custom-acp-model',
        firstMessage: {
          clientId: 'client-acp-1',
          text: 'hello acp',
          createOpts: { agentKind: 'claude-code', model: 'custom-acp-model', workingDir: '/workspace/repo' },
        },
      }),
      ports,
    );

    expect(result.status).toBe('accepted');
    expect(createSession).toHaveBeenCalledWith(expect.objectContaining({ agentKind: 'acp' }));
    expect(enqueueInput).toHaveBeenCalledWith(
      'session-atomic-1',
      expect.objectContaining({
        createOpts: expect.objectContaining({ agentKind: 'claude-code' }),
      }),
      undefined,
    );
  });
});

describe('createAsyncAutoTitleCommitter', () => {
  it('checks eligibility asynchronously after commit and fails open on error while honoring owner guard', async () => {
    const schedule = vi.fn();
    const onError = vi.fn();
    let ownerCurrent = true;
    const commit = createAsyncAutoTitleCommitter({
      sessionId: 's1',
      isEligible: async () => {
        throw new Error('db busy');
      },
      isOwnerCurrent: () => ownerCurrent,
      schedule,
      onError,
    });

    expect(schedule).not.toHaveBeenCalled();
    commit();
    commit();
    await vi.waitFor(() => expect(schedule).toHaveBeenCalledOnce());
    expect(onError).toHaveBeenCalledOnce();

    const staleSchedule = vi.fn();
    ownerCurrent = false;
    const staleCommit = createAsyncAutoTitleCommitter({
      sessionId: 's2',
      isEligible: async () => true,
      isOwnerCurrent: () => ownerCurrent,
      schedule: staleSchedule,
    });
    staleCommit();
    await Promise.resolve();
    await Promise.resolve();
    expect(staleSchedule).not.toHaveBeenCalled();
  });
});
