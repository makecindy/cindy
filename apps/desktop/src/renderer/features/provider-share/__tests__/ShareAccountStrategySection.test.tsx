// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { SUBSCRIPTION_ACCOUNTS_CHANNEL } from '../../../../shared/subscriptionAccounts';
import { ShareAccountStrategySection } from '../ShareAccountStrategySection';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthUser: () => null }));

const pick = 'modelGroups.settings.pick';
const title = (strategy: string) => `modelGroups.strategy.${strategy}.title`;
const local = vi.fn();
const remote = vi.fn();
let strategy = 'expiring';
let accounts = 2;
let presence: (snapshot: { deviceId: string; online: boolean }) => void = () => undefined;
let edited: (event: { providerId: string; change?: 'usage' | 'load' }) => void = () => undefined;

const answer = async (command: { action: string; providerId: string; strategy?: string }) => {
  if (command.action === 'configure') strategy = command.strategy!;
  return { providerId: command.providerId, configured: true, strategy,
    accounts: Array.from({ length: accounts }, (_, index) => ({ id: `account-${index}` })) };
};
const choose = async (option: string) => {
  fireEvent.keyDown(await screen.findByRole('combobox', { name: pick }), { key: 'ArrowDown' });
  fireEvent.click(await screen.findByRole('option', { name: title(option) }));
};

beforeEach(() => {
  Object.defineProperty(Element.prototype, 'scrollIntoView', { configurable: true, value: vi.fn() });
  strategy = 'expiring';
  accounts = 2;
  local.mockReset().mockImplementation(answer);
  remote.mockReset().mockImplementation(async (_deviceId: string, _channel: string, [command]) => answer(command));
  Object.assign(window, { electronAPI: {
    subscriptionAccounts: { command: local, onChanged: (listener: typeof edited) => { edited = listener; return () => undefined; } },
    deviceLink: {
      invoke: remote, onRemotePush: () => () => undefined, onStatusChanged: () => () => undefined,
      onPresenceChanged: (listener: typeof presence) => { presence = listener; return () => undefined; },
    },
  } });
});
afterEach(cleanup);

describe('ShareAccountStrategySection', () => {
  it('offers automatic and in-order, and saves the picked one on this computer', async () => {
    render(<ShareAccountStrategySection providerId="anthropic" />);
    fireEvent.keyDown(await screen.findByRole('combobox', { name: pick }), { key: 'ArrowDown' });
    expect((await screen.findAllByRole('option')).map(option => option.textContent))
      .toEqual(['expiring', 'order'].map(title));
    fireEvent.click(screen.getByRole('option', { name: title('order') }));
    await waitFor(() => expect(local).toHaveBeenCalledWith({ action: 'configure', providerId: 'anthropic', strategy: 'order' }));
    expect(await screen.findByText('modelGroups.strategy.order.hint')).toBeTruthy();
    expect(remote).not.toHaveBeenCalled();
  });

  it('shows a retired choice of the managed computer and changes it back to automatic there', async () => {
    strategy = 'rotate';
    render(<ShareAccountStrategySection providerId="anthropic" deviceId="studio" />);
    expect(await screen.findByText('modelGroups.strategy.rotate.hint')).toBeTruthy();
    await choose('expiring');
    await waitFor(() => expect(remote).toHaveBeenCalledWith('studio', SUBSCRIPTION_ACCOUNTS_CHANNEL,
      [{ action: 'configure', providerId: 'anthropic', strategy: 'expiring' }]));
    expect(await screen.findByText('modelGroups.strategy.expiring.hint')).toBeTruthy();
    expect(local).not.toHaveBeenCalled();
  });

  it.each([
    ['[UNSUPPORTED_CAPABILITY] Subscription account pool changes are unavailable', 'providerShare.accountPick.unsupported'],
    ['[SUBSCRIPTION_ACCOUNT_FAILED] Could not update accounts', 'providerShare.accountPick.saveFailed'],
  ])('keeps the saved choice and explains a rejected change: %s', async (message, notice) => {
    render(<ShareAccountStrategySection providerId="anthropic" deviceId="studio" />);
    await screen.findByRole('combobox', { name: pick });
    remote.mockRejectedValueOnce(new Error(message));
    await choose('order');
    expect((await screen.findByRole('alert')).textContent).toContain(notice);
    expect(screen.getByText('modelGroups.strategy.expiring.hint')).toBeTruthy();
  });

  it('follows an edit made elsewhere without rereading on usage updates', async () => {
    render(<ShareAccountStrategySection providerId="anthropic" />);
    await screen.findByRole('combobox', { name: pick });
    act(() => edited({ providerId: 'anthropic', change: 'usage' }));
    expect(local).toHaveBeenCalledTimes(1);
    strategy = 'weighted';
    act(() => edited({ providerId: 'anthropic' }));
    expect(await screen.findByText('modelGroups.strategy.weighted.hint')).toBeTruthy();
  });

  it.each([
    { providerId: 'openai-second', poolKind: 'openai', own: 'openai', other: 'anthropic' },
    { providerId: 'acp-plugin:one:agy~aaaaaaaa', poolKind: undefined, own: 'acp-plugin:one:agy~aaaaaaaa', other: 'acp-plugin:one:agy' },
  ] as const)('rereads $providerId only for its own account edits', async ({ providerId, poolKind, own, other }) => {
    render(<ShareAccountStrategySection providerId={providerId} poolKind={poolKind} />);
    await screen.findByRole('combobox', { name: pick });
    act(() => edited({ providerId: other }));
    expect(local).toHaveBeenCalledTimes(1);
    act(() => edited({ providerId: own }));
    await waitFor(() => expect(local).toHaveBeenCalledTimes(2));
  });

  it('keeps a newer choice made elsewhere while a save is finishing', async () => {
    render(<ShareAccountStrategySection providerId="anthropic" />);
    await screen.findByRole('combobox', { name: pick });
    let finish: () => void = () => undefined;
    local.mockImplementationOnce((command) => new Promise((resolve) => {
      finish = () => resolve({ providerId: command.providerId, configured: true, strategy: 'order', accounts: [{}, {}] });
    }));
    await choose('order');
    strategy = 'rotate';
    act(() => edited({ providerId: 'anthropic' }));
    expect(await screen.findByText('modelGroups.strategy.rotate.hint')).toBeTruthy();
    await act(async () => finish());
    expect(screen.getByText('modelGroups.strategy.rotate.hint')).toBeTruthy();
    expect(screen.queryByText('modelGroups.strategy.order.hint')).toBeNull();
  });

  it('appears once an unreachable computer comes back', async () => {
    remote.mockRejectedValueOnce(new Error('offline'));
    render(<ShareAccountStrategySection providerId="anthropic" deviceId="studio" />);
    await act(async () => undefined);
    expect(screen.queryByTestId('share-account-strategy')).toBeNull();
    act(() => presence({ deviceId: 'studio', online: true }));
    expect(await screen.findByRole('combobox', { name: pick })).toBeTruthy();
  });

  it.each(['one account', 'unreadable accounts'])('stays out of the page with %s', async (state) => {
    accounts = 1;
    if (state === 'unreadable accounts') local.mockRejectedValue(new Error('offline'));
    render(<ShareAccountStrategySection providerId="anthropic" />);
    await act(async () => undefined);
    expect(local).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('share-account-strategy')).toBeNull();
  });
});
