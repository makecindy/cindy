// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import enMessages from '@/i18n/locales/en/common.json';
import zhMessages from '@/i18n/locales/zh-CN/common.json';
import { toast } from '@/lib/toast';
import type { SubscriptionPoolView } from '../../../../shared/subscriptionAccounts';

const confirmPlacement = vi.hoisted(() => vi.fn<(options: unknown) => Promise<boolean>>(async () => true));
let quotaMessages: typeof enMessages.quotaCard | typeof zhMessages.quotaCard | undefined;
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en', resolvedLanguage: 'en' },
    t: (key: string, options: Record<string, unknown> = {}) =>
      key === 'quotaCard.remainingPercent' && quotaMessages ? quotaMessages.remainingPercent.replace('{{percent}}', String(options.percent))
        : key === 'quotaCard.modelWeeklyLabel' ? `${String(options.model)} weekly`
        : key === 'subscriptionAccounts.loginExpiresInDays' ? `Expires in about ${options.days} days`
          : key === 'subscriptionAccounts.loginAccountAria' ? `Sign in again to ${options.name}` : key,
  }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: confirmPlacement }),
}));

import { SubscriptionAccountsSection, SubscriptionPoolViewCache } from '../SubscriptionAccountsSection';
import { ExistingSubscriptionLogins } from '../ExistingSubscriptionLogins';
import { MergeProviderButton, placementErrorKey, useMoveSubscriptionAccount, type PlacementTarget } from '../SubscriptionPlacement';
import { createIpcError } from '../../../../shared/ipc-errors';
import { computeSettingsAccountsPool, PoolQuotaSummaryBanner, settingsAccountQuotaModel } from '../SubscriptionCapacityStrip';
import { extractAccountQuotaState } from '@cindy/maker-shared/quota-pool-math';

const resetsAt = Date.now() / 1000 + 3600;
const view: SubscriptionPoolView = {
  providerId: 'anthropic',
  configured: true,
  strategy: 'expiring',
  accounts: [
    { id: 'default', paused: false, limit: 4, weight: 1, directory: '/home/.claude', status: 'ready', running: 0, identity: 'first@example.test',
      plan: 'max', planTier: 'max_20x', usage: { claude: { source: 'oauth-endpoint', updatedAt: Date.now(),
        fiveHour: { utilization: 10, resetsAt }, sevenDay: { utilization: 20, resetsAt }, scoped: [] } } },
    {
      id: 'cindy-owner-second',
      paused: false,
      limit: 4,
      limitSet: true,
      weight: 1,
      directory: '/home/.claude-second',
      status: 'ready',
      running: 0,
      identity: 'second@example.test',
      usage: {
        claude: {
          source: 'oauth-endpoint',
          updatedAt: Date.now(),
          fiveHour: { utilization: 30, resetsAt },
          sevenDay: { utilization: 40, resetsAt },
          scoped: [{ modelId: 'claude-fable', modelDisplayName: 'Fable', utilization: 16, resetsAt }],
        },
      },
    },
  ],
};

it('counts each verified plugin login once in the settings quota pool', () => {
  const now = Date.UTC(2026, 11, 5);
  const available = {
    ...view.accounts[0]!, id: 'available', label: 'Same label', accountKey: 'verified-a',
    usage: { plugin: { updatedAt: now, windows: [{ label: 'weekly', windowMinutes: 10_080, remainingPercent: 100 }] } },
  };
  const duplicate = { ...available, id: 'same-login-other-directory' };
  const exhausted = {
    ...available, id: 'exhausted', accountKey: 'verified-b',
    usage: { plugin: { updatedAt: now, windows: [{ label: 'weekly', windowMinutes: 10_080, remainingPercent: 0 }] } },
  };
  const family = 'acp-plugin:agy:antigravity';
  for (const rows of [[available, duplicate, exhausted], [exhausted, duplicate, available]]) {
    const result = computeSettingsAccountsPool(rows, family, now);
    expect(result).toMatchObject({ measuredMemberCount: 2, usableNowPercent: 50 });
  }
  expect(computeSettingsAccountsPool([available, duplicate], family, now)).toBeNull();
  const unverified = { ...duplicate, accountKey: undefined };
  expect(computeSettingsAccountsPool([available, unverified, exhausted], family, now)).toMatchObject({ measuredMemberCount: 3 });
});

it.each(['gemini-4-neon', 'MODEL_PLACEHOLDER_M37'])('scopes Antigravity settings pool banner and account summary to Gemini model %s without Claude/GPT leakage', (geminiModelId) => {
  const now = Date.UTC(2026, 11, 5);
  const family = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  const makeAgy = (id: string, accountKey: string, geminiLeft: number | null, claudeLeft: number) => ({
    ...view.accounts[0]!,
    id,
    label: id,
    accountKey,
    usage: {
      plugin: {
        updatedAt: now,
        windows: [
          ...(geminiLeft === null
            ? []
            : [{ label: 'Gemini Models · weekly', windowMinutes: 10_080, remainingPercent: geminiLeft, resetsAt: now + 5 * 86_400_000, models: [geminiModelId] }]),
          { label: 'Claude and GPT models · weekly', windowMinutes: 10_080, remainingPercent: claudeLeft, resetsAt: now + 2 * 86_400_000, models: ['claude-opus-4-6-thinking'] },
        ],
      },
    },
  });
  const first = makeAgy('sub1', 'fp-1', 80, 0);
  const second = makeAgy('sub2', 'fp-2', 100, 0);
  const claudeOnly = makeAgy('sub3', 'fp-3', null, 0);
  const accounts = [first, second, claudeOnly];
  const pool = computeSettingsAccountsPool(accounts, family, now);
  expect(pool).toMatchObject({ measuredMemberCount: 2, usableNowPercent: 90 });
  expect(pool?.recovery.waves.map((wave) => wave.atMs)).not.toContain(now + 2 * 86_400_000);
  expect(accounts.map((account) => {
    const model = settingsAccountQuotaModel(accounts, account, family);
    const extracted = extractAccountQuotaState({ family, usage: account.usage, ...(model ? { model } : {}) }, now);
    return extracted ? Math.round(extracted.usableNowPercent) : null;
  })).toEqual([80, 100, null]);
});

it.each([false, true])('uses one display mode for the settings pool value and segments (blocked: %s)', (blocked) => {
  const now = Date.UTC(2026, 11, 5);
  const accounts = view.accounts.map((account, index) => ({
    ...account, planTier: 'max_20x', usage: { claude: {
      source: 'oauth-endpoint' as const, updatedAt: now, scoped: [],
      fiveHour: { utilization: blocked || index === 0 ? 100 : 10, resetsAt: (now + 3 * 3_600_000) / 1000 },
      sevenDay: { utilization: 20, resetsAt: (now + (index === 0 ? 3_600_000 : 3 * 86_400_000)) / 1000 },
    } },
  }));
  const pool = computeSettingsAccountsPool(accounts, 'claude', now);
  const { container } = render(<PoolQuotaSummaryBanner pool={pool} nowMs={now} />);
  expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe(blocked ? '0' : '80');
  expect([...container.querySelectorAll('[data-pool-segment-remaining]')].map((segment) =>
    segment.getAttribute('data-pool-segment-remaining'))).toEqual(blocked ? ['0', '0'] : ['80', '80']);
  const recoveryLayers = [...container.querySelectorAll('[data-quota-cycle-layer]')];
  if (blocked) {
    expect(recoveryLayers).toHaveLength(2);
    expect(screen.getByText('quotaCard.remainingPercent').className).toContain('--quota-bar-crit');
    expect(screen.getByText('modelGroups.balance.cycleRemaining').className).not.toContain('--quota-bar-crit');
  } else {
    expect(recoveryLayers).toHaveLength(0);
  }
});

beforeEach(() => {
  quotaMessages = undefined;
  confirmPlacement.mockClear();
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    subscriptionAccounts: {
      command: vi.fn(async () => view),
      onChanged: vi.fn(() => () => undefined),
    },
    maker: { listProviders: vi.fn(async () => ({ providers: [] })) },
  };
});

it('reviews the current login again after idle time, without background scans or attaching an old receipt', async () => {
  vi.useFakeTimers();
  try {
    const result = (identity: string) => ({ computer: 'Fixture', candidates: [
      { identity, directory: '/fixture/.claude-person', receipt: identity },
    ] });
    const api = vi.fn().mockResolvedValueOnce(result('initial'))
      .mockResolvedValueOnce(result('on-open')).mockResolvedValueOnce(result('on-confirm'))
      .mockResolvedValue({ computer: 'Fixture', candidates: [] });
    window.electronAPI.subscriptionAccounts.existingLogins = api;
    await act(async () => { render(<ExistingSubscriptionLogins provider="anthropic" disabled={false}>Add</ExistingSubscriptionLogins>); });
    expect(screen.getByRole('button', { name: 'subscriptionAccounts.existing.found' })).toBeTruthy();
    act(() => { vi.advanceTimersByTime(11 * 60_000); });
    expect(screen.queryByRole('button', { name: 'subscriptionAccounts.existing.found' })).toBeNull();
    expect(api).toHaveBeenCalledTimes(1);
    fireEvent.pointerDown(screen.getByRole('button', { name: 'subscriptionAccounts.existing.menu' }), { button: 0, pointerType: 'mouse' });
    await act(async () => { fireEvent.click(screen.getByRole('menuitem', { name: 'subscriptionAccounts.existing.connect' })); });
    expect(screen.getByText('on-open')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(11 * 60_000); });
    expect(screen.queryByRole('button', { name: 'subscriptionAccounts.existing.attach' })).toBeNull();
    expect(api).toHaveBeenCalledTimes(2);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'subscriptionAccounts.existing.connect' })); });
    expect(screen.getByText('on-confirm')).toBeTruthy();
    expect(api.mock.calls.map(([request]) => request.action)).toEqual(Array(3).fill('discover-logins'));
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'subscriptionAccounts.existing.attach' })); });
    expect(api).toHaveBeenLastCalledWith({ action: 'attach-login', providerId: 'anthropic', receipt: 'on-confirm' });
    expect(screen.queryByRole('alertdialog')).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it('hides existing login discovery when the Host does not support it', async () => {
  const api = vi.fn().mockRejectedValue(new Error('[UNSUPPORTED_CAPABILITY] Existing logins unavailable'));
  window.electronAPI.subscriptionAccounts.existingLogins = api;
  await act(async () => { render(<ExistingSubscriptionLogins provider="anthropic" disabled={false}>Add</ExistingSubscriptionLogins>); });
  expect(api).toHaveBeenCalledExactlyOnceWith({ action: 'discover-logins', providerId: 'anthropic' });
  expect(screen.queryByRole('button', { name: 'subscriptionAccounts.existing.menu' })).toBeNull();
  expect(screen.getByText('Add')).toBeTruthy();
});

it('explains an unsupported folder selection without saying the login could not be verified', async () => {
  const info = vi.spyOn(toast, 'info').mockImplementation(() => '');
  const api = vi.fn().mockResolvedValueOnce({ computer: 'Fixture', candidates: [] })
    .mockRejectedValueOnce(new Error('[UNSUPPORTED_CAPABILITY] Existing logins unavailable'));
  window.electronAPI.subscriptionAccounts.existingLogins = api;
  await act(async () => { render(<ExistingSubscriptionLogins provider="anthropic" disabled={false}>Add</ExistingSubscriptionLogins>); });
  fireEvent.pointerDown(screen.getByRole('button', { name: 'subscriptionAccounts.existing.menu' }), { button: 0, pointerType: 'mouse' });
  await act(async () => { fireEvent.click(screen.getByRole('menuitem')); });
  expect(info).toHaveBeenCalledWith('subscriptionAccounts.managementUnavailable');
  expect(screen.queryByRole('button', { name: 'subscriptionAccounts.existing.menu' })).toBeNull();
  info.mockRestore();
});

