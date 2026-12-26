// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { checkForUpdateWithToast } from '@/lib/checkForUpdateWithToast';
import { FloatingUpdateBanner, UpdateBanner } from '@/components/sidebar/UpdateBanner';
import {
  UPDATE_BANNER_BUSY_POLL_MS,
} from '@/hooks/useDeferUpdateBannerWhileBusy';
import {
  clearUpdateBannerReveal,
  deferUpdateBannerBecauseBusy,
  dismissUpdateBanner,
  getUpdateBannerDismissState,
  isUpdateBannerPinnedFor,
  markUpdateBannerAutoShown,
  requestUpdateBannerReveal,
  resetUpdateBannerDismissStoreForTests,
  restoreUpdateBanner,
} from '@/hooks/useUpdateBannerDismiss';

vi.mock('@/lib/toast', () => ({
  toast: { info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/hooks/useLocale', () => ({
  useLocale: () => ({ locale: 'en', effectiveLocale: 'en', setLocale: vi.fn() }),
}));

type BannerDownload = {
  phase: string;
  loaded: number;
  total: number | null;
  percent: number | null;
  speedBps: number;
  etaSeconds: number | null;
  attempt?: number;
  retryReason?: string;
};

const updateStatus = vi.hoisted(() => ({
  current: { status: 'ready', version: '1.2.3', errorCode: null } as {
    status: string;
    version?: string;
    downloadingVersion?: string;
    download?: BannerDownload;
    errorCode: string | null;
    hydrated?: boolean;
  },
}));

vi.mock('@/hooks/useUpdateStatus', () => ({
  useUpdateStatus: () => updateStatus.current,
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: React.ReactNode }) => children,
}));

const { anyActivityBlockingRelaunch, relaunchToUpdate } = vi.hoisted(() => ({
  anyActivityBlockingRelaunch: vi.fn<() => Promise<boolean>>(),
  relaunchToUpdate: vi.fn(),
}));

const EXPANDED = 'update.banner.ariaExpanded';
const COLLAPSED = 'update.banner.ariaCollapsed';

function deferredProbe(): (busy: boolean) => void {
  let settle!: (busy: boolean) => void;
  anyActivityBlockingRelaunch.mockImplementation(
    () => new Promise<boolean>((resolve) => { settle = resolve; }),
  );
  return (busy: boolean) => settle(busy);
}

beforeEach(() => {
  resetUpdateBannerDismissStoreForTests();
  anyActivityBlockingRelaunch.mockReset();
  relaunchToUpdate.mockReset();
  updateStatus.current = { status: 'ready', version: '1.2.3', errorCode: null };
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      anyActivityBlockingRelaunch,
      relaunchToUpdate,
      clientEndpoints: { websiteUrl: 'https://cindy.ai' },
    } as unknown as Window['electronAPI'],
  });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

