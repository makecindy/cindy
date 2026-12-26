// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createBackgroundConnection, BACKGROUND_SHORT_KEEPALIVE_MS, BACKGROUND_STOP_GRACE_MS } from '../device-link/backgroundConnection';
import { createBackgroundWorkAdapter } from '../notifications/backgroundWorkAdapter';
import { PluginSetupNativeActions } from '../plugins/PluginSetupNativeActions';

const h = vi.hoisted(() => ({
  platform: { OS: 'android' }, state: { currentState: 'active' },
  activity: (_s: string) => {}, epoch: 1, alerts: [] as string[], ownerCurrent: true, hold: vi.fn<() => () => void>(),
  work: vi.fn<(ms: number) => Promise<{ budgetMs: number; end(): void }>>(),
  returned: Promise.withResolvers<unknown>(), opened: vi.fn(), request: vi.fn(),
  stateId: 'b'.repeat(43),
}));
vi.mock('@/notifications/backgroundWork', () => ({ beginBackgroundWork: (ms: number) => h.work(ms) }));
vi.mock('react-native', () => ({
  Platform: h.platform, AppState: Object.assign(h.state, {
    addEventListener: (_key: string, fn: typeof h.activity) => { h.activity = fn; return { remove() { h.activity = () => {}; } }; },
  }),
  Alert: { alert(title: string, _message: string, buttons?: { onPress(): void }[]) {
    if (buttons) buttons[1].onPress(); else h.alerts.push(title);
  } },
  View: 'div', ScrollView: ({ children }: { children: ReactNode }) => children, ActivityIndicator: () => null,
  Pressable: ({ onPress, disabled, children }: { onPress(): void; disabled: boolean; children: ReactNode }) => <button disabled={disabled} onClick={onPress}>{children}</button>,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('expo-router', () => ({ useIsFocused: () => true }));
vi.mock('expo-crypto', () => ({ randomUUID: () => 'synthetic' }));
vi.mock('expo-modules-core', () => ({ requireOptionalNativeModule: () => ({
  start: async () => {}, wait: () => h.returned.promise, status: async () => 'received', close: async () => {},
}) }));
vi.mock('expo-web-browser', () => ({ openBrowserAsync: h.opened, dismissBrowser: async () => {} }));
vi.mock('@/components/AppText', () => ({ Text: 'span', TextInput: 'input' }));
vi.mock('@/session/SheetModal', () => ({ SheetModal: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}) }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ deviceId: 'phone' }) }));
vi.mock('@/auth/authOwnerGeneration', () => ({ getMobileAuthOwner: () => ({}), isMobileAuthOwnerCurrent: () => h.ownerCurrent }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({
  connectionEpoch: h.epoch, getConnectionEpoch: () => h.epoch, status: 'online', holdBackgroundConnection: h.hold,
  invoke: async (_device: string, _channel: string, [op]: unknown[], opts: {preSend(): void}) => {
    opts.preSend();
    return h.request(op);
  },
}) }));
vi.mock('../plugins/copiedCodeClipboard', () => ({ createCopiedCodeClipboard: () => ({ clear: vi.fn() }) }));
vi.mock('../plugins/pluginOauthPlatformCrypto', () => ({ pluginOauthPlatformCrypto: {} }));
vi.mock('../plugins/pluginOauthSession', () => ({
  openMobilePluginOauthSession: async ({ invoke }: { invoke(raw: unknown, cleanup: boolean): Promise<unknown> }) => ({
    request: (raw: { op: string }) => invoke(raw, raw.op === 'cancel'), dispose() {},
  }),
}));
vi.mock('../plugins/pluginOauthCrypto', () => ({ MobileOauthBox: class {
  publicKey = 'a'.repeat(59);
  async open() {
    const callbackUrl = 'http://127.0.0.1:57123/callback';
    const query = new URLSearchParams({ state: h.stateId, redirect_uri: callbackUrl, response_type: 'code',
      client_id: 'synthetic', code_challenge: 'c'.repeat(43), code_challenge_method: 'S256' });
    return { authorizeUrl: 'https://accounts.example.com/authorize?' + query, callbackUrl,
      state: h.stateId, corsHosts: [], corsOrigins: [] };
  }
  async seal() { return 'synthetic-box'; }
  dispose() {}
} }));

const request = { kind: 'plugin_setup', requestId: 'request', revision: 1, remoteOauth: true,
  ghost: { id: 'fixture', name: 'Fixture' }, steps: [{ title: 'Link', description: 'Test',
    phase: 'pending', action: { kind: 'oauth_connect', id: 'connect' } }] };
const view = () => <PluginSetupNativeActions deviceId="desktop" disabled={false} request={request} />;
afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });

const cases = (['android', 'ios'] as const).flatMap(os =>
  [15_000, 60_000, 120_000].map(away => ({ os, away })));
