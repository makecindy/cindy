// @vitest-environment jsdom

import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import type { OpenAiGroupAccount, OpenAiGroupAccountDetail } from '../../../../shared/openAiAccountGroup';
import { OpenAiAccountGroupSection, useOpenAiAccountGroup } from '../OpenAiAccountGroupSection';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ i18n: { language: 'en' }, t: (key: string, args?: { name: string }) => args ? key + ' ' + args.name : key }),
}));

function Group({ providerId }: { providerId: string }) {
  const group = useOpenAiAccountGroup(providerId);
  return <ConfirmDialogProvider><OpenAiAccountGroupSection providerId={providerId} group={group} /></ConfirmDialogProvider>;
}

// Unit through the standalone API key settings entry: keep the test action
// without duplicating the provider's identity, and never retry a failed probe automatically.
it('shows why a standalone key test failed and only retries on another click', async () => {
  const account: OpenAiGroupAccount = { id: 'fixture-key', name: 'Fixture key', kind: 'apiKey', included: true,
    connected: true, checks: [{ agent: 'codex' }] };
  const command = vi.fn(async (input: { action: string }) => input.action === 'account-detail'
    ? { accounts: [account] } : { ok: false, code: 'INVALID_PROBE_RESPONSE' });
  Object.assign(window, { electronAPI: { providerGroup: { command } } });
  render(<Group providerId={account.id} />);
  const button = await screen.findByRole('button', { name: 'settings.providers.custom.test.button · Fixture key' });
  expect(screen.queryByText('Fixture key')).toBeNull();
  expect(screen.queryByText('openAiAccountGroup.title')).toBeNull();
  fireEvent.click(button);
  await screen.findByText('providerError.INVALID_PROBE_RESPONSE');
  expect(command.mock.calls.filter(([input]) => input.action === 'account-test')).toHaveLength(1);
  expect(screen.queryByRole('button', { name: 'commonUi.retry' })).toBeNull();
  fireEvent.click(button);
  await waitFor(() => expect(command.mock.calls.filter(([input]) => input.action === 'account-test')).toHaveLength(2));
});

// Unit, real settings component with IPC fixture. An incoming durable pause
// must replace an earlier displayed success and select the same engine to test.
it('updates a previously successful credential when its billing hold changes', async () => {
  let checks: NonNullable<OpenAiGroupAccount['checks']> = [{ agent: 'codex', result: { ok: true } }, { agent: 'pi', result: { ok: true } }];
  let notify!: () => void;
  const command = vi.fn(async (input: { action: string; agent?: string }) => {
    if (input.action === 'account-test') {
      checks = checks.map(check => check.agent === input.agent ? { agent: check.agent, result: { ok: true } } : check);
      return { ok: true };
    }
    return { accounts: [{ id: 'fixture-key', name: 'Fixture', kind: 'apiKey', included: true, connected: true, checks }] };
  });
  Object.assign(window, { electronAPI: { providerGroup: { command, onChanged: (fn: () => void) => { notify = fn; return () => {}; } } } });
  render(<Group providerId="fixture-key" />);
  await waitFor(() => expect(screen.getAllByText('openAiAccountGroup.testPassed')).toHaveLength(2));
  checks = [{ agent: 'codex', result: { ok: true } }, { agent: 'pi', blocked: true,
    result: { ok: false, code: 'QUOTA_EXCEEDED', billingCode: 'credit_balance_exhausted' } }];
  await act(async () => notify());
  expect(await screen.findByText('openAiAccountGroup.billingPaused')).toBeTruthy();
  expect(screen.getAllByText('openAiAccountGroup.testPassed')).toHaveLength(1);
  fireEvent.click(screen.getByRole('button', { name: 'settings.providers.custom.test.button · Pi · Fixture' }));
  expect(command).toHaveBeenCalledWith({ action: 'account-test', providerId: 'fixture-key', accountId: 'fixture-key', agent: 'pi' });
  await waitFor(() => expect(screen.getAllByText('openAiAccountGroup.testPassed')).toHaveLength(2));
  expect(screen.queryByText('openAiAccountGroup.billingPaused')).toBeNull();
  expect(screen.queryByRole('dialog')).toBeNull();
});

