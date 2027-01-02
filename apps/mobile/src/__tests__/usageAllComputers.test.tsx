// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type {
  MobileUsageWidgetSnapshot as Snapshot,
  MobileUsageWidgetSource as Source,
} from '@cindy/maker-shared/device-link-contract';
import { buildAllComputersUsageView } from '@/widgets/allComputersUsage';
import type { UsageWidgetStore } from '@/widgets/usageWidgetSync';

const auth = vi.hoisted(() => ({
  initialized: true,
  isAuthenticated: true,
  accountGeneration: 1,
  user: { id: 'user-a', membershipKind: 'personal' },
}));
vi.mock('@/recap/RecapTicket', () => ({ RecapTicket: () => null }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => auth }));

const deviceLink = vi.hoisted(() => ({
  invoke: vi.fn(),
  readDeviceList: vi.fn(async () => ({ devices: [] })),
  status: 'online' as 'online' | 'offline',
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => deviceLink }));

const storeMock = vi.hoisted(() => ({
  current: null as UsageWidgetStore | null,
  listeners: new Set<() => void>(),
  refresh: vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true),
}));
vi.mock('@/widgets/usageWidgetSync', () => ({
  usageWidgetsSupported: false,
  readUsageWidgetStore: () => storeMock.current,
  subscribeUsageWidgetStore: (listener: () => void) => {
    storeMock.listeners.add(listener);
    return () => { storeMock.listeners.delete(listener); };
  },
  usageWidgetStoreForAccount: (store: UsageWidgetStore | null, userId?: string) =>
    userId && store?.accountId === userId ? store : null,
  automaticUsageState: (store: UsageWidgetStore | null, userId?: string) => {
    if (!userId || store?.accountId !== userId || !store.autoDeviceId) return null;
    return store.states[store.autoDeviceId] ?? null;
  },
  refreshUsageWidgets: (...args: unknown[]) => storeMock.refresh(...args),
}));

const navState = vi.hoisted(() => ({ focused: true }));
const appStateMock = vi.hoisted(() => ({
  currentState: 'active' as 'active' | 'background' | 'inactive',
  listeners: new Set<(state: 'active' | 'background' | 'inactive') => void>(),
  emit(next: 'active' | 'background' | 'inactive') {
    appStateMock.currentState = next;
    for (const listener of [...appStateMock.listeners]) listener(next);
  },
}));

