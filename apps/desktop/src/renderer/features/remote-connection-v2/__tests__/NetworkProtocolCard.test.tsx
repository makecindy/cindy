// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const toastMock = vi.hoisted(() => ({
  success: vi.fn(),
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
    const resetUnreadableCredentials = vi.fn(async () => undefined);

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
});
