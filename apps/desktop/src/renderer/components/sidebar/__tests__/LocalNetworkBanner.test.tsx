// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LocalNetworkRequestOptions, LocalNetworkState } from '../../../../shared/localNetwork';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) =>
      params ? `${key}:${JSON.stringify(params)}` : key,
  }),
}));
vi.mock('@/hooks/useUpdateStatus', () => ({ useUpdateStatus: () => ({ status: 'idle' }) }));
vi.mock('@/hooks/useUpdateBannerDismiss', () => ({
  useUpdateBannerDismiss: () => ({ dismissed: false }),
}));
const windowHidden = vi.hoisted(() => ({ value: false }));
vi.mock('@/lib/hiddenAnimationGate', () => ({ isWindowHidden: () => windowHidden.value }));

import { LocalNetworkBanner } from '../LocalNetworkBanner';
import { LocalNetworkPermission } from '../../settings/LocalNetworkPermission';

function installApi(
  initial: LocalNetworkState,
  onRequest?: (options?: LocalNetworkRequestOptions) => Promise<LocalNetworkState>,
) {
  let push: ((state: LocalNetworkState) => void) | null = null;
  const request = vi.fn(
    onRequest ?? (async (): Promise<LocalNetworkState> => ({ access: 'granted', reminder: null })),
  );
  const showItemInFolder = vi.fn(async () => ({ success: true }));
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'darwin',
      showItemInFolder,
      localNetwork: {
        status: vi.fn(async () => initial),
        request,
        onChanged: (callback: (state: LocalNetworkState) => void) => {
          push = callback;
          return () => {
            push = null;
          };
        },
      },
    },
  });
  return { request, showItemInFolder, push: (state: LocalNetworkState) => act(() => push?.(state)) };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  windowHidden.value = false;
  window.localStorage.clear();
});

