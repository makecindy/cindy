/**
 * 「Agent 在另一台电脑运行」的 Maker 路由:任务仍是本机任务(本机存储、本机 Session),
 * 只把 Agent 的启动交给 startDeviceAgentSession;那台电脑记进任务记录,恢复时回到同一台。
 */
import { describe, expect, it, vi } from 'vitest';

import { Maker } from './maker.js';
import { createAsyncQueue, type AsyncQueue } from './agents/shared/async-queue.js';
import { AgentStartupStoppedError, type AgentSessionHandle, type BaseAgent } from './agents/base-agent.js';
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
    // 发送边界据此判断供应商目录在对端，不能拿本机目录裁决。
    expect(session.agentDeviceId).toBe('dev-b');
    // 那台的 Cindy 不能转发对话截断时不提供回退(文件按本机保存点回退，对话在那台截断)。
    expect(session.capabilities.rewind).toMatchObject({
      supported: false,
      message: expect.stringMatching(/Update Cindy on the computer running the agent/),
    });
    await maker.shutdown();
  });

  // 测试价值：引擎在另一台电脑时 Maker 经 startDeviceAgentSession 转发的 userPrompt，执行端插件引擎会把它作为
  // ACP systemPrompt 发出。依据：#13564 审查 P1，隔离伙伴档案不过线，执行端无法排除，只能在这里决定。
  // 缺口：此前只测执行端 AcpAgent。最小失败输入：acp + agentDeviceId + 隔离伙伴 + 冻结的用户个性化。unit tier。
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

  // Cross-version remote capability alignment regression (unit): a remote
  // Session must never advertise writableDirs/extraDirs/manualCompact/rewind
  // when its backing handle lacks the corresponding method, and must reflect
  // newly installed methods after a reconnect upgrades the handle.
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

    // Simulate reconnect upgrading the handle with the missing methods.
    remoteBuiltIn.setWritableDirs = vi.fn(async () => undefined);
    remoteBuiltIn.setExtraDirs = vi.fn(async () => undefined);
    remoteBuiltIn.compactSession = vi.fn(async () => ({}));
    remoteBuiltIn.commitRewindFiles = vi.fn(async () => ({ ok: true }));
    expect(builtInSession.capabilities.writableDirs?.supported).toBe(true);
    expect(builtInSession.capabilities.extraDirs.supported).toBe(true);
    expect(builtInSession.capabilities.manualCompact?.supported).toBe(true);
    expect(builtInSession.capabilities.rewind.supported).toBe(true);

    // ACP remote handle whose negotiatedCapabilities claim writableDirs even
    // though setWritableDirs is absent on the handle must also be gated in both
    // session.capabilities and onCapabilitiesChange.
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

    // Partial capabilities objects (e.g. older peer wire frames or minimal
    // stubs without rewind/extraDirs) must not throw when inspected.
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

  // 测试价值
  // - 生产入口与可观察结果：Maker 远端 ACP 会话的权限列表与更新事件以执行端上报为准，拒绝未上报的 auto；
  //   ask 仍可调用执行端的 default，控制端的权限快照保留调用方提交的档位。
  // - 规则依据：PR #15535 审查发现旧端可能留在 plan，以及伙伴/自动化要求快照和落盘值一致。
  // - 现有覆盖缺口：其它远端能力用例未验证档位列表、别名调用或运行态快照。
  // - 最小失败输入与 tier：unit，远端 ACP 只上报 [default, plan, bypassPermissions]，调用 auto / ask。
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
    // 宿主读取任务记录失败、按本机降级启动时不带 agentDeviceId；事后读回的记录仍写着那台电脑。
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

// ── 远程 Claude Code：fork 出的新编号要等这一轮成功才写成持久编号 ──────────────────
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

/** 一个把事件交给测试的 Claude 句柄；`remote` 决定它走设备通道还是本机通道。 */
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
  /** 让已推入的事件和它们排队的持久化都跑完。 */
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

    // 修复前这里是 B：B 在对方电脑上没有对话记录，下一次 resume 会开出空会话。
    expect((await task.store.get('remote-lost'))?.sdkSessionId).toBe(SDK_A);

    // 失败后重发走 lazy create-session：它读库里的编号去 resume，必须还是 A。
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
    // 崩溃收尾：终止错误之后还会补一条 done(reason: sdk_stream_crashed)，它不能把 B 提交掉。
    task.queues[0].push({ type: 'done', data: { reason: 'sdk_stream_crashed' }, source: 'claude-code' });
    await task.settle();

    expect((await task.store.get('remote-crashed'))?.sdkSessionId).toBe(SDK_A);
    await task.maker.shutdown();
  });

  it('still commits B when the user stops the remote turn', async () => {
    const task = await openClaudeTask({ id: 'remote-stopped', remote: true, persistedSdkSessionId: SDK_A });
    await task.create(SDK_A);

    task.queues[0].push({ type: 'session_id', data: SDK_B, source: 'claude-code' });
    // Stop 之后 Claude 已写下这一轮的记录，下一轮要接着 B 走。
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
