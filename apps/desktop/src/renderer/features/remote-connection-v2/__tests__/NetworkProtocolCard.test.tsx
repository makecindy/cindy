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

  it('shows reenrollment-approval reason and rejoins cleanly when server accepts', async () => {
    const rejoin = vi.fn(async () => ({ agentNet: 'rejoined' as const }));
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

  it('explains a certificate issued to another computer instead of a decryption failure and offers the same backup-reset', async () => {
    const resetUnreadableCredentials = vi.fn(async () => 'rejoined' as const);

    render(
      <NetworkProtocolCard
        v2={{
          enabled: true,
          onlyEncrypted: false,
          setEnabled: vi.fn(),
          changedBy: null,
          removed: false,
          identityRefused: true,
          identityRefusedReason: 'identity-unreadable',
          localCredentialsUnreadable: { identity: true, sharingVault: false, identityMismatch: true },
          resetUnreadableCredentials,
        }}
      />,
    );

    expect(
      screen.getByText('settings.remoteControl.v2.unreadableCredentials.cardHintIdentityMismatch'),
    ).toBeTruthy();
    expect(screen.queryByText('settings.remoteControl.v2.unreadableCredentials.cardHint')).toBeNull();
    expect(screen.queryByRole('button', { name: 'settings.remoteControl.v2.refusedRejoin' })).toBeNull();

    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.remoteControl.v2.unreadableCredentials.cardAction',
      }),
    );
    expect(
      await screen.findByText('settings.remoteControl.v2.unreadableCredentials.dialogIntroIdentityMismatch'),
    ).toBeTruthy();
    expect(screen.queryByText('settings.remoteControl.v2.unreadableCredentials.dialogIntro')).toBeNull();
    expect(resetUnreadableCredentials).not.toHaveBeenCalled();

    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.remoteControl.v2.unreadableCredentials.confirmAction',
      }),
    );
    await waitFor(() => expect(resetUnreadableCredentials).toHaveBeenCalledTimes(1));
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