it('keeps an expired custom folder selection on the explicit picker path', async () => {
  vi.useFakeTimers();
  try {
    const api = vi.fn().mockResolvedValueOnce({ computer: 'Fixture', candidates: [] })
      .mockResolvedValueOnce({ computer: 'Fixture', candidates: [{ identity: 'custom', directory: '/custom', receipt: 'old' }] })
      .mockResolvedValueOnce({ computer: 'Fixture', canceled: true, candidates: [] });
    window.electronAPI.subscriptionAccounts.existingLogins = api;
    await act(async () => { render(<ExistingSubscriptionLogins provider="openai" disabled={false}>Add</ExistingSubscriptionLogins>); });
    fireEvent.pointerDown(screen.getByRole('button', { name: 'subscriptionAccounts.existing.menu' }), { button: 0, pointerType: 'mouse' });
    await act(async () => { fireEvent.click(screen.getByRole('menuitem')); });
    expect(screen.getByText('custom')).toBeTruthy();
    act(() => { vi.advanceTimersByTime(11 * 60_000); });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'subscriptionAccounts.existing.choose' })); });
    expect(api.mock.calls.map(([request]) => request.action)).toEqual(['discover-logins', 'pick-login', 'pick-login']);
    expect(screen.queryByRole('button', { name: 'subscriptionAccounts.existing.attach' })).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

it.each(['subscription', 'apiKey'] as const)('merges from %s through the existing provider menu', async kind => {
  const fromSubscription = kind === 'subscription';
  const subscriptionId = fromSubscription ? 'openai-sub-12345678' : 'openai';
  const source = fromSubscription ? subscriptionId : 'fixture-key';
  const target = fromSubscription ? 'fixture-key' : 'openai';
  const accounts = [
    { id: subscriptionId, name: 'Fixture subscription', kind: 'subscription', connected: true },
    { id: 'fixture-key', name: 'Fixture key', kind: 'apiKey', connected: true },
  ].map(account => ({ ...account, kind: account.kind as 'subscription' | 'apiKey', included: account.id === source,
    ...(account.id === target ? { mergeTarget: true as const } : {}) }));
  const command = vi.fn(async () => ({ ok: true }));
  Object.assign(window.electronAPI, { providerGroup: { command } });
  render(fromSubscription
    ? <SubscriptionAccountsSection providerId={source} openAiAccounts={accounts} />
    : <MergeProviderButton kind={null} providerId={source} providerName="Fixture key" openAiAccounts={accounts} />);
  if (fromSubscription) {
    fireEvent.click(screen.getByRole('button', { name: 'subscriptionAccounts.add' }));
    await waitFor(() => expect(window.electronAPI.subscriptionAccounts.command).toHaveBeenCalledWith({
      action: 'add', providerId: source, loginKey: expect.any(String),
    }));
    expect(command).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.getByRole('button', { name: 'subscriptionAccounts.add' })).toBeTruthy());
  } else {
    expect(screen.queryByRole('button', { name: 'subscriptionAccounts.add' })).toBeNull();
  }
  fireEvent.pointerDown(screen.getByRole('button', { name: 'subscriptionAccounts.placement.mergeInto' }),
    { button: 0, ctrlKey: false, pointerType: 'mouse' });
  fireEvent.click(await screen.findByRole('menuitem', { name: fromSubscription ? 'Fixture key' : 'Fixture subscription' }));
  await waitFor(() => expect(command).toHaveBeenCalledWith({
    action: 'account-merge', providerId: source, targetProviderId: target,
  }));
  expect(confirmPlacement).toHaveBeenCalledWith(expect.objectContaining({ description: 'openAiAccountGroup.mergeDescription' }));
  expect(window.electronAPI.subscriptionAccounts.command).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'merge' }));
});

it('offers a target only once and prefers the mixed merge command', async () => {
  const source = 'openai-sub-12345678';
  const target = 'fixture-key';
  vi.mocked(window.electronAPI.maker.listProviders).mockResolvedValue({ providers: [
    { id: target, name: 'OpenAI', connected: true, subscriptionAccountPool: 'openai' },
  ] } as Awaited<ReturnType<typeof window.electronAPI.maker.listProviders>>);
  const command = vi.fn(async () => ({ ok: true, probe: { ok: false, code: 'QUOTA_EXCEEDED', billingCode: 'credit_balance_exhausted' } }));
  const onDone = vi.fn();
  Object.assign(window.electronAPI, { providerGroup: { command } });
  render(<MergeProviderButton kind="openai" providerId={source} providerName="Subscription" onDone={onDone} openAiAccounts={[
    { id: source, name: 'Subscription', kind: 'subscription', included: true, connected: true },
    { id: target, name: 'OpenAI', kind: 'apiKey', included: false, connected: true, mergeTarget: true },
  ]} />);
  await waitFor(() => expect(window.electronAPI.maker.listProviders).toHaveBeenCalled());
  await act(async () => { fireEvent.pointerDown(screen.getByRole('button', { name: 'subscriptionAccounts.placement.mergeInto' }), { button: 0, pointerType: 'mouse' }); });
  expect(screen.getAllByRole('menuitem', { name: 'OpenAI' })).toHaveLength(1);
  fireEvent.click(screen.getByRole('menuitem', { name: 'OpenAI' }));
  await waitFor(() => expect(command).toHaveBeenCalledWith({ action: 'account-merge', providerId: source, targetProviderId: target }));
  await waitFor(() => expect(onDone).toHaveBeenCalledTimes(1));
  expect(window.electronAPI.subscriptionAccounts.command).not.toHaveBeenCalled();
});

it('continues to use the subscription placement command for same-kind providers', async () => {
  vi.mocked(window.electronAPI.maker.listProviders).mockResolvedValue({ providers: [
    { id: 'openai', name: 'Existing subscription', connected: true },
  ] } as Awaited<ReturnType<typeof window.electronAPI.maker.listProviders>>);
  render(<SubscriptionAccountsSection providerId="other-openai" kind="openai" />);
  fireEvent.pointerDown(await screen.findByRole('button', { name: 'subscriptionAccounts.placement.mergeInto' }),
    { button: 0, ctrlKey: false, pointerType: 'mouse' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'Existing subscription' }));
  await waitFor(() => expect(window.electronAPI.subscriptionAccounts.command).toHaveBeenCalledWith({
    action: 'merge', providerId: 'other-openai', target: 'openai',
  }));
  expect(confirmPlacement).toHaveBeenCalledWith(expect.objectContaining({ description: 'subscriptionAccounts.placement.mergeDescription' }));
});

it('sends a placement command when separating the built-in default account', async () => {
  const command = vi.mocked(window.electronAPI.subscriptionAccounts.command);
  render(<SubscriptionAccountsSection providerId="openai" kind="openai" />);
  const rows = await screen.findAllByTestId('subscription-account');
  fireEvent.pointerDown(within(rows[0]).getByRole('button', { name: 'providerGroup.member.moreAria' }),
    { button: 0, ctrlKey: false, pointerType: 'mouse' });
  fireEvent.pointerMove(await screen.findByRole('menuitem', { name: 'subscriptionAccounts.placement.moveTo' }),
    { pointerType: 'mouse' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'subscriptionAccounts.placement.separate' }));
  await waitFor(() => expect(command).toHaveBeenCalledWith({
    action: 'place', providerId: 'openai', accountId: 'default', target: null,
  }));
});

it.each(['anthropic', 'openai'] as const)('offers separation for an implicit %s default before an account pool exists', async provider => {
  const command = vi.mocked(window.electronAPI.subscriptionAccounts.command);
  command.mockResolvedValue({ ...view, providerId: provider, configured: false, accounts: [view.accounts[0]] });
  render(<SubscriptionAccountsSection providerId={provider} kind={provider} />);
  fireEvent.click(await screen.findByRole('button', { name: /subscriptionAccounts.title/ }));
  const row = await screen.findByTestId('subscription-account');
  fireEvent.pointerDown(within(row).getByRole('button', { name: 'providerGroup.member.moreAria' }),
    { button: 0, ctrlKey: false, pointerType: 'mouse' });
  fireEvent.pointerMove(await screen.findByRole('menuitem', { name: 'subscriptionAccounts.placement.moveTo' }),
    { pointerType: 'mouse' });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'subscriptionAccounts.placement.separate' }));
  await waitFor(() => expect(command).toHaveBeenCalledWith({
    action: 'place', providerId: provider, accountId: 'default', target: null,
  }));
});

it('warns and sends allowRemoteExposure when moving or merging into a remote-enabled plugin engine, and retries on concurrent toggle', async () => {
  const src = 'acp-plugin:agy:agy~aaaa1111';
  const dst = 'acp-plugin:agy:agy~bbbb2222';
  const command = vi.mocked(window.electronAPI.subscriptionAccounts.command);
  const emptyPool: SubscriptionPoolView = { providerId: dst, configured: true, strategy: 'rotate', boundAccountId: null, accounts: [] };
  command.mockResolvedValue(emptyPool);
  const onDone = vi.fn();
  const sharedTarget: PlacementTarget = { id: dst, name: 'Shared Pool', remoteEnabled: true, shareSupported: true };
  const { unmount } = render(
    <MergeProviderButton targets={[sharedTarget]} providerId={src} providerName="Private Pool" onDone={onDone} />,
  );
  await act(async () => {
    fireEvent.pointerDown(screen.getByRole('button', { name: 'subscriptionAccounts.placement.mergeInto' }), { button: 0, pointerType: 'mouse' });
  });
  fireEvent.click(screen.getByRole('menuitem', { name: 'Shared Pool' }));
  await waitFor(() => expect(command).toHaveBeenCalledWith({
    action: 'merge', providerId: src, target: dst, allowRemoteExposure: true,
  }));
  expect(confirmPlacement).toHaveBeenLastCalledWith(expect.objectContaining({
    description: 'subscriptionAccounts.placement.mergeSharedDescription',
  }));
  expect(onDone).toHaveBeenCalledTimes(1);
  unmount();

  command.mockClear();
  confirmPlacement.mockClear();
  confirmPlacement.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  command.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] target_remote_access_confirmation_required'));
  const staleTarget: PlacementTarget = { id: dst, name: 'Remote Only', remoteEnabled: false, shareSupported: false };
  render(<MergeProviderButton targets={[staleTarget]} providerId={src} providerName="Private Pool" onDone={onDone} />);
  await act(async () => {
    fireEvent.pointerDown(screen.getByRole('button', { name: 'subscriptionAccounts.placement.mergeInto' }), { button: 0, pointerType: 'mouse' });
  });
  fireEvent.click(screen.getByRole('menuitem', { name: 'Remote Only' }));
  await waitFor(() => expect(confirmPlacement).toHaveBeenCalledTimes(2));
  expect(confirmPlacement).toHaveBeenNthCalledWith(1, expect.objectContaining({
    description: 'subscriptionAccounts.placement.mergeDescription',
  }));
  expect(confirmPlacement).toHaveBeenNthCalledWith(2, expect.objectContaining({
    description: 'subscriptionAccounts.placement.mergeRemoteDescription',
  }));
  expect(command).toHaveBeenCalledTimes(1);

  command.mockClear();
  confirmPlacement.mockClear();
  confirmPlacement.mockResolvedValue(true);
  command.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] target_remote_access_confirmation_required'))
    .mockResolvedValueOnce(emptyPool);
  function MoveHarness() {
    const move = useMoveSubscriptionAccount(src, onDone);
    return (
      <button
        type="button"
        onClick={() => void move({ id: 'acc-1', name: 'Acc 1' }, { id: dst, name: 'Now Shared', remoteEnabled: false, shareSupported: true })}
      >
        move-now
      </button>
    );
  }
  render(<MoveHarness />);
  fireEvent.click(screen.getByRole('button', { name: 'move-now' }));
  await waitFor(() => expect(command).toHaveBeenCalledTimes(2));
  expect(command).toHaveBeenNthCalledWith(1, { action: 'place', providerId: src, accountId: 'acc-1', target: dst });
  expect(command).toHaveBeenNthCalledWith(2, { action: 'place', providerId: src, accountId: 'acc-1', target: dst, allowRemoteExposure: true });
  expect(confirmPlacement).toHaveBeenNthCalledWith(2, expect.objectContaining({
    description: 'subscriptionAccounts.placement.moveSharedDescription',
  }));
  expect(onDone).toHaveBeenCalledTimes(2);
});

