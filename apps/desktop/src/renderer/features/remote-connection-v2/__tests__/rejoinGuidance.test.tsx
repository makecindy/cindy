// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import common from '@/i18n/locales/zh-CN/common.json';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { setCurrentAuthDeviceId } from '@/lib/authDeviceIdStore';
import { useDeviceLinkSettings } from '@/hooks/useDeviceLinkSettings';
import { NetworkProtocolCard } from '../NetworkProtocolCard';
import { rejoinMessage } from '../useRejoinGuidance';

const alerts = vi.hoisted(() => ({ error: vi.fn(() => 'notice'), dismiss: vi.fn(), update: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: alerts }));
vi.mock('@/features/device-link/remoteProjectsStore', () => ({ remoteProjectsStore: {} }));

const i18n = createInstance();
await i18n.init({ lng: 'zh-CN', resources: { 'zh-CN': { translation: common } }, interpolation: { escapeValue: false } });
const target = 'Studio';
const hints = { phones: ['Pocket', 'Tablet'], computers: ['Desk'], target, uncertain: false };
const directory = {
  accountDirectory: true, devices: [{ deviceId: 'local-private', isSelf: true, name: target }],
  displayBudget: { remainingMs: 15000 }, rejoinHints: hints,
};

function Settings({ onlyEncrypted }: { onlyEncrypted: boolean }) {
  const settings = useDeviceLinkSettings();
  return (
    <>
      <button onClick={() => void settings.rejoin()}>Retry from devices</button>
      <NetworkProtocolCard guidance={settings.rejoinGuidance} v2={{
        enabled: true, onlyEncrypted, setEnabled: vi.fn(), changedBy: null, removed: false,
        identityRefused: true, identityRefusedReason: 'reenrollment-approval',
      }} />
    </>
  );
}

function start(onlyEncrypted = false) {
  setDataOwnerGeneration('scope');
  setCurrentAuthDeviceId('local-private');
  const subscribe = () => () => {};
  let refresh = () => {};
  const api = {
    rejoin: vi.fn(async () => ({ agentNet: 'requires-approval' })),
    listDevices: vi.fn().mockResolvedValue(directory),
    getState: async () => ({ linkStatus: 'online' }),
    onPresenceChanged: (fn: () => void) => { refresh = fn; return () => {}; },
    onOwnershipChanged: subscribe, onStatusChanged: subscribe, onConnectionIssue: subscribe,
    onControlledState: subscribe, onControlTargetChanged: subscribe,
  };
  Object.assign(window, { electronAPI: { deviceLink: api } });
  render(<I18nextProvider i18n={i18n}><Settings onlyEncrypted={onlyEncrypted} /></I18nextProvider>);
  return { api, refresh: () => refresh() };
}

afterEach(() => {
  cleanup();
  setCurrentAuthDeviceId(null);
  setDataOwnerGeneration(null);
  Reflect.deleteProperty(window, 'electronAPI');
  vi.clearAllMocks();
  vi.useRealTimers();
});

it.each(['重新加入 Agent-Net', 'Retry from devices'])('keeps encrypted-only approval guidance on %s', async name => {
  const { api } = start(true);
  const card = await screen.findByText(/Pocket/);
  expect(screen.queryByText(/已退回 Device Link/)).toBeNull();
  api.rejoin.mockRejectedValueOnce(new Error(
    "Error invoking remote method 'device-link:rejoin': Error: [AGENT_NET_REJOIN_REQUIRES_APPROVAL] AGENT_NET_REJOIN_FAILED",
  ));
  fireEvent.click(screen.getByRole('button', { name }));
  await waitFor(() => expect(alerts.error).toHaveBeenCalledWith(card.textContent, {
    title: common.settings.remoteControl.v2.rejoinGuide.reason,
  }));
  expect(api.rejoin).toHaveBeenCalledTimes(1);
});

it('does not suggest removal on an ordinary encrypted-only failure', async () => {
  const { api } = start(true);
  await screen.findByText(/Pocket/);
  api.rejoin.mockRejectedValueOnce(new Error('[PRECONDITION_FAILED] AGENT_NET_REJOIN_FAILED'));
  fireEvent.click(screen.getByRole('button', { name: '重新加入 Agent-Net' }));
  await waitFor(() => expect(alerts.error).toHaveBeenCalledWith(common.settings.devices.rejoin.failed));
});

