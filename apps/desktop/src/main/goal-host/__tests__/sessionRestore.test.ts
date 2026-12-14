import { describe, expect, it, vi } from 'vitest';

import { AcpAgent, createConsoleLogger, type AcpLineTransport, type Session, type SessionMeta } from '@cindy/maker-core';

import { RESTRICTED_DIRECTORY_REFRESH } from '../../__tests__/fixtures/acpDirectoryGrants';
import { applyLeadVendorOptions, createAcpLeadBriefingHandoff, preparePersistedOrcaSessionStart, renderOrcaRoleInstructions } from '../../maker-ipc/orcaSessionStartOptions';

import { restoreSessionForGoal, type RestoreGoalSessionDeps } from '../sessionRestore';

const META: SessionMeta = {
  id: 'session-1',
  agentKind: 'codex',
  workDir: '/repo',
  title: 'Session',
  model: 'gpt-5',
  createdAt: 1,
  updatedAt: 1,
  sdkSessionId: 'thread-1',
};

function fakeSession(): Session {
  return {
    id: 'session-1',
    agentKind: 'codex',
    send: vi.fn(),
    onEvent: vi.fn(),
    isTurnRunning: vi.fn().mockReturnValue(false),
    hasStartedClosing: vi.fn().mockReturnValue(false),
    abort: vi.fn(),
  } as unknown as Session;
}

function baseDeps(overrides: Partial<RestoreGoalSessionDeps> = {}): RestoreGoalSessionDeps {
  return {
    maker: {
      getSession: vi.fn(),
      getSessionMeta: vi.fn().mockResolvedValue(META),
      createSession: vi.fn().mockResolvedValue(fakeSession()),
    },
    warn: vi.fn(),
    getSessionRow: vi.fn().mockResolvedValue({ providerId: 'provider-1' }),
    hydrateProvider: vi.fn(),
    prepareOrcaStart: vi.fn().mockResolvedValue(true),
    markOrcaHydrated: vi.fn(),
    wireSession: vi.fn(),
    ...overrides,
  };
}

