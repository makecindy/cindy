import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DeviceLinkError } from '@cindy/device-link';

vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
    removeItem: vi.fn(async () => undefined),
    getAllKeys: vi.fn(async () => []),
  },
}));
import type { MobileMakerTransport } from '@/device-link/mobileMakerTransport';
import { OutboxCreationError } from '@/device-link/remoteStatus';
import type { DurableOutboxRecord } from '@/session/durableOutbox';
import { createMobileOutboxCreationHandlers } from '@/session/mobileOutboxCreation';
import { buildOutboxItem } from '@/session/sessionOutbox';
import type { QueuedRemoteMessage, RemoteSession } from '@/session/types';

function makeDraft(overrides: Partial<NonNullable<DurableOutboxRecord['creation']>['draft']> = {}) {
  return {
    agentKind: 'codex' as const,
    workspaceKind: 'project' as const,
    workingDir: '/repo/app',
    model: 'gpt-5',
    providerId: 'openai',
    effort: 'medium',
    permissionMode: 'ask',
    fastMode: false,
    firstMessage: 'hello',
    ...overrides,
  };
}

function makeRecord(
  creationOverrides: Partial<NonNullable<DurableOutboxRecord['creation']>> = {},
  recordOverrides: Partial<DurableOutboxRecord> = {},
): DurableOutboxRecord {
  return {
    version: 1,
    accountId: 'official:user-1',
    deviceId: 'pc-1',
    createdAt: 1_000,
    state: 'queued',
    uploads: [],
    creation: {
      draft: makeDraft(),
      needsHostCreation: true,
      deviceName: 'Mac Studio',
      planModeArm: false,
      restorePermissionMode: null,
      ...creationOverrides,
    },
    item: buildOutboxItem({
      clientId: 'client-1',
      sessionId: 'sess-1',
      text: 'hello',
      permissionModeAtSend: 'ask',
      readyAttachments: [],
      claimedUploads: [],
    }),
    ...recordOverrides,
  };
}