vi.mock('expo-router', () => ({
  useRouter: () => ({ back: vi.fn(), canGoBack: () => true, replace: vi.fn() }),
  useIsFocused: () => navState.focused,
  Stack: { Toolbar: Object.assign(({ children }: { children?: ReactNode }) => children, { Button: () => null }) },
}));
vi.mock('react-native-safe-area-context', () => ({
  SafeAreaView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
}));
vi.mock('@/platform/chrome', () => ({
  SimpleStackHeader: ({ title }: { title: string }) => <header>{title}</header>,
  simpleScrollInsetProps: {},
  simpleScrollScreenSafeAreaEdges: () => ['top', 'bottom'],
}));
vi.mock('@/platform/chrome/AnchoredPullDownMenu', () => ({ AnchoredPullDownMenu: () => null }));
vi.mock('@/platform/chrome/NativePullDownMenu', async () => {
  const { useState, cloneElement } = await import('react');
  return {
    usesNativePullDownMenu: () => true,
    NativePullDownMenu: ({ actions, testID, onAction, children }: {
      actions: { id: string; title: string; state: string }[];
      testID: string;
      onAction(id: string): void;
      children: React.ReactElement<{ testID: string; onPress(): void }>;
    }) => {
      const [open, setOpen] = useState(false);
      return <>
        {cloneElement(children, { testID, onPress: () => setOpen(!open) })}
        {open && actions.map(action => <button key={action.id} data-testid={`usage.scope.${action.id}`}
          aria-selected={action.state === 'on'} onClick={() => { setOpen(false); onAction(action.id); }}>
          {action.title}
        </button>)}
      </>;
    },
  };
});
vi.mock('@/utils/backGuard', () => ({ goBackGuarded: vi.fn() }));
vi.mock('@/widgets/UsageWidgetGuide', () => ({ UsageWidgetGuide: () => null }));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowEmptyState: ({ title, copy, testID, children }: { title: string; copy: string; testID?: string; children?: ReactNode }) => (
    <div data-testid={testID}><strong>{title}</strong><p>{copy}</p>{children}</div>
  ),
  MainWindowActionButton: ({ action }: { action: { label: string; onPress?: () => void; testID?: string; disabled?: boolean; busy?: boolean } }) => (
    <button type="button" data-testid={action.testID} disabled={action.disabled || action.busy} onClick={action.onPress}>{action.label}</button>
  ),
  MainWindowOptionButton: ({
    label,
    selected,
    onPress,
    testID,
  }: {
    label: string;
    selected?: boolean;
    onPress?: () => void;
    testID?: string;
  }) => (
    <button
      type="button"
      data-testid={testID}
      aria-selected={selected ? 'true' : 'false'}
      onClick={onPress}
    >
      {label}
    </button>
  ),
}));
vi.mock('@/components/ErrorNotice', async () => {
  const { createElement } = await import('react');
  return {
    ErrorNotice: ({ message, actions, testID }: { message: string; actions?: ReactNode; testID?: string }) =>
      createElement('div', { role: 'alert', 'data-testid': testID }, createElement('span', {}, message), actions),
  };
});
vi.mock('@/session/MobileProviderMark', () => ({
  MobileProviderMark: ({ logoKind }: { logoKind?: string }) =>
    logoKind ? <u data-logo-kind={logoKind} /> : null,
}));
vi.mock('@/hooks/useReduceMotion', () => ({ getCachedReduceMotionEnabled: () => true }));
vi.mock('react-native-reanimated', () => ({
  default: { createAnimatedComponent: (component: unknown) => component },
  useSharedValue: (value: unknown) => ({ value }),
  useAnimatedProps: (props: () => unknown) => props(),
  withTiming: (value: unknown) => value,
  cancelAnimation: () => {},
  Easing: { linear: null },
}));
vi.mock('react-native-svg', () => ({
  default: ({ opacity, children }: { opacity?: number; children?: ReactNode }) => <i data-tube-opacity={opacity}>{children}</i>,
  G: ({ children }: { children?: ReactNode }) => children,
  Rect: ({ fill }: { fill?: string }) => <b data-liquid={fill} />,
  Path: () => null,
  Defs: () => null,
  ClipPath: () => null,
  LinearGradient: () => null,
  Stop: () => null,
}));
vi.mock('lucide-react-native', () => ({ ChevronRight: () => null, ChevronLeft: () => null, ChevronDown: () => null }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: { children?: ReactNode; testID?: string }) => <span data-testid={testID}>{children}</span>,
}));
vi.mock('react-native', () => ({
  AppState: {
    get currentState() { return appStateMock.currentState; },
    addEventListener: (_event: string, listener: (state: 'active' | 'background' | 'inactive') => void) => {
      appStateMock.listeners.add(listener);
      return { remove: () => { appStateMock.listeners.delete(listener); } };
    },
  },
  Platform: { OS: 'ios', Version: '18.0' },
  View: ({ children, testID, accessibilityLabel }: { children?: ReactNode; testID?: string; accessibilityLabel?: string }) => (
    <div data-testid={testID} aria-label={accessibilityLabel}>{children}</div>
  ),
  ScrollView: ({ children, testID }: { children?: ReactNode; testID?: string }) => (
    <div data-testid={testID}>{children}</div>
  ),
  RefreshControl: () => null,
  Pressable: ({ children, onPress, testID }: { children?: ReactNode; onPress?: () => void; testID?: string }) => (
    <button type="button" data-testid={testID} onClick={onPress}>{children}</button>
  ),
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
vi.mock('@/theme', () => ({
  useTheme: () => ({ colors: new Proxy({}, { get: (_, token) => String(token) }), mode: 'light' }),
  useThemedStyles: () => ({}),
}));

const { AllComputersUsageDashboard, UsageDashboard } = await import('@/widgets/UsageDashboard');
const { default: UsageScreen } = await import('../../app/usage');

function makeSource(patch: Partial<Source> & { id: string; name: string }): Source {
  return {
    kind: 'subscription',
    logo: null,
    monogram: patch.name[0]?.toUpperCase() ?? '?',
    value: '75',
    unit: '%',
    label: null,
    level: 'normal',
    fill: 0.75,
    reserve: false,
    emphasized: false,
    when: '',
    resetsAtMs: null,
    ...patch,
  };
}

function makeSnapshot(patch: Partial<Snapshot> = {}): Snapshot {
  return {
    version: 1,
    generatedAtMs: 1_700_000_000_000,
    updatedAtMs: 1_700_000_000_000,
    locale: 'en',
    moneySymbol: '$',
    sources: [],
    usage: {
      scope: 'all',
      days: ['2026-12-06'],
      daily: [{ money: [1, 0, 0], paid: 1, tokens: [10_000, 0, 0] }],
    },
    strings: { today: 'Today', updatedHours: 'Updated {{n}}h ago', updatedDays: 'Updated {{n}}d ago' },
    ...patch,
  };
}

function setMockStore(next: UsageWidgetStore | null) {
  storeMock.current = next;
  for (const listener of storeMock.listeners) listener();
}

describe('buildAllComputersUsageView & AllComputersUsageDashboard', () => {
  it('shows named provider balances for org users on one and multiple computers', () => {
    const snapshot = makeSnapshot({ providerBalances: [
      { providerId: 'ds', name: 'DeepSeek', currency: 'USD', totalBalance: '0', fetchedAtMs: Date.now() },
      { providerId: 'ds', name: 'DeepSeek', currency: 'CNY', totalBalance: '8.20', fetchedAtMs: Date.now() },
    ] });
    auth.user.membershipKind = 'org';
    try {
      const single = renderToStaticMarkup(<UsageDashboard snapshot={snapshot} />);
      expect(single).toContain('DeepSeek');
      expect(single).toContain('USD 0');
      expect(single).toContain('CNY 8.20');
      const all = renderToStaticMarkup(<AllComputersUsageDashboard store={{
        version: 2, accountId: 'user-a', autoDeviceId: 'mac',
        computers: [{ id: 'mac', name: 'Mac' }, { id: 'pc', name: 'PC' }],
        states: {
          mac: { kind: 'snapshot', receivedAtMs: Date.now(), deviceName: 'Mac', snapshot },
          pc: { kind: 'snapshot', receivedAtMs: Date.now(), deviceName: 'PC', snapshot },
        },
      }} />);
      expect(all).toContain('DeepSeek · Mac');
      expect(all).toContain('DeepSeek · PC');
      expect(all.match(/USD 0/g)).toHaveLength(2);
    } finally {
      auth.user.membershipKind = 'personal';
    }
  });

  it('keeps distinct per-computer plans, drops redundant remote mirrors, picks freshest all-scope token card, and handles balances', () => {
    const now = Date.now();
    const macSnapshot = makeSnapshot({
      updatedAtMs: now - 3 * 3_600_000,
      sources: [
        makeSource({ id: 'anthropic', name: 'Claude Work', value: '80', fill: 0.8 }),
        makeSource({ id: 'remote:pc:kimi-coding', name: 'Kimi · Office PC', value: '60', fill: 0.6 }),
        makeSource({ id: 'remote:offline-box:openai', name: 'Codex · Offline Box', value: '50', fill: 0.5 }),
        makeSource({ id: 'share:team-1', name: 'Team Claude', value: '40', fill: 0.4 }),
        makeSource({ id: 'cindy', kind: 'balance', logo: 'cindy', name: 'Cindy balance', value: '$12.00', unit: null }),
        makeSource({ id: 'openrouter', kind: 'balance', name: 'OpenRouter', value: '$5.00', unit: null }),
      ],
      usage: {
        scope: 'all',
        days: ['2026-12-06'],
        daily: [{ money: [1, 0, 0], paid: 1, tokens: [10_000, 0, 0] }],
      },
    });
    const pcSnapshot = makeSnapshot({
      updatedAtMs: now - 5 * 60_000,
      sources: [
        makeSource({ id: 'anthropic', name: 'Claude Personal', value: '25', fill: 0.25 }),
        makeSource({ id: 'kimi-coding', name: 'Kimi', value: '62', fill: 0.62 }),
        makeSource({ id: 'share:team-1', name: 'Team Claude', value: '45', fill: 0.45 }),
        makeSource({ id: 'cindy', kind: 'balance', logo: 'cindy', name: 'Cindy balance', value: '$15.50', unit: null }),
        makeSource({ id: 'openrouter', kind: 'balance', name: 'OpenRouter', value: '$9.00', unit: null }),
      ],
      usage: {
        scope: 'all',
        days: ['2026-12-06'],
        daily: [{ money: [2, 0, 0], paid: 2, tokens: [42_000, 0, 0] }],
      },
    });
    const localNewerSnapshot = makeSnapshot({
      updatedAtMs: now,
      sources: [],
      usage: {
        scope: 'local',
        days: ['2026-12-06'],
        daily: [{ money: [9, 0, 0], paid: 9, tokens: [99_000, 0, 0] }],
      },
    });

    const store: UsageWidgetStore = {
      version: 2,
      accountId: 'user-a',
      autoDeviceId: 'mac',
      computers: [
        { id: 'mac', name: 'Mac Studio' },
        { id: 'pc', name: 'Office PC' },
        { id: 'local-only', name: 'Local Laptop' },
        { id: 'legacy', name: 'Old Desktop' },
        { id: 'pending', name: 'Sleeping Mini' },
      ],
      states: {
        mac: { kind: 'snapshot', receivedAtMs: now - 3 * 3_600_000, deviceName: 'Mac Studio', snapshot: macSnapshot },
        pc: { kind: 'snapshot', receivedAtMs: now - 5 * 60_000, deviceName: 'Office PC', snapshot: pcSnapshot },
        'local-only': { kind: 'snapshot', receivedAtMs: now, deviceName: 'Local Laptop', snapshot: localNewerSnapshot },
        legacy: { kind: 'update-desktop', receivedAtMs: now },
      },
    };

    const view = buildAllComputersUsageView(store);
    expect(view.snapshotCount).toBe(3);
    expect(view.planSections.map(s => [s.deviceId, s.sources.map(src => src.id)])).toEqual([
      ['mac', ['anthropic', 'remote:offline-box:openai']],
      ['pc', ['anthropic', 'kimi-coding', 'share:team-1']],
    ]);
    expect(view.tokenCard?.deviceId).toBe('pc');
    expect(view.balances.map(b => [b.key, b.source.value, b.disambiguateDevice])).toEqual([
      ['cindy', '$15.50', false],
      ['mac:openrouter', '$5.00', true],
      ['pc:openrouter', '$9.00', true],
    ]);
    expect(view.outdatedDevices).toEqual([{ id: 'legacy', name: 'Old Desktop' }]);
    expect(view.waitingDevices).toEqual([{ id: 'pending', name: 'Sleeping Mini' }]);

    const html = renderToStaticMarkup(<AllComputersUsageDashboard view={view} />);
    const doc = new DOMParser().parseFromString(html, 'text/html');
    const macSection = doc.querySelector('[data-testid="usage.all.device.mac"]')!;
    const pcSection = doc.querySelector('[data-testid="usage.all.device.pc"]')!;
    expect(macSection.textContent).toContain('Updated 3h ago');
    expect(macSection.querySelector('[data-tube-opacity]')?.getAttribute('data-tube-opacity')).toBe('0.45');
    expect(pcSection.textContent).not.toContain('Updated');
    expect(pcSection.querySelector('[data-tube-opacity]')?.getAttribute('data-tube-opacity')).toBe('1');
    expect(doc.body.textContent).toContain('Claude Work');
    expect(doc.body.textContent).toContain('Claude Personal');
    expect(doc.body.textContent).toContain('42K');
    expect(doc.body.textContent).not.toContain('99K');
    expect(doc.body.textContent).toContain('$15.50');
    expect(doc.body.textContent).not.toContain('$12.00');
    expect(doc.body.textContent).toContain('OpenRouter · Mac Studio');
    expect(doc.body.textContent).toContain('OpenRouter · Office PC');
    expect(doc.querySelector('[data-testid="usage.all.outdatedNotice"]')?.textContent).toContain('Old Desktop');
    expect(doc.querySelector('[data-testid="usage.all.waitingNotice"]')?.textContent).toContain('Sleeping Mini');
  });

  it('does not show a group total that includes a mirror already listed on the other computer', () => {
    const work = makeSource({ id: 'work', name: 'Work' });
    const pc = makeSource({ id: 'remote:pc:home', name: 'Home mirror' });
    const group = {
      ...makeSource({ id: 'group', name: 'Both accounts' }), accountCount: 2,
      children: [work, pc].map(source => ({ ...source, sourceId: source.id })),
    };
    const snapshot = makeSnapshot({ sources: [work, pc], routing: { defaultScope: 'merged', scopes: [
      { id: 'merged', label: 'Providers', sources: [group] },
    ] } });
    const store: UsageWidgetStore = {
      version: 2, accountId: 'user-a', autoDeviceId: 'mac',
      computers: [{ id: 'mac', name: 'Mac' }, { id: 'pc', name: 'PC' }],
      states: {
        mac: { kind: 'snapshot', receivedAtMs: Date.now(), deviceName: 'Mac', snapshot },
        pc: { kind: 'snapshot', receivedAtMs: Date.now(), deviceName: 'PC',
          snapshot: makeSnapshot({ sources: [makeSource({ id: 'home', name: 'Home local' })] }) },
      },
    };
    const html = renderToStaticMarkup(<AllComputersUsageDashboard store={store} />);
    expect(html).toContain('Work');
    expect(html).toContain('Home local');
    expect(html).not.toMatch(/Both accounts|Home mirror/);
  });

  it('retains remote mirror plans missing from a stale peer snapshot while dropping covered or duplicate mirrors', () => {
    const now = Date.now();
    const stalePc = makeSnapshot({
      updatedAtMs: now - 2 * 3_600_000,
      sources: [makeSource({ id: 'kimi-coding', name: 'Kimi', value: '50', fill: 0.5 })],
    });
    const freshMac = makeSnapshot({
      updatedAtMs: now - 60_000,
      sources: [
        makeSource({ id: 'remote:pc:kimi-coding', name: 'Kimi · Office PC', value: '55', fill: 0.55 }),
        makeSource({ id: 'remote:pc:anthropic', name: 'Claude · Office PC', value: '82', fill: 0.82 }),
      ],
    });
    const olderLinux = makeSnapshot({
      updatedAtMs: now - 10 * 60_000,
      sources: [
        makeSource({ id: 'remote:pc:anthropic', name: 'Claude · Office PC', value: '70', fill: 0.7 }),
      ],
    });

    const view = buildAllComputersUsageView({
      version: 2,
      accountId: 'user-a',
      autoDeviceId: 'mac',
      computers: [
        { id: 'mac', name: 'Mac Studio' },
        { id: 'linux', name: 'Linux Box' },
        { id: 'pc', name: 'Office PC' },
      ],
      states: {
        mac: { kind: 'snapshot', receivedAtMs: now - 60_000, deviceName: 'Mac Studio', snapshot: freshMac },
        linux: { kind: 'snapshot', receivedAtMs: now - 10 * 60_000, deviceName: 'Linux Box', snapshot: olderLinux },
        pc: { kind: 'snapshot', receivedAtMs: now - 2 * 3_600_000, deviceName: 'Office PC', snapshot: stalePc },
      },
    });

    expect(view.planSections.map(s => [s.deviceId, s.sources.map(src => [src.id, src.value])])).toEqual([
      ['mac', [['remote:pc:anthropic', '82']]],
      ['pc', [['kimi-coding', '50']]],
    ]);
  });

  it('prefers live remote mirrors and balances over retained stale copies from newer parent snapshots', () => {
    const now = Date.now();
    const newerParentWithStaleMirror = makeSnapshot({
      updatedAtMs: now,
      sources: [
        makeSource({ id: 'remote:dev-c:openai', name: 'Codex · Dev C', value: '15', fill: 0.15, stale: true }),
        makeSource({ id: 'cindy', kind: 'balance', logo: 'cindy', name: 'Cindy balance', value: '$1.00', unit: null, stale: true }),
      ],
    });
    const slightlyOlderParentWithLiveMirror = makeSnapshot({
      updatedAtMs: now - 30_000,
      sources: [
        makeSource({ id: 'remote:dev-c:openai', name: 'Codex · Dev C', value: '88', fill: 0.88 }),
        makeSource({ id: 'cindy', kind: 'balance', logo: 'cindy', name: 'Cindy balance', value: '$24.00', unit: null }),
      ],
    });

    const view = buildAllComputersUsageView({
      version: 2,
      accountId: 'user-a',
      autoDeviceId: 'dev-a',
      computers: [
        { id: 'dev-a', name: 'Mac A' },
        { id: 'dev-b', name: 'Mac B' },
      ],
      states: {
        'dev-a': { kind: 'snapshot', receivedAtMs: now, deviceName: 'Mac A', snapshot: newerParentWithStaleMirror },
        'dev-b': { kind: 'snapshot', receivedAtMs: now - 30_000, deviceName: 'Mac B', snapshot: slightlyOlderParentWithLiveMirror },
      },
    });

    expect(view.planSections.map(s => [s.deviceId, s.sources.map(src => [src.id, src.value, Boolean(src.stale)])])).toEqual([
      ['dev-b', [['remote:dev-c:openai', '88', false]]],
    ]);
    expect(view.balances.map(b => [b.key, b.source.value, Boolean(b.source.stale)])).toEqual([
      ['cindy', '$24.00', false],
    ]);
  });

  it('ranks Token cards by timezone-independent generation time instead of quota updatedAtMs or local day labels', () => {
    const now = Date.now();
    const staleTokyoSnapshot = makeSnapshot({
      generatedAtMs: now - 10 * 3_600_000,
      updatedAtMs: now - 60_000,
      usage: {
        scope: 'all',
        days: ['2026-12-06'],
        daily: [{ money: [1, 0, 0], paid: 1, tokens: [10_000, 0, 0] }],
      },
    });
    const freshLosAngelesSnapshot = makeSnapshot({
      generatedAtMs: now - 30_000,
      updatedAtMs: now - 48 * 3_600_000,
      usage: {
        scope: 'all',
        days: ['2026-12-05'],
        daily: [{ money: [3, 0, 0], paid: 3, tokens: [55_000, 0, 0] }],
      },
    });

    const view = buildAllComputersUsageView({
      version: 2,
      accountId: 'user-a',
      autoDeviceId: 'dev-a',
      computers: [
        { id: 'dev-a', name: 'Tokyo Mac' },
        { id: 'dev-b', name: 'LA Mac' },
      ],
      states: {
        'dev-a': { kind: 'snapshot', receivedAtMs: now - 10 * 3_600_000, deviceName: 'Tokyo Mac', snapshot: staleTokyoSnapshot },
        'dev-b': { kind: 'snapshot', receivedAtMs: now - 30_000, deviceName: 'LA Mac', snapshot: freshLosAngelesSnapshot },
      },
    });

    expect(view.tokenCard?.deviceId).toBe('dev-b');
  });
});

describe('UsageScreen scope switching', () => {
  let container: HTMLDivElement;
  let root: ReturnType<typeof createRoot>;

  beforeEach(() => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    auth.initialized = true;
    auth.isAuthenticated = true;
    auth.accountGeneration = 1;
    auth.user = { id: 'user-a', membershipKind: 'personal' };
    navState.focused = true;
    deviceLink.status = 'online';
    appStateMock.currentState = 'active';
    appStateMock.listeners.clear();
    storeMock.refresh.mockReset();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setMockStore(null);
  });

  it('opens the selected route, drills into model and account readings, and can return to the flat list', () => {
    const first = makeSource({ id: 'a', name: 'Work', value: '90', fill: 0.9 });
    const second = makeSource({ id: 'b', name: 'Home', value: '20', fill: 0.2 });
    const group = {
      ...makeSource({ id: 'group', name: 'OpenAI', value: '55', fill: 0.55 }), accountCount: 2,
      children: [{ ...first, sourceId: 'a' }, { ...second, sourceId: 'b' }],
    };
    const route = {
      ...group, id: 'daily', name: 'Daily', logo: 'route' as const, value: '36', fill: 0.36,
      children: [{ ...group, id: 'model', name: 'GPT', value: '36', fill: 0.36 }],
    };
    const snap = makeSnapshot({
      sources: [first, second], routing: { defaultScope: 'routes', allModelsLabel: 'All models', scopes: [
        { id: 'merged', label: 'Providers', sources: [group] },
        { id: 'routes', label: 'Smart routing', sources: [route] },
      ] },
    });
    setMockStore({
      version: 2, accountId: 'user-a', autoDeviceId: 'mac', computers: [{ id: 'mac', name: 'Mac' }],
      states: { mac: { kind: 'snapshot', receivedAtMs: Date.now(), deviceName: 'Mac', snapshot: snap } },
    });
    act(() => { root.render(<UsageScreen />); });
    expect(container.textContent).toContain('36%×2Daily');
    expect(container.textContent).not.toContain('Work');
    tap('open.daily');
    expect(container.textContent).toContain('GPT');
    tap('open.model');
    expect(container.textContent).toContain('90%Work');
    tap('quota.back');
    expect(container.textContent).not.toContain('Work');
    tap('quota.merged');
    expect(container.textContent).toContain('55%×2OpenAI');
    tap('quota.all');
    expect(container.textContent).toContain('20%Home');
    expect(container.textContent).not.toContain('55%');
    expect(storeMock.refresh).toHaveBeenCalledTimes(1);
  });

  it('omits the scope switcher when only one controllable computer exists', () => {
    const snap = makeSnapshot({
      sources: [makeSource({ id: 'anthropic', name: 'Claude Solo', value: '90', fill: 0.9 })],
    });
    setMockStore({
      version: 2,
      accountId: 'user-a',
      autoDeviceId: 'mac',
      computers: [{ id: 'mac', name: 'MacBook Pro' }],
      states: { mac: { kind: 'snapshot', receivedAtMs: Date.now(), deviceName: 'MacBook Pro', snapshot: snap } },
    });

    act(() => { root.render(<UsageScreen />); });
    expect(container.querySelector('[data-testid="usage.scopeSwitcher"]')).toBeNull();
    expect(container.textContent).toContain('MacBook Pro');
    expect(container.textContent).toContain('Claude Solo');
    expect(storeMock.refresh).toHaveBeenCalledTimes(1);
  });

  function multipleComputers(autoDeviceId = 'mac'): UsageWidgetStore {
    const state = (deviceName: string, name: string) => ({
      kind: 'snapshot' as const, receivedAtMs: Date.now(), deviceName,
      snapshot: makeSnapshot({ sources: [makeSource({ id: 'anthropic', name })] }),
    });
    return {
      version: 2,
      accountId: 'user-a',
      autoDeviceId,
      computers: [
        { id: 'pc', name: 'Office PC' },
        { id: 'mac', name: 'Mac Studio' },
        { id: 'legacy', name: 'Old PC' },
        { id: 'offline', name: 'Sleeping Mini' },
      ],
      states: {
        pc: state('Office PC', 'Claude PC'),
        mac: state('Mac Studio', 'Claude Mac'),
        legacy: { kind: 'update-desktop', receivedAtMs: Date.now() },
      },
    };
  }

  const tap = (id: string) => act(() => container.querySelector<HTMLButtonElement>(`[data-testid="usage.${id}"]`)!.click());
  const choose = (id: string) => {
    tap('scopeSwitcher');
    tap('scope.' + id);
  };

  it('names the usual computer when the automatic choice is only standing in', () => {
    const store = multipleComputers('pc');
    const computers = store.computers.filter(({ id }) => id === 'pc');
    setMockStore({ ...store, computers, automatic: { deviceId: 'mac', checkedOn: '2026-12-23', behindDays: 0 } });
    act(() => { root.render(<UsageScreen />); });
    expect(container.textContent).toContain('Office PC');
    expect(container.textContent).toContain('usageAutomaticAway');
    setMockStore({ ...store, automatic: { deviceId: 'pc', checkedOn: '2026-12-23', behindDays: 0 } });
    act(() => { root.render(<UsageScreen />); });
    expect(container.textContent).not.toContain('usageAutomaticAway');
  });

  it('shows only the automatic computer until the user explicitly switches or requests all computers', () => {
    setMockStore(multipleComputers());
    act(() => { root.render(<UsageScreen />); });
    expect(storeMock.refresh).toHaveBeenCalledTimes(1);
    expect(storeMock.refresh.mock.calls[0]?.[3]).toEqual({ scope: 'auto' });
    expect(container.querySelector('[data-testid="usage.scopeSwitcher"]')?.textContent).toBe('Mac Studio');
    expect(container.textContent).toContain('Claude Mac');
    expect(container.textContent).not.toMatch(/Office PC|Claude PC|usageAllComputers|Sleeping Mini/);
    expect(container.querySelector('[data-testid="usage.all.dashboard"]')).toBeNull();

    tap('scopeSwitcher');
    expect(container.querySelector('[data-testid="usage.scope.auto"]')?.getAttribute('aria-selected')).toBe('true');
    expect(storeMock.refresh).toHaveBeenCalledTimes(1);
    tap('scope.device:pc');
    expect(container.textContent).toContain('Claude PC');
    expect(container.textContent).not.toContain('Claude Mac');
    expect(storeMock.refresh.mock.calls.at(-1)?.[3]).toEqual({ scope: { deviceId: 'pc' } });
    expect((storeMock.refresh.mock.calls[0]![2] as () => boolean)()).toBe(false);

    choose('all');
    expect(container.querySelector('[data-testid="usage.all.dashboard"]')).not.toBeNull();
    expect(container.textContent).toContain('Claude Mac');
    expect(container.textContent).toContain('Claude PC');
    expect(storeMock.refresh.mock.calls.at(-1)?.[3]).toEqual({ scope: 'all' });

    choose('auto');
    expect(container.querySelector('[data-testid="usage.all.dashboard"]')).toBeNull();
    expect(container.textContent).toContain('Claude Mac');
    expect(storeMock.refresh.mock.calls.at(-1)?.[3]).toEqual({ scope: 'auto' });
    act(() => { setMockStore(multipleComputers('pc')); });
    expect(container.textContent).toContain('Claude PC');
    expect(container.textContent).not.toContain('Claude Mac');
    expect(storeMock.refresh).toHaveBeenCalledTimes(4);
  });

  it('keeps a manual selection across updates, falls back when removed and resets on account switch', () => {
    setMockStore(multipleComputers());
    act(() => { root.render(<UsageScreen />); });
    choose('device:legacy');
    expect(container.querySelector('[data-testid="usage.updateDesktop"]')).not.toBeNull();
    choose('device:offline');
    expect(container.querySelector('[data-testid="usage.waiting"]')).not.toBeNull();
    act(() => { setMockStore(multipleComputers('pc')); });
    expect(container.querySelector('[data-testid="usage.scopeSwitcher"]')?.textContent).toBe('Sleeping Mini');
    expect(container.textContent).not.toContain('Claude PC');
    const next = multipleComputers('pc');
    next.computers = next.computers.filter(computer => computer.id !== 'offline');
    act(() => { setMockStore(next); });
    expect(container.textContent).toContain('Claude PC');
    expect(storeMock.refresh.mock.calls.at(-1)?.[3]).toEqual({ scope: 'auto' });
    act(() => { setMockStore(multipleComputers('pc')); });
    expect(container.textContent).toContain('Claude PC');
    choose('device:mac');
    expect(container.textContent).toContain('Claude Mac');
    auth.accountGeneration = 2;
    auth.user = { id: 'user-b', membershipKind: 'personal' };
    act(() => { root.render(<UsageScreen />); });
    expect(container.querySelector('[data-testid="usage.scopeSwitcher"]')).toBeNull();
    expect(container.querySelector('[data-testid="usage.waiting"]')).not.toBeNull();
    expect(container.textContent).not.toContain('Claude Mac');
    act(() => { setMockStore({ ...multipleComputers('pc'), accountId: 'user-b' }); });
    expect(container.textContent).toContain('Claude PC');
    expect(container.textContent).not.toContain('Claude Mac');
  });

  it.each([5000, 0])('shows a local day with %i tokens until aggregate history is available', (tokens) => {
    const now = Date.now();
    const makeState = (name: string, snapshot: Snapshot) => ({
      kind: 'snapshot' as const, deviceName: name, snapshot, receivedAtMs: now,
    });
    const all = makeSnapshot({
      generatedAtMs: now,
      usage: { scope: 'all', days: [], daily: [] },
    });
    const local = makeSnapshot({
      generatedAtMs: now - 60_000,
      usage: {
        scope: 'local',
        days: ['2026-12-06'],
        daily: [{ money: [0, 0, 0], paid: 0, tokens: [tokens, 0, 0] }],
      },
    });
    const store: UsageWidgetStore = {
      version: 2,
      accountId: 'user-a',
      autoDeviceId: 'mac',
      computers: [{ id: 'mac', name: 'Mac Studio' }, { id: 'pc', name: 'Office PC' }],
      states: { mac: makeState('Mac Studio', all), pc: makeState('Office PC', local) },
    };

    setMockStore(store);
    act(() => { root.render(<UsageScreen />); });
    const dashboard = () => container.querySelector('[data-testid="usage.all.dashboard"]')!.textContent;
    expect(dashboard()).toContain('devices.usageOnlyDevice:{"name":"Office PC"}');
    expect(dashboard()).toContain('session.menu.usage.totalTokens');
    expect(dashboard()).not.toContain('session.menu.usage.unavailable');
    if (tokens > 0) expect(dashboard()).toContain('5K');
    expect(container.querySelector('[data-testid="usage.scope.all"]')?.getAttribute('aria-selected')).toBe('true');

    const ready = makeSnapshot({
      generatedAtMs: now + 60_000,
      usage: {
        scope: 'all',
        days: ['2026-12-06'],
        daily: [{ money: [0, 0, 0], paid: 0, tokens: [0, 0, 0] }],
      },
    });
    act(() => setMockStore({ ...store, states: { ...store.states, mac: makeState('Mac Studio', ready) } }));
    expect(dashboard()).toContain('devices.presentation.home.allComputers');
    expect(dashboard()).toContain('session.menu.usage.totalTokens');
    expect(dashboard()).not.toContain('devices.usageOnlyDevice');
    expect(dashboard()).not.toContain('5K');

    const noLocalData = makeSnapshot({ usage: { scope: 'local', days: [], daily: [] } });
    act(() => setMockStore({ ...store, states: { ...store.states, pc: makeState('Office PC', noLocalData) } }));
    expect(dashboard()).toContain('devices.presentation.home.allComputers');
    expect(dashboard()).toContain('session.menu.usage.unavailable');
  });

  it('refreshes on foreground resume while focused and invalidates in-flight refreshes on background or blur', () => {
    const activeChecks: (() => boolean)[] = [];
    storeMock.refresh.mockImplementation(async (...args: unknown[]) => {
      activeChecks.push(args[2] as () => boolean);
      return true;
    });

    act(() => { root.render(<UsageScreen />); });
    expect(storeMock.refresh).toHaveBeenCalledTimes(1);
    expect(activeChecks[0]!()).toBe(true);

    act(() => { appStateMock.emit('background'); });
    expect(activeChecks[0]!()).toBe(false);

    act(() => { appStateMock.emit('active'); });
    expect(storeMock.refresh).toHaveBeenCalledTimes(2);
    expect(activeChecks[1]!()).toBe(true);

    navState.focused = false;
    act(() => { root.render(<UsageScreen />); });
    expect(activeChecks[1]!()).toBe(false);
    act(() => { appStateMock.emit('background'); });
    act(() => { appStateMock.emit('active'); });
    expect(storeMock.refresh).toHaveBeenCalledTimes(2);
  });

  it('labels an automatic fallback snapshot with its own computer name rather than an unsynced controllable computer', () => {
    const snapA = makeSnapshot({
      sources: [makeSource({ id: 'anthropic', name: 'Claude On A', value: '77', fill: 0.77 })],
      usage: { scope: 'local', days: ['2026-12-06'], daily: [{ money: [1, 0, 0], paid: 1, tokens: [5_000, 0, 0] }] },
    });
    setMockStore({
      version: 2,
      accountId: 'user-a',
      autoDeviceId: 'dev-a',
      computers: [{ id: 'dev-b', name: 'Office PC B' }],
      states: {
        'dev-a': { kind: 'snapshot', receivedAtMs: Date.now(), deviceName: 'Studio Mac A', snapshot: snapA },
      },
    });

    act(() => { root.render(<UsageScreen />); });
    expect(container.querySelector('[data-testid="usage.scopeSwitcher"]')).toBeNull();
    expect(container.textContent).toContain('Studio Mac A');
    expect(container.textContent).toContain('Claude On A');
    expect(container.textContent).not.toContain('Office PC B');
  });

  const settle = () => act(async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((resolve) => setTimeout(resolve, 0));
  });
  const snapshotStore = () => ({
    version: 2 as const,
    accountId: 'user-a',
    autoDeviceId: 'mac',
    computers: [{ id: 'mac', name: 'Mac' }],
    states: {
      mac: {
        kind: 'snapshot' as const,
        receivedAtMs: Date.now(),
        deviceName: 'Mac',
        snapshot: makeSnapshot({ sources: [makeSource({ id: 'anthropic', name: 'Claude Solo', value: '90', fill: 0.9 })] }),
      },
    },
  });

  it('shows a read failure with retry when refresh fails without a snapshot, then recovers after retrying', async () => {
    storeMock.refresh
      .mockRejectedValueOnce(new Error('network down'))
      .mockImplementationOnce(async () => {
        setMockStore(snapshotStore());
        return true;
      });
    act(() => { root.render(<UsageScreen />); });
    await settle();

    expect(storeMock.refresh).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="usage.waiting"]')).toBeNull();
    expect(container.textContent).toContain('devices.list.syncFailed');
    const retry = [...container.querySelectorAll('button')].find(button => button.textContent === 'devices.resources.retry');
    expect(retry).toBeTruthy();

    await act(async () => { retry!.click(); });
    await settle();
    expect(storeMock.refresh).toHaveBeenCalledTimes(2);
    expect(container.textContent).toContain('Claude Solo');
    expect(container.textContent).not.toContain('devices.list.syncFailed');
  });

  it('keeps an existing snapshot visible when a refresh fails', async () => {
    setMockStore(snapshotStore());
    storeMock.refresh.mockRejectedValue(new Error('network down'));
    act(() => { root.render(<UsageScreen />); });
    await settle();

    expect(storeMock.refresh).toHaveBeenCalledTimes(1);
    expect(container.textContent).toContain('Claude Solo');
    expect(container.querySelector('[data-testid="usage.waiting"]')).toBeNull();
    expect(container.textContent).not.toContain('devices.list.syncFailed');
  });

  it('clears the retry notice when the phone disconnects after a failed refresh', async () => {
    storeMock.refresh.mockRejectedValue(new Error('network down'));
    act(() => { root.render(<UsageScreen />); });
    await settle();

    expect(container.querySelector('[data-testid="usage.refreshError"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="usage.retry"]')).not.toBeNull();

    deviceLink.status = 'offline';
    act(() => { root.render(<UsageScreen />); });
    await settle();

    expect(container.querySelector('[data-testid="usage.refreshError"]')).toBeNull();
    expect(container.querySelector('[data-testid="usage.retry"]')).toBeNull();
    expect(container.textContent).not.toContain('devices.list.syncFailed');
    expect(container.querySelector('[data-testid="usage.waiting"]')).not.toBeNull();
  });

  it('keeps the waiting empty state when the account genuinely has no computers', async () => {
    setMockStore(null);
    storeMock.refresh.mockResolvedValue(true);
    act(() => { root.render(<UsageScreen />); });
    await settle();

    expect(storeMock.refresh).toHaveBeenCalledTimes(1);
    expect(container.querySelector('[data-testid="usage.waiting"]')).not.toBeNull();
    expect(container.textContent).not.toContain('devices.list.syncFailed');
  });
});