describe('update banner dismiss store', () => {
  it('does not let a busy defer overwrite a user dismiss', () => {
    dismissUpdateBanner('ready', '1.0.0');
    deferUpdateBannerBecauseBusy('ready', '1.0.0');
    expect(getUpdateBannerDismissState().reason).toBe('user');
    expect(getUpdateBannerDismissState().dismissed).toBe(true);
  });

  it('does not let idle auto-show restore a user dismiss', () => {
    dismissUpdateBanner('ready', '1.0.0');
    markUpdateBannerAutoShown('1.0.0');
    expect(getUpdateBannerDismissState().dismissed).toBe(true);
    expect(getUpdateBannerDismissState().reason).toBe('user');
  });

  it('is a no-op when the same busy snapshot is recorded twice', () => {
    deferUpdateBannerBecauseBusy('ready', '1.0.0');
    const first = getUpdateBannerDismissState();
    deferUpdateBannerBecauseBusy('ready', '1.0.0');
    expect(getUpdateBannerDismissState()).toBe(first);
  });

  it('does not let a busy defer hide a banner the user reopened', () => {
    deferUpdateBannerBecauseBusy('ready', '1.0.0');
    restoreUpdateBanner();
    expect(getUpdateBannerDismissState().pinnedByUser).toBe(true);
    deferUpdateBannerBecauseBusy('ready', '1.0.0');
    expect(getUpdateBannerDismissState().dismissed).toBe(false);
    expect(getUpdateBannerDismissState().pinnedByUser).toBe(true);
  });

  it('does not keep a user pin when a newer update becomes ready', () => {
    deferUpdateBannerBecauseBusy('ready', '1.0.0');
    restoreUpdateBanner();
    expect(getUpdateBannerDismissState().pinnedByUser).toBe(true);

    deferUpdateBannerBecauseBusy('ready', '2.0.0');
    expect(getUpdateBannerDismissState().reason).toBe('busy');
    expect(getUpdateBannerDismissState().dismissedVersion).toBe('2.0.0');
    expect(getUpdateBannerDismissState().pinnedByUser).toBe(false);
  });

  it('clears a downloading dismissal on clearUpdateBannerReveal and re-pins a dismissed ready version on restore', () => {
    dismissUpdateBanner('downloading', '1.2.4');
    clearUpdateBannerReveal();
    expect(getUpdateBannerDismissState().dismissed).toBe(false);
    expect(getUpdateBannerDismissState().dismissedStatus).toBeNull();
    expect(getUpdateBannerDismissState().dismissedVersion).toBeNull();

    dismissUpdateBanner('ready', '1.2.3');
    clearUpdateBannerReveal();
    expect(getUpdateBannerDismissState().dismissed).toBe(true);
    expect(getUpdateBannerDismissState().decidedVersion).toBeNull();

    restoreUpdateBanner();
    expect(getUpdateBannerDismissState().dismissed).toBe(false);
    expect(isUpdateBannerPinnedFor('1.2.3')).toBe(true);
  });
});