describe('Goal dormant session restore', () => {
  it('prepares persisted Orca context before entering Maker singleflight', async () => {
    const order: string[] = [];
    const deps = baseDeps({
      prepareOrcaStart: vi.fn().mockImplementation(async (_sessionId, opts) => {
        order.push('prepare');
        opts.vendorOptions = { orcaRole: 'lead', orcaLeadSessionId: 'session-1' };
        opts.userPrompt = 'orca lead instructions';
        return true;
      }),
    });
    vi.mocked(deps.maker.createSession).mockImplementation(async (opts) => {
      order.push('create');
      expect(opts.vendorOptions).toMatchObject({ orcaRole: 'lead' });
      expect(opts.userPrompt).toBe('orca lead instructions');
      return fakeSession();
    });
    vi.mocked(deps.markOrcaHydrated!).mockImplementation(() => {
      order.push('mark');
    });

    await expect(restoreSessionForGoal('session-1', deps)).resolves.toMatchObject({
      id: 'session-1',
    });

    expect(order).toEqual(['prepare', 'create', 'mark']);
    expect(deps.hydrateProvider).toHaveBeenCalledWith('session-1', 'provider-1');
    expect(deps.wireSession).toHaveBeenCalledOnce();
  });

  it.each(['lead', 'worker'] as const)('composes the current preference and persisted %s briefing once per attempt', async role => {
    const deps = baseDeps({
      prepareOrcaStart: (id, opts) => preparePersistedOrcaSessionStart(id, opts, {
        getSessionRole: async () => role,
        getWorkerLink: async () => ({ workerId: 'worker-1', teamId: 'team-1', leadSessionId: 'lead-session' }),
        warn: vi.fn(),
      }),
      readLatestStartupPrompt: vi.fn()
        .mockResolvedValueOnce({ status: 'ok', userPrompt: 'old', generation: 1 })
        .mockResolvedValueOnce({ status: 'ok', userPrompt: '', generation: 2 })
        .mockResolvedValueOnce({ status: 'ok', userPrompt: 'new', generation: 3 }),
    });
    const stale = () => Object.assign(fakeSession(), { hasStartedClosing: () => true });
    const healthy = fakeSession();
    const create = vi.mocked(deps.maker.createSession)
      .mockResolvedValueOnce(stale()).mockResolvedValueOnce(stale()).mockResolvedValueOnce(healthy);

    expect(await restoreSessionForGoal(META.id, deps)).toBe(healthy);
    expect(create).toHaveBeenCalledTimes(3);
    for (const [index, preference] of ['old', '', 'new'].entries()) {
      const opts = create.mock.calls[index]![0];
      const briefing = renderOrcaRoleInstructions(opts);
      expect(briefing).toBeTruthy();
      expect(opts.userPrompt).toBe(preference ? `${preference}\n\n${briefing}` : briefing);
      expect(opts.hostStartupPreferences?.userPrompt).toBe(preference);
      expect(opts.startupUserPromptGeneration).toBe(index + 1);
    }
    expect(deps.markOrcaHydrated).toHaveBeenCalledExactlyOnceWith(META.id, create.mock.calls[2]![0]);
    expect(deps.wireSession).toHaveBeenCalledExactlyOnceWith(healthy);
  });

  it('does not publish or wire a retired runtime when every restore attempt loses a save race', async () => {
    const deps = baseDeps();
    vi.mocked(deps.maker.createSession).mockImplementation(async () =>
      Object.assign(fakeSession(), { hasStartedClosing: () => true }));
    expect(await restoreSessionForGoal(META.id, deps)).toBeUndefined();
    expect(deps.maker.createSession).toHaveBeenCalledTimes(3);
    expect(deps.markOrcaHydrated).not.toHaveBeenCalled();
    expect(deps.wireSession).not.toHaveBeenCalled();
  });

  it('rebuilds an error Session instead of returning the poisoned live object', async () => {
    const poisoned = {
      ...fakeSession(),
      getStatus: vi.fn().mockReturnValue('error'),
    } as unknown as Session;
    const replacement = fakeSession();
    const deps = baseDeps({
      maker: {
        getSession: vi.fn().mockReturnValue(poisoned),
        getSessionMeta: vi.fn().mockResolvedValue(META),
        createSession: vi.fn().mockResolvedValue(replacement),
      },
    });

    await expect(restoreSessionForGoal('session-1', deps)).resolves.toBe(replacement);

    expect(deps.maker.createSession).toHaveBeenCalledOnce();
    expect(deps.wireSession).toHaveBeenCalledWith(replacement);
  });

  it('rebuilds a fence-retired live session instead of handing the stale runtime to Goal', async () => {
    const stale = {
      ...fakeSession(),
      hasPendingSoftRetirement: vi.fn().mockReturnValue(true),
      closeAfterCurrentTurn: vi.fn().mockResolvedValue('closed' as const),
    } as unknown as Session;
    const replacement = fakeSession();
    const deps = baseDeps({
      maker: {
        getSession: vi.fn().mockReturnValue(stale),
        getSessionMeta: vi.fn().mockResolvedValue(META),
        createSession: vi.fn().mockResolvedValue(replacement),
      },
    });

    await expect(restoreSessionForGoal('session-1', deps)).resolves.toBe(replacement);
    expect(stale.closeAfterCurrentTurn).toHaveBeenCalledWith({ soft: true });
    expect(deps.maker.createSession).toHaveBeenCalledOnce();
    expect(deps.wireSession).toHaveBeenCalledWith(replacement);
  });

  it('waits for prompt invalidation before judging the live session in the fast path', async () => {
    let settleInvalidation: (() => void) | undefined;
    const live = {
      ...fakeSession(),
      hasPendingSoftRetirement: vi.fn().mockReturnValue(true),
      closeAfterCurrentTurn: vi.fn().mockResolvedValue('deferred' as const),
    } as unknown as Session;
    const deps = baseDeps({
      maker: {
        getSession: vi.fn().mockReturnValue(live),
        getSessionMeta: vi.fn().mockResolvedValue(META),
        createSession: vi.fn(),
      },
      waitUserPromptInvalidationSettled: vi.fn().mockImplementation(
        () => new Promise<void>((resolve) => {
          settleInvalidation = resolve;
        }),
      ),
    });

    const restorePromise = restoreSessionForGoal('session-1', deps);
    await Promise.resolve();
    expect(settleInvalidation).toBeDefined();
    expect(deps.maker.createSession).not.toHaveBeenCalled();
    settleInvalidation?.();
    await expect(restorePromise).resolves.toBe(live);
    expect(deps.waitUserPromptInvalidationSettled).toHaveBeenCalledTimes(1);
  });
  it('keeps a live session whose soft retirement is still deferred behind a busy turn', async () => {
    const live = {
      ...fakeSession(),
      hasPendingSoftRetirement: vi.fn().mockReturnValue(true),
      closeAfterCurrentTurn: vi.fn().mockResolvedValue('deferred' as const),
    } as unknown as Session;
    const deps = baseDeps({
      maker: {
        getSession: vi.fn().mockReturnValue(live),
        getSessionMeta: vi.fn().mockResolvedValue(META),
        createSession: vi.fn(),
      },
    });

    await expect(restoreSessionForGoal('session-1', deps)).resolves.toBe(live);
    expect(deps.maker.createSession).not.toHaveBeenCalled();
  });
  it('carries a pending ACP Lead briefing through Goal restore only once', async () => {
    const providerId = 'acp-plugin:fixture:engine';
    const handoff = createAcpLeadBriefingHandoff({
      currentOwner: () => 'owner-1',
      readActiveTeamId: async () => 'team-1',
      readRole: async () => 'lead',
    });
    await applyLeadVendorOptions(handoff, {
      leadSessionId: META.id,
      teamId: 'team-1',
      newTeam: true,
      admittedLeadAgentKind: 'acp',
    }, undefined, () => {});
    const readRole = { getSessionRole: async () => 'lead' as const, getWorkerLink: vi.fn(), warn: vi.fn() };
    const sent: Array<{ method: string; params: { sessionId?: string; prompt?: Array<{ text: string }> } }> = [];
    let onLine: ((line: string) => void) | undefined;
    const transport: AcpLineTransport = {
      write(line) {
        const request = JSON.parse(line);
        sent.push(request);
        const result = request.method === 'initialize'
          ? { protocolVersion: 1, agentCapabilities: { mcpCapabilities: { http: true }, sessionCapabilities: { resume: {} } } }
          : request.method === 'session/prompt' ? { stopReason: 'end_turn' } : {};
        queueMicrotask(() => onLine?.(JSON.stringify({ jsonrpc: '2.0', id: request.id, result })));
      },
      onLine(listener) { onLine = listener; return () => { onLine = undefined; }; },
      onClose: () => () => {},
      close: async () => {},
    };
    const engine = new AcpAgent({
      auth: { getState: async () => ({ authenticated: true }), triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {}, getAuthEnv: async () => ({}) },
      runtimeConfig: {}, binaryPath: '', logger: createConsoleLogger('goal-acp-restore-test'),
      clientInfo: { name: 'test', version: '1' }, endpoints: { connect: async () => transport },
      preparePiExtraSpawnConfig: async () => ({
        mcpBridge: { token: 'fixture', servers: [{ name: 'cindy_orca', url: 'http://127.0.0.1:1/mcp/cindy_orca' }] },
      }),
    });
    let handle: Awaited<ReturnType<AcpAgent['startSession']>> | undefined;
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue({ ...META, agentKind: 'acp' }),
        createSession: async (opts) => {
          const start = { ...opts };
          await preparePersistedOrcaSessionStart(META.id, start, readRole, handoff);
          handle = await engine.startSession({ ...start, sessionId: META.id });
          return fakeSession();
        },
      },
      prepareOrcaStart: (id, opts) => preparePersistedOrcaSessionStart(id, opts, readRole, handoff),
      getSessionRow: async () => ({ providerId }),
    });
    for (const message of ['Continue the goal', 'Continue again']) {
      try {
        expect(await restoreSessionForGoal(META.id, deps)).toBeDefined();
        await handle!.send({ type: 'user', content: message });
      } finally {
        await handle?.close();
      }
    }
    expect(sent.filter(event => event.method === 'session/resume').map(event => event.params.sessionId))
      .toEqual([META.sdkSessionId, META.sdkSessionId]);
    const prompts = sent.filter(event => event.method === 'session/prompt').map(event => event.params.prompt);
    expect(prompts).toEqual([
      [{ type: 'text', text: expect.stringContaining('You lead an Orca team.') }, { type: 'text', text: 'Continue the goal' }],
      [{ type: 'text', text: RESTRICTED_DIRECTORY_REFRESH }, { type: 'text', text: 'Continue again' }],
    ]);
    expect(prompts[0]?.[0]?.text.endsWith(`\n\n${RESTRICTED_DIRECTORY_REFRESH}`)).toBe(true);
    expect(handoff.hasPending(META.id)).toBe(false);
  });

  it('preserves a persisted null provider route when restoring a Pi session', async () => {
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue({ ...META, agentKind: 'pi' }),
        createSession: vi.fn().mockResolvedValue(fakeSession()),
      },
      getSessionRow: vi.fn().mockResolvedValue({ providerId: null }),
    });

    await restoreSessionForGoal('session-1', deps);

    expect(deps.maker.createSession).toHaveBeenCalledWith(
      expect.objectContaining({ agentKind: 'pi', providerId: null }),
    );
    expect(deps.hydrateProvider).toHaveBeenCalledWith('session-1', null);
  });

  it('marks Orca hydration only after successful session creation', async () => {
    const markOrcaHydrated = vi.fn();
    const warn = vi.fn();
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue(META),
        createSession: vi.fn().mockRejectedValue(new Error('start failed')),
      },
      markOrcaHydrated,
      warn,
    });

    await expect(restoreSessionForGoal('session-1', deps)).resolves.toBeUndefined();

    expect(markOrcaHydrated).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(
      '[goal-host] ensureSession createSession failed',
      expect.objectContaining({ sessionId: 'session-1' }),
    );
  });

  it('resumes a dormant plugin-engine task on its own engine', async () => {
    const deps = baseDeps({
      maker: {
        getSession: vi.fn(),
        getSessionMeta: vi.fn().mockResolvedValue({ ...META, agentKind: 'acp', agentDeviceId: 'studio' }),
        createSession: vi.fn().mockResolvedValue(fakeSession()),
      },
      getSessionRow: vi.fn().mockResolvedValue({ providerId: 'acp-plugin:agy:agy' }),
    });

    await expect(restoreSessionForGoal('session-1', deps)).resolves.toBeDefined();

    expect(deps.maker.createSession).toHaveBeenCalledWith(expect.objectContaining({
      id: 'session-1', agentKind: 'acp', providerId: 'acp-plugin:agy:agy', agentDeviceId: 'studio',
      resumeSessionId: 'thread-1', fastMode: false,
    }));
    expect(deps.hydrateProvider).toHaveBeenCalledWith('session-1', 'acp-plugin:agy:agy');
    expect(deps.warn).not.toHaveBeenCalled();
  });
});

