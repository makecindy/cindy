// @vitest-environment jsdom
import { act, createElement, memo, useCallback, useMemo, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers/registry';
import type { AgentKind } from '@cindy/model-providers/types';

const model = (id: string) => ({
  id,
  name: id.toUpperCase(),
  contextWindow: 200_000,
  efforts: ['low', 'medium', 'high'],
  defaultEffort: 'medium',
});

const PROVIDERS: ProviderView[] = [
  {
    id: 'anthropic',
    name: 'Anthropic',
    source: 'builtin',
    agents: ['claude-code'],
    auth: { method: 'apiKey' },
    connected: true,
    routing: { 'claude-code': {} },
    models: { 'claude-code': [model('claude-sonnet-4-6'), model('claude-opus-4-6')] },
  } as unknown as ProviderView,
  {
    id: 'openai',
    name: 'OpenAI',
    source: 'builtin',
    agents: ['codex'],
    auth: { method: 'apiKey' },
    connected: true,
    routing: { codex: {} },
    models: { codex: [model('gpt-5.4')] },
  } as unknown as ProviderView,
];

const ENGINE = {
  key: 'magpie:acp',
  providerId: 'acp-plugin:magpie:acp',
  name: 'Magpie',
  availability: { state: 'available' as const },
  models: [{ id: 'magpie-1', displayName: 'Magpie 1', efforts: ['low', 'high'] as const }],
  permissionModes: [{ id: 'ask', displayName: 'Ask' }],
  defaultPermissionMode: 'ask',
};

const MODEL_GROUPS = [
  { id: 'route-fast', name: 'Fast Route', sources: 2, strategy: 'priority', effort: 'medium' },
];

const QUOTAS = {
  quotas: {},
  pluginEngineQuotas: {},
  now: 0,
  quotaOf: () => undefined,
  poolsReady: true,
  balancePoolOf: () => undefined,
};
const EMPTY_MAP = new Map();
const TRANSLATION = { t: (key: string) => key, i18n: { language: 'en' } };
const AGENTS: readonly AgentKind[] = ['claude-code', 'codex'];
const CAPABILITIES = {
  availableModels: [
    { id: 'claude-sonnet-4-6', label: 'Sonnet 4.6', efforts: ['low', 'medium', 'high'], effortDisplayNames: {}, supportsFastMode: true },
  ],
  effortLevels: [{ id: 'low', label: 'Low' }, { id: 'medium', label: 'Medium' }, { id: 'high', label: 'High' }],
  permissionModes: [{ id: 'ask', label: 'Ask' }],
  hasFastMode: true,
  planModeSupported: false,
};

const h = vi.hoisted(() => {
  const noop = () => {};
  const invoke = vi.fn(async () => []);
  return {
    viewCalls: 0,
    lastViewProps: null as any,
    resolveConfigCalls: 0,
    hostProps: [] as any[],
    bottomSheetProps: [] as any[],
    groupProps: [] as any[],
    vstackProps: [] as any[],
    formProps: [] as any[],
    invoke,
    noop,
    emptyUnresponsive: new Set<string>(),
    peerRecovery: { connectionEpoch: 1, status: 'online' as const, recovering: false },
    deviceLinkActions: {
      invoke,
      openLink: undefined,
      subscribe: noop,
      unsubscribe: noop,
    },
  };
});

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, right: 0, bottom: 0, left: 0 }),
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: any) => createElement('span', null, children),
  TextInput: (props: any) => createElement('input', props),
}));
vi.mock('@/hooks/useReduceMotion', () => ({
  useReduceMotionEnabled: () => false,
}));
vi.mock('expo-image', () => ({ Image: () => null }));
vi.mock('react-native-svg', () => ({
  default: ({ children }: any) => createElement('svg', null, children),
  Path: () => null,
  Circle: () => null,
  Defs: () => null,
  G: () => null,
  LinearGradient: () => null,
  Stop: () => null,
}));
vi.mock('lucide-react-native', () => ({
  ...Object.fromEntries(['ChevronRight', 'Search', 'X', 'LayoutGrid', 'Sparkles', 'Star', 'Puzzle'].map((k) => [k, () => null])),
}));
vi.mock('@/session/MobileModelPickerList', () => ({ MobileModelPickerList: () => null }));
vi.mock('@/session/MobileAgentSwitcher', () => ({ MobileAgentSwitcher: () => null }));
vi.mock('@/session/MobilePermissionPickerList', () => ({ MobilePermissionPickerList: () => null }));
vi.mock('@/session/ModelOptionsSheetView', () => ({ ModelOptionsSheetView: () => null }));
vi.mock('@/session/ModelPickerNativeHeader', () => ({ ModelPickerNativeHeader: () => null }));
vi.mock('@/session/SheetModal', () => ({ SheetModal: ({ children }: any) => children }));
vi.mock('@/session/SheetSurface', () => ({ SheetSurface: ({ children }: any) => children }));
vi.mock('@/session/permissionPresentation', () => ({ permissionPresentation: () => ({ label: 'Ask' }) }));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios', Version: '18.2' },
  AppState: { currentState: 'active', addEventListener: () => ({ remove: () => {} }) },
  Animated: { Value: class { setValue() {} }, timing: () => ({ start: (cb?: () => void) => cb?.() }), View: ({ children }: any) => createElement('div', null, children) },
  Easing: { bezier: () => (v: number) => v },
  Keyboard: { dismiss: vi.fn() },
  Pressable: ({ children }: any) => createElement('button', null, children),
  View: ({ children }: any) => createElement('div', null, children),
  ScrollView: ({ children }: any) => createElement('section', null, children),
  StyleSheet: { create: (styles: any) => styles, hairlineWidth: 1 },
  useWindowDimensions: () => ({ width: 402, height: 874 }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => TRANSLATION,
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key, language: 'en' } }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'session-picker-stable-uuid' }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: async () => null,
    setItem: async () => {},
    getAllKeys: async () => [],
  },
}));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ mode: 'light', colors: tokens.palettes.light }),
    useThemedStyles: (factory: any) => factory(tokens.palettes.light),
  };
});
vi.mock('@/auth/authOwnerGeneration', () => ({
  getMobileAuthOwner: () => ({ accountKey: 'acct-1', accountId: 'acct-1', generation: 1, switching: false }),
  isMobileAuthOwnerCurrent: () => true,
  subscribeMobileAuthOwner: () => () => {},
  subscribeMobileAuthOwnerSafe: () => () => {},
}));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({
  getActiveSelfHostedRelay: () => null,
  getSelfHostedRelayRouteGeneration: () => 0,
  subscribeSelfHostedRelayRoute: () => () => {},
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  subscribeRemoteFavoritesChanged: () => h.noop,
}));
vi.mock('@/device-link/deviceLinkStateStore', () => ({
  useDeviceLinkPeerRecovery: () => h.peerRecovery,
}));
vi.mock('@/device-link/useDeviceLinkActions', () => ({
  useDeviceLinkActions: () => h.deviceLinkActions,
}));
vi.mock('@/device-link/focusedTopicSubscription', () => ({
  startFocusedTopicSubscription: () => h.noop,
}));
vi.mock('@/device-link/unresponsiveDevicesStore', () => ({
  useUnresponsiveDevices: () => h.emptyUnresponsive,
}));
vi.mock('@/session/useMobileModelQuotas', () => ({
  useMobileModelQuotas: () => QUOTAS,
}));
vi.mock('@/session/useMobileMixedBalances', () => ({
  useMobileMixedBalances: () => EMPTY_MAP,
}));
vi.mock('@/session/draftModelMemory', () => ({
  useDraftModelMemoryVersion: () => 0,
}));
vi.mock('@/session/remoteAgentModelMemory', () => ({
  hydrateRemoteAgentModelMemory: async () => {},
  remoteAgentModelMemoryFor: () => undefined,
  useRemoteAgentModelMemoryVersion: () => 0,
}));
vi.mock('@/session/modelPickerRows', () => ({
  budgetRowDisabled: () => false,
  presentPickerPrice: () => null,
}));
vi.mock('@/session/unifiedMobileModels', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/session/unifiedMobileModels')>();
  return {
    ...actual,
    resolveMobileModelConfig: (...args: Parameters<typeof actual.resolveMobileModelConfig>) => {
      h.resolveConfigCalls += 1;
      return actual.resolveMobileModelConfig(...args);
    },
  };
});
vi.mock('@/session/UnifiedModelPickerView', () => ({
  UnifiedModelPickerView: memo(function SpyUnifiedModelPickerView(props: any) {
    h.viewCalls += 1;
    h.lastViewProps = props;
    return null;
  }),
}));
vi.mock('@/session/CompanionNativeContent.ios', () => ({
  CompanionNativeContent: ({ children }: any) => createElement('div', null, children),
}));
vi.mock('@expo/ui', () => ({
  Host: (props: any) => {
    h.hostProps.push(props);
    return createElement('div', { 'data-host': 'true' }, props.children);
  },
}));
vi.mock('@expo/ui/swift-ui', () => ({
  BottomSheet: (props: any) => {
    h.bottomSheetProps.push(props);
    return createElement('div', { 'data-bottom-sheet': String(props.isPresented) }, props.children);
  },
  Group: (props: any) => {
    h.groupProps.push(props);
    return createElement('div', { 'data-group': 'true' }, props.children);
  },
  VStack: (props: any) => {
    h.vstackProps.push(props);
    return createElement('div', { 'data-vstack': 'true' }, props.children);
  },
  ZStack: ({ children }: any) => createElement('div', null, children),
  HStack: ({ children }: any) => createElement('div', null, children),
  Form: (props: any) => {
    h.formProps.push(props);
    return createElement('div', { 'data-form': 'true' }, props.children);
  },
  List: ({ children }: any) => createElement('div', null, children),
  Button: ({ children }: any) => createElement('button', null, children),
  Image: () => null,
  RNHostView: ({ children }: any) => createElement('div', null, children),
  ScrollView: ({ children }: any) => createElement('div', null, children),
  Spacer: () => null,
  Text: ({ children }: any) => createElement('span', null, children),
  Overlay: Object.assign(({ children }: any) => createElement('div', null, children), {
    Content: ({ children }: any) => createElement('div', null, children),
  }),
}));
vi.mock('@expo/ui/swift-ui/modifiers', () => ({
  ...Object.fromEntries([
    'accessibilityElement',
    'accessibilityHidden',
    'accessibilityLabel',
    'buttonStyle',
    'containerRelativeFrame',
    'contentShape',
    'disabled',
    'environment',
    'font',
    'foregroundStyle',
    'frame',
    'id',
    'interactiveDismissDisabled',
    'listStyle',
    'onGeometryChange',
    'opacity',
    'padding',
    'presentationDetents',
    'presentationDragIndicator',
    'scrollContentBackground',
    'scrollDisabled',
    'scrollDismissesKeyboard',
  ].map((name) => [name, (...args: unknown[]) => ({ [name]: args })])),
  shapes: { rectangle: () => ({ rectangle: true }) },
}));

