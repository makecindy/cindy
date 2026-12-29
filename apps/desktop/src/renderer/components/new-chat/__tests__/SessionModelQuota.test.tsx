// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { SessionModelQuota } from '../SessionModelQuota';
import { SessionSubscriptionAccountProvider } from '../SessionSubscriptionAccount';

vi.mock('react-i18next', async original => ({
  ...await original<typeof import('react-i18next')>(),
  useTranslation: () => ({ t: (key: string, values?: Record<string, unknown>) =>
    key === 'quotaCard.remainingPercent' ? `Remaining ${values?.percent}%` : values?.remaining ?? key }),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function reading(routeProviderId: string, usedPercent: number, resetsAt: number, member = {}) {
  return { providerId: 'openai', state: 'bound', routeProviderId, account: {
    isDefault: false, number: 1, paused: false, status: 'ready', ...member,
    usage: { codex: { buckets: { codex: { primary: { usedPercent, windowMinutes: 300, resetsAt } } } } },
  } };
}

function composer(providerId: string, deviceId: string | null = null) {
  return <SessionSubscriptionAccountProvider providerId="openai" routeProviderId={providerId}
    deviceId={deviceId} sessionId="test-quota" nativeSessionId={null}>
    <SessionModelQuota id="details" modelId="gpt-6" providerId={providerId} deviceId={deviceId} compact={false} />
  </SessionSubscriptionAccountProvider>;
}

it('waits for the selected source on switch and ignores a late response and an unconfirmed cached account', async () => {
  const reset = Date.now() / 1000 + 600;
  const late = Promise.withResolvers<unknown>();
  const sessionAccount = vi.fn().mockResolvedValueOnce(reading('openai-sub-a', 21, reset))
    .mockReturnValueOnce(late.promise).mockResolvedValueOnce(null)
    .mockResolvedValueOnce(reading('openai-sub-b', 99.8, reset));
  vi.stubGlobal('electronAPI', { subscriptionAccounts: { sessionAccount } });
  const view = render(composer('openai-sub-a'));
  await act(async () => {});
  expect(view.getByText('Remaining 79%')).toBeTruthy();
  view.rerender(composer('openai-sub-b'));
  expect(view.container.textContent).toBe('');
  view.rerender(composer('openai-sub-a'));
  await act(async () => late.resolve(reading('openai-sub-b', 100, reset)));
  expect(view.container.textContent).toBe('');
  view.rerender(composer('openai-sub-b'));
  await act(async () => {});
  expect(view.getByText('Remaining <1%')).toBeTruthy();
  expect(sessionAccount).toHaveBeenCalledTimes(4);
});

it('clears a real zero on reset without requesting another account read', async () => {
  vi.useFakeTimers();
  const sessionAccount = vi.fn().mockResolvedValue(reading('openai', 100, Date.now() / 1000 + 2));
  vi.stubGlobal('electronAPI', { subscriptionAccounts: { sessionAccount } });
  const view = render(composer('openai'));
  await act(async () => {});
  expect(view.getByText('Remaining 0%')).toBeTruthy();
  act(() => vi.advanceTimersByTime(2001));
  expect(view.container.textContent).toBe('');
  expect(sessionAccount).toHaveBeenCalledTimes(1);
});

it('omits stale, missing and non-subscription usage and never queries a shared task host', async () => {
  const reset = Date.now() / 1000;
  const sessionAccount = vi.fn().mockResolvedValueOnce(reading('openai', 100, reset - 600))
    .mockResolvedValueOnce(reading('openai-sub-key', 100, reset + 600, { kind: 'apiKey' }))
    .mockResolvedValueOnce({ providerId: 'openai', state: 'unavailable' });
  const invoke = vi.fn();
  vi.stubGlobal('electronAPI', { subscriptionAccounts: { sessionAccount }, deviceLink: { invoke, onPresenceChanged: () => vi.fn(), onStatusChanged: () => vi.fn() } });
  const view = render(composer('openai'));
  for (const source of ['openai', 'openai-sub-key', 'openai']) {
    view.rerender(composer(source));
    await act(async () => {});
    expect(view.container.textContent).toBe('');
  }
  view.rerender(composer('openai', sharedTaskHostPeer('shared-task', 'device')));
  await act(async () => {});
  expect(view.container.textContent).toBe('');
  expect(invoke).not.toHaveBeenCalled();
});

it('hides the previous member while a same-source account change is being resolved', async () => {
  const reset = Date.now() / 1000 + 600;
  const pending = Promise.withResolvers<unknown>();
  const sessionAccount = vi.fn().mockResolvedValueOnce(reading('openai', 50, reset)).mockReturnValueOnce(pending.promise);
  const onChanged = vi.fn((_listener: (event: { providerId: string }) => void) => vi.fn());
  vi.stubGlobal('electronAPI', { subscriptionAccounts: { sessionAccount, onChanged } });
  const view = render(composer('openai'));
  await act(async () => {});
  expect(view.getByText('Remaining 50%')).toBeTruthy();
  act(() => onChanged.mock.calls[0]![0]({ providerId: 'openai' }));
  expect(view.container.textContent).toBe('');
  await act(async () => pending.resolve(reading('openai', 20, reset, { number: 2 })));
  expect(view.getByText('Remaining 80%')).toBeTruthy();
  expect(sessionAccount).toHaveBeenCalledTimes(2);
});

it('uses the selected model bucket and drops an exhausted short window at its reset', async () => {
  vi.useFakeTimers();
  const now = Date.now() / 1000;
  const current = reading('openai', 15, now + 3600);
  const sessionAccount = vi.fn().mockResolvedValue({
    ...current, account: { ...current.account, usage: { codex: { buckets: {
      ...current.account.usage.codex.buckets,
      special: {
        limitName: 'gpt-6',
        primary: { usedPercent: 100, windowMinutes: 300, resetsAt: now + 1 },
        secondary: { usedPercent: 36, windowMinutes: 10080, resetsAt: now + 600 },
      },
    } } } },
  });
  vi.stubGlobal('electronAPI', { subscriptionAccounts: { sessionAccount } });
  const view = render(composer('openai'));
  await act(async () => {});
  expect(view.getByText('Remaining 0%')).toBeTruthy();
  expect(document.getElementById('details')?.textContent).toContain('64%');
  act(() => vi.advanceTimersByTime(1001));
  expect(view.getByText('Remaining 64%')).toBeTruthy();
});

it('shows the bound Claude subscription and removes the number for a hidden task', async () => {
  const sessionAccount = vi.fn().mockResolvedValue({
    providerId: 'anthropic', state: 'bound', account: {
      number: 1, isDefault: true, status: 'ready', paused: false,
      usage: { claude: { sevenDay: { utilization: 25, resetsAt: Date.now() / 1000 + 3600 } } },
    },
  });
  vi.stubGlobal('electronAPI', { subscriptionAccounts: { sessionAccount } });
  const renderTask = (visible: boolean) => (
    <SessionSubscriptionAccountProvider providerId="anthropic" deviceId={null} viewVisible={visible}
      sessionId="claude-quota" nativeSessionId={null}>
      <SessionModelQuota id="details" modelId="sonnet" providerId="anthropic" compact />
    </SessionSubscriptionAccountProvider>
  );
  const view = render(renderTask(true));
  await act(async () => {});
  expect(view.container.querySelector('[data-quota-left-pie="75"]')).toBeTruthy();
  view.rerender(renderTask(false));
  expect(view.container.textContent).toBe('');
});
