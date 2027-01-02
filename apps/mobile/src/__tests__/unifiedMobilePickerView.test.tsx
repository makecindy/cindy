// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { UnifiedModelPickerView } from '@/session/UnifiedModelPickerView';
import { UnifiedModelPickerView as IosModelPickerView } from '@/session/UnifiedModelPickerView.ios';
const virtualList = vi.hoisted(() => ({ scrollToOffset: vi.fn(), scrollToIndex: vi.fn(), props: null as any }));
const theme = vi.hoisted(() => ({ mode: 'light' as 'light' | 'dark' }));
vi.mock('react-native', async () => {
  const { createElement: el, useImperativeHandle } = await import('react');
  const View = ({ children, accessibilityElementsHidden, pointerEvents, accessibilityValue, accessibilityLabel, testID }: any) => el('div', { 'aria-hidden': accessibilityElementsHidden, 'data-pointer-events': pointerEvents, 'data-quota': accessibilityValue?.now, 'aria-label': accessibilityLabel, 'data-testid': testID }, children);
  return {
    Platform: { OS: "android" },
    View, ScrollView: View, ActivityIndicator: View,
    FlatList: ({
      ref,
      testID,
      data,
      renderItem,
      ListHeaderComponent,
      ListFooterComponent,
      ListEmptyComponent,
      ...props
    }: any) => {
      virtualList.props = props;
      useImperativeHandle(
        ref,
        () => ({ scrollToOffset: virtualList.scrollToOffset, scrollToIndex: virtualList.scrollToIndex }),
        [],
      );
      return el(
        "div",
        { "data-testid": testID },
        ListHeaderComponent,
        data.length
          ? data.map((item: any, index: number) =>
              el("div", { key: item.key }, renderItem({ item, index })),
            )
          : ListEmptyComponent,
        ListFooterComponent,
      );
    },

    Pressable: ({ children, onPress, disabled, accessibilityLabel, testID }: any) => el('button', { onClick: onPress, disabled, 'aria-label':accessibilityLabel, 'data-testid':testID }, children),
    Keyboard: { dismiss: vi.fn() },
    StyleSheet: { create: (styles: any) => styles, hairlineWidth: 1 },
    useWindowDimensions: () => ({ width: 400, height: 800 }),
  };
});
vi.mock('@/hooks/useLoopingAnimation', () => ({ useLoopingAnimation: () => undefined }));
vi.mock('@/components/QuietSyncIndicator', () => ({ QuietSyncIndicator: () => null }));
vi.mock('@/components/AppText', async () => {
  const { createElement: el } = await import('react');
  return { Text: ({ children, numberOfLines }: any) => el('span', { 'data-lines': numberOfLines }, children), TextInput: ({ onChangeText }: any) => el('input', { 'aria-label': 'Model search', onInput: (event: any) => onChangeText(event.target.value) }) };
});
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 40, bottom: 20 }) }));
vi.mock('react-i18next', async () => {
  const { picker } = await import('@/i18n/locales/zh-CN/models.json');
  return { useTranslation: () => ({ i18n: { language: 'zh-CN' }, t: (key: string, options?: { count?: number }) =>
    key === 'models.picker.otherModels'
      ? picker.otherModels.replace('{{count}}', String(options?.count))
      : key === 'models.picker.hiddenModels'
        ? picker.hiddenModels.replace('{{count}}', String(options?.count))
        : key }) };
});
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key, language: 'zh-CN' } }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'test-uuid' }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: { getItem: async () => null } }));
vi.mock('@/session/useMobileModelQuotas', () => ({ useMobileModelQuotas: () => ({ quotas: {}, now: 0, quotaOf: () => undefined }) }));
vi.mock('@/session/useMobileMixedBalances', () => ({ useMobileMixedBalances: () => new Map() }));
vi.mock('@/session/mobileModelPreferences', () => ({ useMobileModelPreferences: () => ({
  ready: true, favoritesReady: false, value: { favorites: [], engines: {} },
}) }));
vi.mock('lucide-react-native', () => ({
  ...Object.fromEntries(['Clock3', 'Brain', 'Puzzle', 'SlidersHorizontal', 'Check', 'Zap', 'LayoutGrid', 'Search', 'X', 'ChevronDown', 'ChevronRight', 'ChevronUp', 'ChevronsUpDown', 'CircleAlert', 'Ellipsis', 'Sparkles', 'StarOff'].map(key => [key, () => null])),
  Star: ({ fill, color }: any) => createElement('span', { 'data-star-fill': fill, 'data-star-color': color }),
}));
vi.mock('react-native-svg', () => ({
  default: ({ children, ...props }: any) => createElement('svg', props, children),
  Path: (props: any) => createElement('path', props),
  Circle: (props: any) => createElement('circle', props),
}));
vi.mock('@expo/ui/swift-ui', async () => {
  const { useRef } = await import('react');
  const Container = ({ children, modifiers, testID, initialScrollTargetId }: any) => createElement('div', {
    'data-testid': testID, 'data-modifiers': JSON.stringify(modifiers), 'data-initial-scroll': initialScrollTargetId,
    'aria-hidden': modifiers?.some((m:any) => m.accessibilityHidden === true),
    'aria-label': modifiers?.find((m: any) => m.accessibilityLabel)?.accessibilityLabel,
  }, children);
  return {
    ...Object.fromEntries(['Form', 'BottomSheet', 'Group', 'ZStack', 'Spacer', 'HStack', 'Picker', 'ProgressView', 'RNHostView', 'VStack', 'Text', 'TextField', 'Toggle', 'ScrollView', 'Capsule', 'Divider', 'Section'].map(key => [key, Container])),
    Image: ({ systemName, testID }: any) => createElement('span', { 'data-testid': testID, 'data-symbol': systemName }),
    Menu: ({ label, children, testID, modifiers }: any) => createElement('div', {
      'data-testid': testID,
      'aria-label': modifiers?.find((m: any) => m.accessibilityLabel)?.accessibilityLabel,
    }, label, children),
    Button: ({ children, label, onPress, modifiers, testID }: any) => createElement('button', {onClick:onPress, 'data-testid': testID, 'aria-label':modifiers?.find((m:any)=>m.accessibilityLabel)?.accessibilityLabel}, children ?? label),
    useNativeState: (initial: string) => useRef({ value: initial, get() { return this.value; }, set(value: string) { this.value = value; } }).current,
  };
});
vi.mock('@expo/ui/swift-ui/modifiers', () => ({...Object.fromEntries(
  ['id', 'containerRelativeFrame', 'onGeometryChange', 'scrollPosition', 'scrollTargetLayout'].map(key => [key, (value: any) => ({ [key]: value ?? true })]),
), ...Object.fromEntries(
  ['background', 'fixedSize', 'accessibilityElement', 'accessibilityHidden', 'opacity', 'scrollDisabled', 'scrollContentBackground', 'scrollDismissesKeyboard', 'onScrollPhaseChange', 'presentationDetents', 'presentationDragIndicator', 'interactiveDismissDisabled', 'contentShape', 'controlSize', 'accessibilityLabel', 'buttonStyle', 'disabled', 'font', 'foregroundStyle', 'frame', 'pickerStyle', 'progressViewStyle', 'tint', 'tag', 'padding', 'autocorrectionDisabled', 'textInputAutocapitalization', 'lineLimit', 'accessibilityAddTraits', 'listRowBackground', 'listRowInsets', 'listRowSeparator', 'multilineTextAlignment', 'submitLabel'].map(key => [key, (value: any) => ({ [key]: value })]),
), shapes:{rectangle:()=>({}), capsule:()=>({}), circle:()=>({}), roundedRectangle:(value: any)=>value}}));
vi.mock('@expo/ui', () => ({Host:({children}:any)=>children}));
vi.mock('@/session/ComposerSheet', () => import('@/session/ComposerSheet.ios'));
vi.mock('@/session/ComposerNativeSection', () => ({ ComposerNativeSection: ({ children, title, header, footer }: any) => createElement('div', null, header ?? title, children, footer) }));
vi.mock('@/session/ComposerNativeRow', () => ({
  ComposerNativeRow: ({ leading, title, subtitleContent, subtitle, quickMenu, onOptions, optionsIcon, optionsLabel, testID, onPress }: any) =>
    createElement(
      'div',
      { 'data-testid': testID, onClick: onPress },
      leading,
      title,
      subtitleContent ?? subtitle,
      quickMenu,
      onOptions
        ? createElement('button', { 'data-testid': `${testID}.options`, 'aria-label': optionsLabel, onClick: (event: any) => { event.stopPropagation?.(); onOptions(); } }, optionsIcon)
        : null,
    ),
}));
const nativeMenus = vi.hoisted(() => ({ byId: new Map<string, { actions: any[]; onAction(id: string): void }>() }));
vi.mock('@/platform/chrome', () => ({
  NativePullDownMenu: ({ children, actions, onAction, testID }: any) => {
    if (testID) nativeMenus.byId.set(testID, { actions, onAction });
    return children;
  },
  NativeSwitch: () => null,
  usesNativePullDownMenu: () => true,
}));
vi.mock('@/components/MobileAgentMark', () => ({ MobileAgentMark: () => null }));
vi.mock('@/session/MobileProviderMark', () => {
  const stub = ({ remote }: any) => (remote ? createElement('span', { 'data-remote-mark': '' }) : null);
  return { MobileModelIconMark: stub, MobileProviderMark: stub };
});
vi.mock('@/session/SheetModal', () => ({ SheetModal: ({ children }: any) => children }));
vi.mock('@/session/SheetSurface', () => ({ SHEET_HORIZONTAL_PADDING: 20, SheetSurface: ({ children, pinnedTop, onBack, backAccessibilityLabel, testID, renderScrollContent }: any) => createElement('section', null,
  onBack ? createElement('button', {onClick:onBack, 'aria-label':backAccessibilityLabel ?? 'shared.back'}, 'Back') : null,
  pinnedTop, renderScrollContent ? renderScrollContent({ testID: `${testID}.scroll` }) : createElement('div', {'data-testid':`${testID}.scroll`}, children)) }));
