// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UpdateBanner } from '@/components/sidebar/UpdateBanner';
import { checkForUpdateWithToast } from '@/lib/checkForUpdateWithToast';
import {
  deferUpdateBannerBecauseBusy,
  dismissUpdateBanner,
  getUpdateBannerDismissState,
  isUpdateBannerPinnedFor,
  resetUpdateBannerDismissStoreForTests,
} from '@/hooks/useUpdateBannerDismiss';
import type { RawReleaseNotes } from '../../shared/releaseNotesContent';

vi.mock('@/lib/toast', () => ({
  toast: { info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('react-router-dom', () => ({
  useLocation: () => ({ pathname: '/' }),
  useNavigate: () => vi.fn(),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({
    user: { name: 'Cindy user', avatar: null },
    mode: 'cloud',
    isCanary: false,
  }),
}));

const updateStatus = vi.hoisted(() => ({
  status: 'ready',
  version: '1.2.3',
  downloadingVersion: undefined as string | undefined,
  download: undefined as
    | {
        phase: string;
        loaded: number;
        total: number | null;
        percent: number | null;
        speedBps: number;
        etaSeconds: number | null;
      }
    | undefined,
}));

vi.mock('@/hooks/useUpdateStatus', () => ({
  useUpdateStatus: () => ({
    status: updateStatus.status,
    version: updateStatus.version,
    downloadingVersion: updateStatus.downloadingVersion,
    download: updateStatus.download,
    errorCode: null,
  }),
}));

vi.mock('@/hooks/useLocale', () => ({
  useLocale: () => ({ effectiveLocale: 'en' }),
}));

vi.mock('@/hooks/useBetaChannelSettings', () => ({
  useBetaChannelSettings: () => ({
    state: { enableBeta: false, isCustomized: false, loading: false },
  }),
}));

vi.mock('@/hooks/useLogout', () => ({
  useLogout: () => ({ handleLogout: vi.fn() }),
}));

vi.mock('@/components/sidebar/MobileDownloadDialog', () => ({
  MobileDownloadDialog: () => null,
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: React.ReactNode }) => children,
}));

import { UserInfoSection } from '@/components/sidebar/UserInfoSection';

beforeEach(() => {
  resetUpdateBannerDismissStoreForTests();
  updateStatus.status = 'ready';
  updateStatus.version = '1.2.3';
  updateStatus.downloadingVersion = undefined;
  updateStatus.download = undefined;
  deferUpdateBannerBecauseBusy('ready', updateStatus.version);
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      appDisplayVersion: '1.0.0',
      appDisplayVersionDetail: '1.0.0-test',
      appVersion: '1.0.0',
      anyActivityBlockingRelaunch: vi.fn().mockResolvedValue(false),
      clientEndpoints: { websiteUrl: 'https://cindy.ai' },
    },
  });
});

afterEach(cleanup);