it('confirms remote exposure before adding an account via helper and maps concurrent PRECONDITION_FAILED in subscriptionAccountErrorKey', async () => {
  const { confirmRemoteExposureAdd } = await import('../SubscriptionPlacement');
  const { subscriptionAccountErrorKey } = await import('../subscriptionAccountErrors');
  confirmPlacement.mockReset().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
  const t = ((key: string) => key) as never;
  expect(await confirmRemoteExposureAdd(confirmPlacement, t, { name: 'Shared', shareSupported: true })).toBe(false);
  expect(confirmPlacement).toHaveBeenNthCalledWith(1, expect.objectContaining({
    title: 'subscriptionAccounts.placement.addTitle',
    description: 'subscriptionAccounts.placement.addSharedDescription',
    confirmText: 'subscriptionAccounts.placement.signInContinue',
  }));
  expect(await confirmRemoteExposureAdd(confirmPlacement, t, { name: 'Remote', shareSupported: false })).toBe(true);
  expect(confirmPlacement).toHaveBeenNthCalledWith(2, expect.objectContaining({
    description: 'subscriptionAccounts.placement.addRemoteDescription',
  }));
  expect(subscriptionAccountErrorKey(new Error('[PRECONDITION_FAILED] target_remote_access_confirmation_required')))
    .toBe('subscriptionAccounts.placement.remoteExposureRequired');
});