import { useStableCallback, useStableReturningCallback } from '@/hooks/useStableCallback';
import { buildSessionRuntimeOptions } from '@/session/agentCapabilities';
import { ComposerSheet } from '@/session/ComposerSheet.ios';
import { useHostModelGroupPickerOptions } from '@/session/hostModelGroups';
import { clearMobileModelPreferencesMemory } from '@/session/mobileModelPreferences';
import { ModelPickerSheet } from '@/session/ModelPickerSheet';
import { clearRemoteMobileFavoritesCache } from '@/session/useRemoteMobileFavorites';
import { UnifiedModelPickerSheet } from '@/session/UnifiedModelPickerSheet';

const RETURN_FALSE_ASYNC = () => Promise.resolve(false);
const RETURN_CAPABILITIES = async () => CAPABILITIES as any;

const settle = async () => {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
  }
};

interface FakeSession {
  id: string;
  model: string;
  providerId: string | null;
  effort: string;
  fastMode: boolean;
  permissionMode: string;
  updatedAt: number;
  lastMessagePreview: string;
  contextTokens: number;
  status: 'idle' | 'running';
  modelGroupBinding: { selection: { type: 'route'; id: string }; routeName: string; isSourceRoute?: true } | null;
}

function SessionModelPickerHarness({
  session,
  messagesCount,
  onSelectModel,
  onSelectPlugin,
  onSelectGroup,
  onClose,
}: {
  session: FakeSession;
  messagesCount: number;
  onSelectModel: (config: any, messageCountAtCall: number) => Promise<boolean>;
  onSelectPlugin: (selection: any, messageCountAtCall: number) => Promise<boolean>;
  onSelectGroup: (id: string, messageCountAtCall: number) => Promise<boolean>;
  onClose: (messageCountAtCall: number) => void;
}) {
  const hasCurrentSession = session !== null;
  const currentSessionModel = session.model;
  const currentProviderId = session.providerId;
  const currentSessionEffort = session.effort;
  const currentSessionFastMode = session.fastMode;
  const runtimeOptions = useMemo(
    () => (hasCurrentSession ? buildSessionRuntimeOptions({ model: currentSessionModel }, CAPABILITIES as any) : null),
    [currentSessionModel, hasCurrentSession],
  );
  const modelSheetSelection = useMemo(
    () => ({
      model: currentSessionModel,
      providerId: currentProviderId,
      effort: currentSessionEffort,
      fastMode: currentSessionFastMode,
    }),
    [currentProviderId, currentSessionEffort, currentSessionFastMode, currentSessionModel],
  );
  const modelSheetRuntimeOptions = useMemo(
    () => buildSessionRuntimeOptions(modelSheetSelection, CAPABILITIES as any),
    [modelSheetSelection],
  );
  const stableSelectPlugin = useStableReturningCallback(
    (selection: any) => onSelectPlugin(selection, messagesCount),
    RETURN_FALSE_ASYNC,
  );
  const stableSelectGroup = useStableReturningCallback(
    (id: string) => onSelectGroup(id, messagesCount),
    RETURN_FALSE_ASYNC,
  );
  const stableSelectModel = useStableReturningCallback(
    (config: any) => onSelectModel(config, messagesCount),
    RETURN_FALSE_ASYNC,
  );
  const stableClose = useStableCallback(() => onClose(messagesCount));
  const noop = useStableCallback(() => {});
  const engines = useMemo(() => [ENGINE as any], []);
  const pluginEngineOptions = useMemo(
    () => ({
      engines,
      active: null,
      onSelect: stableSelectPlugin,
    }),
    [engines, stableSelectPlugin],
  );
  const activeBindingId = session.modelGroupBinding?.selection.id ?? null;
  const activeBindingRouteName = session.modelGroupBinding?.routeName ?? '';
  const hasActiveBinding = session.modelGroupBinding !== null;
  const groupExtra = useMemo(
    () => ({
      managedMeta: hasActiveBinding ? { routeName: activeBindingRouteName } : null,
      activeRouteId: activeBindingId,
      memberPinned: !hasActiveBinding,
    }),
    [activeBindingId, activeBindingRouteName, hasActiveBinding],
  );
  const modelGroupOptions = useHostModelGroupPickerOptions(
    MODEL_GROUPS as any,
    activeBindingId,
    stableSelectGroup,
    TRANSLATION.t as any,
    groupExtra,
  );
  const currentSelection = useMemo(
    () => ({
      agentKind: 'claude-code' as const,
      activeModelId: currentSessionModel,
      selectedProviderId: currentProviderId,
      selectedEffort: currentSessionEffort,
      selectedFastMode: currentSessionFastMode,
    }),
    [currentProviderId, currentSessionEffort, currentSessionFastMode, currentSessionModel],
  );
  const unified = useMemo(
    () => ({
      currentSelection,
      scope: JSON.stringify(['acct-1', 'dev-1', null]),
      agents: AGENTS,
      loadCapabilities: RETURN_CAPABILITIES,
      onSelect: stableSelectModel,
      pluginEngines: pluginEngineOptions,
      ...(modelGroupOptions ? { modelGroups: modelGroupOptions } : {}),
      remote: undefined,
    }),
    [currentSelection, modelGroupOptions, pluginEngineOptions, stableSelectModel],
  );
  return createElement(ModelPickerSheet, {
    visible: true,
    onClose: stableClose,
    providers: PROVIDERS,
    providersReady: true,
    flatOptions: modelSheetRuntimeOptions.modelOptions,
    agentKind: 'claude-code',
    capabilities: CAPABILITIES as any,
    activeModelId: modelSheetSelection.model,
    selectedProviderId: modelSheetSelection.providerId,
    selectedEffort: modelSheetSelection.effort,
    selectedFastMode: modelSheetSelection.fastMode,
    existingSessionRoute: true,
    permissionOptions: runtimeOptions!.permissionOptions,
    activePermissionMode: session.permissionMode,
    keyboardAvoidingBehavior: 'padding',
    onSelectProviderRow: noop,
    onSelectFlatModel: noop,
    onSelectPermissionMode: noop,
    unified,
  });
}