describe('UserInfoSection reopens update notes', () => {
  beforeEach(() => resetUpdateBannerDismissStoreForTests());

  function notes(version: string): RawReleaseNotes {
    return {
      version,
      date: '2026-11-16',
      contributors: [],
      topics: [{ title: 'Update', text: 'New features', contributors: [] }],
    };
  }

  async function renderUpdate(version: string) {
    updateStatus.version = version;
    render(<>
      <UpdateBanner isCollapsed={false} onOpenVersionNotice={vi.fn()} />
      <UserInfoSection isCollapsed={false} onOpenUpdateNotice={vi.fn()} />
    </>);
    await screen.findByRole('button', { name: 'update.banner.dismissAria' });
  }

  function closeAndReopen() {
    fireEvent.click(screen.getByRole('button', { name: 'update.banner.dismissAria' }));
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.user.reopenUpdateBanner' }));
  }

  it.each(['missing', 'rejected'] as const)('retries %s notes once when the flame reopens the banner', async (failure) => {
    const version = failure === 'missing' ? '1.2.4' : '1.2.5';
    const fetchNotes = vi.fn().mockResolvedValue(notes(version));
    if (failure === 'missing') fetchNotes.mockResolvedValueOnce(null);
    else fetchNotes.mockRejectedValueOnce(new Error('IPC unavailable'));
    window.electronAPI.fetchReleaseNotes = fetchNotes;
    await renderUpdate(version);
    expect(screen.queryByText('update.banner.viewNotes')).toBeNull();
    expect(fetchNotes).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.dismissAria' }));
    expect(fetchNotes).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.user.reopenUpdateBanner' }));

    expect(await screen.findByText('update.banner.viewNotes')).toBeTruthy();
    expect(fetchNotes).toHaveBeenCalledTimes(2);
    expect(fetchNotes).toHaveBeenLastCalledWith(version);
  });

  it('reuses successful notes when the flame reopens the banner', async () => {
    const version = '1.2.6';
    const fetchNotes = vi.fn().mockResolvedValue(notes(version));
    window.electronAPI.fetchReleaseNotes = fetchNotes;
    await renderUpdate(version);
    await screen.findByText('update.banner.viewNotes');

    closeAndReopen();

    expect(await screen.findByText('update.banner.viewNotes')).toBeTruthy();
    expect(fetchNotes).toHaveBeenCalledTimes(1);
  });

  it('reuses an in-flight request across repeated flame reopens', async () => {
    const version = '1.2.7';
    let resolveNotes!: (value: RawReleaseNotes) => void;
    const pending = new Promise<RawReleaseNotes>((resolve) => { resolveNotes = resolve; });
    const fetchNotes = vi.fn().mockReturnValue(pending);
    window.electronAPI.fetchReleaseNotes = fetchNotes;
    await renderUpdate(version);

    closeAndReopen();
    closeAndReopen();
    await act(async () => { resolveNotes(notes(version)); });

    expect(await screen.findByText('update.banner.viewNotes')).toBeTruthy();
    expect(fetchNotes).toHaveBeenCalledTimes(1);
  });
});

describe('UserInfoSection update flame vs rail', () => {
  it('does not render the reopen flame in the rail layout while busy-deferred', () => {
    render(<UserInfoSection isCollapsed onOpenUpdateNotice={() => {}} />);

    expect(screen.queryByRole('button', { name: 'sidebar.user.reopenUpdateBanner' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'sidebar.user.viewReleaseNotes' })).toBeNull();
  });

  it('renders the reopen flame in the expanded layout while the banner is deferred', () => {
    render(<UserInfoSection isCollapsed={false} onOpenUpdateNotice={() => {}} />);

    expect(screen.getByRole('button', { name: 'sidebar.user.reopenUpdateBanner' })).toBeTruthy();
  });

  it('keeps the regular app version label for the personal build', () => {
    render(<UserInfoSection isCollapsed={false} />);

    expect(screen.getByText('1.0.0')).toBeTruthy();
    expect(screen.queryByText('cindyMake.versions.personal')).toBeNull();
  });
});