// Unit through the real component and its IPC boundary. A failed read used to
// leave strategy absent with no way for the member's page to recover.
it('recovers a failed group read and saves against its target from the member page', async () => {
  const key: OpenAiGroupAccount = { id: 'fixture-key', name: 'Fixture key', kind: 'apiKey', included: true,
    connected: true, checks: [{ agent: 'codex' }] };
  const subscription: OpenAiGroupAccount = { id: 'openai', name: 'Fixture subscription', kind: 'subscription', included: true, connected: true };
  const detail: OpenAiGroupAccountDetail = { accounts: [key], group: { providerId: 'openai', members: [subscription, key],
    config: { strategy: 'expiring', autoSwitch: true, members: [{ key: 'local', kind: 'local', agentDeviceId: null,
      providerId: 'openai', weight: 1, limit: 4, paused: false }], localAccountIds: [key.id] } } };
  const command = vi.fn(async (input: { action: string }) => input.action === 'account-detail' ? detail : detail.group?.config);
  command.mockRejectedValueOnce(new Error('fixture read failed'));
  Object.assign(window, { electronAPI: { providerGroup: { command },
    subscriptionAccounts: { command: async () => ({ accounts: [] }) } } });
  render(<Group providerId={key.id} />);
  expect(screen.getByRole('status').textContent).toContain('providerGroup.section.loading');
  await screen.findByRole('alert');
  fireEvent.click(screen.getByRole('button', { name: 'commonUi.retry' }));
  expect(await screen.findAllByTestId('openai-group-account')).toHaveLength(2);
  expect(screen.queryByRole('alert')).toBeNull();
  // 这几个账号怎么分就在这一页设置(2026-11-28 用户裁决，取代 11-26 的「只在智能路由里改」)。
  expect(screen.getByTestId('route-strategy-control')).toBeTruthy();
  expect(screen.getByRole('combobox', { name: 'modelGroups.settings.pick' })).toBeTruthy();
  // 每个账号的开关仍在这里，保存到目标组。
  fireEvent.click(screen.getByRole('switch', { name: 'providerGroup.member.assignAria Fixture key' }));
  await waitFor(() => expect(command).toHaveBeenCalledWith({
    action: 'account-allocation', providerId: 'openai', expectedConfig: detail.group?.config, edit: { accountId: key.id, paused: true },
  }));
});

// Unit through the real component and its IPC boundary.
// 2026-11-28 用户裁决：混合组里几个账号怎么分、谁先谁后都在这一页设置(原来选法与「按顺序」时的先后只能在智能路由里改)；
// 先后用每行最左边的手柄(键盘聚焦后按方向键挪一格)，不再有上下箭头。两样都走账号分配命令，不经整份组配置保存，
// 免得覆盖账号分配里存的先后与权重。
// 失效后果：这一页改不了选法或先后；或保存时带上过期的整份配置。最小输入：一个混合组(订阅 + 一个 API key)，选法为「自动」。
it('sets the strategy and the order of a mixed group from this page through the account allocation', async () => {
  const key: OpenAiGroupAccount = { id: 'fixture-key', name: 'Fixture key', kind: 'apiKey', included: true, connected: true };
  const subscription: OpenAiGroupAccount = { id: 'openai', name: 'Fixture subscription', kind: 'subscription', included: true, connected: true };
  const config = { strategy: 'expiring' as const, autoSwitch: true, members: [{ key: 'local', kind: 'local' as const, agentDeviceId: null,
    providerId: 'openai', weight: 1, limit: 4, paused: false }], localAccountIds: [key.id] };
  const detail: OpenAiGroupAccountDetail = { accounts: [key], group: { providerId: 'openai', members: [subscription, key], config } };
  const command = vi.fn(async (input: { action: string }) => input.action === 'account-detail' ? detail : config);
  Object.assign(window, { electronAPI: { providerGroup: { command }, subscriptionAccounts: { command: async () => ({ accounts: [] }) } } });
  Element.prototype.scrollIntoView ??= () => undefined;
  render(<Group providerId="openai" />);
  expect(await screen.findAllByTestId('openai-group-account')).toHaveLength(2);
  expect(screen.queryByRole('button', { name: 'modelGroups.settings.moveUp' })).toBeNull();

  await act(async () => { fireEvent.keyDown(screen.getAllByRole('button', { name: /settings\.providers\.order\.handle/ })[0]!, { key: 'ArrowDown' }); });
  expect(command).toHaveBeenCalledWith({
    action: 'account-allocation', providerId: 'openai', expectedConfig: config, edit: { order: [key.id, 'openai'] },
  });

  await waitFor(() => expect(screen.getByRole('combobox', { name: 'modelGroups.settings.pick' })).toHaveProperty('disabled', false));
  fireEvent.click(screen.getByRole('combobox', { name: 'modelGroups.settings.pick' }));
  fireEvent.click(await screen.findByRole('option', { name: 'modelGroups.strategy.order.title' }));
  await waitFor(() => expect(command).toHaveBeenCalledWith({
    action: 'account-allocation', providerId: 'openai', expectedConfig: config, edit: { strategy: 'order' },
  }));
});
