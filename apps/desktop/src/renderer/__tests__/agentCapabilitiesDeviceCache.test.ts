import { beforeEach, describe, expect, it, vi } from 'vitest';

beforeEach(() => {
  vi.resetModules();
});

interface Caps {
  availableModels: Array<{
    id: string;
    displayName: string;
    contextWindow: number;
    efforts: string[];
    defaultEffort: string | null;
    effortsUnknown?: boolean;
  }>;
  hasFastMode: boolean;
  effortLevels: unknown[];
  permissionModes: unknown[];
  writableDirs?: { supported: boolean };
}
const caps = (label: string, ctx = 1): Caps => ({
  availableModels: [
    { id: 'm', displayName: label, contextWindow: ctx, efforts: [], defaultEffort: null },
  ],
  hasFastMode: false,
  effortLevels: [],
  permissionModes: [],
});

function stubElectron() {
  const getCapabilities = vi.fn(async (k: string) => caps(`local:${k}`));
  const invoke = vi.fn(async (deviceId: string, _channel: string, args: unknown[]) =>
    caps(`${deviceId}:${String(args[0])}`),
  );
  const listAvailableAgents = vi.fn(async () => ['claude-code', 'codex', 'pi']);
  vi.stubGlobal('window', {
    electronAPI: { maker: { getCapabilities, listAvailableAgents }, deviceLink: { invoke } },
  });
  return { getCapabilities, invoke };
}

function stubLocalCatalog() {
  let providerId = 'provider-old';
  let capabilityRevision = 'old';
  let unavailableAgent: string | null = null;
  let transientError: { agent: string; message: string } | null = null;
  let registeredAgents = ['claude-code', 'codex', 'pi'];
  const listAvailableAgents = vi.fn(async () => registeredAgents);
  const getCapabilities = vi.fn(async (agent: string) => {
    if (transientError?.agent === agent) throw new Error(transientError.message);
    if (agent === unavailableAgent) throw new Error(`Agent '${agent}' is not registered`);
    return caps(`${capabilityRevision}:${agent}`);
  });
  const listProviders = vi.fn(async () => ({
    dataOwnerId: null,
    ownerGeneration: 0,
    providers: [{ id: providerId }],
    providerOrder: [providerId],
  }));
  vi.stubGlobal('window', {
    electronAPI: { maker: { getCapabilities, listAvailableAgents, listProviders } },
  });
  return {
    getCapabilities,
    setRegisteredAgents(agents: string[]): void {
      registeredAgents = agents;
    },
    setSnapshot(nextProviderId: string, nextCapabilityRevision: string): void {
      providerId = nextProviderId;
      capabilityRevision = nextCapabilityRevision;
    },
    setUnavailableAgent(agent: string | null): void {
      unavailableAgent = agent;
      transientError = null;
    },
    setAgentError(agent: string | null, message = 'temporary capability failure'): void {
      transientError = agent ? { agent, message } : null;
      unavailableAgent = null;
    },
  };
}

