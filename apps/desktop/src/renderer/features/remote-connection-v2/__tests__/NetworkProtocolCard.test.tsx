// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const toastMock = vi.hoisted(() => ({
  success: vi.fn(),
  warning: vi.fn(),
  error: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/lib/toast', () => ({
  toast: toastMock,
}));

import { NetworkProtocolCard } from '../NetworkProtocolCard';

describe('NetworkProtocolCard identity refusal visibility', () => {
  afterEach(() => {
    cleanup();
    toastMock.success.mockReset();
    toastMock.warning.mockReset();
    toastMock.error.mockReset();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  it.each([true, false])('shows reenrollment approval and rejoins with transport enabled=%s', async enabled => {
    const rejoin = vi.fn(async () => ({ agentNet: 'rejoined' as const }));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      deviceLink: { rejoin },
    };

    render(
      <NetworkProtocolCard
        v2={{
          enabled,
          setEnabled: vi.fn(),
          changedBy: null,
          removed: false,
          identityRefused: true,
          identityRefusedReason: 'reenrollment-approval',
        }}
      />,
    );

    expect(screen.getByText('settings.remoteControl.v2.refusedNeedsApproval')).toBeTruthy();
    const button = screen.getByRole('button', { name: 'settings.remoteControl.v2.refusedRejoin' });
    fireEvent.click(button);

    await waitFor(() => expect(rejoin).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(toastMock.success).toHaveBeenCalledWith('settings.devices.rejoin.done'));
  });

  it('offers only the relevant recovery action in chat and leaves protocol switching in settings', () => {
    const setEnabled = vi.fn();
    render(<NetworkProtocolCard recoveryOnly v2={{ enabled: false, removed: true, changedBy: null, setEnabled }} />);
    expect(screen.queryByText('settings.remoteControl.v2.protocol.deviceLink')).toBeNull();
    expect(screen.getByText('settings.remoteControl.v2.removedOff')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'settings.remoteControl.v2.refusedRejoin' }));
    expect(setEnabled).toHaveBeenCalledExactlyOnceWith(true);
  });

  it('guides the user to remove the stale device first when rejoin returns requires-approval', async () => {
    const rejoin = vi.fn(async () => ({ agentNet: 'requires-approval' as const }));
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      deviceLink: { rejoin },
    };

    render(
      <NetworkProtocolCard
        v2={{
          enabled: true,
          setEnabled: vi.fn(),
          changedBy: null,
          removed: false,
          identityRefused: true,
          identityRefusedReason: 'refused',
        }}
      />,
    );

    expect(screen.getByText('settings.remoteControl.v2.refused')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'settings.remoteControl.v2.refusedRejoin' }));

    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith(
        'settings.remoteControl.v2.refusedRejoinRequiresRemoval',
      ),
    );
  });

  it('shows backup-and-reset guidance when local Agent-Net credentials are unreadable and requires confirmation before resetting', async () => {
    const resetUnreadableCredentials = vi.fn(async () => 'rejoined' as const);

    render(
      <NetworkProtocolCard
        v2={{
          enabled: true,
          onlyEncrypted: true,
          setEnabled: vi.fn(),
          changedBy: null,
          removed: false,
          identityRefused: false,
          localCredentialsUnreadable: { identity: true, sharingVault: true },
          resetUnreadableCredentials,
        }}
      />,
    );

    expect(
      screen.getByText('settings.remoteControl.v2.unreadableCredentials.cardHintOnlyEncrypted'),
    ).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'settings.remoteControl.v2.refusedRejoin' })).toBeNull();

    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.remoteControl.v2.unreadableCredentials.cardAction',
      }),
    );
    expect(resetUnreadableCredentials).not.toHaveBeenCalled();

    const confirmButton = await screen.findByRole('button', {
      name: 'settings.remoteControl.v2.unreadableCredentials.confirmAction',
    });
    fireEvent.click(confirmButton);

    await waitFor(() => expect(resetUnreadableCredentials).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(toastMock.success).toHaveBeenCalledWith(
        'settings.remoteControl.v2.unreadableCredentials.resetDone',
      ),
    );
  });

  it('warns to remove the stale cloud device when backup-and-reset requires reenrollment approval, and maps IPC storage errors', async () => {
    const resetUnreadableCredentials = vi
      .fn<() => Promise<'rejoined' | 'requires-approval' | 'reconnecting'>>()
      .mockResolvedValueOnce('requires-approval')
      .mockRejectedValueOnce(new Error('[CREDENTIAL_STORAGE_UNAVAILABLE] Secure storage unavailable'));

    render(
      <NetworkProtocolCard
        v2={{
          enabled: true,
          onlyEncrypted: true,
          setEnabled: vi.fn(),
          changedBy: null,
          removed: false,
          identityRefused: false,
          localCredentialsUnreadable: { identity: true, sharingVault: false },
          resetUnreadableCredentials,
        }}
      />,
    );

    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.remoteControl.v2.unreadableCredentials.cardAction',
      }),
    );
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'settings.remoteControl.v2.unreadableCredentials.confirmAction',
      }),
    );

    await waitFor(() =>
      expect(toastMock.warning).toHaveBeenCalledWith(
        'settings.remoteControl.v2.refusedRejoinRequiresRemoval',
      ),
    );

    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.remoteControl.v2.unreadableCredentials.cardAction',
      }),
    );
    fireEvent.click(
      await screen.findByRole('button', {
        name: 'settings.remoteControl.v2.unreadableCredentials.confirmAction',
      }),
    );

    await waitFor(() =>
      expect(toastMock.error).toHaveBeenCalledWith(
        'settings.remoteControl.relay.errors.SECURE_STORAGE_UNAVAILABLE',
      ),
    );
  });
});