it('keeps the persistent message and rejoin error aligned, including after a failed refresh', async () => {
  const { api, refresh } = start();
  const node = await screen.findByText(/Pocket/);
  const text = rejoinMessage(i18n.t, hints);
  expect(node.textContent).toContain(text);
  expect(text).toContain('Tablet');
  expect(text).toContain('Desk');
  expect(text).toContain('「Studio」');
  expect(text).not.toContain('private');
  fireEvent.click(screen.getByRole('button', { name: '重新加入 Agent-Net' }));
  await waitFor(() => expect(alerts.error).toHaveBeenCalledWith(text, { title: common.settings.remoteControl.v2.rejoinGuide.reason }));
  api.listDevices.mockRejectedValueOnce(new Error('[PERMISSION_DENIED] denied'));
  await act(async () => refresh());
  expect(screen.queryByText(/Pocket/)).toBeNull();
  expect(screen.getByText(/没有权限读取/)).toBeTruthy();
  expect(alerts.update).toHaveBeenLastCalledWith('notice', expect.stringContaining('没有权限读取'));
});

it.each([{ stale: true }, { partial: true }, { accountDirectory: false }, { devices: [] },
  { devices: [{ deviceId: 'wrong', isSelf: true }] }, { displayBudget: { remainingMs: 0 } }])(
  'drops names on non-authoritative refresh %j', async change => {
    const { api, refresh } = start();
    await screen.findByText(/Pocket/);
    api.listDevices.mockResolvedValueOnce({ ...directory, ...change });
    await act(async () => refresh());
    expect(screen.queryByText(/Pocket/)).toBeNull();
    expect(screen.getByText(/无法核实当前设备名单/)).toBeTruthy();
  },
);

it('expires names even when the directory is quiet', async () => {
  vi.useFakeTimers();
  await act(async () => { start(); });
  expect(screen.getByText(/Pocket/)).toBeTruthy();
  act(() => vi.advanceTimersByTime(15001));
  expect(screen.queryByText(/Pocket/)).toBeNull();
});

it('drops an in-flight result on account change', async () => {
  const { api } = start();
  await screen.findByText(/Pocket/);
  const pending = Promise.withResolvers<{ agentNet: string }>();
  api.rejoin.mockReturnValueOnce(pending.promise);
  fireEvent.click(screen.getByRole('button', { name: '重新加入 Agent-Net' }));
  api.listDevices.mockResolvedValue({ devices: [] });
  act(() => setDataOwnerGeneration('other-scope'));
  await act(async () => pending.resolve({ agentNet: 'requires-approval' }));
  expect(screen.queryByText(/Pocket/)).toBeNull();
  expect(alerts.error).not.toHaveBeenCalled();
});

it('distinguishes offline, unknown and ambiguous records without suggesting a guess', () => {
  const empty = { ...hints, phones: [], computers: [] };
  expect(rejoinMessage(i18n.t, empty)).toContain('未找到合适的在线设备');
  expect(rejoinMessage(i18n.t, { ...empty, uncertain: true })).toContain('无法确认其他在线设备');
  const ambiguous = rejoinMessage(i18n.t, { ...hints, target: undefined });
  expect(ambiguous).toContain('无法区分时不要删除');
  expect(ambiguous).not.toContain('Pocket');
});

it('uses the latest directory when rejoin resolves after a rename', async () => {
  const { api, refresh } = start();
  await screen.findByText(/Pocket/);
  const pending = Promise.withResolvers<{ agentNet: string }>();
  api.rejoin.mockReturnValueOnce(pending.promise);
  fireEvent.click(screen.getByRole('button', { name: '重新加入 Agent-Net' }));
  const updated = { ...hints, phones: ['Travel'] };
  api.listDevices.mockResolvedValueOnce({ ...directory, rejoinHints: updated });
  await act(async () => refresh());
  await act(async () => pending.resolve({ agentNet: 'requires-approval' }));
  expect(alerts.error).toHaveBeenCalledWith(rejoinMessage(i18n.t, updated), expect.anything());
  expect(screen.queryByText(/Pocket/)).toBeNull();
  act(() => setDataOwnerGeneration(null));
  expect(alerts.dismiss).toHaveBeenCalledWith('notice');
});