describe('UpdateBanner busy defer', () => {
  it('keeps the expanded banner hidden while the first probe is in flight', async () => {
    const settle = deferredProbe();
    render(<UpdateBanner isCollapsed={false} />);

    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();
    await waitFor(() => expect(anyActivityBlockingRelaunch).toHaveBeenCalledTimes(1));
    expect(anyActivityBlockingRelaunch).toHaveBeenCalledWith({ silent: true });

    settle(false);
    expect(await screen.findByRole('button', { name: EXPANDED })).toBeTruthy();
    expect(getUpdateBannerDismissState().dismissed).toBe(false);
  });

  it('shows the expanded banner when main reports nothing running', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(false);
    render(<UpdateBanner isCollapsed={false} />);

    expect(await screen.findByRole('button', { name: EXPANDED })).toBeTruthy();
    expect(getUpdateBannerDismissState().reason).toBeNull();
  });

  it('hides the expanded banner when main reports live activity', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    render(<UpdateBanner isCollapsed={false} />);

    await waitFor(() => expect(getUpdateBannerDismissState().reason).toBe('busy'));
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();
    expect(relaunchToUpdate).not.toHaveBeenCalled();
  });

  it('keeps the collapsed flame as the minimized reminder while busy', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    render(<UpdateBanner isCollapsed />);

    expect(await screen.findByRole('button', { name: COLLAPSED })).toBeTruthy();
    await waitFor(() => expect(getUpdateBannerDismissState().reason).toBe('busy'));
    expect(screen.getByRole('button', { name: COLLAPSED })).toBeTruthy();
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();
  });

  it('falls back to hiding the expanded banner when the busy probe throws', async () => {
    anyActivityBlockingRelaunch.mockImplementation(() => {
      throw new Error('electron bridge is not registered');
    });
    render(<UpdateBanner isCollapsed={false} />);

    await waitFor(() => expect(getUpdateBannerDismissState().reason).toBe('busy'));
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();
  });

  it('falls back to hiding the expanded banner when the busy probe rejects', async () => {
    anyActivityBlockingRelaunch.mockRejectedValue(new Error('ipc channel closed'));
    render(<UpdateBanner isCollapsed={false} />);

    await waitFor(() => expect(getUpdateBannerDismissState().reason).toBe('busy'));
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();
  });

  it('does not auto-restore a banner the user dismissed once the probe goes idle', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(false);
    render(<UpdateBanner isCollapsed={false} />);
    expect(await screen.findByRole('button', { name: EXPANDED })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.dismissAria' }));
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();
    expect(getUpdateBannerDismissState().reason).toBe('user');

    anyActivityBlockingRelaunch.mockResolvedValue(false);
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();
    expect(getUpdateBannerDismissState().reason).toBe('user');
  });

  it('does not hide the banner again after the user reopens it while still busy', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);
    await waitFor(() => expect(getUpdateBannerDismissState().reason).toBe('busy'));
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();

    act(() => {
      restoreUpdateBanner();
    });
    rerender(<UpdateBanner isCollapsed={false} />);
    expect(await screen.findByRole('button', { name: EXPANDED })).toBeTruthy();

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole('button', { name: EXPANDED })).toBeTruthy();
    expect(getUpdateBannerDismissState().dismissed).toBe(false);
  });

  it('pops the expanded banner once a later poll sees idle', async () => {
    vi.useFakeTimers();
    let busy = true;
    anyActivityBlockingRelaunch.mockImplementation(() => Promise.resolve(busy));
    render(<UpdateBanner isCollapsed={false} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(getUpdateBannerDismissState().reason).toBe('busy');
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();

    busy = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UPDATE_BANNER_BUSY_POLL_MS);
    });
    expect(screen.getByRole('button', { name: EXPANDED })).toBeTruthy();
    expect(getUpdateBannerDismissState().dismissed).toBe(false);
  });

  it('hides the expanded banner again if a later poll sees activity', async () => {
    vi.useFakeTimers();
    let busy = false;
    anyActivityBlockingRelaunch.mockImplementation(() => Promise.resolve(busy));
    render(<UpdateBanner isCollapsed={false} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole('button', { name: EXPANDED })).toBeTruthy();

    busy = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UPDATE_BANNER_BUSY_POLL_MS);
    });
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();
    expect(getUpdateBannerDismissState().reason).toBe('busy');
    expect(getUpdateBannerDismissState().pinnedByUser).toBe(false);
  });

  it('pops the expanded banner again after a later busy defer goes idle', async () => {
    vi.useFakeTimers();
    let busy = false;
    anyActivityBlockingRelaunch.mockImplementation(() => Promise.resolve(busy));
    render(<UpdateBanner isCollapsed={false} />);

    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(screen.getByRole('button', { name: EXPANDED })).toBeTruthy();

    busy = true;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UPDATE_BANNER_BUSY_POLL_MS);
    });
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();

    busy = false;
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UPDATE_BANNER_BUSY_POLL_MS);
    });
    expect(screen.getByRole('button', { name: EXPANDED })).toBeTruthy();
    expect(getUpdateBannerDismissState().dismissed).toBe(false);
  });

  it('probes a newer update after the previous one was user-pinned', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);
    await waitFor(() => expect(getUpdateBannerDismissState().reason).toBe('busy'));

    act(() => {
      restoreUpdateBanner();
    });
    rerender(<UpdateBanner isCollapsed={false} />);
    expect(await screen.findByRole('button', { name: EXPANDED })).toBeTruthy();
    expect(getUpdateBannerDismissState().pinnedByUser).toBe(true);

    anyActivityBlockingRelaunch.mockResolvedValue(false);
    updateStatus.current = { status: 'ready', version: '2.0.0', errorCode: null };
    rerender(<UpdateBanner isCollapsed={false} />);

    expect(await screen.findByRole('button', { name: EXPANDED })).toBeTruthy();
    await waitFor(() => {
      expect(getUpdateBannerDismissState().pinnedByUser).toBe(false);
      expect(getUpdateBannerDismissState().decidedVersion).toBe('2.0.0');
    });
  });

  it('hides a newer update when it arrives busy after a previous pin', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);
    await waitFor(() => expect(getUpdateBannerDismissState().reason).toBe('busy'));

    act(() => {
      restoreUpdateBanner();
    });
    rerender(<UpdateBanner isCollapsed={false} />);
    expect(await screen.findByRole('button', { name: EXPANDED })).toBeTruthy();

    updateStatus.current = { status: 'ready', version: '2.0.0', errorCode: null };
    rerender(<UpdateBanner isCollapsed={false} />);

    await waitFor(() => expect(getUpdateBannerDismissState().reason).toBe('busy'));
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();
    expect(getUpdateBannerDismissState().pinnedByUser).toBe(false);
    expect(getUpdateBannerDismissState().dismissedVersion).toBe('2.0.0');
  });
});