describe('UserInfoSection update flame during downloads', () => {
  it('does not offer to reopen the banner for an unrevealed background download after an older dismissal', () => {
    resetUpdateBannerDismissStoreForTests();
    dismissUpdateBanner('ready', '1.2.3');
    updateStatus.status = 'downloading';
    updateStatus.version = '2.0.0';
    updateStatus.downloadingVersion = '2.0.0';
    render(<UserInfoSection isCollapsed={false} onOpenUpdateNotice={() => {}} />);

    expect(screen.queryByRole('button', { name: 'sidebar.user.reopenUpdateBanner' })).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'sidebar.user.reopenDownloadingBanner' }),
    ).toBeNull();
    expect(screen.getByRole('button', { name: 'sidebar.user.viewReleaseNotes' })).toBeTruthy();
  });

  it('labels the reopen flame as downloading after the revealed download banner is dismissed and reopens it', async () => {
    resetUpdateBannerDismissStoreForTests();
    updateStatus.status = 'downloading';
    updateStatus.version = '1.2.4';
    updateStatus.downloadingVersion = '1.2.4';
    updateStatus.download = {
      phase: 'downloading',
      loaded: 42,
      total: 100,
      percent: 42,
      speedBps: 10,
      etaSeconds: 8,
    };
    window.electronAPI.checkForUpdate = vi.fn().mockResolvedValue({ result: 'downloading' });
    render(
      <>
        <UpdateBanner isCollapsed={false} />
        <UserInfoSection isCollapsed={false} onOpenUpdateNotice={vi.fn()} />
      </>,
    );
    expect(screen.queryByRole('progressbar')).toBeNull();

    await act(async () => { await checkForUpdateWithToast((key) => key); });
    expect(await screen.findByRole('progressbar')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.dismissAria' }));
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByRole('button', { name: 'sidebar.user.reopenUpdateBanner' })).toBeNull();
    const flame = screen.getByRole('button', { name: 'sidebar.user.reopenDownloadingBanner' });
    expect(getUpdateBannerDismissState().dismissed).toBe(true);
    expect(getUpdateBannerDismissState().reason).toBe('user');

    fireEvent.click(flame);
    expect(await screen.findByRole('progressbar')).toBeTruthy();
    expect(getUpdateBannerDismissState().dismissed).toBe(false);
    expect(isUpdateBannerPinnedFor('1.2.4')).toBe(true);
  });

  it('clears the downloading reopen flame after an error so a same-version background retry stays quiet and a manual retry reopens cleanly', async () => {
    resetUpdateBannerDismissStoreForTests();
    updateStatus.status = 'downloading';
    updateStatus.version = '1.2.4';
    updateStatus.downloadingVersion = '1.2.4';
    updateStatus.download = {
      phase: 'downloading',
      loaded: 42,
      total: 100,
      percent: 42,
      speedBps: 10,
      etaSeconds: 8,
    };
    window.electronAPI.checkForUpdate = vi.fn().mockResolvedValue({ result: 'downloading' });
    const renderTree = () => (
      <>
        <UpdateBanner isCollapsed={false} />
        <UserInfoSection isCollapsed={false} onOpenUpdateNotice={vi.fn()} />
      </>
    );
    const { rerender } = render(renderTree());

    await act(async () => { await checkForUpdateWithToast((key) => key); });
    expect(await screen.findByRole('progressbar')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.dismissAria' }));
    expect(screen.getByRole('button', { name: 'sidebar.user.reopenDownloadingBanner' })).toBeTruthy();

    updateStatus.status = 'error';
    updateStatus.version = undefined as unknown as string;
    updateStatus.downloadingVersion = undefined;
    updateStatus.download = undefined;
    rerender(renderTree());
    await act(async () => { await Promise.resolve(); });

    updateStatus.status = 'downloading';
    updateStatus.version = '1.2.4';
    updateStatus.downloadingVersion = '1.2.4';
    updateStatus.download = {
      phase: 'downloading',
      loaded: 15,
      total: 100,
      percent: 15,
      speedBps: 10,
      etaSeconds: 9,
    };
    rerender(renderTree());
    await act(async () => { await Promise.resolve(); });

    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(
      screen.queryByRole('button', { name: 'sidebar.user.reopenDownloadingBanner' }),
    ).toBeNull();
    expect(screen.getByRole('button', { name: 'sidebar.user.viewReleaseNotes' })).toBeTruthy();

    await act(async () => { await checkForUpdateWithToast((key) => key); });
    expect(await screen.findByRole('progressbar')).toBeTruthy();
    expect(isUpdateBannerPinnedFor('1.2.4')).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.dismissAria' }));
    const flame = screen.getByRole('button', { name: 'sidebar.user.reopenDownloadingBanner' });
    fireEvent.click(flame);
    expect(await screen.findByRole('progressbar')).toBeTruthy();
    expect(isUpdateBannerPinnedFor('1.2.4')).toBe(true);
  });
});