describe('SubscriptionAccountsSection usage', () => {
  it('opens the accounts by default when there are several, and reorders them from their rows', async () => {
    const command = vi.mocked(window.electronAPI.subscriptionAccounts.command);
    render(<SubscriptionAccountsSection providerId="anthropic" />);
    await screen.findAllByTestId('subscription-account');
    expect(screen.queryByTestId('subscription-accounts-summary')).toBeNull();
    expect(screen.getByTestId('subscription-accounts-body').className).not.toContain('hidden');
    const handles = screen.getAllByRole('button', { name: 'settings.providers.order.handle' });
    expect(handles).toHaveLength(2);
    fireEvent.keyDown(handles[0]!, { key: 'ArrowDown' });
    await waitFor(() => expect(command).toHaveBeenCalledWith({
      action: 'reorder', providerId: 'anthropic', accountIds: ['cindy-owner-second', 'default'],
    }));
  });

  it('keeps a single account folded into one line, with nothing to reorder', async () => {
    vi.mocked(window.electronAPI.subscriptionAccounts.command).mockResolvedValue({ ...view, accounts: [view.accounts[0]!] });
    render(<SubscriptionAccountsSection providerId="anthropic" />);
    expect(await screen.findByTestId('subscription-accounts-summary')).toBeTruthy();
    expect(screen.getByTestId('subscription-accounts-body').className).toContain('hidden');
    expect(screen.queryByRole('button', { name: 'settings.providers.order.handle' })).toBeNull();
  });

  it('allows removing the first CLI-origin account through the same menu and command', async () => {
    render(<SubscriptionAccountsSection providerId="anthropic" />);
    const rows = await screen.findAllByTestId('subscription-account');
    fireEvent.pointerDown(within(rows[0]).getByRole('button', { name: 'providerGroup.member.moreAria' }),
      { button: 0, ctrlKey: false, pointerType: 'mouse' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'subscriptionAccounts.remove' }));
    await waitFor(() => expect(window.electronAPI.subscriptionAccounts.command).toHaveBeenCalledWith({
      action: 'remove', providerId: 'anthropic', accountId: 'default',
    }));
  });
  it('keeps testing but hides the impossible remove action on the target Key', async () => {
    const providerId = 'target-key-fixture';
    const apiAccount = (id: string, connectionId: string) => ({
      ...view.accounts[0]!, id, identity: connectionId, usage: undefined,
      apiKey: { connectionId, checks: [{ agent: 'pi' as const, ...(connectionId === providerId ? {} : {
        result: { ok: false, code: 'QUOTA_EXCEEDED' as const, billingCode: 'credit_balance_exhausted' as const }, blocked: true as const,
      }) }] },
    });
    vi.mocked(window.electronAPI.subscriptionAccounts.command).mockResolvedValue({
      providerId, configured: true, strategy: 'expiring',
      accounts: [apiAccount('key-target', providerId), apiAccount('key-member', 'other-key-fixture')],
    });
    render(<SubscriptionAccountsSection providerId={providerId} kind="openai" />);
    const [own, merged] = await screen.findAllByTestId('subscription-account');
    expect(within(own).getByRole('button', { name: /settings.providers.custom.test.button/ })).toBeTruthy();
    expect(within(own).queryByRole('button', { name: 'providerGroup.member.moreAria' })).toBeNull();
    expect(within(merged).getByText('openAiAccountGroup.billingPaused')).toBeTruthy();
    fireEvent.pointerDown(within(merged).getByRole('button', { name: 'providerGroup.member.moreAria' }),
      { button: 0, ctrlKey: false, pointerType: 'mouse' });
    expect(await screen.findByRole('menuitem', { name: 'subscriptionAccounts.remove' })).toBeTruthy();
  });

  it.each([true, false])('shows and saves second-account reset preferences with quota present=%s', async hasQuota => {
    const scope = 'openai-account:cindy-owner-second';
    const autoUse = { accountKey: 'second-account-key', settings: {
      enabled: false, lowQuota: true, minimumDays: 3, expiring: true, expiryMinutes: 60,
    }, customized: false, lastUsedAt: null };
    const snapshot = { providerId: scope, account: { email: 'se***@example.test', accountId: '…second', planType: 'pro' },
      rateLimits: {}, rateLimitsByLimitId: null, rateLimitResetCredits: { availableCount: 1, credits: null }, resetOffer: null, autoUse };
    const getCodexRateLimits = vi.fn(async () => snapshot);
    const setCodexResetAutoUse = vi.fn(async () => ({ ...snapshot, autoUse: {
      ...autoUse, settings: { ...autoUse.settings, enabled: true }, customized: true,
    } }));
    Object.assign(window.electronAPI.maker, { usage: { getCodexRateLimits, setCodexResetAutoUse } });
    vi.mocked(window.electronAPI.subscriptionAccounts.command).mockResolvedValue({ ...view, providerId: 'openai', accounts: [
      view.accounts[0], { ...view.accounts[1], codexResetProviderId: scope, usage: hasQuota ? { codex: { credits: null, buckets: {
        codex: { limitId: 'codex', limitName: null, updatedAt: Date.now(), primary: null,
          secondary: { usedPercent: 20, windowMinutes: 10080, resetsAt } },
      } } } : undefined },
    ] });
    render(<SubscriptionAccountsSection providerId="openai" defaultUsage={<div>Default quota</div>} />);
    const rows = await screen.findAllByTestId('subscription-account');
    const toggle = await within(rows[1]).findByRole('switch', { name: 'codexResets.autoUse.label' });
    expect(screen.queryByText('Default quota')).toBeNull();
    expect(within(rows[1]).getByText('codexResets.title')).toBeTruthy();
    expect(getCodexRateLimits).toHaveBeenCalledWith(scope);
    await waitFor(() => expect(toggle.getAttribute('aria-checked')).toBe('false'));
    fireEvent.click(toggle);
    await waitFor(() => expect(setCodexResetAutoUse).toHaveBeenCalledWith({ enabled: true }, 'second-account-key', scope));
  });
  it('shows each account expiry and renews only the account clicked', async () => {
    let current = { ...view, accounts: view.accounts.map((account, i) => ({
      ...account, loginExpiresAt: new Date(Date.now() + (i === 0 ? 18 : 3) * 86_400_000).toISOString(),
    })) };
    const command = vi.mocked(window.electronAPI.subscriptionAccounts.command).mockImplementation(async request => {
      if (request.action === 'login') current = { ...current, accounts: current.accounts.map(account =>
        account.id === request.accountId ? { ...account, loginExpiresAt: new Date(Date.now() + 30 * 86_400_000).toISOString() } : account) };
      return current;
    });
    render(<SubscriptionAccountsSection providerId="anthropic" />);
    const rows = await screen.findAllByTestId('subscription-account');
    expect(within(rows[0]).getByText('Expires in about 18 days')).toBeTruthy();
    expect(within(rows[1]).getByText('Expires in about 3 days')).toBeTruthy();
    expect(within(rows[0]).queryByRole('button', { name: 'Sign in again to first@example.test' })).toBeNull();
    fireEvent.click(within(rows[1]).getByRole('button', { name: 'Sign in again to second@example.test' }));
    await screen.findByText('Expires in about 30 days');
    expect(command).toHaveBeenCalledWith({ action: 'login', providerId: 'anthropic', accountId: 'cindy-owner-second', loginKey: expect.any(String) });
    expect(within(rows[0]).getByText('Expires in about 18 days')).toBeTruthy();
  });
  it('reports the token instead of the ordinary sign-in, and creates or stops it from the account menu', async () => {
    const soon = new Date(Date.now() + 3 * 86_400_000).toISOString();
    let current: SubscriptionPoolView = { ...view, accounts: [
      { ...view.accounts[0], loginExpiresAt: soon },
      { ...view.accounts[1], loginExpiresAt: soon, longLivedToken: {
        expiresAt: new Date(Date.now() + 300 * 86_400_000).toISOString(), storedLogin: true, verification: 'pending',
      } },
    ] };
    const command = vi.mocked(window.electronAPI.subscriptionAccounts.command).mockImplementation(async request => {
      if (request.action === 'token-login') current = { ...current, accounts: current.accounts.map(account =>
        account.id === request.accountId ? { ...account, longLivedToken: { storedLogin: true, verification: 'pending' as const } } : account) };
      if (request.action === 'token-remove') current = { ...current, accounts: current.accounts.map(account =>
        account.id === request.accountId ? { ...account, longLivedToken: undefined } : account) };
      return current;
    });
    render(<SubscriptionAccountsSection providerId="anthropic" />);
    const rows = () => screen.getAllByTestId('subscription-account');
    await screen.findAllByTestId('subscription-account');
    const openMenu = (row: HTMLElement) => fireEvent.pointerDown(
      within(row).getByRole('button', { name: 'providerGroup.member.moreAria' }), { button: 0, ctrlKey: false, pointerType: 'mouse' });

    expect(within(rows()[1]).getByText('subscriptionAccounts.longLivedToken.tag')).toBeTruthy();
    expect(within(rows()[1]).getByTestId('subscription-account-token-expiry').textContent)
      .toBe('subscriptionAccounts.longLivedToken.expiresInDays');
    expect(within(rows()[1]).queryByRole('button', { name: 'Sign in again to second@example.test' })).toBeNull();
    expect(within(rows()[0]).getByRole('button', { name: 'Sign in again to first@example.test' })).toBeTruthy();

    openMenu(rows()[0]);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'subscriptionAccounts.longLivedToken.use' }));
    await waitFor(() => expect(command).toHaveBeenCalledWith({
      action: 'token-login', providerId: 'anthropic', accountId: 'default', loginKey: expect.any(String),
    }));
    await waitFor(() => expect(within(rows()[0]).getByText('subscriptionAccounts.longLivedToken.active')).toBeTruthy());

    openMenu(rows()[1]);
    fireEvent.click(await screen.findByRole('menuitem', { name: 'subscriptionAccounts.longLivedToken.remove' }));
    await waitFor(() => expect(command).toHaveBeenCalledWith({
      action: 'token-remove', providerId: 'anthropic', accountId: 'cindy-owner-second',
    }));
    await waitFor(() => expect(within(rows()[1]).queryByText('subscriptionAccounts.longLivedToken.tag')).toBeNull());
  });
  it('says so when a token belongs to another account, without offering a sign-in that would not fix it', async () => {
    vi.mocked(window.electronAPI.subscriptionAccounts.command).mockResolvedValue({ ...view, accounts: [view.accounts[0], {
      ...view.accounts[1], status: 'signed-out', usage: undefined, authIssue: 'claude-token-account-mismatch',
      longLivedToken: { storedLogin: true, verification: 'mismatch' },
    }] });
    render(<SubscriptionAccountsSection providerId="anthropic" />);
    const row = (await screen.findAllByTestId('subscription-account'))[1];
    expect(within(row).getByText('subscriptionAccounts.longLivedToken.mismatchStatus')).toBeTruthy();
    expect(within(row).queryByRole('button', { name: 'Sign in again to second@example.test' })).toBeNull();
    fireEvent.pointerDown(within(row).getByRole('button', { name: 'providerGroup.member.moreAria' }),
      { button: 0, ctrlKey: false, pointerType: 'mouse' });
    expect(await screen.findByRole('menuitem', { name: 'subscriptionAccounts.longLivedToken.renew' })).toBeTruthy();
    expect(screen.getByRole('menuitem', { name: 'subscriptionAccounts.longLivedToken.remove' })).toBeTruthy();
  });
  it('keeps a past estimate connected, disables renewal while busy, and tolerates older hosts', async () => {
    vi.mocked(window.electronAPI.subscriptionAccounts.command).mockResolvedValue({
      ...view, accounts: [{ ...view.accounts[0], loginExpiresAt: '2020-01-01T00:00:00Z', running: 1 }, view.accounts[1]],
    });
    render(<SubscriptionAccountsSection providerId="anthropic" />);
    await screen.findByText('subscriptionAccounts.loginMayHaveExpired');
    expect(screen.queryByText('subscriptionAccounts.signedOut')).toBeNull();
    expect(screen.getByRole('button', { name: 'Sign in again to first@example.test' }).hasAttribute('disabled')).toBe(true);
    expect(screen.getByText('subscriptionAccounts.loginExpiryUnknown')).toBeTruthy();
  });
  it.each([
    ['SUBSCRIPTION_CLAUDE_ACCOUNT_MISMATCH', 'loginIdentityMismatch'],
    ['SUBSCRIPTION_CLAUDE_IDENTITY_UNKNOWN', 'loginIdentityUnknown'],
  ])('explains %s instead of claiming renewal succeeded', async (code, message) => {
    const error = vi.spyOn(toast, 'error').mockImplementation(() => '');
    vi.mocked(window.electronAPI.subscriptionAccounts.command).mockImplementation(async request => {
      if (request.action === 'login') throw new Error(`[${code}] Sign in again`);
      return { ...view, accounts: [{ ...view.accounts[0], status: 'signed-out', authIssue: 'claude-account-mismatch' }] };
    });
    render(<SubscriptionAccountsSection providerId="anthropic" />);
    fireEvent.click(await screen.findByRole('button', { name: 'Sign in again to first@example.test' }));
    await waitFor(() => expect(error).toHaveBeenCalledWith(`subscriptionAccounts.${message}`));
    expect(screen.getByText('subscriptionAccounts.loginIdentityMismatchStatus')).toBeTruthy();
  });
  it.each([
    ['SUBSCRIPTION_CODEX_PROVIDER_AUTH', 'subscriptionAccounts.providerManagedAuth'],
    ['UNSUPPORTED_CAPABILITY', 'subscriptionAccounts.managementUnavailable'],
  ])('explains %s when adding an account is refused', async (code, message) => {
    const error = vi.spyOn(toast, 'error').mockImplementation(() => '');
    vi.mocked(window.electronAPI.subscriptionAccounts.command).mockImplementation(async command => {
      if (command.action === 'add') throw new Error(`[${code}] Account unavailable`);
      return { ...view, providerId: 'openai' };
    });
    render(<SubscriptionAccountsSection providerId="openai" />);
    fireEvent.click(await screen.findByRole('button', { name: 'subscriptionAccounts.add' }));
    await waitFor(() => expect(error).toHaveBeenCalledWith(message));
  });

  it('shows each account quota and tier without a privileged default card', async () => {
    render(
      <SubscriptionAccountsSection
        providerId="anthropic"
        defaultUsage={<div data-testid="original-card">original</div>}
      />,
    );
    const rows = await screen.findAllByTestId('subscription-account');
    expect(rows).toHaveLength(2);
    expect(screen.queryByTestId('original-card')).toBeNull();
    expect(within(rows[0]).getByText('Max 20×')).toBeTruthy();
    expect(screen.queryByText('subscriptionAccounts.defaultTag')).toBeNull();
    const added = within(rows[1] as HTMLElement);
    for (const name of ['quotaCard.fiveHourLabel', 'quotaCard.weeklyLabel', 'Fable weekly'])
      expect(added.getByRole('progressbar', { name })).toBeTruthy();
    expect(within(rows[0]).getByRole('progressbar', { name: 'quotaCard.fiveHourLabel' })).toBeTruthy();
  });
  it('keeps account quotas without adding a legacy card when refresh fails', async () => {
    render(
      <SubscriptionAccountsSection
        providerId="anthropic"
        defaultUsage={<div data-testid="original-card">original</div>}
      />,
    );
    await screen.findAllByTestId('subscription-account');
    vi.mocked(window.electronAPI.subscriptionAccounts.command).mockRejectedValueOnce(new Error('offline'));
    fireEvent.focus(window);
    expect(await screen.findByRole('alert')).toBeTruthy();
    expect(screen.queryByTestId('original-card')).toBeNull();
    expect(screen.getAllByTestId('subscription-account-usage')).toHaveLength(2);
  });
  it('retries a failed initial read in place without creating or replacing accounts', async () => {
    const command = vi.mocked(window.electronAPI.subscriptionAccounts.command);
    command.mockRejectedValueOnce(new Error('unavailable'));
    render(<SubscriptionAccountsSection providerId="anthropic" locationLabel="This computer" />);
    await screen.findByRole('alert');
    expect(screen.getByText('This computer')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'commonUi.retry' }));
    await screen.findAllByText('first@example.test');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(command.mock.calls.every(([request]) => request.action === 'read')).toBe(true);
    expect(screen.getAllByTestId('subscription-account')).toHaveLength(2);
  });

  it.each(['signed-out', 'unavailable'] as const)('recovers an OpenAI %s account from its own row', async status => {
    const command = vi.mocked(window.electronAPI.subscriptionAccounts.command);
    command.mockResolvedValue({ ...view, providerId: 'openai', accounts: [{ ...view.accounts[1], status }] });
    render(<SubscriptionAccountsSection providerId="openai" />);
    const row = await screen.findByTestId('subscription-account');
    command.mockClear();
    const name = status === 'signed-out' ? 'Sign in again to second@example.test' : 'commonUi.retry';
    fireEvent.click(within(row).getByRole('button', { name }));
    if (status === 'signed-out') await waitFor(() => expect(command).toHaveBeenCalledWith({
      action: 'login', providerId: 'openai', accountId: 'cindy-owner-second', loginKey: expect.any(String),
    }));
    else await waitFor(() => expect(command).toHaveBeenCalledWith({ action: 'read', providerId: 'openai' }));
    expect(command.mock.calls.every(([request]) => request.action === 'read' || request.action === 'login')).toBe(true);
    if (status === 'unavailable') expect(command.mock.calls.every(([request]) => request.action === 'read')).toBe(true);
  });

  it('refreshes the latest account view after changes arrive during a retry', async () => {
    const command = vi.mocked(window.electronAPI.subscriptionAccounts.command);
    const unavailable = { ...view, accounts: [{ ...view.accounts[0], status: 'unavailable' as const }] };
    command.mockResolvedValueOnce(unavailable);
    render(<SubscriptionAccountsSection providerId="anthropic" />);
    let finish!: (value: SubscriptionPoolView) => void;
    command.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fireEvent.click(await screen.findByRole('button', { name: 'commonUi.retry' }));
    command.mockResolvedValue({ ...view, accounts: [{ ...view.accounts[0], identity: 'updated@example.test' }] });
    const changed = vi.mocked(window.electronAPI.subscriptionAccounts.onChanged).mock.calls[0][0];
    act(() => { changed({ providerId: 'anthropic' }); changed({ providerId: 'anthropic' }); });
    await act(async () => { finish(view); });
    expect(await screen.findAllByText('updated@example.test')).not.toHaveLength(0);
    expect(command).toHaveBeenCalledTimes(3);
  });

  it.each([
    ['ready', 'subscriptionAccounts.loginAgain'],
    ['signed-out', 'subscriptionAccounts.login'],
  ] as const)('labels sign-in for a %s account by its state', async (status, label) => {
    vi.mocked(window.electronAPI.subscriptionAccounts.command).mockResolvedValue({
      ...view,
      accounts: [{ ...view.accounts[0], status }],
    });
    render(<SubscriptionAccountsSection providerId="anthropic" />);
    const trigger = await screen.findByRole('button', { name: 'providerGroup.member.moreAria' });
    fireEvent.pointerDown(trigger, { button: 0, ctrlKey: false, pointerType: 'mouse' });
    expect(await screen.findByRole('menuitem', { name: label })).toBeTruthy();
  });
  it('lists no account and no strategy before anything signs in', async () => {
    vi.mocked(window.electronAPI.subscriptionAccounts.command).mockResolvedValue({
      ...view,
      configured: false,
      accounts: [{ ...view.accounts[0], identity: undefined, status: 'signed-out' }],
    });
    render(<SubscriptionAccountsSection providerId="anthropic" />);
    await vi.waitFor(() => expect(screen.queryByTestId('subscription-accounts-loading')).toBeNull());
    expect(screen.queryAllByTestId('subscription-account')).toHaveLength(0);
    expect(screen.queryByRole('radiogroup')).toBeNull();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByText('1')).toBeNull();
    expect(screen.getByRole('button', { name: 'subscriptionAccounts.add' })).toBeTruthy();
  });
  it('shows the last list at once when the providers page switches back to it', async () => {
    const page = (
      <SubscriptionPoolViewCache.Provider value={new Map()}>
        <SubscriptionAccountsSection providerId="anthropic" />
      </SubscriptionPoolViewCache.Provider>
    );
    const { unmount } = render(page);
    expect(await screen.findAllByTestId('subscription-account')).toHaveLength(2);
    unmount();
    let land: (next: SubscriptionPoolView) => void = () => {};
    vi.mocked(window.electronAPI.subscriptionAccounts.command).mockImplementation(
      () => new Promise<SubscriptionPoolView>((resolve) => { land = resolve; }),
    );
    render(page);
    expect(screen.getAllByTestId('subscription-account')).toHaveLength(2);
    expect(screen.queryByTestId('subscription-accounts-loading')).toBeNull();
    await act(async () => { land({ ...view, accounts: [view.accounts[1]] }); });
    expect(screen.getAllByTestId('subscription-account')).toHaveLength(1);
  });
  const unknown = { ...view.accounts[0], identity: undefined, status: 'signed-out' as const };
  it.each([
    ['its identity is known', [{ ...unknown, identity: 'first@example.test' }]],
    ['another account exists', [unknown, view.accounts[1]]],
    ['a task still runs on it', [{ ...unknown, running: 1 }]],
  ])('keeps a signed-out default account when %s', async (_, accounts) => {
    vi.mocked(window.electronAPI.subscriptionAccounts.command).mockResolvedValue({ ...view, accounts });
    render(<SubscriptionAccountsSection providerId="anthropic" />);
    expect(await screen.findAllByTestId('subscription-account')).toHaveLength(accounts.length);
  });
  it('offers the strategy only when there are accounts to choose between, and saves a change from here', async () => {
    vi.mocked(window.electronAPI.subscriptionAccounts.command).mockResolvedValue({
      ...view,
      strategy: 'weighted',
      accounts: [view.accounts[0]],
    });
    const { unmount } = render(<SubscriptionAccountsSection providerId="anthropic" />);
    expect(await screen.findAllByTestId('subscription-account')).toHaveLength(1);
    expect(screen.queryByTestId('route-strategy-control')).toBeNull();
    expect(screen.queryByLabelText('providerGroup.member.weightAria')).toBeNull();
    expect(screen.getByLabelText('providerGroup.member.limitAria')).toBeTruthy();
    unmount();
    vi.mocked(window.electronAPI.subscriptionAccounts.command).mockResolvedValue({ ...view, strategy: 'weighted' });
    render(<SubscriptionAccountsSection providerId="anthropic" />);
    const control = within(await screen.findByTestId('route-strategy-control'));
    Element.prototype.scrollIntoView ??= () => undefined;
    fireEvent.click(control.getByRole('combobox', { name: 'modelGroups.settings.pick' }));
    expect((await screen.findAllByRole('option')).map((option) => option.textContent)).toEqual([
      'modelGroups.strategy.expiring.title', 'modelGroups.strategy.order.title', 'modelGroups.strategy.weighted.title',
    ]);
    fireEvent.click(screen.getByRole('option', { name: 'modelGroups.strategy.order.title' }));
    await waitFor(() => expect(window.electronAPI.subscriptionAccounts.command)
      .toHaveBeenCalledWith({ action: 'configure', providerId: 'anthropic', strategy: 'order' }));
    expect(screen.getAllByLabelText('providerGroup.member.weightAria')).toHaveLength(2);
    const [first, second] = screen.getAllByTestId('subscription-account');
    expect(within(first).getByText('providerGroup.member.limitUnlimited')).toBeTruthy();
    expect(within(second).getByText('providerGroup.member.limitOption')).toBeTruthy();
    expect(within(second).queryByText('providerGroup.member.limitUnlimited')).toBeNull();
  });
  it('opens the account folder from the account menu and reports a failure', async () => {
    const openPath = vi.fn(async () => ({ success: false, error: 'missing' }));
    Object.assign(window.electronAPI, { openPath });
    const error = vi.spyOn(toast, 'error').mockImplementation(() => '');
    render(<SubscriptionAccountsSection providerId="anthropic" />);
    const [, second] = await screen.findAllByRole('button', { name: 'providerGroup.member.moreAria' });
    fireEvent.pointerDown(second, { button: 0, ctrlKey: false, pointerType: 'mouse' });
    fireEvent.click(await screen.findByRole('menuitem', {
      name: 'subscriptionAccounts.openDirectory',
      description: 'subscriptionAccounts.claudeSettingsDirectoryHint',
    }));
    await vi.waitFor(() => expect(openPath).toHaveBeenCalledWith('/home/.claude-second'));
    await vi.waitFor(() => expect(error).toHaveBeenCalledWith('subscriptionAccounts.openDirectoryFailed'));
    expect(screen.queryByText('/home/.claude-second')).toBeNull();
  });

  it('renames a subscription account while keeping its email visible, and restores the default name', async () => {
    let current: SubscriptionPoolView = structuredClone(view);
    const command = vi.mocked(window.electronAPI.subscriptionAccounts.command).mockImplementation(async request => {
      if (request.action === 'configure' && 'label' in request && request.accountId) {
        current = {
          ...current,
          accounts: current.accounts.map(account =>
            account.id === request.accountId
              ? { ...account, label: request.label ?? undefined }
              : account),
        };
      }
      return current;
    });
    confirmPlacement.mockImplementationOnce(async (options: unknown) => {
      await Promise.resolve();
      const dialog = render(<>{(options as { content?: React.ReactNode }).content}</>);
      fireEvent.change(within(dialog.container).getByRole('textbox', { name: 'settings.providers.pill.rename' }), {
        target: { value: '  主力 Pro  ' },
      });
      dialog.unmount();
      return true;
    });

    render(<SubscriptionAccountsSection providerId="anthropic" />);
    const rows = () => screen.getAllByTestId('subscription-account');
    await screen.findAllByTestId('subscription-account');
    fireEvent.pointerDown(within(rows()[0]!).getByRole('button', { name: 'providerGroup.member.moreAria' }),
      { button: 0, ctrlKey: false, pointerType: 'mouse' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.providers.pill.rename' }));

    await waitFor(() => expect(command).toHaveBeenCalledWith({
      action: 'configure',
      providerId: 'anthropic',
      accountId: 'default',
      label: '主力 Pro',
    }));
    await waitFor(() => expect(within(rows()[0]!).getByText('主力 Pro')).toBeTruthy());
    expect(within(rows()[0]!).getByText('first@example.test')).toBeTruthy();

    fireEvent.pointerDown(within(rows()[0]!).getByRole('button', { name: 'providerGroup.member.moreAria' }),
      { button: 0, ctrlKey: false, pointerType: 'mouse' });
    fireEvent.click(await screen.findByRole('menuitem', { name: 'settings.providers.menu.resetName' }));
    await waitFor(() => expect(command).toHaveBeenCalledWith({
      action: 'configure',
      providerId: 'anthropic',
      accountId: 'default',
      label: null,
    }));
    await waitFor(() => expect(within(rows()[0]!).queryByText('主力 Pro')).toBeNull());
  });
});