describe('manual update check reveals banner', () => {
  it.each([
    ['ready', false], ['downloading', false], ['ready', true], ['downloading', true],
  ] as const)('reveals a dismissed banner after %s (floating=%s), even while busy', async (result, floating) => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    dismissUpdateBanner('ready', '1.2.3');
    window.electronAPI.checkForUpdate = vi.fn().mockResolvedValue({ result });
    updateStatus.current = { status: result, version: '1.2.3', errorCode: null };
    const banner = floating ? <FloatingUpdateBanner enabled /> : <UpdateBanner isCollapsed={false} />;
    const { rerender } = render(banner);
    await act(async () => { await checkForUpdateWithToast((key) => key); });
    updateStatus.current = { status: 'ready', version: '1.2.3', errorCode: null };
    rerender(floating ? <FloatingUpdateBanner enabled /> : <UpdateBanner isCollapsed={false} />);
    expect(await screen.findByRole('button', { name: EXPANDED })).toBeTruthy();
    expect(getUpdateBannerDismissState().pinnedByUser).toBe(true);
    expect(relaunchToUpdate).not.toHaveBeenCalled();
    act(() => dismissUpdateBanner('ready', '1.2.3'));
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();
  });
  it('reveals again on a second manual check after dismissing during superseding', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    updateStatus.current = { status: 'superseding', version: '1.2.3', errorCode: null };
    window.electronAPI.checkForUpdate = vi.fn().mockResolvedValue({ result: 'downloading' });
    render(<UpdateBanner isCollapsed={false} />);
    await act(async () => { await checkForUpdateWithToast((key) => key); });
    await waitFor(() => expect(getUpdateBannerDismissState().pinnedByUser).toBe(true));
    act(() => dismissUpdateBanner('superseding', '1.2.3'));
    expect(getUpdateBannerDismissState().dismissed).toBe(true);
    await act(async () => { await checkForUpdateWithToast((key) => key); });
    await waitFor(() => expect(getUpdateBannerDismissState().dismissed).toBe(false));
    expect(getUpdateBannerDismissState().pinnedByUser).toBe(true);
  });

  it('does not reopen a dismissed banner when the banner remounts', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    updateStatus.current = { status: 'superseding', version: '1.2.3', errorCode: null };
    window.electronAPI.checkForUpdate = vi.fn().mockResolvedValue({ result: 'downloading' });
    const first = render(<UpdateBanner isCollapsed={false} />);
    await act(async () => { await checkForUpdateWithToast((key) => key); });
    await waitFor(() => expect(getUpdateBannerDismissState().pinnedByUser).toBe(true));
    act(() => dismissUpdateBanner('superseding', '1.2.3'));
    first.unmount();
    render(<FloatingUpdateBanner enabled />);
    await act(async () => { await Promise.resolve(); });
    expect(getUpdateBannerDismissState().dismissed).toBe(true);
  });

  it('keeps the request through superseding and reveals the new version while busy', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    updateStatus.current = { status: 'superseding', version: '1.2.3', errorCode: null };
    window.electronAPI.checkForUpdate = vi.fn().mockResolvedValue({ result: 'downloading' });
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);
    await act(async () => { await checkForUpdateWithToast((key) => key); });
    expect(getUpdateBannerDismissState().revealRequested).toBe(true);

    updateStatus.current = { status: 'ready', version: '1.2.4', errorCode: null };
    rerender(<UpdateBanner isCollapsed={false} />);
    expect(await screen.findByRole('button', { name: EXPANDED })).toBeTruthy();
    expect(getUpdateBannerDismissState().revealRequested).toBe(false);
    expect(isUpdateBannerPinnedFor('1.2.4')).toBe(true);
  });
});

