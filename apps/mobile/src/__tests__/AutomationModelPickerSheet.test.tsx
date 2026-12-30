// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildMobileScheduleInput, createMobileScheduleDraft } from '@cindy/maker-shared/schedule-form';
import {
  __testing as authOwnerTesting,
  setMobileAuthOwner,
} from '@/auth/authOwnerGeneration';
import {
  __testing as relayTesting,
  setActiveSelfHostedRelay,
} from '@/device-link/selfHostedRelayRouting';
import {
  commitAgentCapabilities,
  evictAgentCapabilitiesForDevice,
  getAgentCapabilitiesGeneration,
  markAgentCapabilitiesStaleForDevice,
  resetAgentCapabilitiesCache,
} from '@/session/agentCapabilitiesCache';
import { normalizeMobileAgentCapabilities } from '@/session/agentCapabilities';
import {
  AutomationModelPickerSheet,
  automationDraftModelLabel,
} from '@/scheduler/AutomationModelPickerSheet';

const h = vi.hoisted(() => {
  const getCapabilities = vi.fn(async (_agentKind?: string): Promise<Record<string, unknown>> => ({
    supportsScheduleAgentDeviceSelection: true,
  }));
  return {
    picker: null as any,
    remoteCatalogsEnabled: [] as boolean[],
    resolveHostModelGroup: vi.fn(),
    getCapabilities,
    maker: { getCapabilities },
  };
});

vi.mock('react-native', () => ({
  Alert: { alert: vi.fn() },
  Platform: { OS: 'ios' },
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/auth/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'u1' } }),
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({ invoke: vi.fn(), connectionEpoch: 1 }),
}));
vi.mock('@/device-link/useDeviceProviders', () => ({
  useDeviceProviders: () => ({
    providers: [{
      id: 'openai',
      name: 'OpenAI',
      connected: true,
      models: { codex: [{ id: 'gpt-5.5', name: 'GPT-5.5' }] },
    }],
    ready: true,
    loading: false,
    unsupported: false,
    modelVisibilityOverrides: {},
  }),
}));
vi.mock('@/device-link/useMobileMakerTransport', () => ({
  useMobileMakerTransport: () => h.maker,
}));
vi.mock('@/session/hostModelGroups', () => ({
  useHostModelGroupsPayload: () => ({
    groups: [{ id: 'route-daily', name: 'Daily Mix', sources: 2, strategy: 'priority' }],
    sourceRoutes: [],
    expandedRoutes: [],
  }),
  useHostModelGroupPickerOptions: (_groups: any, _active: any, onSelect: any) => ({
    rows: [{ id: 'route-daily', title: 'Daily Mix', subtitle: '2', selected: false }],
    onSelect,
  }),
  resolveHostModelGroup: (...args: any[]) => h.resolveHostModelGroup(...args),
}));
vi.mock('@/session/useRemoteAgentCatalogs', () => ({
  useRemoteAgentCatalogs: (opts: { enabled?: boolean }) => {
    h.remoteCatalogsEnabled.push(Boolean(opts?.enabled));
    return [];
  },
}));
vi.mock('@/session/pluginEngines', () => ({
  PLUGIN_ENGINE_DEFAULT_MODEL: 'default',
  findPluginEngine: () => undefined,
  isPluginEngineEffort: () => false,
  pluginEngineModelName: () => undefined,
  usePluginEngines: () => ({ engines: [], refresh: vi.fn() }),
  useControlledRemotePluginEngines: () => ({ engines: [], refresh: vi.fn() }),
}));
vi.mock('@/session/ModelPickerSheet', () => ({
  ModelPickerSheet: (props: any) => {
    h.picker = props;
    return null;
  },
}));