describe('useAgentCapabilities deviceId-aware cache', () => {
  it('本机路径:preload 命中 maker.getCapabilities,不碰 deviceLink', async () => {
    const { getCapabilities, invoke } = stubElectron();
    const mod = await import('@/hooks/useAgentCapabilities');
    await mod.preloadAllCapabilities();
    expect(getCapabilities).toHaveBeenCalledWith('claude-code');
    expect(getCapabilities).toHaveBeenCalledWith('codex');
    expect(getCapabilities).toHaveBeenCalledWith('pi');
    expect(invoke).not.toHaveBeenCalled();
    expect(mod.getCachedCapabilities('claude-code')?.availableModels[0].displayName).toBe(
      'local:claude-code',
    );
  });

  it('本机目录热刷新会原子替换核心 agent 的缓存快照', async () => {
    const { getCapabilities } = stubElectron();
    const mod = await import('@/hooks/useAgentCapabilities');
    await mod.preloadAllCapabilities();
    getCapabilities.mockImplementation(async (agent: string) => caps(`refreshed:${agent}`));

    await mod.refreshLocalCapabilities();

    expect(mod.getCachedCapabilities('claude-code')?.availableModels[0].displayName).toBe(
      'refreshed:claude-code',
    );
    expect(mod.getCachedCapabilities('codex')?.availableModels[0].displayName).toBe(
      'refreshed:codex',
    );
  });

  it('本机目录快照在可选 Pi 不可用时仍返回 Claude Code 与 Codex 能力', async () => {
    const { getCapabilities } = stubElectron();
    getCapabilities.mockImplementation(async (agent: string) => {
      if (agent === 'pi')
        throw new Error(
          "[MAKER_NOT_FOUND] Agent 'pi' is not registered (available: claude-code, codex)",
        );
      return caps(`local:${agent}`);
    });
    const mod = await import('@/hooks/useAgentCapabilities');

    await expect(mod.loadLocalCapabilitiesSnapshot()).resolves.toEqual([
      ['claude-code', caps('local:claude-code')],
      ['codex', caps('local:codex')],
    ]);
    expect(getCapabilities).toHaveBeenCalledWith('pi');
  });

  it('本机目录快照在核心 agent 不可用时仍拒绝提交部分能力', async () => {
    const { getCapabilities } = stubElectron();
    getCapabilities.mockImplementation(async (agent: string) => {
      if (agent === 'codex') throw new Error("Agent 'codex' is not registered");
      return caps(`local:${agent}`);
    });
    const mod = await import('@/hooks/useAgentCapabilities');

    await expect(mod.loadLocalCapabilitiesSnapshot()).rejects.toThrow(
      "Agent 'codex' is not registered",
    );
  });

  it('Pi 不可用且没有旧快照时仍联合提交 provider 与核心能力', async () => {
    const harness = stubLocalCatalog();
    harness.setSnapshot('provider-initial', 'initial');
    harness.setUnavailableAgent('pi');
    const catalog = await import('@/lib/localCatalogSnapshot');
    const providers = await import('@/lib/providersSnapshotStore');
    const capabilities = await import('@/hooks/useAgentCapabilities');

    await expect(catalog.refreshLocalCatalogSnapshot()).resolves.toBe(true);

    expect(providers.getCachedProvidersSnapshot()?.providers).toEqual([{ id: 'provider-initial' }]);
    expect(capabilities.getCachedCapabilities('claude-code')?.availableModels[0].displayName).toBe(
      'initial:claude-code',
    );
    expect(capabilities.getCachedCapabilities('codex')?.availableModels[0].displayName).toBe(
      'initial:codex',
    );
    expect(capabilities.getCachedCapabilities('pi')).toBeNull();
  });

  it('runtime 只注册了 Pi 时只读取 Pi 能力，并提交 provider 目录', async () => {
    const harness = stubLocalCatalog();
    harness.setSnapshot('provider-host', 'host');
    harness.setRegisteredAgents(['pi']);
    const catalog = await import('@/lib/localCatalogSnapshot');
    const providers = await import('@/lib/providersSnapshotStore');
    const capabilities = await import('@/hooks/useAgentCapabilities');

    await expect(catalog.refreshLocalCatalogSnapshot()).resolves.toBe(true);

    expect(harness.getCapabilities.mock.calls).toEqual([['pi']]);
    expect(providers.getCachedProvidersSnapshot()?.providers).toEqual([{ id: 'provider-host' }]);
    expect(capabilities.getCachedCapabilities('pi')?.availableModels[0].displayName).toBe(
      'host:pi',
    );
    expect(capabilities.getCachedCapabilities('claude-code')).toBeNull();
    expect(capabilities.getCachedCapabilities('codex')).toBeNull();
  });

  it('Pi 变为不可用时清除旧能力，并用新 provider 快照替换核心能力', async () => {
    const harness = stubLocalCatalog();
    const catalog = await import('@/lib/localCatalogSnapshot');
    const providers = await import('@/lib/providersSnapshotStore');
    const capabilities = await import('@/hooks/useAgentCapabilities');
    await expect(catalog.refreshLocalCatalogSnapshot()).resolves.toBe(true);
    expect(capabilities.getCachedCapabilities('pi')?.availableModels[0].displayName).toBe('old:pi');

    harness.setSnapshot('provider-new', 'new');
    harness.setUnavailableAgent('pi');
    await expect(catalog.refreshLocalCatalogSnapshot()).resolves.toBe(true);

    expect(providers.getCachedProvidersSnapshot()?.providers).toEqual([{ id: 'provider-new' }]);
    expect(capabilities.getCachedCapabilities('claude-code')?.availableModels[0].displayName).toBe(
      'new:claude-code',
    );
    expect(capabilities.getCachedCapabilities('codex')?.availableModels[0].displayName).toBe(
      'new:codex',
    );
    expect(capabilities.getCachedCapabilities('pi')).toBeNull();
  });

  it('Pi 临时能力错误时联合刷新保留旧 provider 与三份 agent 快照', async () => {
    const harness = stubLocalCatalog();
    const catalog = await import('@/lib/localCatalogSnapshot');
    const providers = await import('@/lib/providersSnapshotStore');
    const capabilities = await import('@/hooks/useAgentCapabilities');
    await expect(catalog.refreshLocalCatalogSnapshot()).resolves.toBe(true);

    harness.setSnapshot('provider-new', 'new');
    harness.setAgentError('pi', 'Pi capability IPC failed');
    await expect(catalog.refreshLocalCatalogSnapshot()).resolves.toBe(false);

    expect(providers.getCachedProvidersSnapshot()?.providers).toEqual([{ id: 'provider-old' }]);
    expect(capabilities.getCachedCapabilities('claude-code')?.availableModels[0].displayName).toBe(
      'old:claude-code',
    );
    expect(capabilities.getCachedCapabilities('codex')?.availableModels[0].displayName).toBe(
      'old:codex',
    );
    expect(capabilities.getCachedCapabilities('pi')?.availableModels[0].displayName).toBe('old:pi');
  });

  it('核心 agent 失败时联合刷新保留 last-valid provider 与能力快照', async () => {
    const harness = stubLocalCatalog();
    const catalog = await import('@/lib/localCatalogSnapshot');
    const providers = await import('@/lib/providersSnapshotStore');
    const capabilities = await import('@/hooks/useAgentCapabilities');
    await expect(catalog.refreshLocalCatalogSnapshot()).resolves.toBe(true);

    harness.setSnapshot('provider-rejected', 'rejected');
    harness.setUnavailableAgent('codex');
    await expect(catalog.refreshLocalCatalogSnapshot()).resolves.toBe(false);

    expect(providers.getCachedProvidersSnapshot()?.providers).toEqual([{ id: 'provider-old' }]);
    expect(capabilities.getCachedCapabilities('claude-code')?.availableModels[0].displayName).toBe(
      'old:claude-code',
    );
    expect(capabilities.getCachedCapabilities('codex')?.availableModels[0].displayName).toBe(
      'old:codex',
    );
  });

  it('远程路径:prefetch 命中 deviceLink.invoke(maker:get-capabilities),不碰本地 maker', async () => {
    const { getCapabilities, invoke } = stubElectron();
    const mod = await import('@/hooks/useAgentCapabilities');
    await mod.prefetchDeviceCapabilities('dev-1');
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:get-capabilities', ['claude-code']);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:get-capabilities', ['codex']);
    expect(invoke).toHaveBeenCalledWith('dev-1', 'maker:get-capabilities', ['pi']);
    expect(getCapabilities).not.toHaveBeenCalled();
    expect(mod.getCachedCapabilities('claude-code', 'dev-1')?.availableModels[0].displayName).toBe(
      'dev-1:claude-code',
    );
    expect(mod.getCachedCapabilities('claude-code')).toBeNull();
  });

  it('旧被控端缺少 writableDirs 时安全降级，新端声明后保留能力', async () => {
    const getCapabilities = vi.fn(async (k: string) => caps(`local:${k}`));
    const invoke = vi.fn(async (_deviceId: string, _channel: string, args: unknown[]) =>
      args[0] === 'codex'
        ? { ...caps('dev-1:codex'), writableDirs: { supported: true } }
        : caps(`dev-1:${String(args[0])}`),
    );
    vi.stubGlobal('window', {
      electronAPI: { maker: { getCapabilities }, deviceLink: { invoke } },
    });
    const mod = await import('@/hooks/useAgentCapabilities');

    await mod.prefetchDeviceCapabilities('dev-1');

    expect(mod.getCachedCapabilities('claude-code', 'dev-1')?.writableDirs).toBeUndefined();
    expect(mod.getCachedCapabilities('codex', 'dev-1')?.writableDirs).toEqual({
      supported: true,
    });
    expect(
      mod.canExposeWritableDirsChange({
        capabilities: mod.getCachedCapabilities('claude-code', 'dev-1'),
        deviceId: 'dev-1',
        remoteHostId: null,
      }),
    ).toBe(false);
    expect(
      mod.canExposeWritableDirsChange({
        capabilities: { writableDirs: { supported: false } },
        deviceId: 'dev-1',
        remoteHostId: null,
      }),
    ).toBe(false);
    expect(
      mod.canExposeWritableDirsChange({
        capabilities: mod.getCachedCapabilities('codex', 'dev-1'),
        deviceId: 'dev-1',
        remoteHostId: null,
      }),
    ).toBe(true);
    expect(
      mod.canExposeWritableDirsChange({
        capabilities: { writableDirs: { supported: true } },
        deviceId: null,
        remoteHostId: 'ssh-host',
      }),
    ).toBe(false);
    expect(
      mod.canExposeWritableDirsChange({
        capabilities: null,
        deviceId: null,
        remoteHostId: null,
      }),
    ).toBe(true);
  });

  it('拒绝畸形 writableDirs 能力而不开放远端入口', async () => {
    const getCapabilities = vi.fn(async (k: string) => caps(`local:${k}`));
    const invoke = vi.fn(async (_deviceId: string, _channel: string, args: unknown[]) => ({
      ...caps(`dev-1:${String(args[0])}`),
      writableDirs: true,
    }));
    vi.stubGlobal('window', {
      electronAPI: { maker: { getCapabilities }, deviceLink: { invoke } },
    });
    const mod = await import('@/hooks/useAgentCapabilities');

    await mod.prefetchDeviceCapabilities('dev-1');

    expect(mod.getCachedCapabilities('claude-code', 'dev-1')).toBeNull();
    expect(
      mod.canExposeWritableDirsChange({
        capabilities: mod.getCachedCapabilities('claude-code', 'dev-1'),
        deviceId: 'dev-1',
        remoteHostId: null,
      }),
    ).toBe(false);
  });

  it.each([undefined, true, false])('preserves remote effort capability marker %s without inferring legacy emptiness', async (effortsUnknown) => {
    const snapshot: Caps = {
      ...caps('dev-1:codex'),
      availableModels: [{
        id: 'empty-efforts',
        displayName: 'Empty efforts',
        contextWindow: 200_000,
        efforts: [],
        defaultEffort: null,
        ...(effortsUnknown === undefined ? {} : { effortsUnknown }),
      }],
    };
    const invoke = vi.fn(async () => snapshot);
    const getCapabilities = vi.fn(async (agent: string) => caps(`local:${agent}`));
    vi.stubGlobal('window', { electronAPI: { maker: { getCapabilities }, deviceLink: { invoke } } });
    const mod = await import('@/hooks/useAgentCapabilities');

    await mod.prefetchDeviceCapabilities('dev-1');

    expect(mod.getCachedCapabilities('codex', 'dev-1')?.availableModels[0]?.effortsUnknown).toBe(effortsUnknown);
  });

  it('远程 Pi capabilities 原样保留 BYOM 显式 effort 子集', async () => {
    const explicitPiCaps: Caps = {
      ...caps('dev-1:pi'),
      availableModels: [
        {
          id: 'reasoner',
          displayName: 'Reasoner',
          contextWindow: 200_000,
          efforts: ['low', 'high'],
          defaultEffort: 'high',
        },
      ],
    };
    const invoke = vi.fn(async (_deviceId: string, _channel: string, args: unknown[]) =>
      args[0] === 'pi' ? explicitPiCaps : caps(`dev-1:${String(args[0])}`),
    );
    const getCapabilities = vi.fn(async (k: string) => caps(`local:${k}`));
    vi.stubGlobal('window', {
      electronAPI: { maker: { getCapabilities }, deviceLink: { invoke } },
    });
    const mod = await import('@/hooks/useAgentCapabilities');

    await mod.prefetchDeviceCapabilities('dev-1');

    expect(mod.getCachedCapabilities('pi', 'dev-1')?.availableModels[0]?.efforts).toEqual([
      'low',
      'high',
    ]);
  });

  it.each([true, false, undefined, 'true'])('validates the optional Worker project capability: %s', async capability => {
    const invoke = vi.fn(async () => ({ ...caps('worker-project'), supportsOrcaWorkerProject: capability }));
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
    const mod = await import('@/hooks/useAgentCapabilities');
    await mod.prefetchDeviceCapabilities('dev-project');
    if (capability === 'true') expect(mod.getCachedCapabilities('claude-code', 'dev-project')).toBeNull();
    else expect(mod.getCachedCapabilities('claude-code', 'dev-project')?.supportsOrcaWorkerProject).toBe(capability);
  });

  it.each([true, false, undefined, 'true'])('validates the optional Worker dialogue capability: %s', async capability => {
    const invoke = vi.fn(async () => ({ ...caps('worker-dialogue'), supportsOrcaWorkerDialogue: capability }));
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
    const mod = await import('@/hooks/useAgentCapabilities');
    await mod.prefetchDeviceCapabilities('dev-dialogue');
    if (capability === 'true') expect(mod.getCachedCapabilities('claude-code', 'dev-dialogue')).toBeNull();
    else expect(mod.getCachedCapabilities('claude-code', 'dev-dialogue')?.supportsOrcaWorkerDialogue).toBe(capability);
  });

  it.each([true, false, undefined, 'true'])('validates the optional Agent device draft preference capability: %s', async capability => {
    const invoke = vi.fn(async () => ({ ...caps('agent-device-pref'), supportsNewMakerAgentDevicePref: capability }));
    vi.stubGlobal('window', { electronAPI: { deviceLink: { invoke } } });
    const mod = await import('@/hooks/useAgentCapabilities');
    await mod.prefetchDeviceCapabilities('dev-agent-device-pref');
    if (capability === 'true') expect(mod.getCachedCapabilities('claude-code', 'dev-agent-device-pref')).toBeNull();
    else expect(mod.getCachedCapabilities('claude-code', 'dev-agent-device-pref')?.supportsNewMakerAgentDevicePref).toBe(capability);
  });

  it('非法 capabilities 响应进入 error，不得发布 ready 或落缓存', async () => {
    const invoke = vi.fn(async () => null);
    const getCapabilities = vi.fn(async (k: string) => caps(`local:${k}`));
    vi.stubGlobal('window', {
      electronAPI: { maker: { getCapabilities }, deviceLink: { invoke } },
    });
    const mod = await import('@/hooks/useAgentCapabilities');
    const listener = vi.fn();
    mod.subscribeDeviceCapabilities('dev-invalid', 'codex', listener);

    await mod.prefetchDeviceCapabilities('dev-invalid');

    expect(listener).toHaveBeenCalledWith({
      status: 'error',
      error: 'Invalid agent capabilities response',
    });
    expect(mod.getCachedCapabilities('codex', 'dev-invalid')).toBeNull();
  });

  it('capabilities 模型数组混入非法元素时丢掉坏项，保留合法模型', async () => {
    const invoke = vi.fn(async () => ({
      ...caps('valid'),
      availableModels: [...caps('valid').availableModels, null],
    }));
    const getCapabilities = vi.fn(async (k: string) => caps(`local:${k}`));
    vi.stubGlobal('window', {
      electronAPI: { maker: { getCapabilities }, deviceLink: { invoke } },
    });
    const mod = await import('@/hooks/useAgentCapabilities');
    const listener = vi.fn();
    mod.subscribeDeviceCapabilities('dev-invalid-item', 'codex', listener);

    await mod.prefetchDeviceCapabilities('dev-invalid-item');

    expect(mod.getCachedCapabilities('codex', 'dev-invalid-item')?.availableModels).toHaveLength(1);
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'ready',
        capabilities: expect.objectContaining({
          availableModels: [expect.objectContaining({ displayName: 'valid' })],
        }),
      }),
    );
  });

  it.each([
    { label: '空数组', value: [] },
    { label: '未知 agent', value: ['future-agent'] },
    { label: '重复 agent', value: ['codex', 'codex'] },
  ])('newSessionDefault 非法（$label）时丢掉该模型，不整表失败', async ({ value }) => {
    const invoke = vi.fn(async () => ({
      ...caps('invalid-default'),
      availableModels: [
        {
          ...caps('invalid-default').availableModels[0],
          newSessionDefault: value,
        },
      ],
    }));
    const getCapabilities = vi.fn(async (k: string) => caps(`local:${k}`));
    vi.stubGlobal('window', {
      electronAPI: { maker: { getCapabilities }, deviceLink: { invoke } },
    });
    const mod = await import('@/hooks/useAgentCapabilities');
    const listener = vi.fn();
    mod.subscribeDeviceCapabilities('dev-invalid-default', 'codex', listener);

    await mod.prefetchDeviceCapabilities('dev-invalid-default');

    expect(mod.getCachedCapabilities('codex', 'dev-invalid-default')?.availableModels).toEqual([]);
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'ready',
        capabilities: expect.objectContaining({ availableModels: [] }),
      }),
    );
  });

  it('接受 v3 的 Pi 新任务默认标记', async () => {
    const invoke = vi.fn(async () => ({
      ...caps('pi-default'),
      availableModels: [
        {
          ...caps('pi-default').availableModels[0],
          newSessionDefault: ['pi'],
        },
      ],
    }));
    vi.stubGlobal('window', {
      electronAPI: { maker: { getCapabilities: vi.fn() }, deviceLink: { invoke } },
    });
    const mod = await import('@/hooks/useAgentCapabilities');

    await mod.prefetchDeviceCapabilities('dev-pi-default');

    expect(
      mod.getCachedCapabilities('pi', 'dev-pi-default')?.availableModels[0]?.newSessionDefault,
    ).toEqual(['pi']);
  });

  it('模型默认 effort 不在可用列表中时丢掉该行，不整表失败', async () => {
    const invoke = vi.fn(async () => ({
      ...caps('invalid-effort'),
      availableModels: [
        {
          id: 'm',
          displayName: 'Invalid Effort',
          contextWindow: 1,
          efforts: ['low'],
          defaultEffort: 'high',
        },
      ],
    }));
    const getCapabilities = vi.fn(async (k: string) => caps(`local:${k}`));
    vi.stubGlobal('window', {
      electronAPI: { maker: { getCapabilities }, deviceLink: { invoke } },
    });
    const mod = await import('@/hooks/useAgentCapabilities');
    const listener = vi.fn();
    mod.subscribeDeviceCapabilities('dev-invalid-effort', 'codex', listener);

    await mod.prefetchDeviceCapabilities('dev-invalid-effort');

    expect(mod.getCachedCapabilities('codex', 'dev-invalid-effort')?.availableModels).toEqual([]);
    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({
        status: 'ready',
        capabilities: expect.objectContaining({ availableModels: [] }),
      }),
    );
  });

  it.each(['effortLevels', 'permissionModes'] as const)(
    '%s 混入非法 descriptor 时不得发布 ready',
    async (field) => {
      const invoke = vi.fn(async () => ({
        ...caps('invalid-descriptor'),
        [field]: [{ id: 'invalid', displayName: null }],
      }));
      const getCapabilities = vi.fn(async (k: string) => caps(`local:${k}`));
      vi.stubGlobal('window', {
        electronAPI: { maker: { getCapabilities }, deviceLink: { invoke } },
      });
      const mod = await import('@/hooks/useAgentCapabilities');
      const listener = vi.fn();
      mod.subscribeDeviceCapabilities(`dev-invalid-${field}`, 'codex', listener);

      await mod.prefetchDeviceCapabilities(`dev-invalid-${field}`);

      expect(listener).toHaveBeenCalledWith({
        status: 'error',
        error: 'Invalid agent capabilities response',
      });
      expect(mod.getCachedCapabilities('codex', `dev-invalid-${field}`)).toBeNull();
    },
  );

  it('key 隔离:local / dev-1 / dev-2 各自独立不串', async () => {
    stubElectron();
    const mod = await import('@/hooks/useAgentCapabilities');
    await mod.preloadAllCapabilities();
    await mod.prefetchDeviceCapabilities('dev-1');
    await mod.prefetchDeviceCapabilities('dev-2');
    expect(mod.getCachedCapabilities('codex')?.availableModels[0].displayName).toBe('local:codex');
    expect(mod.getCachedCapabilities('codex', 'dev-1')?.availableModels[0].displayName).toBe(
      'dev-1:codex',
    );
    expect(mod.getCachedCapabilities('codex', 'dev-2')?.availableModels[0].displayName).toBe(
      'dev-2:codex',
    );
  });

  it('inflight 去重:同 key 并发只发一次请求', async () => {
    const { invoke } = stubElectron();
    const mod = await import('@/hooks/useAgentCapabilities');
    await Promise.all([
      mod.prefetchDeviceCapabilities('dev-1'),
      mod.prefetchDeviceCapabilities('dev-1'),
    ]);
    expect(invoke).toHaveBeenCalledTimes(3);
  });

  it('驱逐:evict 只清该设备,本地与其它设备保留', async () => {
    stubElectron();
    const mod = await import('@/hooks/useAgentCapabilities');
    await mod.preloadAllCapabilities();
    await mod.prefetchDeviceCapabilities('dev-1');
    await mod.prefetchDeviceCapabilities('dev-2');
    mod.evictDeviceCapabilities('dev-1');
    expect(mod.getCachedCapabilities('claude-code', 'dev-1')).toBeNull();
    expect(mod.getCachedCapabilities('codex', 'dev-1')).toBeNull();
    expect(mod.getCachedCapabilities('claude-code', 'dev-2')).not.toBeNull();
    expect(mod.getCachedCapabilities('claude-code')).not.toBeNull();
  });

  it('[New-E] evict 在途 prefetch → 结果丢弃,不复活缓存', async () => {
    const resolvers: Array<(v: Caps) => void> = [];
    const invoke = vi.fn(() => new Promise<Caps>((r) => resolvers.push(r)));
    const getCapabilities = vi.fn(async (k: string) => caps(`local:${k}`));
    vi.stubGlobal('window', {
      electronAPI: { maker: { getCapabilities }, deviceLink: { invoke } },
    });
    const mod = await import('@/hooks/useAgentCapabilities');

    const p = mod.prefetchDeviceCapabilities('dev-1');
    mod.evictDeviceCapabilities('dev-1');
    resolvers.forEach((r) => r(caps('dev-1:stale')));
    await p;

    expect(mod.getCachedCapabilities('claude-code', 'dev-1')).toBeNull();
    expect(mod.getCachedCapabilities('codex', 'dev-1')).toBeNull();
  });

  it('[New-E] evict 后的新一轮 fetch 不被旧在途回调误删 inflight,能正常落缓存', async () => {
    const resolvers: Array<(v: Caps) => void> = [];
    const invoke = vi.fn(() => new Promise<Caps>((r) => resolvers.push(r)));
    const getCapabilities = vi.fn(async (k: string) => caps(`local:${k}`));
    vi.stubGlobal('window', {
      electronAPI: { maker: { getCapabilities }, deviceLink: { invoke } },
    });
    const mod = await import('@/hooks/useAgentCapabilities');

    const p1 = mod.prefetchDeviceCapabilities('dev-1');
    mod.evictDeviceCapabilities('dev-1');
    const p2 = mod.prefetchDeviceCapabilities('dev-1');
    resolvers.forEach((r) => r(caps('dev-1:fresh')));
    await Promise.all([p1, p2]);

    expect(mod.getCachedCapabilities('claude-code', 'dev-1')?.availableModels[0].displayName).toBe(
      'dev-1:fresh',
    );
  });

  it('provider revision 后两个 agent 的新快照都会通知已挂载订阅者', async () => {
    stubElectron();
    const mod = await import('@/hooks/useAgentCapabilities');
    const claudeListener = vi.fn();
    const codexListener = vi.fn();
    mod.subscribeDeviceCapabilities('dev-1', 'claude-code', claudeListener);
    mod.subscribeDeviceCapabilities('dev-1', 'codex', codexListener);

    await mod.prefetchDeviceCapabilities('dev-1');

    expect(claudeListener).toHaveBeenCalledWith({
      status: 'ready',
      capabilities: expect.objectContaining({
        availableModels: [expect.objectContaining({ displayName: 'dev-1:claude-code' })],
      }),
    });
    expect(codexListener).toHaveBeenCalledWith({
      status: 'ready',
      capabilities: expect.objectContaining({
        availableModels: [expect.objectContaining({ displayName: 'dev-1:codex' })],
      }),
    });
  });

  it('revision 后新能力先完成、旧能力后完成时只通知并保留新快照', async () => {
    const resolvers: Array<(v: Caps) => void> = [];
    const invoke = vi.fn(() => new Promise<Caps>((resolve) => resolvers.push(resolve)));
    const getCapabilities = vi.fn(async (k: string) => caps(`local:${k}`));
    vi.stubGlobal('window', {
      electronAPI: { maker: { getCapabilities }, deviceLink: { invoke } },
    });
    const mod = await import('@/hooks/useAgentCapabilities');
    const claudeListener = vi.fn();
    const codexListener = vi.fn();
    mod.subscribeDeviceCapabilities('dev-1', 'claude-code', claudeListener);
    mod.subscribeDeviceCapabilities('dev-1', 'codex', codexListener);

    const stale = mod.prefetchDeviceCapabilities('dev-1');
    mod.evictDeviceCapabilities('dev-1');
    const fresh = mod.prefetchDeviceCapabilities('dev-1');
    resolvers[3](caps('fresh:claude'));
    resolvers[4](caps('fresh:codex'));
    resolvers[5](caps('fresh:pi'));
    await fresh;
    resolvers[0](caps('stale:claude'));
    resolvers[1](caps('stale:codex'));
    resolvers[2](caps('stale:pi'));
    await stale;

    expect(claudeListener).toHaveBeenNthCalledWith(1, { status: 'loading' });
    expect(codexListener).toHaveBeenNthCalledWith(1, { status: 'loading' });
    expect(claudeListener).toHaveBeenNthCalledWith(2, {
      status: 'ready',
      capabilities: expect.objectContaining({
        availableModels: [expect.objectContaining({ displayName: 'fresh:claude' })],
      }),
    });
    expect(codexListener).toHaveBeenNthCalledWith(2, {
      status: 'ready',
      capabilities: expect.objectContaining({
        availableModels: [expect.objectContaining({ displayName: 'fresh:codex' })],
      }),
    });
    expect(mod.getCachedCapabilities('claude-code', 'dev-1')?.availableModels[0].displayName).toBe(
      'fresh:claude',
    );
    expect(mod.getCachedCapabilities('codex', 'dev-1')?.availableModels[0].displayName).toBe(
      'fresh:codex',
    );
  });
});