describe('SubscriptionAccountsSection for plugin engines', () => {
  const providerId = 'acp-plugin:zcode-plugin:zcode';
  const pluginView = (methods: NonNullable<SubscriptionPoolView['pluginEngine']>['methods']): SubscriptionPoolView => ({
    providerId,
    configured: true,
    strategy: 'expiring',
    pluginEngine: { engineKey: 'zcode-plugin:zcode', methods },
    accounts: [{
      id: 'default', paused: false, limit: 4, weight: 1, directory: '', status: 'ready', running: 0,
      identity: 'me@z.ai', plan: 'GLM Coding Pro',
      usage: { plugin: { updatedAt: Date.now(), windows: [{ label: 'GLM · 5h', remainingPercent: 70, resetsAt: Date.now() + 3_600_000 }] } },
    }],
  });

  it('offers an account quota refresh for an expired window and accepts a fresh zero reading', async () => {
    const view = pluginView([]);
    const account = view.accounts[0]!;
    view.pluginEngine!.canRefreshUsage = true;
    account.usage!.plugin!.windows![0]!.resetsAt = Date.now() - 1;
    const command = vi.fn(async (request: { refreshUsageAccountId?: string }) => {
      if (!request.refreshUsageAccountId) return view;
      return { ...view, accounts: [{ ...account, usage: { plugin: { updatedAt: Date.now(),
        windows: [{ label: 'Weekly', remainingPercent: 0 }] } } }] };
    });
    (window.electronAPI.subscriptionAccounts as { command: unknown }).command = command;
    render(<SubscriptionAccountsSection providerId={providerId} />);
    fireEvent.click(await screen.findByRole('button', { name: 'subscriptionAccounts.refreshUsage', hidden: true }));
    await waitFor(() => expect(command).toHaveBeenCalledWith({ action: 'read', providerId, refreshUsageAccountId: 'default' }));
    await waitFor(() => expect(screen.queryByRole('button', { name: 'subscriptionAccounts.refreshUsage', hidden: true })).toBeNull());
  });

  it('shows timeout and retry on the affected row, keeping its last quota while the retry runs', async () => {
    const view = pluginView([]);
    view.pluginEngine!.canRefreshUsage = true;
    view.accounts[0]!.usageRefreshTimedOut = true;
    view.accounts.push({ ...view.accounts[0]!, id: 'second', usageRefreshTimedOut: undefined });
    let finish!: (view: SubscriptionPoolView) => void;
    const retry = new Promise<SubscriptionPoolView>(resolve => { finish = resolve; });
    const command = vi.fn(async (request: { refreshUsageAccountId?: string }) => request.refreshUsageAccountId ? retry : view);
    (window.electronAPI.subscriptionAccounts as { command: unknown }).command = command;
    render(<SubscriptionAccountsSection providerId={providerId} />);
    const [row, other] = await screen.findAllByTestId('subscription-account');
    expect(within(row!).getByText('subscriptionAccounts.usageTimedOut')).toBeTruthy();
    expect(within(row!).getByText('providerShare.insights.updated')).toBeTruthy();
    expect(within(other!).queryByText('subscriptionAccounts.usageTimedOut')).toBeNull();
    fireEvent.click(within(row!).getByRole('button', { name: 'commonUi.retry', hidden: true }));
    expect(within(row!).getByText('subscriptionAccounts.readingUsage')).toBeTruthy();
    expect(within(row!).getByTestId('subscription-account-usage')).toBeTruthy();
    await act(async () => finish({ ...view, accounts: view.accounts.map(account => ({ ...account, usageRefreshTimedOut: undefined })) }));
    expect(within(row!).queryByText('subscriptionAccounts.readingUsage')).toBeNull();
    expect(within(row!).queryByText('subscriptionAccounts.usageTimedOut')).toBeNull();
  });

  it('requests a status probe for the plugin account whose Retry button was clicked', async () => {
    const view = pluginView([]);
    view.accounts[0].status = 'unavailable';
    const command = vi.fn(async () => view);
    (window.electronAPI.subscriptionAccounts as { command: unknown }).command = command;
    render(<SubscriptionAccountsSection providerId={providerId} />);
    const row = await screen.findByTestId('subscription-account');
    expect(command).toHaveBeenCalledWith({ action: 'read', providerId });
    fireEvent.click(within(row).getByRole('button', { name: 'commonUi.retry' }));
    await waitFor(() => expect(command).toHaveBeenCalledWith({ action: 'read', providerId, retryStatus: 'default' }));
  });

  it('shows unconfirmed plugin status without offering an active probe for read-only pools', async () => {
    const view = pluginView([]);
    if (!view.pluginEngine) throw new Error('Expected a plugin engine fixture');
    view.pluginEngine.statusReadOnly = true;
    view.accounts[0].status = 'unavailable';
    const command = vi.fn(async () => view);
    (window.electronAPI.subscriptionAccounts as { command: unknown }).command = command;
    render(<SubscriptionAccountsSection providerId={providerId} />);
    const row = await screen.findByTestId('subscription-account');
    expect(within(row).getByText('subscriptionAccounts.statusUnconfirmed')).toBeTruthy();
    expect(within(row).queryByRole('button', { name: 'commonUi.retry' })).toBeNull();
    expect(command).toHaveBeenCalledExactlyOnceWith({ action: 'read', providerId });
  });

  it('shows the identity, plan and usage the plugin reports, and adds an account with its sign-in method', async () => {
    const command = vi.fn(async () => pluginView([{ id: 'zai', label: 'Z.ai', kind: 'browser' }]));
    (window.electronAPI.subscriptionAccounts as { command: unknown }).command = command;
    render(<SubscriptionAccountsSection providerId={providerId} />);
    const row = await screen.findByTestId('subscription-account');
    expect(within(row).getByText('me@z.ai')).toBeTruthy();
    expect(within(row).getByText('GLM Coding Pro')).toBeTruthy();
    expect(within(row).getByText('GLM · quotaCard.fiveHourLabel')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'subscriptionAccounts.add' }));
    await waitFor(() => expect(command).toHaveBeenCalledWith(expect.objectContaining({
      action: 'add', providerId, methodId: 'zai',
    })));
  });

  it('asks for confirmation before adding a plugin account into a remote-enabled provider and forwards allowRemoteExposure', async () => {
    const { resetPluginEnginesStoreForTests } = await import('@/hooks/usePluginEngines');
    resetPluginEnginesStoreForTests();
    const prevMaker = window.electronAPI.maker;
    Object.assign(window.electronAPI, {
      maker: {
        ...prevMaker,
        listPluginEngines: vi.fn(async () => [{
          key: providerId.replace(/^acp-plugin:/, ''),
          providerId,
          ghostId: 'z',
          harnessId: 'z',
          name: 'Shared Plugin',
          availability: { state: 'available' as const },
          remoteUse: { supported: true, enabled: true, shareSupported: true },
          models: [],
          permissionModes: [],
          defaultPermissionMode: 'default',
        }]),
        onPluginEnginesChanged: () => () => undefined,
      },
    });
    const command = vi.fn(async () => pluginView([{ id: 'zai', label: 'Z.ai', kind: 'browser' }]));
    (window.electronAPI.subscriptionAccounts as { command: unknown }).command = command;
    confirmPlacement.mockReset().mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    try {
      render(<SubscriptionAccountsSection providerId={providerId} />);
      await screen.findByTestId('subscription-account');
      await waitFor(() => expect(window.electronAPI.maker.listPluginEngines).toHaveBeenCalled());
      const addBtn = screen.getByRole('button', { name: 'subscriptionAccounts.add' });
      fireEvent.click(addBtn);
      await waitFor(() => expect(confirmPlacement).toHaveBeenCalledTimes(1));
      expect(confirmPlacement).toHaveBeenLastCalledWith(expect.objectContaining({
        description: 'subscriptionAccounts.placement.addSharedDescription',
      }));
      expect(command).not.toHaveBeenCalledWith(expect.objectContaining({ action: 'add' }));

      fireEvent.click(addBtn);
      await waitFor(() => expect(command).toHaveBeenCalledWith(expect.objectContaining({
        action: 'add', providerId, methodId: 'zai', allowRemoteExposure: true,
      })));
    } finally {
      Object.assign(window.electronAPI, { maker: prevMaker });
      resetPluginEnginesStoreForTests();
    }
  });

  it('retries plugin add after PRECONDITION_FAILED and confirms unconfirmed login on remote-enabled provider', async () => {
    const { resetPluginEnginesStoreForTests } = await import('@/hooks/usePluginEngines');
    resetPluginEnginesStoreForTests();
    const prevMaker = window.electronAPI.maker;
    let remoteEnabled = false;
    Object.assign(window.electronAPI, {
      maker: {
        ...prevMaker,
        listPluginEngines: vi.fn(async () => [{
          key: providerId.replace(/^acp-plugin:/, ''),
          providerId,
          ghostId: 'z',
          harnessId: 'z',
          name: 'Shared Plugin',
          availability: { state: 'available' as const },
          remoteUse: { supported: true, enabled: remoteEnabled, shareSupported: false },
          models: [],
          permissionModes: [],
          defaultPermissionMode: 'default',
        }]),
        onPluginEnginesChanged: () => () => undefined,
      },
    });
    const base = pluginView([{ id: 'zai', label: 'Z.ai', kind: 'browser' }]);
    const poolWithSignedOut: SubscriptionPoolView = {
      ...base,
      accounts: [
        base.accounts[0]!,
        { ...base.accounts[0]!, id: 'acct-empty', identity: undefined, label: undefined, status: 'signed-out', usage: undefined },
      ],
    };
    let addAttempts = 0;
    const command = vi.fn(async (request: { action: string; allowRemoteExposure?: boolean }) => {
      if (request.action === 'add' && !request.allowRemoteExposure && ++addAttempts === 1) {
        throw new Error('[PRECONDITION_FAILED] target_remote_access_confirmation_required');
      }
      return poolWithSignedOut;
    });
    (window.electronAPI.subscriptionAccounts as { command: unknown }).command = command;
    const error = vi.spyOn(toast, 'error').mockImplementation(() => '');
    confirmPlacement.mockReset().mockResolvedValue(true);
    try {
      const first = render(<SubscriptionAccountsSection providerId={providerId} />);
      await screen.findAllByTestId('subscription-account');
      await waitFor(() => expect(window.electronAPI.maker.listPluginEngines).toHaveBeenCalled());
      fireEvent.click(screen.getByRole('button', { name: 'subscriptionAccounts.add' }));
      await waitFor(() => expect(command).toHaveBeenCalledWith(expect.objectContaining({
        action: 'add', providerId, methodId: 'zai', allowRemoteExposure: true,
      })));
      expect(confirmPlacement).toHaveBeenCalledTimes(1);
      expect(error).not.toHaveBeenCalled();
      first.unmount();

      resetPluginEnginesStoreForTests();
      remoteEnabled = true;
      confirmPlacement.mockReset().mockResolvedValue(true);
      command.mockClear();
      render(<SubscriptionAccountsSection providerId={providerId} />);
      const rows = await screen.findAllByTestId('subscription-account');
      await waitFor(() => expect(window.electronAPI.maker.listPluginEngines).toHaveBeenCalledTimes(2));
      fireEvent.click(within(rows[1]!).getByRole('button', { name: /Sign in again/i }));
      await waitFor(() => expect(command).toHaveBeenCalledWith(expect.objectContaining({
        action: 'login', providerId, accountId: 'acct-empty', allowRemoteExposure: true,
      })));
      expect(confirmPlacement).toHaveBeenCalledTimes(1);
    } finally {
      Object.assign(window.electronAPI, { maker: prevMaker });
      resetPluginEnginesStoreForTests();
    }
  });

  it('skips stale retry confirmation after providerId switch or unmount and blocks re-entrant prompts', async () => {
    const { resetPluginEnginesStoreForTests } = await import('@/hooks/usePluginEngines');
    resetPluginEnginesStoreForTests();
    const prevMaker = window.electronAPI.maker;
    const otherProviderId = `${providerId}~bbbb2222`;
    let remoteEnabled = false;
    Object.assign(window.electronAPI, {
      maker: {
        ...prevMaker,
        listPluginEngines: vi.fn(async () => [{
          key: providerId.replace(/^acp-plugin:/, ''),
          providerId,
          ghostId: 'z',
          harnessId: 'z',
          name: 'Shared Plugin',
          availability: { state: 'available' as const },
          remoteUse: { supported: true, enabled: remoteEnabled, shareSupported: false },
          models: [],
          permissionModes: [],
          defaultPermissionMode: 'default',
        }]),
        onPluginEnginesChanged: () => () => undefined,
      },
    });
    const base = pluginView([{ id: 'zai', label: 'Z.ai', kind: 'browser' }]);
    let rejectAdd: ((err: Error) => void) | undefined;
    const command = vi.fn(async (request: { action: string; providerId: string }) => {
      if (request.action === 'add' && request.providerId === providerId && !rejectAdd) {
        return await new Promise<SubscriptionPoolView>((_resolve, reject) => { rejectAdd = reject; });
      }
      return { ...base, providerId: request.providerId };
    });
    (window.electronAPI.subscriptionAccounts as { command: unknown }).command = command;
    confirmPlacement.mockReset().mockResolvedValue(true);
    try {
      const rendered = render(<SubscriptionAccountsSection providerId={providerId} />);
      await screen.findByTestId('subscription-account');
      await waitFor(() => expect(window.electronAPI.maker.listPluginEngines).toHaveBeenCalled());
      fireEvent.click(screen.getByRole('button', { name: 'subscriptionAccounts.add' }));
      await waitFor(() => expect(rejectAdd).toBeDefined());
      rendered.rerender(<SubscriptionAccountsSection providerId={otherProviderId} />);
      rejectAdd?.(new Error('[PRECONDITION_FAILED] target_remote_access_confirmation_required'));
      await act(async () => { await Promise.resolve(); });
      expect(confirmPlacement).not.toHaveBeenCalled();
      expect(command.mock.calls.filter(([req]) => req.action === 'add')).toHaveLength(1);
      rendered.unmount();

      resetPluginEnginesStoreForTests();
      remoteEnabled = true;
      let resolveConfirm: ((ok: boolean) => void) | undefined;
      confirmPlacement.mockReset().mockImplementation(() => new Promise<boolean>(resolve => { resolveConfirm = resolve; }));
      command.mockClear().mockResolvedValue(base);
      const second = render(<SubscriptionAccountsSection providerId={providerId} />);
      await screen.findByTestId('subscription-account');
      await waitFor(() => expect(window.electronAPI.maker.listPluginEngines).toHaveBeenCalledTimes(2));
      const addBtn = screen.getByRole('button', { name: 'subscriptionAccounts.add' });
      fireEvent.click(addBtn);
      fireEvent.click(addBtn);
      await waitFor(() => expect(confirmPlacement).toHaveBeenCalledTimes(1));
      second.unmount();
      resolveConfirm?.(true);
      await act(async () => { await Promise.resolve(); });
      expect(command.mock.calls.filter(([req]) => req.action === 'add')).toHaveLength(0);
    } finally {
      Object.assign(window.electronAPI, { maker: prevMaker });
      resetPluginEnginesStoreForTests();
    }
  });

  it('names the expected account beside the signed-in one and explains a sign-in that cannot switch', async () => {
    const error = vi.spyOn(toast, 'error').mockImplementation(() => '');
    const mismatch = pluginView([{ id: 'zai', label: 'Z.ai', kind: 'browser' }]);
    mismatch.accounts[0] = { ...mismatch.accounts[0], status: 'signed-out', authIssue: 'account-mismatch', signedInIdentity: 'other@z.ai' };
    (window.electronAPI.subscriptionAccounts as { command: unknown }).command = vi.fn(async (request: { action: string }) => {
      if (request.action === 'login') throw new Error('[SUBSCRIPTION_ACCOUNT_SIGNED_IN_ELSEWHERE] Sign out first');
      return mismatch;
    });
    render(<SubscriptionAccountsSection providerId={providerId} />);
    const row = await screen.findByTestId('subscription-account');
    expect(within(row).getByText('me@z.ai')).toBeTruthy();
    expect(within(row).getByText('subscriptionAccounts.loginSignedInAs')).toBeTruthy();
    fireEvent.click(within(row).getByRole('button', { name: 'Sign in again to me@z.ai' }));
    await waitFor(() => expect(error).toHaveBeenCalledWith('subscriptionAccounts.loginSignedInElsewhere'));
  });

  it('switches to the signed-in Google account only after confirmation and never restarts login', async () => {
    const google = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const mismatch = pluginView([{ id: 'oauth-personal', label: 'Google', kind: 'browser' }]);
    mismatch.providerId = google;
    mismatch.pluginEngine!.engineKey = '_root__cindy-antigravity-acp:agy';
    mismatch.accounts[0] = { ...mismatch.accounts[0], status: 'signed-out', authIssue: 'account-mismatch',
      identity: 'old@example.test', signedInIdentity: 'new@example.test' };
    const command = vi.fn(async (_request: { action: string }) => mismatch);
    (window.electronAPI.subscriptionAccounts as { command: unknown }).command = command;
    render(<SubscriptionAccountsSection providerId={google} />);
    const button = await screen.findByRole('button', { name: 'subscriptionAccounts.switchAccount' });
    confirmPlacement.mockResolvedValueOnce(false);
    await act(async () => { fireEvent.click(button); });
    expect(confirmPlacement).toHaveBeenCalledWith(expect.objectContaining({
      confirmText: 'subscriptionAccounts.useSignedIn', autoFocusConfirm: false,
    }));
    expect(command.mock.calls.map(([request]) => request.action)).toEqual(['read']);
    confirmPlacement.mockResolvedValueOnce(true);
    fireEvent.click(button);
    await waitFor(() => expect(command).toHaveBeenCalledWith({
      action: 'accept-sign-in', accountId: 'default', providerId: google,
      previousIdentity: 'old@example.test', signedInIdentity: 'new@example.test',
    }));
    expect(command.mock.calls.some(([request]) => request.action === 'login')).toBe(false);
  });

  it('explains that removing an Antigravity default account leaves the CLI signed in', async () => {
    const engineKey = '_root__cindy-antigravity-acp:agy';
    const providerId = `acp-plugin:${engineKey}`;
    const accountView = pluginView([{ id: 'oauth-personal', label: 'Google', kind: 'browser' }]);
    accountView.providerId = providerId;
    accountView.pluginEngine!.engineKey = engineKey;
    const command = vi.mocked(window.electronAPI.subscriptionAccounts.command).mockResolvedValue(accountView);
    confirmPlacement.mockResolvedValueOnce(false);

    render(<SubscriptionAccountsSection providerId={providerId} />);
    fireEvent.click(await screen.findByRole('button', { name: /subscriptionAccounts.title/ }));
    const row = await screen.findByTestId('subscription-account');
    fireEvent.pointerDown(within(row).getByRole('button', { name: 'providerGroup.member.moreAria' }),
      { button: 0, ctrlKey: false, pointerType: 'mouse' });
    const remove = await screen.findByRole('menuitem', { name: 'subscriptionAccounts.remove' });
    await act(async () => { fireEvent.click(remove); });

    expect(confirmPlacement).toHaveBeenCalledOnce();
    const { description } = confirmPlacement.mock.lastCall![0] as { description: string };
    const { default: zhCN } = await import('../../../i18n/locales/zh-CN/common.json');
    const copy = Object.entries(zhCN.subscriptionAccounts).find(([key]) => `subscriptionAccounts.${key}` === description)?.[1];
    expect(copy).toMatch(/Cindy.*不再.*分配任务.*CLI 登录.*保留/);
    expect(command.mock.calls.every(([request]) => request.action === 'read')).toBe(true);
  });

  it('keeps the sign-in flow when an identity is not an email address', async () => {
    const google = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const mismatch = pluginView([{ id: 'oauth-personal', label: 'Google', kind: 'browser' }]);
    mismatch.providerId = google;
    mismatch.pluginEngine!.engineKey = '_root__cindy-antigravity-acp:agy';
    mismatch.accounts[0] = { ...mismatch.accounts[0], status: 'signed-out', authIssue: 'account-mismatch',
      identity: 'Old Name', signedInIdentity: 'new@example.test' };
    (window.electronAPI.subscriptionAccounts as { command: unknown }).command = vi.fn(async () => mismatch);
    render(<SubscriptionAccountsSection providerId={google} />);
    await screen.findAllByRole('button');
    expect(screen.queryByRole('button', { name: 'subscriptionAccounts.switchAccount' })).toBeNull();
  });

  it('names the verification step, opens its page and checks the account again on return', async () => {
    const intervals = vi.spyOn(window, 'setInterval');
    const page = 'https://accounts.google.com/v3/signin/continue?plt=example';
    const base = pluginView([{ id: 'google', label: 'Google', kind: 'browser' }]);
    const waiting: SubscriptionPoolView = { ...base, accounts: [{
      ...base.accounts[0]!, id: 'acct-new', identity: 'new@example.test', plan: undefined, usage: undefined,
      status: 'unavailable', authIssue: 'verification-required', verificationUrl: page,
    }] };
    const command = vi.fn(async () => waiting);
    (window.electronAPI.subscriptionAccounts as { command: unknown }).command = command;
    const openExternal = vi.fn(async () => ({ success: true }));
    (window.electronAPI as { openExternal: unknown }).openExternal = openExternal;
    render(<SubscriptionAccountsSection providerId={providerId} />);
    const row = await screen.findByTestId('subscription-account');
    expect(within(row).getByText('subscriptionAccounts.verificationRequiredStatus')).toBeTruthy();
    expect(within(row).queryByRole('button', { name: 'commonUi.retry' })).toBeNull();
    fireEvent.click(within(row).getByRole('button', { name: 'subscriptionAccounts.verifyAccountAria' }));
    expect(openExternal).toHaveBeenCalledWith(page);
    const periodicRefresh = intervals.mock.calls.find(([, ms]) => ms === 60_000)?.[0];
    expect(periodicRefresh).toBeTypeOf('function');
    await act(async () => { (periodicRefresh as () => void)(); });
    await waitFor(() => expect(command).toHaveBeenCalledTimes(2));
    expect(command).not.toHaveBeenCalledWith({ action: 'read', providerId, retryStatus: 'acct-new' });
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    await waitFor(() => expect(command).toHaveBeenCalledWith({ action: 'read', providerId, retryStatus: 'acct-new' }));
    intervals.mockRestore();
  });

  it('offers neither adding nor account settings when the plugin only reports its one login', async () => {
    (window.electronAPI.subscriptionAccounts as { command: unknown }).command = vi.fn(async () => pluginView([]));
    render(<SubscriptionAccountsSection providerId={providerId} />);
    const row = await screen.findByTestId('subscription-account');
    expect(within(row).getByText('me@z.ai')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'subscriptionAccounts.add' })).toBeNull();
    expect(within(row).queryByRole('button', { name: 'providerGroup.member.moreAria' })).toBeNull();
  });

  it('prompts remote exposure confirmation before signing into a name-only plugin account on a shared provider', async () => {
    const api = window.electronAPI as unknown as { maker?: Record<string, unknown> };
    const previousMaker = api.maker;
    const listeners = new Set<(engines: unknown[]) => void>();
    const engine = {
      key: 'zcode-plugin:zcode',
      providerId,
      name: 'ZCode',
      models: [],
      remoteUse: { supported: true, enabled: true, shareSupported: true },
    };
    api.maker = {
      ...(previousMaker ?? {}),
      listPluginEngines: vi.fn(async () => [engine]),
      onPluginEnginesChanged: (cb: (engines: unknown[]) => void) => {
        listeners.add(cb);
        return () => { listeners.delete(cb); };
      },
    };
    const base = pluginView([{ id: 'google', label: 'Google', kind: 'browser' }]);
    const nameOnly: SubscriptionPoolView = {
      ...base,
      accounts: [{ ...base.accounts[0]!, id: 'acct-team', identity: 'Team', accountKey: undefined, status: 'ready' }],
    };
    const command = vi.fn(async () => nameOnly);
    (window.electronAPI.subscriptionAccounts as { command: unknown }).command = command;
    confirmPlacement.mockReset().mockResolvedValueOnce(true);
    try {
      render(<SubscriptionAccountsSection providerId={providerId} />);
      const row = await screen.findByTestId('subscription-account');
      await act(async () => {
        for (const cb of listeners) cb([engine]);
      });
      fireEvent.pointerDown(within(row).getByRole('button', { name: 'providerGroup.member.moreAria' }),
        { button: 0, ctrlKey: false, pointerType: 'mouse' });
      fireEvent.click(await screen.findByRole('menuitem', { name: 'subscriptionAccounts.loginAgain' }));
      await waitFor(() => expect(command).toHaveBeenCalledWith(expect.objectContaining({
        action: 'login',
        providerId,
        accountId: 'acct-team',
        methodId: 'google',
        allowRemoteExposure: true,
      })));
      expect(confirmPlacement).toHaveBeenCalledTimes(1);
      expect(confirmPlacement).toHaveBeenCalledWith(expect.objectContaining({
        description: 'subscriptionAccounts.placement.addSharedDescription',
      }));
    } finally {
      await act(async () => {
        for (const cb of listeners) cb([]);
      });
      api.maker = previousMaker;
    }
  });
});

