import { describe, expect, it, vi } from 'vitest';
import { MAKER_INVOKE } from '../channels.js';
import type { IpcHandlerRegistry } from '../ipcHandlerRegistry.js';
import { registerMakerSessionCreateHandler } from '../sessionCreateHandler.js';
import { acceptModelGroupRouteNote } from '../../model-groups/routeNote.js';
import { UNTRUSTED_REPOSITORY_HINT } from '../../worktree/errorClassifier.js';
import { createMainI18n } from '../../i18n.js';
import { modelGroupResolveResultForRemote, sanitizeModelGroupRouteNote, type ModelGroupResolveResult } from '../../../shared/modelGroups.js';
import {
  createAsyncAutoTitleCommitter,
  createDispatchBackedSessionCreateAndEnqueuePorts,
  runSessionCreateAndEnqueue,
  type SessionCreateAndEnqueuePorts,
} from '../sessionCreateAndEnqueueCore.js';

const warn = vi.hoisted(() => vi.fn());
const detectLocalCwd = vi.hoisted(() => vi.fn<typeof import('../../worktree/detectCwd.js').detectCwd>());
vi.mock('../../worktree/detectCwd.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../worktree/detectCwd.js')>();
  detectLocalCwd.mockImplementation(actual.detectCwd);
  return { ...actual, detectCwd: detectLocalCwd };
});
vi.mock('../../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logger.js')>();
  return {
    ...actual,
    createLogger: (scope: string) => scope === 'maker-ipc:session-create-and-enqueue'
      ? { ...actual.createLogger(scope), warn }
      : actual.createLogger(scope),
  };
});

