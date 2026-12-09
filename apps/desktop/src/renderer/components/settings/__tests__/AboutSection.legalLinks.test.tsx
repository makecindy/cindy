// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  officialCommunityGroupAddress,
  officialCommunityGroupShareUrl,
} from '@cindy/maker-shared/official-community-group';
import { CURRENT_CINDY_REGION } from '../../../../shared/brandRegion';
import { LEGAL_LINKS } from '../../../../shared/legalLinks';

const toast = vi.hoisted(() => ({
  error: vi.fn(),
}));
const authUserRef = vi.hoisted(() => ({ current: null as { id: string } | null }));
const requestPublicGroup = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en' },
    t: (key: string, options?: { document?: string }) =>
      options?.document ? `${key}:${options.document}` : key,
  }),
}));

vi.mock('@/lib/toast', () => ({
  toast,
}));
vi.mock('@/contexts/AuthContext', () => ({
  useOptionalAuthUser: () => authUserRef.current,
}));
vi.mock('@/features/bots/chatInviteQueue', () => ({
  requestPublicGroup,
}));

vi.mock('@/hooks/useAutoUpdateSettings', () => ({ useAutoUpdateSettings: () => ({ state: { loading: false } }) }));
vi.mock('@/hooks/useAnalyticsSettings', () => ({ useAnalyticsSettings: () => ({ state: { loading: false } }) }));
vi.mock('@/hooks/useLogUploadSettings', () => ({ useLogUploadSettings: () => ({ state: { loading: false } }) }));
vi.mock('@/hooks/useExperimentalFeatures', () => ({ useExperimentalFlag: () => ({ enabled: false, setEnabled: vi.fn() }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }));
vi.mock('@/components/log-support/LogSupportActions', () => ({ OpenLogsRow: () => null, UploadLogsRow: () => null }));
vi.mock('../PiKernelVersionRow', () => ({ PiKernelVersionRow: () => null }));

import { AboutSection, LegalLinksRows } from '../AboutSection';

const openExternal = vi.fn();

describe('AboutSection legal links', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    authUserRef.current = null;
    openExternal.mockResolvedValue({ success: true });
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      openExternal,
      maker: { agent: { getBinaryVersion: async () => ({ version: '1.0.0' }) } },
    };
  });

  afterEach(() => cleanup());

  it('opens the displayed social destinations in community-first order when logged out', async () => {
    const officialUrl = officialCommunityGroupShareUrl(CURRENT_CINDY_REGION);
    render(<AboutSection />);
    const panel = screen.getByRole('heading', { name: 'settings.about.social.title' }).parentElement!;
    const buttons = within(panel).getAllByRole('button');
    const destinations = [officialUrl, 'https://x.com/making_cindy', 'https://xhslink.com/m/XmfveHjLlL'];
    expect(buttons.map(button => button.title)).toEqual(destinations);
    for (const [index, button] of buttons.entries()) {
      fireEvent.click(button);
      await waitFor(() => expect(openExternal).toHaveBeenNthCalledWith(index + 1, destinations[index]));
    }
    expect(requestPublicGroup).not.toHaveBeenCalled();
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('opens the official community group in-app when signed in', async () => {
    authUserRef.current = { id: 'user-1' };
    render(<AboutSection />);
    fireEvent.click(screen.getByTitle(officialCommunityGroupShareUrl(CURRENT_CINDY_REGION)));
    await waitFor(() =>
      expect(requestPublicGroup).toHaveBeenCalledExactlyOnceWith(
        officialCommunityGroupAddress(CURRENT_CINDY_REGION),
      ),
    );
    expect(openExternal).not.toHaveBeenCalled();
  });

  it('falls back to opening the official community group URL externally in secondary windows', async () => {
    authUserRef.current = { id: 'user-1' };
    const originalUrl = window.location.href;
    window.history.replaceState({}, '', '/?secondaryWindow=1');
    try {
      render(<AboutSection />);
      const officialUrl = officialCommunityGroupShareUrl(CURRENT_CINDY_REGION);
      fireEvent.click(screen.getByTitle(officialUrl));
      await waitFor(() => expect(openExternal).toHaveBeenCalledExactlyOnceWith(officialUrl));
      expect(requestPublicGroup).not.toHaveBeenCalled();
    } finally {
      window.history.replaceState({}, '', originalUrl);
    }
  });

  it.each(['rejected', 'unsuccessful'])('shows the social failure message for a %s browser action', async mode => {
    if (mode === 'rejected') openExternal.mockRejectedValueOnce(new Error('Browser unavailable'));
    else openExternal.mockResolvedValueOnce({ success: false });
    render(<AboutSection />);
    fireEvent.click(screen.getByTitle(officialCommunityGroupShareUrl(CURRENT_CINDY_REGION)));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('settings.about.social.openFailed'));
  });

  it('renders both legal documents and opens the region-selected URLs externally', async () => {
    render(<LegalLinksRows />);

    const termsButton = screen.getByRole('button', {
      name: 'settings.about.legal.viewDocument:settings.about.legal.termsOfServiceLabel',
    });
    expect(termsButton.textContent).toContain(
      'settings.about.legal.viewDocument:settings.about.legal.termsOfServiceLabel',
    );
    expect(termsButton.className).toContain('px-6');
    expect(termsButton.className).toContain('h-9');

    fireEvent.click(termsButton);
    await waitFor(() => expect(openExternal).toHaveBeenCalledWith(LEGAL_LINKS.termsOfService));

    const privacyButton = screen.getByRole('button', {
      name: 'settings.about.legal.viewDocument:settings.about.legal.privacyPolicyLabel',
    });
    expect(privacyButton.textContent).toContain(
      'settings.about.legal.viewDocument:settings.about.legal.privacyPolicyLabel',
    );

    fireEvent.click(privacyButton);
    await waitFor(() => expect(openExternal).toHaveBeenCalledWith(LEGAL_LINKS.privacyPolicy));
  });

  it('shows the localized failure message when the system browser cannot open a document', async () => {
    openExternal.mockResolvedValueOnce({ success: false });
    render(<LegalLinksRows />);

    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.about.legal.viewDocument:settings.about.legal.privacyPolicyLabel',
      }),
    );

    await waitFor(() =>
      expect(toast.error).toHaveBeenCalledWith('settings.about.legal.openFailed'),
    );
  });
});