it('expires a remote capabilities snapshot at the forwarded host deadline', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  try {
    const invoke = vi.fn(async (deviceId: string, _channel: string, args: unknown[]) => ({
      ...caps(`${deviceId}:${String(args[0])}`),
      providerContinuity: { stale: true, remainingMs: 1000 },
    }));
    const getCapabilities = vi.fn(async (kind: string) => caps(`local:${kind}`));
    vi.stubGlobal('window', { electronAPI: { maker: { getCapabilities }, deviceLink: { invoke } } });
    const mod = await import('@/hooks/useAgentCapabilities');
    await mod.prefetchDeviceCapabilities('dev-1');
    expect(mod.getCachedCapabilities('codex', 'dev-1')).not.toBeNull();

    invoke.mockRejectedValue(new Error('[DEVICE_LINK_NOT_CONNECTED] offline'));
    await vi.advanceTimersByTimeAsync(1001);
    expect(mod.getCachedCapabilities('codex', 'dev-1')).toBeNull();
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});

it('keeps the host deadline across a retained capability refresh', async () => {
  vi.useFakeTimers({ toFake: ['Date', 'performance', 'setTimeout', 'clearTimeout'] });
  try {
    const invoke = vi.fn(async (deviceId: string, _channel: string, args: unknown[]) => ({
      ...caps(`${deviceId}:${String(args[0])}`),
      providerContinuity: { stale: true, remainingMs: 1000 },
    }));
    const getCapabilities = vi.fn(async (kind: string) => caps(`local:${kind}`));
    vi.stubGlobal('window', { electronAPI: { maker: { getCapabilities }, deviceLink: { invoke } } });
    const mod = await import('@/hooks/useAgentCapabilities');
    await mod.prefetchDeviceCapabilities('dev-1');
    const events = vi.fn();
    const off = mod.subscribeDeviceCapabilities('dev-1', 'codex', events);
    events.mockClear();

    mod.evictDeviceCapabilities('dev-1', { retainDisplaySnapshot: true });
    expect(events).toHaveBeenCalledWith({ status: 'loading', retainDisplaySnapshot: true });
    const reads = invoke.mock.calls.length;
    await vi.advanceTimersByTimeAsync(1001);
    expect(events).toHaveBeenCalledWith({ status: 'loading' });
    expect(events.mock.calls.at(-1)?.[0]).toMatchObject({ status: 'ready' });
    expect(invoke.mock.calls.length).toBe(reads + 1);
    expect(mod.getCachedCapabilities('codex', 'dev-1')).not.toBeNull();
    await vi.advanceTimersByTimeAsync(1001);
    expect(events).toHaveBeenCalledWith({ status: 'error',
      error: '[MODEL_VISIBILITY_NOT_READY] Agent capabilities snapshot expired' });
    expect(mod.getCachedCapabilities('codex', 'dev-1')).toBeNull();
    off();
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