describe('Goal restore fresh startup prompt', () => {
  it('passes the freshly saved prompt to the rebuilt session', async () => {
    const createSession = vi.fn().mockResolvedValue(fakeSession());
    const maker = {
      getSession: vi.fn(),
      getSessionMeta: vi.fn().mockResolvedValue(META),
      createSession,
      readLatestStartupUserPrompt: vi
        .fn()
        .mockResolvedValue({ status: 'ok', userPrompt: '新提示词', generation: 7 }),
    };
    await restoreSessionForGoal('session-1', baseDeps({ maker }));
    expect(createSession).toHaveBeenCalledWith(
      expect.objectContaining({ userPrompt: '新提示词', startupUserPromptGeneration: 7 }),
    );
  });

  it('keeps the archived snapshot and skips generation install when the window read fails', async () => {
    const createSession = vi.fn().mockResolvedValue(fakeSession());
    const maker = {
      getSession: vi.fn(),
      getSessionMeta: vi.fn().mockResolvedValue(META),
      createSession,
      readLatestStartupUserPrompt: vi
        .fn()
        .mockResolvedValue({ status: 'ok', userPrompt: undefined, generation: 7 }),
    };
    await restoreSessionForGoal('session-1', baseDeps({ maker }));
    const call = createSession.mock.calls[0]?.[0];
    expect(call?.userPrompt).toBeUndefined();
    expect(call?.startupUserPromptGeneration).toBe(7);
  });

  it('pins the read generation on never-set reads so later saves sweep this runtime', async () => {
    const createSession = vi.fn().mockResolvedValue(fakeSession());
    const maker = {
      getSession: vi.fn(),
      getSessionMeta: vi.fn().mockResolvedValue(META),
      createSession,
      readLatestStartupUserPrompt: vi
        .fn()
        .mockResolvedValue({ status: 'ok', userPrompt: undefined, generation: 9 }),
    };
    await restoreSessionForGoal('session-1', baseDeps({ maker }));
    const call = createSession.mock.calls[0]?.[0];
    expect(call?.userPrompt).toBeUndefined();
    expect(call?.startupUserPromptGeneration).toBe(9);
  });

  it('fails closed without creating a session when the window preference read rejects', async () => {
    const createSession = vi.fn().mockResolvedValue(fakeSession());
    const warn = vi.fn();
    const maker = {
      getSession: vi.fn(),
      getSessionMeta: vi.fn().mockResolvedValue(META),
      createSession,
      readLatestStartupUserPrompt: vi
        .fn()
        .mockResolvedValue({ status: 'read-failed', generation: 7 }),
    };
    await expect(restoreSessionForGoal('session-1', baseDeps({ maker, warn }))).resolves.toBeUndefined();
    expect(createSession).not.toHaveBeenCalled();
    const warnText = warn.mock.calls.map((call) => String(call[1]?.error ?? '')).join('\n');
    expect(warnText).toContain('GOAL_STARTUP_PROMPT_READ_FAILED');
  });

  it('重建被栅栏软关的实例：重新终读后重建并接线', async () => {
    const stale = {
      ...fakeSession(),
      hasStartedClosing: vi.fn().mockReturnValue(true),
    } as unknown as Session;
    const healthy = fakeSession();
    const createSession = vi.fn().mockResolvedValueOnce(stale).mockResolvedValueOnce(healthy);
    const maker = {
      getSession: vi.fn(),
      getSessionMeta: vi.fn().mockResolvedValue(META),
      createSession,
      readLatestStartupUserPrompt: vi.fn().mockResolvedValue({ userPrompt: '保存后的新值', generation: 7 }),
    };
    const deps = baseDeps({ maker });
    const session = await restoreSessionForGoal('session-1', deps);
    expect(createSession).toHaveBeenCalledTimes(2);
    expect(createSession.mock.calls[1]?.[0]).toMatchObject({
      userPrompt: '保存后的新值',
      startupUserPromptGeneration: 7,
    });
    expect(deps.wireSession).toHaveBeenCalledWith(healthy);
    expect(session).toBe(healthy);
  });

  it('用同一退役判定重建只带软退役意图的冷启动实例', async () => {
    const pending = {
      ...fakeSession(),
      hasStartedClosing: vi.fn().mockReturnValue(false),
      hasPendingSoftRetirement: vi.fn().mockReturnValue(true),
      closeAfterCurrentTurn: vi.fn().mockResolvedValue('closed' as const),
    } as unknown as Session;
    const healthy = fakeSession();
    const createSession = vi.fn().mockResolvedValueOnce(pending).mockResolvedValueOnce(healthy);
    const maker = {
      getSession: vi.fn(),
      getSessionMeta: vi.fn().mockResolvedValue(META),
      createSession,
      readLatestStartupUserPrompt: vi.fn().mockResolvedValue({ userPrompt: '保存后的新值', generation: 7 }),
    };
    const deps = baseDeps({ maker });
    const session = await restoreSessionForGoal('session-1', deps);
    expect(pending.closeAfterCurrentTurn).toHaveBeenCalledWith({ soft: true });
    expect(createSession).toHaveBeenCalledTimes(2);
    expect(session).toBe(healthy);
  });
});