function makeMockHarness(initial: DurableOutboxRecord) {
  let stored: DurableOutboxRecord = initial;
  const sessionStore = {
    getSessions: vi.fn<() => RemoteSession[]>(() => []),
    getDeviceIdentity: vi.fn(() => [{ deviceId: 'pc-2', name: 'Linux Box' }]),
    applySessionPatch: vi.fn(),
    upsertDeviceSession: vi.fn(),
  };
  const seedSessionHandoff = vi.fn();
  const registerPrecreatedWorktree = vi.fn(async () => true);
  const forgetPrecreatedWorktree = vi.fn(async () => undefined);
  const confirmAgentAuth = vi.fn(async () => ({ unauthenticated: false, fresh: null as never }));
  const getCachedCapabilities = vi.fn(() => null);
  const resolveModelGroup = vi.fn();
  const applyModelGroupResult = vi.fn(async () => undefined);
  const enableOrca = vi.fn(async () => ({ workerSessionId: 'worker-1' }));
  const rememberOrcaFailure = vi.fn();

  const host = {
    listProviders: vi.fn(async () => ({ providers: [], modelVisibilityOverrides: {} })),
    createSession: vi.fn(async (opts: { id?: string; workingDir?: string }) => ({
      sessionId: opts.id ?? 'sess-1',
      session: {
        id: opts.id ?? 'sess-1',
        workingDir: opts.workingDir ?? '/repo/app',
        status: 'active',
        source: null,
      },
    })),
    getSession: vi.fn(async () => null),
    getNewMakerWorktreeBranchPref: vi.fn(async (_baseRepo: string) => ({ baseRepo: '/repo', sourceBranch: 'release', revision: 1 })),
    patchSessionMeta: vi.fn(async () => ({ id: 'sess-1', status: 'deleted' })),
    worktree: {
      detectCwd: vi.fn(async () => ({
        isGitRepo: true,
        isInsideWorktree: false,
        gitInstalled: true,
        supportsRecoveryKeyDiscard: true,
        repoRoot: '/repo',
        currentBranch: 'main',
      })),
      suggestName: vi.fn(async () => ({ name: 'feature-wt' })),
      create: vi.fn(async (req: { recoveryKey?: string; sourceBranch: string }) => ({
        ok: true,
        meta: {
          sessionId: 'sess-1',
          name: 'feature-wt',
          baseRepo: '/repo',
          path: '/repo/.cindy-worktrees/feature-wt',
          branch: 'cindy/feature-wt',
          sourceBranch: req.sourceBranch,
          createdAt: '2026-12-07T00:00:00.000Z',
          recoveryKey: req.recoveryKey,
        },
      })),
      discardPrecreated: vi.fn(async () => ({ discarded: true })),
      cancelPrecreated: vi.fn(async () => ({ discarded: true })),
    },
  };

  const makerRecordsSeen: DurableOutboxRecord[] = [];
  const maker = vi.fn((record: DurableOutboxRecord) => {
    makerRecordsSeen.push(record);
    const assertRecordCurrent = () => {
      if (record !== stored) throw new Error('OUTBOX_STALE_WRITE');
    };
    return {
      ...host,
      listProviders: (...args: Parameters<typeof host.listProviders>) => {
        assertRecordCurrent();
        return host.listProviders(...args);
      },
      createSession: (...args: Parameters<typeof host.createSession>) => {
        assertRecordCurrent();
        return host.createSession(...args);
      },
      getSession: (...args: Parameters<typeof host.getSession>) => {
        assertRecordCurrent();
        return host.getSession(...args);
      },
      patchSessionMeta: (...args: Parameters<typeof host.patchSessionMeta>) => {
        assertRecordCurrent();
        return host.patchSessionMeta(...args);
      },
      worktree: {
        detectCwd: (...args: Parameters<typeof host.worktree.detectCwd>) => {
          assertRecordCurrent();
          return host.worktree.detectCwd(...args);
        },
        suggestName: (...args: Parameters<typeof host.worktree.suggestName>) => {
          assertRecordCurrent();
          return host.worktree.suggestName(...args);
        },
        create: (...args: Parameters<typeof host.worktree.create>) => {
          assertRecordCurrent();
          return host.worktree.create(...args);
        },
        discardPrecreated: (...args: Parameters<typeof host.worktree.discardPrecreated>) => {
          assertRecordCurrent();
          return host.worktree.discardPrecreated(...args);
        },
        cancelPrecreated: (...args: Parameters<typeof host.worktree.cancelPrecreated>) => {
          assertRecordCurrent();
          return host.worktree.cancelPrecreated(...args);
        },
      },
    } as unknown as MobileMakerTransport;
  });

  const updateRecord = vi.fn(async (patch: Partial<DurableOutboxRecord>) => {
    stored = { ...stored, ...patch };
    return stored;
  });

  const handlers = createMobileOutboxCreationHandlers({
    ownerAccountKey: 'official:user-1',
    isCurrent: () => true,
    canRun: () => true,
    hidden: () => false,
    getRecords: () => [stored],
    connectionEpochFor: () => 1,
    maker,
    sessionStore,
    seedSessionHandoff,
    registerPrecreatedWorktree,
    forgetPrecreatedWorktree,
    confirmAgentAuth,
    getCachedCapabilities,
    resolveModelGroup,
    applyModelGroupResult,
    enableOrca,
    rememberOrcaFailure,
    createSessionId: () => 'rotated-recovery-key-1234567890',
    now: () => 5_000,
  });

  return {
    get stored() {
      return stored;
    },
    set stored(value: DurableOutboxRecord) {
      stored = value;
    },
    host,
    maker,
    makerRecordsSeen,
    updateRecord,
    sessionStore,
    seedSessionHandoff,
    registerPrecreatedWorktree,
    forgetPrecreatedWorktree,
    confirmAgentAuth,
    resolveModelGroup,
    applyModelGroupResult,
    enableOrca,
    rememberOrcaFailure,
    handlers,
  };
}

