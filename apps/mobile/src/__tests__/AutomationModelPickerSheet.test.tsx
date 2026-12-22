// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { buildMobileScheduleInput, createMobileScheduleDraft } from '@cindy/maker-shared/schedule-form';
import { markAgentCapabilitiesStaleForDevice, resetAgentCapabilitiesCache } from '@/session/agentCapabilitiesCache';
import {
  AutomationModelPickerSheet,
  automationDraftModelLabel,
} from '@/scheduler/AutomationModelPickerSheet';

const h = vi.hoisted(() => {
  const getCapabilities = vi.fn(async () => ({ supportsScheduleAgentDeviceSelection: true }));
  return {
    picker: null as any,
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
  useRemoteAgentCatalogs: () => [],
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
    resetAgentCapabilitiesCache();
    h.picker = null;
    h.resolveHostModelGroup.mockReset();
    host = document.createElement('div');
    root = createRoot(host);
  });

  afterEach(() => act(() => root.unmount()));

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
});