describe('provider-managed Codex account row', () => {
  const hint = 'subscriptionAccounts.providerManagedAuthRow';
  const relogin = 'Sign in again to second@example.test';
  const managed = (extra: Partial<SubscriptionPoolView['accounts'][number]> = {}): SubscriptionPoolView => ({
    ...view, providerId: 'openai',
    accounts: [{ ...view.accounts[1]!, usage: undefined, status: 'signed-out', authIssue: 'codex-provider-managed-auth', ...extra }],
  });
  const answer = (next: SubscriptionPoolView) =>
    vi.mocked(window.electronAPI.subscriptionAccounts.command).mockResolvedValue(next);

  it('explains the signal beside the existing sign-in button, and drops it after recovery', async () => {
    answer(managed());
    render(<SubscriptionAccountsSection providerId="openai" localHost />);
    const row = await screen.findByTestId('subscription-account');
    expect(within(row).getByText(hint)).toBeTruthy();
    expect(within(row).getByText('subscriptionAccounts.signedOut')).toBeTruthy();
    expect(within(row).getByRole('button', { name: relogin })).toBeTruthy();
    answer(managed({ status: 'ready', authIssue: undefined }));
    await act(async () => { window.dispatchEvent(new Event('focus')); });
    expect(screen.queryByText(hint)).toBeNull();
  });

  it.each([
    ['an older Host without the signal', { authIssue: undefined }],
    ['another sign-in issue', { authIssue: 'account-mismatch' }],
    ['an unavailable row', { status: 'unavailable' }],
  ] as const)('stays unchanged for %s', async (_name, extra) => {
    answer(managed(extra));
    render(<SubscriptionAccountsSection providerId="openai" localHost />);
    await screen.findByTestId('subscription-account');
    expect(screen.queryByText(hint)).toBeNull();
  });

  it('stays unchanged unless the page says the accounts are on this computer', async () => {
    answer(managed());
    render(<SubscriptionAccountsSection providerId="openai" />);
    await screen.findByTestId('subscription-account');
    expect(screen.queryByText(hint)).toBeNull();
  });

  it('has row copy in all locales that keeps the established first sentence', () => {
    const root = resolve(process.cwd(), 'src/renderer/i18n/locales');
    const locales = readdirSync(root);
    expect(locales).toHaveLength(13);
    for (const locale of locales) {
      const copy = JSON.parse(readFileSync(resolve(root, locale, 'common.json'), 'utf8')).subscriptionAccounts;
      const first = String(copy.providerManagedAuth).split(/(?<=[.。])/)[0]!;
      expect(copy.providerManagedAuthRow, locale).toEqual(expect.stringContaining(first));
      expect(copy.providerManagedAuthRow.length, locale).toBeGreaterThan(first.length);
      expect(copy.providerManagedAuthRow, locale).not.toContain('$t(');
    }
  });
});