describe('createMobileOutboxCreationHandlers', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it.each([
    ['remote', false], ['plugin', false], ['local', true], ['unresolved', true],
    ['retry', true], ['no-worktree', true], ['base-directory', true],
  ] as const)('only skips unsupported atomic worktree creation for a fresh fixed target (%s)', async (mode, shouldTry) => {
    const record = makeRecord({
      draft: makeDraft(mode === 'plugin'
        ? { pluginEngine: { providerId: 'acp-plugin:fixture', model: 'fixture', permissionMode: 'ask', effort: 'medium' } }
        : mode === 'local' ? {} : { agentDeviceId: 'other-host' }),
      ...(mode === 'retry' ? { hostCreateStarted: true } : {}),
      ...(mode === 'unresolved' ? { modelRoute: {
        routeId: 'route-1', isSourceRoute: false, keptModelName: 'gpt-5', resolved: false,
      } } : {}),
      ...(mode === 'no-worktree' ? {} : { worktree: {
        workingDir: '/repo/app', recoveryKey: 'recovery-key-1234567890', worktreeAccountId: 'official:user-1',
        ...(mode === 'base-directory' ? { fallbackToBaseDir: true } : {}),
      } }),
    });
    const harness = makeMockHarness(record);
    const atomic = vi.fn(async () => { throw new Error('[UNSUPPORTED_CAPABILITY] fixture'); });
    Object.assign(harness.host, { createSessionAndEnqueue: atomic });
    const result = await harness.handlers.createSessionAndEnqueue(record,
      { clientId: record.item.clientId, text: 'hello' } as QueuedRemoteMessage, harness.updateRecord);
    expect(result).toEqual({ kind: 'unsupported' });
    expect(atomic).toHaveBeenCalledTimes(shouldTry ? 1 : 0);
    if (!shouldTry) expect(harness.updateRecord).not.toHaveBeenCalled();
  });

  it('keeps the queued draft when the task computer no longer confirms its BYOK route', async () => {
    const selection = {
      providerId: 'acp-plugin:fixture:droid@byok-fixture', model: 'fixture-model',
      effort: 'max', permissionMode: 'ask',
    };
    const record = makeRecord({
      draft: makeDraft({ pluginEngine: selection, firstMessage: 'Keep my draft' }),
    }, { deviceId: 'computer-with-old-catalog' });
    const harness = makeMockHarness(record);

    await expect(harness.handlers.createMissingSession(record, harness.updateRecord)).rejects.toMatchObject({ failureKind: 'model' });
    expect(harness.host.createSession).not.toHaveBeenCalled();
    expect(harness.stored.creation?.draft).toMatchObject({ firstMessage: 'Keep my draft', pluginEngine: selection });
  });

  it('silently falls back to the project folder when deferred worktree detection is ineligible', async () => {
    const record = makeRecord({
      originalWorkingDir: '/plain/folder',
      worktree: {
        workingDir: '/plain/folder',
        recoveryKey: 'recovery-key-1234567890',
        worktreeAccountId: 'official:user-1',
      },
    }, {
      creation: undefined,
    });
    record.creation = {
      draft: makeDraft({ workingDir: '/plain/folder' }),
      needsHostCreation: true,
      deviceName: 'Mac Studio',
      planModeArm: false,
      restorePermissionMode: null,
      originalWorkingDir: '/plain/folder',
      worktree: {
        workingDir: '/plain/folder',
        recoveryKey: 'recovery-key-1234567890',
        worktreeAccountId: 'official:user-1',
      },
    };
    const harness = makeMockHarness(record);
    harness.host.worktree.detectCwd.mockResolvedValueOnce({
      isGitRepo: false,
      isInsideWorktree: false,
      gitInstalled: true,
      supportsRecoveryKeyDiscard: true,
      repoRoot: undefined as unknown as string,
      currentBranch: undefined as unknown as string,
    });

    const created = await harness.handlers.createMissingSession(harness.stored, harness.updateRecord);
    expect(created).toBe(true);
    expect(harness.host.worktree.create).not.toHaveBeenCalled();
    expect(harness.host.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'sess-1',
        workingDir: '/plain/folder',
      }),
    );
    expect(harness.host.createSession.mock.calls[0]?.[0]).not.toHaveProperty('projectDir');
    expect(harness.stored.creation?.worktree?.fallbackToBaseDir).toBe(true);
    expect(harness.stored.creation?.originalWorkingDir).toBeUndefined();
    expect(harness.stored.creation?.hostCreateStarted).toBe(true);
  });

  it('does not write to the main directory if a queued isolated task loses its repository', async () => {
    const harness = makeMockHarness(makeRecord({
      originalWorkingDir: '/repo',
      worktree: {
        workingDir: '/repo',
        baseRepo: '/repo',
        onDemand: true,
        recoveryKey: 'recovery-key-1234567890',
        worktreeAccountId: 'official:user-1',
      },
    }));
    harness.host.worktree.detectCwd.mockResolvedValueOnce({
      isGitRepo: false,
      isInsideWorktree: false,
      gitInstalled: true,
      supportsRecoveryKeyDiscard: true,
      repoRoot: '',
      currentBranch: '',
    });
    await expect(harness.handlers.createMissingSession(harness.stored, harness.updateRecord)).rejects.toThrow();
    expect(harness.host.createSession).not.toHaveBeenCalled();
  });

  it('discards an uncertain started worktree, rotates recoveryKey, and rebinds host across persistCreation writes', async () => {
    const record = makeRecord({
      originalWorkingDir: '/repo/app',
      worktree: {
        workingDir: '/repo/app',
        recoveryKey: 'old-recovery-key-12345678',
        worktreeAccountId: 'official:user-1',
        createStarted: true,
        createdAt: 1_234,
      },
    });
    const harness = makeMockHarness(record);

    const created = await harness.handlers.createMissingSession(harness.stored, harness.updateRecord);
    expect(created).toBe(true);
    expect(harness.host.getNewMakerWorktreeBranchPref).toHaveBeenCalledWith('/repo');
    expect(harness.host.worktree.discardPrecreated).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      recoveryKey: 'old-recovery-key-12345678',
    });
    expect(harness.forgetPrecreatedWorktree).toHaveBeenCalledWith('official:user-1', {
      sessionId: 'sess-1',
      recoveryKey: 'old-recovery-key-12345678',
      createdAt: 1_234,
    });
    expect(harness.host.worktree.create).toHaveBeenCalledWith(
      expect.objectContaining({
        sessionId: 'sess-1',
        sourceBranch: 'release',
        recoveryKey: 'rotated-recovery-key-1234567890',
      }),
    );
    expect(harness.host.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'sess-1',
        workingDir: '/repo/.cindy-worktrees/feature-wt',
        projectDir: '/repo/app',
      }),
    );
  });

  it('discards started worktree and forgets ledger before creating in project folder on fallbackToBaseDir', async () => {
    const record = makeRecord({
      worktree: {
        workingDir: '/repo/app',
        recoveryKey: 'fallback-key-1234567890',
        worktreeAccountId: 'official:user-1',
        createStarted: true,
        createdAt: 2_222,
        fallbackToBaseDir: true,
      },
    });
    const harness = makeMockHarness(record);

    const created = await harness.handlers.createMissingSession(harness.stored, harness.updateRecord);
    expect(created).toBe(true);
    expect(harness.host.worktree.discardPrecreated).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      recoveryKey: 'fallback-key-1234567890',
    });
    expect(harness.forgetPrecreatedWorktree).toHaveBeenCalledWith('official:user-1', {
      sessionId: 'sess-1',
      recoveryKey: 'fallback-key-1234567890',
      createdAt: 2_222,
    });
    expect(harness.host.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'sess-1',
        workingDir: '/repo/app',
      }),
    );
    expect(harness.host.createSession.mock.calls[0]?.[0]).not.toHaveProperty('projectDir');
    expect(harness.stored.creation?.worktree?.createStarted).toBe(false);
  });

  it('preserves projectDir for legacy precreated-worktree records that carry originalWorkingDir without creation.worktree', async () => {
    const record = makeRecord({
      draft: makeDraft({ workingDir: '/repo/.cindy-worktrees/legacy-wt' }),
      originalWorkingDir: '/repo/app',
    });
    const harness = makeMockHarness(record);

    const created = await harness.handlers.createMissingSession(harness.stored, harness.updateRecord);
    expect(created).toBe(true);
    expect(harness.host.createSession).toHaveBeenCalledWith(
      expect.objectContaining({
        id: 'sess-1',
        workingDir: '/repo/.cindy-worktrees/legacy-wt',
        projectDir: '/repo/app',
      }),
    );
  });

  it('throws OutboxCreationError(auth) when fresh auth check reports unauthenticated', async () => {
    const record = makeRecord();
    const harness = makeMockHarness(record);
    harness.confirmAgentAuth.mockResolvedValueOnce({ unauthenticated: true, fresh: null as never });

    await expect(
      harness.handlers.createMissingSession(harness.stored, harness.updateRecord),
    ).rejects.toSatisfy((error: unknown) => error instanceof OutboxCreationError && error.failureKind === 'auth');
    expect(harness.host.createSession).not.toHaveBeenCalled();
  });

  it.each([
    ['belowReserve', { modelName: 'Claude Opus', sourceName: 'Main', why: 'belowReserve' as const, reservePercent: 10 }],
    ['zero-quota reserved', { modelName: 'Claude Opus', sourceName: 'Main', why: 'limited' as const, reservePercent: 10 }],
  ])('throws OutboxCreationError(model) instead of falling back when smart route is unavailable due to %s', async (_label, skippedEntry) => {
    const record = makeRecord({
      modelRoute: {
        routeId: 'route-1',
        isSourceRoute: false,
        keptModelName: 'gpt-5',
        resolved: false,
      },
    });
    const harness = makeMockHarness(record);
    harness.resolveModelGroup.mockResolvedValueOnce({
      outcome: 'unavailable',
      groupName: 'Daily',
      skipped: [skippedEntry],
    });

    await expect(
      harness.handlers.createMissingSession(harness.stored, harness.updateRecord),
    ).rejects.toSatisfy((error: unknown) => error instanceof OutboxCreationError && error.failureKind === 'model');
    expect(harness.host.createSession).not.toHaveBeenCalled();
    expect(harness.stored.creation?.modelRoute?.resolved).toBe(false);
  });

  it('propagates transient errors from afterHostSessionReady without marking modelRoute.applied or collabApplied', async () => {
    const record = makeRecord({
      hostCreated: true,
      needsHostCreation: undefined,
      modelRoute: {
        routeId: 'route-1',
        isSourceRoute: false,
        keptModelName: 'gpt-5',
        resolved: true,
        resolvedResult: {
          outcome: 'routed',
          groupName: 'Smart',
          decisionId: 'dec-1',
          modelName: 'Claude',
          sourceName: 'Anthropic',
          why: 'order',
          quota: null,
          limitedUntilMs: null,
          exceptions: [],
          route: { agentKind: 'cc', providerId: 'anthropic', model: 'claude-sonnet' },
        },
      },
      orcaEnable: { workerAgent: 'codex', workerRole: 'reviewer' } as never,
    });
    const harness = makeMockHarness(record);
    harness.applyModelGroupResult.mockRejectedValueOnce(new DeviceLinkError('BACKPRESSURE', 'queue full'));

    await expect(
      harness.handlers.afterHostSessionReady(harness.stored, harness.updateRecord),
    ).rejects.toThrow('queue full');
    expect(harness.stored.creation?.modelRoute?.applied).toBeUndefined();
    expect(harness.stored.creation?.collabApplied).toBeUndefined();
    expect(harness.enableOrca).not.toHaveBeenCalled();

    harness.applyModelGroupResult.mockResolvedValueOnce(undefined);
    harness.enableOrca.mockRejectedValueOnce(new DeviceLinkError('INVOKE_TIMEOUT', 'timed out'));

    await expect(
      harness.handlers.afterHostSessionReady(harness.stored, harness.updateRecord),
    ).rejects.toThrow('timed out');
    expect(harness.stored.creation?.modelRoute?.applied).toBe(true);
    expect(harness.stored.creation?.collabApplied).toBeUndefined();
    expect(harness.rememberOrcaFailure).not.toHaveBeenCalled();

    harness.enableOrca.mockResolvedValueOnce({ workerSessionId: 'worker-1' });
    await harness.handlers.afterHostSessionReady(harness.stored, harness.updateRecord);
    expect(harness.applyModelGroupResult).toHaveBeenCalledTimes(2);
    expect(harness.stored.creation?.collabApplied).toBe(true);
  });

  it('prebinds a routed model group before host.createSession and skips duplicate bind after creation', async () => {
    const order: string[] = [];
    const bindModelGroupSession = vi.fn(async () => {
      order.push('bind');
      return true;
    });
    const resolvedResult = {
      outcome: 'routed' as const,
      groupName: 'Smart',
      decisionId: 'dec-outbox-1',
      modelName: 'Agent',
      sourceName: 'Plugin',
      why: 'order',
      quota: null,
      limitedUntilMs: null,
      exceptions: [],
      route: {
        agentKind: 'acp' as const,
        providerId: 'acp-plugin:test:engine',
        model: 'dsh-v1',
        accountId: 'acct-b',
      },
    };
    const record = makeRecord({
      modelRoute: {
        routeId: 'route-acp',
        isSourceRoute: false,
        keptModelName: 'dsh-v1',
        resolved: true,
        resolvedResult,
      },
    });
    const harness = makeMockHarness(record);
    harness.host.createSession.mockImplementationOnce(async (opts: { id?: string; workingDir?: string }) => {
      order.push('create');
      return {
        sessionId: opts.id ?? 'sess-1',
        session: {
          id: opts.id ?? 'sess-1',
          workingDir: opts.workingDir ?? '/repo/app',
          status: 'active',
          source: null,
        },
      };
    });
    const handlers = createMobileOutboxCreationHandlers({
      ownerAccountKey: 'official:user-1',
      isCurrent: () => true,
      canRun: () => true,
      hidden: () => false,
      getRecords: () => [harness.stored],
      connectionEpochFor: () => 1,
      maker: harness.maker,
      sessionStore: harness.sessionStore,
      seedSessionHandoff: harness.seedSessionHandoff,
      confirmAgentAuth: harness.confirmAgentAuth,
      resolveModelGroup: harness.resolveModelGroup,
      bindModelGroupSession,
      applyModelGroupResult: harness.applyModelGroupResult,
    });

    expect(await handlers.createMissingSession(harness.stored, harness.updateRecord)).toBe(true);
    expect(order).toEqual(['bind', 'create']);
    expect(bindModelGroupSession).toHaveBeenCalledWith(
      expect.anything(),
      'sess-1',
      'route-acp',
      resolvedResult,
      expect.objectContaining({ throwOnError: expect.any(Function) }),
    );
    expect(harness.stored.creation?.modelRoute?.prebound).toBe(true);

    await handlers.afterHostSessionReady(harness.stored, harness.updateRecord);
    expect(harness.applyModelGroupResult).toHaveBeenCalledWith(
      expect.anything(),
      'sess-1',
      'route-acp',
      resolvedResult,
      expect.anything(),
      expect.objectContaining({ skipBind: true }),
    );
  });

  it('records deterministic Orca startup failure and marks collabApplied so first message can proceed', async () => {
    const record = makeRecord({
      hostCreated: true,
      needsHostCreation: undefined,
      orcaEnable: { workerAgent: 'codex', workerRole: 'reviewer' } as never,
    });
    const harness = makeMockHarness(record);
    harness.enableOrca.mockRejectedValueOnce(new DeviceLinkError('CHANNEL_NOT_ALLOWED', 'unsupported'));

    await harness.handlers.afterHostSessionReady(harness.stored, harness.updateRecord);
    expect(harness.rememberOrcaFailure).toHaveBeenCalledTimes(1);
    expect(harness.stored.creation?.collabApplied).toBe(true);
  });

  it('reconciles cancellation by deleting an already-created host session or cancelling an uncreated worktree', async () => {
    const landedRecord = makeRecord(
      {
        hostCreateStarted: true,
        worktree: {
          workingDir: '/repo/app',
          recoveryKey: 'cancel-key-1234567890',
          worktreeAccountId: 'official:user-1',
          createStarted: true,
        },
      },
      { state: 'confirming', cancelRequested: true },
    );
    const landed = makeMockHarness(landedRecord);
    landed.host.getSession.mockResolvedValueOnce({ id: 'sess-1', status: 'active' } as never);

    expect(await landed.handlers.cancelUncreatedSession(landed.stored, landed.updateRecord)).toBe(true);
    expect(landed.host.patchSessionMeta).toHaveBeenCalledWith('sess-1', { status: 'deleted' });
    expect(landed.host.worktree.cancelPrecreated).not.toHaveBeenCalled();
    expect(landed.forgetPrecreatedWorktree).toHaveBeenCalledTimes(1);

    const absentRecord = makeRecord(
      {
        hostCreateStarted: true,
        worktree: {
          workingDir: '/repo/app',
          recoveryKey: 'cancel-key-absent-1234',
          worktreeAccountId: 'official:user-1',
          createStarted: true,
        },
      },
      { state: 'confirming', cancelRequested: true },
    );
    const absent = makeMockHarness(absentRecord);
    absent.host.getSession.mockRejectedValueOnce(new DeviceLinkError('NOT_FOUND', 'Session 不存在'));

    expect(await absent.handlers.cancelUncreatedSession(absent.stored, absent.updateRecord)).toBe(true);
    expect(absent.host.patchSessionMeta).not.toHaveBeenCalled();
    expect(absent.host.worktree.cancelPrecreated).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      recoveryKey: 'cancel-key-absent-1234',
    });
    expect(absent.forgetPrecreatedWorktree).toHaveBeenCalledTimes(1);

    const unknown = makeMockHarness(absentRecord);
    unknown.host.getSession.mockResolvedValueOnce({ id: 'different-session', status: 'active' } as never);
    await expect(unknown.handlers.cancelUncreatedSession(unknown.stored, unknown.updateRecord)).rejects.toThrow();
    expect(unknown.host.patchSessionMeta).not.toHaveBeenCalled();
    expect(unknown.host.worktree.cancelPrecreated).not.toHaveBeenCalled();
    unknown.host.worktree.cancelPrecreated.mockResolvedValueOnce({ discarded: false });
    await expect(unknown.handlers.cancelUncreatedSession(unknown.stored, unknown.updateRecord)).rejects.toThrow();
    expect(unknown.forgetPrecreatedWorktree).not.toHaveBeenCalled();
    expect(unknown.stored.creation?.worktree?.recoveryKey).toBe('cancel-key-absent-1234');
    await expect(unknown.handlers.cancelUncreatedSession(unknown.stored, unknown.updateRecord)).resolves.toBe(true);
    expect(unknown.forgetPrecreatedWorktree).toHaveBeenCalledOnce();

    const legacy = makeMockHarness(absentRecord);
    legacy.host.getSession.mockRejectedValueOnce(new DeviceLinkError('NOT_FOUND', 'Session 不存在'));
    legacy.host.worktree.cancelPrecreated.mockRejectedValueOnce(
      new DeviceLinkError('CHANNEL_NOT_ALLOWED', "channel 'worktree:cancel-precreated' not allowed remotely"),
    );

    expect(await legacy.handlers.cancelUncreatedSession(legacy.stored, legacy.updateRecord)).toBe(true);
    expect(legacy.host.worktree.discardPrecreated).toHaveBeenCalledWith({
      sessionId: 'sess-1',
      recoveryKey: 'cancel-key-absent-1234',
    });
  });

  it('forgets the precreated worktree ledger when an uncreated session retires on host deletion', async () => {
    const record = makeRecord({
      worktree: {
        workingDir: '/repo/app',
        recoveryKey: 'retired-deleted-key-1234',
        worktreeAccountId: 'official:user-1',
        createStarted: false,
        createdAt: 7_777,
      },
    });
    const harness = makeMockHarness(record);

    await harness.handlers.onDeletedSessionRetired(harness.stored);
    expect(harness.forgetPrecreatedWorktree).toHaveBeenCalledWith('official:user-1', {
      sessionId: 'sess-1',
      recoveryKey: 'retired-deleted-key-1234',
      createdAt: 7_777,
    });
  });

  it('derives orcaEnable from legacy collabDraft on afterHostSessionReady and createSessionAndEnqueue while skipping applied or invalid drafts', async () => {
    const collabDraft = {
      role: 'reviewer',
      agent: 'codex' as const,
      model: { id: 'gpt-5.4', providerId: 'openai', effort: 'medium', fast: false },
      permissionMode: 'auto' as const,
      initialTask: 'Review changes',
    };
    const legacyPostHost = makeRecord({ hostCreated: true, collabDraft, orcaEnable: undefined });
    const postHarness = makeMockHarness(legacyPostHost);
    await postHarness.handlers.afterHostSessionReady(postHarness.stored, postHarness.updateRecord);
    expect(postHarness.enableOrca).toHaveBeenCalledWith(
      expect.anything(),
      'sess-1',
      expect.objectContaining({
        workerAgent: 'codex',
        role: 'reviewer',
        providerId: 'openai',
        delegateTask: expect.stringContaining('hello'),
      }),
    );
    expect(postHarness.stored.creation?.collabApplied).toBe(true);

    const legacyAtomic = makeRecord({ needsHostCreation: true, collabDraft, orcaEnable: undefined });
    const atomicHarness = makeMockHarness(legacyAtomic);
    const createSessionAndEnqueue = vi.fn(async () => ({
      status: 'accepted',
      session: { id: 'sess-1', workingDir: '/repo/app', status: 'active', source: null },
    }));
    Object.assign(atomicHarness.host, { createSessionAndEnqueue });
    const atomicOutcome = await atomicHarness.handlers.createSessionAndEnqueue(
      atomicHarness.stored,
      { clientId: legacyAtomic.item.clientId, text: 'hello' } as QueuedRemoteMessage,
      atomicHarness.updateRecord,
    );
    expect(atomicOutcome).toMatchObject({ kind: 'accepted', orcaApplied: false });
    expect(createSessionAndEnqueue).toHaveBeenCalledWith(
      expect.objectContaining({
        orcaEnable: expect.objectContaining({
          workerAgent: 'codex',
          role: 'reviewer',
          delegateTask: expect.stringContaining('hello'),
        }),
      }),
    );

    const leadAtomicHarness = makeMockHarness(makeRecord({ needsHostCreation: true, collabDraft, orcaEnable: undefined }));
    Object.assign(leadAtomicHarness.host, {
      createSessionAndEnqueue: vi.fn(async () => ({
        status: 'accepted',
        session: { id: 'sess-1', workingDir: '/repo/app', status: 'active', source: null, orcaRole: 'lead' },
      })),
    });
    const leadOutcome = await leadAtomicHarness.handlers.createSessionAndEnqueue(
      leadAtomicHarness.stored,
      { clientId: leadAtomicHarness.stored.item.clientId, text: 'hello' } as QueuedRemoteMessage,
      leadAtomicHarness.updateRecord,
    );
    expect(leadOutcome).toMatchObject({ kind: 'accepted', orcaApplied: true });

    const invalidCollab = {
      ...collabDraft,
      executionDeviceId: 'dev-2',
      remoteDirMode: 'path' as const,
      remoteDir: 'relative/path',
    };
    const invalidHarness = makeMockHarness(makeRecord({ hostCreated: true, collabDraft: invalidCollab, orcaEnable: undefined }));
    await invalidHarness.handlers.afterHostSessionReady(invalidHarness.stored, invalidHarness.updateRecord);
    expect(invalidHarness.enableOrca).not.toHaveBeenCalled();

    const malformedHarness = makeMockHarness(makeRecord({
      hostCreated: true,
      collabDraft: { ...collabDraft, initialTask: 123 as unknown as string },
      orcaEnable: undefined,
    }));
    await malformedHarness.handlers.afterHostSessionReady(malformedHarness.stored, malformedHarness.updateRecord);
    expect(malformedHarness.enableOrca).not.toHaveBeenCalled();

    const missingPermissionHarness = makeMockHarness(makeRecord({
      hostCreated: true,
      collabDraft: { ...collabDraft, permissionMode: undefined as unknown as 'auto' },
      orcaEnable: undefined,
    }));
    await missingPermissionHarness.handlers.afterHostSessionReady(
      missingPermissionHarness.stored,
      missingPermissionHarness.updateRecord,
    );
    expect(missingPermissionHarness.enableOrca).not.toHaveBeenCalled();

    const badFollowDefaultHarness = makeMockHarness(makeRecord({
      hostCreated: true,
      collabDraft: { ...collabDraft, followPermissionDefault: 'yes' as unknown as boolean },
      orcaEnable: undefined,
    }));
    await badFollowDefaultHarness.handlers.afterHostSessionReady(
      badFollowDefaultHarness.stored,
      badFollowDefaultHarness.updateRecord,
    );
    expect(badFollowDefaultHarness.enableOrca).not.toHaveBeenCalled();

    const blankExecutionDeviceHarness = makeMockHarness(makeRecord({
      hostCreated: true,
      collabDraft: { ...collabDraft, executionDeviceId: '   ' },
      orcaEnable: undefined,
    }));
    await blankExecutionDeviceHarness.handlers.afterHostSessionReady(
      blankExecutionDeviceHarness.stored,
      blankExecutionDeviceHarness.updateRecord,
    );
    expect(blankExecutionDeviceHarness.enableOrca).not.toHaveBeenCalled();

    const badAgentDeviceHarness = makeMockHarness(makeRecord({
      hostCreated: true,
      collabDraft: { ...collabDraft, agentDeviceId: 123 as unknown as string },
      orcaEnable: undefined,
    }));
    await badAgentDeviceHarness.handlers.afterHostSessionReady(
      badAgentDeviceHarness.stored,
      badAgentDeviceHarness.updateRecord,
    );
    expect(badAgentDeviceHarness.enableOrca).not.toHaveBeenCalled();

    const blankRoleHarness = makeMockHarness(makeRecord({
      hostCreated: true,
      collabDraft: { ...collabDraft, role: '   ' },
      orcaEnable: undefined,
    }));
    await blankRoleHarness.handlers.afterHostSessionReady(
      blankRoleHarness.stored,
      blankRoleHarness.updateRecord,
    );
    expect(blankRoleHarness.enableOrca).not.toHaveBeenCalled();

    const malformedLeadInputHarness = makeMockHarness(makeRecord({
      hostCreated: true,
      draft: makeDraft({ firstMessage: 42 as unknown as string }),
      collabDraft,
      orcaEnable: { workerAgent: 'codex', role: 'reviewer', label: 'reviewer' },
    }));
    await malformedLeadInputHarness.handlers.afterHostSessionReady(
      malformedLeadInputHarness.stored,
      malformedLeadInputHarness.updateRecord,
    );
    expect(malformedLeadInputHarness.enableOrca).toHaveBeenCalledWith(
      expect.anything(),
      'sess-1',
      expect.objectContaining({
        workerAgent: 'codex',
        role: 'reviewer',
        delegateTask: 'Review changes',
      }),
    );

    const appliedHarness = makeMockHarness(makeRecord({ hostCreated: true, collabDraft, collabApplied: true }));
    await appliedHarness.handlers.afterHostSessionReady(appliedHarness.stored, appliedHarness.updateRecord);
    expect(appliedHarness.enableOrca).not.toHaveBeenCalled();
  });
});
