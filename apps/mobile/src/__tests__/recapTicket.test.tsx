// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { RecapTicket } from '../recap/RecapTicket';

const state = vi.hoisted(() => ({
  edition: 'global',
  language: 'en',
  openURL: vi.fn(async (_url: string) => undefined),
  invoke: vi.fn(),
  list: vi.fn(),
  records: new Map<string, string>(),
}));
const childrenOnly = vi.hoisted(() => ({ children }: { children: ReactNode }) => children);
vi.mock('react-native', () => ({
  AppState: { addEventListener: () => ({ remove: () => {} }) },
  Platform: { OS: 'ios' },
  Linking: { openURL: state.openURL },
  StyleSheet: { create: (styles: unknown) => styles },
  View: childrenOnly, ScrollView: childrenOnly, Modal: childrenOnly,
  Pressable: ({ children, onPress, disabled, accessibilityRole }: {
    children: ReactNode; onPress?: () => void; disabled?: boolean; accessibilityRole?: string;
  }) => <button onClick={onPress} disabled={disabled} role={accessibilityRole}>{children}</button>,
  Image: () => null,
  ActivityIndicator: () => null,
}));
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: childrenOnly }));
vi.mock('lucide-react-native', () => ({ Play: () => null, Check: () => null, X: () => null }));
vi.mock('@/components/AppText', () => ({ Text: childrenOnly }));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: ({ action }: {
  action: { label: string; onPress(): void; disabled?: boolean; busy?: boolean };
}) => <button onClick={action.onPress} disabled={action.disabled || action.busy}>{action.label}</button> }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: state.language } }) }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async (key: string) => state.records.get(key) ?? null,
  setItem: async (key: string, value: string) => { state.records.set(key, value); },
  removeItem: async (key: string) => { state.records.delete(key); },
} }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({
  isAuthenticated: true, accountGeneration: 1, user: { id: 'owner' }, deviceId: 'phone',
}) }));
vi.mock('@/device-link/useDeviceLinkActions', () => ({ useDeviceLinkActions: () => ({
  invoke: state.invoke, readDeviceList: state.list,
}) }));
vi.mock('@/config/env', () => ({ get BUILD_AUTH_REGION() { return state.edition; } }));
vi.mock('@/utils/gunzipOffThread', () => ({ gunzipBase64OffThread: async (text: string) => text }));
vi.mock('../recap/library', () => ({ digest: (value: string) => value }));
vi.mock('../recap/Studio', () => ({ default: () => <div>Recap ready</div> }));

afterEach(() => {
  setMobileAuthOwner(null);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  state.invoke.mockReset();
  state.list.mockReset();
  state.openURL.mockClear();
  state.edition = 'global';
  state.language = 'en';
  state.records.clear();
});

it.each([
  ['cn', 'en', '年度回顾隐私说明', '心动网络股份有限公司', 'cindy.cn', 'cindy.app'],
  ['global', 'zh-CN', 'Year in Review Privacy Notice', 'XD Entertainment Pte. Ltd.', 'cindy.app', 'cindy.cn'],
])('shows the %s notice with a %s interface', async (edition, language, title, controller, domain, other) => {
  state.edition = edition;
  state.language = language;
  vi.setSystemTime(new Date(2026, 11, 21));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('require', () => 1);
  setMobileAuthOwner('owner');
  state.list.mockResolvedValue({ devices: [] });
  const host = document.createElement('div');
  const root = createRoot(host);
  const click = async (label: string | RegExp) => {
    const button = Array.from(host.querySelectorAll('button')).find((item) =>
      typeof label === 'string' ? item.textContent === label : label.test(item.textContent ?? ''));
    expect(button).toBeDefined();
    await act(async () => { button?.click(); });
  };
  try {
    await act(async () => root.render(<RecapTicket />));
    await click('devices.recap.watch');
    await click('devices.recap.consent.notice');
    expect(host.textContent).toContain(title);
    expect(host.textContent).toContain(controller);
    expect(host.textContent).toContain('privacy@' + domain);
    expect(host.textContent).not.toContain('privacy@' + other);
    await click(/Cindy (隐私政策|Privacy Policy)/);
    expect(state.openURL).toHaveBeenCalledWith('https://' + domain + '/privacy/index.html');
    expect(state.invoke).not.toHaveBeenCalled();
  } finally {
    act(() => root.unmount());
  }
});

it('requests only selected computers after consent and drops a reply after closing', async () => {
  vi.setSystemTime(new Date(2026, 11, 21));
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  vi.stubGlobal('require', () => 1);
  setMobileAuthOwner('owner');
  state.list.mockResolvedValue({ devices: ['First Mac', 'Second Mac'].map((name, i) => ({
    deviceId: 'mac-' + i, name, online: true, remoteControlEnabled: true, platform: 'darwin',
  })) });
  let finish: (result: unknown) => void = () => undefined;
  state.invoke.mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
  const host = document.createElement('div');
  const root = createRoot(host);
  const click = async (label: string) => {
    const button = [...host.querySelectorAll('button')].find((item) => item.textContent === label);
    expect(button).toBeDefined();
    await act(async () => { button?.click(); });
  };
  try {
    await act(async () => root.render(<RecapTicket />));
    expect(state.list).not.toHaveBeenCalled();
    await click('devices.recap.watch');
    await click('devices.recap.consent.later');
    expect(state.invoke).not.toHaveBeenCalled();
    await click('devices.recap.watch');
    await click('Second Mac');
    await click('devices.recap.consent.agree');
    expect(state.invoke).toHaveBeenCalledExactlyOnceWith('mac-0', 'maker:usage:recap-rows', ['2026-12-21'],
      expect.objectContaining({ noResultCache: true }));
    await click('devices.recap.consent.later');
    await act(async () => finish({ format: 'recap-usage-rows-v1', throughDay: '2026-12-21',
      rowsGz: JSON.stringify({ modelRows: [{ day: '2026-12-20', model: 'gpt', agentKind: 'pi',
        inputTokens: 5, outputTokens: 1, cacheReadTokens: 0, cacheCreateTokens: 0 }] }) }));
    expect(host.textContent).not.toContain('Recap ready');
    await click('devices.recap.watch');
    await click('devices.recap.consent.manage');
    await click('devices.recap.consent.withdraw');
    expect(state.records.size).toBe(0);
  } finally {
    act(() => root.unmount());
  }
});