describe('AutomationModelPickerSheet', () => {
  let host: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    authOwnerTesting.reset();
    relayTesting.reset();
    setMobileAuthOwner('u1');
    resetAgentCapabilitiesCache();
    h.picker = null;
    h.remoteCatalogsEnabled = [];
    h.getCapabilities.mockReset();
    h.getCapabilities.mockImplementation(async () => ({ supportsScheduleAgentDeviceSelection: true }));
    h.maker = { getCapabilities: h.getCapabilities };
    h.resolveHostModelGroup.mockReset();
    host = document.createElement('div');
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    authOwnerTesting.reset();
    relayTesting.reset();
  });

  it.each(['open', 'closed', 'churn'] as const)('rechecks cold capabilities after a provider push while %s', async mode => {
    vi.useFakeTimers();
    const deviceId = 'cold-device-' + mode;
    const read = h.getCapabilities;
    read.mockClear();
    const invalidate = async () => {
      markAgentCapabilitiesStaleForDevice(deviceId, 'provider-push');
      return { supportsScheduleAgentDeviceSelection: false };
    };
    read.mockImplementationOnce(invalidate);
    if (mode === 'churn') read.mockImplementationOnce(invalidate).mockImplementationOnce(invalidate);
    try {
      await act(async () => root.render(createElement(AutomationModelPickerSheet, {
        visible: true, deviceId, draft: createMobileScheduleDraft(), onChange: vi.fn(), onClose: vi.fn(),
      })));
      expect(read).toHaveBeenCalledTimes(1);
      expect(h.picker.unified.remote).toBeUndefined();
      if (mode === 'closed') await act(async () => root.render(null));
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(read).toHaveBeenCalledTimes(mode === 'open' ? 2 : mode === 'closed' ? 1 : 3);
      if (mode === 'open') expect(h.picker.unified.remote?.hostDeviceId).toBe(deviceId);
      if (mode === 'churn') expect(h.picker.unified.remote).toBeUndefined();
    } finally {
      read.mockReset();
      vi.useRealTimers();
    }
  });

  it('formats follow-default, follow-task, smart route, and concrete model labels', () => {
    const t = ((key: string) => key) as any;
    const base = createMobileScheduleDraft();
    expect(automationDraftModelLabel(base, t)).toBe('models.unified.followDefault');
    expect(automationDraftModelLabel({ ...base, targetSessionId: 'sess-1' }, t)).toBe('models.unified.followTask');
    expect(automationDraftModelLabel({ ...base, model: 'gpt-5.5', effort: 'high', fastMode: true }, t, { modelName: 'GPT-5.5' }))
      .toBe('GPT-5.5 · models.options.effortLevels.high · models.options.fastMode');
    expect(automationDraftModelLabel({ ...base, modelGroup: 'route-daily', model: 'gpt-5.5' }, t, { routeName: 'Daily Mix', modelName: 'GPT-5.5' }))
      .toBe('Daily Mix (GPT-5.5)');
  });

  it('wires fallbackOption, catalogDeviceLabel, model selection, and smart route resolution', async () => {
    const onChange = vi.fn();
    const draft = { ...createMobileScheduleDraft(), model: 'gpt-5.5', providerId: 'openai', modelGroup: 'route-daily' };
    await act(async () => root.render(createElement(AutomationModelPickerSheet, {
      visible: true,
      deviceId: 'mac-1',
      deviceName: 'Studio Mac',
      draft,
      onChange,
      onClose: vi.fn(),
    })));
    expect(h.picker.unified.catalogDeviceLabel).toBe('Studio Mac');
    expect(h.picker.unified.fallbackOption?.title).toBe('models.unified.followDefault');
    expect(h.picker.unified.fallbackOption?.selected).toBe(false);

    await h.picker.unified.fallbackOption.onSelect();
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({ model: '', providerId: '', effort: '', fastMode: false, modelGroup: null }),
      { modelName: null, routeName: null },
    );

    await h.picker.unified.onSelect({
      agent: 'codex',
      providerId: 'openai',
      modelId: 'gpt-5.5',
      effort: 'high',
      fast: false,
    });
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.5', effort: 'high', modelGroup: null }),
      { modelName: 'GPT-5.5', routeName: null },
    );

    h.resolveHostModelGroup.mockResolvedValue({
      outcome: 'routed',
      groupName: 'Daily Mix',
      modelName: 'GPT-5.5',
      route: { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.5', effort: 'medium', fastMode: false },
    });
    await h.picker.unified.modelGroups.onSelect('route-daily');
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ agentKind: 'codex', providerId: 'openai', model: 'gpt-5.5', effort: 'medium', modelGroup: 'route-daily' }),
      { routeName: 'Daily Mix', modelName: 'GPT-5.5' },
    );
  });

  it('clears stale ACP agentKind, preserves bound-session modelAgentKind, and clears remote device marker on edit', async () => {
    const onChange = vi.fn();
    const draft = {
      ...createMobileScheduleDraft(),
      targetSessionId: 'sess-1',
      boundAgent: { sessionId: 'sess-1', agentKind: 'codex' as const },
      agentKind: 'acp' as const,
      modelAgentKind: 'acp' as const,
      modelAgentDeviceId: 'remote-mac',
      providerId: 'acp-plugin:demo:engine',
      model: 'default',
      modelGroup: 'route-old',
    };
    await act(async () => root.render(createElement(AutomationModelPickerSheet, {
      visible: true,
      deviceId: 'mac-1',
      deviceName: 'Studio Mac',
      draft,
      onChange,
      onClose: vi.fn(),
    })));

    await h.picker.unified.fallbackOption.onSelect();
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        agentKind: 'codex',
        model: '',
        providerId: '',
        modelAgentKind: undefined,
        modelAgentDeviceId: '',
      }),
      { modelName: null, routeName: null },
    );

    await h.picker.unified.onSelect({
      agent: 'codex',
      providerId: 'openai',
      modelId: 'gpt-5.5',
      effort: 'high',
      fast: true,
    });
    expect(onChange).toHaveBeenLastCalledWith(
      expect.objectContaining({
        agentKind: 'codex',
        modelAgentKind: 'codex',
        modelAgentDeviceId: '',
        providerId: 'openai',
        model: 'gpt-5.5',
        fastMode: true,
      }),
      { modelName: 'GPT-5.5', routeName: null },
    );
    expect(buildMobileScheduleInput({ ...draft, ...onChange.mock.lastCall?.[0] })).toMatchObject({
      targetSessionId: 'sess-1', modelGroup: null, model: 'gpt-5.5', providerId: 'openai',
    });

    h.resolveHostModelGroup.mockResolvedValue({
      outcome: 'routed', groupName: 'Daily Mix', modelName: 'GPT-5.5',
      route: { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.5', effort: 'medium', fastMode: false },
    });
    await h.picker.unified.modelGroups.onSelect('route-daily');
    expect(buildMobileScheduleInput({ ...draft, ...onChange.mock.lastCall?.[0] })).toMatchObject({
      targetSessionId: 'sess-1', modelGroup: 'route-daily',
    });
  });

  it('does not pass claude-code capabilities when the active draft targets codex', async () => {
    const draft = { ...createMobileScheduleDraft(), agentKind: 'codex' as const, model: 'gpt-5.5', providerId: 'openai' };
    await act(async () => root.render(createElement(AutomationModelPickerSheet, {
      visible: true,
      deviceId: 'mac-codex',
      deviceName: 'Studio Mac',
      draft,
      onChange: vi.fn(),
      onClose: vi.fn(),
    })));
    expect(h.picker.agentKind).toBe('codex');
    expect(h.picker.capabilities).toBeNull();
  });

  it('falls back to codex on a Codex-only Host without leaking codex capabilities to claude-code', async () => {
    h.getCapabilities.mockImplementation(async (agentKind?: string) => {
      if (agentKind === 'claude-code') throw new Error("Agent 'claude-code' is not registered");
      if (agentKind === 'codex') {
        return {
          supportsScheduleAgentDeviceSelection: true,
          availableModels: [{ id: 'gpt-5.5', displayName: 'GPT-5.5', contextWindow: 128000 }],
        };
      }
      throw new Error(`unexpected agent ${agentKind}`);
    });
    await act(async () => root.render(createElement(AutomationModelPickerSheet, {
      visible: true,
      deviceId: 'host-codex-only',
      deviceName: 'Codex Host',
      draft: createMobileScheduleDraft(),
      onChange: vi.fn(),
      onClose: vi.fn(),
    })));
    expect(h.getCapabilities.mock.calls.map(([kind]) => kind)).toEqual(['claude-code', 'codex']);
    expect(h.picker.unified.remote?.hostDeviceId).toBe('host-codex-only');
    expect(h.remoteCatalogsEnabled.at(-1)).toBe(true);
    expect(h.picker.capabilities).toBeNull();
  });

  it('falls back to pi on a Pi-only Host and enables remote catalogs', async () => {
    h.getCapabilities.mockImplementation(async (agentKind?: string) => {
      if (agentKind === 'claude-code' || agentKind === 'codex') {
        throw new Error(`Agent '${agentKind}' is not registered`);
      }
      return { supportsScheduleAgentDeviceSelection: true };
    });
    await act(async () => root.render(createElement(AutomationModelPickerSheet, {
      visible: true,
      deviceId: 'host-pi-only',
      draft: createMobileScheduleDraft(),
      onChange: vi.fn(),
      onClose: vi.fn(),
    })));
    expect(h.getCapabilities.mock.calls.map(([kind]) => kind)).toEqual(['claude-code', 'codex', 'pi']);
    expect(h.picker.unified.remote?.hostDeviceId).toBe('host-pi-only');
    expect(h.remoteCatalogsEnabled.at(-1)).toBe(true);
    expect(h.picker.capabilities).toBeNull();
  });

  it('keeps remote catalogs disabled when none of the three builtin agents is registered', async () => {
    h.getCapabilities.mockImplementation(async (agentKind?: string) => {
      throw new Error(`Agent '${agentKind}' is not registered`);
    });
    await act(async () => root.render(createElement(AutomationModelPickerSheet, {
      visible: true,
      deviceId: 'host-none',
      draft: createMobileScheduleDraft(),
      onChange: vi.fn(),
      onClose: vi.fn(),
    })));
    expect(h.getCapabilities.mock.calls.map(([kind]) => kind)).toEqual(['claude-code', 'codex', 'pi']);
    expect(h.picker.unified.remote).toBeUndefined();
    expect(h.remoteCatalogsEnabled.at(-1)).toBe(false);
  });

  it('does not fall back to other engines when the Host stays offline', async () => {
    vi.useFakeTimers();
    h.getCapabilities.mockRejectedValue(Object.assign(new Error('[DEVICE_OFFLINE] offline'), { code: 'DEVICE_OFFLINE' }));
    try {
      await act(async () => root.render(createElement(AutomationModelPickerSheet, {
        visible: true,
        deviceId: 'host-offline',
        draft: createMobileScheduleDraft(),
        onChange: vi.fn(),
        onClose: vi.fn(),
      })));
      await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
      expect(h.getCapabilities.mock.calls.every(([kind]) => kind === 'claude-code')).toBe(true);
      expect(h.picker.unified.remote).toBeUndefined();
      expect(h.remoteCatalogsEnabled.at(-1)).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps single-call desktop behavior unchanged when claude-code responds directly', async () => {
    h.getCapabilities.mockResolvedValue({
      supportsScheduleAgentDeviceSelection: true,
      availableModels: [{ id: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', contextWindow: 200000 }],
    });
    await act(async () => root.render(createElement(AutomationModelPickerSheet, {
      visible: true,
      deviceId: 'desktop-mac',
      draft: createMobileScheduleDraft(),
      onChange: vi.fn(),
      onClose: vi.fn(),
    })));
    expect(h.getCapabilities.mock.calls.map(([kind]) => kind)).toEqual(['claude-code']);
    expect(h.picker.unified.remote?.hostDeviceId).toBe('desktop-mac');
    expect(h.picker.capabilities?.availableModels[0]?.id).toBe('claude-sonnet-4-6');
  });

  it('still shows remote models when a slow Host responds after more than 5 seconds', async () => {
    vi.useFakeTimers();
    h.getCapabilities.mockImplementation((agentKind?: string) => {
      if (agentKind === 'claude-code') return Promise.reject(new Error("Agent 'claude-code' is not registered"));
      return new Promise((resolve) => {
        setTimeout(() => resolve({ supportsScheduleAgentDeviceSelection: true }), 6_000);
      });
    });
    try {
      await act(async () => root.render(createElement(AutomationModelPickerSheet, {
        visible: true,
        deviceId: 'host-slow',
        draft: createMobileScheduleDraft(),
        onChange: vi.fn(),
        onClose: vi.fn(),
      })));
      await act(async () => { await vi.advanceTimersByTimeAsync(5_500); });
      expect(h.picker.unified.remote).toBeUndefined();
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(h.picker.unified.remote?.hostDeviceId).toBe('host-slow');
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers remote models after a transient disconnect retry on fallback', async () => {
    vi.useFakeTimers();
    let codexAttempts = 0;
    h.getCapabilities.mockImplementation(async (agentKind?: string) => {
      if (agentKind === 'claude-code') throw new Error("Agent 'claude-code' is not registered");
      codexAttempts += 1;
      if (codexAttempts === 1) throw Object.assign(new Error('[DEVICE_OFFLINE] reconnecting'), { code: 'DEVICE_OFFLINE' });
      return { supportsScheduleAgentDeviceSelection: true };
    });
    try {
      await act(async () => root.render(createElement(AutomationModelPickerSheet, {
        visible: true,
        deviceId: 'host-reconnect',
        draft: createMobileScheduleDraft(),
        onChange: vi.fn(),
        onClose: vi.fn(),
      })));
      await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
      expect(codexAttempts).toBe(2);
      expect(h.picker.unified.remote?.hostDeviceId).toBe('host-reconnect');
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps claude-code capabilities and remote entry intact when codex capabilities arrive later', async () => {
    const deviceId = 'host-dual';
    h.getCapabilities.mockResolvedValue({
      supportsScheduleAgentDeviceSelection: true,
      availableModels: [{ id: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', contextWindow: 200000 }],
    });
    await act(async () => root.render(createElement(AutomationModelPickerSheet, {
      visible: true,
      deviceId,
      draft: createMobileScheduleDraft(),
      onChange: vi.fn(),
      onClose: vi.fn(),
    })));
    expect(h.picker.unified.remote?.hostDeviceId).toBe(deviceId);
    expect(h.picker.capabilities?.availableModels[0]?.id).toBe('claude-sonnet-4-6');

    await act(async () => {
      commitAgentCapabilities(
        deviceId,
        'codex',
        getAgentCapabilitiesGeneration(deviceId),
        normalizeMobileAgentCapabilities({
          availableModels: [{ id: 'gpt-5.5', displayName: 'GPT-5.5', contextWindow: 128000 }],
          supportsScheduleAgentDeviceSelection: false,
        })!,
      );
    });
    expect(h.picker.unified.remote?.hostDeviceId).toBe(deviceId);
    expect(h.picker.capabilities?.availableModels[0]?.id).toBe('claude-sonnet-4-6');
  });

  it.each(['closed', 'device-changed'] as const)(
    'ignores late capability probe results after %s',
    async (scenario) => {
      let resolveCodex!: (value: Record<string, unknown>) => void;
      const codexPromise = new Promise<Record<string, unknown>>((resolve) => { resolveCodex = resolve; });
      h.getCapabilities.mockImplementation((agentKind?: string) => {
        if (agentKind === 'claude-code') return Promise.reject(new Error("Agent 'claude-code' is not registered"));
        if (agentKind === 'codex') return codexPromise;
        return Promise.resolve({ supportsScheduleAgentDeviceSelection: false });
      });
      await act(async () => root.render(createElement(AutomationModelPickerSheet, {
        visible: true,
        deviceId: 'host-a',
        draft: createMobileScheduleDraft(),
        onChange: vi.fn(),
        onClose: vi.fn(),
      })));
      expect(h.getCapabilities.mock.calls.map(([kind]) => kind)).toEqual(['claude-code', 'codex']);
      if (scenario === 'closed') {
        await act(async () => root.render(createElement(AutomationModelPickerSheet, {
          visible: false,
          deviceId: 'host-a',
          draft: createMobileScheduleDraft(),
          onChange: vi.fn(),
          onClose: vi.fn(),
        })));
      } else {
        h.getCapabilities.mockResolvedValue({ supportsScheduleAgentDeviceSelection: false });
        await act(async () => root.render(createElement(AutomationModelPickerSheet, {
          visible: true,
          deviceId: 'host-b',
          draft: createMobileScheduleDraft(),
          onChange: vi.fn(),
          onClose: vi.fn(),
        })));
      }
      await act(async () => {
        resolveCodex({ supportsScheduleAgentDeviceSelection: true });
        await Promise.resolve();
      });
      expect(h.picker.unified.remote).toBeUndefined();
    },
  );

  it('drops stale probe results on account switch, re-probes under the new account, and receives later updates', async () => {
    let resolveOldCodex!: (value: Record<string, unknown>) => void;
    const oldCodexPromise = new Promise<Record<string, unknown>>((resolve) => { resolveOldCodex = resolve; });
    let phase: 'u1' | 'u2' = 'u1';
    h.getCapabilities.mockImplementation((agentKind?: string) => {
      if (phase === 'u1') {
        if (agentKind === 'claude-code') return Promise.reject(new Error("Agent 'claude-code' is not registered"));
        if (agentKind === 'codex') return oldCodexPromise;
        return Promise.resolve({ supportsScheduleAgentDeviceSelection: false });
      }
      return Promise.resolve({ supportsScheduleAgentDeviceSelection: false });
    });
    await act(async () => root.render(createElement(AutomationModelPickerSheet, {
      visible: true,
      deviceId: 'host-acct',
      draft: createMobileScheduleDraft(),
      onChange: vi.fn(),
      onClose: vi.fn(),
    })));
    expect(h.getCapabilities.mock.calls.map(([kind]) => kind)).toEqual(['claude-code', 'codex']);

    phase = 'u2';
    h.getCapabilities.mockClear();
    await act(async () => {
      setMobileAuthOwner('u2');
    });
    await act(async () => {
      resolveOldCodex({ supportsScheduleAgentDeviceSelection: true });
      await Promise.resolve();
    });
    expect(h.getCapabilities.mock.calls.map(([kind]) => kind)).toEqual(['claude-code']);
    expect(h.picker.unified.remote).toBeUndefined();

    await act(async () => {
      commitAgentCapabilities(
        'host-acct',
        'claude-code',
        getAgentCapabilitiesGeneration('host-acct'),
        normalizeMobileAgentCapabilities({
          supportsScheduleAgentDeviceSelection: true,
          availableModels: [{ id: 'claude-sonnet-4-6', displayName: 'Sonnet 4.6', contextWindow: 200000 }],
        })!,
      );
    });
    expect(h.picker.unified.remote?.hostDeviceId).toBe('host-acct');
    expect(h.picker.capabilities?.availableModels[0]?.id).toBe('claude-sonnet-4-6');
  });

  it('drops stale probe results on relay switch, re-probes under the new relay, and receives later updates', async () => {
    let resolveOldCodex!: (value: Record<string, unknown>) => void;
    const oldCodexPromise = new Promise<Record<string, unknown>>((resolve) => { resolveOldCodex = resolve; });
    let phase: 'r1' | 'r2' = 'r1';
    h.getCapabilities.mockImplementation((agentKind?: string) => {
      if (phase === 'r1') {
        if (agentKind === 'claude-code') return Promise.reject(new Error("Agent 'claude-code' is not registered"));
        if (agentKind === 'codex') return oldCodexPromise;
        return Promise.resolve({ supportsScheduleAgentDeviceSelection: false });
      }
      return Promise.resolve({ supportsScheduleAgentDeviceSelection: false });
    });
    await act(async () => root.render(createElement(AutomationModelPickerSheet, {
      visible: true,
      deviceId: 'host-relay',
      draft: createMobileScheduleDraft(),
      onChange: vi.fn(),
      onClose: vi.fn(),
    })));
    expect(h.getCapabilities.mock.calls.map(([kind]) => kind)).toEqual(['claude-code', 'codex']);

    phase = 'r2';
    h.getCapabilities.mockClear();
    await act(async () => {
      setActiveSelfHostedRelay({
        relayId: 'relay-next',
        name: 'Next Relay',
        baseUrl: 'https://relay-next.example.com',
        credential: null,
        signing: null,
      });
    });
    await act(async () => {
      resolveOldCodex({ supportsScheduleAgentDeviceSelection: true });
      await Promise.resolve();
    });
    expect(h.getCapabilities.mock.calls.map(([kind]) => kind)).toEqual(['claude-code']);
    expect(h.picker.unified.remote).toBeUndefined();

    await act(async () => {
      commitAgentCapabilities(
        'host-relay',
        'claude-code',
        getAgentCapabilitiesGeneration('host-relay'),
        normalizeMobileAgentCapabilities({
          supportsScheduleAgentDeviceSelection: true,
        })!,
      );
    });
    expect(h.picker.unified.remote?.hostDeviceId).toBe('host-relay');
  });

  it('keeps remote entry while re-probing same device after cache eviction, clears on failure, and clears immediately on device switch', async () => {
    h.getCapabilities.mockResolvedValue({ supportsScheduleAgentDeviceSelection: true });
    await act(async () => root.render(createElement(AutomationModelPickerSheet, {
      visible: true,
      deviceId: 'host-same',
      draft: createMobileScheduleDraft(),
      onChange: vi.fn(),
      onClose: vi.fn(),
    })));
    expect(h.picker.unified.remote?.hostDeviceId).toBe('host-same');

    await act(async () => {
      evictAgentCapabilitiesForDevice('host-same');
      await Promise.resolve();
    });

    let rejectProbe!: (err: Error) => void;
    h.getCapabilities.mockImplementation(() => new Promise((_, reject) => { rejectProbe = reject; }));
    h.maker = { getCapabilities: h.getCapabilities };
    await act(async () => root.render(createElement(AutomationModelPickerSheet, {
      visible: true,
      deviceId: 'host-same',
      draft: createMobileScheduleDraft(),
      onChange: vi.fn(),
      onClose: vi.fn(),
    })));
    expect(h.picker.unified.remote?.hostDeviceId).toBe('host-same');

    await act(async () => {
      rejectProbe(new Error('probe failed'));
      await Promise.resolve();
    });
    expect(h.picker.unified.remote).toBeUndefined();

    h.getCapabilities.mockResolvedValue({ supportsScheduleAgentDeviceSelection: true });
    await act(async () => root.render(createElement(AutomationModelPickerSheet, {
      visible: true,
      deviceId: 'host-c',
      draft: createMobileScheduleDraft(),
      onChange: vi.fn(),
      onClose: vi.fn(),
    })));
    expect(h.picker.unified.remote?.hostDeviceId).toBe('host-c');

    h.getCapabilities.mockImplementation(() => new Promise(() => {}));
    await act(async () => root.render(createElement(AutomationModelPickerSheet, {
      visible: true,
      deviceId: 'host-d',
      draft: createMobileScheduleDraft(),
      onChange: vi.fn(),
      onClose: vi.fn(),
    })));
    expect(h.picker.unified.remote).toBeUndefined();
  });
});
