// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import { ProviderAccountUsageModule } from '../components/settings/ProviderAccountUsageModule';

vi.mock('react-i18next', async original => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string, values: Record<string, unknown> = {}) => [key.replace('providerAccountUsage.', ''), ...Object.values(values)].join(' ') }),
}));

const now = Date.now();
let sequence = 0;
const listeners = new Set<() => void>();
let result: unknown;
const read = vi.fn(async (_input: { providerId: string; forceRefresh: boolean }) => result);
const upstream = 'https://ai-gateway.vercel.sh/v1';
const mkProvider = (extra: object = {}) => ({
  id: `gateway-${++sequence}`, name: 'Gateway', source: 'user', connected: true, auth: { method: 'apiKey' }, access: { kind: 'api' },
  agents: ['codex'], models: {}, routing: { codex: { upstream, authStrategy: 'api-key-header', catalogPresetId: 'vercel-ai-gateway' } }, ...extra,
}) as ProviderView;
const ready = (snapshot: object, extra: object = {}) => ({ status: 'ready', stale: false, agent: 'codex', ...extra,
  snapshot: { kind: 'vercel-gateway-credits', balance: '95.50', tokenPass: null, fetchedAt: now, ...snapshot } });

beforeEach(() => {
  read.mockReset().mockImplementation(async () => result);
  listeners.clear();
  Object.assign(window, { electronAPI: { maker: { fetchProviderAccountUsage: read, onProvidersChanged: (listener: () => void) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  } } } });
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
const card = () => screen.getByTestId('provider-usage-module');
const retry = () => screen.queryByRole<HTMLButtonElement>('button', { name: 'deepSeek.refresh' });

it('shows only the confirmed amounts, window use and reset times', async () => {
  result = ready({ tokenPass: { remaining: '0', resetsAt: now + 86_400_000,
    window: { used: '0.0042', limit: '20', resetsAt: now + 3_600_000 } } });
  render(<ProviderAccountUsageModule provider={mkProvider()} />);
  await screen.findByText('vercel.balance $95.50');
  expect(screen.getByText('vercel.passRemaining $0.00')).toBeTruthy();
  expect(screen.getByText('vercel.windowUsed $0.0042 $20.00')).toBeTruthy();
  expect(screen.getByText(/^vercel\.passResetsAt /)).toBeTruthy();
  expect(screen.getByText(/^vercel\.windowResetsAt /)).toBeTruthy();
  expect(screen.queryByRole('progressbar')).toBeNull();
  expect(card().textContent).not.toContain('%');
  expect(screen.getByText(/^deepSeek\.lastSuccessfulRead /).getAttribute('datetime')).toBe(new Date(now).toISOString());
  expect(retry()).toBeNull();
});

it.each([['0', '$0.00'], ['-0.02', '-$0.02'], ['0.000001', '$0.000001']])('formats balance %s without losing it', async (balance, text) => {
  result = ready({ balance });
  render(<ProviderAccountUsageModule provider={mkProvider()} />);
  await screen.findByText(`vercel.balance ${text}`);
  expect(card().textContent).not.toContain('vercel.pass');
  expect(retry()).toBeNull();
});

it('marks an unreadable or elapsed pass as unknown rather than zero', async () => {
  result = ready({ tokenPass: { remaining: null, resetsAt: null, window: null } });
  const view = render(<ProviderAccountUsageModule provider={mkProvider()} />);
  await screen.findByText('vercel.passUnreadable');
  expect(card().textContent).not.toContain('$0');
  expect(retry()).toBeNull();
  result = ready({ tokenPass: { remaining: '3', resetsAt: now - 1000, window: { used: '1', limit: '2', resetsAt: now - 1000 } } });
  view.rerender(<ProviderAccountUsageModule provider={mkProvider()} />);
  await screen.findByText('vercel.passUnreadable');
  expect(card().textContent).not.toMatch(/\$3|vercel\.window|ResetsAt/);
  expect(retry()).toBeNull();
});

it('distinguishes a failed first read from a stale amount', async () => {
  result = { status: 'unavailable', error: 'server', usageKind: 'vercel-gateway-credits' };
  const view = render(<ProviderAccountUsageModule provider={mkProvider()} />);
  await screen.findByText('error.server');
  expect(card().textContent).not.toContain('$');
  result = ready({}, { stale: true, error: 'server' });
  view.rerender(<ProviderAccountUsageModule provider={mkProvider()} />);
  await screen.findByText('deepSeek.refreshFailed');
  expect(card().textContent).toContain('$95.50');
});

it('does not read for remote pages, disconnected accounts or custom connections', () => {
  result = ready({});
  const remote = vi.fn(async () => result as never);
  const custom = { codex: { upstream, authStrategy: 'api-key-header' } };
  const view = render(<ProviderAccountUsageModule provider={mkProvider()} reader={remote} />);
  for (const extra of [{ connected: false }, { suspended: true }, { removed: true }, { routing: custom }]) {
    expect(view.container.textContent).toBe('');
    view.rerender(<ProviderAccountUsageModule provider={mkProvider(extra)} />);
  }
  expect(view.container.textContent).toBe('');
  expect(remote).not.toHaveBeenCalled();
  expect(read).not.toHaveBeenCalled();
});

const pending = () => new Promise<never>(() => {});
const settle = () => act(async () => { await Promise.resolve(); });
const providersChanged = () => act(async () => { for (const listener of [...listeners]) listener(); });
const failed = (error: string, extra: object = {}) => ({ status: 'unavailable', error, usageKind: 'vercel-gateway-credits', ...extra });

it('refreshes a current balance silently without offering a manual refresh', async () => {
  vi.useFakeTimers();
  let finish!: (value: unknown) => void;
  read.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  render(<ProviderAccountUsageModule provider={mkProvider()} />);
  await settle();
  expect(read).toHaveBeenCalledOnce();
  expect(card().textContent).toContain('quotaCard.waiting');
  expect(screen.queryAllByRole('button')).toEqual([]);
  await act(async () => finish(ready({ balance: '111' })));
  expect(card().textContent).toContain('$111.00');
  expect(screen.queryAllByRole('button')).toEqual([]);
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(read).toHaveBeenCalledTimes(2);
  expect(read.mock.lastCall?.[0].forceRefresh).toBe(false);
  expect(card().textContent).toContain('$111.00');
  expect(screen.queryAllByRole('button')).toEqual([]);
  await act(async () => finish(ready({ balance: '0' })));
  expect(card().textContent).toContain('$0.00');
  expect(screen.queryAllByRole('button')).toEqual([]);
});

it.each([
  ['a failed first read', failed('server'), 'error.server', false],
  ['a rejected key', failed('auth'), 'error.auth', false],
  ['a first read in cooldown', failed('throttled', { retryAt: now + 60_000 }), 'error.throttled', false],
  ['an expired amount', ready({}, { stale: true }), 'vercel.balance $95.50', true],
  ['an amount kept after a failure', ready({}, { stale: true, error: 'server' }), 'deepSeek.refreshFailed', true],
  ['an amount kept in cooldown', ready({}, { stale: true, error: 'rate-limited', retryAt: now + 60_000 }), 'deepSeek.refreshFailed', true],
])('offers a retry for %s until a current balance returns', async (_name, state, text, keepsAmount) => {
  result = state;
  render(<ProviderAccountUsageModule provider={mkProvider()} />);
  await screen.findByText(text);
  let finish!: (value: unknown) => void;
  read.mockImplementation(() => new Promise(resolve => { finish = resolve; }));
  for (const next of [state, ready({ balance: '12' })]) {
    expect(retry()?.disabled).toBe(false);
    fireEvent.click(retry()!);
    expect(read.mock.lastCall?.[0].forceRefresh).toBe(true);
    expect(retry()?.disabled).toBe(true);
    expect(card().textContent?.includes('$95.50')).toBe(keepsAmount);
    await act(async () => finish(next));
  }
  expect(read).toHaveBeenCalledTimes(3);
  expect(card().textContent).toContain('$12.00');
  expect(card().textContent).not.toContain('refreshFailed');
  expect(retry()).toBeNull();
});

it('offers a retry when a silent refresh fails and withdraws it after a silent recovery', async () => {
  vi.useFakeTimers();
  result = ready({ balance: '111' });
  render(<ProviderAccountUsageModule provider={mkProvider()} />);
  await settle();
  expect(retry()).toBeNull();
  read.mockImplementationOnce(async () => { throw new Error('fixture'); });
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(card().textContent).toContain('$111.00');
  expect(card().textContent).toContain('deepSeek.refreshFailed');
  expect(retry()?.disabled).toBe(false);
  await act(() => vi.advanceTimersByTimeAsync(60_000));
  expect(read).toHaveBeenCalledTimes(3);
  expect(card().textContent).not.toContain('deepSeek.refreshFailed');
  expect(retry()).toBeNull();
});

it('drops the retry of an earlier key while the new key loads', async () => {
  result = ready({ balance: '111' }, { stale: true, error: 'server' });
  render(<ProviderAccountUsageModule provider={mkProvider()} />);
  await screen.findByText('deepSeek.refreshFailed');
  expect(retry()).not.toBeNull();
  read.mockImplementation(pending);
  await providersChanged();
  expect(card().textContent).not.toContain('$');
  expect(retry()).toBeNull();
});

it.each([
  ['loads', pending],
  ['rejects', async () => { throw new Error('fixture'); }],
  ['is refused', async () => ({ status: 'unavailable', error: 'auth', usageKind: 'vercel-gateway-credits' })],
] as const)('never reopens with the amount of an earlier key while the read %s', async (_name, next) => {
  const provider = mkProvider();
  result = ready({ balance: '111' });
  const view = render(<ProviderAccountUsageModule provider={provider} />);
  await screen.findByText('vercel.balance $111.00');
  view.unmount();
  await providersChanged();
  read.mockImplementation(next);
  render(<ProviderAccountUsageModule provider={provider} />);
  expect(card().textContent).not.toContain('$');
  await settle();
  expect(card().textContent).not.toContain('$');
  read.mockImplementation(async () => ready({ balance: '222' }));
  await providersChanged();
  await screen.findByText('vercel.balance $222.00');
});

it.each([
  ['disconnecting', { connected: false }],
  ['suspending', { suspended: true }],
  ['using another address', { routing: { codex: { upstream: 'https://example.invalid/v1', authStrategy: 'api-key-header' } } }],
])('forgets the amount after %s and returning in the same card', async (_name, extra) => {
  const provider = mkProvider();
  result = ready({ balance: '111' });
  const view = render(<ProviderAccountUsageModule provider={provider} />);
  await screen.findByText('vercel.balance $111.00');
  view.rerender(<ProviderAccountUsageModule provider={{ ...provider, ...extra } as ProviderView} />);
  expect(view.container.textContent).toBe('');
  await providersChanged();
  read.mockImplementation(pending);
  view.rerender(<ProviderAccountUsageModule provider={provider} />);
  expect(card().textContent).not.toContain('$');
  await settle();
  expect(card().textContent).not.toContain('$');
});

it('forgets the amount and ignores its late read when the key changes in an open card', async () => {
  result = ready({ balance: '111' }, { stale: true, error: 'server' });
  render(<ProviderAccountUsageModule provider={mkProvider()} />);
  await screen.findByText('vercel.balance $111.00');
  let late!: (value: unknown) => void;
  read.mockImplementationOnce(() => new Promise(resolve => { late = resolve; })).mockImplementation(pending);
  fireEvent.click(screen.getByRole('button', { name: 'deepSeek.refresh' }));
  await providersChanged();
  await act(async () => late(result));
  expect(card().textContent).not.toContain('$');
});

it('switches between connections without carrying an amount over', async () => {
  const [first, second] = [mkProvider(), mkProvider()];
  result = ready({ balance: '111' });
  const view = render(<ProviderAccountUsageModule provider={first} />);
  await screen.findByText('vercel.balance $111.00');
  read.mockImplementation(pending);
  for (const provider of [second, first]) {
    view.rerender(<ProviderAccountUsageModule provider={provider} />);
    await settle();
    expect(card().textContent).not.toContain('$');
  }
});