const i18n = createMainI18n(() => ['en']);
const modelGroupNoteText = {
  t: i18n.t,
  locale: i18n.getResolvedMainLocale,
  locationName: (id: string) => id === 'desk-2' ? 'Studio' : 'Unknown',
};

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
    writeModelGroupRouteNote: vi.fn(async () => undefined),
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
  it('looks up the local harness only for a host-routed plugin note and rechecks ownership', async () => {
    const dispatchLocal = vi.fn(async (channel: string, _args: unknown[]) =>
      channel === 'maker:list-plugin-engines' ? [{ key: 'ghost:harness', name: 'Harness' }] : undefined);
    const assertOwnerCurrent = vi.fn();
    const ports = createDispatchBackedSessionCreateAndEnqueuePorts({
      modelGroupNoteText, assertOwnerCurrent, getExistingSession: async () => null,
      dispatchLocal, getWorktreeProvisioning: () => null, hasAcceptedInput: async () => false,
    });
    const resolved = {
      outcome: 'routed', groupName: 'Group', modelName: 'Model', sourceName: 'Provider', why: 'order',
      route: { agentKind: 'acp', providerId: 'acp-plugin:ghost:harness@custom:test', model: 'm' },
    };
    await ports.writeModelGroupRouteNote('s', resolved);
    expect(dispatchLocal).toHaveBeenLastCalledWith('model-groups:route-note', [
      { sessionId: 's', note: expect.objectContaining({ modelName: 'Model · Provider · Harness' }) },
    ]);
    dispatchLocal.mockClear();
    await ports.writeModelGroupRouteNote('s', { ...resolved, route: { ...resolved.route, providerId: 'acp-plugin:ghost:harness' } });
    expect(dispatchLocal).toHaveBeenCalledTimes(1);
    dispatchLocal.mockClear();
    warn.mockClear();
    dispatchLocal.mockRejectedValueOnce(Object.assign(new Error('private details'), { code: 'ECONNRESET' }));
    await ports.writeModelGroupRouteNote('s', resolved);
    expect(warn.mock.calls).toEqual([['session create model group harness lookup failed %j', { code: 'ECONNRESET' }]]);
    expect(dispatchLocal).toHaveBeenLastCalledWith('model-groups:route-note', [
      { sessionId: 's', note: expect.objectContaining({ modelName: 'Model · Provider' }) },
    ]);
    dispatchLocal.mockClear();
    assertOwnerCurrent.mockImplementationOnce(() => { throw new Error('owner changed'); });
    await expect(ports.writeModelGroupRouteNote('s', resolved)).rejects.toThrow('owner changed');
    expect(dispatchLocal).toHaveBeenCalledTimes(1);
  });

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

  it('forwards on-demand source, actual session engine, and sparse profile when retrying an existing unsent session', async () => {
    const beginWorktreeProvisioning = vi.fn<NonNullable<SessionCreateAndEnqueuePorts['beginWorktreeProvisioning']>>(
      async () => ({ state: 'provisioning' as const }),
    );
    const ports = makePorts({
      getExistingSession: vi.fn(async () => ({
        id: 'session-atomic-1',
        status: 'active',
        agentKind: 'codex',
        model: 'gpt-5.4',
        workingDir: '/repo',
        projectDir: '/repo',
        worktreePath: null,
      })),
      hasAcceptedInput: vi.fn(async () => false),
      getWorktreeProvisioningStatus: vi.fn(() => null),
      detectWorktreeCwd: vi.fn(async () => ({ isGitRepo: true, repoRoot: '/repo', defaultBranch: 'main' })),
      beginWorktreeProvisioning,
    });
    const result = await runSessionCreateAndEnqueue(baseRequest({
      agentKind: 'claude-code',
      worktree: { workingDir: '/repo', onDemand: true, agentKind: 'pi', sourceBranch: 'topic', sparseProfile: 'client' },
    }), ports);
    expect(result.status).toBe('accepted');
    expect(result.worktreeProvisioning).toBe(true);
    expect(beginWorktreeProvisioning).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: 'session-atomic-1',
      baseRepo: '/repo',
      workingDir: '/repo',
      sourceRef: 'topic',
      sparseProfile: 'client',
      onDemand: true,
      agentKind: 'codex',
      reconcileExistingRegistration: true,
    }));

    beginWorktreeProvisioning.mockClear();
    await runSessionCreateAndEnqueue(baseRequest({
      agentKind: 'claude-code',
      orcaEnable: { mode: 'auto' },
      worktree: { workingDir: '/repo', onDemand: true, sourceBranch: 'topic', sparseProfile: 'client' },
    }), ports);
    const orcaCall = beginWorktreeProvisioning.mock.calls[0]?.[0];
    expect(orcaCall?.sparseProfile).toBe('client');
    expect(orcaCall?.onDemand).toBeUndefined();
    expect(orcaCall?.agentKind).toBeUndefined();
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
      assertCurrent: ports.assertOwnerCurrent,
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

  it.each([
    ['local', 'openai'], ['remote', 'openai'],
    ['local', null], ['remote', undefined],
  ])('blocks the same unapproved credits fallback during %s atomic creation (provider %s)', async (mode, providerId) => {
    const result: ModelGroupResolveResult = {
      outcome: 'unavailable', groupName: 'Daily',
      creditsExcludedSources: [{ providerId: 'openai', accountId: 'default', soleAccount: true }],
      trace: [{ state: 'skipped', why: 'limited', agentKind: 'codex', model: 'gpt-5', providerId: 'openai',
        modelName: 'GPT', sourceName: 'OpenAI', quota: null }],
    };
    const ports = makePorts({
      resolveModelGroup: async () => ({ ...(mode === 'local' ? result : modelGroupResolveResultForRemote(result)) }),
    });
    await expect(runSessionCreateAndEnqueue(baseRequest({
      agentKind: 'codex', model: 'gpt-5', providerId, modelRoute: { routeId: 'daily', isSourceRoute: true },
    }), ports)).rejects.toThrow(/MODEL_SELECTION_UNAVAILABLE.*limited/);
    expect(ports.prepareDeferredSession).not.toHaveBeenCalled();
    expect(ports.enqueueInput).not.toHaveBeenCalled();
  });

  it('reports missing authentication when the fallback source is also excluded from using credits', async () => {
    const ports = makePorts({
      checkProviderAuth: async () => ({ authenticated: false, message: 'login required' }),
      resolveModelGroup: async () => ({
        outcome: 'unavailable', groupName: 'Daily', trace: [],
        creditsExcludedSources: [{ providerId: 'openai', soleAccount: true }],
      }),
    });
    await expect(runSessionCreateAndEnqueue(baseRequest({
      agentKind: 'codex', model: 'gpt-5', providerId: 'openai', modelRoute: { routeId: 'daily', isSourceRoute: true },
    }), ports)).rejects.toThrow('[AUTH_REQUIRED] login required');
    expect(ports.prepareDeferredSession).not.toHaveBeenCalled();
    expect(ports.enqueueInput).not.toHaveBeenCalled();
  });

  it('blocks atomic creation before side effects when the selected route hits its reserve', async () => {
    const ports = makePorts({
      resolveModelGroup: vi.fn(async () => ({
        outcome: 'unavailable',
        groupName: 'Daily',
        trace: [{ state: 'skipped', why: 'belowReserve', reservePercent: 10 }],
      })),
      checkProviderAuth: vi.fn(async () => ({ authenticated: true })),
    });

    await expect(runSessionCreateAndEnqueue(
      baseRequest({ modelRoute: { routeId: 'daily', isSourceRoute: false } }),
      ports,
    )).rejects.toThrow(/MODEL_SELECTION_UNAVAILABLE.*belowReserve/);
    expect(ports.checkProviderAuth).not.toHaveBeenCalled();
    expect(ports.prepareDeferredSession).not.toHaveBeenCalled();
    expect(ports.createSession).not.toHaveBeenCalled();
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

  it('keeps failed model group settlement best-effort and records both failed stages together', async () => {
    warn.mockClear();
    const dispatchLocal = vi.fn(async (channel: string) => {
      if (channel === 'model-groups:resolve') {
        return {
          outcome: 'routed',
          decisionId: 'decision',
          route: { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4' },
        };
      }
      if (channel === 'model-groups:commit') {
        throw Object.assign(new Error('private commit payload'), { code: 'ECONNRESET' });
      }
      if (channel === 'model-groups:bind-session') {
        throw Object.assign(new Error('private bind payload'), { code: 'PRIVATE_CODE' });
      }
      return {};
    });
    const ports = createDispatchBackedSessionCreateAndEnqueuePorts({
      modelGroupNoteText,
      assertOwnerCurrent: vi.fn(),
      getExistingSession: vi.fn(async () => null),
      dispatchLocal,
      getWorktreeProvisioning: () => null,
      hasAcceptedInput: async () => false,
    });

    await expect(runSessionCreateAndEnqueue(baseRequest({
      modelRoute: { routeId: 'daily', isSourceRoute: false },
    }), ports)).resolves.toMatchObject({ status: 'accepted', modelRouteApplied: true });
    expect(warn).toHaveBeenCalledExactlyOnceWith('session create model group settlement failed %j', {
      commit: 'ECONNRESET', bind: 'UNKNOWN',
    });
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

  it('explains that an untrusted repository must be confirmed on its own computer', async () => {
    detectLocalCwd.mockResolvedValueOnce({
      isGitRepo: false, isInsideWorktree: false, gitInstalled: true, dubiousOwnership: true,
    });
    const beginWorktreeProvisioning = vi.fn(async () => ({ state: 'provisioning' as const }));
    const ports = createDispatchBackedSessionCreateAndEnqueuePorts({
      modelGroupNoteText,
      assertOwnerCurrent: vi.fn(),
      getExistingSession: vi.fn(async () => null),
      dispatchLocal: vi.fn(async (channel: string) => channel === 'worktree:detect-cwd'
        ? { isGitRepo: false, isInsideWorktree: false, gitInstalled: true } : null),
      prepareDeferredSession: vi.fn(async () => { throw new Error('should not create a session'); }),
      beginWorktreeProvisioning,
      getWorktreeProvisioning: () => null,
      hasAcceptedInput: async () => false,
    });
    await expect(runSessionCreateAndEnqueue(baseRequest({
      worktree: { workingDir: '/workspace/repo', baseRepo: '/workspace/repo', recoveryKey: 'rk-untrusted' },
    }), ports)).rejects.toThrow(UNTRUSTED_REPOSITORY_HINT);
    expect(detectLocalCwd).toHaveBeenCalledWith('/workspace/repo', { repairSafeDirectory: false });
    expect(beginWorktreeProvisioning).not.toHaveBeenCalled();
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
      modelGroupNoteText,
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
      getWorktreeProvisioning: () => null,
      hasAcceptedInput: async () => false,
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

    warn.mockClear();
    const failingDispatch = vi.fn(async (channel: string) => {
      if (channel === 'worktree:detect-cwd') {
        throw Object.assign(new Error('Worktree directory probe failed'), { code: 'EACCES' });
      }
      return null;
    });
    const failingPorts = createDispatchBackedSessionCreateAndEnqueuePorts({
      modelGroupNoteText,
      assertOwnerCurrent: vi.fn(),
      getExistingSession: vi.fn(async () => null),
      dispatchLocal: failingDispatch,
      prepareDeferredSession: vi.fn(async () => {
        throw new Error('should not create session on probe error');
      }),
      beginWorktreeProvisioning: vi.fn(async () => ({ state: 'provisioning' as const })),
      getWorktreeProvisioning: () => null,
      hasAcceptedInput: async () => false,
    });
    await expect(
      runSessionCreateAndEnqueue(
        baseRequest({
          worktree: { workingDir: '/workspace/repo', recoveryKey: 'rk-fail' },
        }),
        failingPorts,
      ),
    ).rejects.toThrow('[WORKTREE_UNAVAILABLE]');
    expect(warn).toHaveBeenCalledExactlyOnceWith('session create worktree probe failed %j', { code: 'EACCES' });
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

  it('resolves model-group-only drafts with empty model before requiring a concrete model', async () => {
    const ports = makePorts({
      resolveModelGroup: vi.fn(async () => ({
        outcome: 'routed',
        agentKind: 'codex',
        providerId: 'openai',
        model: 'gpt-5.3-codex',
        decisionId: 'dec-group-only',
      })),
      applyModelGroupBinding: vi.fn(async () => undefined),
    });

    const result = await runSessionCreateAndEnqueue(
      baseRequest({
        model: '',
        modelRoute: { routeId: 'daily', isSourceRoute: false },
        firstMessage: {
          clientId: 'client-group-only',
          text: 'route me',
          createOpts: { agentKind: 'claude-code', model: '', workingDir: '/workspace/repo' },
        },
      }),
      ports,
    );

    expect(result.status).toBe('accepted');
    expect(result.agentKind).toBe('codex');
    expect(ports.prepareDeferredSession).toHaveBeenCalledWith(
      expect.objectContaining({ agentKind: 'codex', model: 'gpt-5.3-codex', providerId: 'openai' }),
    );
    expect(ports.enqueueInput).toHaveBeenCalledWith(
      'session-atomic-1',
      expect.objectContaining({
        model: 'gpt-5.3-codex',
        createOpts: expect.objectContaining({ agentKind: 'codex', model: 'gpt-5.3-codex', providerId: 'openai' }),
      }),
      undefined,
    );

    const unavailablePorts = makePorts({
      resolveModelGroup: vi.fn(async () => ({ outcome: 'unavailable' })),
    });
    await expect(
      runSessionCreateAndEnqueue(
        baseRequest({
          model: '',
          modelRoute: { routeId: 'daily', isSourceRoute: false },
        }),
        unavailablePorts,
      ),
    ).rejects.toThrow('[INVALID_PARAMS] Model is required');
    expect(unavailablePorts.prepareDeferredSession).not.toHaveBeenCalled();

    const retryPorts = makePorts({
      getExistingSession: vi.fn(async () => ({
        id: 'session-atomic-1',
        status: 'active',
        agentKind: 'codex',
        model: 'gpt-5.3-codex',
        providerId: 'openai',
        workingDir: '/workspace/repo',
      })),
    });
    const retryResult = await runSessionCreateAndEnqueue(
      baseRequest({
        model: '',
        modelRoute: { routeId: 'daily', isSourceRoute: false },
      }),
      retryPorts,
    );
    expect(retryResult.status).toBe('accepted');
    expect(retryPorts.enqueueInput).toHaveBeenCalledWith(
      'session-atomic-1',
      expect.objectContaining({
        model: 'gpt-5.3-codex',
        createOpts: expect.objectContaining({ agentKind: 'codex', model: 'gpt-5.3-codex', providerId: 'openai' }),
      }),
      undefined,
    );
  });

  it('clears omitted agentDeviceId, effort, fastMode, and providerId when applying a model-group route', async () => {
    const ports = makePorts({
      resolveModelGroup: vi.fn(async () => ({
        outcome: 'routed',
        agentKind: 'codex',
        providerId: 'openai-local',
        model: 'gpt-6.3-astra',
      })),
    });

    const result = await runSessionCreateAndEnqueue(
      baseRequest({
        agentKind: 'codex',
        model: 'gpt-5.3-codex',
        providerId: 'openai-remote',
        effort: 'xhigh',
        fastMode: 'ultrafast',
        agentDeviceId: 'remote-device-1',
        modelRoute: { routeId: 'daily', isSourceRoute: false },
        firstMessage: {
          clientId: 'client-clear-stale',
          text: 'hello local candidate',
          model: 'gpt-5.3-codex',
          effort: 'xhigh',
          fastMode: 'ultrafast',
          agentDeviceId: 'remote-device-1',
          createOpts: {
            agentKind: 'codex',
            model: 'gpt-5.3-codex',
            providerId: 'openai-remote',
            effort: 'xhigh',
            fastMode: 'ultrafast',
            agentDeviceId: 'remote-device-1',
            workingDir: '/workspace/repo',
          },
        },
      }),
      ports,
    );

    expect(result.status).toBe('accepted');
    expect(ports.prepareDeferredSession).toHaveBeenCalledOnce();
    const preparedPayload = (ports.prepareDeferredSession as ReturnType<typeof vi.fn>).mock.calls[0][0] as Record<string, unknown>;
    expect(preparedPayload.providerId).toBe('openai-local');
    expect(preparedPayload.model).toBe('gpt-6.3-astra');
    expect(preparedPayload).not.toHaveProperty('agentDeviceId');
    expect(preparedPayload).not.toHaveProperty('effort');
    expect(preparedPayload).not.toHaveProperty('fastMode');

    const enqueuedItem = (ports.enqueueInput as ReturnType<typeof vi.fn>).mock.calls[0][1] as Record<string, unknown>;
    const enqueuedCreateOpts = enqueuedItem.createOpts as Record<string, unknown>;
    expect(enqueuedItem.model).toBe('gpt-6.3-astra');
    expect(enqueuedItem).not.toHaveProperty('effort');
    expect(enqueuedItem).not.toHaveProperty('fastMode');
    expect(enqueuedItem).not.toHaveProperty('agentDeviceId');
    expect(enqueuedCreateOpts.providerId).toBe('openai-local');
    expect(enqueuedCreateOpts.model).toBe('gpt-6.3-astra');
    expect(enqueuedCreateOpts).not.toHaveProperty('agentDeviceId');
    expect(enqueuedCreateOpts).not.toHaveProperty('effort');
    expect(enqueuedCreateOpts).not.toHaveProperty('fastMode');
  });

  it('preserves worktree isolation when retrying a partially created session', async () => {
    const deleteUnsentSession = vi.fn(async () => undefined);
    const throwingPorts = makePorts({
      detectWorktreeCwd: vi.fn(async () => ({ isGitRepo: true, repoRoot: '/workspace/repo', defaultBranch: 'main' })),
      beginWorktreeProvisioning: vi.fn(async () => {
        throw new Error('provisioning interrupted');
      }),
      deleteUnsentSession,
    });
    await expect(
      runSessionCreateAndEnqueue(
        baseRequest({ worktree: { workingDir: '/workspace/repo', recoveryKey: 'rec-throw' } }),
        throwingPorts,
      ),
    ).rejects.toThrow('provisioning interrupted');
    expect(deleteUnsentSession).toHaveBeenCalledExactlyOnceWith('session-atomic-1');
    expect(throwingPorts.enqueueInput).not.toHaveBeenCalled();

    const ownerSwitchDelete = vi.fn(async () => undefined);
    let ownerActive = true;
    const ownerSwitchPorts = makePorts({
      assertOwnerCurrent: () => {
        if (!ownerActive) throw new Error('Account changed');
      },
      detectWorktreeCwd: vi.fn(async () => ({ isGitRepo: true, repoRoot: '/workspace/repo', defaultBranch: 'main' })),
      beginWorktreeProvisioning: vi.fn(async () => {
        ownerActive = false;
        throw new Error('provisioning aborted on switch');
      }),
      deleteUnsentSession: ownerSwitchDelete,
    });
    await expect(
      runSessionCreateAndEnqueue(
        baseRequest({ worktree: { workingDir: '/workspace/repo', recoveryKey: 'rec-owner-switch' } }),
        ownerSwitchPorts,
      ),
    ).rejects.toThrow('provisioning aborted on switch');
    expect(ownerSwitchDelete).not.toHaveBeenCalled();

    const beginResume = vi.fn(async () => ({ state: 'provisioning' as const }));
    const resumePorts = makePorts({
      getExistingSession: vi.fn(async () => ({
        id: 'session-atomic-1',
        status: 'active',
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        workingDir: '/workspace/repo',
        projectDir: '/workspace/repo',
        worktreePath: null,
      })),
      getWorktreeProvisioningStatus: vi.fn(() => null),
      hasAcceptedInput: vi.fn(async () => false),
      detectWorktreeCwd: vi.fn(async () => ({ isGitRepo: true, repoRoot: '/workspace/repo', defaultBranch: 'main' })),
      beginWorktreeProvisioning: beginResume,
    });
    const resumed = await runSessionCreateAndEnqueue(
      baseRequest({ worktree: { workingDir: '/workspace/repo', recoveryKey: 'rec-resume' } }),
      resumePorts,
    );
    expect(resumed.status).toBe('accepted');
    expect(resumed.worktreeProvisioning).toBe(true);
    expect(beginResume).toHaveBeenCalledOnce();
    expect(resumePorts.enqueueInput).toHaveBeenCalledOnce();

    const acceptedFallbackBegin = vi.fn(async () => ({ state: 'provisioning' as const }));
    const acceptedFallbackPorts = makePorts({
      getExistingSession: vi.fn(async () => ({
        id: 'session-atomic-1',
        status: 'active',
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        workingDir: '/workspace/plain-then-git',
        worktreePath: null,
      })),
      getWorktreeProvisioningStatus: vi.fn(() => null),
      hasAcceptedInput: vi.fn(async () => true),
      detectWorktreeCwd: vi.fn(async () => ({ isGitRepo: true, repoRoot: '/workspace/plain-then-git', defaultBranch: 'main' })),
      beginWorktreeProvisioning: acceptedFallbackBegin,
    });
    const replayedFallback = await runSessionCreateAndEnqueue(
      baseRequest({ worktree: { workingDir: '/workspace/plain-then-git', recoveryKey: 'rec-fallback-replay' } }),
      acceptedFallbackPorts,
    );
    expect(replayedFallback.status).toBe('accepted');
    expect(replayedFallback.workDir).toBe('/workspace/plain-then-git');
    expect(replayedFallback.worktreeProvisioning).toBeUndefined();
    expect(acceptedFallbackBegin).not.toHaveBeenCalled();
    expect(acceptedFallbackPorts.detectWorktreeCwd).not.toHaveBeenCalled();

    const failedRetryBackfill = vi.fn(async () => ({ ok: true as const }));
    const failedBeginUnused = vi.fn(async () => ({ state: 'provisioning' as const }));
    let readCount = 0;
    const backfillPorts = makePorts({
      getExistingSession: vi.fn(async () => {
        readCount += 1;
        if (readCount === 1) {
          return {
            id: 'session-atomic-1',
            status: 'active',
            agentKind: 'claude-code',
            model: 'claude-sonnet-4-6',
            workingDir: '/workspace/repo',
            projectDir: '/workspace/repo',
            worktreePath: null,
          };
        }
        return {
          id: 'session-atomic-1',
          status: 'active',
          agentKind: 'claude-code',
          model: 'claude-sonnet-4-6',
          workingDir: '/workspace/.worktrees/recovered-1',
          projectDir: '/workspace/repo',
          worktreePath: '/workspace/.worktrees/recovered-1',
        };
      }),
      getWorktreeProvisioningStatus: vi.fn(() => 'failed' as const),
      retryWorktreeProvisioning: failedRetryBackfill,
      detectWorktreeCwd: vi.fn(async () => ({ isGitRepo: false })),
      beginWorktreeProvisioning: failedBeginUnused,
    });
    const backfilled = await runSessionCreateAndEnqueue(
      baseRequest({ worktree: { workingDir: '/workspace/repo', recoveryKey: 'rec-backfill' } }),
      backfillPorts,
    );
    expect(backfilled.status).toBe('accepted');
    expect(backfilled.workDir).toBe('/workspace/.worktrees/recovered-1');
    expect(backfilled.worktreeProvisioning).toBeUndefined();
    expect(failedRetryBackfill).toHaveBeenCalledExactlyOnceWith('session-atomic-1');
    expect(failedBeginUnused).not.toHaveBeenCalled();
    expect(backfillPorts.detectWorktreeCwd).not.toHaveBeenCalled();

    const failedResumePorts = makePorts({
      getExistingSession: vi.fn(async () => ({
        id: 'session-atomic-1',
        status: 'active',
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        workingDir: '/workspace/repo',
        projectDir: '/workspace/repo',
        worktreePath: null,
      })),
      getWorktreeProvisioningStatus: vi.fn(() => 'failed' as const),
      retryWorktreeProvisioning: vi.fn(async () => ({ ok: false as const, message: 'git worktree error' })),
      detectWorktreeCwd: vi.fn(async () => ({ isGitRepo: false })),
    });
    await expect(
      runSessionCreateAndEnqueue(
        baseRequest({ worktree: { workingDir: '/workspace/repo', recoveryKey: 'rec-fail-retry' } }),
        failedResumePorts,
      ),
    ).rejects.toThrow('[WORKTREE_UNAVAILABLE] git worktree error');
    expect(failedResumePorts.enqueueInput).not.toHaveBeenCalled();
    expect(failedResumePorts.detectWorktreeCwd).not.toHaveBeenCalled();

    const inFlightBegin = vi.fn(async () => ({ state: 'provisioning' as const }));
    const inFlightPorts = makePorts({
      getExistingSession: vi.fn(async () => ({
        id: 'session-atomic-1',
        status: 'active',
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        workingDir: '/workspace/repo',
        projectDir: '/workspace/repo',
        worktreePath: null,
      })),
      getWorktreeProvisioningStatus: vi.fn(() => 'provisioning' as const),
      beginWorktreeProvisioning: inFlightBegin,
    });
    const inFlightResult = await runSessionCreateAndEnqueue(
      baseRequest({ worktree: { workingDir: '/workspace/repo', recoveryKey: 'rec-inflight' } }),
      inFlightPorts,
    );
    expect(inFlightResult.status).toBe('accepted');
    expect(inFlightResult.worktreeProvisioning).toBe(true);
    expect(inFlightBegin).not.toHaveBeenCalled();

    const boundBegin = vi.fn(async () => ({ state: 'provisioning' as const }));
    const boundPorts = makePorts({
      getExistingSession: vi.fn(async () => ({
        id: 'session-atomic-1',
        status: 'active',
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        workingDir: '/workspace/.worktrees/wt-1',
        projectDir: '/workspace/repo',
        worktreePath: '/workspace/.worktrees/wt-1',
      })),
      beginWorktreeProvisioning: boundBegin,
    });
    const boundResult = await runSessionCreateAndEnqueue(
      baseRequest({ worktree: { workingDir: '/workspace/repo', recoveryKey: 'rec-bound' } }),
      boundPorts,
    );
    expect(boundResult.status).toBe('accepted');
    expect(boundResult.worktreeProvisioning).toBeUndefined();
    expect(boundResult.workDir).toBe('/workspace/.worktrees/wt-1');
    expect(boundBegin).not.toHaveBeenCalled();

    const nonResumablePorts = makePorts({
      getExistingSession: vi.fn(async () => ({
        id: 'session-atomic-1',
        status: 'active',
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        workingDir: '/workspace/repo',
        worktreePath: null,
      })),
      getWorktreeProvisioningStatus: vi.fn(() => null),
      hasAcceptedInput: vi.fn(async () => false),
      beginWorktreeProvisioning: undefined,
    });
    await expect(
      runSessionCreateAndEnqueue(
        baseRequest({ worktree: { workingDir: '/workspace/repo', recoveryKey: 'rec-no-resume' } }),
        nonResumablePorts,
      ),
    ).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: expect.stringContaining('[WORKTREE_UNAVAILABLE]'),
    });
    expect(nonResumablePorts.enqueueInput).not.toHaveBeenCalled();

    const assertOwnerCurrent = vi.fn();
    const beginProvisioning = vi.fn(async () => ({ state: 'provisioning' as const }));
    const retryProvisioning = vi.fn(async () => ({ ok: true as const }));
    const holder = {
      beginProvisioning,
      getSnapshot: vi.fn(() => ({ status: 'failed' as const })),
      enforceLockIfBlocked: vi.fn(() => true),
      reconcileForCurrentOwner: vi.fn(async () => undefined),
      retryProvisioning,
    };
    const dispatchRetryPorts = createDispatchBackedSessionCreateAndEnqueuePorts({
      modelGroupNoteText,
      assertOwnerCurrent,
      getExistingSession: vi.fn(async () => null),
      dispatchLocal: vi.fn(async () => null),
      getWorktreeProvisioning: () => holder,
      hasAcceptedInput: async () => false,
    });
    await dispatchRetryPorts.retryWorktreeProvisioning?.('session-atomic-1');
    expect(retryProvisioning).toHaveBeenCalledExactlyOnceWith(
      'session-atomic-1',
      assertOwnerCurrent,
      { waitForCompletion: false },
    );
    await dispatchRetryPorts.beginWorktreeProvisioning?.({
      sessionId: 'session-atomic-1',
      baseRepo: '/workspace/repo',
      workingDir: '/workspace/repo',
      fastWaitMs: 0,
      assertCurrent: assertOwnerCurrent,
    });
    expect(beginProvisioning).toHaveBeenCalledOnce();

    const acceptedFailedRetry = vi.fn(async () => ({ ok: false as const, message: 'should not retry' }));
    const acceptedFailedPorts = makePorts({
      getExistingSession: vi.fn(async () => ({
        id: 'session-atomic-1',
        status: 'active',
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        workingDir: '/workspace/repo',
        worktreePath: null,
      })),
      hasAcceptedInput: vi.fn(async () => true),
      getWorktreeProvisioningStatus: vi.fn(() => 'failed' as const),
      retryWorktreeProvisioning: acceptedFailedRetry,
    });
    const acceptedFailedResult = await runSessionCreateAndEnqueue(
      baseRequest({ worktree: { workingDir: '/workspace/repo', recoveryKey: 'rec-accepted-failed' } }),
      acceptedFailedPorts,
    );
    expect(acceptedFailedResult.status).toBe('accepted');
    expect(acceptedFailedRetry).not.toHaveBeenCalled();

    const mismatchedDirPorts = makePorts({
      getExistingSession: vi.fn(async () => ({
        id: 'session-atomic-1',
        status: 'active',
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        workingDir: '/workspace/other-repo',
        projectDir: '/workspace/other-repo',
        worktreePath: null,
      })),
      hasAcceptedInput: vi.fn(async () => false),
      getWorktreeProvisioningStatus: vi.fn(() => null),
      detectWorktreeCwd: vi.fn(async () => ({ isGitRepo: true, repoRoot: '/workspace/repo', defaultBranch: 'main' })),
      beginWorktreeProvisioning: vi.fn(async () => ({ state: 'provisioning' as const })),
    });
    await expect(
      runSessionCreateAndEnqueue(
        baseRequest({ worktree: { workingDir: '/workspace/repo', recoveryKey: 'rec-mismatch' } }),
        mismatchedDirPorts,
      ),
    ).rejects.toThrow('[WORKTREE_UNAVAILABLE] Worktree directory does not match existing session');
    expect(mismatchedDirPorts.beginWorktreeProvisioning).not.toHaveBeenCalled();

    let raceReads = 0;
    const raceBegin = vi.fn(async () => ({ state: 'provisioning' as const }));
    const raceBoundPorts = makePorts({
      getExistingSession: vi.fn(async () => {
        raceReads += 1;
        if (raceReads === 1) {
          return {
            id: 'session-atomic-1',
            status: 'active',
            agentKind: 'claude-code',
            model: 'claude-sonnet-4-6',
            workingDir: '/workspace/repo',
            projectDir: '/workspace/repo',
            worktreePath: null,
          };
        }
        return {
          id: 'session-atomic-1',
          status: 'active',
          agentKind: 'claude-code',
          model: 'claude-sonnet-4-6',
          workingDir: '/workspace/.worktrees/wt-bound-in-flight',
          projectDir: '/workspace/repo',
          worktreePath: '/workspace/.worktrees/wt-bound-in-flight',
        };
      }),
      hasAcceptedInput: vi.fn(async () => false),
      getWorktreeProvisioningStatus: vi.fn(() => null),
      detectWorktreeCwd: vi.fn(async () => ({ isGitRepo: true, repoRoot: '/workspace/repo', defaultBranch: 'main' })),
      beginWorktreeProvisioning: raceBegin,
    });
    const raceResult = await runSessionCreateAndEnqueue(
      baseRequest({ worktree: { workingDir: '/workspace/repo', recoveryKey: 'rec-bound-race' } }),
      raceBoundPorts,
    );
    expect(raceResult.status).toBe('accepted');
    expect(raceResult.workDir).toBe('/workspace/.worktrees/wt-bound-in-flight');
    expect(raceResult.worktreeProvisioning).toBeUndefined();
    expect(raceBegin).not.toHaveBeenCalled();
    expect(raceBoundPorts.detectWorktreeCwd).not.toHaveBeenCalled();

    const stampedUnpersistedRetry = vi.fn(async () => ({
      ok: true as const,
      snapshot: { status: 'provisioning' },
    }));
    const stampedUnpersistedPorts = makePorts({
      getExistingSession: vi.fn(async () => ({
        id: 'session-atomic-1',
        status: 'active',
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        workingDir: '/workspace/repo',
        worktreePath: null,
        userSendAt: '2023-11-14T22:13:20.000Z',
      })),
      hasAcceptedInput: vi.fn(async () => false),
      getWorktreeProvisioningStatus: vi.fn(() => 'failed' as const),
      retryWorktreeProvisioning: stampedUnpersistedRetry,
    });
    const stampedResult = await runSessionCreateAndEnqueue(
      baseRequest({ worktree: { workingDir: '/workspace/repo', recoveryKey: 'rec-stamped-unpersisted' } }),
      stampedUnpersistedPorts,
    );
    expect(stampedResult.status).toBe('accepted');
    expect(stampedResult.worktreeProvisioning).toBe(true);
    expect(stampedUnpersistedRetry).toHaveBeenCalledExactlyOnceWith('session-atomic-1');

    const windowsBegin = vi.fn(async () => ({ state: 'provisioning' as const }));
    const windowsDirPorts = makePorts({
      getExistingSession: vi.fn(async () => ({
        id: 'session-atomic-1',
        status: 'active',
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        workingDir: 'C:\\workspace\\repo\\',
        projectDir: 'C:\\workspace\\repo',
        worktreePath: null,
      })),
      hasAcceptedInput: vi.fn(async () => false),
      getWorktreeProvisioningStatus: vi.fn(() => null),
      detectWorktreeCwd: vi.fn(async () => ({ isGitRepo: true, repoRoot: 'C:/workspace/repo', defaultBranch: 'main' })),
      beginWorktreeProvisioning: windowsBegin,
    });
    const windowsResult = await runSessionCreateAndEnqueue(
      baseRequest({
        workingDir: 'C:/workspace/repo',
        worktree: { workingDir: 'C:/workspace/repo', recoveryKey: 'rec-win-path' },
      }),
      windowsDirPorts,
    );
    expect(windowsResult.status).toBe('accepted');
    expect(windowsResult.worktreeProvisioning).toBe(true);
    expect(windowsBegin).toHaveBeenCalledOnce();

    let failingReads = 0;
    const lookupErrorPorts = makePorts({
      getExistingSession: vi.fn(async () => {
        failingReads += 1;
        if (failingReads === 1) {
          return {
            id: 'session-atomic-1',
            status: 'active',
            agentKind: 'claude-code',
            model: 'claude-sonnet-4-6',
            workingDir: '/workspace/repo',
            worktreePath: null,
          };
        }
        throw new Error('SQLITE_BUSY');
      }),
      hasAcceptedInput: vi.fn(async () => false),
      getWorktreeProvisioningStatus: vi.fn(() => null),
    });
    await expect(
      runSessionCreateAndEnqueue(
        baseRequest({ worktree: { workingDir: '/workspace/repo', recoveryKey: 'rec-lookup-err' } }),
        lookupErrorPorts,
      ),
    ).rejects.toThrow('SQLITE_BUSY');
    expect(lookupErrorPorts.enqueueInput).not.toHaveBeenCalled();

    const busyDispatchPorts = createDispatchBackedSessionCreateAndEnqueuePorts({
      modelGroupNoteText,
      assertOwnerCurrent: vi.fn(),
      getExistingSession: vi.fn(async () => {
        throw new Error('SQLITE_BUSY: database is locked');
      }),
      dispatchLocal: vi.fn(async () => null),
      getWorktreeProvisioning: () => null,
      hasAcceptedInput: vi.fn(async () => {
        throw new Error('SQLITE_BUSY: database is locked');
      }),
    });
    await expect(busyDispatchPorts.getExistingSession('session-atomic-1')).rejects.toThrow(
      'REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE',
    );
    await expect(busyDispatchPorts.hasAcceptedInput?.('session-atomic-1', 'client-1')).rejects.toThrow(
      'REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE',
    );

    const retryInternalPorts = makePorts({
      getExistingSession: vi.fn(async () => ({
        id: 'session-atomic-1',
        status: 'active',
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        workingDir: '/workspace/repo',
        worktreePath: null,
      })),
      hasAcceptedInput: vi.fn(async () => false),
      getWorktreeProvisioningStatus: vi.fn(() => 'failed' as const),
      retryWorktreeProvisioning: vi.fn(async () => ({
        ok: false as const,
        errorCode: 'INTERNAL',
        message: 'SQLITE_BUSY',
      })),
    });
    await expect(
      runSessionCreateAndEnqueue(
        baseRequest({ worktree: { workingDir: '/workspace/repo', recoveryKey: 'rec-internal-retry' } }),
        retryInternalPorts,
      ),
    ).rejects.toThrow('REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE');

    let concurrentInputArrived = false;
    const concurrentBegin = vi.fn(async (input) => {
      concurrentInputArrived = true;
      if (input.shouldAbortBeforeLock?.()) {
        return { state: 'failed' as const, message: 'aborted' };
      }
      return { state: 'provisioning' as const };
    });
    const concurrentResumePorts = makePorts({
      getExistingSession: vi.fn(async () => ({
        id: 'session-atomic-1',
        status: 'active',
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        workingDir: '/workspace/repo',
        worktreePath: null,
      })),
      hasAcceptedInput: vi.fn(async () => false),
      hasLiveSessionInput: () => concurrentInputArrived,
      getWorktreeProvisioningStatus: vi.fn(() => null),
      detectWorktreeCwd: vi.fn(async () => ({ isGitRepo: true, repoRoot: '/workspace/repo', defaultBranch: 'main' })),
      beginWorktreeProvisioning: concurrentBegin,
    });
    const concurrentResult = await runSessionCreateAndEnqueue(
      baseRequest({ worktree: { workingDir: '/workspace/repo', recoveryKey: 'rec-concurrent-input' } }),
      concurrentResumePorts,
    );
    expect(concurrentResult.status).toBe('accepted');
    expect(concurrentResult.workDir).toBe('/workspace/repo');
    expect(concurrentResult.worktreeProvisioning).toBeUndefined();
    expect(concurrentBegin).toHaveBeenCalledOnce();

    const transientResolvePorts = createDispatchBackedSessionCreateAndEnqueuePorts({
      modelGroupNoteText,
      assertOwnerCurrent: vi.fn(),
      getExistingSession: vi.fn(async () => null),
      dispatchLocal: vi.fn(async (channel) => {
        if (channel === 'model-groups:resolve') {
          throw new Error('[BACKPRESSURE] temporary model-group overload');
        }
        return null;
      }),
      getWorktreeProvisioning: () => null,
      hasAcceptedInput: async () => false,
    });
    await expect(
      runSessionCreateAndEnqueue(
        baseRequest({
          model: '',
          modelRoute: { routeId: 'route-1', isSourceRoute: true },
        }),
        transientResolvePorts,
      ),
    ).rejects.toThrow('BACKPRESSURE');

    let movedReads = 0;
    const movedBegin = vi.fn(async () => ({ state: 'provisioning' as const }));
    const movedDirPorts = makePorts({
      getExistingSession: vi.fn(async () => {
        movedReads += 1;
        return {
          id: 'session-atomic-1',
          status: 'active',
          agentKind: 'claude-code',
          model: 'claude-sonnet-4-6',
          workingDir: movedReads <= 2 ? '/workspace/repo' : '/workspace/other-repo',
          projectDir: movedReads <= 2 ? '/workspace/repo' : '/workspace/other-repo',
          worktreePath: null,
        };
      }),
      hasAcceptedInput: vi.fn(async () => false),
      getWorktreeProvisioningStatus: vi.fn(() => null),
      detectWorktreeCwd: vi.fn(async () => ({ isGitRepo: true, repoRoot: '/workspace/repo', defaultBranch: 'main' })),
      beginWorktreeProvisioning: movedBegin,
    });
    await expect(
      runSessionCreateAndEnqueue(
        baseRequest({ worktree: { workingDir: '/workspace/repo', recoveryKey: 'rec-moved-dir' } }),
        movedDirPorts,
      ),
    ).rejects.toThrow('[WORKTREE_UNAVAILABLE] Worktree directory does not match existing session');
    expect(movedBegin).not.toHaveBeenCalled();

    const transientBindPorts = makePorts({
      getExistingSession: vi.fn(async () => ({
        id: 'session-atomic-1',
        status: 'active',
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        workingDir: '/workspace/repo',
        projectDir: '/workspace/repo',
        worktreePath: null,
      })),
      hasAcceptedInput: vi.fn(async () => false),
      getWorktreeProvisioningStatus: vi.fn(() => null),
      detectWorktreeCwd: vi.fn(async () => ({ isGitRepo: true, repoRoot: '/workspace/repo', defaultBranch: 'main' })),
      beginWorktreeProvisioning: vi.fn(async () => {
        throw new Error('SQLITE_BUSY');
      }),
    });
    await expect(
      runSessionCreateAndEnqueue(
        baseRequest({ worktree: { workingDir: '/workspace/repo', recoveryKey: 'rec-busy-bind' } }),
        transientBindPorts,
      ),
    ).rejects.toThrow('REMOTE_OPTIMISTIC_SESSION_STATE_UNAVAILABLE: worktree binding unavailable');

    const assertOwner = vi.fn();
    const reconcileMock = vi.fn(async () => {});
    const retryProvisioningMock = vi.fn(async () => ({ ok: true }));
    const dispatchPorts = createDispatchBackedSessionCreateAndEnqueuePorts({
      modelGroupNoteText,
      assertOwnerCurrent: assertOwner,
      getExistingSession: async () => null,
      dispatchLocal: async () => ({}),
      getWorktreeProvisioning: () => ({
        getSnapshot: () => ({ status: 'failed' }),
        enforceLockIfBlocked: () => true,
        reconcileForCurrentOwner: reconcileMock,
        retryProvisioning: retryProvisioningMock,
      }),
      hasAcceptedInput: async () => false,
    });
    await expect(dispatchPorts.retryWorktreeProvisioning?.('session-atomic-1')).resolves.toEqual({ ok: true });
    expect(reconcileMock).toHaveBeenCalledWith(assertOwner);
    expect(retryProvisioningMock).toHaveBeenCalledWith('session-atomic-1', assertOwner, { waitForCompletion: false });

    const staleBaseRepoPorts = makePorts({
      getExistingSession: vi.fn(async () => ({
        id: 'session-atomic-1',
        status: 'active',
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        workingDir: '/workspace/repo',
        projectDir: '/workspace/repo',
        worktreePath: null,
      })),
      hasAcceptedInput: vi.fn(async () => false),
      getWorktreeProvisioningStatus: vi.fn(() => null),
      detectWorktreeCwd: vi.fn(async () => ({ isGitRepo: true, repoRoot: '/workspace/new-repo', defaultBranch: 'main' })),
      beginWorktreeProvisioning: vi.fn(async () => ({ state: 'provisioning' as const })),
    });
    await expect(
      runSessionCreateAndEnqueue(
        baseRequest({
          worktree: {
            workingDir: '/workspace/repo',
            baseRepo: '/workspace/old-repo',
            recoveryKey: 'rec-stale-base',
          },
        }),
        staleBaseRepoPorts,
      ),
    ).rejects.toThrow('[WORKTREE_UNAVAILABLE] Worktree base repository does not match detected repository');

    const failedMovedRetry = vi.fn(async () => ({ ok: true as const }));
    const failedMovedPorts = makePorts({
      getExistingSession: vi.fn(async () => ({
        id: 'session-atomic-1',
        status: 'active',
        agentKind: 'claude-code',
        model: 'claude-sonnet-4-6',
        workingDir: '/workspace/other-repo',
        projectDir: '/workspace/other-repo',
        worktreePath: null,
      })),
      hasAcceptedInput: vi.fn(async () => false),
      getWorktreeProvisioningStatus: vi.fn(() => 'failed' as const),
      retryWorktreeProvisioning: failedMovedRetry,
    });
    await expect(
      runSessionCreateAndEnqueue(
        baseRequest({
          worktree: { workingDir: '/workspace/repo', recoveryKey: 'rec-failed-moved' },
        }),
        failedMovedPorts,
      ),
    ).rejects.toThrow('[WORKTREE_UNAVAILABLE] Worktree directory does not match existing session');
    expect(failedMovedRetry).not.toHaveBeenCalled();
  });

  it.each([
    { selection: 'explicit group', isSourceRoute: false, model: '', device: 'desk-2' },
    { selection: 'saved source', isSourceRoute: true, model: 'saved', device: 'desk-2' },
    { selection: 'host-local source', isSourceRoute: true, model: 'saved', device: undefined },
    { selection: 'explicit group with remote Pi', isSourceRoute: false, model: '', device: 'desk-2', pi: true },
    { selection: 'saved source with remote Pi', isSourceRoute: true, model: 'saved', device: 'desk-2', pi: true },
  ])('persists the $selection decision once after acceptance, including a concurrent retry', async ({ isSourceRoute, model, device, pi }) => {
    const route = pi
      ? { agentKind: 'pi', providerId: 'work', model: 'astra', agentDeviceId: device } as const
      : { agentKind: 'codex', providerId: 'work', model: 'astra', effort: 'high', agentDeviceId: device } as const;
    const sourceName = pi ? 'Daily' : 'Work';
    const result: ModelGroupResolveResult = {
      outcome: 'routed', decisionId: 'decision', groupName: 'Daily', modelName: 'Astra', sourceName,
      route, why: 'autoBalance', quota: null,
      trace: pi ? [{ ...route, modelName: 'Astra', sourceName, state: 'picked', why: 'autoBalance', quota: null }] : [],
    };
    const request = baseRequest({ model, modelRoute: { routeId: 'daily', isSourceRoute } });
    const createNote = vi.fn(async () => undefined);
    const inputs: string[] = [];
    const order: string[] = [];
    let session: { id: string } | null = null;
    const ports = createDispatchBackedSessionCreateAndEnqueuePorts({
      modelGroupNoteText,
      assertOwnerCurrent: vi.fn(),
      getExistingSession: async () => session,
      getWorktreeProvisioning: () => null,
      hasAcceptedInput: async (_, clientId) => inputs.includes(clientId),
      async dispatchLocal(channel, args) {
        order.push(channel);
        if (channel === 'model-groups:resolve') return modelGroupResolveResultForRemote(result);
        if (channel === 'maker:create-session') {
          session = args[0] as { id: string };
          return { sessionId: session.id, session };
        }
        if (channel === 'maker:input:enqueue') inputs.push((args[1] as { clientId: string }).clientId);
        if (channel === 'model-groups:route-note') {
          const { sessionId, note } = args[0] as { sessionId: string; note: unknown };
          const sanitized = sanitizeModelGroupRouteNote(note);
          if (!sanitized) throw new Error('invalid note');
          await acceptModelGroupRouteNote({
            sessionExists: async id => id === session?.id,
            firstUserMessageAt: async () => inputs.includes(request.firstMessage.clientId) ? 1000 : null,
            createNote, sleep: async () => undefined,
          }, sessionId, sanitized, () => true);
        }
        return {};
      },
    });
    const receipts = await Promise.all([runSessionCreateAndEnqueue(request, ports), runSessionCreateAndEnqueue(request, ports)]);
    expect(receipts[0]).toMatchObject({ status: 'accepted', modelRouteApplied: true, session: { model: 'astra' } });
    expect(receipts[1].status).toBe('accepted');
    if (pi) {
      expect(receipts[0].agentKind).toBe('pi');
      expect(inputs).toContain(request.firstMessage.clientId);
    } else {
      expect(inputs).toEqual([request.firstMessage.clientId, request.firstMessage.clientId]);
    }
    expect(order.filter(channel => channel === 'maker:create-session')).toHaveLength(1);
    expect(order.filter(channel => channel.startsWith('model-groups:'))).toEqual([
      'model-groups:resolve', 'model-groups:bind-session', 'model-groups:commit', 'model-groups:route-note',
    ]);
    expect(order.indexOf('model-groups:route-note')).toBeGreaterThan(order.indexOf('maker:input:enqueue'));
    expect(createNote).toHaveBeenCalledExactlyOnceWith(request.id, {
      clientId: `model-group-route:${request.id}`,
      createdAt: 1001,
      note: {
        pluginName: 'Daily', outcome: 'routed', source: 'model-group',
        ...(pi ? { modelName: 'Astra · Daily · Studio · Pi' } : {
          effort: 'high',
          modelName: device ? 'Astra · Work · Studio · Codex' : 'Astra · Work · Codex',
        }),
        reason: i18n.t('modelGroups.why.autoBalance'),
      },
    });
  });

  it('localizes the first route note with the mobile request uiLanguage', async () => {
    const result: ModelGroupResolveResult = {
      outcome: 'routed', groupName: 'Daily', modelName: 'Astra', sourceName: 'Work',
      route: { agentKind: 'codex', providerId: 'work', model: 'astra', agentDeviceId: 'desk-2' },
      why: 'autoBalance', quota: null, trace: [],
    };
    const dispatchedNotes: unknown[] = [];
    const ports = createDispatchBackedSessionCreateAndEnqueuePorts({
      modelGroupNoteText: {
        t: i18n.t,
        locale: i18n.getResolvedMainLocale,
        locationName: (id, locale) => id === 'desk-2'
          ? locale === 'zh-CN' ? '工作室' : 'Studio'
          : locale === 'zh-CN' ? '未知设备' : 'Unknown',
      },
      assertOwnerCurrent: vi.fn(),
      getExistingSession: async () => null,
      getWorktreeProvisioning: () => null,
      hasAcceptedInput: async () => false,
      async dispatchLocal(channel, args) {
        if (channel === 'model-groups:resolve') return modelGroupResolveResultForRemote(result);
        if (channel === 'model-groups:route-note') {
          dispatchedNotes.push(sanitizeModelGroupRouteNote((args[0] as { note: unknown }).note));
        }
        if (channel === 'maker:create-session') {
          const opts = args[0] as { id: string };
          return { sessionId: opts.id, session: { id: opts.id, status: 'active' } };
        }
        if (channel === 'maker:input:enqueue') return { sessionId: String(args[0]) };
        return {};
      },
    });
    await runSessionCreateAndEnqueue(baseRequest({
      firstMessage: { ...baseRequest().firstMessage, uiLanguage: 'zh-CN' },
      modelRoute: { routeId: 'daily' },
    }), ports);
    await vi.waitFor(() => expect(dispatchedNotes).toHaveLength(1));
    expect(dispatchedNotes[0]).toMatchObject({
      modelName: 'Astra · Work · 工作室 · Codex',
      reason: i18n.t('modelGroups.why.autoBalance', 'zh-CN'),
    });
  });

  it('does not announce a fallback or a route whose owner changed during enqueue', async () => {
    let current = true;
    const ports = makePorts({
      assertOwnerCurrent: () => { if (!current) throw new Error('owner changed'); },
      resolveModelGroup: vi.fn()
        .mockResolvedValueOnce({ outcome: 'missing' })
        .mockResolvedValueOnce({ outcome: 'unavailable' })
        .mockResolvedValueOnce({ outcome: 'routed', model: 'astra' }),
    });
    const request = baseRequest({ modelRoute: { routeId: 'daily' } });
    await runSessionCreateAndEnqueue(request, ports);
    await runSessionCreateAndEnqueue(request, ports);
    vi.mocked(ports.enqueueInput).mockImplementationOnce(async () => { current = false; return {}; });
    await expect(runSessionCreateAndEnqueue(request, ports)).rejects.toThrow('owner changed');
    expect(ports.writeModelGroupRouteNote).not.toHaveBeenCalled();
  });

  it('never announces a rejected input or a direct model and never retries an accepted input on note failure', async () => {
    const writeModelGroupRouteNote = vi.fn().mockRejectedValue(Object.assign(new Error('private details'), { code: 'ECONNRESET' }));
    const ports = makePorts({
      resolveModelGroup: async () => ({ outcome: 'routed', agentDeviceId: 'desk-2', model: 'astra' }),
      applyModelGroupBinding: async () => undefined,
      writeModelGroupRouteNote,
    });
    const request = baseRequest({ modelRoute: { routeId: 'daily' } });
    vi.mocked(ports.enqueueInput).mockRejectedValueOnce(new Error('queue rejected'));
    await expect(runSessionCreateAndEnqueue(request, ports)).rejects.toThrow('queue rejected');
    await runSessionCreateAndEnqueue(baseRequest(), ports);
    expect(writeModelGroupRouteNote).not.toHaveBeenCalled();
    await expect(runSessionCreateAndEnqueue(request, ports)).resolves.toMatchObject({ status: 'accepted', modelRouteApplied: true });
    expect(writeModelGroupRouteNote).toHaveBeenCalledOnce();
    expect(ports.enqueueInput).toHaveBeenCalledTimes(3);
    expect(warn).toHaveBeenCalledWith('session create model group route note failed %j', { code: 'ECONNRESET' });
  });

  it('binds a routed ACP model group before creating the session and commits only after create succeeds', async () => {
    const order: string[] = [];
    let failCreate = false;
    const dispatchLocal = vi.fn(async (channel: string, args: unknown[]) => {
      order.push(channel);
      if (channel === 'model-groups:resolve') {
        return {
          outcome: 'routed',
          decisionId: 'dec-acp-1',
          route: {
            agentKind: 'acp',
            providerId: 'acp-plugin:test:engine',
            model: 'dsh-v1',
            accountId: 'acct-b',
          },
        };
      }
      if (channel === 'maker:create-session') {
        if (failCreate) throw new Error('start failed');
        const opts = args[0] as { id: string; workingDir?: string };
        return {
          sessionId: opts.id,
          agentKind: 'acp',
          workDir: opts.workingDir ?? '/workspace/repo',
          session: { id: opts.id, status: 'active', agentKind: 'acp' },
        };
      }
      if (channel === 'maker:input:enqueue') {
        return { sessionId: String(args[0]), pendingQueue: [] };
      }
      return undefined;
    });
    const ports = createDispatchBackedSessionCreateAndEnqueuePorts({
      modelGroupNoteText,
      assertOwnerCurrent: vi.fn(),
      getExistingSession: vi.fn(async () => null),
      dispatchLocal,
      getWorktreeProvisioning: () => null,
      hasAcceptedInput: vi.fn(async () => false),
    });

    await runSessionCreateAndEnqueue(
      baseRequest({
        agentKind: 'acp',
        model: 'dsh-v1',
        providerId: 'acp-plugin:test:engine',
        modelRoute: { routeId: 'daily', isSourceRoute: false },
      }),
      ports,
    );

    expect(order).toEqual([
      'model-groups:resolve',
      'model-groups:bind-session',
      'maker:create-session',
      'model-groups:commit',
      'maker:input:enqueue',
    ]);
    expect(dispatchLocal).toHaveBeenCalledWith('model-groups:bind-session', [
      expect.objectContaining({
        sessionId: 'session-atomic-1',
        selection: { type: 'route', id: 'daily' },
        route: expect.objectContaining({
          agentKind: 'acp',
          providerId: 'acp-plugin:test:engine',
          model: 'dsh-v1',
          accountId: 'acct-b',
        }),
      }),
    ]);

    order.length = 0;
    failCreate = true;
    await expect(
      runSessionCreateAndEnqueue(
        baseRequest({
          id: 'session-atomic-2',
          agentKind: 'acp',
          model: 'dsh-v1',
          providerId: 'acp-plugin:test:engine',
          modelRoute: { routeId: 'daily', isSourceRoute: false },
        }),
        ports,
      ),
    ).rejects.toThrow('start failed');
    expect(order).toEqual([
      'model-groups:resolve',
      'model-groups:bind-session',
      'maker:create-session',
      'model-groups:unbind-session',
    ]);
    expect(dispatchLocal).toHaveBeenCalledWith('model-groups:unbind-session', [
      { sessionId: 'session-atomic-2' },
    ]);
  });

  it('rolls back prebound model-group binding when deferred creation or enqueue fails, but keeps binding when session survives or owner changes', async () => {
    const deleteUnsentSession = vi.fn(async () => true);
    const unbindModelGroupSession = vi.fn(async () => undefined);
    const route = {
      outcome: 'routed' as const,
      decisionId: 'dec-rollback',
      route: {
        agentKind: 'acp',
        providerId: 'acp-plugin:test:engine',
        model: 'dsh-v1',
        accountId: 'acct-b',
      },
    };
    const request = baseRequest({
      id: 'session-rollback-prebound',
      agentKind: 'acp',
      model: 'dsh-v1',
      providerId: 'acp-plugin:test:engine',
      modelRoute: { routeId: 'daily', isSourceRoute: false },
    });

    const deferredRequest = baseRequest({
      id: 'session-rollback-prebound-deferred',
      agentKind: 'codex',
      model: 'gpt-5.4',
      providerId: 'openai',
      modelRoute: { routeId: 'daily', isSourceRoute: false },
    });
    const deferredRoute = {
      outcome: 'routed' as const,
      decisionId: 'dec-rollback-deferred',
      route: {
        agentKind: 'codex',
        providerId: 'openai',
        model: 'gpt-5.4',
      },
    };
    const deferredFailPorts = makePorts({
      resolveModelGroup: vi.fn(async () => deferredRoute),
      bindModelGroupSession: vi.fn(async () => true),
      unbindModelGroupSession: vi.fn(async () => { throw new Error('unbind best effort'); }),
      prepareDeferredSession: vi.fn(async () => { throw new Error('prepare failed'); }),
    });
    await expect(runSessionCreateAndEnqueue(deferredRequest, deferredFailPorts)).rejects.toThrow('prepare failed');
    expect(deferredFailPorts.unbindModelGroupSession).toHaveBeenCalledExactlyOnceWith('session-rollback-prebound-deferred');

    const enqueueFailPorts = makePorts({
      resolveModelGroup: vi.fn(async () => route),
      bindModelGroupSession: vi.fn(async () => true),
      unbindModelGroupSession,
      applyModelGroupBinding: vi.fn(async () => undefined),
      deleteUnsentSession,
      enqueueInput: vi.fn(async () => { throw new Error('enqueue failed'); }),
    });
    await expect(runSessionCreateAndEnqueue(request, enqueueFailPorts)).rejects.toThrow('enqueue failed');
    expect(deleteUnsentSession).toHaveBeenCalledExactlyOnceWith('session-rollback-prebound');
    expect(unbindModelGroupSession).toHaveBeenCalledExactlyOnceWith('session-rollback-prebound');

    for (const deleteImpl of [
      undefined,
      vi.fn(async () => false),
      vi.fn(async () => { throw new Error('db busy'); }),
    ]) {
      const keepBindingUnbind = vi.fn(async () => undefined);
      const survivingPorts = makePorts({
        resolveModelGroup: vi.fn(async () => route),
        bindModelGroupSession: vi.fn(async () => true),
        unbindModelGroupSession: keepBindingUnbind,
        applyModelGroupBinding: vi.fn(async () => undefined),
        deleteUnsentSession: deleteImpl,
        enqueueInput: vi.fn(async () => { throw new Error('enqueue failed'); }),
      });
      await expect(runSessionCreateAndEnqueue(request, survivingPorts)).rejects.toThrow('enqueue failed');
      expect(keepBindingUnbind).not.toHaveBeenCalled();
    }

    let ownerCurrent = true;
    const ownerChangedUnbind = vi.fn(async () => undefined);
    const ownerChangedPorts = makePorts({
      assertOwnerCurrent: () => {
        if (!ownerCurrent) throw new Error('[OWNER_CHANGED] switched');
      },
      resolveModelGroup: vi.fn(async () => route),
      bindModelGroupSession: vi.fn(async () => true),
      unbindModelGroupSession: ownerChangedUnbind,
      createSession: vi.fn(async () => {
        ownerCurrent = false;
        throw new Error('create failed after owner switch');
      }),
    });
    await expect(runSessionCreateAndEnqueue(request, ownerChangedPorts)).rejects.toThrow('create failed after owner switch');
    expect(ownerChangedUnbind).not.toHaveBeenCalled();

    let persistedAfterCreateFail = false;
    const survivingCreateUnbind = vi.fn(async () => undefined);
    const survivingCreatePorts = makePorts({
      prepareDeferredSession: undefined,
      getExistingSession: vi.fn(async () => (persistedAfterCreateFail
        ? { id: 'session-rollback-prebound', status: 'active', agentKind: 'claude-code', model: 'claude-sonnet-4-6', workingDir: '/workspace/repo', worktreePath: null }
        : null)),
      resolveModelGroup: vi.fn(async () => route),
      bindModelGroupSession: vi.fn(async () => true),
      unbindModelGroupSession: survivingCreateUnbind,
      createSession: vi.fn(async () => {
        persistedAfterCreateFail = true;
        throw new Error('runtime failed after DB insert');
      }),
    });
    await expect(runSessionCreateAndEnqueue(request, survivingCreatePorts)).rejects.toThrow('runtime failed after DB insert');
    expect(survivingCreateUnbind).not.toHaveBeenCalled();

    const probeFailUnbind = vi.fn(async () => undefined);
    let createAttempted = false;
    const probeFailPorts = makePorts({
      prepareDeferredSession: undefined,
      getExistingSession: vi.fn(async () => {
        if (createAttempted) throw new Error('db lookup failed');
        return null;
      }),
      resolveModelGroup: vi.fn(async () => route),
      bindModelGroupSession: vi.fn(async () => true),
      unbindModelGroupSession: probeFailUnbind,
      createSession: vi.fn(async () => {
        createAttempted = true;
        throw new Error('create failed');
      }),
    });
    await expect(runSessionCreateAndEnqueue(request, probeFailPorts)).rejects.toThrow('create failed');
    expect(probeFailUnbind).not.toHaveBeenCalled();

    let bindAttempts = 0;
    const retryBindDispatch = vi.fn(async (channel: string) => {
      if (channel === 'model-groups:resolve') return route;
      if (channel === 'model-groups:bind-session') {
        bindAttempts += 1;
        if (bindAttempts === 1) throw new Error('prebind transient error');
        return { ok: true };
      }
      if (channel === 'model-groups:commit') return { ok: true };
      if (channel === 'maker:create-session') {
        return {
          workDir: '/workspace/repo',
          session: {
            id: 'session-retry-bind-rollback',
            status: 'active',
            agentKind: 'acp',
            model: 'dsh-v1',
            workingDir: '/workspace/repo',
          },
        };
      }
      if (channel === 'maker:input:enqueue') {
        throw new Error('original enqueue failure');
      }
      return { ok: true };
    });
    const retryBindDelete = vi.fn(async () => true);
    const retryBindPorts = createDispatchBackedSessionCreateAndEnqueuePorts({
      modelGroupNoteText,
      assertOwnerCurrent: vi.fn(),
      getExistingSession: vi.fn(async () => null),
      getWorktreeProvisioning: () => null,
      hasAcceptedInput: vi.fn(async () => false),
      deleteUnsentSession: retryBindDelete,
      dispatchLocal: retryBindDispatch,
    });
    await expect(
      runSessionCreateAndEnqueue(
        baseRequest({
          id: 'session-retry-bind-rollback',
          agentKind: 'acp',
          model: 'dsh-v1',
          providerId: 'acp-plugin:test:engine',
          modelRoute: { routeId: 'daily', isSourceRoute: false },
        }),
        retryBindPorts,
      ),
    ).rejects.toThrow('original enqueue failure');
    expect(retryBindDelete).toHaveBeenCalledExactlyOnceWith('session-retry-bind-rollback');
    expect(
      retryBindDispatch.mock.calls.filter(([ch]) => ch === 'model-groups:unbind-session'),
    ).toEqual([['model-groups:unbind-session', [{ sessionId: 'session-retry-bind-rollback' }]]]);

    const bothBindFailDispatch = vi.fn(async (channel: string) => {
      if (channel === 'model-groups:resolve') return route;
      if (channel === 'model-groups:bind-session') {
        throw new Error('bind always fails');
      }
      if (channel === 'model-groups:commit') return { ok: true };
      if (channel === 'maker:create-session') {
        return {
          workDir: '/workspace/repo',
          session: {
            id: 'session-both-bind-fail',
            status: 'active',
            agentKind: 'acp',
            model: 'dsh-v1',
            workingDir: '/workspace/repo',
          },
        };
      }
      if (channel === 'maker:input:enqueue') {
        throw new Error('enqueue failure without binding');
      }
      return { ok: true };
    });
    const bothBindFailDelete = vi.fn(async () => true);
    const bothBindFailPorts = createDispatchBackedSessionCreateAndEnqueuePorts({
      modelGroupNoteText,
      assertOwnerCurrent: vi.fn(),
      getExistingSession: vi.fn(async () => null),
      getWorktreeProvisioning: () => null,
      hasAcceptedInput: vi.fn(async () => false),
      deleteUnsentSession: bothBindFailDelete,
      dispatchLocal: bothBindFailDispatch,
    });
    await expect(
      runSessionCreateAndEnqueue(
        baseRequest({
          id: 'session-both-bind-fail',
          agentKind: 'acp',
          model: 'dsh-v1',
          providerId: 'acp-plugin:test:engine',
          modelRoute: { routeId: 'daily', isSourceRoute: false },
        }),
        bothBindFailPorts,
      ),
    ).rejects.toThrow('enqueue failure without binding');
    expect(bothBindFailDelete).toHaveBeenCalledExactlyOnceWith('session-both-bind-fail');
    expect(
      bothBindFailDispatch.mock.calls.filter(([ch]) => ch === 'model-groups:unbind-session'),
    ).toEqual([]);

    const concurrentDelete = vi.fn(async () => true);
    const concurrentUnbind = vi.fn(async () => undefined);
    const concurrentPorts = makePorts({
      prepareDeferredSession: undefined,
      getExistingSession: vi.fn(async () => null),
      resolveModelGroup: vi.fn(async () => route),
      bindModelGroupSession: vi.fn(async () => true),
      unbindModelGroupSession: concurrentUnbind,
      applyModelGroupBinding: vi.fn(async () => ({ bound: false })),
      createSession: vi.fn(async () => ({
        sessionId: 'session-concurrent-existing',
        agentKind: 'acp',
        workDir: '/workspace/repo',
        session: { id: 'session-concurrent-existing', status: 'active', agentKind: 'acp' },
        created: false,
      })),
      deleteUnsentSession: concurrentDelete,
      enqueueInput: vi.fn(async () => {
        throw new Error('enqueue failed on reused session');
      }),
    });
    await expect(
      runSessionCreateAndEnqueue(
        baseRequest({
          id: 'session-concurrent-existing',
          agentKind: 'acp',
          model: 'dsh-v1',
          providerId: 'acp-plugin:test:engine',
          modelRoute: { routeId: 'daily', isSourceRoute: false },
        }),
        concurrentPorts,
      ),
    ).rejects.toThrow('enqueue failed on reused session');
    expect(concurrentDelete).not.toHaveBeenCalled();
    expect(concurrentUnbind).not.toHaveBeenCalled();
  });

  it('forwards routed modelGroup into create-session and deferred payloads so session creation logs model-group provenance accurately', async () => {
    const handlers = new Map<string, (...args: unknown[]) => unknown>();
    const registry: IpcHandlerRegistry = {
      handle: (channel, listener) => {
        handlers.set(channel, listener as (...args: unknown[]) => unknown);
      },
    };
    const logCreateSession = vi.fn();
    registerMakerSessionCreateHandler(registry, {
      bootstrapSession: vi.fn(async (opts) => ({
        session: {
          id: opts.id ?? 'created',
          agentKind: opts.agentKind,
          workDir: opts.workingDir,
          capabilities: {},
        },
        didCreateSessionRow: true,
        didInjectOrcaInstructions: false,
        didInjectProjectContext: false,
      })),
      markOrcaRoleIfNeeded: vi.fn(async () => {}),
      markKnownNonOrcaIfApplicable: vi.fn(),
      sendWorkerReadyMessage: vi.fn(),
      notifyPluginSessionCreated: vi.fn(),
      broadcastSessionCreated: vi.fn(),
      logCreateSession,
      warnStderr: vi.fn(),
    });
    const invokeCreateSession = async (opts: Record<string, unknown>) => {
      const handler = handlers.get(MAKER_INVOKE.CREATE_SESSION);
      const res = (await handler!({}, opts)) as { sessionId: string; agentKind: string; workDir: string };
      return {
        sessionId: res.sessionId,
        agentKind: res.agentKind,
        workDir: res.workDir,
        session: { id: res.sessionId, status: 'active', workingDir: res.workDir, agentKind: res.agentKind },
      };
    };

    const remoteGroupPorts = makePorts({
      resolveModelGroup: vi.fn(async () => ({
        outcome: 'routed',
        agentKind: 'codex',
        providerId: 'openai',
        model: 'gpt-5.4',
        agentDeviceId: 'studio-1',
        decisionId: 'dec-remote',
      })),
      applyModelGroupBinding: vi.fn(async () => undefined),
      createSession: vi.fn(invokeCreateSession),
    });
    await runSessionCreateAndEnqueue(
      baseRequest({
        id: 'session-group-remote',
        model: '',
        modelRoute: { routeId: 'smart-daily', isSourceRoute: false },
      }),
      remoteGroupPorts,
    );
    expect(remoteGroupPorts.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'session-group-remote',
        providerId: 'openai',
        agentDeviceId: 'studio-1',
        modelGroup: 'smart-daily',
      }),
    );
    expect(logCreateSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        providerId: 'openai',
        agentDeviceId: 'studio-1',
        routeSource: 'model-group',
      }),
    );

    const pluginGroupPorts = makePorts({
      resolveModelGroup: vi.fn(async () => ({
        outcome: 'routed',
        agentKind: 'acp',
        providerId: 'acp-plugin:demo:harness',
        model: 'default',
        decisionId: 'dec-acp',
      })),
      applyModelGroupBinding: vi.fn(async () => undefined),
      createSession: vi.fn(invokeCreateSession),
    });
    await runSessionCreateAndEnqueue(
      baseRequest({
        id: 'session-group-acp',
        model: '',
        modelRoute: { routeId: 'smart-acp', isSourceRoute: false },
      }),
      pluginGroupPorts,
    );
    expect(logCreateSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        providerId: 'acp-plugin:demo:harness',
        agentDeviceId: null,
        routeSource: 'model-group',
      }),
    );

    const deferredGroupPorts = makePorts({
      resolveModelGroup: vi.fn(async () => ({
        outcome: 'routed',
        agentKind: 'codex',
        providerId: 'openai',
        model: 'gpt-5.4',
        decisionId: 'dec-local',
      })),
      applyModelGroupBinding: vi.fn(async () => undefined),
    });
    await runSessionCreateAndEnqueue(
      baseRequest({
        id: 'session-group-deferred',
        model: '',
        modelRoute: { routeId: 'smart-local', isSourceRoute: false },
      }),
      deferredGroupPorts,
    );
    expect(deferredGroupPorts.prepareDeferredSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'session-group-deferred',
        modelGroup: 'smart-local',
      }),
    );

    const fallbackDirectPorts = makePorts({
      prepareDeferredSession: undefined,
      resolveModelGroup: vi.fn(async () => ({ outcome: 'unavailable' })),
      createSession: vi.fn(invokeCreateSession),
    });
    await runSessionCreateAndEnqueue(
      baseRequest({
        id: 'session-group-unrouted',
        agentKind: 'codex',
        model: 'gpt-5.4',
        providerId: 'openai',
        modelRoute: { routeId: 'smart-unavailable', isSourceRoute: false },
      }),
      fallbackDirectPorts,
    );
    const fallbackPayload = (fallbackDirectPorts.createSession as ReturnType<typeof vi.fn>).mock.calls[0][0] as Record<string, unknown>;
    expect(fallbackPayload).not.toHaveProperty('modelGroup');
    expect(logCreateSession).toHaveBeenLastCalledWith(
      expect.objectContaining({
        providerId: 'openai',
        agentDeviceId: null,
        routeSource: 'direct',
      }),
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
