import { describe, expect, it, vi } from 'vitest';

import { Maker } from './maker.js';
import { createAsyncQueue, type AsyncQueue } from './agents/shared/async-queue.js';
import { AgentStartupStoppedError, TurnDispatchRejectedError, TurnPermissionPolicyUnsupportedError, type AgentSessionHandle, type BaseAgent } from './agents/base-agent.js';
import { NotSupportedError, type Capabilities } from './types/capabilities.js';
import type { SessionMeta, SessionStorage } from './interfaces/session-storage.js';
import type { AgentEvent } from './types/events.js';

function storage(): SessionStorage & { rows: Map<string, SessionMeta> } {
  const rows = new Map<string, SessionMeta>();
  return {
    rows,
    async create(meta) {
      const row = { ...meta, createdAt: Date.now(), updatedAt: Date.now() };
      rows.set(row.id, row);
      return row;
    },
    async get(id) {
      return rows.get(id) ?? null;
    },
    async list() {
      return [...rows.values()];
    },
    async update(id, patch) {
      const next = { ...rows.get(id)!, ...patch, updatedAt: Date.now() };
      rows.set(id, next);
      return next;
    },
    async compareAndClearSdkSessionId() {
      return false;
    },
    async delete(id) {
      rows.delete(id);
    },
  };
}

const logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child() { return logger; } };

async function* idle(): AsyncGenerator<AgentEvent> {
  await new Promise<never>(() => {});
  yield undefined as never;
}

function handle(id: string): AgentSessionHandle {
  return {
    id,
    agentKind: 'pi',
    model: 'spark/qwen',
    async send() {},
    async steer() {},
    async abort() {},
    async close() {},
    events: () => idle(),
    getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
    setInteractionResolver() {},
  } as unknown as AgentSessionHandle;
}

function localAgent(): BaseAgent & { startSession: ReturnType<typeof vi.fn> } {
  return {
    kind: 'pi',
    capabilities: {
      availableModels: [], effortLevels: [], permissionModes: [], reasoning: { supported: false },
      images: { supported: false }, slashCommands: { supported: false }, customSlashCommands: { supported: false },
      memory: { supported: false }, fork: { supported: false }, rewind: { supported: true }, extraDirs: { supported: false },
    },
    startSession: vi.fn(async () => handle('local-sdk')),
    filterActiveSkillCommands: (result: unknown) => result,
    async dispose() {},
  } as unknown as BaseAgent & { startSession: ReturnType<typeof vi.fn> };
}

