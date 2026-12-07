// @vitest-environment jsdom
/**
 * High-value unit regressions for Mobile model picker performance bleeding fixes (PR 1):
 * - Closed-state unmount gate on UnifiedModelPickerSheet (zero quota/prefs/view work while hidden)
 * - ComposerSheet.ios content unmount after dismissal
 * - iOS UnifiedModelPickerView search first-char preserves Form identity without .id() recreation
 * - useDeviceModelPricing / useDeviceApiKeyStatus enabled gate skips RPCs while disabled
 * - resolveThemedProviderSvgSource caches themed data URIs and handles large SVGs safely
 */
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  quotasCalls: 0,
  prefsCalls: 0,
  viewCalls: 0,
  lastViewProps: null as any,
  bottomSheetProps: null as any,
  iosVersion: '18.2',
  onScrollPhaseChange: null as null | ((phase: string, geometry: { contentOffsetY: number }) => void),
  pricingCalls: 0,
  apiKeyCalls: 0,
}));

vi.mock('react-native', () => ({
  Platform: {
    OS: 'ios',
    get Version() { return h.iosVersion; },
  },
  Keyboard: { dismiss: vi.fn() },
  View: ({ children }: any) => createElement('div', null, children),
  ScrollView: ({ children }: any) => createElement('section', null, children),
  StyleSheet: { create: (styles: any) => styles, hairlineWidth: 1 },
  useWindowDimensions: () => ({ width: 402, height: 874 }),
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: any) => createElement('span', null, children),
  TextInput: (props: any) => createElement('input', props),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'zh-CN' } }),
  initReactI18next: { type: '3rdParty', init: () => {} },
}));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key, language: 'zh-CN' } }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    ...tokens,
    useTheme: () => ({ mode: 'light', colors: tokens.palettes.light }),
    useThemedStyles: (factory: any) => factory(tokens.palettes.light),
  };
});
vi.mock('expo-crypto', () => ({ randomUUID: () => 'perf-test-uuid' }));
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
  ...Object.fromEntries(['LayoutGrid', 'Sparkles', 'Star', 'Puzzle'].map((k) => [k, () => null])),
}));
vi.mock('@/components/MobileAgentMark', () => ({ MobileAgentMark: () => null }));
vi.mock('@/components/NativeErrorNotice.ios', () => ({ NativeErrorNotice: () => null }));
vi.mock('@/session/CompanionNativeContent.ios', () => ({
  CompanionNativeContent: ({ children }: any) => createElement('div', null, children),
}));
vi.mock('@/session/ComposerNativeSection', () => ({
  ComposerNativeSection: ({ children, header }: any) => createElement('section', null, header, children),
}));
vi.mock('@/session/ComposerNativeRow', () => ({
  ComposerNativeRow: ({ title }: any) => createElement('div', null, title),
}));
vi.mock('@expo/ui', () => ({ Host: ({ children }: any) => createElement('div', null, children) }));
vi.mock('@expo/ui/swift-ui', async () => {
  const { useRef } = await import('react');
  const Box = ({ children, testID, modifiers }: any) =>
    createElement('div', { 'data-testid': testID, 'data-modifiers': JSON.stringify(modifiers) }, children);
  return {
    BottomSheet: (props: any) => {
      h.bottomSheetProps = props;
      return createElement('div', { 'data-bottom-sheet': String(props.isPresented) }, props.children);
    },
    Form: ({ children, testID, modifiers }: any) =>
      createElement('div', { 'data-testid': testID, 'data-form': 'true', 'data-modifiers': JSON.stringify(modifiers) }, children),
    List: Box,
    Button: ({ children, label, onPress, testID }: any) =>
      createElement('button', { onClick: onPress, 'data-testid': testID }, children ?? label),
    Group: Box,
    HStack: Box,
    VStack: Box,
    ZStack: Box,
    Spacer: Box,
    Text: Box,
    TextField: ({ onTextChange, testID }: any) =>
      createElement('input', { 'data-testid': testID, onInput: (e: any) => onTextChange?.(e.target.value) }),
    Toggle: Box,
    ScrollView: Box,
    Capsule: Box,
    Divider: Box,
    Section: Box,
    Menu: ({ label, children }: any) => createElement('div', null, label, children),
    Picker: Box,
    Overlay: Object.assign(Box, { Content: Box }),
    RNHostView: ({ children }: any) => createElement('div', { 'data-rnhost': 'true' }, children),
    Image: ({ systemName }: any) => createElement('span', { 'data-sf-symbol': systemName }),
    useNativeState: (initial: any) => {
      const ref = useRef({
        value: initial,
        get() { return this.value; },
        set(next: any) {
          this.value = next;
        },
      });
      return ref.current;
    },
  };
});
vi.mock('@expo/ui/swift-ui/modifiers', () => ({
  ...Object.fromEntries([
    'accessibilityAddTraits', 'accessibilityElement', 'accessibilityHidden', 'accessibilityLabel',
    'autocorrectionDisabled', 'background', 'buttonStyle', 'containerRelativeFrame', 'contentShape',
    'disabled', 'environment', 'font', 'foregroundStyle', 'frame', 'id', 'interactiveDismissDisabled',
    'lineLimit', 'listRowBackground', 'listRowInsets', 'listRowSeparator', 'listStyle',
    'multilineTextAlignment', 'onGeometryChange', 'opacity', 'padding', 'pickerStyle',
    'presentationDetents', 'presentationDragIndicator', 'scrollContentBackground', 'scrollDisabled',
    'scrollDismissesKeyboard', 'scrollPosition', 'scrollTargetLayout', 'submitLabel', 'tag',
    'textInputAutocapitalization', 'tint',
  ].map((k) => [k, (val: any) => ({ [k]: val })])),
  onScrollPhaseChange: (cb: (phase: string, geometry: { contentOffsetY: number }) => void) => {
    h.onScrollPhaseChange = cb;
    return { onScrollPhaseChange: true };
  },
  shapes: { rectangle: () => ({}), capsule: () => ({}), circle: () => ({}), roundedRectangle: (v: any) => v },
}));
vi.mock('@/session/ComposerSheet', () => import('@/session/ComposerSheet.ios'));
vi.mock('@/session/useMobileModelQuotas', () => ({
  useMobileModelQuotas: () => {
    h.quotasCalls += 1;
    return {
      quotas: {},
      pluginEngineQuotas: {},
      now: 0,
      quotaOf: () => undefined,
      poolsReady: true,
      balancePoolOf: () => undefined,
    };
  },
}));
vi.mock('@/session/useMobileMixedBalances', () => ({
  useMobileMixedBalances: () => new Map(),
}));
vi.mock('@/session/mobileModelPreferences', () => ({
  useMobileModelPreferences: () => {
    h.prefsCalls += 1;
    return { ready: true, favoritesReady: false, value: { favorites: [], engines: {} }, save: vi.fn() };
  },
}));
vi.mock('@/session/UnifiedModelPickerView', () => ({
  UnifiedModelPickerView: (props: any) => {
    h.viewCalls += 1;
    h.lastViewProps = props;
    return createElement('div', { 'data-testid': 'mock-picker-view', 'data-visible': String(props.visible) });
  },
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({ status: 'online', connectionEpoch: 1 }),
}));
vi.mock('@/device-link/useMobileMakerTransport', () => ({
  useMobileMakerTransport: () => ({
    getModelPricing: () => {
      h.pricingCalls += 1;
      return Promise.resolve({ 'claude-sonnet-4-6': { input: 3, output: 15 } });
    },
    getApiKeyPresent: () => {
      h.apiKeyCalls += 1;
      return Promise.resolve({ present: true });
    },
  }),
}));

