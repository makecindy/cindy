/**
 * Regression coverage for plugin settings layout, fresh-page lifecycle and GitHub release checks.
 * [PROTOCOL]: 变更时更新此头部，然后检查 CLAUDE.md
 * @vitest-environment jsdom
 */

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { StrictMode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const authState = vi.hoisted(() => ({
  mode: 'cloud' as 'signed-out' | 'local' | 'cloud',
  dataOwnerId: 'owner-a' as string | null,
}));
const directoryPicker = vi.hoisted(() =>
  vi.fn<(props: Record<string, unknown>) => null>(() => null),
);
vi.mock('@/components/new-chat/AddRemoteProjectDialog', () => ({
  AddRemoteProjectDialog: directoryPicker,
}));

import type { InstalledGhost } from '../../../shared/ghost';
import { GhostSettingsWebview } from '../GhostSettingsWebview';
import {
  __resetGhostSettingsHeightCacheForTest,
  loadGhostSettingsHeight,
  saveGhostSettingsHeight,
} from '../ghostSettingsHeight';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => authState,
}));

beforeEach(() => {
  authState.mode = 'cloud';
  authState.dataOwnerId = 'owner-a';
  localStorage.clear();
  __resetGhostSettingsHeightCacheForTest();
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  directoryPicker.mockClear();
});

function renderSettings(settingsHeight?: number, measuredHeight?: number) {
  const capturePage = vi.fn();
  const executeJavaScript = vi
    .fn()
    .mockImplementation((script: unknown) =>
      Promise.resolve(
        measuredHeight !== undefined && String(script).includes('var bottom=r.bottom')
          ? measuredHeight
          : String(script).includes('scrolled:')
            ? { scrolled: false, dirty: false }
            : undefined,
      ),
    );
  const originalCreateElement = document.createElement.bind(document);

  vi.spyOn(document, 'createElement').mockImplementation(((
    tagName: string,
    options?: ElementCreationOptions,
  ) => {
    const element = originalCreateElement(tagName, options);
    if (tagName.toLowerCase() === 'webview') {
      Object.assign(element, {
        executeJavaScript,
        insertCSS: vi.fn().mockResolvedValue('theme-css'),
        removeInsertedCSS: vi.fn().mockResolvedValue(undefined),
        capturePage,
      });
    }
    return element;
  }) as typeof document.createElement);

  const ghost = {
    enabled: true,
    dir: '/tmp/example',
    manifest: {
      id: 'example-settings-layout',
      name: 'Example',
      version: '1.0.0',
      settingsHtml: 'settings.html',
      settingsHeight,
    },
  } as InstalledGhost;

  const view = render(<GhostSettingsWebview ghost={ghost} />);
  const webview = view.container.querySelector('webview');
  if (!webview) throw new Error('Expected settings webview');
  webview.dispatchEvent(new Event('dom-ready'));

  const host = view.container.querySelector<HTMLElement>('[data-ghost-webview]');
  if (!host) throw new Error('Expected settings webview host');

  return { capturePage, executeJavaScript, ghost, host, view, webview };
}

