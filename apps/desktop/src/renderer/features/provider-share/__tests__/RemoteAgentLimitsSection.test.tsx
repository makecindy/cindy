// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { RemoteAgentLimitsSection, type RemoteAgentLimitsDrafts } from '../RemoteAgentLimitsSection';

const command = vi.hoisted(() => vi.fn());
vi.mock('../../provider-group/providerManagement', () => ({
  providerShareManagementCommand: command,
  providerManagementErrorKey: () => 'providerGroup.management.unsupported',
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));

const view = (perDevice = 16, total = 64, isCustomized = false) => ({
  value: { perDevice, total }, defaults: { perDevice: 16, total: 64 }, isCustomized,
  customizedKeys: isCustomized ? ['perDevice', 'total'] : [],
  usage: { total: 0, devices: 0, largestDevice: 0 },
});
const input = (key: 'perDevice' | 'total') => screen.getByTestId(`remote-agent-limit-${key}`) as HTMLInputElement;
const button = (key: 'save' | 'reset') => screen.getByRole('button', { name: `providerShare.runLimits.${key}` }) as HTMLButtonElement;

function SwitchingLimits({ provider, deviceId, remoteInvocationEnabled }: { provider: string; deviceId?: string; remoteInvocationEnabled?: boolean }) {
  const drafts = useState<RemoteAgentLimitsDrafts>({});
  return <RemoteAgentLimitsSection key={provider} deviceId={deviceId} drafts={drafts} remoteInvocationEnabled={remoteInvocationEnabled} />;
}

beforeEach(() => {
  setDataOwnerGeneration('owner-a');
  command.mockReset().mockResolvedValue(view());
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

describe('RemoteAgentLimitsSection', () => {
  it('saves only edited fields, including an explicitly chosen default', async () => {
    render(<RemoteAgentLimitsSection />);
    await waitFor(() => expect(input('perDevice').value).toBe('16'));
    fireEvent.change(input('perDevice'), { target: { value: '32' } });
    fireEvent.click(button('save'));
    await waitFor(() => expect(command).toHaveBeenLastCalledWith({ action: 'set-run-limits', limits: { perDevice: 32 } }, undefined));
    await waitFor(() => expect(button('save').disabled).toBe(true));
    fireEvent.change(input('perDevice'), { target: { value: '24' } });
    fireEvent.change(input('perDevice'), { target: { value: '16' } });
    expect(button('save').disabled).toBe(false);
    fireEvent.click(button('save'));
    await waitFor(() => expect(command).toHaveBeenLastCalledWith({ action: 'set-run-limits', limits: { perDevice: 16 } }, undefined));
  });

  it('accepts slow reads instead of superseding every response with the next poll', async () => {
    vi.useFakeTimers();
    command.mockImplementation(() => new Promise(resolve => setTimeout(() => resolve(view()), 6_000)));
    render(<RemoteAgentLimitsSection deviceId="slow-computer" />);
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(command).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(input('perDevice').value).toBe('16');
    await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
    expect(command).toHaveBeenCalledTimes(2);
    expect(input('total').value).toBe('64');
  });
  it('validates both limits, saves on the selected computer and resets its overrides', async () => {
    render(<RemoteAgentLimitsSection deviceId="provider-computer" />);
    await waitFor(() => expect(input('perDevice').value).toBe('16'));
    fireEvent.change(input('perDevice'), { target: { value: '65' } });
    expect(button('save').disabled).toBe(true);
    expect(screen.getByRole('alert').textContent).toBe('providerShare.runLimits.invalid');
    fireEvent.change(input('total'), { target: { value: '100' } });
    command.mockResolvedValueOnce(view(65, 100, true));
    fireEvent.click(button('save'));
    await waitFor(() => expect(command).toHaveBeenCalledWith({ action: 'set-run-limits', limits: { perDevice: 65, total: 100 } }, 'provider-computer'));
    await waitFor(() => expect(button('reset').disabled).toBe(false));
    command.mockResolvedValueOnce(view());
    fireEvent.click(button('reset'));
    await waitFor(() => expect(input('perDevice').value).toBe('16'));
    expect(command).toHaveBeenLastCalledWith({ action: 'reset-run-limits' }, 'provider-computer');
    expect(button('reset').disabled).toBe(true);
  });

  it('keeps an unsaved edit per computer while switching providers, until it is saved', async () => {
    const open = (provider: string, deviceId?: string) => <SwitchingLimits provider={provider} deviceId={deviceId} />;
    const page = render(open('a'));
    await waitFor(() => expect(input('perDevice').value).toBe('16'));
    fireEvent.change(input('perDevice'), { target: { value: '32' } });
    page.rerender(open('b', 'other-computer'));
    await waitFor(() => expect(input('perDevice').value).toBe('16'));
    page.rerender(open('c'));
    await waitFor(() => expect(input('perDevice').value).toBe('32'));
    command.mockResolvedValueOnce(view(32, 64, true));
    fireEvent.click(button('save'));
    await waitFor(() => expect(button('reset').disabled).toBe(false));
    expect(button('save').disabled).toBe(true);
    command.mockResolvedValue(view(48, 64, true));
    page.rerender(open('d'));
    await waitFor(() => expect(input('perDevice').value).toBe('48'));
  });

  it.each(['reset', 'save'] as const)('drops the submitted edit when %s finishes after switching providers, keeping newer edits', async (action) => {
    command.mockResolvedValue(view(20, 64, true));
    const page = render(<SwitchingLimits provider="a" />);
    await waitFor(() => expect(input('perDevice').value).toBe('20'));
    fireEvent.change(input('perDevice'), { target: { value: '32' } });
    let finish!: (value: ReturnType<typeof view>) => void;
    command.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    fireEvent.click(button(action));
    const saved = view(action === 'reset' ? 16 : 32, 64, action === 'save');
    command.mockResolvedValue(saved);
    page.rerender(<SwitchingLimits provider="b" />);
    await waitFor(() => expect(input('perDevice').value).toBe('32'));
    fireEvent.change(input('total'), { target: { value: '80' } });
    await act(async () => finish(saved));
    expect(input('perDevice').value).toBe(String(saved.value.perDevice));
    expect(input('total').value).toBe('80');
    fireEvent.click(button('save'));
    await waitFor(() => expect(command).toHaveBeenCalledWith({ action: 'set-run-limits', limits: { total: 80 } }, undefined));
  });

  it.each([
    { action: 'save', enabled: true, days: '14' },
    { action: 'reset', enabled: false, days: '-1' },
  ] as const)('$action on a provider without retention settings only clears what it wrote', async ({ action, enabled, days }) => {
    const base = view(20, 64, true);
    command.mockResolvedValue({ ...base, value: { ...base.value, guestHomeRetentionEnabled: false, guestHomeRetentionDays: -1 } });
    const page = render(<SwitchingLimits provider="plugin" />);
    const checkbox = () => screen.getByTestId('remote-agent-limit-guestHomeRetentionEnabled') as HTMLInputElement;
    const daysInput = () => screen.getByTestId('remote-agent-limit-guestHomeRetentionDays') as HTMLInputElement;
    await waitFor(() => expect(checkbox().checked).toBe(false));
    fireEvent.click(checkbox());
    fireEvent.change(daysInput(), { target: { value: '14' } });

    page.rerender(<SwitchingLimits provider="builtin" remoteInvocationEnabled={false} />);
    await waitFor(() => expect(input('perDevice').value).toBe('20'));
    fireEvent.change(input('total'), { target: { value: '80' } });
    fireEvent.click(button(action));
    await waitFor(() => expect(command).toHaveBeenCalledWith(action === 'save'
      ? { action: 'set-run-limits', limits: { total: 80 } } : { action: 'reset-run-limits' }, undefined));
    await waitFor(() => expect(input('total').value).toBe('64'));

    page.rerender(<SwitchingLimits provider="plugin" />);
    await waitFor(() => expect(checkbox().checked).toBe(enabled));
    expect(daysInput().value).toBe(days);
  });

  it('keeps the edit when a save fails after switching providers', async () => {
    const page = render(<SwitchingLimits provider="a" />);
    await waitFor(() => expect(input('perDevice').value).toBe('16'));
    fireEvent.change(input('perDevice'), { target: { value: '32' } });
    let fail!: (error: Error) => void;
    command.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = reject; }));
    fireEvent.click(button('save'));
    page.rerender(<SwitchingLimits provider="b" />);
    await waitFor(() => expect(input('perDevice').value).toBe('32'));
    await act(async () => fail(new Error('offline')));
    expect(input('perDevice').value).toBe('32');
    expect(button('save').disabled).toBe(false);
  });

  it('refreshes usage without overwriting an unsaved edit', async () => {
    vi.useFakeTimers();
    render(<RemoteAgentLimitsSection />);
    await act(async () => {});
    fireEvent.change(input('perDevice'), { target: { value: '32' } });
    command.mockResolvedValue(view(20, 80, true));
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });
    expect(command).toHaveBeenCalledTimes(2);
    expect(input('perDevice').value).toBe('32');
    expect(input('total').value).toBe('80');
  });

  it('does not show an old account response after an account switch', async () => {
    let resolve!: (next: ReturnType<typeof view>) => void;
    command.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
    render(<RemoteAgentLimitsSection />);
    setDataOwnerGeneration('owner-b');
    await act(async () => { resolve(view(99, 100, true)); });
    expect(screen.queryByTestId('remote-agent-limit-perDevice')).toBeNull();
  });

  it('edits idle reclaim minutes only on computers that report the setting', async () => {
    const withIdle = (idleMinutes: number, isCustomized = false) => ({
      ...view(), value: { perDevice: 16, total: 64, idleMinutes }, defaults: { perDevice: 16, total: 64, idleMinutes: 30 },
      isCustomized, customizedKeys: isCustomized ? ['idleMinutes'] : [],
    });
    command.mockResolvedValue(withIdle(30));
    render(<RemoteAgentLimitsSection deviceId="provider-computer" />);
    const idle = () => screen.getByTestId('remote-agent-limit-idleMinutes') as HTMLInputElement;
    await waitFor(() => expect(idle().value).toBe('30'));
    fireEvent.change(idle(), { target: { value: '1441' } });
    expect(button('save').disabled).toBe(true);
    expect(screen.getByText('providerShare.runLimits.idleInvalid')).toBeTruthy();
    fireEvent.change(idle(), { target: { value: '' } });
    expect(button('save').disabled).toBe(true);
    fireEvent.change(idle(), { target: { value: '0' } });
    command.mockResolvedValue(withIdle(0, true));
    fireEvent.click(button('save'));
    await waitFor(() => expect(command).toHaveBeenCalledWith({ action: 'set-run-limits', limits: { idleMinutes: 0 } }, 'provider-computer'));
    await waitFor(() => expect(idle().value).toBe('0'));
    cleanup();
    command.mockResolvedValue(view());
    render(<RemoteAgentLimitsSection deviceId="old-computer" />);
    await waitFor(() => expect(input('perDevice').value).toBe('16'));
    expect(screen.queryByTestId('remote-agent-limit-idleMinutes')).toBeNull();
    fireEvent.change(input('perDevice'), { target: { value: '20' } });
    fireEvent.click(button('save'));
    await waitFor(() => expect(command).toHaveBeenLastCalledWith({ action: 'set-run-limits', limits: { perDevice: 20 } }, 'old-computer'));
  });

  it('explains separate limits for the owner’s own devices once they are set', async () => {
    render(<RemoteAgentLimitsSection />);
    await waitFor(() => expect(input('perDevice').value).toBe('16'));
    expect(screen.getByText('providerShare.runLimits.description')).toBeTruthy();
    expect(screen.queryByText('providerShare.runLimits.descriptionOwner')).toBeNull();
    cleanup();
    command.mockResolvedValue({
      ...view(),
      value: { perDevice: 16, total: 64, ownerPerDevice: 8, ownerTotal: 32 },
      isCustomized: true,
      customizedKeys: ['ownerPerDevice', 'ownerTotal'],
    });
    render(<RemoteAgentLimitsSection />);
    await waitFor(() => expect(input('perDevice').value).toBe('16'));
    expect(screen.getByText('providerShare.runLimits.descriptionOwner')).toBeTruthy();
    expect(screen.queryByText('providerShare.runLimits.description')).toBeNull();
  });

  it('keeps failed edits for retry and shows an unsupported remote computer', async () => {
    render(<RemoteAgentLimitsSection deviceId="old-computer" />);
    await waitFor(() => expect(input('perDevice').value).toBe('16'));
    fireEvent.change(input('perDevice'), { target: { value: '32' } });
    command.mockRejectedValueOnce(new Error('offline'));
    fireEvent.click(button('save'));
    await waitFor(() => expect(button('save').disabled).toBe(false));
    expect(input('perDevice').value).toBe('32');
    cleanup();
    command.mockRejectedValue(new Error('UNSUPPORTED_CAPABILITY'));
    render(<RemoteAgentLimitsSection deviceId="old-computer" />);
    await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('providerGroup.management.unsupported'));
    expect(screen.queryByTestId('remote-agent-limit-perDevice')).toBeNull();
  });

  it('shows guest-home retention only when remote invocation is enabled and enforces safe -1 defaults', async () => {
    const withRetention = (
      enabled = false,
      days = -1,
      isCustomized = false,
    ) => ({
      ...view(),
      value: {
        perDevice: 16,
        total: 64,
        idleMinutes: 30,
        guestHomeRetentionEnabled: enabled,
        guestHomeRetentionDays: days,
      },
      defaults: {
        perDevice: 16,
        total: 64,
        idleMinutes: 30,
        guestHomeRetentionEnabled: false,
        guestHomeRetentionDays: -1,
      },
      isCustomized,
      customizedKeys: isCustomized ? ['guestHomeRetentionEnabled', 'guestHomeRetentionDays'] : [],
    });

    command.mockResolvedValue(withRetention());
    render(<RemoteAgentLimitsSection remoteInvocationEnabled={false} />);
    await waitFor(() => expect(input('perDevice').value).toBe('16'));
    expect(screen.queryByTestId('remote-agent-limit-guestHomeRetentionEnabled')).toBeNull();
    expect(screen.queryByTestId('remote-agent-limit-guestHomeRetentionDays')).toBeNull();
    cleanup();

    command.mockResolvedValue(withRetention());
    render(<RemoteAgentLimitsSection remoteInvocationEnabled />);
    const checkbox = () => screen.getByTestId('remote-agent-limit-guestHomeRetentionEnabled') as HTMLInputElement;
    const daysInput = () => screen.getByTestId('remote-agent-limit-guestHomeRetentionDays') as HTMLInputElement;
    await waitFor(() => expect(checkbox().checked).toBe(false));
    expect(daysInput().value).toBe('-1');
    expect(daysInput().disabled).toBe(true);

    fireEvent.click(checkbox());
    expect(checkbox().checked).toBe(true);
    expect(daysInput().disabled).toBe(false);
    expect(daysInput().value).toBe('-1');
    expect(button('save').disabled).toBe(true);
    expect(screen.getByText('providerShare.runLimits.guestHomeRetentionInvalid')).toBeTruthy();

    fireEvent.change(daysInput(), { target: { value: '14' } });
    expect(button('save').disabled).toBe(false);
    command.mockResolvedValue(withRetention(true, 14, true));
    fireEvent.click(button('save'));
    await waitFor(() => expect(command).toHaveBeenCalledWith(
      { action: 'set-run-limits', limits: { guestHomeRetentionEnabled: true, guestHomeRetentionDays: 14 } },
      undefined,
    ));
    await waitFor(() => expect(daysInput().value).toBe('14'));

    fireEvent.click(checkbox());
    expect(checkbox().checked).toBe(false);
    expect(daysInput().disabled).toBe(true);
    expect(daysInput().value).toBe('-1');
    command.mockResolvedValue(withRetention(false, -1, true));
    fireEvent.click(button('save'));
    await waitFor(() => expect(command).toHaveBeenCalledWith(
      { action: 'set-run-limits', limits: { guestHomeRetentionEnabled: false, guestHomeRetentionDays: -1 } },
      undefined,
    ));

    cleanup();
    command.mockResolvedValue(view());
    render(<RemoteAgentLimitsSection deviceId="old-computer" remoteInvocationEnabled />);
    await waitFor(() => expect(input('perDevice').value).toBe('16'));
    expect(screen.queryByTestId('remote-agent-limit-guestHomeRetentionEnabled')).toBeNull();
  });
});
