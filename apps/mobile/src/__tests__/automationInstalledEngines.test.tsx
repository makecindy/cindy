// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMobileScheduleDraft } from '@cindy/maker-shared/schedule-form';
import type { RemoteSchedule } from '@cindy/maker-shared/schedule-types';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { setActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
import { resetAgentCapabilitiesCache } from '@/session/agentCapabilitiesCache';
import {
  availableBuiltinAgentKinds,
  cachedAvailableAgentKindsByDevice,
  useDeviceAvailableAgentKinds,
  type AvailableAgentsLink,
} from '@/session/availableAgentKinds';
import { AutomationFormSheet, type AutomationFormSheetProps } from '@/scheduler/AutomationFormSheet';
import {
  AutomationModelPickerSheet,
  type AutomationModelPickerSheetProps,
} from '@/scheduler/AutomationModelPickerSheet';

const state = vi.hoisted(() => {
  const alert = vi.fn();
  const openLink = vi.fn(async () => undefined);
  const invoke = vi.fn();
  const getCapabilities = vi.fn(async () => ({ supportsScheduleAgentDeviceSelection: false }));
  const listAvailableAgentsByDevice = new Map<string, () => Promise<string[]>>();
  const listCallsByDevice = new Map<string, number>();
  const providersByDevice = new Map<string, any[]>();
  const pluginEngines = [] as any[];
  const views = [] as any[];
  const agentsChangedListeners = new Set<(deviceId: string) => void>();
  const makersByDevice = new Map<string, any>();
  const makerFor = (deviceId: string) => {
    if (!makersByDevice.has(deviceId)) {
      makersByDevice.set(deviceId, {
        deviceId,
        getCapabilities,
        listAvailableAgents(this: { deviceId: string }) {
          const targetId = this.deviceId;
          listCallsByDevice.set(targetId, (listCallsByDevice.get(targetId) ?? 0) + 1);
          const fn = listAvailableAgentsByDevice.get(targetId);
          return fn ? fn() : Promise.resolve(['claude-code', 'codex', 'pi']);
        },
      });
    }
    return makersByDevice.get(deviceId);
  };
  return {
    makerFor,
    noRemoteCatalogs: [] as any[],
    remoteCatalogs: [] as any[],
    modelGroups: undefined as any,
    alert,
    openLink,
    invoke,
    getCapabilities,
    listAvailableAgentsByDevice,
    listCallsByDevice,
    providersByDevice,
    pluginEngines,
    views,
    agentsChangedListeners,
  };
});

vi.mock('expo-crypto', () => ({ randomUUID: () => 'test-uuid' }));
vi.mock('expo-image', () => ({ Image: () => null }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
    removeItem: vi.fn(async () => undefined),
  },
}));
vi.mock('react-native', () => ({
  Alert: { alert: (...args: unknown[]) => state.alert(...args) },
  Animated: {
    Value: class { setValue() {} },
    timing: () => ({ start: (cb?: () => void) => cb?.() }),
    View: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  },
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => undefined }) },
  Easing: { bezier: () => () => 0 },
  Platform: { OS: 'android', select: (v: Record<string, unknown>) => v.android ?? v.default },
  Pressable: ({ children, onPress, disabled, testID }: any) =>
    createElement('div', { role: 'button', 'data-testid': testID, 'aria-disabled': disabled ? 'true' : undefined, onClick: disabled ? undefined : onPress }, typeof children === 'function' ? children({ pressed: false }) : children),
  ScrollView: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 },
  Switch: ({ value, onValueChange, testID, disabled }: any) =>
    createElement('input', { type: 'checkbox', 'data-testid': testID, checked: value, disabled, onChange: () => onValueChange?.(!value) }),
  Text: ({ children, testID }: any) => createElement('span', { 'data-testid': testID }, children),
  TextInput: ({ value, onChangeText, testID }: any) =>
    createElement('input', { 'data-testid': testID, value: value ?? '', onChange: (e: any) => onChangeText?.(e.target.value) }),
  View: ({ children, testID }: { children?: ReactNode; testID?: string }) => createElement('div', { 'data-testid': testID }, children),
  ActivityIndicator: () => null,
  useWindowDimensions: () => ({ width: 390, height: 844 }),
}));
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: 0, left: 0, right: 0 }),
}));
vi.mock('lucide-react-native', () => {
  const Icon = () => null;
  return { Check: Icon, ChevronDown: Icon, ChevronRight: Icon, ChevronUp: Icon, ChevronsUpDown: Icon, Clock: Icon, Search: Icon, X: Icon };
});
vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'zh-CN' },
  }),
}));
vi.mock('@/auth/AuthContext', () => ({
  useAuth: () => ({ user: { id: 'u1' }, accountGeneration: 1 }),
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ mode: 'light', colors: tokens.palettes.light }),
    useThemedStyles: (fn: (c: typeof tokens.palettes.light) => unknown) => fn(tokens.palettes.light),
  };
});
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: any) => createElement('span', { 'data-testid': testID }, children),
  TextInput: ({ value, onChangeText, testID }: any) =>
    createElement('input', { 'data-testid': testID, value: value ?? '', onChange: (e: any) => onChangeText?.(e.target.value) }),
}));
vi.mock('@/components/CompactFormSwitch', () => ({
  CompactFormSwitch: ({ value, onValueChange, testID }: any) =>
    createElement('input', { type: 'checkbox', 'data-testid': testID, checked: value, onChange: () => onValueChange?.(!value) }),
}));
vi.mock('@/components/ErrorNotice', () => ({
  ErrorNotice: ({ message, testID }: any) => createElement('div', { 'data-testid': testID }, message),
}));
vi.mock('@/components/mobileInteractionStyles', () => ({
  mobileInteractionStyles: {},
}));
vi.mock('@/platform/chrome', () => ({
  NativePullDownMenu: ({ children }: any) => children,
  usesNativePullDownMenu: () => false,
}));
vi.mock('@/theme/monoFont', () => ({
  monoFont: () => 'monospace',
}));
vi.mock('@/session/SheetModal', () => ({
  SheetModal: ({ visible, children }: any) => (visible ? createElement('div', null, children) : null),
}));
vi.mock('@/session/SheetSurface', () => ({
  SheetSurface: ({ children, headerLeading, headerTrailing, testID }: any) =>
    createElement('div', { 'data-testid': testID }, headerLeading, headerTrailing, children),
}));
vi.mock('@/scheduler/AutomationTimePickerDialog', () => ({
  AutomationTimePickerDialog: () => null,
}));
vi.mock('@/scheduler/automationsLocalizer', () => ({
  automationsPresentationLocalizer: {
    locale: 'zh-CN',
    translate: (_key: string, fallback: string) => fallback,
  },
}));
vi.mock('@/device-link/DeviceLinkContext', async () => {
  const React = await import('react');
  const DeviceLinkContext = React.createContext<any>(null);
  return {
    DeviceLinkContext,
    useDeviceLink: () => ({
      invoke: state.invoke,
      openLink: state.openLink,
      connectionEpoch: 1,
      onAgentsChanged: (listener: (deviceId: string) => void) => {
        state.agentsChangedListeners.add(listener);
        return () => state.agentsChangedListeners.delete(listener);
      },
    }),
  };
});
vi.mock('@/device-link/useDeviceProviders', () => ({
  useDeviceProviders: (deviceId: string) => ({
    providers: state.providersByDevice.get(deviceId) ?? [],
    ready: true,
    loading: false,
    unsupported: false,
    modelVisibilityOverrides: {},
  }),
}));
vi.mock('@/device-link/useMobileMakerTransport', () => ({
  useMobileMakerTransport: (deviceId: string) => state.makerFor(deviceId),
}));
vi.mock('@/session/hostModelGroups', () => ({
  useHostModelGroupsPayload: () => null,
  useHostModelGroupPickerOptions: () => state.modelGroups,
  resolveHostModelGroup: vi.fn(),
}));
vi.mock('@/session/useRemoteAgentCatalogs', () => ({
  useRemoteAgentCatalogs: ({ enabled }: { enabled: boolean }) =>
    (enabled ? state.remoteCatalogs : state.noRemoteCatalogs),
}));
vi.mock('@/session/pluginEngines', async () => {
  const actual = await vi.importActual<typeof import('@/session/pluginEngines')>('@/session/pluginEngines');
  return {
    ...actual,
    usePluginEngines: () => ({ engines: state.pluginEngines, refresh: vi.fn() }),
    useControlledRemotePluginEngines: () => ({ engines: [], refresh: vi.fn() }),
  };
});
vi.mock('@/session/ModelPickerSheet', async () => {
  const { createElement } = await import('react');
  const { UnifiedModelPickerSheet } = await import('@/session/UnifiedModelPickerSheet');
  return {
    ModelPickerSheet: (props: any) => createElement(UnifiedModelPickerSheet, props),
  };
});
vi.mock('@/session/UnifiedModelPickerView', () => ({
  UnifiedModelPickerView: (props: any) => {
    state.views.push(props);
    return null;
  },
}));
vi.mock('@/session/useMobileMixedBalances', () => ({
  useMobileMixedBalances: () => new Map(),
}));
vi.mock('@/session/useMobileModelQuotas', () => ({
  useMobileModelQuotas: () => ({
    quotas: {},
    pluginEngineQuotas: {},
    now: 0,
    quotaOf: () => undefined,
    balancePoolOf: () => undefined,
    poolsReady: true,
  }),
}));
vi.mock('@/session/mobileModelPreferences', () => ({
  useMobileModelPreferences: () => ({
    ready: true,
    favoritesReady: true,
    error: null,
    storageError: null,
    value: { favorites: [], engines: {} },
    save: vi.fn(async () => undefined),
  }),
}));
vi.mock('@/session/draftModelMemory', () => ({ useDraftModelMemoryVersion: () => 0 }));
vi.mock('@/session/sessionModelMirror', () => ({ useSessionModelMirrorVersion: () => 0 }));
vi.mock('@/session/remoteAgentModelMemory', () => ({
  hydrateRemoteAgentModelMemory: vi.fn(async () => undefined),
  remoteAgentModelMemoryFor: () => ({
    getEffort: () => undefined,
    setEffort: () => undefined,
    getFast: () => undefined,
    setFast: () => undefined,
  }),
  useRemoteAgentModelMemoryVersion: () => 0,
}));

