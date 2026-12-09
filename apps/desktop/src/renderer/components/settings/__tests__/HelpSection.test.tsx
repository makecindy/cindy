// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  officialCommunityGroupAddress,
  officialCommunityGroupShareUrl,
} from '@cindy/maker-shared/official-community-group';
import { CURRENT_CINDY_REGION } from '../../../../shared/brandRegion';

const authUserRef = vi.hoisted(() => ({ current: null as { id: string } | null }));
const requestPublicGroup = vi.hoisted(() => vi.fn());
const toast = vi.hoisted(() => ({ error: vi.fn() }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useOptionalAuthUser: () => authUserRef.current,
}));
vi.mock('@/features/bots/chatInviteQueue', () => ({
  requestPublicGroup,
}));
vi.mock('@/lib/toast', () => ({
  toast,
}));

import { HelpSection } from '../HelpSection';

const openExternal = vi.fn();

describe('HelpSection community group card', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authUserRef.current = null;
    openExternal.mockResolvedValue({ success: true });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      platform: 'darwin',
      openExternal,
    };
  });

  afterEach(() => cleanup());

  it('opens the official community group in-app when signed in', () => {
    authUserRef.current = { id: 'user-1' };
    render(<HelpSection onAskHelp={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'settings.help.joinCommunity' }));
    expect(requestPublicGroup).toHaveBeenCalledExactlyOnceWith(
      officialCommunityGroupAddress(CURRENT_CINDY_REGION),
    );
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('falls back to opening the regional share link externally in secondary windows', async () => {
    authUserRef.current = { id: 'user-1' };
    const originalUrl = window.location.href;
    window.history.replaceState({}, '', '/?secondaryWindow=1');
    try {
      render(<HelpSection onAskHelp={vi.fn()} />);
      fireEvent.click(screen.getByRole('button', { name: 'settings.help.joinCommunity' }));
      await waitFor(() =>
        expect(openExternal).toHaveBeenCalledExactlyOnceWith(
          officialCommunityGroupShareUrl(CURRENT_CINDY_REGION),
        ),
      );
      expect(requestPublicGroup).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState({}, '', originalUrl);
    }
  });

  it('falls back to opening the regional share link externally when signed out', async () => {
    render(<HelpSection onAskHelp={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'settings.help.joinCommunity' }));
    await waitFor(() =>
      expect(openExternal).toHaveBeenCalledExactlyOnceWith(
        officialCommunityGroupShareUrl(CURRENT_CINDY_REGION),
      ),
    );
    expect(requestPublicGroup).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('shows an error toast when external open fails while signed out', async () => {
    openExternal.mockResolvedValueOnce({ success: false });
    render(<HelpSection onAskHelp={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: 'settings.help.joinCommunity' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('settings.about.social.openFailed'));
  });
});