describe('Maker: agent on another computer', () => {
  it('settles a partially delivered Worker turn once when its Lead archives it', async () => {
    const events = createAsyncQueue<AgentEvent>();
    const agent = localAgent();
    const runtime = { ...handle('worker'), events: () => events, close: vi.fn(async () => events.end()) };
    agent.startSession.mockResolvedValue(runtime);
    const maker = new Maker({ agents: { pi: agent }, storage: storage(), logger });
    const session = await maker.createSession({ id: 'worker', agentKind: 'pi', workingDir: '/repo', model: 'm' });
    const seen: AgentEvent[] = [];
    session.onEvent(event => seen.push(event));
    await session.send('work', { turnAttemptToken: 4 });
    events.push({ type: 'text', source: 'pi', data: { text: 'partial output' } });
    await vi.waitFor(() => expect(seen.map(event => event.type)).toEqual(['text']));
    await maker.closeSessionIfCurrent(session, 'orca-archive');
    await maker.closeSessionIfCurrent(session, 'orca-archive');
    expect(seen.map(event => event.type)).toEqual(['text', 'error']);
    expect(seen[1]).toMatchObject({ turnAttemptToken: 4, data: {
      isTerminal: true, reason: 'orca_worker_archived_mid_turn',
      message: expect.stringContaining('Orca Lead requested Worker archive'),
    } });
    expect(runtime.close).toHaveBeenCalledExactlyOnceWith({ reason: 'navigation' });
    expect(maker.getSessionCloseReason(session)).toBe('requested');
  });

  it('starts local and hosted tasks as standard after relaxation when the task has not re-enabled Fast', async () => {
    const agent = localAgent();
    const policy = {
      isAllowed: () => true,
      isRequestAllowed: () => false,
      subscribe: () => () => {},
    };
    const maker = new Maker({
      agents: { pi: agent }, storage: storage(), logger,
      lifecycleHooks: { prepareStartOptions: (_id, opts) => { opts.fastModePolicy = policy; } },
    });
    await maker.createSession({ id: 'task-standard', agentKind: 'pi', workingDir: '/repo', model: 'm', fastMode: true });
    expect(agent.startSession.mock.lastCall?.[0].fastMode).toBe(false);
    const hosted = await maker.startHostedAgentSession('pi', {
      workingDir: '/shadow', model: 'm', fastMode: true, fastModePolicy: policy,
      deviceHosted: {
        workingDir: '/repo', extraDirs: [], writableDirs: [], platform: 'darwin', shell: 'zsh', isGitRepo: false,
        tunnelUrl: 'http://127.0.0.1:1', tunnelToken: 't', mcpServers: [],
      },
    });
    expect(agent.startSession.mock.lastCall?.[0].fastMode).toBe(false);
    await hosted.close();
    await maker.shutdown();
  });

  it('starts the agent through the device starter and records the computer on the task', async () => {
    const store = storage();
    const agent = localAgent();
    const startDeviceAgentSession = vi.fn<(input: { agentKind: string; deviceId: string; options: unknown }) => Promise<AgentSessionHandle>>(
      async () => handle('remote-sdk'),
    );
    const maker = new Maker({ agents: { pi: agent }, storage: store, logger, startDeviceAgentSession });
    const session = await maker.createSession({
      id: 'task-1', agentKind: 'pi', workingDir: '/repo', model: 'spark/qwen', providerId: 'spark', agentDeviceId: 'dev-b',
    });
    expect(agent.startSession).not.toHaveBeenCalled();
    expect(startDeviceAgentSession).toHaveBeenCalledTimes(1);
    expect(startDeviceAgentSession.mock.calls[0][0]).toMatchObject({
      agentKind: 'pi',
      deviceId: 'dev-b',
      options: expect.objectContaining({ sessionId: 'task-1', workingDir: '/repo', model: 'spark/qwen', providerId: 'spark' }),
    });
    expect(store.rows.get('task-1')?.agentDeviceId).toBe('dev-b');
    expect(session.agentDeviceId).toBe('dev-b');
    expect(session.capabilities.rewind).toMatchObject({
      supported: false,
      message: expect.stringMatching(/Update Cindy on the computer running the agent/),
    });
    await maker.shutdown();
  });

  it('hands the startup cancellation to the device starter so stopping reaches the other computer', async () => {
    const stop = new AbortController();
    const signals: Array<AbortSignal | undefined> = [];
    const maker = new Maker({ agents: {}, storage: storage(), logger, startDeviceAgentSession: async ({ options }) => {
      signals.push(options.startupSignal);
      if (options.startupSignal) {
        stop.abort(new Error('stopped by the user'));
        options.startupSignal.throwIfAborted();
      }
      return handle('remote-sdk');
    } });
    const opts = { agentKind: 'pi' as const, workingDir: '/repo', model: 'm', agentDeviceId: 'dev-b' };
    await expect(maker.createSession({ ...opts, id: 'task-stopped' }, stop.signal)).rejects.toThrow('stopped by the user');
    await maker.createSession({ ...opts, id: 'task-plain' });
    expect(signals).toEqual([stop.signal, undefined]);
    await maker.shutdown();
  });

  it.each(['startup', 'creation'] as const)('hands a %s cancellation to the local engine, and keeps it out of the hooks', async source => {
    const stop = new AbortController();
    const hookOptions: object[] = [];
    const startSession = vi.fn(async ({ startupSignal }: { startupSignal?: AbortSignal }) => {
      stop.abort(new Error('stopped by the user'));
      startupSignal!.throwIfAborted();
      return handle('local-sdk');
    });
    const maker = new Maker({ agents: { pi: { kind: 'pi', capabilities: {}, startSession } as unknown as BaseAgent }, storage: storage(), logger,
      lifecycleHooks: { prepareStartOptions: (_id, options) => { hookOptions.push(options); } } });
    const opts = { id: 'task', agentKind: 'pi' as const, workingDir: '/repo', model: 'm' };
    await expect(source === 'startup' ? maker.createSession({ ...opts, startupSignal: stop.signal }) : maker.createSession(opts, stop.signal))
      .rejects.toThrow('stopped by the user');
    expect(hookOptions).toEqual([expect.not.objectContaining({ startupSignal: expect.anything() })]);
    await maker.shutdown();
  });

  it.each(['negotiated', 'legacy'])('preserves %s remote ACP policy refusal and accepts an ordinary turn', async source => {
    const send = vi.fn(async () => {});
    if (source === 'legacy') {
      send.mockRejectedValueOnce(new TurnDispatchRejectedError(new TurnPermissionPolicyUnsupportedError('acp', 'auto').message));
    }
    const remote = {
      ...handle('remote-acp'), agentKind: 'acp' as const, send,
      negotiatedCapabilities: (source === 'legacy' ? {} : {
        turnPermissionPolicy: { supported: { supported: false, reason: 'sdk-missing' } },
      }) as Capabilities,
    };
    const maker = new Maker({ agents: {}, storage: storage(), logger, startDeviceAgentSession: async () => remote });
    try {
      const session = await maker.createSession({
        id: 'task-remote-policy', agentKind: 'acp', workingDir: '/repo', model: 'm',
        providerId: 'acp-plugin:p:h', agentDeviceId: 'dev-b', permissionMode: 'auto',
      });
      const message = { type: 'user' as const, content: '?' };
      const beforeProviderStart = vi.fn();
      await expect(session.send(message, {
        beforeProviderStart,
        turnPermissionPolicy: {
          origin: { kind: 'im', channel: 'telegram' }, confirmationSurface: 'channel',
          forceConfirmToolCall: () => true,
        },
      })).rejects.toMatchObject({ code: 'TURN_PERMISSION_POLICY_UNSUPPORTED', permissionMode: 'auto' });
      const attempted = source === 'legacy' ? 1 : 0;
      expect(beforeProviderStart).toHaveBeenCalledTimes(attempted);
      expect(send).toHaveBeenCalledTimes(attempted);
      await expect(session.send(message)).resolves.toMatchObject({ accepted: true });
      expect(send).toHaveBeenCalledTimes(attempted + 1);
    } finally {
      await maker.shutdown();
    }
  });

  const isolated = { mode: 'allowlist' as const, configured: [], catalog: [] };
  it.each([
    { name: 'an ordinary task', extra: {}, expected: 'OWNER PERSONAL' },
    { name: 'an isolated companion', extra: {
      botRuntimeProfile: { botId: 'b', profileVersion: 1, skillPolicy: isolated, mcpPolicy: isolated, toolsetPolicy: isolated },
    }, expected: undefined },
    { name: 'a read-only review', extra: { reviewMode: true as const }, expected: undefined },
  ])('forwards to a plugin engine on another computer the personal instructions of $name: $expected', async ({ extra, expected }) => {
    const remote = { ...handle('remote-acp'), agentKind: 'acp' as const, negotiatedCapabilities: {} as Capabilities } as unknown as AgentSessionHandle;
    const startDeviceAgentSession = vi.fn<(input: { agentKind: string; deviceId: string; options: { userPrompt?: string } }) => Promise<AgentSessionHandle>>(
      async () => remote,
    );
    const maker = new Maker({ agents: {}, storage: storage(), logger, startDeviceAgentSession });
    await maker.createSession({
      id: 'task-remote-prompt', agentKind: 'acp', workingDir: '/repo', model: 'm', providerId: 'acp-plugin:p:h', agentDeviceId: 'dev-b',
      userPrompt: 'OWNER PERSONAL\n\nPROJECT CONTEXT', hostStartupPreferences: { userPrompt: 'OWNER PERSONAL' }, ...extra,
    });
    expect(startDeviceAgentSession.mock.lastCall?.[0].options.userPrompt).toBe(expected);
    await maker.shutdown();
  });

  it('offers rewind when the agent computer forwards conversation truncation', async () => {
    const agent = localAgent();
    const remote = { ...handle('remote-sdk'), commitRewindFiles: vi.fn(async () => ({ ok: true })) } as unknown as AgentSessionHandle;
    const maker = new Maker({
      agents: { pi: agent }, storage: storage(), logger, startDeviceAgentSession: async () => remote,
    });
    const session = await maker.createSession({
      id: 'task-r', agentKind: 'pi', workingDir: '/repo', model: 'spark/qwen', agentDeviceId: 'dev-b',
    });
    expect(session.capabilities.rewind.supported).toBe(true);
    await maker.shutdown();
  });

  it('aligns remote session capabilities with live handle methods for built-in and ACP engines', async () => {
    const baseAgent = localAgent();
    const agent = {
      ...baseAgent,
      capabilities: {
        ...baseAgent.capabilities,
        extraDirs: { supported: true },
        writableDirs: { supported: true },
        manualCompact: { supported: true },
        rewind: { supported: true },
      },
    } as unknown as BaseAgent;
    const remoteBuiltIn = handle('remote-pi') as AgentSessionHandle & {
      setWritableDirs?: (dirs: string[]) => Promise<void>;
      setExtraDirs?: (dirs: string[]) => Promise<void>;
      compactSession?: () => Promise<unknown>;
      commitRewindFiles?: () => Promise<unknown>;
    };
    const maker = new Maker({
      agents: { pi: agent },
      storage: storage(),
      logger,
      startDeviceAgentSession: async () => remoteBuiltIn,
    });
    const builtInSession = await maker.createSession({
      id: 'task-remote-caps', agentKind: 'pi', workingDir: '/repo', model: 'm', agentDeviceId: 'dev-b',
    });
    expect(builtInSession.capabilities.writableDirs?.supported).toBe(false);
    expect(builtInSession.capabilities.extraDirs.supported).toBe(false);
    expect(builtInSession.capabilities.manualCompact?.supported).toBe(false);
    expect(builtInSession.capabilities.rewind.supported).toBe(false);

    remoteBuiltIn.setWritableDirs = vi.fn(async () => undefined);
    remoteBuiltIn.setExtraDirs = vi.fn(async () => undefined);
    remoteBuiltIn.compactSession = vi.fn(async () => ({}));
    remoteBuiltIn.commitRewindFiles = vi.fn(async () => ({ ok: true }));
    expect(builtInSession.capabilities.writableDirs?.supported).toBe(true);
    expect(builtInSession.capabilities.extraDirs.supported).toBe(true);
    expect(builtInSession.capabilities.manualCompact?.supported).toBe(true);
    expect(builtInSession.capabilities.rewind.supported).toBe(true);

    const capListeners = new Set<(caps: Capabilities) => void>();
    const rawAcpCaps = {
      ...agent.capabilities,
      writableDirs: { supported: true as const },
      extraDirs: { supported: true as const },
    };
    const remoteAcp = {
      ...handle('remote-acp'),
      agentKind: 'acp' as const,
      negotiatedCapabilities: rawAcpCaps,
      onCapabilitiesChange: (listener: (caps: Capabilities) => void) => {
        capListeners.add(listener);
        return () => capListeners.delete(listener);
      },
    } as unknown as AgentSessionHandle;
    const acpMaker = new Maker({
      agents: {},
      storage: storage(),
      logger,
      startDeviceAgentSession: async () => remoteAcp,
    });
    const acpSession = await acpMaker.createSession({
      id: 'task-remote-acp-caps', agentKind: 'acp', workingDir: '/repo', model: 'gemini-4-neon', providerId: 'acp-plugin:p:h', agentDeviceId: 'dev-b',
    });
    expect(acpSession.capabilities.writableDirs?.supported).toBe(false);
    expect(acpSession.capabilities.extraDirs.supported).toBe(false);
    const observed: Array<boolean | undefined> = [];
    acpSession.onCapabilitiesChange((next) => {
      observed.push(next.writableDirs?.supported);
    });
    for (const listener of capListeners) listener(rawAcpCaps);
    expect(observed).toEqual([false]);

    const partialAcp = { ...handle('remote-partial'), agentKind: 'acp' as const, negotiatedCapabilities: {} as Capabilities } as unknown as AgentSessionHandle;
    const partialMaker = new Maker({ agents: {}, storage: storage(), logger, startDeviceAgentSession: async () => partialAcp });
    const partialSession = await partialMaker.createSession({
      id: 'task-remote-partial-caps', agentKind: 'acp', workingDir: '/repo', model: 'm', providerId: 'acp-plugin:p:h', agentDeviceId: 'dev-b',
    });
    expect(partialSession.capabilities).toEqual({});

    await maker.shutdown();
    await acpMaker.shutdown();
    await partialMaker.shutdown();
  });

  it('uses the remote ACP permission modes while preserving the requested mode in snapshots', async () => {
    const setPermissionMode = vi.fn(async () => {});
    const capListeners = new Set<(caps: Capabilities) => void>();
    const legacyPeerCaps = {
      permissionModes: [
        { id: 'default', displayName: 'Default' },
        { id: 'plan', displayName: 'Plan' },
        { id: 'bypassPermissions', displayName: 'Full access' },
      ],
      setPermissionModeMidSession: { supported: true },
    } as unknown as Capabilities;
    const remoteAcp = {
      ...handle('remote-acp-legacy'),
      agentKind: 'acp' as const,
      negotiatedCapabilities: legacyPeerCaps,
      setPermissionMode,
      onCapabilitiesChange: (listener: (caps: Capabilities) => void) => {
        capListeners.add(listener);
        return () => capListeners.delete(listener);
      },
    } as unknown as AgentSessionHandle;
    const maker = new Maker({ agents: {}, storage: storage(), logger, startDeviceAgentSession: async () => remoteAcp });
    const session = await maker.createSession({
      id: 'task-remote-acp-auto',
      permissionMode: 'plan',
      agentKind: 'acp',
      workingDir: '/repo',
      model: 'gemini-4-neon',
      providerId: 'acp-plugin:p:h',
      agentDeviceId: 'dev-b',
    });

    expect(session.capabilities.permissionModes.map((m) => m.id)).toEqual(['default', 'plan', 'bypassPermissions']);
    const pushed: string[][] = [];
    session.onCapabilitiesChange((caps) => pushed.push(caps.permissionModes.map((m) => m.id)));
    for (const listener of capListeners) listener(legacyPeerCaps);
    expect(pushed).toEqual([['default', 'plan', 'bypassPermissions']]);

    await expect(session.setPermissionMode('auto')).rejects.toThrow(NotSupportedError);
    expect(setPermissionMode).not.toHaveBeenCalled();
    expect(session.stablePermissionModeState?.mode).toBe('plan');

    await session.setPermissionMode('ask');
    expect(session.stablePermissionModeState?.mode).toBe('ask');
    const temporary = await session.setPermissionModeTracked('plan');
    await expect(session.setPermissionModeIfUnchanged(temporary, 'ask')).resolves.toBe(true);
    expect(session.stablePermissionModeState?.mode).toBe('ask');
    expect(setPermissionMode.mock.calls).toEqual([['default'], ['plan'], ['default']]);
    await maker.shutdown();
  });

  it('keeps the agent capabilities untouched for local tasks', async () => {
    const agent = localAgent();
    const maker = new Maker({ agents: { pi: agent }, storage: storage(), logger });
    const session = await maker.createSession({ id: 'task-l', agentKind: 'pi', workingDir: '/repo', model: 'm' });
    expect(session.capabilities).toBe(agent.capabilities);
    expect(session.agentDeviceId).toBeNull();
    await maker.shutdown();
  });

  it('marks the session by the branch that actually started it, not a stored device id', async () => {
    const store = storage();
    await store.create({ id: 'task-d', agentKind: 'pi', workDir: '/repo', title: 't', model: 'm', agentDeviceId: 'dev-b' } as SessionMeta);
    const agent = localAgent();
    const startDeviceAgentSession = vi.fn(async () => handle('remote-sdk'));
    const maker = new Maker({ agents: { pi: agent }, storage: store, logger, startDeviceAgentSession });
    const session = await maker.createSession({ id: 'task-d', agentKind: 'pi', workingDir: '/repo', model: 'm' });
    expect(startDeviceAgentSession).not.toHaveBeenCalled();
    expect(agent.startSession).toHaveBeenCalledTimes(1);
    expect(session.agentDeviceId).toBeNull();
    await maker.shutdown();
  });

  it('treats an empty agent device id as local at the send boundary', async () => {
    const agent = localAgent();
    const startDeviceAgentSession = vi.fn(async () => handle('remote-sdk'));
    const maker = new Maker({ agents: { pi: agent }, storage: storage(), logger, startDeviceAgentSession });
    const session = await maker.createSession({
      id: 'task-empty-device', agentKind: 'pi', workingDir: '/repo', model: 'm', agentDeviceId: '',
    });
    expect(startDeviceAgentSession).not.toHaveBeenCalled();
    expect(agent.startSession).toHaveBeenCalledTimes(1);
    expect(session.agentDeviceId).toBeNull();
    await maker.shutdown();
  });

  it('refuses to mix with SSH hosts and reports a missing starter instead of running here', async () => {
    const maker = new Maker({ agents: { pi: localAgent() }, storage: storage(), logger });
    await expect(maker.createSession({ id: 't2', agentKind: 'pi', workingDir: '/repo', model: 'm', agentDeviceId: 'dev-b' }))
      .rejects.toBeInstanceOf(NotSupportedError);
    const withStarter = new Maker({
      agents: { pi: localAgent() }, storage: storage(), logger, startDeviceAgentSession: async () => handle('x'),
    });
    await expect(withStarter.createSession({
      id: 't3', agentKind: 'pi', workingDir: '/repo', model: 'm', agentDeviceId: 'dev-b', remoteHostId: 'ssh-1',
    })).rejects.toThrow();
    await maker.shutdown();
    await withStarter.shutdown();
  });

  it('only starts hosted sessions that carry the controller workspace', async () => {
    const agent = localAgent();
    const maker = new Maker({ agents: { pi: agent }, storage: storage(), logger });
    await expect(maker.startHostedAgentSession('pi', { workingDir: '/shadow', model: 'm' })).rejects.toBeInstanceOf(AgentStartupStoppedError);
    expect(agent.startSession).not.toHaveBeenCalled();
    await maker.startHostedAgentSession('pi', {
      workingDir: '/shadow',
      model: 'm',
      deviceHosted: {
        workingDir: '/repo', extraDirs: [], writableDirs: [], platform: 'darwin', shell: 'zsh', isGitRepo: false,
        tunnelUrl: 'http://127.0.0.1:1', tunnelToken: 't', mcpServers: [],
      },
    });
    expect(agent.startSession).toHaveBeenCalledTimes(1);
    await maker.shutdown();
  });
});