const MULTI_ENGINE_PROVIDERS = [
  {
    id: 'openrouter',
    name: 'OpenRouter',
    connected: true,
    agents: ['claude-code', 'codex', 'pi'],
    routing: { 'claude-code': {}, codex: {}, pi: {} },
    models: {
      'claude-code': [
        { id: 'claude-sonnet-4', name: 'Claude Sonnet 4', defaultEnabled: true, efforts: ['medium'], defaultEffort: 'medium' },
        { id: 'shared-model', name: 'Shared Model', defaultEnabled: true, efforts: ['medium'], defaultEffort: 'medium' },
      ],
      codex: [
        { id: 'gpt-5.5', name: 'GPT-5.5', defaultEnabled: true, efforts: ['medium'], defaultEffort: 'medium' },
        { id: 'shared-model', name: 'Shared Model', defaultEnabled: true, efforts: ['medium'], defaultEffort: 'medium' },
      ],
      pi: [
        { id: 'pi-only-model', name: 'Pi Only', defaultEnabled: true, efforts: ['medium'], defaultEffort: 'medium' },
        { id: 'shared-model', name: 'Shared Model', defaultEnabled: true, efforts: ['medium'], defaultEffort: 'medium' },
      ],
    },
  },
];

const flush = async () => {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
};

