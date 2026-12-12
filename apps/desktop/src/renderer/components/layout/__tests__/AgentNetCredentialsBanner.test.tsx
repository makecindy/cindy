// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  credentialStoreUnavailable: false,
  onlyEncrypted: false,
  localCredentialsUnreadable: null as { identity: boolean; sharingVault: boolean } | null,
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
});