it.each(cases)('keeps plugin authorization within the $os background grant, retries after $away ms if disconnected', async ({ os, away }) => {
  vi.useFakeTimers();
  h.platform.OS = os;
  h.ownerCurrent = true;
  h.epoch = 1;
  h.alerts = [];
  h.state.currentState = 'active';
  h.opened.mockResolvedValue({ type: 'opened' });
  let delivered = 0, starts = 0, done = false, stopped = false;
  h.request.mockImplementation(async ({ op }) => {
    if (op === 'capabilities') return { version: 1, encrypted: true, callback: 'desktop-loopback' };
    if (op === 'start') return { id: 'transaction' + ++starts, publicKey: 'a'.repeat(59) };
    if (op === 'status') return done ? { phase: 'succeeded' } : { phase: 'authorizing', offer: 'sealed' };
    if (op === 'callback') { delivered++; done = true; return { accepted: true }; }
    return {};
  });
  const mounted = render(view());
  let held = false;
  const stops: number[] = [];
  const bg = createBackgroundConnection({
    isBackground: () => h.state.currentState === 'background', releaseTopics: () => [],
    isHeld: () => held,
    graceMs: BACKGROUND_STOP_GRACE_MS, releaseWaitMs: 1000, suspendMs: 18000,
    shortKeepAliveMs: BACKGROUND_SHORT_KEEPALIVE_MS, canKeepAlive: () => os === 'ios',
    beginKeepAliveLease: async budgetMs => ({ granted: true, budgetMs, end() {} }),
    stop: () => { stops.push(Date.now()); stopped = true; },
    connect: () => { if (stopped) { stopped = false; h.epoch++; mounted.rerender(view()); } },
  });
  const native = { begin: vi.fn(async () => ({ id: 1, remainingMs: os === 'android' ? 20_000 : 30_000 })), end: vi.fn(async () => {}) };
  const adapter = createBackgroundWorkAdapter({ platform: os, native });
  h.work.mockImplementation(adapter.beginBackgroundWork);
  h.hold.mockImplementation(() => {
    held = true;
    bg.held();
    return () => { held = false; bg.unheld(); };
  });
  const attempt = async (ms: number, again = false) => {
    h.returned = Promise.withResolvers();
    fireEvent.click(screen.getByRole('button', { name: again ? 'plugins.retry' : 'Link' }));
    await act(async () => { await vi.dynamicImportSettled(); });
    await act(async () => vi.advanceTimersByTimeAsync(600).then(() => {}));
    expect(h.opened).toHaveBeenCalledTimes(starts);
    expect(starts).toBeGreaterThan(0);
    h.state.currentState = 'background';
    h.activity('background');
    bg.background({ allowShortKeepAlive: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(ms);
    });
    await act(async () => {
      h.returned.resolve({ state: h.stateId, code: 'synthetic-code' });
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(delivered).toBe(0);
    h.state.currentState = 'active';
    h.activity('active');
    bg.active();
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
  };
  try {
    await attempt(away);
    expect(held).toBe(false);
    if (away === 15_000) {
      expect(delivered).toBe(1);
      expect(stops).toHaveLength(0);
      expect(native.end).toHaveBeenCalledOnce();
      return;
    }
    expect(h.epoch).toBe(2);
    expect(h.alerts).toEqual([]);
    expect(delivered).toBe(0);
    expect(stops.length).toBeGreaterThan(0);
    expect(screen.getByText('plugins.authorizationDisconnected')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'plugins.retry' })).not.toBeNull();
    expect(native.end).toHaveBeenCalledOnce();
    h.ownerCurrent = false;
    fireEvent.click(screen.getByRole('button', { name: 'plugins.retry' }));
    expect(starts).toBe(1);
    h.ownerCurrent = true;
    await attempt(1000, true);
    expect(starts).toBe(2);
    expect(delivered).toBe(1);
    expect(h.request.mock.calls.filter(([op]) => op.op === 'callback').map(([op]) => op.id)).toEqual(['transaction2']);
    expect(native.end).toHaveBeenCalledTimes(2);
    expect(held).toBe(false);
    expect(screen.queryByRole('button', { name: 'plugins.cancel' })).toBeNull();
  } finally { bg.dispose(); }
});

it.each(['close', 'unmount', 'failure', 'owner', 'device'])('ends background work on %s, even with a late native grant', async kind => {
  vi.useFakeTimers();
  h.ownerCurrent = true;
  h.state.currentState = 'active';
  h.returned = Promise.withResolvers();
  h.opened.mockResolvedValue({ type: 'opened' });
  const release = vi.fn(), end = vi.fn();
  const work = Promise.withResolvers<{ budgetMs: number; end(): void }>();
  h.work.mockReturnValue(work.promise);
  h.hold.mockReturnValue(release);
  h.request.mockImplementation(async ({ op }) => {
    if (op === 'capabilities') return { version: 1, encrypted: true, callback: 'desktop-loopback' };
    if (op === 'start') return { id: 'transaction1', publicKey: 'a'.repeat(59) };
    return { phase: 'authorizing', offer: 'sealed' };
  });
  const mounted = render(view());
  fireEvent.click(screen.getByRole('button', { name: 'Link' }));
  await act(async () => { await vi.dynamicImportSettled(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  expect(h.opened).toHaveBeenCalledOnce();
  if (kind === 'close') fireEvent.click(screen.getByRole('button', { name: 'plugins.cancel' }));
  if (kind === 'unmount') mounted.unmount();
  if (kind === 'device') mounted.rerender(<PluginSetupNativeActions deviceId="other-desktop" disabled={false} request={request} />);
  if (kind === 'failure') h.returned.reject(new Error('cancelled'));
  if (kind === 'owner') h.ownerCurrent = false;
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  expect(release).toHaveBeenCalledOnce();
  work.resolve({ budgetMs: 25_000, end });
  await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
  expect(end).toHaveBeenCalledOnce();
  expect(release).toHaveBeenCalledOnce();
  expect(h.request.mock.calls.some(([op]) => op.op === 'callback')).toBe(false);
  expect(screen.queryByRole('button', { name: 'plugins.retry' })).toBeNull();
});