const latestView = () => state.views[state.views.length - 1];

const listedRows = () => [
  ...(latestView()?.groups ?? []).flatMap((g: any) => g.rows ?? []),
  ...(latestView()?.otherModels?.groups ?? []).flatMap((g: any) => g.rows ?? []),
];

const listedModelIds = () => listedRows().map((r: any) => r.entry.modelId);

const makeAvailableAgentsLink = (): AvailableAgentsLink => ({
  invoke: state.invoke,
  openLink: state.openLink,
  connectionEpoch: 1,
  onAgentsChanged: (listener: (deviceId: string) => void) => {
    state.agentsChangedListeners.add(listener);
    return () => state.agentsChangedListeners.delete(listener);
  },
});

const setEngines = (deviceId: string, agents: string[] | (() => Promise<string[]>)) => {
  state.providersByDevice.set(deviceId, MULTI_ENGINE_PROVIDERS);
  state.listAvailableAgentsByDevice.set(deviceId, typeof agents === 'function' ? agents : async () => agents);
};

const setRemoteComputer = (deviceId: string, providers: any[] = MULTI_ENGINE_PROVIDERS) => {
  state.remoteCatalogs = [{ deviceId, name: deviceId, status: 'ready', providers }];
};

const onlyEngineRegistered = (engine: string) => async (agentKind: string) => {
  if (agentKind !== engine) throw new Error(`Agent '${agentKind}' is not registered`);
  return { supportsScheduleAgentDeviceSelection: true };
};

