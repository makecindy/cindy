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
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => auth }));

const deviceLink = vi.hoisted(() => ({
  invoke: vi.fn(),
  readDeviceList: vi.fn(async () => ({ devices: [] })),
  status: 'online' as const,
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => deviceLink }));

const storeMock = vi.hoisted(() => ({
  current: null as UsageWidgetStore | null,
  listeners: new Set<() => void>(),
  refreshAll: vi.fn<(...args: unknown[]) => Promise<boolean>>(async () => true),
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
  refreshAllUsageWidgetComputers: (...args: unknown[]) => storeMock.refreshAll(...args),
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
vi.mock('@/utils/backGuard', () => ({ goBackGuarded: vi.fn() }));
vi.mock('@/widgets/UsageWidgetGuide', () => ({ UsageWidgetGuide: () => null }));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowEmptyState: ({ title, copy, testID }: { title: string; copy: string; testID?: string }) => (
    <div data-testid={testID}><strong>{title}</strong><p>{copy}</p></div>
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
vi.mock('lucide-react-native', () => ({ ChevronRight: () => null }));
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

const { AllComputersUsageDashboard } = await import('@/widgets/UsageDashboard');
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

// Pure aggregation & AllComputersUsageDashboard rendering (unit): verifies per-device plan
// isolation (distinct OAuth accounts sharing a providerId are never merged), remote mirror
// deduplication, cloud-shared dedup, single best Token card selection, balance dedup/disambiguation,
// and per-device stale notices alongside non-blocking outdated/waiting hints.
describe('buildAllComputersUsageView & AllComputersUsageDashboard', () => {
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
    // Mac keeps its local Claude Work + offline-box remote mirror, drops pc remote mirror and older share:team-1.
    expect(view.planSections.map(s => [s.deviceId, s.sources.map(src => src.id)])).toEqual([
      ['mac', ['anthropic', 'remote:offline-box:openai']],
      ['pc', ['anthropic', 'kimi-coding', 'share:team-1']],
    ]);
    // Token card prefers scope === 'all' (Office PC, 42K) over newer scope === 'local' (99K) and older scope === 'all' (10K).
    expect(view.tokenCard?.deviceId).toBe('pc');
    // Cindy balance deduplicated to freshest ($15.50); OpenRouter kept per computer with disambiguation.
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
    // Mac section shows stale notice and faded tubes; PC section is fresh with full opacity.
    expect(macSection.textContent).toContain('Updated 3h ago');
    expect(macSection.querySelector('[data-tube-opacity]')?.getAttribute('data-tube-opacity')).toBe('0.45');
    expect(pcSection.textContent).not.toContain('Updated');
    expect(pcSection.querySelector('[data-tube-opacity]')?.getAttribute('data-tube-opacity')).toBe('1');
    // Both distinct Anthropic accounts render, plus only one token card (42K, not 10K or 99K).
    expect(doc.body.textContent).toContain('Claude Work');
    expect(doc.body.textContent).toContain('Claude Personal');
    expect(doc.body.textContent).toContain('42K');
    expect(doc.body.textContent).not.toContain('99K');
    // Balance deduplication + disambiguation + non-blocking notices.
    expect(doc.body.textContent).toContain('$15.50');
    expect(doc.body.textContent).not.toContain('$12.00');
    expect(doc.body.textContent).toContain('OpenRouter · Mac Studio');
    expect(doc.body.textContent).toContain('OpenRouter · Office PC');
    expect(doc.querySelector('[data-testid="usage.all.outdatedNotice"]')?.textContent).toContain('Old Desktop');
    expect(doc.querySelector('[data-testid="usage.all.waitingNotice"]')?.textContent).toContain('Sleeping Mini');
  });

  // Regression (review P1): a stale cached snapshot on peer B might predate a newly added plan
  // on B. If B's direct refresh fails while A returns `remote:B:anthropic`, keep the uncovered
  // mirror so the newly added plan is not dropped; still drop mirrors already present on B, and
  // deduplicate identical uncovered mirrors across multiple peers by freshest reading.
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

  // Regression (review P2): when two computers mirror the same remote plan (or account-wide
  // balance), a live (`!stale`) reading must win over a retained `stale: true` copy even when
  // the stale copy sits inside a parent snapshot with a newer overall `updatedAtMs`.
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

  // Regression (review P2): Token cards must rank by timezone-independent UTC snapshot freshness
  // (`generatedAtMs` / `receivedAtMs`), not quota `updatedAtMs` or desktop-local `usage.days`
  // labels (e.g. a stale Tokyo '2026-12-06' snapshot must not beat a fresh LA '2026-12-05' one).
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

// UsageScreen interactive tests (unit, jsdom): verifies single-computer hides the switcher,
// multi-computer defaults to "All computers", switching to a specific computer renders its
// snapshot / update-desktop / waiting state, and foreground mount triggers multi-computer refresh.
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
    appStateMock.currentState = 'active';
    appStateMock.listeners.clear();
    storeMock.refreshAll.mockClear();
    container = document.createElement('div');
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setMockStore(null);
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
    expect(storeMock.refreshAll).toHaveBeenCalledTimes(1);
  });

  it('defaults to All computers when >=2 computers exist and switches cleanly to single-computer states', () => {
    const macSnap = makeSnapshot({
      sources: [makeSource({ id: 'anthropic', name: 'Claude Mac', value: '88', fill: 0.88 })],
    });
    setMockStore({
      version: 2,
      accountId: 'user-a',
      autoDeviceId: 'mac',
      computers: [
        { id: 'mac', name: 'Mac Studio' },
        { id: 'legacy', name: 'Old PC' },
        { id: 'offline', name: 'Sleeping Mini' },
      ],
      states: {
        mac: { kind: 'snapshot', receivedAtMs: Date.now(), deviceName: 'Mac Studio', snapshot: macSnap },
        legacy: { kind: 'update-desktop', receivedAtMs: Date.now() },
      },
    });

    act(() => { root.render(<UsageScreen />); });
    expect(container.querySelector('[data-testid="usage.scopeSwitcher"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="usage.scope.all"]')?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[data-testid="usage.all.dashboard"]')).not.toBeNull();

    // Switch to Old PC -> shows update-desktop empty state.
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="usage.scope.legacy"]')?.click();
    });
    expect(container.querySelector('[data-testid="usage.scope.legacy"]')?.getAttribute('aria-selected')).toBe('true');
    expect(container.querySelector('[data-testid="usage.updateDesktop"]')).not.toBeNull();

    // Switch to Sleeping Mini -> shows waiting empty state.
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="usage.scope.offline"]')?.click();
    });
    expect(container.querySelector('[data-testid="usage.waiting"]')).not.toBeNull();

    // Switch to Mac Studio -> shows single-computer UsageDashboard.
    act(() => {
      container.querySelector<HTMLButtonElement>('[data-testid="usage.scope.mac"]')?.click();
    });
    expect(container.querySelector('[data-testid="usage.all.dashboard"]')).toBeNull();
    expect(container.textContent).toContain('Claude Mac');

    // Account switch resets selection back to All computers and drops prior account data.
    auth.accountGeneration = 2;
    auth.user = { id: 'user-b', membershipKind: 'personal' };
    act(() => { root.render(<UsageScreen />); });
    expect(container.querySelector('[data-testid="usage.scopeSwitcher"]')).toBeNull();
    expect(container.querySelector('[data-testid="usage.waiting"]')).not.toBeNull();
    expect(container.textContent).not.toContain('Claude Mac');
  });

  // Regression (review P2): returning to the foreground while DeviceLink stayed online must
  // trigger a fresh silent all-computer refresh when this screen is focused, and moving to the
  // background or blurring the screen must invalidate any in-flight refresh.
  it('refreshes on foreground resume while focused and invalidates in-flight refreshes on background or blur', () => {
    const activeChecks: (() => boolean)[] = [];
    storeMock.refreshAll.mockImplementation(async (...args: unknown[]) => {
      activeChecks.push(args[2] as () => boolean);
      return true;
    });

    act(() => { root.render(<UsageScreen />); });
    expect(storeMock.refreshAll).toHaveBeenCalledTimes(1);
    expect(activeChecks[0]!()).toBe(true);

    // Backgrounding invalidates the in-flight refresh.
    act(() => { appStateMock.emit('background'); });
    expect(activeChecks[0]!()).toBe(false);

    // Returning to foreground while still online & focused triggers a new silent refresh.
    act(() => { appStateMock.emit('active'); });
    expect(storeMock.refreshAll).toHaveBeenCalledTimes(2);
    expect(activeChecks[1]!()).toBe(true);

    // Navigating away (blur) invalidates in-flight refresh and suppresses foreground resumes.
    navState.focused = false;
    act(() => { root.render(<UsageScreen />); });
    expect(activeChecks[1]!()).toBe(false);
    act(() => { appStateMock.emit('background'); });
    act(() => { appStateMock.emit('active'); });
    expect(storeMock.refreshAll).toHaveBeenCalledTimes(2);
  });

  // Regression (review P2): when cached automatic device A stays on the account (e.g. remote
  // control temporarily off) while B is the only controllable computer and has no snapshot yet,
  // falling back to A's automatic snapshot must label it with A's own name — never B's name.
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
});