describe('downloading update banner', () => {
  const download = (overrides: Partial<BannerDownload> = {}): BannerDownload => ({
    phase: 'downloading',
    loaded: 42,
    total: 100,
    percent: 42,
    speedBps: 10,
    etaSeconds: 8,
    ...overrides,
  });

  it.each(['expanded', 'collapsed', 'floating'])('uses neutral copy for a same-version native download in the %s banner', (mode) => {
    Object.assign(window.electronAPI, { appVersion: '1.2.4' });
    updateStatus.current = {
      status: 'downloading',
      version: '1.2.4',
      downloadingVersion: '1.2.4',
      download: download(),
      errorCode: null,
    };
    requestUpdateBannerReveal();
    render(mode === 'floating' ? <FloatingUpdateBanner enabled /> : <UpdateBanner isCollapsed={mode === 'collapsed'} />);

    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('42');
    expect(isUpdateBannerPinnedFor('1.2.4')).toBe(true);
    if (mode === 'collapsed') {
      expect(screen.getByRole('progressbar').getAttribute('aria-label')).toBe('update.banner.downloadingTooltip');
    } else {
      expect(screen.getByText('update.banner.downloadingTooltip')).toBeTruthy();
    }
  });

  it('keeps a background download quiet and shows live progress when a manual check reveals it', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    updateStatus.current = {
      status: 'downloading',
      version: '1.2.4',
      downloadingVersion: '1.2.4',
      download: download(),
      errorCode: null,
    };
    window.electronAPI.checkForUpdate = vi.fn().mockResolvedValue({ result: 'downloading' });
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);

    expect(screen.queryByRole('progressbar')).toBeNull();

    await act(async () => { await checkForUpdateWithToast((key) => key); });
    const bar = await screen.findByRole('progressbar');
    expect(bar.getAttribute('aria-valuenow')).toBe('42');
    expect(screen.getByText('update.banner.downloadingTitle')).toBeTruthy();
    expect(screen.getByText('downloadProgress.bytes')).toBeTruthy();
    expect(screen.getByText(/downloadProgress.eta/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: EXPANDED })).toBeNull();

    updateStatus.current = {
      ...updateStatus.current,
      download: download({
        phase: 'retrying',
        speedBps: 0,
        etaSeconds: null,
        attempt: 2,
        retryReason: 'network',
      }),
    };
    rerender(<UpdateBanner isCollapsed={false} />);
    expect(screen.getByText('downloadProgress.retry.network')).toBeTruthy();
    expect(screen.getByText('downloadProgress.attempt')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.dismissAria' }));
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(getUpdateBannerDismissState().reason).toBe('user');
  });

  it('shows downloading progress in the collapsed banner after a manual check reveal', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    updateStatus.current = {
      status: 'downloading',
      version: '1.2.4',
      downloadingVersion: '1.2.4',
      download: download(),
      errorCode: null,
    };
    window.electronAPI.checkForUpdate = vi.fn().mockResolvedValue({ result: 'downloading' });
    render(<UpdateBanner isCollapsed />);

    expect(screen.queryByRole('progressbar')).toBeNull();

    await act(async () => { await checkForUpdateWithToast((key) => key); });
    const bar = await screen.findByRole('progressbar');
    expect(bar.getAttribute('aria-valuenow')).toBe('42');
    expect(screen.getByText('42%')).toBeTruthy();
    expect(bar.getAttribute('aria-valuetext')).toContain('downloadProgress.bytes');
  });

  it('keeps a later background download quiet after a pinned ready banner is cleared to idle', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);
    await waitFor(() => expect(getUpdateBannerDismissState().reason).toBe('busy'));
    act(() => { restoreUpdateBanner(); });
    rerender(<UpdateBanner isCollapsed={false} />);
    expect(await screen.findByRole('button', { name: EXPANDED })).toBeTruthy();
    expect(getUpdateBannerDismissState().pinnedByUser).toBe(true);

    updateStatus.current = { status: 'idle', errorCode: null };
    rerender(<UpdateBanner isCollapsed={false} />);
    updateStatus.current = {
      status: 'downloading',
      version: '2.0.0',
      downloadingVersion: '2.0.0',
      download: download({ loaded: 10, percent: 10 }),
      errorCode: null,
    };
    rerender(<UpdateBanner isCollapsed={false} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByText('update.banner.downloadingTitle')).toBeNull();
    expect(getUpdateBannerDismissState().pinnedByUser).toBe(false);
  });

  it('keeps a later background download quiet after a manual check pinned an earlier ready version', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    updateStatus.current = { status: 'ready', version: '1.2.3', errorCode: null };
    window.electronAPI.checkForUpdate = vi.fn().mockResolvedValue({ result: 'ready' });
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);
    await act(async () => { await checkForUpdateWithToast((key) => key); });
    await waitFor(() => expect(getUpdateBannerDismissState().pinnedByUser).toBe(true));
    expect(getUpdateBannerDismissState().revealRequested).toBe(false);

    updateStatus.current = { status: 'idle', errorCode: null };
    rerender(<UpdateBanner isCollapsed={false} />);
    updateStatus.current = {
      status: 'downloading',
      version: '2.0.0',
      downloadingVersion: '2.0.0',
      download: download(),
      errorCode: null,
    };
    rerender(<UpdateBanner isCollapsed={false} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByText('update.banner.downloadingTitle')).toBeNull();
  });

  it('does not reveal a background download for a different version than the pinned ready update', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);
    await waitFor(() => expect(getUpdateBannerDismissState().reason).toBe('busy'));
    act(() => { restoreUpdateBanner(); });
    rerender(<UpdateBanner isCollapsed={false} />);
    expect(await screen.findByRole('button', { name: EXPANDED })).toBeTruthy();

    updateStatus.current = {
      status: 'downloading',
      version: '2.0.0',
      downloadingVersion: '2.0.0',
      download: download(),
      errorCode: null,
    };
    rerender(<UpdateBanner isCollapsed={false} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByText('update.banner.downloadingTitle')).toBeNull();
  });

  it('does not reveal a later background download after a manual-check download fails', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    updateStatus.current = {
      status: 'downloading',
      version: '1.2.4',
      downloadingVersion: '1.2.4',
      download: download(),
      errorCode: null,
    };
    window.electronAPI.checkForUpdate = vi.fn().mockResolvedValue({ result: 'downloading' });
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);
    await act(async () => { await checkForUpdateWithToast((key) => key); });
    expect(await screen.findByRole('progressbar')).toBeTruthy();
    expect(getUpdateBannerDismissState().pinnedByUser).toBe(true);

    updateStatus.current = { status: 'error', errorCode: 'download_failed' };
    rerender(<UpdateBanner isCollapsed={false} />);
    await act(async () => { await Promise.resolve(); });
    expect(screen.queryByRole('progressbar')).toBeNull();

    updateStatus.current = {
      status: 'downloading',
      version: '1.2.5',
      downloadingVersion: '1.2.5',
      download: download({ loaded: 5, percent: 5 }),
      errorCode: null,
    };
    rerender(<UpdateBanner isCollapsed={false} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByText('update.banner.downloadingTitle')).toBeNull();
    expect(getUpdateBannerDismissState().revealRequested).toBe(false);
  });

  it('pins the new download on a second manual check before idle or error cleanup', async () => {
    window.electronAPI.checkForUpdate = vi.fn().mockResolvedValue({ result: 'downloading' });
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);
    for (const version of ['1.2.4', '1.2.5']) {
      updateStatus.current = {
        status: 'downloading',
        version,
        downloadingVersion: version,
        download: download(),
        errorCode: null,
      };
      await act(async () => {
        await checkForUpdateWithToast((key) => key);
        rerender(<UpdateBanner isCollapsed={false} />);
      });
      expect(getUpdateBannerDismissState()).toMatchObject({ pinnedByUser: true, decidedVersion: version });
      expect(screen.getByRole('progressbar')).toBeTruthy();
    }
  });

  it('does not carry a manual reveal to a different downloading version', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    updateStatus.current = {
      status: 'downloading',
      version: '1.2.4',
      downloadingVersion: '1.2.4',
      download: download(),
      errorCode: null,
    };
    window.electronAPI.checkForUpdate = vi.fn().mockResolvedValue({ result: 'downloading' });
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);
    await act(async () => { await checkForUpdateWithToast((key) => key); });
    expect(await screen.findByRole('progressbar')).toBeTruthy();

    updateStatus.current = {
      status: 'downloading',
      version: '1.2.5',
      downloadingVersion: '1.2.5',
      download: download({ loaded: 12, percent: 12 }),
      errorCode: null,
    };
    rerender(<UpdateBanner isCollapsed={false} />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(screen.queryByText('update.banner.downloadingTitle')).toBeNull();
  });

  it('does not render the floating banner for a background download after a pin on an older ready version', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    const { container, rerender } = render(<FloatingUpdateBanner enabled />);
    await act(async () => { await Promise.resolve(); });
    act(() => { deferUpdateBannerBecauseBusy('ready', '1.2.3'); });
    act(() => { restoreUpdateBanner(); });
    updateStatus.current = {
      status: 'downloading',
      version: '2.0.0',
      downloadingVersion: '2.0.0',
      download: download(),
      errorCode: null,
    };
    rerender(<FloatingUpdateBanner enabled />);
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(container.firstChild).toBeNull();
    expect(screen.queryByRole('progressbar')).toBeNull();
  });

  it('keeps a reveal request made while status is still idle until downloading arrives', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    updateStatus.current = { status: 'idle', errorCode: null };
    window.electronAPI.checkForUpdate = vi.fn().mockResolvedValue({ result: 'downloading' });
    const { rerender } = render(<UpdateBanner isCollapsed={false} />);
    await act(async () => { await Promise.resolve(); });

    await act(async () => { await checkForUpdateWithToast((key) => key); });
    await act(async () => { await Promise.resolve(); });
    expect(getUpdateBannerDismissState().revealRequested).toBe(true);

    updateStatus.current = {
      status: 'downloading',
      version: '1.2.4',
      downloadingVersion: '1.2.4',
      download: download(),
      errorCode: null,
    };
    rerender(<UpdateBanner isCollapsed={false} />);
    expect(await screen.findByRole('progressbar')).toBeTruthy();
  });

  it('does not clear a pending reveal when UpdateBanner mounts unhydrated inside FloatingUpdateBanner', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    updateStatus.current = { status: 'idle', hydrated: false, errorCode: null };
    requestUpdateBannerReveal();
    const { rerender } = render(<FloatingUpdateBanner enabled />);
    await act(async () => { await Promise.resolve(); });
    expect(getUpdateBannerDismissState().revealRequested).toBe(true);

    updateStatus.current = {
      status: 'downloading',
      version: '1.2.4',
      downloadingVersion: '1.2.4',
      download: download(),
      hydrated: true,
      errorCode: null,
    };
    rerender(<FloatingUpdateBanner enabled />);
    expect(await screen.findByRole('progressbar')).toBeTruthy();
  });

  it('clears a dismissed downloading banner when status errors while FloatingUpdateBanner has unmounted the inner banner', async () => {
    anyActivityBlockingRelaunch.mockResolvedValue(true);
    updateStatus.current = {
      status: 'downloading',
      version: '1.2.4',
      downloadingVersion: '1.2.4',
      download: download(),
      hydrated: true,
      errorCode: null,
    };
    window.electronAPI.checkForUpdate = vi.fn().mockResolvedValue({ result: 'downloading' });
    const { rerender } = render(<FloatingUpdateBanner enabled />);
    await act(async () => { await checkForUpdateWithToast((key) => key); });
    expect(await screen.findByRole('progressbar')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'update.banner.dismissAria' }));
    expect(screen.queryByRole('progressbar')).toBeNull();
    expect(getUpdateBannerDismissState().dismissedStatus).toBe('downloading');

    updateStatus.current = { status: 'error', hydrated: true, errorCode: 'download_failed' };
    rerender(<FloatingUpdateBanner enabled />);
    await act(async () => { await Promise.resolve(); });

    expect(getUpdateBannerDismissState().dismissed).toBe(false);
    expect(getUpdateBannerDismissState().dismissedStatus).toBeNull();
  });
});