describe('LocalNetworkBanner', () => {
  it('stays hidden when access is granted or there is nothing slowed down', async () => {
    const api = installApi({ access: 'granted', reminder: null });
    render(<LocalNetworkBanner isCollapsed={false} />);
    await waitFor(() => expect(window.electronAPI.localNetwork.status).toHaveBeenCalledWith({ probe: false }));
    expect(screen.queryByRole('status')).toBeNull();
    api.push({ access: 'denied', reminder: null });
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('asks for access, and after dismissal returns only for a new relay-only device', async () => {
    const api = installApi({ access: 'denied', reminder: { reason: 'relayOnly', deviceIds: ['studio'] } });
    render(<LocalNetworkBanner isCollapsed={false} />);
    expect(await screen.findByText('sidebar.localNetwork.relayOnly')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'sidebar.localNetwork.allow' }));
    await waitFor(() => expect(api.request).toHaveBeenCalledTimes(1));
    expect(api.request).toHaveBeenCalledWith();
    expect(screen.queryByRole('status')).toBeNull();

    api.push({ access: 'denied', reminder: { reason: 'relayOnly', deviceIds: ['studio'] } });
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.localNetwork.dismiss' }));
    expect(screen.queryByRole('status')).toBeNull();
    api.push({ access: 'denied', reminder: { reason: 'relayOnly', deviceIds: ['studio'] } });
    expect(screen.queryByRole('status')).toBeNull();

    api.push({ access: 'denied', reminder: { reason: 'relayOnly', deviceIds: ['studio', 'phone'] } });
    expect(screen.getByText('sidebar.localNetwork.relayOnly')).toBeTruthy();
  });

  it('guides through prompt -> System Settings -> Finder reveal and separate-window retry when still denied', async () => {
    const appBundlePath = '/Users/me/Applications/Cindy Personal.app';
    const base: LocalNetworkState = {
      access: 'denied',
      reminder: { reason: 'relayOnly', deviceIds: ['studio'] },
      appBundlePath,
      settingsOpenStage: 'none',
    };
    const api = installApi(base, async (options) => ({
      ...base,
      settingsOpenStage: options?.separateWindow
        ? 'separate'
        : options?.openSettings
          ? 'standard'
          : 'none',
    }));

    render(<LocalNetworkBanner isCollapsed={false} />);
    expect(await screen.findByText('sidebar.localNetwork.relayOnly')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'sidebar.localNetwork.allow' }));
    expect(await screen.findByText('settings.devices.localNetwork.promptedHint')).toBeTruthy();
    expect(api.request).toHaveBeenNthCalledWith(1);

    fireEvent.click(screen.getByRole('button', { name: 'remoteDesktop.openPermissionSettings' }));
    expect(await screen.findByText('settings.devices.localNetwork.settingsHint')).toBeTruthy();
    expect(api.request).toHaveBeenNthCalledWith(2, { openSettings: true });

    const revealBtn = screen.getByRole('button', { name: /remoteDesktop\.revealCurrentApp/ });
    fireEvent.click(revealBtn);
    await waitFor(() => expect(api.showItemInFolder).toHaveBeenCalledWith({ filePath: appBundlePath }));

    fireEvent.click(screen.getByRole('button', { name: 'remoteDesktop.openPermissionInNewWindow' }));
    await waitFor(() =>
      expect(api.request).toHaveBeenNthCalledWith(3, { openSettings: true, separateWindow: true }),
    );
  });

  it('shows the control reminder again for a later opt-in, but not when it merely turns into relay-only', async () => {
    const api = installApi({ access: 'denied', reminder: { reason: 'controlEnabled', at: 1, deviceIds: ['studio'] } });
    render(<LocalNetworkBanner isCollapsed={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'sidebar.localNetwork.dismiss' }));
    expect(screen.queryByRole('status')).toBeNull();
    api.push({ access: 'denied', reminder: { reason: 'relayOnly', deviceIds: ['studio'] } });
    expect(screen.queryByRole('status')).toBeNull();
    api.push({ access: 'denied', reminder: { reason: 'controlEnabled', at: 2, deviceIds: ['studio'] } });
    expect(screen.getByText('sidebar.localNetwork.controlEnabled')).toBeTruthy();
  });

  it('probes on focus only while the card is on screen', async () => {
    installApi({ access: 'denied', reminder: { reason: 'relayOnly', deviceIds: ['studio'] } });
    const status = window.electronAPI.localNetwork.status as ReturnType<typeof vi.fn>;
    render(<LocalNetworkBanner isCollapsed={false} />);
    await screen.findByText('sidebar.localNetwork.relayOnly');
    act(() => window.dispatchEvent(new Event('focus')));
    expect(status).toHaveBeenLastCalledWith({ probe: true });

    fireEvent.click(screen.getByRole('button', { name: 'sidebar.localNetwork.dismiss' }));
    act(() => window.dispatchEvent(new Event('focus')));
    expect(status).toHaveBeenLastCalledWith({ probe: false });
  });
});

describe('LocalNetworkPermission', () => {
  it('stops probing while the window is hidden even if the document still reports visible', async () => {
    vi.useFakeTimers();
    installApi({ access: 'denied', reminder: null });
    const status = window.electronAPI.localNetwork.status as ReturnType<typeof vi.fn>;
    render(<LocalNetworkPermission />);
    await act(async () => {});
    const initial = status.mock.calls.length;
    await act(async () => vi.advanceTimersByTime(1500));
    expect(status.mock.calls.length).toBe(initial + 1);

    windowHidden.value = true;
    await act(async () => vi.advanceTimersByTime(4500));
    expect(status.mock.calls.length).toBe(initial + 1);
  });

  it('reveals the current app in Finder after opening System Settings', async () => {
    const appBundlePath = '/Applications/Cindy.app';
    const base: LocalNetworkState = {
      access: 'denied',
      reminder: null,
      appBundlePath,
      settingsOpenStage: 'none',
    };
    const api = installApi(base, async (options) => ({
      ...base,
      settingsOpenStage: options?.openSettings ? 'standard' : 'none',
    }));
    render(<LocalNetworkPermission />);
    expect(await screen.findByText('settings.devices.localNetwork.deniedHint')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /sidebar\.localNetwork\.allow/ }));
    expect(await screen.findByText('settings.devices.localNetwork.promptedHint')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /remoteDesktop\.openPermissionSettings/ }));
    expect(await screen.findByText('settings.devices.localNetwork.settingsHint')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /remoteDesktop\.revealCurrentApp/ }));
    await waitFor(() => expect(api.showItemInFolder).toHaveBeenCalledWith({ filePath: appBundlePath }));
  });
});