describe('GhostSettingsWebview layout ownership', () => {
  const releaseGhost = {
    enabled: false, dir: '/plugins/example', namespace: 'local', namespaceState: 'confirmed',
    manifest: { id: 'example-plugin', name: 'Example', githubRelease: 'example/plugin', version: '0.2.14', settingsHtml: 'settings.html' },
  } as InstalledGhost;

  it('keeps the local settings form active for updates until it closes', async () => {
    const acquirePanelSlot = vi.fn().mockResolvedValue({ acquired: true, token: 'settings' });
    const releasePanelSlot = vi.fn().mockResolvedValue({ released: true });
    vi.stubGlobal('electronAPI', { ghosts: { acquirePanelSlot, releasePanelSlot } });
    const { view } = renderSettings();
    expect(acquirePanelSlot).toHaveBeenCalledOnce();
    expect(releasePanelSlot).not.toHaveBeenCalled();
    view.unmount();
    const [id, , scope] = acquirePanelSlot.mock.calls[0]!;
    await waitFor(() => expect(releasePanelSlot).toHaveBeenCalledExactlyOnceWith(id, 'settings', scope));
  });

  it('checks once on open and installs the selected GitHub release only on click', async () => {
    const githubRelease = vi.fn()
      .mockResolvedValueOnce({ status: 'available', release: { version: '0.2.15', assetId: 42 } })
      .mockResolvedValueOnce({ status: 'updated', version: '0.2.15' });
    vi.stubGlobal('electronAPI', { ghosts: { githubRelease }, pluginMarket: { onInstallProgress: () => () => {} } });
    render(<StrictMode><GhostSettingsWebview ghost={releaseGhost} appearance="plugin" /></StrictMode>);
    const install = await screen.findByRole('button', { name: 'settings.ghosts.detail.githubRelease.update' });
    expect(githubRelease).toHaveBeenCalledExactlyOnceWith('check', expect.any(String), undefined);
    fireEvent.click(install);
    await screen.findByText('settings.ghosts.detail.githubRelease.updated');
    expect(githubRelease).toHaveBeenLastCalledWith('update', expect.any(String), 42);
    expect(screen.queryByRole('button', { name: 'settings.ghosts.detail.githubRelease.update' })).toBeNull();
  });

  it('keeps a running GitHub update visible across a settings remount', async () => {
    let finish!: () => void;
    const available = { status: 'available', release: { version: '0.2.15', assetId: 42 } };
    const githubRelease = vi.fn().mockResolvedValueOnce(available)
      .mockImplementationOnce(() => new Promise(resolve => {
        finish = () => resolve({ status: 'updated', version: '0.2.15' });
      })).mockResolvedValue({ status: 'current', release: available.release });
    vi.stubGlobal('electronAPI', { ghosts: { githubRelease }, pluginMarket: { onInstallProgress: () => () => {} } });
    const first = render(<GhostSettingsWebview ghost={releaseGhost} />);
    fireEvent.click(await screen.findByRole('button', { name: 'settings.ghosts.detail.githubRelease.update' }));
    first.unmount();
    render(<GhostSettingsWebview ghost={releaseGhost} />);
    expect(screen.getByText('settings.ghosts.detail.githubRelease.updating')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'settings.ghosts.detail.githubRelease.check' }).hasAttribute('disabled')).toBe(true);
    expect(githubRelease).toHaveBeenCalledTimes(2);
    await act(async () => finish());
    await screen.findByText('settings.ghosts.detail.githubRelease.current');
  });

  it('defers a hidden check and shares the pending result on reopen', async () => {
    let finish!: (value: { status: 'sign-in' }) => void;
    const pending = new Promise<{ status: 'sign-in' }>(resolve => { finish = resolve; });
    const githubRelease = vi.fn().mockReturnValueOnce(pending).mockResolvedValueOnce({ status: 'empty' });
    vi.stubGlobal('electronAPI', { ghosts: { githubRelease } });
    const visibility = vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('hidden');
    const opening = render(<GhostSettingsWebview ghost={releaseGhost} />);
    expect(githubRelease).not.toHaveBeenCalled();

    visibility.mockReturnValue('visible');
    act(() => document.dispatchEvent(new Event('visibilitychange')));
    expect(githubRelease).toHaveBeenCalledTimes(1);
    opening.unmount();
    render(<GhostSettingsWebview ghost={releaseGhost} />);
    expect(githubRelease).toHaveBeenCalledTimes(1);
    await act(async () => { finish({ status: 'sign-in' }); });

    expect(screen.getByRole('button', { name: 'settings.ghosts.detail.githubRelease.connect' })).toBeTruthy();
    expect(githubRelease).toHaveBeenCalledExactlyOnceWith('check', expect.any(String), undefined);
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.detail.githubRelease.check' }));
    await screen.findByText('settings.ghosts.detail.githubRelease.empty');
    expect(githubRelease).toHaveBeenCalledTimes(2);
  });

  it.each([true, false])('shows delayed loading only while a settings guest is still preparing: slow=%s', async slow => {
    vi.useFakeTimers();
    const { host, webview, executeJavaScript } = renderSettings(undefined, 80);
    let finish!: (value: number) => void;
    if (slow) executeJavaScript.mockImplementation(() => new Promise<number>(resolve => { finish = resolve; }));
    await act(async () => { await vi.advanceTimersByTimeAsync(299); });
    expect(screen.queryByRole('status')).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    if (slow) {
      const status = screen.getByRole('status');
      expect(status.textContent).toContain('ccAgent.common.loading');
      expect(status.closest('[data-ghost-webview]')).toBe(host);
      expect(host.style.height).toBe('160px');
      executeJavaScript.mockResolvedValue(80);
      await act(async () => { finish(80); });
    }
    expect(screen.queryByRole('status')).toBeNull();
    expect((webview as HTMLElement).style.opacity).toBe('1');
  });

  it('reopens an unavailable remote page a bounded number of times, pauses while hidden, resets after 60s healthy, and keeps unconfirmed saves manual and crashes separate', async () => {
    vi.useFakeTimers();
    let receive!: (value: { viewId: string; status: 'unavailable' | 'write-unconfirmed' }) => void;
    let notifyWindowHidden!: (hidden: boolean) => void;
    const opened = {
      id: 'view-b',
      partition: 'remote-plugin-settings:view-b',
      src: 'cindy-ghost://example-settings-layout/settings.html',
    };
    const open = vi
      .fn()
      .mockRejectedValueOnce(new Error('TIMEOUT'))
      .mockResolvedValueOnce(opened)
      .mockResolvedValueOnce(opened)
      .mockRejectedValueOnce(new Error('TIMEOUT'))
      .mockRejectedValueOnce(new Error('TIMEOUT'))
      .mockRejectedValueOnce(new Error('TIMEOUT'))
      .mockResolvedValue(opened);
    vi.stubGlobal('electronAPI', {
      onWindowHiddenChange: (listener: typeof notifyWindowHidden) => {
        notifyWindowHidden = listener;
        return () => {};
      },
      ghosts: {
        openRemoteSettings: open,
        closeRemoteSettings: vi.fn(async () => {}),
        onRemoteSettingsDirectory: () => () => {},
        onRemoteSettingsStatus: (listener: typeof receive) => {
          receive = listener;
          return () => {};
        },
      },
    });
    const advance = (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    const revealRemoteWebview = async () => {
      const wv = view.container.querySelector('webview') as HTMLElement | null;
      expect(wv).not.toBeNull();
      act(() => { wv!.dispatchEvent(new Event('dom-ready')); });
      await advance(0);
      expect(wv!.style.opacity).toBe('1');
    };
    const { ghost, view } = renderSettings();
    view.rerender(<GhostSettingsWebview ghost={ghost} remoteDeviceId="B" />);
    await advance(0);
    expect(screen.getByText('settings.ghosts.remote.configurationLoading')).toBeTruthy();
    expect(screen.queryByText('settings.ghosts.remote.configurationReadFailed')).toBeNull();
    expect(screen.queryByText('settings.ghosts.panelError.crashed')).toBeNull();
    expect(view.container.querySelector('webview')).toBeNull();
    act(() => notifyWindowHidden(true));
    await advance(30_000);
    expect(open).toHaveBeenCalledTimes(1);
    expect(screen.queryByText('settings.ghosts.remote.configurationReadFailed')).toBeNull();
    act(() => notifyWindowHidden(false));
    await advance(999);
    expect(open).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(open).toHaveBeenCalledTimes(2);
    await revealRemoteWebview();

    act(() => receive({ viewId: 'unrelated', status: 'unavailable' }));
    expect(view.container.querySelector('webview')).not.toBeNull();
    await advance(59_999);
    act(() => receive({ viewId: 'view-b', status: 'unavailable' }));
    expect(view.container.querySelector('webview')).toBeNull();
    await advance(2_999);
    expect(open).toHaveBeenCalledTimes(2);
    await advance(1);
    expect(open).toHaveBeenCalledTimes(3);
    await revealRemoteWebview();

    await advance(60_000);
    act(() => receive({ viewId: 'view-b', status: 'unavailable' }));
    expect(view.container.querySelector('webview')).toBeNull();
    await advance(999);
    expect(open).toHaveBeenCalledTimes(3);
    await advance(1);
    expect(open).toHaveBeenCalledTimes(4);
    expect(screen.queryByText('settings.ghosts.remote.configurationReadFailed')).toBeNull();
    await advance(3_000);
    expect(open).toHaveBeenCalledTimes(5);
    expect(screen.queryByText('settings.ghosts.remote.configurationReadFailed')).toBeNull();
    await advance(10_000);
    expect(open).toHaveBeenCalledTimes(6);
    expect(screen.getByText('settings.ghosts.remote.configurationReadFailed')).toBeTruthy();
    await advance(60_000);
    expect(open).toHaveBeenCalledTimes(6);

    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.remote.refreshConfiguration' }));
    await advance(0);
    expect(open).toHaveBeenCalledTimes(7);
    expect(view.container.querySelector('webview')).not.toBeNull();
    act(() => receive({ viewId: 'view-b', status: 'write-unconfirmed' }));
    expect(screen.getByText('settings.ghosts.remote.settingsWriteUnconfirmed')).toBeTruthy();
    act(() => receive({ viewId: 'view-b', status: 'unavailable' }));
    await advance(30_000);
    expect(open).toHaveBeenCalledTimes(7);
    expect(screen.getByText('settings.ghosts.remote.configurationReadFailed')).toBeTruthy();
    expect(screen.getByText('settings.ghosts.remote.settingsWriteUnconfirmed')).toBeTruthy();
    expect(view.container.querySelector('webview')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'settings.ghosts.remote.refreshConfiguration' }));
    await advance(0);
    expect(open).toHaveBeenCalledTimes(8);
    expect(screen.queryByText('settings.ghosts.remote.settingsWriteUnconfirmed')).toBeNull();
    fireEvent(view.container.querySelector('webview')!, new Event('render-process-gone'));
    expect(screen.getByText('settings.ghosts.panelError.crashed')).toBeTruthy();
    await advance(30_000);
    expect(open).toHaveBeenCalledTimes(8);
  });

  it('keeps the target page and directory picker bound to B, and closes the lease on unmount', async () => {
    let receive!: (value: { viewId: string; request: { id: string; expiresAt: number } }) => void;
    const unsubscribe = vi.fn(),
      answer = vi.fn(async () => {}),
      close = vi.fn(async () => {});
    const open = vi.fn(async () => ({
      id: 'view-b',
      partition: 'remote-plugin-settings:view-b',
      src: 'cindy-ghost://example-settings-layout/settings.html',
    }));
    vi.stubGlobal('electronAPI', {
      ghosts: {
        openRemoteSettings: open,
        closeRemoteSettings: close,
        answerRemoteSettingsDirectory: answer,
        onRemoteSettingsStatus: () => () => {},
        onRemoteSettingsDirectory: (listener: typeof receive) => {
          receive = listener;
          return unsubscribe;
        },
      },
    });
    const { ghost, view } = renderSettings();
    view.rerender(<GhostSettingsWebview ghost={ghost} remoteDeviceId="B" />);
    await waitFor(() =>
      expect(view.container.querySelector('webview')?.getAttribute('partition')).toBe(
        'remote-plugin-settings:view-b',
      ),
    );
    expect(open).toHaveBeenCalledWith(
      expect.objectContaining({ deviceId: 'B', instanceId: 'example-settings-layout' }),
    );
    act(() =>
      receive({
        viewId: 'foreign-view',
        request: { id: 'foreign', expiresAt: Date.now() + 90_000 },
      }),
    );
    expect(directoryPicker).not.toHaveBeenCalled();
    act(() =>
      receive({ viewId: 'view-b', request: { id: 'directory-b', expiresAt: Date.now() + 90_000 } }),
    );
    const props = directoryPicker.mock.calls.at(-1)?.[0] as unknown as {
      fixedDeviceId: string;
      onProjectAdded(target: unknown): Promise<void>;
      onOpenChange(open: boolean): void;
    };
    expect(props.fixedDeviceId).toBe('B');
    await expect(
      props.onProjectAdded({ kind: 'device-link', deviceId: 'C', path: '/other' }),
    ).rejects.toThrow();
    expect(answer).not.toHaveBeenCalled();
    await act(async () => {
      await props.onProjectAdded({ kind: 'device-link', deviceId: 'B', path: '/target/folder' });
      props.onOpenChange(false);
    });
    expect(answer).toHaveBeenCalledExactlyOnceWith({
      viewId: 'view-b',
      requestId: 'directory-b',
      path: '/target/folder',
    });
    view.unmount();
    expect(unsubscribe).toHaveBeenCalled();
    expect(close).toHaveBeenCalledWith('view-b');
  });
  it('recreates the settings guest when a same-version source gets a new receipt', () => {
    const { ghost, view } = renderSettings();
    const approved = { ...ghost, approval: { state: 'approved' as const, revision: 'receipt-a' } };
    view.rerender(<GhostSettingsWebview ghost={approved} />);
    const original = view.container.querySelector('webview');
    view.rerender(
      <GhostSettingsWebview
        ghost={{ ...approved, approval: { state: 'approved', revision: 'receipt-b' } }}
      />,
    );
    const replacement = view.container.querySelector('webview');
    expect(replacement).not.toBe(original);
    expect(original?.isConnected).toBe(false);
    expect(replacement?.getAttribute('src')).toBe(original?.getAttribute('src'));
    view.rerender(
      <GhostSettingsWebview
        ghost={{ ...approved, approval: { state: 'approved', revision: 'receipt-b' } }}
      />,
    );
    expect(view.container.querySelector('webview')).toBe(replacement);
  });
  it('keeps an in-place settings page on its physical WebView partition', () => {
    const { ghost, view, webview } = renderSettings();
    expect(webview.getAttribute('partition')).toBe('cindy-ghost-example-settings-layout');
    view.rerender(
      <GhostSettingsWebview
        ghost={{
          ...ghost,
          dir: '/ghosts/example-settings-layout',
          instanceKey: 'example-settings-layout',
          namespace: 'acme',
        }}
      />,
    );
    expect(view.container.querySelector('webview')?.getAttribute('partition')).toBe(
      'cindy-ghost-example-settings-layout',
    );
  });
  it('keeps account status and plugin settings directly visible without a duplicate title or disclosure wrapper', () => {
    const { ghost, view } = renderSettings();
    view.rerender(
      <GhostSettingsWebview
        ghost={ghost}
        title="Duplicate title"
        account={<span>Connected account</span>}
      />,
    );
    expect(view.queryByText('Duplicate title')).toBeNull();
    expect(view.getByText('Connected account')).toBeTruthy();
    expect(view.container.querySelector('details')).toBeNull();
    expect(view.container.querySelector('webview')).toBeTruthy();
  });

  it('hides duplicate legacy account controls in cindy-github without forcing #other-methods open', async () => {
    const { executeJavaScript, ghost, view } = renderSettings();
    executeJavaScript.mockClear();
    const githubGhost = {
      ...ghost,
      manifest: { ...ghost.manifest, id: 'cindy-github', name: 'GitHub' },
    } as InstalledGhost;
    view.rerender(
      <GhostSettingsWebview
        ghost={githubGhost}
        account={<span>Connected account</span>}
      />,
    );
    const webview = view.container.querySelector('webview');
    expect(webview).not.toBeNull();
    webview?.dispatchEvent(new Event('dom-ready'));

    await waitFor(() =>
      expect(
        executeJavaScript.mock.calls.some(([script]) =>
          String(script).includes('__xdt_host_account'),
        ),
      ).toBe(true),
    );
    const hostAccountScript = executeJavaScript.mock.calls
      .map(([script]) => String(script))
      .find((script) => script.includes('__xdt_host_account'));
    expect(hostAccountScript).toContain('#legacy-account');
    expect(hostAccountScript).toContain('#host-account');
    expect(hostAccountScript).toContain('#test');
    expect(hostAccountScript).not.toContain('#other-methods');
    expect(hostAccountScript).not.toContain('methods.open');
  });
  it('does not inject responsive width rules into fixed-height guests', async () => {
    const { executeJavaScript, host } = renderSettings(360);

    await waitFor(() => expect(executeJavaScript).toHaveBeenCalledWith('void 0'));
    expect(
      executeJavaScript.mock.calls.some(([script]) => String(script).includes('__xdt_settings_w')),
    ).toBe(false);
    expect(host.classList.contains('overflow-hidden')).toBe(false);
  });

  it('keeps exactly one account row and settings guest across owner changes and repeated refreshes', () => {
    const { ghost, view } = renderSettings();
    for (const owner of ['owner-a', 'owner-b', 'owner-a', 'owner-c']) {
      authState.dataOwnerId = owner;
      for (let reloadKey = 0; reloadKey < 3; reloadKey++) {
        view.rerender(
          <GhostSettingsWebview
            ghost={ghost}
            reloadKey={reloadKey}
            account={<span>Connected account</span>}
          />,
        );
        expect(view.getAllByText('Connected account')).toHaveLength(1);
        expect(view.container.querySelector('details')).toBeNull();
        expect(view.container.querySelectorAll('webview')).toHaveLength(1);
      }
    }
  });

  it('keeps responsive containment for auto-height guests', async () => {
    const { executeJavaScript, host } = renderSettings();

    await waitFor(() =>
      expect(
        executeJavaScript.mock.calls.some(([script]) =>
          String(script).includes('__xdt_settings_w'),
        ),
      ).toBe(true),
    );
    const responsiveScript = executeJavaScript.mock.calls
      .map(([script]) => String(script))
      .find((script) => script.includes('__xdt_settings_w'));
    expect(responsiveScript).toContain('box-sizing:border-box!important');
    expect(responsiveScript).toContain('min-width:0!important');
    expect(responsiveScript).toContain('max-width:100%!important');
    expect(host.classList.contains('overflow-hidden')).toBe(true);
  });

  it('recreates settings WebView when owner changes for the same ghostId', () => {
    const { ghost, view, webview: ownerAWebview } = renderSettings();

    authState.dataOwnerId = 'owner-b';
    view.rerender(<GhostSettingsWebview ghost={ghost} />);

    const ownerBWebview = view.container.querySelector('webview');
    expect(ownerBWebview).not.toBeNull();
    expect(ownerBWebview).not.toBe(ownerAWebview);
  });

  it('does not reuse owner A measured height for owner B first frame', async () => {
    const { ghost, host: ownerAHost, view } = renderSettings(undefined, 432);
    await waitFor(() => expect(ownerAHost.style.height).toBe('432px'));

    authState.dataOwnerId = 'owner-b';
    view.rerender(<GhostSettingsWebview ghost={ghost} />);

    const ownerBHost = view.container.querySelector<HTMLElement>('[data-ghost-webview]');
    expect(ownerBHost).not.toBeNull();
    expect(ownerBHost?.style.height).toBe('160px');
  });

  it.each([
    ['version', false],
    ['version', true],
    ['id', false],
    ['id', true],
  ] as const)('resets guest state when %s changes in place (cached: %s)', async (field, cached) => {
    const { ghost, host, view, webview } = renderSettings(undefined, 432);
    await waitFor(() => expect(host.style.height).toBe('432px'));
    const updated = {
      ...ghost,
      manifest: { ...ghost.manifest, [field]: field === 'version' ? '2.0.0' : 'another-plugin' },
    };
    if (cached) {
      saveGhostSettingsHeight('owner-a', updated.manifest.id, updated.manifest.version, 240);
    }

    view.rerender(<GhostSettingsWebview ghost={updated} />);

    expect(webview.isConnected).toBe(false);
    expect(view.container.querySelector('webview')).not.toBe(webview);
    expect(view.container.querySelector<HTMLElement>('[data-ghost-webview]')?.style.height).toBe(
      cached ? '240px' : '160px',
    );
  });

  it('reopens a fresh guest with height-only spacing, without replaying or capturing old UI', async () => {
    vi.useFakeTimers();
    const legacyKey = 'ghostSettings.snapshot.v2.owner-a:example-settings-layout';
    localStorage.setItem(
      legacyKey,
      JSON.stringify({
        height: 432,
        version: '1.0.0',
        dataUrl: 'data:image/png;base64,stale-nickname-and-open-menu',
      }),
    );
    const { capturePage, ghost, host, view, webview } = renderSettings(undefined, 432);
    expect(host.style.height).toBe('432px');
    expect(host.querySelector('img')).toBeNull();
    expect(localStorage.getItem(legacyKey)).toBeNull();
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(capturePage).not.toHaveBeenCalled();
    view.unmount();

    const reopened = render(<GhostSettingsWebview ghost={ghost} />);
    const freshGuest = reopened.container.querySelector('webview');
    expect(freshGuest).not.toBe(webview);
    expect(webview.isConnected).toBe(false);
    expect(
      reopened.container.querySelector<HTMLElement>('[data-ghost-webview]')?.style.height,
    ).toBe('432px');
    expect(reopened.container.querySelector('img')).toBeNull();
    freshGuest?.dispatchEvent(new Event('dom-ready'));
    await act(() => vi.advanceTimersByTimeAsync(2000));
    expect(capturePage).not.toHaveBeenCalled();
  });

  it('does not persist an asynchronous measurement after its guest is unmounted', async () => {
    const { executeJavaScript, ghost, view } = renderSettings();
    let finishMeasurement!: (height: number) => void;
    const pendingHeight = new Promise<number>((resolve) => {
      finishMeasurement = resolve;
    });
    executeJavaScript.mockImplementation((script: unknown) =>
      String(script).includes('var bottom=r.bottom') ? pendingHeight : Promise.resolve(undefined),
    );
    await waitFor(() =>
      expect(
        executeJavaScript.mock.calls.some(([script]) =>
          String(script).includes('var bottom=r.bottom'),
        ),
      ).toBe(true),
    );
    view.unmount();
    await act(async () => {
      finishMeasurement(432);
    });
    expect(
      loadGhostSettingsHeight('owner-a', ghost.manifest.id, ghost.manifest.version),
    ).toBeNull();
  });

  it('reveals the settings guest without throwing when executeJavaScript throws synchronously', async () => {
    vi.useFakeTimers();
    const executeJavaScript = vi.fn(() => {
      throw new Error(
        'The WebView must be attached to the DOM and the dom-ready event emitted before this method can be called.',
      );
    });
    const originalCreateElement = document.createElement.bind(document);
    vi.spyOn(document, 'createElement').mockImplementation(((
      tagName: string,
      options?: ElementCreationOptions,
    ) => {
      const element = originalCreateElement(tagName, options);
      if (tagName.toLowerCase() === 'webview') {
        Object.assign(element, {
          executeJavaScript,
          insertCSS: vi.fn().mockResolvedValue('theme-css'),
          removeInsertedCSS: vi.fn().mockResolvedValue(undefined),
        });
      }
      return element;
    }) as typeof document.createElement);
    const ghost = {
      enabled: true,
      dir: '/tmp/example',
      manifest: {
        id: 'example-settings-sync-throw',
        name: 'Example',
        version: '1.0.0',
        settingsHtml: 'settings.html',
      },
    } as InstalledGhost;

    const view = render(<GhostSettingsWebview ghost={ghost} />);
    const webview = view.container.querySelector<HTMLElement>('webview')!;
    expect(() => webview.dispatchEvent(new Event('dom-ready'))).not.toThrow();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1_100);
    });
    expect(webview.style.opacity).toBe('1');
  });
});
