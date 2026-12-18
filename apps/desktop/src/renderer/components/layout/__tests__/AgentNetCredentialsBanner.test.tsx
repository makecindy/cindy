// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  credentialStoreUnavailable: false,
  onlyEncrypted: false,
  localCredentialsUnreadable: null as { identity: boolean; sharingVault: boolean; identityMismatch?: boolean } | null,
  resetUnreadableCredentials: vi.fn(async () => 'rejoined' as const),
  toastSuccess: vi.fn(),
  toastWarning: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    credentialStoreUnavailable: state.credentialStoreUnavailable,
  }),
}));

vi.mock('@/features/remote-connection-v2/useRemoteConnectionV2', () => ({
  useRemoteConnectionV2: () => ({
    onlyEncrypted: state.onlyEncrypted,
    localCredentialsUnreadable: state.localCredentialsUnreadable,
    resetUnreadableCredentials: state.resetUnreadableCredentials,
  }),
}));

vi.mock('@/lib/toast', () => ({
  toast: {
    success: state.toastSuccess,
    warning: state.toastWarning,
    error: state.toastError,
  },
}));

import {
  AgentNetCredentialsBanner,
  __resetAgentNetCredentialsBannerDismissForTest,
} from '../AgentNetCredentialsBanner';

describe('AgentNetCredentialsBanner', () => {
  afterEach(() => {
    cleanup();
    __resetAgentNetCredentialsBannerDismissForTest();
    state.credentialStoreUnavailable = false;
    state.onlyEncrypted = false;
    state.localCredentialsUnreadable = null;
    state.resetUnreadableCredentials.mockReset();
    state.resetUnreadableCredentials.mockResolvedValue('rejoined');
    state.toastSuccess.mockReset();
    state.toastWarning.mockReset();
    state.toastError.mockReset();
  });

  it('hides when system credential store is unavailable and opens backup-reset confirmation when local Agent-Net files are unreadable', async () => {
    state.localCredentialsUnreadable = { identity: true, sharingVault: true };
    state.credentialStoreUnavailable = true;
    const { rerender } = render(<AgentNetCredentialsBanner />);
    expect(screen.queryByRole('alert')).toBeNull();

    state.credentialStoreUnavailable = false;
    rerender(<AgentNetCredentialsBanner />);
    expect(
      screen.getByText('settings.remoteControl.v2.unreadableCredentials.bannerMessage'),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.remoteControl.v2.unreadableCredentials.bannerAction',
      }),
    );
    expect(state.resetUnreadableCredentials).not.toHaveBeenCalled();

    const confirmButton = await screen.findByRole('button', {
      name: 'settings.remoteControl.v2.unreadableCredentials.confirmAction',
    });
    fireEvent.click(confirmButton);

    await waitFor(() => expect(state.resetUnreadableCredentials).toHaveBeenCalledTimes(1));
    await waitFor(() =>
      expect(state.toastSuccess).toHaveBeenCalledWith(
        'settings.remoteControl.v2.unreadableCredentials.resetDone',
      ),
    );
  });

  it('explains a certificate issued to another computer and offers the same backup-reset confirmation', async () => {
    state.localCredentialsUnreadable = { identity: true, sharingVault: false, identityMismatch: true };
    state.onlyEncrypted = true;
    render(<AgentNetCredentialsBanner />);
    expect(
      screen.getByText('settings.remoteControl.v2.unreadableCredentials.bannerMessageIdentityMismatch'),
    ).toBeTruthy();
    expect(
      screen.queryByText('settings.remoteControl.v2.unreadableCredentials.bannerMessageOnlyEncrypted'),
    ).toBeNull();

    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.remoteControl.v2.unreadableCredentials.bannerAction',
      }),
    );
    expect(
      await screen.findByText('settings.remoteControl.v2.unreadableCredentials.dialogIntroIdentityMismatch'),
    ).toBeTruthy();
    expect(
      screen.getByText('settings.remoteControl.v2.unreadableCredentials.dialogStepBackupIdentityMismatch'),
    ).toBeTruthy();
    expect(
      screen.getByText('settings.remoteControl.v2.unreadableCredentials.dialogOnlyEncryptedNote'),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.remoteControl.v2.unreadableCredentials.confirmAction',
      }),
    );
    await waitFor(() => expect(state.resetUnreadableCredentials).toHaveBeenCalledTimes(1));
  });
});