const localModelIds = () => listedRows().filter((r: any) => !r.remoteDevice).map((r: any) => r.entry.modelId);
const remoteRowsOf = (deviceId: string) => listedRows().filter((r: any) => r.remoteDevice?.deviceId === deviceId);

const pendingEngines = () => {
  const resolvers: Array<(agents: string[]) => void> = [];
  return {
    resolvers,
    list: () => new Promise<string[]>((resolve) => { resolvers.push(resolve); }),
    resolveAll: (agents: string[]) => resolvers.forEach((resolve) => resolve(agents)),
  };
};

const onlineTargets = (...deviceIds: string[]) =>
  deviceIds.map((deviceId) => ({ deviceId, deviceName: deviceId, online: true }));

const claudeSchedule: RemoteSchedule = {
  id: 'sched-1',
  status: 'active',
  name: 'Nightly',
  prompt: 'Check build',
  kind: 'cron',
  cronExpr: '0 9 * * *',
  timezone: 'Asia/Shanghai',
  recurring: true,
  agentKind: 'claude-code',
  model: 'claude-sonnet-4',
  providerId: 'openrouter',
  useWorktree: false,
  notify: { desktop: false },
};

const nextComputers: Array<[string, () => Promise<string[]>]> = [
  ['has every engine', async () => ['claude-code', 'codex', 'pi']],
  ['cannot list its engines', async () => { throw new Error('CHANNEL_NOT_REGISTERED: maker:list-available-agents'); }],
];