const SDK_A = '11111111-1111-4111-8111-111111111111';
const SDK_B = '22222222-2222-4222-8222-222222222222';

function claudeAgent(): BaseAgent {
  return {
    kind: 'claude-code',
    capabilities: {
      availableModels: [], effortLevels: [], permissionModes: [], reasoning: { supported: false },
      images: { supported: false }, slashCommands: { supported: false }, customSlashCommands: { supported: false },
      memory: { supported: false }, fork: { supported: false }, rewind: { supported: true }, extraDirs: { supported: false },
    },
    startSession: vi.fn(async () => {
      throw new Error('local Claude start is not wired in this test');
    }),
    filterActiveSkillCommands: (result: unknown) => result,
    async dispose() {},
  } as unknown as BaseAgent;
}

async function openClaudeTask(input: { id: string; remote: boolean; persistedSdkSessionId?: string }) {
  const store = storage();
  await store.create({
    id: input.id,
    agentKind: 'claude-code',
    workDir: '/repo',
    title: 't',
    model: 'claude-opus-4-6',
    ...(input.persistedSdkSessionId ? { sdkSessionId: input.persistedSdkSessionId } : {}),
    ...(input.remote ? { agentDeviceId: 'dev-b' } : {}),
  } as SessionMeta);

  const queues: Array<AsyncQueue<AgentEvent>> = [];
  const open = async (): Promise<AgentSessionHandle> => {
    const events = createAsyncQueue<AgentEvent>();
    queues.push(events);
    return {
      id: input.persistedSdkSessionId ?? '<pending>',
      agentKind: 'claude-code',
      model: 'claude-opus-4-6',
      async send() {},
      async steer() {},
      async abort() {},
      async close() { events.end(); },
      events: () => events,
      getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
      setInteractionResolver() {},
    } as unknown as AgentSessionHandle;
  };

  const agent = claudeAgent();
  (agent.startSession as ReturnType<typeof vi.fn>).mockImplementation(open);
  const startDeviceAgentSession = vi.fn<(request: { options: { resumeSessionId?: string } }) => Promise<AgentSessionHandle>>(open);
  const maker = new Maker({
    agents: { 'claude-code': agent },
    storage: store,
    logger,
    ...(input.remote ? { startDeviceAgentSession } : {}),
  });
  const create = (resumeSessionId?: string) => maker.createSession({
    id: input.id,
    agentKind: 'claude-code',
    workingDir: '/repo',
    model: 'claude-opus-4-6',
    ...(resumeSessionId ? { resumeSessionId } : {}),
    ...(input.remote ? { agentDeviceId: 'dev-b' } : {}),
  });
  const settle = async () => {
    for (let i = 0; i < 5; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  };
  return { maker, store, queues, startDeviceAgentSession, create, settle };
}

const connectionLostError: AgentEvent = {
  type: 'error',
  data: {
    message: '[REMOTE_AGENT_EXPIRED] The task is no longer running on the other computer.',
    isTerminal: true,
    reason: 'remote_agent_closed',
  },
  source: 'claude-code',
};

describe('Maker: remote Claude keeps the last good sdkSessionId when a turn is lost', () => {
  it('keeps A after resume reports a new id B and the turn then fails with REMOTE_AGENT_EXPIRED', async () => {
    const task = await openClaudeTask({ id: 'remote-lost', remote: true, persistedSdkSessionId: SDK_A });
    await task.create(SDK_A);

    task.queues[0].push({ type: 'session_id', data: SDK_B, source: 'claude-code' });
    task.queues[0].push(connectionLostError);
    await task.settle();

    expect((await task.store.get('remote-lost'))?.sdkSessionId).toBe(SDK_A);

    task.queues[0].end();
    await task.settle();
    const persisted = (await task.maker.getSessionMeta('remote-lost'))?.sdkSessionId;
    await task.create(persisted);
    expect(task.startDeviceAgentSession).toHaveBeenCalledTimes(2);
    expect(task.startDeviceAgentSession.mock.calls[1][0].options.resumeSessionId).toBe(SDK_A);
    await task.maker.shutdown();
  });

  it('keeps A when the remote session closes before the turn finished', async () => {
    const task = await openClaudeTask({ id: 'remote-closed', remote: true, persistedSdkSessionId: SDK_A });
    await task.create(SDK_A);

    task.queues[0].push({ type: 'session_id', data: SDK_B, source: 'claude-code' });
    task.queues[0].end();
    await task.settle();

    expect((await task.store.get('remote-closed'))?.sdkSessionId).toBe(SDK_A);
    await task.maker.shutdown();
  });

  it('keeps A when the remote stream crashes after reporting B', async () => {
    const task = await openClaudeTask({ id: 'remote-crashed', remote: true, persistedSdkSessionId: SDK_A });
    await task.create(SDK_A);

    task.queues[0].push({ type: 'session_id', data: SDK_B, source: 'claude-code' });
    task.queues[0].push({
      type: 'error',
      data: { message: 'stream crashed', isTerminal: true },
      source: 'claude-code',
    });
    task.queues[0].push({ type: 'done', data: { reason: 'sdk_stream_crashed' }, source: 'claude-code' });
    await task.settle();

    expect((await task.store.get('remote-crashed'))?.sdkSessionId).toBe(SDK_A);
    await task.maker.shutdown();
  });

  it('still commits B when the user stops the remote turn', async () => {
    const task = await openClaudeTask({ id: 'remote-stopped', remote: true, persistedSdkSessionId: SDK_A });
    await task.create(SDK_A);

    task.queues[0].push({ type: 'session_id', data: SDK_B, source: 'claude-code' });
    task.queues[0].push({ type: 'done', data: { reason: 'user_stop_unconfirmed_wake_tasks' }, source: 'claude-code' });
    await task.settle();

    expect((await task.store.get('remote-stopped'))?.sdkSessionId).toBe(SDK_B);
    await task.maker.shutdown();
  });

  it('commits B once the remote turn finishes', async () => {
    const task = await openClaudeTask({ id: 'remote-ok', remote: true, persistedSdkSessionId: SDK_A });
    await task.create(SDK_A);

    task.queues[0].push({ type: 'session_id', data: SDK_B, source: 'claude-code' });
    await task.settle();
    expect((await task.store.get('remote-ok'))?.sdkSessionId).toBe(SDK_A);

    task.queues[0].push({ type: 'done', data: { reason: 'completed' }, source: 'claude-code' });
    await task.settle();
    expect((await task.store.get('remote-ok'))?.sdkSessionId).toBe(SDK_B);
    await task.maker.shutdown();
  });

  it('saves the first id right away when there is nothing to fall back to', async () => {
    const task = await openClaudeTask({ id: 'remote-first', remote: true });
    await task.create();

    task.queues[0].push({ type: 'session_id', data: SDK_B, source: 'claude-code' });
    await task.settle();

    expect((await task.store.get('remote-first'))?.sdkSessionId).toBe(SDK_B);
    await task.maker.shutdown();
  });

  it('still saves a local Claude session_id right away', async () => {
    const task = await openClaudeTask({ id: 'local-claude', remote: false, persistedSdkSessionId: SDK_A });
    await task.create(SDK_A);

    task.queues[0].push({ type: 'session_id', data: SDK_B, source: 'claude-code' });
    task.queues[0].push(connectionLostError);
    await task.settle();

    expect((await task.store.get('local-claude'))?.sdkSessionId).toBe(SDK_B);
    await task.maker.shutdown();
  });
});