import { clearAllDeviceModelMeta } from '@/device-link/deviceModelMetaCache';
import { useDeviceApiKeyStatus, useDeviceModelPricing } from '@/device-link/useDeviceModelMeta';
import { ComposerSheet } from '@/session/ComposerSheet.ios';
import { resolveThemedProviderSvgSource } from '@/session/MobileProviderMark';
import { UnifiedModelPickerSheet } from '@/session/UnifiedModelPickerSheet';
import { UnifiedModelPickerView as IosModelPickerView } from '@/session/UnifiedModelPickerView.ios';

describe('mobile model picker performance guards', () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    clearAllDeviceModelMeta();
    h.quotasCalls = 0;
    h.prefsCalls = 0;
    h.viewCalls = 0;
    h.lastViewProps = null;
    h.bottomSheetProps = null;
    h.iosVersion = '18.2';
    h.onScrollPhaseChange = null;
    h.pricingCalls = 0;
    h.apiKeyCalls = 0;
    container = document.createElement('div');
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
  });

  it('short-circuits UnifiedModelPickerSheet hooks and rendering when hidden and unmounts after onClosed', async () => {
    const baseProps: any = {
      visible: false,
      onClose: vi.fn(),
      onClosed: vi.fn(),
      providers: [],
      flatOptions: [],
      providersReady: true,
      agentKind: 'claude-code',
      capabilities: null,
      activeModelId: 'claude-sonnet-4-6',
      selectedProviderId: 'anthropic',
      selectedEffort: 'medium',
      selectedFastMode: false,
      permissionOptions: [],
      activePermissionMode: 'ask',
      keyboardAvoidingBehavior: 'padding',
      onSelectProviderRow: vi.fn(),
      onSelectFlatModel: vi.fn(),
      onSelectPermissionMode: vi.fn(),
      unified: {
        scope: JSON.stringify(['acct', 'dev']),
        agents: ['claude-code'],
        loadCapabilities: async () => ({ availableModels: [], effortLevels: [], permissionModes: [], hasFastMode: false, planModeSupported: false }),
        onSelect: async () => true,
      },
    };

    // Closed initially: zero hooks executed, zero view renders.
    await act(async () => root.render(createElement(UnifiedModelPickerSheet, baseProps)));
    expect(h.quotasCalls).toBe(0);
    expect(h.prefsCalls).toBe(0);
    expect(h.viewCalls).toBe(0);

    // Open: mounts body.
    await act(async () => root.render(createElement(UnifiedModelPickerSheet, { ...baseProps, visible: true })));
    expect(h.quotasCalls).toBeGreaterThan(0);
    expect(h.viewCalls).toBeGreaterThan(0);

    // Close + dismissal finishes: body unmounts.
    await act(async () => root.render(createElement(UnifiedModelPickerSheet, { ...baseProps, visible: false })));
    await act(async () => { h.lastViewProps.onClosed(); });
    const callsAfterClose = { quotas: h.quotasCalls, prefs: h.prefsCalls, view: h.viewCalls };

    // Simulate streaming parent re-renders while hidden: zero hook or view work.
    for (let i = 0; i < 5; i++) {
      await act(async () => root.render(createElement(UnifiedModelPickerSheet, { ...baseProps, visible: false, activeModelId: `m-${i}` })));
    }
    expect(h.quotasCalls).toBe(callsAfterClose.quotas);
    expect(h.prefsCalls).toBe(callsAfterClose.prefs);
    expect(h.viewCalls).toBe(callsAfterClose.view);
  });

  it('unmounts ComposerSheet.ios Form content after visible=false and onDismiss', () => {
    act(() => root.render(
      createElement(ComposerSheet, {
        visible: false,
        title: 'Models',
        nativeContent: true,
        onClose: vi.fn(),
        children: createElement('span', { 'data-testid': 'heavy-body' }, 'Body'),
      }),
    ));
    expect(container.querySelector('[data-testid="heavy-body"]')).toBeNull();

    act(() => root.render(
      createElement(ComposerSheet, {
        visible: true,
        title: 'Models',
        nativeContent: true,
        onClose: vi.fn(),
        children: createElement('span', { 'data-testid': 'heavy-body' }, 'Body'),
      }),
    ));
    expect(container.querySelector('[data-testid="heavy-body"]')).not.toBeNull();

    // Closing keeps content during exit transition until onDismiss fires.
    act(() => root.render(
      createElement(ComposerSheet, {
        visible: false,
        title: 'Models',
        nativeContent: true,
        onClose: vi.fn(),
        children: createElement('span', { 'data-testid': 'heavy-body' }, 'Body'),
      }),
    ));
    expect(container.querySelector('[data-testid="heavy-body"]')).not.toBeNull();

    act(() => h.bottomSheetProps.onDismiss());
    expect(container.querySelector('[data-testid="heavy-body"]')).toBeNull();
  });

  it('avoids Form .id() rebuild when already at top on iOS 18+, and uses Form-compatible .id() reset once scrolled or on iOS < 18', () => {
    const row = (id: string) => ({
      key: id,
      entry: { displayName: id, modelId: id, providerId: 'anthropic', capabilities: { 'claude-code': { efforts: ['low', 'high'] } } },
      config: { agent: 'claude-code', providerId: 'anthropic', modelId: id, effort: 'high', fast: false },
      selected: id === 'claude-1',
      disabled: false,
      subtitle: 'Anthropic · High',
      effortLabel: 'High',
      costMarks: null,
      quotaLabel: null,
      providerMark: { name: 'Anthropic' },
    });
    const baseProps: any = {
      visible: true,
      onClose: vi.fn(),
      title: 'Models',
      testID: 'iosPerf',
      query: '',
      onQuery: vi.fn(),
      filter: 'all',
      onFilter: vi.fn(),
      filters: [{ id: 'all', label: 'All' }, { id: 'anthropic', label: 'Anthropic', providerMark: { name: 'Anthropic' } }],
      groups: [{ key: 'anthropic', title: 'Anthropic', rows: [row('claude-1'), row('claude-2')] }],
      rowQuick: { optionsOf: () => ({ efforts: ['low', 'high'], speeds: [] }), onChange: vi.fn() },
      busy: false,
      error: null,
      loading: false,
      emptyHint: 'Empty',
      onSelect: vi.fn(),
      onOptions: vi.fn(),
    };
    const formIdModifier = () => {
      const form = container.querySelector('[data-form="true"]')!;
      const modifiers = JSON.parse(form.getAttribute('data-modifiers') ?? '[]');
      return modifiers.find((m: any) => 'id' in m)?.id;
    };

    // Case 1: iOS 18+ at top — no scroll occurred, so entering search keeps Form identity stable (no .id() rebuild).
    act(() => root.render(createElement(IosModelPickerView, baseProps)));
    expect(formIdModifier()).toBeUndefined();
    expect(container.querySelector('[data-sf-symbol="chevron.down"]')).not.toBeNull();
    expect(container.querySelector('[data-sf-symbol="checkmark"]')).not.toBeNull();
    expect(h.onScrollPhaseChange).not.toBeNull();

    const filteredGroups = [{ key: 'anthropic', title: 'Anthropic', rows: [row('claude-2')] }];
    act(() => root.render(createElement(IosModelPickerView, { ...baseProps, query: 'c', queryPending: true })));
    expect(formIdModifier()).toBeUndefined();
    act(() => root.render(createElement(IosModelPickerView, { ...baseProps, query: 'c', queryPending: false, groups: filteredGroups })));
    expect(formIdModifier()).toBeUndefined();

    // Case 2: User scrolls down inside search, then clears search — waits for queryPending=false,
    // then bumps Form-compatible .id() so SwiftUI Form reliably resets scroll to top.
    act(() => {
      h.onScrollPhaseChange?.('interacting', { contentOffsetY: 480 });
    });
    act(() => root.render(createElement(IosModelPickerView, { ...baseProps, query: '', queryPending: true, groups: filteredGroups })));
    expect(formIdModifier()).toBeUndefined();
    act(() => root.render(createElement(IosModelPickerView, { ...baseProps, query: '', queryPending: false })));
    expect(formIdModifier()).toBe('form-1');

    // Case 3: User scrolls down and switches source filter — immediately bumps Form-compatible .id().
    act(() => {
      h.onScrollPhaseChange?.('interacting', { contentOffsetY: 320 });
    });
    act(() => root.render(createElement(IosModelPickerView, { ...baseProps, filter: 'anthropic' })));
    expect(formIdModifier()).toBe('form-2');

    // Case 4: iOS < 18 (onScrollPhaseChange unavailable) — filter/search transitions always reset Form via .id() once settled.
    act(() => root.unmount());
    root = createRoot(container);
    h.iosVersion = '17.5';
    h.onScrollPhaseChange = null;
    act(() => root.render(createElement(IosModelPickerView, baseProps)));
    expect(h.onScrollPhaseChange).toBeNull();
    expect(formIdModifier()).toBeUndefined();
    act(() => root.render(createElement(IosModelPickerView, { ...baseProps, query: 'c', queryPending: true })));
    expect(formIdModifier()).toBeUndefined();
    act(() => root.render(createElement(IosModelPickerView, { ...baseProps, query: 'c', queryPending: false, groups: filteredGroups })));
    expect(formIdModifier()).toBe('form-1');
  });

  it('gates useDeviceModelPricing and useDeviceApiKeyStatus RPCs behind enabled', async () => {
    let pricing: unknown = null;
    let keyStatus: unknown = 'unknown';
    function Probe({ enabled }: { enabled: boolean }) {
      pricing = useDeviceModelPricing('dev-meta', enabled);
      keyStatus = useDeviceApiKeyStatus('dev-meta', enabled);
      return null;
    }

    await act(async () => root.render(createElement(Probe, { enabled: false })));
    expect(h.pricingCalls).toBe(0);
    expect(h.apiKeyCalls).toBe(0);
    expect(pricing).toBeNull();
    expect(keyStatus).toBe('unknown');

    await act(async () => root.render(createElement(Probe, { enabled: true })));
    await act(async () => { await Promise.resolve(); });
    expect(h.pricingCalls).toBe(1);
    expect(h.apiKeyCalls).toBe(1);
    expect(pricing).toEqual({ 'claude-sonnet-4-6': { input: 3, output: 15 } });
    expect(keyStatus).toBe('present');
  });

  it('caches themed provider SVG data URIs and encodes large SVGs without stack overflow', () => {
    const bigPayload = 'a'.repeat(100_000);
    const svg = `<svg><style>@media (prefers-color-scheme: dark){.a{fill:#fff}}</style><desc>${bigPayload}</desc></svg>`;
    const firstLight = resolveThemedProviderSvgSource(svg, 'light');
    const secondLight = resolveThemedProviderSvgSource(svg, 'light');
    const firstDark = resolveThemedProviderSvgSource(svg, 'dark');

    expect(firstLight).toBe(secondLight);
    expect(firstLight.uri).toMatch(/^data:image\/svg\+xml;base64,/);
    expect(firstDark.uri).not.toBe(firstLight.uri);
  });
});