describe('automation installed engines filtering', () => {
  let host: HTMLDivElement;
  let root: Root;
  const onSubmit = vi.fn(async () => undefined);
  const onClose = vi.fn();

  beforeEach(() => {
    (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    resetAgentCapabilitiesCache();
    cachedAvailableAgentKindsByDevice.clear();
    setMobileAuthOwner('u1');
    setActiveSelfHostedRelay(null);
    onSubmit.mockClear();
    onClose.mockClear();
    state.alert.mockReset();
    state.openLink.mockReset().mockResolvedValue(undefined);
    state.invoke.mockReset().mockImplementation(async (deviceId: string, channel: string) =>
      channel === 'maker:list-available-agents' ? state.listAvailableAgentsByDevice.get(deviceId)?.() : []);
    state.getCapabilities.mockReset().mockResolvedValue({ supportsScheduleAgentDeviceSelection: false });
    state.listAvailableAgentsByDevice.clear();
    state.listCallsByDevice.clear();
    state.providersByDevice.clear();
    state.pluginEngines.length = 0;
    state.remoteCatalogs = [];
    state.modelGroups = undefined;
    state.views.length = 0;
    state.agentsChangedListeners.clear();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    setActiveSelfHostedRelay(null);
    host.remove();
  });

  const renderPicker = (deviceId: string, props: Partial<AutomationModelPickerSheetProps> = {}) =>
    act(async () => {
      root.render(createElement(AutomationModelPickerSheet, {
        visible: true,
        deviceId,
        draft: createMobileScheduleDraft(),
        onChange: vi.fn(),
        onClose: vi.fn(),
        ...props,
      }));
    });

  const renderForm = async (props: Partial<AutomationFormSheetProps>) => {
    await act(async () => {
      root.render(createElement(AutomationFormSheet, {
        visible: true,
        mode: 'create',
        initialSchedule: null,
        targets: [],
        availableAgentsLink: makeAvailableAgentsLink(),
        onSubmit,
        onClose,
        ...props,
      }));
    });
    await flush();
  };

  const formElement = (name: string) =>
    host.querySelector(`[data-testid="automations.form.${name}"]`) as HTMLElement;

  const click = async (name: string) => {
    await act(async () => { formElement(name).click(); });
    await flush();
  };

  const switchComputer = async (deviceId: string) => {
    await click('deviceDropdown');
    await click(`device.${deviceId}`);
  };

  const fillAndSubmit = async () => {
    const nativeSetter = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value')!.set!;
    await act(async () => {
      for (const name of ['name', 'prompt']) {
        nativeSetter.call(formElement(name), 'Daily check');
        formElement(name).dispatchEvent(new Event('input', { bubbles: true }));
      }
    });
    await click('submit');
  };

  it('filters uninstalled engines from picker rows and model options and does not re-query on re-render', async () => {
    const deviceId = 'codex-only-picker';
    setEngines(deviceId, ['codex']);
    const draft = createMobileScheduleDraft();
    await renderPicker(deviceId, { deviceName: 'Codex Box', draft });
    await flush();
    await renderPicker(deviceId, { deviceName: 'Codex Box Renamed', draft: { ...draft, name: 'Updated' } });
    await flush();

    expect(state.listCallsByDevice.get(deviceId)).toBe(1);

    const modelIds = listedModelIds();
    expect(modelIds).toContain('gpt-5.5');
    expect(modelIds).toContain('shared-model');
    expect(modelIds).not.toContain('claude-sonnet-4');
    expect(modelIds).not.toContain('pi-only-model');

    const sharedRow = listedRows().find((r: any) => r.entry.modelId === 'shared-model');
    await act(async () => {
      latestView().onOptions(sharedRow);
    });
    expect(latestView().options.agents).toEqual(['codex']);
  });

  it('keeps all engines selectable while loading, on query failure, or when legacy host does not support listAvailableAgents', async () => {
    const pending = pendingEngines();
    setEngines('pending-device', pending.list);
    await renderPicker('pending-device');
    expect(listedModelIds()).toEqual(expect.arrayContaining(['claude-sonnet-4', 'gpt-5.5', 'pi-only-model']));

    pending.resolveAll(['codex']);
    await flush();
    expect(listedModelIds()).not.toContain('claude-sonnet-4');

    setEngines('legacy-device', async () => {
      throw new Error('CHANNEL_NOT_REGISTERED: maker:list-available-agents');
    });
    await renderPicker('legacy-device');
    await flush();
    expect(listedModelIds()).toEqual(expect.arrayContaining(['claude-sonnet-4', 'gpt-5.5', 'pi-only-model']));
  });

  it('preserves original engine on edit and surfaces unavailable warning instead of silently switching', async () => {
    const deviceId = 'edit-codex-only';
    setEngines(deviceId, ['codex']);
    await renderForm({
      mode: 'edit',
      initialSchedule: claudeSchedule,
      initialDeviceId: deviceId,
      targets: onlineTargets(deviceId),
    });

    expect(formElement('modelUnavailable')?.textContent).toBe('models.unified.draftModelUnavailable');

    await click('submit');
    expect(onSubmit).toHaveBeenCalledWith(
      deviceId,
      expect.objectContaining({ agentKind: 'claude-code', model: 'claude-sonnet-4' }),
    );

    await click('model');
    expect(latestView().warningNotice).toBe('models.unified.draftModelUnavailable');
    expect(listedModelIds()).not.toContain('claude-sonnet-4');
  });

  it('defaults new automation without dirtying close, preserves discard prompt on computer switch, and skips missing targets', async () => {
    const devA = 'dev-claude-only';
    const devB = 'dev-pi-only';
    setEngines(devA, ['claude-code']);
    setEngines(devB, ['pi']);

    await renderForm({ initialDeviceId: 'removed-device' });
    expect(state.invoke).not.toHaveBeenCalled();

    const onDevB = { initialDeviceId: devB, targets: onlineTargets(devB, devA) };
    await renderForm({ ...onDevB, visible: false });
    await renderForm(onDevB);

    await click('cancel');
    expect(state.alert).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);

    await switchComputer(devA);
    await click('cancel');
    expect(state.alert).toHaveBeenCalledTimes(1);

    await fillAndSubmit();
    expect(onSubmit).toHaveBeenLastCalledWith(
      devA,
      expect.objectContaining({ agentKind: 'claude-code' }),
    );

    await click('model');
    expect(listedModelIds()).toContain('claude-sonnet-4');
    expect(listedModelIds()).not.toContain('pi-only-model');
  });

  it('picks up an engine installed while the form was closed', async () => {
    const deviceId = 'installs-claude-later';
    const editing = {
      mode: 'edit' as const,
      initialSchedule: claudeSchedule,
      initialDeviceId: deviceId,
      targets: onlineTargets(deviceId),
    };
    setEngines(deviceId, ['codex']);
    await renderForm(editing);
    expect(formElement('modelUnavailable')).not.toBeNull();

    await renderForm({ ...editing, visible: false });
    setEngines(deviceId, ['claude-code', 'codex']);
    await renderForm(editing);
    expect(formElement('modelUnavailable')).toBeNull();

    await click('model');
    expect(latestView().warningNotice).toBeNull();
    expect(listedModelIds()).toContain('claude-sonnet-4');
  });

  it.each(nextComputers)('does not carry the previous computer engine to a computer that %s', async (_case, nextEngines) => {
    setEngines('codex-only', ['codex']);
    setEngines('next-computer', nextEngines);
    await renderForm({ initialDeviceId: 'codex-only', targets: onlineTargets('codex-only', 'next-computer') });

    await switchComputer('next-computer');
    await fillAndSubmit();
    expect(onSubmit).toHaveBeenCalledWith(
      'next-computer',
      expect.objectContaining({ agentKind: 'claude-code' }),
    );
  });

  it.each(nextComputers)('does not carry the engine of an edited automation into a new one on a computer that %s', async (_case, nextEngines) => {
    const targets = onlineTargets('codex-only', 'next-computer');
    setEngines('codex-only', ['codex']);
    setEngines('next-computer', nextEngines);
    await renderForm({
      mode: 'edit',
      initialSchedule: { ...claudeSchedule, model: undefined, providerId: undefined },
      initialDeviceId: 'codex-only',
      targets,
    });
    await renderForm({ visible: false, initialDeviceId: 'next-computer', targets });
    state.invoke.mockClear();
    await renderForm({ initialDeviceId: 'next-computer', targets });
    expect(state.invoke.mock.calls).toEqual([['next-computer', 'maker:list-available-agents', []]]);

    await fillAndSubmit();
    expect(onSubmit).toHaveBeenCalledWith(
      'next-computer',
      expect.objectContaining({ agentKind: 'claude-code' }),
    );
  });

  it('does not overwrite a user-selected model or engine when listAvailableAgents resolves late', async () => {
    const deviceId = 'slow-codex-only';
    const pending = pendingEngines();
    setEngines(deviceId, pending.list);
    await renderForm({ initialDeviceId: deviceId, targets: onlineTargets(deviceId) });

    await click('model');
    expect(pending.resolvers).toHaveLength(2);
    const claudeRow = listedRows().find((r: any) => r.entry.modelId === 'claude-sonnet-4');
    expect(claudeRow).toBeTruthy();
    await act(async () => { latestView().onSelect(claudeRow); });
    await flush();

    pending.resolveAll(['codex']);
    await flush();
    expect(formElement('modelUnavailable')?.textContent).toBe('models.unified.draftModelUnavailable');

    await fillAndSubmit();
    expect(onSubmit).toHaveBeenCalledWith(
      deviceId,
      expect.objectContaining({ agentKind: 'claude-code', model: 'claude-sonnet-4' }),
    );
  });

  it('discards stale responses on computer, account, and relay switches and keeps all engines on failure', async () => {
    const dev1 = pendingEngines();
    const dev2 = pendingEngines();
    let latest: readonly string[] = [];
    function Probe({ deviceId, fetcher }: { deviceId: string; fetcher: () => Promise<readonly string[]> }) {
      const available = useDeviceAvailableAgentKinds(deviceId, true, { openLink: state.openLink }, fetcher);
      latest = availableBuiltinAgentKinds(available);
      return null;
    }
    const renderProbe = async (deviceId: string, fetcher: () => Promise<readonly string[]>) => {
      await act(async () => { root.render(createElement(Probe, { deviceId, fetcher })); });
      await flush();
    };

    await renderProbe('dev-1', dev1.list);
    expect(latest).toEqual(['claude-code', 'codex', 'pi']);

    await renderProbe('dev-2', dev2.list);
    dev1.resolvers[0]!(['pi']);
    await flush();
    expect(latest).toEqual(['claude-code', 'codex', 'pi']);

    dev2.resolvers[0]!(['codex']);
    await flush();
    expect(latest).toEqual(['codex']);

    await act(async () => {
      setMobileAuthOwner('u2');
    });
    await flush();
    expect(latest).toEqual(['claude-code', 'codex', 'pi']);

    await act(async () => {
      setMobileAuthOwner('u3');
    });
    await flush();
    dev2.resolvers[1]!(['pi']);
    await flush();
    expect(latest).toEqual(['claude-code', 'codex', 'pi']);

    await act(async () => {
      setActiveSelfHostedRelay({
        relayId: 'relay-1',
        name: 'Relay 1',
        baseUrl: 'https://relay-1.example.com',
        credential: null,
        signing: null,
      });
    });
    await flush();
    dev2.resolvers[2]!(['codex']);
    await flush();
    expect(latest).toEqual(['claude-code', 'codex', 'pi']);

    await renderProbe('dev-fail', async () => { throw new Error('network error'); });
    expect(latest).toEqual(['claude-code', 'codex', 'pi']);
  });

  it('keeps plugin engines displayed unchanged on hosts with plugin engines', async () => {
    const deviceId = 'codex-with-plugin';
    setEngines(deviceId, ['codex']);
    state.pluginEngines.push({
      key: 'demo:engine',
      providerId: 'acp-plugin:demo:engine',
      name: 'Demo Plugin',
      availability: { state: 'available' },
      models: [{ id: 'default', name: 'Default', efforts: [] }],
    });
    await renderPicker(deviceId);
    await flush();

    expect(latestView().pluginEngines?.groups?.length).toBeGreaterThan(0);
    expect(listedModelIds()).not.toContain('claude-sonnet-4');
  });

  it.each([
    ['codex', 'gpt-5.5', ['claude-sonnet-4', 'pi-only-model'], ['claude-sonnet-4', 'gpt-5.5', 'pi-only-model'], []],
    ['pi', 'pi-only-model', ['claude-sonnet-4', 'gpt-5.5'], ['claude-sonnet-4', 'pi-only-model'], ['gpt-5.5']],
  ])('on a %s-only host hides its uninstalled engines and keeps the models of other computers it can run', async (engine, ownModel, hiddenModels, remoteModels, hiddenRemoteModels) => {
    const deviceId = `host-${engine}-only`;
    setEngines(deviceId, [engine]);
    setRemoteComputer('mac');
    state.getCapabilities.mockImplementation(onlyEngineRegistered(engine) as any);
    const onChange = vi.fn();
    await renderPicker(deviceId, { onChange });
    await flush();

    expect(localModelIds()).toEqual(expect.arrayContaining([ownModel, 'shared-model']));
    for (const modelId of hiddenModels) expect(localModelIds()).not.toContain(modelId);
    const remoteModelIds = remoteRowsOf('mac').map((r: any) => r.entry.modelId);
    expect(remoteModelIds).toEqual(expect.arrayContaining(remoteModels));
    for (const modelId of hiddenRemoteModels) expect(remoteModelIds).not.toContain(modelId);

    const remoteClaude = remoteRowsOf('mac').find((r: any) => r.entry.modelId === 'claude-sonnet-4');
    await act(async () => { latestView().onSelect(remoteClaude); });
    await flush();
    expect(onChange).toHaveBeenCalledWith(
      expect.objectContaining({
        agentKind: 'claude-code',
        model: 'claude-sonnet-4',
        modelAgentKind: 'claude-code',
        modelAgentDeviceId: 'mac',
      }),
      expect.anything(),
    );

    await renderPicker(deviceId, {
      onChange,
      draft: { ...createMobileScheduleDraft(), ...onChange.mock.calls[0]![0] },
    });
    await flush();
    expect(remoteRowsOf('mac').find((r: any) => r.selected)?.entry.modelId).toBe('claude-sonnet-4');
    expect(latestView().warningNotice ?? null).toBeNull();
  });

  it.each([
    [['pi'], 'codex', 'gpt-5.5', true],
    [['pi'], 'claude-code', 'claude-sonnet-4', false],
    [['codex'], 'codex', 'gpt-5.5', false],
  ] as const)('with only %j installed, a saved %s model of another computer (%s) is flagged unavailable: %s', async (engines, agentKind, model, flagged) => {
    const deviceId = `edit-remote-${engines[0]}-${agentKind}`;
    setEngines(deviceId, [...engines]);
    await renderForm({
      mode: 'edit',
      initialSchedule: { ...claudeSchedule, agentKind, model, modelAgentKind: agentKind, modelAgentDeviceId: 'mac' },
      initialDeviceId: deviceId,
      targets: onlineTargets(deviceId),
    });

    expect(formElement('modelUnavailable')?.textContent ?? null)
      .toBe(flagged ? 'models.unified.draftModelUnavailable' : null);
  });

  it('keeps folding a duplicate source of another computer when the host has every engine', async () => {
    const deviceId = 'host-all-engines';
    setEngines(deviceId, ['claude-code', 'codex', 'pi']);
    setRemoteComputer('mac');
    state.getCapabilities.mockResolvedValue({ supportsScheduleAgentDeviceSelection: true });
    await renderPicker(deviceId);
    await flush();

    expect(localModelIds()).toEqual(expect.arrayContaining(['claude-sonnet-4', 'gpt-5.5', 'pi-only-model']));
    expect(remoteRowsOf('mac')).toEqual([]);
  });

  it('keeps merged-source models that another computer can run and hides those only the host would run', async () => {
    const deviceId = 'host-codex-merged';
    const claudeModel = (id: string) => ({ id, name: id, defaultEnabled: true, efforts: ['medium'], defaultEffort: 'medium' });
    const claudeProvider = (id: string, modelId: string) => ({
      id,
      name: id,
      connected: true,
      agents: ['claude-code'],
      routing: { 'claude-code': {} },
      models: { 'claude-code': [claudeModel(modelId)] },
    });
    setEngines(deviceId, ['codex']);
    state.providersByDevice.set(deviceId, [...MULTI_ENGINE_PROVIDERS, claudeProvider('host-key', 'host-claude')]);
    setRemoteComputer('mac', [claudeProvider('mac-key', 'mac-claude')]);
    state.getCapabilities.mockImplementation(onlyEngineRegistered('codex') as any);
    const parent = { id: 'pool', name: 'Pool' };
    state.modelGroups = {
      rows: [],
      sourceRoutesPayload: {
        groups: [],
        sourceRoutes: [{
          ...parent,
          sources: [{ providerId: 'host-key' }, { providerId: 'mac-key', agentDeviceId: 'mac' }],
        }],
        expandedRoutes: [
          {
            id: 'pool-host',
            name: 'Host Claude',
            parent,
            candidates: [{ agentKind: 'cc', providerId: 'host-key', model: 'host-claude' }],
          },
          {
            id: 'pool-mac',
            name: 'Mac Claude',
            parent,
            candidates: [{ agentKind: 'cc', providerId: 'mac-key', model: 'mac-claude', agentDeviceId: 'mac' }],
          },
        ],
      },
    };
    await renderPicker(deviceId);
    await flush();

    expect(localModelIds()).toContain('mac-claude');
    expect(localModelIds()).not.toContain('host-claude');
  });
});