describe('session model picker stability on incoming messages', () => {
  let root: Root;

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    clearMobileModelPreferencesMemory();
    clearRemoteMobileFavoritesCache();
    h.viewCalls = 0;
    h.lastViewProps = null;
    h.resolveConfigCalls = 0;
    h.hostProps = [];
    h.bottomSheetProps = [];
    h.groupProps = [];
    h.vstackProps = [];
    h.formProps = [];
    h.invoke.mockReset().mockResolvedValue([]);
    root = createRoot(document.createElement('div'));
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  it.each([
    ['direct model selection', null],
    ['managed model group binding', { selection: { type: 'route' as const, id: 'route-fast' }, routeName: 'Fast Route' }],
  ])('skips UnifiedModelPickerView re-renders across incoming messages and non-model session updates (%s), then uses latest callbacks without stale closures', async (_label, binding) => {
    const onSelectModel = vi.fn(async (_config: any, _count: number) => true);
    const onSelectPlugin = vi.fn(async (_selection: any, _count: number) => true);
    const onSelectGroup = vi.fn(async (_id: string, _count: number) => true);
    const onClose = vi.fn((_count: number) => {});
    const baseSession = (overrides: Partial<FakeSession> = {}): FakeSession => ({
      id: 'sess-1',
      model: 'claude-sonnet-4-6',
      providerId: 'anthropic',
      effort: 'medium',
      fastMode: false,
      permissionMode: 'ask',
      updatedAt: 1_000,
      lastMessagePreview: 'hello',
      contextTokens: 1_200,
      status: 'idle',
      modelGroupBinding: binding ? { ...binding, selection: { ...binding.selection } } : null,
      ...overrides,
    });

    await act(async () => {
      root.render(createElement(SessionModelPickerHarness, {
        session: baseSession(),
        messagesCount: 1,
        onSelectModel,
        onSelectPlugin,
        onSelectGroup,
        onClose,
      }));
    });
    await settle();
    if (h.lastViewProps.filter !== 'all') {
      await act(async () => {
        h.lastViewProps.onFilter('all');
      });
      await settle();
    }

    const settledViewCalls = h.viewCalls;
    const settledResolveCalls = h.resolveConfigCalls;
    const initialGroups = h.lastViewProps.groups;
    const initialRows = initialGroups.flatMap((g: any) => g.rows);
    expect(initialRows.length).toBeGreaterThan(0);

    for (let i = 2; i <= 11; i += 1) {
      await act(async () => {
        root.render(createElement(SessionModelPickerHarness, {
          session: baseSession({
            updatedAt: 1_000 + i * 500,
            lastMessagePreview: `streaming chunk ${i}`,
            contextTokens: 1_200 + i * 80,
            status: i < 11 ? 'running' : 'idle',
            modelGroupBinding: binding ? { ...binding, selection: { ...binding.selection } } : null,
          }),
          messagesCount: i,
          onSelectModel,
          onSelectPlugin,
          onSelectGroup,
          onClose,
        }));
      });
    }
    await settle();

    expect(h.viewCalls).toBe(settledViewCalls);
    expect(h.resolveConfigCalls).toBe(settledResolveCalls);
    expect(h.lastViewProps.groups).toBe(initialGroups);

    const row = initialRows.find((item: any) => item.entry.modelId === 'claude-opus-4-6');
    expect(row).toBeDefined();
    await act(async () => {
      h.lastViewProps.onSelect(row);
    });
    await settle();
    expect(onSelectModel).toHaveBeenCalledTimes(1);
    expect(onSelectModel.mock.calls[0]?.[1]).toBe(11);
    expect(onClose).toHaveBeenCalledWith(11);

    await act(async () => {
      h.lastViewProps.modelGroups.onSelect('route-fast');
    });
    await settle();
    expect(onSelectGroup).toHaveBeenCalledWith('route-fast', 11);

    const pluginRow = h.lastViewProps.pluginEngines.groups[0].rows[0];
    await act(async () => {
      h.lastViewProps.pluginEngines.onSelect(pluginRow);
    });
    await settle();
    expect(onSelectPlugin).toHaveBeenCalledTimes(1);
    expect(onSelectPlugin.mock.calls[0]?.[1]).toBe(11);

    await act(async () => {
      root.render(createElement(SessionModelPickerHarness, {
        session: baseSession({ model: 'claude-opus-4-6', effort: 'high' }),
        messagesCount: 12,
        onSelectModel,
        onSelectPlugin,
        onSelectGroup,
        onClose,
      }));
    });
    await settle();

    expect(h.viewCalls).toBeGreaterThan(settledViewCalls);
    expect(h.lastViewProps.groups).not.toBe(initialGroups);
    const updatedRows = h.lastViewProps.groups.flatMap((g: any) => g.rows);
    expect(updatedRows.find((item: any) => item.entry.modelId === 'claude-opus-4-6')?.config.effort).toBe('high');
  });

  it('keeps UnifiedModelPickerView stable even when UnifiedModelPickerSheet receives fresh wrapper objects with unchanged values', async () => {
    const firstOnClose = vi.fn();
    const latestOnClose = vi.fn();
    const firstSelect = vi.fn(async () => true);
    const latestSelect = vi.fn(async () => true);
    const modelGroupRows = [{ id: 'route-fast', title: 'Fast Route', subtitle: '2 sources', selected: false }];
    const pluginEnginesList = [ENGINE as any];

    const renderWith = async (onClose: () => void, onSelect: any) => {
      await act(async () => {
        root.render(createElement(UnifiedModelPickerSheet, {
          visible: true,
          onClose,
          providers: PROVIDERS,
          providersReady: true,
          flatOptions: [],
          agentKind: 'claude-code',
          capabilities: CAPABILITIES as any,
          activeModelId: 'claude-sonnet-4-6',
          selectedProviderId: 'anthropic',
          selectedEffort: 'medium',
          selectedFastMode: false,
          existingSessionRoute: true,
          permissionOptions: [],
          activePermissionMode: 'ask',
          keyboardAvoidingBehavior: 'padding',
          onSelectProviderRow: () => {},
          onSelectFlatModel: () => {},
          onSelectPermissionMode: () => {},
          unified: {
            scope: JSON.stringify(['acct-1', 'dev-1']),
            agents: AGENTS,
            loadCapabilities: RETURN_CAPABILITIES,
            onSelect,
            pluginEngines: {
              engines: pluginEnginesList,
              active: null,
              onSelect,
            },
            modelGroups: {
              rows: modelGroupRows,
              onSelect,
            },
            fallbackOption: {
              title: 'Follow default',
              selected: false,
              onSelect,
            },
            remote: undefined,
          },
        }));
      });
      await settle();
    };

    await renderWith(firstOnClose, firstSelect);
    const callsAfterFirst = h.viewCalls;
    const groupsAfterFirst = h.lastViewProps.groups;
    const filtersAfterFirst = h.lastViewProps.filters;
    const modelGroupsAfterFirst = h.lastViewProps.modelGroups;
    const pluginEnginesAfterFirst = h.lastViewProps.pluginEngines;
    const fallbackAfterFirst = h.lastViewProps.fallbackOption;

    await renderWith(latestOnClose, latestSelect);
    await renderWith(latestOnClose, latestSelect);

    expect(h.viewCalls).toBe(callsAfterFirst);
    expect(h.lastViewProps.groups).toBe(groupsAfterFirst);
    expect(h.lastViewProps.filters).toBe(filtersAfterFirst);
    expect(h.lastViewProps.modelGroups).toBe(modelGroupsAfterFirst);
    expect(h.lastViewProps.pluginEngines).toBe(pluginEnginesAfterFirst);
    expect(h.lastViewProps.fallbackOption).toBe(fallbackAfterFirst);

    await act(async () => {
      h.lastViewProps.onClose();
      h.lastViewProps.fallbackOption.onSelect();
    });
    await settle();
    expect(firstOnClose).not.toHaveBeenCalled();
    expect(latestOnClose).toHaveBeenCalled();
    expect(firstSelect).not.toHaveBeenCalled();
    expect(latestSelect).toHaveBeenCalledTimes(1);
  });

  it('keeps ComposerSheet.ios outer SwiftUI modifiers and callbacks referentially stable and skips onGeometryChange without aboveContent', () => {
    function SheetHost() {
      const [tick, setTick] = useState(0);
      const onClose = useCallback(() => {}, []);
      const nativeRoot = useMemo(
        () => ({
          active: true,
          header: createElement('span', null, 'header'),
          content: createElement('span', null, `rows-${tick}`),
        }),
        [tick],
      );
      return createElement(
        'div',
        null,
        createElement('button', { 'data-testid': 'bump', onClick: () => setTick((v) => v + 1) }),
        createElement(ComposerSheet, {
          visible: true,
          onClose,
          title: '',
          nativeContent: true,
          testID: 'session.modelSheet',
          nativeRoot,
          children: null,
        }),
      );
    }

    const container = document.createElement('div');
    const sheetRoot = createRoot(container);
    act(() => sheetRoot.render(createElement(SheetHost)));
    const firstHost = h.hostProps[h.hostProps.length - 1];
    const firstBottomSheet = h.bottomSheetProps[h.bottomSheetProps.length - 1];
    const firstGroup = h.groupProps[h.groupProps.length - 1];
    const firstOuterVStack = h.vstackProps[0];
    const firstForm = h.formProps[h.formProps.length - 1];

    expect(firstOuterVStack.modifiers.some((m: any) => 'onGeometryChange' in m)).toBe(false);

    const btn = container.querySelector('[data-testid="bump"]') as HTMLButtonElement;
    act(() => btn.click());

    const nextHost = h.hostProps[h.hostProps.length - 1];
    const nextBottomSheet = h.bottomSheetProps[h.bottomSheetProps.length - 1];
    const nextGroup = h.groupProps[h.groupProps.length - 1];
    const nextOuterVStack = h.vstackProps[2];
    const nextForm = h.formProps[h.formProps.length - 1];

    expect(nextHost.style).toBe(firstHost.style);
    expect(nextBottomSheet.onIsPresentedChange).toBe(firstBottomSheet.onIsPresentedChange);
    expect(nextGroup.modifiers).toBe(firstGroup.modifiers);
    expect(nextOuterVStack.modifiers).toBe(firstOuterVStack.modifiers);
    expect(nextForm.modifiers).toBe(firstForm.modifiers);

    act(() => sheetRoot.unmount());
  });
});
