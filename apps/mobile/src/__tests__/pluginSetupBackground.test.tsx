// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createBackgroundConnection, BACKGROUND_SHORT_KEEPALIVE_MS, BACKGROUND_STOP_GRACE_MS } from '../device-link/backgroundConnection';
import { createBackgroundWorkAdapter } from '../notifications/backgroundWorkAdapter';
import { PluginSetupNativeActions } from '../plugins/PluginSetupNativeActions';

const h = vi.hoisted(() => ({
  platform: { OS: 'android' }, state: { currentState: 'active' },
  activity: (_s: string) => {}, listeners: new Set<(s: string) => void>(), epoch: 1, alerts: [] as string[], ownerCurrent: true, hold: vi.fn<() => () => void>(),
  work: vi.fn<(ms: number) => Promise<{ budgetMs: number; end(): void }>>(),
  returned: Promise.withResolvers<unknown>(), opened: vi.fn(), request: vi.fn(),
  stateId: 'b'.repeat(43),
}));
vi.mock('@/notifications/backgroundWork', () => ({ beginBackgroundWork: (ms: number) => h.work(ms) }));
vi.mock('react-native', () => ({
  Platform: h.platform, AppState: Object.assign(h.state, {
    addEventListener: (_key: string, fn: typeof h.activity) => { h.listeners.add(fn); h.activity = s => [...h.listeners].forEach(listener => listener(s)); return { remove() { h.listeners.delete(fn); } }; },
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
vi.mock('@/components/AppText', () => ({ Text: 'span', TextInput: ({ value, onChangeText }: { value: string; onChangeText(text: string): void }) =>
  <input value={value} onChange={event => onChangeText(event.target.value)} /> }));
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
afterEach(() => { cleanup(); h.listeners.clear(); vi.useRealTimers(); vi.clearAllMocks(); });

const cases = (['android', 'ios'] as const).flatMap(os =>
  [15_000, 60_000, 120_000].map(away => ({ os, away })));
cases.push({ os: 'ios', away: 25_000 });
cases.push({ os: 'ios', away: 15_000, front: 30_000 } as (typeof cases)[number]);
it.each(cases)('keeps plugin authorization within the $os background grant, retries after $away ms if disconnected', async ({ os, away, front = 0 }: { os: 'android' | 'ios'; away: number; front?: number }) => {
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
  let held = false, holds = 0;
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
  const native = { begin: vi.fn(async () => ({ id: 1, remainingMs: front || away === 25_000 ? -1 : os === 'android' ? 20_000 : 30_000 })), end: vi.fn(async () => {}) };
  const adapter = createBackgroundWorkAdapter({ platform: os, native });
  h.work.mockImplementation(adapter.beginBackgroundWork);
  h.hold.mockImplementation(() => {
    holds++; held = true;
    bg.held();
    let released = false;
    return () => { if (released) return; released = true; if (--holds === 0) { held = false; bg.unheld(); } };
  });
  const attempt = async (ms: number, again = false) => {
    h.returned = Promise.withResolvers();
    fireEvent.click(screen.getByRole('button', { name: again ? 'plugins.retry' : 'Link' }));
    await act(async () => { await vi.dynamicImportSettled(); });
    await act(async () => vi.advanceTimersByTimeAsync(600).then(() => {}));
    expect(h.opened).toHaveBeenCalledTimes(starts);
    expect(starts).toBeGreaterThan(0);
    if (front && !again) await act(async () => { await vi.advanceTimersByTimeAsync(front); });
    h.state.currentState = 'background';
    h.activity('background');
    bg.background({ allowShortKeepAlive: true });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(0);
      if (ms === 25_000) {
        await vi.advanceTimersByTimeAsync(ms - 1);
        expect(held).toBe(true);
        await vi.advanceTimersByTimeAsync(1);
        expect(held).toBe(false);
        expect(native.end).toHaveBeenCalledOnce();
      } else await vi.advanceTimersByTimeAsync(ms);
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

it.each(['busy', 'after disconnect', 'both late', 'changed step', 'changed action', 'satisfied', 'cancelled',
  'terminal', 'disabled', 'unsupported', 'same revision replacement', 'waiting', 'verifying', 'account switched'] as const)(
  'revalidates the authorization step after reconnect: %s', async mode => {
    vi.useFakeTimers();
    h.platform.OS = 'ios';
    h.ownerCurrent = true;
    h.state.currentState = 'active';
    h.epoch = 1;
    h.returned = Promise.withResolvers();
    h.opened.mockResolvedValue({ type: 'opened' });
    h.hold.mockReturnValue(vi.fn());
    h.work.mockResolvedValue({ budgetMs: 25_000, end: vi.fn() });
    const revisions: number[] = [];
    h.request.mockImplementation(async ({ op, expectedRevision }) => {
      if (op === 'capabilities') return { version: 1, encrypted: true, callback: 'desktop-loopback' };
      if (op === 'start') {
        revisions.push(expectedRevision);
        return { id: 'transaction' + revisions.length, publicKey: 'a'.repeat(59) };
      }
      return revisions.length === 1 ? { phase: 'authorizing', offer: 'sealed' } : { phase: 'succeeded' };
    });
    const step = { ...request.steps[0], id: 'link-account' };
    const card = (revision: number, phase: string, current = step) => (
      <PluginSetupNativeActions deviceId="desktop" disabled={revision === 3 && mode === 'disabled'}
        request={{ ...request, revision, steps: [{ ...current, phase }],
          terminal: revision === 3 && mode === 'terminal', remoteOauth: revision !== 3 || mode !== 'unsupported' }} />
    );
    const mounted = render(card(1, 'pending'));
    fireEvent.click(screen.getByRole('button', { name: 'Link' }));
    await act(async () => { await vi.dynamicImportSettled(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(h.opened).toHaveBeenCalledOnce();
    const replacement = mode === 'changed step' || mode === 'same revision replacement'
      ? { ...step, id: 'other' }
      : mode === 'changed action' ? { ...step, action: { ...step.action, id: 'other' } } : step;
    const running = card(2, 'action_running');
    const latestPhase = mode === 'satisfied' || mode === 'cancelled' || mode === 'verifying' ? mode : mode === 'waiting' ? 'waiting_external' : 'failed';
    const latest = card(mode === 'same revision replacement' ? 1 : 3, latestPhase, replacement);
    if (mode !== 'both late' && mode !== 'same revision replacement') mounted.rerender(running);
    if (mode !== 'after disconnect' && mode !== 'both late' && mode !== 'account switched') mounted.rerender(latest);
    h.epoch++;
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(revisions).toEqual([1]);
    const retry = () => screen.queryByRole<HTMLButtonElement>('button', { name: 'plugins.retry' });
    if (mode === 'both late') mounted.rerender(running);
    if (mode === 'account switched') { h.ownerCurrent = false; mounted.rerender(latest); }
    if (mode === 'after disconnect' || mode === 'both late') {
      expect(retry()?.disabled ?? true).toBe(true);
      mounted.rerender(latest);
    }
    const allowed = mode === 'busy' || mode === 'after disconnect' || mode === 'both late';
    expect(retry()?.disabled ?? true).toBe(!allowed);
    const closed = ['changed step', 'changed action', 'satisfied', 'cancelled', 'terminal', 'unsupported', 'account switched'].includes(mode);
    expect(screen.queryByText('plugins.cancel') === null).toBe(closed);
    const button = retry();
    if (button) fireEvent.click(button);
    await act(async () => { await vi.advanceTimersByTimeAsync(600); });
    expect(revisions).toEqual(allowed ? [1, 3] : [1]);
    if (allowed) expect(screen.queryByText('plugins.cancel')).toBeNull();
  },
);

it.each([
  { mode: 'satisfied', lost: true, closed: true },
  { mode: 'removed', lost: true, closed: true },
  { mode: 'satisfied', lost: false, closed: true },
  { mode: 'failed', lost: true, closed: false },
  { mode: 'pending', lost: false, closed: false },
] as const)('rechecks the latest card after a retry ends: $mode, reply lost $lost', async ({ mode, lost, closed }) => {
  vi.useFakeTimers();
  h.platform.OS = 'ios';
  h.ownerCurrent = true;
  h.state.currentState = 'active';
  h.epoch = 1;
  h.alerts = [];
  h.returned = Promise.withResolvers();
  h.opened.mockResolvedValue({ type: 'opened' });
  h.hold.mockReturnValue(vi.fn());
  h.work.mockResolvedValue({ budgetMs: 25_000, end: vi.fn() });
  const revisions: number[] = [];
  h.request.mockImplementation(async ({ op, expectedRevision }) => {
    if (op === 'capabilities') return { version: 1, encrypted: true, callback: 'desktop-loopback' };
    if (op === 'start') {
      revisions.push(expectedRevision);
      return { id: 'transaction' + revisions.length, publicKey: 'a'.repeat(59) };
    }
    return { phase: 'authorizing', offer: 'sealed' };
  });
  const step = { ...request.steps[0], id: 'link-account' };
  const other = { ...step, id: 'other-account', title: 'Other', action: { ...step.action, id: 'other' } };
  const card = (revision: number, phase: string) => (
    <PluginSetupNativeActions deviceId="desktop" disabled={false}
      request={{ ...request, revision, steps: phase === 'removed' ? [other] : [{ ...step, phase }, other] }} />
  );
  const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(600); });
  const retry = () => screen.queryByRole<HTMLButtonElement>('button', { name: 'plugins.retry' });
  const otherStep = () => screen.getByRole<HTMLButtonElement>('button', { name: 'Other' });
  const mounted = render(card(1, 'pending'));
  fireEvent.click(screen.getByRole('button', { name: 'Link' }));
  await act(async () => { await vi.dynamicImportSettled(); });
  await settle();
  h.epoch++;
  await settle();
  h.returned = Promise.withResolvers();
  fireEvent.click(retry()!);
  await settle();
  expect(revisions).toEqual([1, 1]);
  expect(retry()).toBeNull();
  if (mode !== 'pending') mounted.rerender(card(2, mode));
  await settle();
  expect(screen.queryByText('plugins.cancel')).not.toBeNull();
  if (lost) h.epoch++;
  else h.returned.reject(new Error('cancelled'));
  await settle();
  expect(h.alerts).toEqual(lost ? [] : ['plugins.actionFailed']);
  expect(screen.queryByText('plugins.cancel') === null).toBe(closed);
  expect(otherStep().disabled).toBe(!closed);
  expect(revisions).toEqual([1, 1]);
  if (closed) return;
  expect(retry()?.disabled).toBe(false);
  fireEvent.click(retry()!);
  await settle();
  expect(revisions).toEqual([1, 1, mode === 'pending' ? 1 : 2]);
});

const openPage = async (os: 'android' | 'ios') => {
  vi.useFakeTimers();
  h.platform.OS = os;
  h.ownerCurrent = true;
  h.state.currentState = 'active';
  h.epoch = 1;
  h.returned = Promise.withResolvers();
  h.opened.mockResolvedValue({ type: 'opened' });
  const release = vi.fn(), end = vi.fn();
  h.hold.mockReturnValue(release);
  h.work.mockImplementation(async budgetMs => ({ budgetMs, end }));
  h.request.mockImplementation(async ({ op }) => {
    if (op === 'capabilities') return { version: 1, encrypted: true, callback: 'desktop-loopback' };
    if (op === 'start') return { id: 'transaction', publicKey: 'a'.repeat(59) };
    return { phase: 'authorizing', offer: 'sealed' };
  });
  const mounted = render(view());
  fireEvent.click(screen.getByRole('button', { name: 'Link' }));
  await act(async () => { await vi.dynamicImportSettled(); });
  await act(async () => { await vi.advanceTimersByTimeAsync(600); });
  expect(h.hold).toHaveBeenCalledOnce();
  const appState = async (state: string, ms: number) => {
    h.state.currentState = state;
    await act(async () => { h.activity(state); await vi.advanceTimersByTimeAsync(ms); });
  };
  return { mounted, release, end, appState };
};

it('restarts the iOS background limit on every switch and never runs two', async () => {
  const { release, appState } = await openPage('ios');
  await appState('active', 30_000);
  for (let turn = 0; turn < 3; turn++) {
    await appState('background', 20_000);
    await appState('inactive', 1_000);
    await appState('active', 5_000);
  }
  await appState('background', 10_000);
  await appState('background', 24_999);
  expect(release).not.toHaveBeenCalled();
  await act(async () => { await vi.advanceTimersByTimeAsync(1); });
  expect(release).toHaveBeenCalledOnce();
});

it('leaves the Android hold untouched by app switches', async () => {
  const { release, appState } = await openPage('android');
  await appState('background', 120_000);
  expect(release).not.toHaveBeenCalled();
});

it.each(['cancel', 'unmount', 'device', 'success'])('clears the iOS background limit on %s', async kind => {
  const { mounted, release, end, appState } = await openPage('ios');
  const listening = h.listeners.size;
  const started = vi.spyOn(globalThis, 'setTimeout'), cleared = vi.spyOn(globalThis, 'clearTimeout');
  await appState('background', 5_000);
  const limit = started.mock.results[started.mock.calls.findIndex(([, delay]) => delay === 25_000)]?.value;
  expect(limit).toBeDefined();
  if (kind === 'success') {
    h.request.mockImplementation(async () => ({ phase: 'succeeded' }));
    await appState('active', 1_000);
    await act(async () => { h.returned.resolve({ state: h.stateId, code: 'synthetic-code' }); await vi.advanceTimersByTimeAsync(1_000); });
  } else {
    if (kind === 'cancel') fireEvent.click(screen.getByRole('button', { name: 'plugins.cancel' }));
    if (kind === 'unmount') mounted.unmount();
    if (kind === 'device') mounted.rerender(<PluginSetupNativeActions deviceId="other-desktop" disabled={false} request={request} />);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
  }
  expect(release).toHaveBeenCalledOnce();
  expect(end).toHaveBeenCalledOnce();
  expect(h.listeners.size).toBeLessThan(listening);
  expect(cleared.mock.calls.some(([id]) => id === limit)).toBe(true);
  started.mockRestore();
  cleared.mockRestore();
});

const settle = () => act(async () => { await vi.advanceTimersByTimeAsync(600); });
const button = (name: string) => screen.queryByRole<HTMLButtonElement>('button', { name });
const hint = () => screen.queryByText('plugins.authorizationDisconnected');
const inputs = () => [...document.querySelectorAll('input')];
const values = () => inputs().map(input => input.value);
const fill = () => inputs().forEach(input => fireEvent.change(input, { target: { value: 'typed' } }));
const linked = { ...request.steps[0], id: 'link-account' };
const forms = [
  ['secret', { kind: 'inline_form', id: 'form', form: { fields: [{ label: 'Key', maxLength: 100 }] } }],
  ['connection', { kind: 'manage_connection', id: 'manage_connection:connection:main' }],
] as const;
const stepCard = (revision: number, phase: string, action: object = linked.action) => (
  <PluginSetupNativeActions deviceId="desktop" disabled={false} request={{ ...request, remoteSecret: true,
    remoteConnection: true, revision, steps: [{ ...linked, action, phase }] }} />
);
const open = async () => {
  fireEvent.click(button('Link')!);
  await act(async () => { await vi.dynamicImportSettled(); });
  await settle();
};
const save = async () => {
  fill();
  fireEvent.click(button('plugins.saveConfiguration')!);
  await settle();
};
function host(start: () => unknown = () => ({ id: 'transaction', publicKey: 'a'.repeat(59) })) {
  vi.useFakeTimers();
  h.platform.OS = 'ios';
  h.ownerCurrent = true;
  h.state.currentState = 'active';
  h.epoch = 1;
  h.alerts = [];
  h.returned = Promise.withResolvers();
  h.opened.mockResolvedValue({ type: 'opened' });
  h.hold.mockReturnValue(vi.fn());
  h.work.mockResolvedValue({ budgetMs: 25_000, end: vi.fn() });
  const starts = vi.fn(start);
  h.request.mockImplementation(async ({ op }) => {
    if (op === 'capabilities') return { version: 1, encrypted: true, callback: 'desktop-loopback',
      secretSubmission: true, connectionSubmission: true };
    return op === 'start' ? starts() : { phase: 'authorizing', offer: 'sealed' };
  });
  return starts;
}

it('shows the disconnect hint only for the latest sent attempt and keeps an unfinished step open', async () => {
  const starts = host();
  const mounted = render(stepCard(1, 'pending'));
  const retry = async () => {
    h.returned = Promise.withResolvers();
    fireEvent.click(button('plugins.retry')!);
    await settle();
  };
  await open();
  mounted.rerender(stepCard(2, 'action_running'));
  h.epoch++;
  await settle();
  mounted.rerender(stepCard(3, 'failed'));
  h.state.currentState = 'inactive';
  await retry();
  expect(starts).toHaveBeenCalledOnce();
  expect(hint()).not.toBeNull();
  h.state.currentState = 'active';
  await retry();
  mounted.rerender(stepCard(4, 'action_running'));
  h.returned.reject(new Error('cancelled'));
  await settle();
  expect(h.alerts).toEqual(['plugins.actionFailed']);
  expect(hint()).toBeNull();
  expect(button('plugins.retry')!.disabled).toBe(true);
  mounted.rerender(stepCard(5, 'failed'));
  await retry();
  h.epoch++;
  await settle();
  expect(starts).toHaveBeenCalledTimes(3);
  expect(hint()).not.toBeNull();
  expect(button('plugins.retry')!.disabled).toBe(false);
});

it('closes the sheet when the step finished before an ordinary authorization failure', async () => {
  host();
  const mounted = render(stepCard(1, 'pending'));
  await open();
  mounted.rerender(stepCard(2, 'satisfied'));
  h.returned.reject(new Error('cancelled'));
  await settle();
  expect(h.alerts).toEqual(['plugins.actionFailed']);
  expect(button('plugins.cancel')).toBeNull();
});

it.each(forms)('keeps the %s form ready to save again when the card did not change', async (_kind, action) => {
  const starting = Promise.withResolvers<unknown>();
  const starts = host(() => starting.promise);
  render(stepCard(1, 'pending', action));
  await open();
  await save();
  starting.reject(new Error('host failed'));
  await settle();
  expect(values().join('')).toBe('');
  fill();
  expect(values()).toEqual(inputs().map(() => 'typed'));
  await save();
  expect(starts).toHaveBeenCalledTimes(2);
  expect(button('plugins.cancel')).not.toBeNull();
});

it.each(forms)('closes the %s form when the card moved during a failed save, with or without a disconnect', async (_kind, action) => {
  for (const lost of [false, true]) {
    const starting = Promise.withResolvers<unknown>();
    host(() => starting.promise);
    const mounted = render(stepCard(1, 'pending', action));
    await open();
    await save();
    mounted.rerender(stepCard(3, 'failed', action));
    expect(button('plugins.cancel')).not.toBeNull();
    if (lost) h.epoch++;
    starting.reject(new Error('host failed'));
    await settle();
    expect(h.alerts).toEqual(['plugins.actionFailed']);
    expect(button('plugins.cancel')).toBeNull();
    await open();
    expect(values().join('')).toBe('');
    mounted.unmount();
  }
});