vi.mock('@/session/sessionAgentSwitch', () => ({ mobileAgentLabel: (agent: string) => agent }));
vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, useTheme: () => ({ colors: tokens.palettes[theme.mode] }), useThemedStyles: (factory: any) => factory(tokens.palettes[theme.mode]) };
});
let root: ReturnType<typeof createRoot>;
let host: HTMLDivElement;
beforeEach(() => {
  virtualList.scrollToOffset.mockReset();
  virtualList.scrollToIndex.mockReset();
  virtualList.props = null;
  (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => act(() => root.unmount()));
it('shows both available providers and two folded Studio models in the new-task visual mock', async () => {
  vi.doMock('@/session/UnifiedModelPickerView', () => ({ UnifiedModelPickerView: IosModelPickerView }));
  const { UnifiedModelPickerSheet } = await import('@/session/UnifiedModelPickerSheet');
  vi.doUnmock('@/session/UnifiedModelPickerView');
  const { VISUAL_MOCK_DEVICE_ID: deviceId, createVisualMockDeviceLinkContext } = await import('@/debug/visualMock');
  const { createMobileMakerTransport } = await import('@/device-link/mobileMakerTransport');
  const { availableNewSessionAgentOptions } = await import('@/session/newSession');
  const { normalizeMobileAgentCapabilities } = await import('@/session/agentCapabilities');
  const link = createVisualMockDeviceLinkContext();
  const maker = createMobileMakerTransport({ deviceId, invoke: link.invoke });
  const [registered, catalog, caps] = await Promise.all([
    maker.listAvailableAgents(), maker.listProviders(), maker.getCapabilities('claude-code'),
  ]);
  const agents = availableNewSessionAgentOptions(new Set(Array.isArray(registered) ? registered : [])).map(option => option.kind);
  const capabilities = normalizeMobileAgentCapabilities(caps)!;
  await act(async () => root.render(createElement(UnifiedModelPickerSheet, {
    visible: true, onClose: vi.fn(), testID: 'visualPicker', ...catalog, providersReady: true,
    agentKind: 'claude-code', capabilities, activeModelId: 'claude-sonnet-4-6', selectedProviderId: null,
    flatOptions: [], selectedEffort: 'medium', selectedFastMode: false, permissionOptions: [],
    activePermissionMode: 'ask', keyboardAvoidingBehavior: 'padding', onSelectProviderRow: vi.fn(),
    onSelectFlatModel: vi.fn(), onSelectPermissionMode: vi.fn(),
    unified: { scope: JSON.stringify(['visual', deviceId]), agents, remote: undefined, onSelect: async () => true,
      loadCapabilities: async agent => normalizeMobileAgentCapabilities(await maker.getCapabilities(agent))! },
  })));
  expect(host.textContent).toContain('Anthropic');
  expect(host.textContent).toContain('Sonnet 4.6');
  await act(async () => host.querySelector<HTMLElement>('[data-testid="visualPicker.source.all"]')!.click());
  expect(host.textContent).toContain('Anthropic');
  expect(host.textContent).toContain('Sonnet 4.6');
  expect(host.textContent).toContain('OpenAI');
  expect(host.textContent).toContain('GPT-5.5');
  const disclosure = host.querySelector<HTMLElement>('[data-testid="visualPicker.otherModels"]')!;
  expect(disclosure.textContent).toContain('已隐藏（2）');
  expect(host.textContent).not.toContain('Studio Reasoning');
  await act(async () => disclosure.click());
  expect(host.textContent).toContain('Studio Reasoning');
  expect(host.textContent).toContain('Studio Code');
  expect(host.querySelector('[data-testid="visualPicker.quick.toggle"]')).toBeNull();
  const studioQuick = host.querySelector<HTMLElement>('[data-testid*="studio-reasoning"][data-testid$=".quick"]');
  expect(studioQuick).not.toBeNull();
});
it.each([['Android', UnifiedModelPickerView], ['iOS', IosModelPickerView]] as const)(
  'lets the combined remote window and version notice wrap fully on %s', async (_platform, Component) => {
    const windowNotice = '上下文窗口未核实 · Cindy 版本不同。任务电脑 0.1.192，模型供应电脑 0.1.198。';
    const row = { key: 'opus', entry: { displayName: 'Opus', modelId: 'opus' }, config: { agent: 'claude-code', effort: 'high' },
      subtitle: 'Studio', effortLabel: 'High', providerMark: {}, windowNotice };
    await act(async () => root.render(createElement(Component, {
      visible: true, testID: 'picker', query: '', filter: 'all', filters: [],
      groups: [{ key: 'favorites', title: 'Favorites', rows: [row] }],
    } as any)));
    const text = [...host.querySelectorAll('*')].find(el => el.childElementCount === 0 && el.textContent === windowNotice);
    expect(text).toBeTruthy();
    expect(text!.getAttribute('data-lines')).toBeNull();
    expect(text!.getAttribute('data-modifiers') ?? '').not.toContain('lineLimit');
  },
);

it.each([['Android', UnifiedModelPickerView], ['iOS', IosModelPickerView]] as const)(
  'shows progress only on the tapped model while the picker waits on %s', async (_platform, Component) => {
    const rows = ['first', 'second'].map(key => ({
      key, entry: { displayName: key, modelId: key }, config: { agent: 'codex', effort: 'high' },
      subtitle: 'Codex', effortLabel: 'High', providerMark: {}, selected: key === 'first',
    }));
    const render = (selectingModelKey?: string) => act(async () => root.render(createElement(Component, {
      visible: true, testID: 'picker', query: '', filter: 'all', filters: [],
      groups: [{ key: 'provider', title: 'Provider', rows }], busy: !!selectingModelKey, selectingModelKey,
    } as any)));
    await render('second');
    expect(host.querySelector('[data-testid="picker.model.second.selecting"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="picker.model.first.selecting"]')).toBeNull();
    await render();
    expect(host.querySelector('[data-testid$=".selecting"]')).toBeNull();
  },
);
it.each([['Android', UnifiedModelPickerView], ['iOS', IosModelPickerView]] as const)(
  'exposes the disclosure, rowQuick, and single-tap select from folded model rows on %s', async (_platform, Component) => {
    const row = { key: 'studio', subtitle: 'Studio · Medium', entry: { displayName: 'Studio Reasoning', modelId: 'studio-reasoning' },
      config: { agent: 'codex', effort: 'medium', fast: true }, effortLabel: 'Medium', providerMark: {} };
    const onToggle = vi.fn(), onSelect = vi.fn(), onChange = vi.fn();
    await act(async () => root.render(createElement(Component, {
      visible: true, title: 'Models', testID: 'picker', query: '', filter: 'all', filters: [], groups: [],
      otherModels: { count: 1, expanded: true, groups: [{ key: 'folded', title: 'Studio', rows: [row] }], onToggle },
      onSelect,
      rowQuick: { optionsOf: () => ({ efforts: ['low', 'medium', 'high', 'max'], speeds: ['standard', 'fast'] }), onChange },
    } as any)));
    expect(host.querySelector('[data-testid="picker.quick.toggle"]')).toBeNull();
    expect(host.querySelector('[data-testid="picker.model.studio"]')).toBeTruthy();
    expect(host.querySelector('[data-testid="picker.model.studio.quick"]')).toBeTruthy();
    await act(async () => (host.querySelector('[data-testid="picker.otherModels"]') as HTMLElement).click());
    await act(async () => (host.querySelector('[data-testid="picker.model.studio"]') as HTMLElement).click());
    expect(onToggle).toHaveBeenCalledOnce();
    expect(onSelect).toHaveBeenCalledWith(row);
  },
);
it.each([['Android', UnifiedModelPickerView], ['iOS', IosModelPickerView]] as const)(
  'renders independent account quota bars before allocation on %s', async (_platform, Component) => {
    const members = [{ remaining: 34, label: 'first@example.test · 34%' },
      { remaining: 80, label: 'second@example.test · 80%' }, { label: 'unknown@example.test · —' }];
    await act(async () => root.render(createElement(Component, {
      visible: true, testID: 'pool', title: 'Models', query: '', filter: 'all',
      groups: [{ key: 'account', title: 'Anthropic', rows: [] }],
      filters: [{ id: 'account', label: '3 accounts', providerMark: { name: 'Anthropic' },
        quota: { summary: '3 accounts', label: ['3 accounts', ...members.map(member => member.label)].join('\n'), members } }],
    } as any)));
    expect(host.querySelector('[data-testid="pool.group.account.quotaDetails"]')).toBeNull();
    await act(async () => (host.querySelector('[data-testid="pool.group.account.quota"]') as HTMLButtonElement).click());
    const details = host.querySelector('[data-testid="pool.group.account.quotaDetails"]')!;
    for (const member of members) expect(details.textContent).toContain(member.label);
    expect([...details.querySelectorAll('[data-testid^="pool.group.account.quota.member."]')].map(node => node.getAttribute('data-testid')))
      .toEqual(['pool.group.account.quota.member.0', 'pool.group.account.quota.member.1']);
    await act(async () => (host.querySelector('[data-testid="pool.group.account.quota"]') as HTMLButtonElement).click());
    expect(host.querySelector('[data-testid="pool.group.account.quotaDetails"]')).toBeNull();
  },
);
it.each([null, '2d · 70%'])('keeps both account identities visible with quota %s', async quotaLabel => {
  const rows = ['first@example.com', 'second@example.com'].map(subtitle => ({
    key: subtitle, subtitle, quotaLabel, entry: { displayName: 'Same Model' },
    config: { agent: 'codex' }, providerMark: {},
  }));
  await act(async () => root.render(createElement(UnifiedModelPickerView, {
    visible: true, query: '', groups: [{ key: 'favorites', title: 'Favorites', rows }], filters: [],
  } as any)));
  for (const row of rows) expect(host.textContent).toContain(row.subtitle);
  if (quotaLabel) expect(host.textContent).toContain(quotaLabel);
});

it.each([
  ['Android', 'light', UnifiedModelPickerView],
  ['Android', 'dark', UnifiedModelPickerView],
  ['iOS', 'light', IosModelPickerView],
  ['iOS', 'dark', IosModelPickerView],
] as const)('shows add/remove favorite states on %s in %s mode while retaining source settings', async (_platform, mode, Component) => {
  theme.mode = mode;
  const row = {
    key: 'model', entry: { capabilities: { codex: { efforts: [] } } },
    config: { agent: 'codex' },
  };
  const render = async (isFavorite: boolean | undefined, favorite = false) => {
    await act(async () => root.render(createElement(Component, {
      visible: true, groups: [], filters: [], query: '',
      options: { row: { ...row, favorite: favorite ? { uid: 'saved' } : undefined }, agents: ['codex'], isFavorite, canReset:true },
    } as any)));
  };
  const filled = () => {
    expect(host.querySelector('[data-symbol^="star"]')).toBeNull();
    const star = host.querySelector('[data-star-fill]')!;
    expect(star.getAttribute('data-star-color')).toBeTruthy();
    return star.getAttribute('data-star-fill') === star.getAttribute('data-star-color');
  };
  await render(false);
  expect(filled()).toBe(false);
  expect(host.textContent).toContain('models.unified.favoriteConfiguration');
  await render(true);
  expect(filled()).toBe(true);
  expect(host.textContent).toContain('models.unified.savedConfiguration');
  expect(host.textContent).toContain('models.unified.restoreRecommended');
  await render(false);
  expect(filled()).toBe(false);
  expect(host.textContent).toContain('models.unified.favoriteConfiguration');
  await render(undefined, true);
  expect(filled()).toBe(true);
  expect(host.textContent).toContain('models.unified.savedConfiguration');
});

it.each([['Android', UnifiedModelPickerView], ['iOS', IosModelPickerView]] as const)(
  'separates recommendation status, reset and explicit favorite editing on %s', async (_platform, Component) => {
    const row={key:'model',entry:{displayName:'Model',capabilities:{codex:{efforts:[]}}},config:{agent:'codex',effort:'high',fast:false},providerMark:{}};
    const render=async(extra:Record<string,unknown>)=>act(async()=>root.render(createElement(Component,{
      visible:true,testID:'modelSheet',title:'Model',query:'',filter:'all',groups:[],filters:[],
      options:{row,agents:['codex'],isFavorite:true,configurationSummary:'Codex · high',...extra},
    } as any)));
    await render({canReset:false});
    expect(host.textContent).toContain('models.unified.usingRecommended');
    expect(host.textContent).not.toContain('models.unified.restoreRecommended');
    expect(host.textContent).toContain('models.unified.savedConfiguration');
    await render({canReset:true,onEditFavorite:vi.fn()});
    expect(host.textContent).toContain('models.unified.customized');
    expect(host.textContent).toContain('models.unified.restoreRecommended');
    expect(host.textContent).toContain('models.unified.resetScopeHint');
    expect(host.textContent).toContain('models.unified.editFavorite');
    await render({canReset:true,editingFavorite:true});
    expect(host.textContent).toContain('models.unified.editFavoriteHint');
    expect(host.textContent).toContain('models.unified.saveFavorite');
    expect(host.textContent).toContain('models.unified.cancelEdit');
    expect(host.textContent).not.toContain('models.unified.restoreRecommended');
    expect(host.textContent).not.toContain('models.unified.savedConfiguration');
  },
);

it.each([
  ['Android', UnifiedModelPickerView, 'modelSheet.scroll', 'modelSheet.list.scroll'],
  ['iOS', IosModelPickerView, 'modelSheet.list', 'modelSheet.list'],
] as const)('retains the long list and its scroll position when returning from details on %s', async (_platform, Component, listId, hiddenListId) => {
  const rows = Array.from({length:60}, (_, i) => ({
    key:`model-${i}`, entry:{displayName:`Model ${i}`, capabilities:{codex:{efforts:[]}}},
    config:{agent:'codex'}, subtitle:'Provider', providerMark:{},
  }));
  const props = {
    visible:true, testID:'modelSheet', title:'Models', query:'Model', filter:'provider',
    filters:[{id:'provider',label:'Provider'}], groups:[{key:'provider',title:'Provider',rows}],
    onClose:vi.fn(),
  };
  const render = (options?: any) => root.render(createElement(Component, {
    ...props, options, onBack:options ? () => render() : undefined,
  } as any));
  await act(async () => render());
  const list = host.querySelector(`[data-testid="${listId}"]`) as HTMLElement;
  expect(list).not.toBeNull();
  list.scrollTop = 960;
  virtualList.scrollToOffset.mockClear();
  const listChildren = [...list.childNodes];
  for (const row of [rows[35], rows[40]]) {
    await act(async () => render({row, agents:['codex']}));
    expect(host.querySelector(`[data-testid="${hiddenListId}"]`)).toBe(list);
    expect([...list.childNodes]).toEqual(listChildren);
    expect(list.closest('[aria-hidden="true"]')).not.toBeNull();
    const back = host.querySelector('button[aria-label="models.picker.backToModels"]') as HTMLButtonElement;
    expect(back).not.toBeNull();
    await act(async () => back.click());
    expect(host.querySelector(`[data-testid="${listId}"]`)).toBe(list);
    expect(list.scrollTop).toBe(960);
    expect(virtualList.scrollToOffset).not.toHaveBeenCalled();
    expect(list.closest('[aria-hidden="true"]')).toBeNull();
  }
  expect(host.querySelector('[data-testid="modelSheet.source.provider"]')).not.toBeNull();
  expect(host.querySelector('[data-testid="modelSheet.filter"]')).toBeNull();
});

it('offers effort and speed in a menu at the row end on Android without selecting the row', async () => {
  nativeMenus.byId.clear();
  const row = (key: string) => ({
    key, entry: { displayName: key, capabilities: { codex: { efforts: ['medium', 'high'] } } },
    config: { agent: 'codex', providerId: 'p', modelId: key, effort: 'medium', fast: false },
    effortLabel: 'models.options.effortLevels.medium', subtitle: 'Provider · models.options.effortLevels.medium', providerMark: {},
  });
  const onSelect = vi.fn();
  const onChange = vi.fn();
  const onOptions = vi.fn();
  await act(async () => root.render(createElement(UnifiedModelPickerView, {
    visible: true, testID: 'modelSheet', title: 'Models', query: '', filter: 'all',
    filters: [{ id: 'all', label: 'All' }], groups: [{ key: 'provider', title: 'Provider', rows: [row('adjustable'), row('fixed')] }],
    onClose: vi.fn(), onSelect, onOptions, busy: false,
    rowQuick: {
      optionsOf: (item: any) => (item.key === 'adjustable'
        ? { efforts: ['medium', 'high'], speeds: ['standard', 'fast'] } : null),
      onChange,
    },
  } as any)));
  expect(nativeMenus.byId.has('modelSheet.model.fixed.quickMenu')).toBe(false);
  const menu = nativeMenus.byId.get('modelSheet.model.adjustable.quickMenu')!;
  expect(menu.actions.map((group: any) => [group.id, group.displayInline, group.subactions?.map((item: any) => [item.id, item.state, item.subtitle])])).toEqual([
    ['effort', true, [['effort:medium', 'on', undefined], ['effort:high', 'off', undefined]]],
    ['speed', true, [['speed:standard', 'on', undefined], ['speed:fast', 'off', undefined]]],
    ['more-settings', undefined, undefined],
  ]);
  await act(async () => menu.onAction('effort:high'));
  await act(async () => menu.onAction('speed:fast'));
  await act(async () => menu.onAction('speed:ultrafast'));
  expect(onChange.mock.calls.map(([item, config]) => [item.key, config.effort, config.fast])).toEqual([
    ['adjustable', 'high', false], ['adjustable', 'medium', true],
  ]);
  expect(onSelect).not.toHaveBeenCalled();
  expect(onOptions).not.toHaveBeenCalled();
  await act(async () => menu.onAction('more-settings'));
  expect(onOptions.mock.calls.map(([item]) => item.key)).toEqual(['adjustable']);
  expect(host.querySelector('[data-testid="modelSheet.model.adjustable.optionsButton"]')).toBeNull();
  await act(async () => (host.querySelector('[data-testid="modelSheet.model.fixed.optionsButton"]') as HTMLElement).click());
  expect(onOptions.mock.calls.map(([item]) => item.key)).toEqual(['adjustable', 'fixed']);
  expect(onSelect).not.toHaveBeenCalled();
  const text = (key: string) => host.querySelector(`[data-testid="modelSheet.model.${key}"]`)?.textContent ?? '';
  expect(host.querySelector('[data-testid="modelSheet.model.adjustable.quick"]')?.textContent).toBe('models.options.effortLevels.medium');
  expect(host.querySelector('[data-testid="modelSheet.model.fixed.optionsButton"]')?.textContent).toBe('models.options.effortLevels.medium');
  expect(text('adjustable')).not.toContain('models.options.effortLevels.medium');
  expect(text('fixed')).not.toContain('models.options.effortLevels.medium');
});

it('omits the recommended effort suffix in iOS model and plugin-engine quick menus', async () => {
  await act(async () => root.render(createElement(IosModelPickerView, {
    visible: true,
    testID: 'modelSheet',
    title: 'Models',
    query: '',
    filter: 'all',
    filters: [{ id: 'all', label: 'All' }],
    groups: [{
      key: 'provider',
      title: 'Provider',
      rows: [{
        key: 'sonnet',
        entry: { displayName: 'Sonnet 5.5', capabilities: { 'claude-code': { efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' } } },
        config: { agent: 'claude-code', providerId: 'p', modelId: 'sonnet', effort: 'high', fast: false },
        effortLabel: 'models.options.effortLevels.high',
        subtitle: '',
        providerMark: {},
      }],
    }],
    pluginEngines: {
      groups: [{
        key: 'plugin:gemini',
        title: 'Gemini',
        rows: [{
          key: 'gemini-pro',
          title: 'Gemini Pro',
          efforts: ['low', 'medium', 'high'],
          effort: 'high',
          defaultEffort: 'medium',
          effortLabel: 'models.options.effortLevels.high',
          selected: false,
          disabled: false,
        }],
      }],
      onSelect: vi.fn(),
      onQuickEffort: vi.fn(),
    },
    onClose: vi.fn(),
    onSelect: vi.fn(),
    onOptions: vi.fn(),
    busy: false,
    rowQuick: {
      optionsOf: () => ({ efforts: ['low', 'medium', 'high'], speeds: ['standard', 'fast'] }),
      onChange: vi.fn(),
    },
  } as any)));
  const modelEffortMenu = host.querySelector('[data-testid="modelSheet.model.sonnet.quick.effort"]')!;
  const pluginEffortMenu = host.querySelector('[data-testid="modelSheet.pluginEngine.gemini-pro.quick.effort"]')!;
  expect(modelEffortMenu.textContent).not.toContain('models.unified.recommended');
  expect(pluginEffortMenu.textContent).not.toContain('models.unified.recommended');
});

it.each([['Android', UnifiedModelPickerView], ['iOS', IosModelPickerView]] as const)(
  'offers the favorite right above more settings in every row menu on %s', async (platform, Component) => {
    nativeMenus.byId.clear();
    const savedOf = (row: any) => ({ saved: true, unsaved: false } as Record<string, boolean>)[row.key] ?? null;
    const favorite = { savedOf, onToggle: vi.fn() };
    const pluginFavorite = { savedOf, onToggle: vi.fn() };
    const other = vi.fn();
    const keys = ['saved', 'unsaved', 'unsupported'];
    await act(async () => root.render(createElement(Component, {
      visible: true, testID: 'picker', title: 'Models', query: '', filter: 'all', filters: [{ id: 'all', label: 'All' }], busy: false,
      groups: [{
        key: 'provider', title: 'Provider',
        rows: keys.map((key) => ({
          key, entry: { displayName: key, capabilities: {} }, effortLabel: 'High', subtitle: '', providerMark: {},
          config: { agent: 'codex', providerId: 'p', modelId: key, effort: 'high', fast: false },
        })),
      }],
      pluginEngines: {
        groups: [{
          key: 'plugin', title: 'Plugin',
          rows: keys.map((key) => ({ key, title: key, efforts: ['low', 'high'], effort: 'high', effortLabel: 'High' })),
        }],
        onSelect: other, onOptions: other, onQuickEffort: other, favorite: pluginFavorite,
      },
      rowQuick: { optionsOf: () => ({ efforts: ['low', 'high'], speeds: [] }), onChange: other, favorite },
      onClose: other, onSelect: other, onOptions: other,
    } as any)));
    const commands = (row: string) => {
      if (platform === 'iOS') {
        return [...host.querySelectorAll<HTMLElement>(`[data-testid="picker.${row}.quick"] button`)]
          .map((button) => ({ title: button.textContent, tap: () => button.click() }));
      }
      const { actions, onAction } = nativeMenus.byId.get(`picker.${row}.quickMenu`)!;
      return actions.filter((action) => !action.subactions).map(({ id, title }) => ({ title, tap: () => onAction(id) }));
    };
    for (const kind of ['model', 'pluginEngine']) {
      expect(keys.map((key) => commands(`${kind}.${key}`).map(({ title }) => title))).toEqual([
        ['models.unified.removeFavorite', 'models.unified.moreSettings'],
        ['models.unified.addFavorite', 'models.unified.moreSettings'],
        ['models.unified.moreSettings'],
      ]);
    }
    await act(async () => commands('model.unsaved')[0]!.tap());
    await act(async () => commands('pluginEngine.saved')[0]!.tap());
    expect(favorite.onToggle.mock.calls.map(([row]) => row.key)).toEqual(['unsaved']);
    expect(pluginFavorite.onToggle.mock.calls.map(([row]) => row.key)).toEqual(['saved']);
    expect(other).not.toHaveBeenCalled();
  },
);

it.each([
  ['Android', UnifiedModelPickerView],
  ['iOS', IosModelPickerView],
] as const)('lists each other computer as its own segment of the source rail on %s', async (_platform, Component) => {
  const remote = (deviceId: string, deviceName: string, providerLabel: string) => ({
    id: `remote:${deviceId}:${providerLabel}`,
    label: `${providerLabel} · ${deviceName}`,
    providerMark: { name: providerLabel },
    remote: { deviceId, deviceName, providerLabel },
  });
  const filters = [
    { id: 'all', label: 'All' },
    { id: 'account', label: 'Local Provider', providerMark: { name: 'Local Provider' } },
    { ...remote('studio', 'Studio Mac', 'Claude Sub'), sourceUnavailableReason: 'Claude Sub on Home Mac is unavailable' },
    remote('office', 'Office PC', 'Codex Sub'),
    remote('studio', 'Studio Mac', 'OpenRouter'),
  ];
  const onFilter = vi.fn();
  const render = (filter: string) => act(async () => root.render(createElement(Component, {
    visible: true, testID: 'modelSheet', title: 'Models', query: '', filter, filters, groups: [], onFilter,
  } as any)));
  await render('all');
  const tile = (id: string) => host.querySelector(`[data-testid="modelSheet.source.${id}"]`) as HTMLElement;
  const ids = [...host.querySelectorAll('[data-testid^="modelSheet.source."]')].map(node => node.getAttribute('data-testid'));
  expect(ids).toEqual(['all', 'account', 'remote:studio:Claude Sub', 'remote:studio:OpenRouter', 'remote:office:Codex Sub'].map(id => `modelSheet.source.${id}`));
  const text = host.textContent ?? '';
  expect(text.split('Studio Mac')).toHaveLength(2);
  expect(text.indexOf('Studio Mac')).toBeLessThan(text.indexOf('Office PC'));
  expect(tile('remote:studio:Claude Sub').textContent).toBe('Studio Mac');
  expect(tile('remote:studio:Claude Sub').getAttribute('aria-label')).toContain('Claude Sub · Studio Mac');
  expect(tile('remote:studio:Claude Sub').getAttribute('aria-label')).toContain('Claude Sub on Home Mac is unavailable');
  expect(host.querySelectorAll('[data-remote-mark]')).toHaveLength(3);
  const sourceLabel = [...tile('remote:studio:Claude Sub').querySelectorAll('*')].find(node => node.textContent === 'Studio Mac') as HTMLElement;
  expect(sourceLabel).toBeTruthy();
  await act(async () => sourceLabel.click());
  expect(onFilter).toHaveBeenCalledExactlyOnceWith('remote:studio:Claude Sub');
  onFilter.mockClear();
  await act(async () => tile('remote:studio:Claude Sub').querySelector<HTMLElement>('[data-remote-mark]')!.click());
  expect(onFilter).toHaveBeenCalledExactlyOnceWith('remote:studio:Claude Sub');
  onFilter.mockClear();
  await act(async () => tile('remote:studio:OpenRouter').click());
  expect(onFilter).toHaveBeenCalledExactlyOnceWith('remote:studio:OpenRouter');
  await render('remote:studio:Claude Sub');
  expect(tile('remote:studio:Claude Sub').textContent).toBe('Studio Mac');
  expect(tile('remote:studio:Claude Sub').getAttribute('aria-label')).toContain('Claude Sub · Studio Mac');
  expect(tile('account').textContent).toBe('');
});

it.each([
  ['Android', UnifiedModelPickerView],
  ['iOS', IosModelPickerView],
] as const)('keeps selected top source icons name-free with their quota bar on %s', async (_platform, Component) => {
  await act(async () => root.render(createElement(Component, {
    visible: true,
    testID: 'modelSheet',
    title: 'Models',
    query: '',
    filter: 'anthropic',
    filters: [
      { id: 'all', label: 'All' },
      {
        id: 'anthropic',
        label: 'Anthropic · 2 accounts',
        providerMark: { name: 'Anthropic', logoKind: 'anthropic' },
        quota: { remaining: 64, summary: '64%', label: 'Weekly · 64%' },
      },
    ],
    groups: [],
    onFilter: vi.fn(),
  } as any)));
  const selectedTile = host.querySelector('[data-testid="modelSheet.source.anthropic"]') as HTMLElement;
  expect(selectedTile).not.toBeNull();
  expect(selectedTile.textContent).toBe('');
  expect(selectedTile.getAttribute('aria-label')).toContain('Anthropic · 2 accounts');
  expect(selectedTile.querySelector('[data-testid="modelSheet.source.anthropic.quota"]')).not.toBeNull();
});

it.each([
  ['Android', UnifiedModelPickerView],
  ['iOS', IosModelPickerView],
] as const)('marks model rows from another computer on %s', async (_platform, Component) => {
  const row = (key: string, remoteDevice?: { deviceId: string; name: string }) => ({
    key, entry: { displayName: key, capabilities: { codex: { efforts: [] } } },
    config: { agent: 'codex' }, subtitle: '', providerMark: {}, ...(remoteDevice ? { remoteDevice } : {}),
  });
  await act(async () => root.render(createElement(Component, {
    visible: true, testID: 'modelSheet', title: 'Models', query: '', filter: 'all', filters: [],
    groups: [
      { key: 'account', title: 'Local Provider', rows: [row('local')] },
      { key: 'remote', title: 'Claude Sub · Studio Mac', rows: [{
        ...row('remote', { deviceId: 'studio', name: 'Studio Mac' }),
        sourceUnavailableReason: 'Claude Sub on Home Mac is unavailable',
      }] },
    ],
  } as any)));
  expect(host.textContent).toContain('Claude Sub · Studio Mac');
  expect(host.querySelectorAll('[data-remote-mark]')).toHaveLength(1);
  expect(host.querySelector('[data-testid="modelSheet.model.remote"]')?.textContent)
    .toContain('Claude Sub on Home Mac is unavailable');
});

it('keeps selection errors visible in the retained native root list', async () => {
  await act(async () => root.render(createElement(IosModelPickerView, {
    visible:true, testID:'modelSheet', query:'', filters:[], groups:[], error:'Save failed',
  } as any)));
  const list = host.querySelector('[data-testid="modelSheet.list"]');
  expect(list?.textContent).toContain('Save failed');
});

it.each(["query", "filter"])(
  "returns to the first result when %s changes after scrolling",
  async (field) => {
    const props = {
      visible: true,
      groups: [],
      filters: [],
      query: "",
      filter: "all",
      emptyHint: "No results",
    };
    await act(async () =>
      root.render(createElement(UnifiedModelPickerView, props as any)),
    );
    virtualList.scrollToOffset.mockClear();
    await act(async () =>
      root.render(
        createElement(UnifiedModelPickerView, {
          ...props,
          [field]: "changed",
        } as any),
      ),
    );
    expect(virtualList.scrollToOffset).toHaveBeenCalledWith({
      offset: 0,
      animated: false,
    });
    expect(host.textContent).toContain("No results");
  },
);

it.each([['Android', UnifiedModelPickerView], ['iOS', IosModelPickerView]] as const)(
  'opens account details from the source average and reset warning on %s', async (_platform, Component) => {
    const quota = {remaining:57,summary:'Average 57%',resetSoon:true,reset:{remaining:80,time:'6h',level:'crit'},resetParts:['',' 后重置'],resetDescription:'Resets in 6h · Remaining 80%',label:'Account A 34% · Account B 80% · resets in 6h',
      members:[{remaining:34,label:'Account A 34%'},{remaining:80,label:'Account B 80%'}]};
    const onSelect=vi.fn(), onFilter=vi.fn();
    await act(async()=>root.render(createElement(Component, {
      visible:true,testID:'modelSheet',query:'',filter:'anthropic',onClose:vi.fn(),onSelect,onFilter,
      filters:[{id:'anthropic',label:'Anthropic',providerMark:{providerId:'anthropic'},quota}],
      groups:[{key:'anthropic',title:'Anthropic',quota,rows:[]}],
    } as any)));
    const button=host.querySelector('button[aria-label="Average 57% · models.unified.quotaResetSoon · Resets in 6h · Remaining 80%"]') as HTMLButtonElement;
    expect(button).not.toBeNull();
    expect(button.textContent).toContain('80%6h 后重置');
    expect(button.textContent).not.toContain('models.unified.quotaResetSoon');
    expect(button.textContent).not.toContain('Average');
    expect(button.textContent).toContain('57%');
    expect(button.getAttribute('data-testid')).toBe('modelSheet.group.anthropic.quota');
    await act(async()=>button.click());
    const details=host.querySelector('[data-testid="modelSheet.group.anthropic.quotaDetails"]')!;
    expect(details.textContent).toContain('Account A 34%');
    expect(details.textContent).toContain('Account B 80%');
    expect(details.querySelectorAll('[data-testid^="modelSheet.group.anthropic.quota.member."]')).toHaveLength(2);
    expect(onSelect).not.toHaveBeenCalled();
    expect(onFilter).not.toHaveBeenCalled();
  },
);

it('locates a late selected model once per opening without snapping back on refresh', async () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { frames.push(callback); return frames.length; });
  vi.stubGlobal('cancelAnimationFrame', () => {});
  virtualList.scrollToIndex.mockClear();
  const row = { key: 'selected', selected: true, entry: { displayName: 'Selected', capabilities: {} }, config: { agent: 'codex' } };
  const render = (visible: boolean, rows: any[]) => act(() => root.render(createElement(UnifiedModelPickerView, {
    visible, groups: [{ key: 'provider', title: 'Provider', rows }], filters: [], query: '', filter: 'all',
  } as any)));
  const flush = () => act(() => { frames.splice(0).forEach(callback => callback(0)); });
  try {
    render(true, []);
    flush();
    expect(virtualList.scrollToIndex).not.toHaveBeenCalled();
    render(true, [{ ...row, key: 'first', selected: false }, row]);
    flush();
    expect(virtualList.scrollToIndex).toHaveBeenLastCalledWith({ index: 2, viewPosition: 0.5, animated: false });
    render(true, [{ ...row, key: 'first', selected: false }, { ...row }]);
    flush();
    expect(virtualList.scrollToIndex).toHaveBeenCalledTimes(1);
    render(false, [row]);
    flush();
    render(true, [row]);
    flush();
    expect(virtualList.scrollToIndex).toHaveBeenCalledTimes(2);
  } finally { vi.unstubAllGlobals(); }
});

it('passes the first selected row target to the iOS form after late data', () => {
  const row = { key: 'same-model', selected: true, entry: { displayName: 'Selected', capabilities: {} }, config: { agent: 'codex' }, providerMark: {} };
  const filler = Array.from({ length: 4 }, (_, index) => ({ ...row, key: `filler-${index}`, selected: false }));
  const render = (groups: any[]) => act(() => root.render(createElement(IosModelPickerView, {
    visible: true, testID: 'picker', groups, filters: [], query: '',
  } as any)));
  const target = () => host.querySelector('[data-testid="picker.list"]')?.getAttribute('data-initial-scroll');
  render([]);
  expect(host.querySelector('[data-initial-scroll]')).toBeNull();
  render([{ key: 'favorites', title: 'Favorites', rows: [...filler, row] }, { key: 'provider', title: 'Provider', rows: [row] }]);
  expect(target()).toBe('favorites:same-model');
  render([{ key: 'favorites', title: 'Favorites', rows: [row] }, { key: 'provider', title: 'Provider', rows: [row] }]);
  expect(target() ?? null).toBeNull();
});

function mountUnmeasuredModelTarget() {
  vi.useFakeTimers();
  let measured = false;
  let landedIndex: number | null = null;
  const rows = Array.from({ length: 40 }, (_, index) => ({
    key: `model-${index}`, selected: index === 39,
    entry: { displayName: `Model ${index}`, capabilities: {} }, config: { agent: 'codex' },
  }));
  const props = {
    visible: true, groups: [{ key: 'provider', title: 'Provider', rows }],
    filters: [], query: '', filter: 'all', onQuery: vi.fn(),
  };
  const render = (visible = true) => act(() => root.render(createElement(UnifiedModelPickerView, { ...props, visible } as any)));
  virtualList.scrollToIndex.mockImplementation(({ index }) => {
    if (measured) landedIndex = index;
    else virtualList.props.onScrollToIndexFailed({ index, averageItemLength: 60, highestMeasuredFrameIndex: 7 });
  });
  render();
  const tick = (ms: number) => act(() => vi.advanceTimersByTime(ms));
  tick(20);
  return {
    render, tick, onQuery: props.onQuery,
    measure: () => { measured = true; },
    landed: () => landedIndex,
    cleanup: () => { act(() => root.render(null)); vi.useRealTimers(); },
  };
}

it.each(['timer', 'content-size'] as const)('reaches the initially unmeasured selected row after %s recovery', trigger => {
  const picker = mountUnmeasuredModelTarget();
  try {
    expect(picker.landed()).toBeNull();
    expect(virtualList.scrollToOffset).toHaveBeenLastCalledWith({ offset: 2400, animated: false });
    picker.measure();
    if (trigger === 'timer') picker.tick(50);
    else act(() => virtualList.props.onContentSizeChange(400, 3000));
    expect(picker.landed()).toBe(40);
    const attempts = virtualList.scrollToIndex.mock.calls.length;
    picker.tick(1000);
    act(() => virtualList.props.onContentSizeChange(400, 3100));
    expect(virtualList.scrollToIndex).toHaveBeenCalledTimes(attempts);
  } finally { picker.cleanup(); }
});

it('stops compensation after five failed recovery attempts', () => {
  const picker = mountUnmeasuredModelTarget();
  try {
    picker.tick(1000);
    expect(virtualList.scrollToIndex).toHaveBeenCalledTimes(6);
    expect(picker.landed()).toBeNull();
    const offsets = virtualList.scrollToOffset.mock.calls.length;
    picker.measure();
    act(() => virtualList.props.onContentSizeChange(400, 3000));
    picker.tick(1000);
    expect(virtualList.scrollToIndex).toHaveBeenCalledTimes(6);
    expect(virtualList.scrollToOffset).toHaveBeenCalledTimes(offsets);
    expect(picker.landed()).toBeNull();
  } finally { picker.cleanup(); }
});

it.each(['drag', 'search', 'close'] as const)('keeps pending compensation cancelled after %s', cancel => {
  const picker = mountUnmeasuredModelTarget();
  try {
    if (cancel === 'drag') act(() => virtualList.props.onScrollBeginDrag());
    else if (cancel === 'search') act(() => {
      const search = host.querySelector('input[aria-label="Model search"]') as HTMLInputElement;
      search.value = 'another';
      search.dispatchEvent(new Event('input', { bubbles: true }));
    });
    else picker.render(false);
    if (cancel === 'search') expect(picker.onQuery).toHaveBeenCalledWith('another');
    picker.measure();
    const attempts = virtualList.scrollToIndex.mock.calls.length;
    const offsets = virtualList.scrollToOffset.mock.calls.length;
    act(() => virtualList.props.onContentSizeChange(400, 3000));
    picker.tick(1000);
    expect(virtualList.scrollToIndex).toHaveBeenCalledTimes(attempts);
    expect(virtualList.scrollToOffset).toHaveBeenCalledTimes(offsets);
    expect(picker.landed()).toBeNull();
  } finally { picker.cleanup(); }
});

it.each([['Android', UnifiedModelPickerView], ['iOS', IosModelPickerView]] as const)(
  'lists the host computer\'s model groups above the models on %s', async (_platform, Component) => {
    const onSelect = vi.fn();
    await act(async () => root.render(createElement(Component, {
      visible: true, testID: 'picker', query: '', filter: 'all', groups: [], filters: [],
      modelGroups: { title: 'Model groups', rows: [{ id: 'night', title: 'Night', subtitle: '2 sources · In order', selected: true }], onSelect },
    } as any)));
    expect(host.textContent).toContain('Model groups');
    expect(host.textContent).toContain('2 sources · In order');
    expect(host.textContent).not.toContain('models.picker.noResults');
    const row = host.querySelector('[data-testid="picker.modelGroup.night"]')
      ?? [...host.querySelectorAll('button')].find(node => node.textContent?.includes('Night'));
    await act(async () => (row as HTMLElement).click());
    expect(onSelect).toHaveBeenCalledWith('night');
  },
);

it.each([['Android', UnifiedModelPickerView], ['iOS', IosModelPickerView]] as const)(
  'renders trailing quick effort control on selected custom route row on %s', async (_platform, Component) => {
    const onEffortChange = vi.fn();
    await act(async () => root.render(createElement(Component, {
      visible: true, testID: 'picker', query: '', filter: 'model-groups', groups: [], filters: [],
      modelGroups: {
        rows: [{ id: 'expert', title: 'Expert', subtitle: '2 sources · Auto', selected: true }],
        onSelect: vi.fn(),
        quickEffort: {
          efforts: ['low', 'medium', 'high', 'xhigh'],
          effort: 'high',
          effortLabel: 'High',
          recommendedEffort: 'xhigh',
          hint: 'Only adjusts this task',
          onChange: onEffortChange,
        },
      },
    } as any)));
    expect(host.querySelector('[data-testid="picker.modelGroup.expert.quick"]')).toBeTruthy();
    expect(host.textContent).toContain('High');
  },
);

it.each([['Android', UnifiedModelPickerView], ['iOS', IosModelPickerView]] as const)(
  'shows the route default and a follow-route option for mixed per-source custom routes on %s', async (platform, Component) => {
    const onEffortChange = vi.fn();
    const onFollow = vi.fn();
    await act(async () => root.render(createElement(Component, {
      visible: true, testID: 'picker', query: '', filter: 'model-groups', groups: [], filters: [],
      modelGroups: {
        rows: [{ id: 'expert', title: 'Expert', subtitle: '2 sources · Auto', selected: true }],
        onSelect: vi.fn(),
        quickEffort: {
          efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          effort: '',
          effortLabel: 'High',
          recommendedEffort: 'high',
          customOption: { label: 'Follow route', onSelect: onFollow },
          hint: 'This task only',
          onChange: onEffortChange,
        },
      },
    } as any)));
    expect(host.querySelector('[data-testid="picker.modelGroup.expert.quick"]')?.textContent).toContain('High');
    expect(host.textContent).not.toContain('Custom');
    if (platform === 'Android') {
      const menu = nativeMenus.byId.get('picker.modelGroup.expert.quickMenu')!;
      const levels = menu.actions[0].subactions;
      expect(levels[0]).toMatchObject({ id: '__custom__', title: 'Follow route', state: 'on' });
      expect(levels.filter((item: any) => item.state === 'on')).toHaveLength(1);
    }
  },
);

it.each([['Android', UnifiedModelPickerView], ['iOS', IosModelPickerView]] as const)(
  'puts a route-default effort chip on unselected custom routes on %s', async (platform, Component) => {
    const onPick = vi.fn();
    const onSelect = vi.fn();
    const rows = [
      { id: 'daily', title: 'Daily', subtitle: '2 sources · In order', selected: false, effort: 'medium', effortLabel: 'Medium' },
      {
        id: 'mixed', title: 'Mixed', subtitle: '2 sources · Auto', selected: false,
        effort: 'high', effortLabel: 'High', followRouteLabel: 'Follow route',
      },
    ];
    await act(async () => root.render(createElement(Component, {
      visible: true, testID: 'picker', query: '', filter: 'model-groups', groups: [], filters: [],
      modelGroups: {
        rows,
        onSelect,
        onToggleFavorite: vi.fn(),
        rowEffort: { efforts: ['low', 'medium', 'high', 'xhigh', 'max'], hint: 'This task only', onPick },
      },
    } as any)));
    expect(host.querySelector('[data-testid="picker.modelGroup.daily.quick"]')?.textContent).toContain('Medium');
    expect(host.querySelector('[data-testid="picker.modelGroup.mixed.quick"]')?.textContent).toContain('High');
    expect(host.querySelector('[data-testid="picker.modelGroup.daily.favorite"]')).toBeNull();
    if (platform === 'Android') {
      const daily = nativeMenus.byId.get('picker.modelGroup.daily.quickMenu')!;
      expect(daily.actions[0].title).toContain('This task only');
      const levels = daily.actions[0].subactions;
      expect(levels.map((item: any) => item.id)).toEqual(['low', 'medium', 'high', 'xhigh', 'max']);
      expect(levels.find((item: any) => item.id === 'medium')).toMatchObject({ state: 'on', subtitle: expect.any(String) });
      await act(async () => daily.onAction('xhigh'));
      expect(onPick).toHaveBeenLastCalledWith('daily', 'xhigh');
      const mixed = nativeMenus.byId.get('picker.modelGroup.mixed.quickMenu')!;
      expect(mixed.actions[0].subactions[0]).toMatchObject({ id: '__custom__', title: 'Follow route', state: 'on' });
      await act(async () => mixed.onAction('__custom__'));
      expect(onPick).toHaveBeenLastCalledWith('mixed', null);
      await act(async () => mixed.onAction('high'));
      expect(onPick).toHaveBeenLastCalledWith('mixed', 'high');
      expect(onSelect).not.toHaveBeenCalled();
    }
    await act(async () => root.render(createElement(Component, {
      visible: true, testID: 'picker', query: '', filter: 'model-groups', groups: [], filters: [],
      modelGroups: { rows, onSelect, onToggleFavorite: vi.fn() },
    } as any)));
    expect(host.querySelector('[data-testid="picker.modelGroup.daily.quick"]')).toBeNull();
    expect(host.querySelector('[data-testid="picker.modelGroup.daily.favorite"]')).toBeTruthy();
  },
);

it.each([['Android', UnifiedModelPickerView], ['iOS', IosModelPickerView]] as const)(
  'shows the unavailable model groups section on %s', async (_platform, Component) => {
    await act(async () => root.render(createElement(Component, {
      visible: true, testID: 'picker', query: '', filter: 'all', groups: [], filters: [],
      modelGroups: { title: 'Model groups', rows: [], unsupportedNotice: 'Not supported', onSelect: vi.fn() },
    } as any)));
    expect(host.textContent).toContain('Model groups');
    expect(host.textContent).toContain('Not supported');
  },
);

it.each([['Android', UnifiedModelPickerView], ['iOS', IosModelPickerView]] as const)(
  'renders separate Gemini and Claude & GPT quota in header and model rows for Antigravity on %s', async (_platform, Component) => {
    await act(async () => root.render(createElement(Component, {
      visible: true,
      testID: 'picker',
      title: 'Models',
      query: '',
      filter: 'all',
      filters: [{ id: 'all', label: 'All' }],
      groups: [],
      pluginEngines: {
        onSelect: vi.fn(),
        groups: [
          {
            key: 'plugin-engine:acp-plugin:agy:agy',
            providerId: 'acp-plugin:agy:agy',
            title: 'Antigravity',
            quota: {
              summary: 'Gemini 57% · Claude & GPT 24%',
              level: 'warn',
              accessibilityLabel: 'Gemini · 57% · 1h · Claude & GPT · 24% · 4d',
              isMultiGroup: true,
              groups: [
                {
                  id: 'label:gemini models',
                  label: 'Gemini',
                  remaining: 57,
                  level: 'normal',
                  reset: '1h',
                  summary: '57% · 1h',
                  accessibilityLabel: 'Gemini · 57% · 1h',
                },
                {
                  id: 'label:claude and gpt models',
                  label: 'Claude & GPT',
                  remaining: 24,
                  level: 'warn',
                  reset: '4d',
                  summary: '24% · 4d',
                  accessibilityLabel: 'Claude & GPT · 24% · 4d',
                },
              ],
            },
            rows: [
              {
                key: 'acp-plugin:agy:agy#gemini-4-neon',
                providerId: 'acp-plugin:agy:agy',
                modelId: 'gemini-4-neon',
                title: 'Gemini 4 Neon',
                quotaLabel: '1h · 57%',
                effort: null,
                efforts: [],
                effortLabel: '',
                selected: false,
                disabled: false,
              },
              {
                key: 'acp-plugin:agy:agy#claude-sonnet-5-5',
                providerId: 'acp-plugin:agy:agy',
                modelId: 'claude-sonnet-5-5',
                title: 'Claude Sonnet 5.5',
                quotaLabel: '4d · 24%',
                effort: null,
                efforts: [],
                effortLabel: '',
                selected: false,
                disabled: false,
              },
            ],
          },
          {
            key: 'plugin-engine:acp-plugin:dsh:dsh',
            providerId: 'acp-plugin:dsh:dsh',
            title: 'DeepSeek Harness',
            quota: {
              summary: '64% · 2h',
              level: 'normal',
              accessibilityLabel: 'Weekly · 64% · 2h',
              remaining: 64,
              groups: [
                {
                  id: 'default',
                  label: 'Weekly',
                  remaining: 64,
                  level: 'normal',
                  reset: '2h',
                  summary: '64% · 2h',
                  accessibilityLabel: 'Weekly · 64% · 2h',
                },
              ],
            },
            rows: [
              {
                key: 'acp-plugin:dsh:dsh#v4',
                providerId: 'acp-plugin:dsh:dsh',
                modelId: 'v4',
                title: 'DeepSeek V4',
                effort: null,
                efforts: [],
                effortLabel: '',
                selected: false,
                disabled: false,
              },
            ],
          },
        ],
      },
    } as any)));

    expect([...host.querySelectorAll('[data-quota]')].map(node => node.getAttribute('data-quota'))).toEqual(_platform === 'Android' ? ['64'] : []);
    expect(host.textContent).toContain('Gemini');
    expect(host.textContent).toContain('57%');
    expect(host.textContent).toContain('Claude & GPT');
    expect(host.textContent).toContain('24%');
    expect(host.textContent).toContain('1h · 57%');
    expect(host.textContent).toContain('4d · 24%');
    expect(host.textContent).toContain('64%');
  },
);

it.each([['Android', UnifiedModelPickerView], ['iOS', IosModelPickerView]] as const)(
  'renders plugin engine favorites and pluginEngineOptions page on %s', async (_platform, Component) => {
    const onSelect = vi.fn();
    const onOptions = vi.fn();
    const onFavorite = vi.fn();
    const favRow = {
      key: 'fav-1',
      providerId: 'acp-plugin:dsh:dsh',
      modelId: 'pro',
      title: 'Pro',
      subtitle: 'DeepSeek Harness',
      engineName: 'DeepSeek Harness',
      effort: 'max' as const,
      efforts: ['low', 'high', 'max'] as ('low' | 'high' | 'max')[],
      effortLabel: 'Max',
      selected: false,
      disabled: false,
      favorite: { uid: 'fav-1', providerId: 'acp-plugin:dsh:dsh', modelId: 'pro', agent: 'claude-code' as const, effort: 'max', fast: false },
    };
    await act(async () => root.render(createElement(Component, {
      visible: true, testID: 'picker', query: '', filter: 'favorites', filters: [],
      groups: [{ key: 'favorites', title: 'Favorites', rows: [], items: [{ kind: 'pluginEngine', row: favRow }] }],
      pluginEngines: { groups: [], onSelect, onOptions },
    } as any)));
    expect(host.textContent).toContain('Favorites');
    expect(host.textContent).toContain('Pro');
    expect(host.textContent).toContain('DeepSeek Harness');
    const rowEl = host.querySelector('[data-testid="picker.pluginEngine.fav-1"]')
      ?? [...host.querySelectorAll('button')].find((node) => node.textContent?.includes('Pro'));
    await act(async () => (rowEl as HTMLElement).click());
    expect(onSelect).toHaveBeenCalledWith(favRow);

    await act(async () => root.render(createElement(Component, {
      visible: true, testID: 'picker', query: '', filter: 'all', filters: [], groups: [],
      pluginEngineOptions: {
        row: favRow,
        context: 'DeepSeek Harness',
        effort: 'max',
        efforts: ['low', 'high', 'max'],
        onChangeEffort: vi.fn(),
        favoritesDisabled: false,
        isFavorite: false,
        configurationSummary: 'DeepSeek Harness · Max',
        editingFavorite: false,
        onFavorite,
      },
    } as any)));
    const favBtn = host.querySelector('[data-testid="picker.favorite"]')
      ?? [...host.querySelectorAll('button')].find((node) => node.textContent?.includes('models.unified.favoriteConfiguration'));
    expect(favBtn).toBeTruthy();
    await act(async () => (favBtn as HTMLElement).click());
    expect(onFavorite).toHaveBeenCalledOnce();
  },
);

it.each([['Android', UnifiedModelPickerView], ['iOS', IosModelPickerView]] as const)(
  'prefixes section quota with sourceName on non-provider headers on %s', async (_platform, Component) => {
    const row = {
      key: 'opus',
      entry: { displayName: 'Opus 4.7', capabilities: { codex: { efforts: [] } } },
      config: { agent: 'codex' },
      subtitle: 'Anthropic',
      providerMark: {},
    };
    await act(async () => root.render(createElement(Component, {
      visible: true,
      testID: 'picker',
      title: 'Models',
      query: '',
      filter: 'all',
      filters: [{ id: 'all', label: 'All' }],
      groups: [
        {
          key: 'recommended',
          title: '推荐',
          quota: { remaining: 41, summary: '41%', level: 'normal', sourceName: 'Anthropic' },
          rows: [row],
        },
        {
          key: 'openai',
          title: 'OpenAI',
          quota: { remaining: 82, summary: '82%', level: 'normal' },
          rows: [{ ...row, key: 'gpt', entry: { displayName: 'GPT-5.4', capabilities: { codex: { efforts: [] } } }, subtitle: 'OpenAI' }],
        },
      ],
    } as any)));
    const recBtn = host.querySelector('[data-testid="picker.group.recommended.quota"]')
      ?? [...host.querySelectorAll('button')].find((node) => node.getAttribute('aria-label')?.includes('Anthropic · 41%'));
    expect(recBtn?.textContent).toContain('Anthropic');
    expect(recBtn?.textContent).toContain('41%');
    expect(recBtn?.getAttribute('aria-label')).toContain('Anthropic · 41%');
    const openaiBtn = host.querySelector('[data-testid="picker.group.openai.quota"]')
      ?? [...host.querySelectorAll('button')].find((node) => node.getAttribute('aria-label') === '82%');
    expect(openaiBtn?.textContent).toContain('82%');
    expect(openaiBtn?.textContent).not.toContain('OpenAI');
  },
);

it.each([['Android', UnifiedModelPickerView], ['iOS', IosModelPickerView]] as const)(
  'renders fallbackOption, warningNotice, catalogDeviceLabel, custom route favorite toggle, and host-routed harnesses on %s',
  async (_platform, Component) => {
    const onFallback = vi.fn();
    const onToggleRouteFav = vi.fn();
    const onSelectHarness = vi.fn();
    const baseRow = {
      key: 'opus',
      entry: { displayName: 'Opus 4.7', capabilities: { codex: { wireModelId: 'opus', efforts: ['medium'] } } },
      config: { agent: 'codex', providerId: 'anthropic', modelId: 'opus', effort: 'medium', fast: false },
      subtitle: 'Anthropic',
      providerMark: {},
    };
    await act(async () => root.render(createElement(Component, {
      visible: true,
      testID: 'picker',
      title: 'Models',
      query: '',
      filter: 'all',
      filters: [{ id: 'all', label: 'All' }],
      fallbackOption: { title: 'Follow default', subtitle: 'Now GPT-5.5', selected: false, onSelect: onFallback },
      warningNotice: 'Saved source unavailable',
      catalogDeviceLabel: 'Studio Mac',
      groups: [{ key: 'anthropic', title: 'Anthropic', rows: [baseRow] }],
      modelGroups: {
        title: 'Smart Routes',
        rows: [{
          id: 'route-daily',
          title: 'Daily Mix',
          subtitle: 'OpenAI',
          selected: false,
          favorited: false,
        }],
        onSelect: vi.fn(),
        onToggleFavorite: onToggleRouteFav,
      },
    } as any)));
    expect(host.textContent).toContain('Saved source unavailable');
    expect(host.textContent).toContain('Follow default');
    expect(host.textContent).toContain('models.unified.catalogDevice');
    const fallbackBtn = host.querySelector<HTMLElement>('[data-testid="picker.fallbackOption"]');
    expect(fallbackBtn).toBeTruthy();
    await act(async () => fallbackBtn!.click());
    expect(onFallback).toHaveBeenCalledOnce();

    const starBtn = host.querySelector<HTMLElement>('[data-testid="picker.modelGroup.route-daily.favorite"]');
    expect(starBtn).toBeTruthy();
    await act(async () => starBtn!.click());
    expect(onToggleRouteFav).toHaveBeenCalledWith('route-daily');

    await act(async () => root.render(createElement(Component, {
      visible: true,
      testID: 'picker',
      title: 'Models',
      query: '',
      filter: 'all',
      filters: [{ id: 'all', label: 'All' }],
      groups: [{ key: 'anthropic', title: 'Anthropic', rows: [baseRow] }],
      options: {
        row: baseRow,
        context: 'Anthropic · 200k',
        agents: ['codex'],
        hostRoutedHarnesses: [{
          key: 'ohmy:harness',
          providerId: 'acp-plugin:ohmy:harness@anthropic',
          name: 'OhMy Harness',
          selected: false,
          onSelect: onSelectHarness,
        }],
        fastCapable: false,
        isFavorite: false,
        canReset: false,
        onChange: vi.fn(),
        onFavorite: vi.fn(),
        onReset: vi.fn(),
      },
    } as any)));
    const harnessRow = host.querySelector<HTMLElement>('[data-testid="picker.harness"]');
    expect(harnessRow).toBeTruthy();
    await act(async () => harnessRow!.click());
    const pluginHarnessBtn = host.querySelector<HTMLElement>('[data-testid="picker.harness.plugin.ohmy:harness"]');
    expect(pluginHarnessBtn).toBeTruthy();
    await act(async () => pluginHarnessBtn!.click());
    expect(onSelectHarness).toHaveBeenCalledOnce();
  },
);

it('renders Android 3-tier speed in its own group with selected state, gates resetScopeHint on canReset, and keeps subTabs in detail view', async () => {
  const row = {
    key: 'gpt',
    entry: {
      displayName: 'GPT-5.4',
      capabilities: {
        codex: { wireModelId: 'gpt-5.4', efforts: ['medium', 'high'], supportsFastMode: true, supportsUltrafastMode: true },
      },
    },
    config: { agent: 'codex', providerId: 'openai', modelId: 'gpt-5.4', effort: 'medium', fast: 'ultrafast' as const },
    subtitle: 'OpenAI',
    providerMark: {},
  };
  const baseProps = {
    visible: true,
    testID: 'picker',
    title: 'Models',
    query: '',
    filter: 'all',
    filters: [{ id: 'all', label: 'All' }],
    subTabs: { label: 'All', tabs: [{ key: 'all', label: 'All', symbol: 'all' }], active: 'all', onSelect: vi.fn() },
    groups: [{ key: 'openai', title: 'OpenAI', rows: [row] }],
    onClose: vi.fn(),
    onQuery: vi.fn(),
    onFilter: vi.fn(),
    onBack: vi.fn(),
  };
  await act(async () => root.render(createElement(UnifiedModelPickerView, {
    ...baseProps,
    options: {
      row, agents: ['codex'], fastCapable: true, isFavorite: false, canReset: false,
      onChange: vi.fn(), onFavorite: vi.fn(), onReset: vi.fn(),
    },
  } as any)));
  expect(host.textContent).toContain('models.options.speed.label');
  expect(host.querySelector('[data-testid="picker.speed.ultrafast"]')).not.toBeNull();
  expect(host.textContent).not.toContain('models.unified.resetScopeHint');
  expect(host.querySelector('[data-testid="picker.subTabs"]')).not.toBeNull();

  await act(async () => root.render(createElement(UnifiedModelPickerView, {
    ...baseProps,
    options: {
      row, agents: ['codex'], fastCapable: true, isFavorite: false, canReset: true,
      onChange: vi.fn(), onFavorite: vi.fn(), onReset: vi.fn(),
    },
  } as any)));
  expect(host.textContent).toContain('models.unified.resetScopeHint');
});

it('does not exhaust Android initial scroll retries on premature content-size changes below the target offset', () => {
  const picker = mountUnmeasuredModelTarget();
  try {
    expect(virtualList.scrollToIndex).toHaveBeenCalledTimes(1);
    for (const h of [400, 800, 1200, 1600, 2000]) {
      act(() => virtualList.props.onContentSizeChange(400, h));
    }
    expect(virtualList.scrollToIndex).toHaveBeenCalledTimes(1);
    picker.measure();
    act(() => virtualList.props.onContentSizeChange(400, 2600));
    expect(picker.landed()).toBe(40);
  } finally {
    picker.cleanup();
  }
});

it('traverses otherModels in iOS initialScrollTargetId, dismisses the keyboard on open, detail and close, and binds sourceRail scrollPosition', async () => {
  const { Keyboard } = await import('react-native');
  (Keyboard.dismiss as any).mockClear();
  const makeRow = (i: number, selected = false) => ({
    key: `m-${i}`, selected,
    entry: { displayName: `Model ${i}`, capabilities: { codex: { wireModelId: `m-${i}`, efforts: [] } } },
    config: { agent: 'codex', providerId: 'openai', modelId: `m-${i}`, effort: '', fast: false },
    subtitle: 'OpenAI', providerMark: {},
  });
  const baseProps = {
    visible: true,
    testID: 'picker',
    title: 'Models',
    query: '',
    filter: 'openai',
    filters: [{ id: 'all', label: 'All' }, { id: 'openai', label: 'OpenAI' }],
    groups: [{ key: 'openai', title: 'OpenAI', rows: [makeRow(0), makeRow(1), makeRow(2), makeRow(3)] }],
    otherModels: {
      count: 1,
      expanded: true,
      onToggle: vi.fn(),
      groups: [{ key: 'other', title: 'Other', rows: [makeRow(4, true)] }],
    },
    onClose: vi.fn(),
    onQuery: vi.fn(),
    onFilter: vi.fn(),
  };
  await act(async () => root.render(createElement(IosModelPickerView, baseProps as any)));
  expect(host.querySelector('[data-testid="picker.list"]')?.getAttribute('data-initial-scroll')).toBe('other:m-4');
  expect(host.innerHTML).toContain('scrollPosition');
  expect(host.innerHTML).toContain('scrollTargetLayout');
  expect(Keyboard.dismiss).toHaveBeenCalledTimes(1);

  await act(async () => root.render(createElement(IosModelPickerView, {
    ...baseProps,
    options: {
      row: makeRow(4, true), agents: ['codex'], fastCapable: false, isFavorite: false, canReset: false,
      onChange: vi.fn(), onFavorite: vi.fn(), onReset: vi.fn(),
    },
    onBack: vi.fn(),
  } as any)));
  expect(Keyboard.dismiss).toHaveBeenCalledTimes(2);

  await act(async () => root.render(createElement(IosModelPickerView, {
    ...baseProps,
    visible: false,
  } as any)));
  expect(Keyboard.dismiss).toHaveBeenCalledTimes(3);
});

it('puts the keyboard away when the iOS picker opens, so it cannot cover a row menu, and keeps it while searching', async () => {
  const { Keyboard } = await import('react-native');
  (Keyboard.dismiss as any).mockClear();
  const show = (patch: { visible: boolean; query?: string }) => act(async () => root.render(createElement(IosModelPickerView, {
    testID: 'picker',
    title: 'Models',
    query: '',
    filter: 'all',
    filters: [{ id: 'all', label: 'All' }],
    groups: [],
    onClose: vi.fn(),
    onQuery: vi.fn(),
    onFilter: vi.fn(),
    ...patch,
  } as any)));
  await show({ visible: false });
  expect(Keyboard.dismiss).not.toHaveBeenCalled();
  await show({ visible: true });
  expect(Keyboard.dismiss).toHaveBeenCalledTimes(1);
  await show({ visible: true, query: 'gpt' });
  expect(Keyboard.dismiss).toHaveBeenCalledTimes(1);
});

it('does not dismiss the keyboard when iOS picker mounts hidden', async () => {
  const { Keyboard } = await import('react-native');
  (Keyboard.dismiss as any).mockClear();
  const hiddenProps = {
    visible: false,
    testID: 'worker-picker',
    title: 'Models',
    query: '',
    filter: 'all',
    filters: [{ id: 'all', label: 'All' }],
    groups: [],
    onClose: vi.fn(),
    onQuery: vi.fn(),
    onFilter: vi.fn(),
  };
  await act(async () => root.render(createElement(IosModelPickerView, hiddenProps as any)));
  expect(Keyboard.dismiss).not.toHaveBeenCalled();

  await act(async () => root.render(createElement(IosModelPickerView, {
    ...hiddenProps,
    options: {
      row: {
        key: 'm-0', selected: true,
        entry: { displayName: 'Model 0', capabilities: { codex: { wireModelId: 'm-0', efforts: [] } } },
        config: { agent: 'codex', providerId: 'openai', modelId: 'm-0', effort: '', fast: false },
        subtitle: 'OpenAI', providerMark: {},
      },
      agents: ['codex'], fastCapable: false, isFavorite: false, canReset: false,
      onChange: vi.fn(), onFavorite: vi.fn(), onReset: vi.fn(),
    },
  } as any)));
  expect(Keyboard.dismiss).not.toHaveBeenCalled();
});

it('suppresses iOS initialScrollTargetId while hidden, searching, pending, or after filter resets', async () => {
  const makeRow = (i: number, selected = false) => ({
    key: `m-${i}`, selected,
    entry: { displayName: `Model ${i}`, capabilities: { codex: { wireModelId: `m-${i}`, efforts: [] } } },
    config: { agent: 'codex', providerId: 'openai', modelId: `m-${i}`, effort: '', fast: false },
    subtitle: 'OpenAI', providerMark: {},
  });
  const baseProps = {
    visible: true,
    testID: 'picker',
    title: 'Models',
    query: '',
    queryPending: false,
    filter: 'openai',
    filters: [{ id: 'all', label: 'All' }, { id: 'openai', label: 'OpenAI' }],
    groups: [{ key: 'openai', title: 'OpenAI', rows: [makeRow(0), makeRow(1), makeRow(2), makeRow(3), makeRow(4, true)] }],
    onClose: vi.fn(),
    onQuery: vi.fn(),
    onFilter: vi.fn(),
  };
  const target = () => host.querySelector('[data-testid="picker.list"]')?.getAttribute('data-initial-scroll') ?? null;

  await act(async () => root.render(createElement(IosModelPickerView, { ...baseProps, visible: false } as any)));
  expect(target()).toBeNull();

  await act(async () => root.render(createElement(IosModelPickerView, baseProps as any)));
  expect(target()).toBe('openai:m-4');

  await act(async () => root.render(createElement(IosModelPickerView, { ...baseProps, query: 'model' } as any)));
  expect(target()).toBeNull();

  await act(async () => root.render(createElement(IosModelPickerView, { ...baseProps, queryPending: true } as any)));
  expect(target()).toBeNull();

  await act(async () => root.render(createElement(IosModelPickerView, { ...baseProps, filter: 'all' } as any)));
  expect(target()).toBeNull();
});

it.each([['Android', UnifiedModelPickerView], ['iOS', IosModelPickerView]] as const)(
  'renders all 5 OpenCode provider pool labels and percentages on %s',
  async (_platform, Component) => {
    const groups = [
      { id: 'label:opencode go', label: 'OpenCode Go', remaining: 82, level: 'normal' as const, summary: '82% · 1h', accessibilityLabel: 'OpenCode Go · 82%' },
      { id: 'label:kimi', label: 'Kimi', remaining: 60, level: 'normal' as const, summary: '60% · 1h', accessibilityLabel: 'Kimi · 60%' },
      { id: 'label:zhipu glm', label: 'Zhipu GLM', remaining: 35, level: 'normal' as const, summary: '35% · 1h', accessibilityLabel: 'Zhipu GLM · 35%' },
      { id: 'label:minimax', label: 'MiniMax', remaining: 48, level: 'normal' as const, summary: '48% · 1h', accessibilityLabel: 'MiniMax · 48%' },
      { id: 'label:copilot', label: 'Copilot', remaining: 0, level: 'crit' as const, summary: '0% · 2h', accessibilityLabel: 'Copilot · 0%' },
    ];
    await act(async () => root.render(createElement(Component, {
      visible: true,
      testID: 'picker',
      title: 'Models',
      query: '',
      filter: 'all',
      filters: [],
      groups: [],
      onClose: vi.fn(),
      onQuery: vi.fn(),
      onFilter: vi.fn(),
      pluginEngines: {
        onSelect: vi.fn(),
        groups: [{
          key: 'plugin-engine:opencode-provider:opencode',
          providerId: 'acp-plugin:opencode-provider:opencode',
          title: 'OpenCode Provider',
          quota: {
            summary: 'OpenCode Go 82% · Kimi 60% · Zhipu GLM 35% · MiniMax 48% · Copilot 0%',
            level: 'warn',
            accessibilityLabel: groups.map((g) => g.accessibilityLabel).join(' · '),
            isMultiGroup: true,
            groups,
          },
          rows: [{
            key: 'acp-plugin:opencode-provider:opencode#glm-5',
            providerId: 'acp-plugin:opencode-provider:opencode',
            modelId: 'glm-5',
            title: 'Zhipu GLM / GLM-5',
            effort: null,
            efforts: [],
            effortLabel: '',
            selected: true,
            disabled: false,
          }],
        }],
      },
    } as any)));

    for (const pool of groups) {
      expect(host.textContent).toContain(pool.label);
      expect(host.textContent).toContain(`${pool.remaining}%`);
    }
  },
);