describe('subscription placement error messages', () => {
  it.each([
    ['coded parameter rejection', createIpcError('INVALID_PARAMS', 'Invalid target'), 'subscriptionAccounts.placement.failed'],
    ['serialized parameter rejection', new Error('[INVALID_PARAMS] Invalid target'), 'subscriptionAccounts.placement.failed'],
    ['coded unsupported capability', createIpcError('UNSUPPORTED_CAPABILITY', 'Capability is not supported by this Host'), 'subscriptionAccounts.placement.needsUpdate'],
    ['serialized unsupported capability', new Error('[UNSUPPORTED_CAPABILITY] Capability is not supported by this Host'), 'subscriptionAccounts.placement.needsUpdate'],
    ['coded channel rejection', createIpcError('DEVICE_LINK_CHANNEL_NOT_ALLOWED', "channel 'subscriptionAccounts:command' not allowed remotely"), 'subscriptionAccounts.placement.needsUpdate'],
    ['serialized channel rejection', new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] channel not allowed remotely'), 'subscriptionAccounts.placement.needsUpdate'],
    ['unknown failure', new Error('boom'), 'subscriptionAccounts.placement.failed'],
    ['missing error', undefined, 'subscriptionAccounts.placement.failed'],
  ])('maps %s to the matching message', (_name, error, expectedKey) => {
    expect(placementErrorKey(error)).toBe(expectedKey);
  });

  it.each([
    ['a parameter rejection', createIpcError('INVALID_PARAMS', 'Invalid target'), 'subscriptionAccounts.placement.failed'],
    ['an unsupported capability', createIpcError('UNSUPPORTED_CAPABILITY', 'Capability is not supported by this Host'), 'subscriptionAccounts.placement.needsUpdate'],
    ['unknown failure', new Error('boom'), 'subscriptionAccounts.placement.failed'],
  ])('shows the matching toast when moving an account fails with %s', async (_name, failure, expectedKey) => {
    const error = vi.spyOn(toast, 'error').mockImplementation(() => '');
    try {
      vi.mocked(window.electronAPI.subscriptionAccounts.command).mockImplementation(async request => {
        if (request.action === 'place') throw failure;
        return { ...view, providerId: 'openai', configured: false, accounts: [view.accounts[0]] };
      });
      render(<SubscriptionAccountsSection providerId="openai" kind="openai" />);
      fireEvent.click(await screen.findByRole('button', { name: /subscriptionAccounts.title/ }));
      const row = await screen.findByTestId('subscription-account');
      fireEvent.pointerDown(within(row).getByRole('button', { name: 'providerGroup.member.moreAria' }),
        { button: 0, ctrlKey: false, pointerType: 'mouse' });
      fireEvent.pointerMove(await screen.findByRole('menuitem', { name: 'subscriptionAccounts.placement.moveTo' }),
        { pointerType: 'mouse' });
      fireEvent.click(await screen.findByRole('menuitem', { name: 'subscriptionAccounts.placement.separate' }));
      await waitFor(() => expect(error).toHaveBeenCalledWith(expectedKey));
    } finally {
      error.mockRestore();
    }
  });
});

describe('Antigravity subscription account quota', () => {
  const agyProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
  const sharedQuotaKey = 'chat.errorExplain.usageLimit.cause2';
  const makeAgyAccount = (
    id: string,
    overrides: Partial<SubscriptionPoolView['accounts'][number]> = {},
  ): SubscriptionPoolView['accounts'][number] => ({
    id,
    paused: false,
    limit: 4,
    weight: 1,
    directory: `/home/.gemini/${id}`,
    status: 'ready',
    running: 0,
    identity: 'studio@example.test',
    plan: 'Google AI Pro',
    accountKey: 'plugin:verified-fp-same',
    usage: {
      plugin: {
        updatedAt: Date.now(),
        windows: [
          {
            label: 'Gemini Models · weekly',
            windowMinutes: 10_080,
            remainingPercent: 100,
            resetsAt: Date.now() + 5 * 86_400_000,
            models: ['gemini-4-neon'],
          },
        ],
      },
    },
    ...overrides,
  });
  const makeAgyView = (
    accounts: SubscriptionPoolView['accounts'],
    providerId = agyProviderId,
  ): SubscriptionPoolView => ({
    providerId,
    configured: true,
    strategy: 'expiring',
    pluginEngine: {
      engineKey: '_root__cindy-antigravity-acp:agy',
      methods: [{ id: 'oauth-personal', label: 'Google', kind: 'browser' }],
      canRefreshUsage: true,
    },
    accounts,
  });

  it.each([
    { language: 'en', short: 35, prefix: 'Remaining', summary: ['<1%', '<1%', '0%', '1%', '<1%', ''] },
    { language: 'zh-CN', short: 35, prefix: '剩余', summary: ['<1%', '<1%', '0%', '1%', '<1%', ''] },
    { language: 'zh-CN', short: 0, prefix: '剩余', summary: ['0%', '0%', '0%', '0%', '0%', ''] },
  ])('shows each Gemini account’s usable quota in the collapsed summary ($language, short $short%)', async ({
    language, short, prefix, summary: expectedSummary,
  }) => {
    quotaMessages = language === 'en' ? enMessages.quotaCard : zhMessages.quotaCard;
    const now = Date.now();
    const model = 'gemini-4-neon';
    const values = [0.72, 0.11, 0, 1, 0.1, null];
    const accounts = values.map((remainingPercent, index) => makeAgyAccount(`helium-${index}`, {
      accountKey: `helium-${index}`,
      label: `Helium ${index}`,
      usage: { plugin: { updatedAt: now, windows: remainingPercent === null ? [] : [
        { label: 'Gemini Models · weekly', models: [model], windowMinutes: 10_080, remainingPercent, resetsAt: now + 172_800_000 },
        { label: 'Gemini Models · 5 h', models: [model], windowMinutes: 300, remainingPercent: short, resetsAt: now + 3_600_000 },
        { label: 'Claude and GPT Models · weekly', models: ['claude-opus-4-6-thinking'], windowMinutes: 10_080, remainingPercent: 80 },
      ] } },
    }));
    vi.mocked(window.electronAPI.subscriptionAccounts.command).mockResolvedValue(makeAgyView(accounts));
    render(<SubscriptionAccountsSection providerId={agyProviderId} providerName="Antigravity" />);

    const expanded = await screen.findAllByTestId('subscription-account');
    const weeklyLabels = ['<1%', '<1%', '0%', '1%', '<1%', ''];
    expanded.forEach((row, index) => {
      const values = within(row).queryAllByRole('progressbar').map(bar => bar.getAttribute('aria-valuetext'));
      const weeklyLabel = weeklyLabels[index];
      if (weeklyLabel) expect(values).toContain(`${prefix} ${weeklyLabel}`);
      else expect(values).toEqual([]);
    });
    fireEvent.click(screen.getByRole('button', { name: /subscriptionAccounts.title/ }));
    const collapsed = await screen.findByTestId('subscription-accounts-summary');
    const expectedLabels = accounts.map(({ label }, index) => expectedSummary[index] ? `${prefix} ${expectedSummary[index]}` : '');
    expect(accounts.map(({ label }) => within(collapsed).getByText(label!).nextElementSibling?.textContent ?? '')).toEqual(expectedLabels);
    const accessibleName = accounts.map(({ label }, index) => `${label}${expectedLabels[index]}`).join('').replace(/\s/g, '');
    expect(screen.queryByRole('button', { name: name => name.replace(/\s/g, '') === accessibleName })).toBe(collapsed);
  });

  it('marks both verified rows sharing the same accountKey as one shared quota while preserving independent controls and refresh', async () => {
    const first = makeAgyAccount('default', { usage: undefined });
    const second = makeAgyAccount('cindy-second');
    const command = vi.fn(async () => makeAgyView([first, second]));
    (window.electronAPI.subscriptionAccounts as { command: unknown }).command = command;

    render(<SubscriptionAccountsSection providerId={agyProviderId} providerName="Antigravity" />);

    const rows = await screen.findAllByTestId('subscription-account');
    expect(rows).toHaveLength(2);
    for (const row of rows) {
      expect(within(row).getByTestId('subscription-account-shared-quota').textContent).toBe(sharedQuotaKey);
      expect(within(row).getByRole('switch')).toBeTruthy();
      expect(within(row).getByRole('button', { name: 'providerGroup.member.moreAria' })).toBeTruthy();
    }

    fireEvent.click(within(rows[0]!).getByRole('button', { name: 'subscriptionAccounts.refreshUsage' }));
    await waitFor(() => expect(command).toHaveBeenCalledWith({
      action: 'read',
      providerId: agyProviderId,
      refreshUsageAccountId: 'default',
    }));

    fireEvent.click(screen.getByRole('button', { name: /subscriptionAccounts.title/ }));
    const summary = await screen.findByTestId('subscription-accounts-summary');
    expect(within(summary).getByTestId('subscription-accounts-summary-shared-quota').textContent).toBe(sharedQuotaKey);
  });

  it('marks only the rows in a verified duplicate accountKey group (including limited status) and leaves distinct, paused or signed-out accounts unmarked', async () => {
    const first = makeAgyAccount('default', { status: 'limited' });
    const second = makeAgyAccount('cindy-second', { status: 'ready' });
    const pausedDuplicate = makeAgyAccount('cindy-paused', { paused: true });
    const signedOutDuplicate = makeAgyAccount('cindy-signed-out', { status: 'signed-out' });
    const distinct = makeAgyAccount('cindy-other', {
      identity: 'other@example.test',
      accountKey: 'plugin:verified-fp-other',
    });
    (window.electronAPI.subscriptionAccounts as { command: unknown }).command = vi.fn(async () =>
      makeAgyView([first, second, pausedDuplicate, signedOutDuplicate, distinct]),
    );

    render(<SubscriptionAccountsSection providerId={agyProviderId} providerName="Antigravity" />);

    const rows = await screen.findAllByTestId('subscription-account');
    expect(rows).toHaveLength(5);
    expect(within(rows[0]!).getByTestId('subscription-account-shared-quota').textContent).toBe(sharedQuotaKey);
    expect(within(rows[1]!).getByTestId('subscription-account-shared-quota').textContent).toBe(sharedQuotaKey);
    expect(within(rows[2]!).queryByTestId('subscription-account-shared-quota')).toBeNull();
    expect(within(rows[3]!).queryByTestId('subscription-account-shared-quota')).toBeNull();
    expect(within(rows[4]!).queryByTestId('subscription-account-shared-quota')).toBeNull();
  });

  it.each([
    [
      'different accountKeys with the same email',
      agyProviderId,
      'Antigravity',
      [
        makeAgyAccount('default', { accountKey: 'plugin:verified-fp-a', identity: 'same@example.test' }),
        makeAgyAccount('cindy-second', { accountKey: 'plugin:verified-fp-b', identity: 'same@example.test' }),
      ],
    ],
    [
      'missing or whitespace accountKey',
      agyProviderId,
      'Antigravity',
      [
        makeAgyAccount('default', { accountKey: undefined }),
        makeAgyAccount('cindy-second', { accountKey: '   ' }),
      ],
    ],
    [
      'one signed-out row with the same accountKey',
      agyProviderId,
      'Antigravity',
      [
        makeAgyAccount('default'),
        makeAgyAccount('cindy-second', { status: 'signed-out' }),
      ],
    ],
    [
      'one unavailable row with the same accountKey',
      agyProviderId,
      'Antigravity',
      [
        makeAgyAccount('default'),
        makeAgyAccount('cindy-second', { status: 'unavailable' }),
      ],
    ],
    [
      'one row with authIssue sharing the same accountKey',
      agyProviderId,
      'Antigravity',
      [
        makeAgyAccount('default'),
        makeAgyAccount('cindy-second', { authIssue: 'account-mismatch', signedInIdentity: 'other@example.test' }),
      ],
    ],
    [
      'one paused row with the same accountKey',
      agyProviderId,
      'Antigravity',
      [
        makeAgyAccount('default'),
        makeAgyAccount('cindy-second', { paused: true }),
      ],
    ],
    [
      'single valid row',
      agyProviderId,
      'Antigravity',
      [makeAgyAccount('default')],
    ],
    [
      'non-Antigravity plugin provider',
      'acp-plugin:zcode-plugin:zcode',
      'ZCode',
      [
        makeAgyAccount('default'),
        makeAgyAccount('cindy-second'),
      ],
    ],
    [
      'non-Antigravity built-in provider',
      'anthropic',
      'Claude',
      [
        makeAgyAccount('default'),
        makeAgyAccount('cindy-second'),
      ],
    ],
  ] as const)('does not show shared-quota notice for %s', async (_label, providerId, providerName, accounts) => {
    const nextView: SubscriptionPoolView = providerId.startsWith('acp-plugin:')
      ? makeAgyView([...accounts], providerId)
      : { providerId, configured: true, strategy: 'expiring', accounts: [...accounts] };
    (window.electronAPI.subscriptionAccounts as { command: unknown }).command = vi.fn(async () => nextView);

    render(<SubscriptionAccountsSection providerId={providerId} providerName={providerName} />);

    if (accounts.length === 1) {
      fireEvent.click(await screen.findByRole('button', { name: /subscriptionAccounts.title/ }));
    }
    const rows = await screen.findAllByTestId('subscription-account');
    expect(rows).toHaveLength(accounts.length);
    expect(screen.queryByTestId('subscription-account-shared-quota')).toBeNull();
    expect(screen.queryByTestId('subscription-accounts-summary-shared-quota')).toBeNull();
  });
});
