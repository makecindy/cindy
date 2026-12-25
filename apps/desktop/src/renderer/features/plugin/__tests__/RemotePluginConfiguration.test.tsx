// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { RemotePluginConfiguration } from '../RemotePluginConfiguration';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { ghostInstallApprovalToken, type InstalledGhost } from '../../../../shared/ghost';
import type { RemotePluginPreferenceSnapshot } from '../../../../shared/pluginPreferences';
const { invoke, local } = vi.hoisted(() => ({
  invoke: vi.fn(),
  local: vi.fn(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { name?: string }) => (values?.name ? `${key}:${values.name}` : key),
    i18n: { language: 'en' },
  }),
}));
vi.mock('../remotePluginManagementClient', async (original) => ({
  ...(await original<typeof import('../remotePluginManagementClient')>()),
  invokePluginManagement: invoke,
}));
vi.mock('@/cindy-brain/PluginTaskPrefs', () => ({
  PluginTaskPrefs: ({
    remote,
    disabled,
  }: {
    disabled: boolean;
    remote: {
      deviceId: string;
      value: { config: Record<string, unknown> };
      onChange(config: Record<string, unknown>): Promise<unknown>;
    };
  }) => (
    <>
      <output>{JSON.stringify(remote.value.config)}</output>
      <button
        disabled={disabled}
        onClick={() => {
          void remote
            .onChange({
              agentKind: 'codex',
              providerId: 'target-provider',
              model: 'only-on-target',
              fastMode: false,
            })
            .catch(() => {});
        }}
      >
        Target model
      </button>
      <button
        disabled={disabled}
        onClick={() => {
          void remote.onChange({ ...remote.value.config, permissionMode: 'ask' }).catch(() => {});
        }}
      >
        Task preferences {remote.deviceId}
      </button>
    </>
  ),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ mode: 'cloud', dataOwnerId: 'config-owner' }),
}));
vi.mock('@/components/new-chat/AddRemoteProjectDialog', () => ({
  AddRemoteProjectDialog: () => null,
}));
const openPage = vi.fn();
const closePage = vi.fn(async () => {});
const page = {
  id: 'target-view',
  partition: 'remote-plugin-settings:target-view',
  src: 'cindy-ghost://generic-plugin/custom/settings.html',
};
const ghost = (cindy?: InstalledGhost['manifest']['cindy']): InstalledGhost => ({
  manifest: {
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id: 'generic-plugin',
    name: 'Generic plugin',
    version: '1.0.0',
    kind: 'chip',
    entry: 'main.js',
    cindy,
  },
  instanceKey: 'physical-plugin',
  namespace: null,
  dir: '/target/plugin',
  enabled: true,
  approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
});
function preferences(): RemotePluginPreferenceSnapshot {
  return {
    revision: 'a'.repeat(64),
    tasks: {
      revision: 'tasks',
      config: {},
      permissionModes: ['ask'],
      defaultPermissionMode: 'ask',
    },
    auxiliaryModelLabel: 'Target auxiliary model',
  };
}
const props = {
  device: { deviceId: 'target-b', name: 'B' },
  online: true,
  active: true,
  busy: false,
  hostPreferences: true,
  settingsPage: true,
};
beforeEach(() => {
  vi.clearAllMocks();
  openPage.mockResolvedValue(page);
  setDataOwnerGeneration('config-owner');
  window.electronAPI = {
    ghosts: {
      errandPrefsSync: local,
      setErrandConfig: local,
      openRemoteSettings: openPage,
      closeRemoteSettings: closePage,
      onRemoteSettingsDirectory: () => () => {},
      onRemoteSettingsStatus: () => () => {},
    },
  } as never;
  invoke.mockResolvedValue({ revision: 'a'.repeat(64) });
});
afterEach(() => {
  vi.useRealTimers();
});
describe('remote original settings and target Host controls', () => {
  it.each([false, true])('persists the target model with remoteRoutes=%s without local preferences', async (remoteRoutes) => {
    const installed = ghost({ image: ['generate'], text: ['oneshot'] });
    let saved = preferences();
    if (remoteRoutes) saved.tasks!.remoteRoutes = true;
    invoke.mockImplementation(async (_device, action, input) => {
      if (action === 'preferences-set')
        saved = {
          ...saved,
          revision: 'b'.repeat(64),
          tasks: { ...saved.tasks!, config: input.patch.model },
        };
      return saved;
    });
    const ui = render(<RemotePluginConfiguration {...props} ghost={installed} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Target model' }));
    await screen.findByText(/only-on-target/);
    expect(invoke).toHaveBeenCalledWith(
      'target-b',
      'preferences-set',
      expect.objectContaining({
        expectedInstalledApproval: ghostInstallApprovalToken(installed.approval),
        expectedRevision: 'a'.repeat(64),
        kind: 'tasks',
        patch: {
          model: {
            agentKind: 'codex',
            providerId: 'target-provider',
            model: 'only-on-target',
            ...(remoteRoutes ? { agentDeviceId: null } : {}),
            fastMode: false,
          },
          permissionMode: null,
        },
      }),
      'physical-plugin',
    );
    ui.unmount();
    render(<RemotePluginConfiguration {...props} ghost={installed} />);
    await screen.findByText(/only-on-target/);
    expect(local).not.toHaveBeenCalled();
  });
  it('embeds the installed plugin settings page without reconstructing its fields', async () => {
    const installed = ghost();
    installed.manifest.settingsHtml = 'custom/settings.html';
    const ui = render(<RemotePluginConfiguration {...props} ghost={installed} />);
    await waitFor(() =>
      expect(ui.container.querySelector('webview')?.getAttribute('src')).toBe(page.src),
    );
    expect(openPage).toHaveBeenCalledExactlyOnceWith({
      deviceId: 'target-b',
      instanceId: installed.instanceKey,
      expectedInstalledApproval: ghostInstallApprovalToken(installed.approval),
    });
    expect(invoke).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'settings.ghosts.remote.configure' })).toBeNull();
    expect(local).not.toHaveBeenCalled();
  });
  it('removes the remote page when offline and opens the original again on reconnect', async () => {
    const installed = ghost();
    installed.manifest.settingsHtml = 'settings.html';
    const ui = render(<RemotePluginConfiguration {...props} ghost={installed} />);
    await waitFor(() => expect(ui.container.querySelector('webview')).not.toBeNull());
    ui.rerender(<RemotePluginConfiguration {...props} ghost={installed} online={false} />);
    expect(ui.container.querySelector('webview')).toBeNull();
    expect(closePage).toHaveBeenCalledWith(page.id);
    ui.rerender(<RemotePluginConfiguration {...props} ghost={installed} />);
    await waitFor(() => expect(ui.container.querySelector('webview')).not.toBeNull());
    expect(openPage).toHaveBeenCalledTimes(2);
    expect(invoke).not.toHaveBeenCalled();
  });
  it.each([false, true])('refreshes only the failed page with model controls=%s', async (models) => {
    vi.useFakeTimers();
    const installed = ghost(models ? { text: ['oneshot'] } : undefined);
    installed.manifest.settingsHtml = 'custom/settings.html';
    invoke.mockRejectedValue(new Error('TIMEOUT'));
    openPage.mockRejectedValue(new Error('TIMEOUT'));
    const ui = render(<RemotePluginConfiguration {...props} ghost={installed} />);
    const advance = (ms: number) =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(ms);
      });
    for (const delay of [0, 1000, 3000, 10000]) await advance(delay);
    expect(openPage).toHaveBeenCalledTimes(4);
    expect(ui.container.querySelector('webview')).toBeNull();
    const refresh = screen.getByRole('button', {
      name: 'settings.ghosts.remote.refreshConfiguration',
    });
    expect(invoke).toHaveBeenCalledTimes(models ? 1 : 0);
    if (!models) expect(screen.getAllByRole('button')).toHaveLength(1);
    openPage.mockResolvedValue(page);
    fireEvent.click(refresh);
    await advance(0);
    expect(openPage).toHaveBeenCalledTimes(5);
    expect(openPage).toHaveBeenLastCalledWith(expect.objectContaining({ deviceId: 'target-b' }));
    expect(ui.container.querySelector('webview')?.getAttribute('partition')).toBe(page.partition);
    expect(invoke).toHaveBeenCalledTimes(models ? 1 : 0);
    if (models) {
      expect(screen.getByText('settings.ghosts.detail.errandPrefs.title')).toBeTruthy();
      expect(screen.getByRole('button', { name: 'settings.ghosts.remote.retry' })).toBeTruthy();
    } else {
      expect(screen.queryByText('settings.ghosts.remote.configurationReadFailed')).toBeNull();
    }
  });
  it('retries just the failed sidebar preference without replacing an open page', async () => {
    const installed = ghost();
    installed.manifest.settingsHtml = 'custom/settings.html';
    installed.manifest.mainView = { html: 'index.html', title: 'Example' };
    invoke.mockRejectedValueOnce(new Error('TIMEOUT')).mockResolvedValue({
      revision: 'a'.repeat(64),
      sidebarVisible: true,
    });
    const ui = render(<RemotePluginConfiguration {...props} ghost={installed} />);
    const retry = await screen.findByRole('button', { name: 'settings.ghosts.remote.retry' });
    expect(screen.getByText('settings.ghosts.detail.sidebarEntryTitle')).toBeTruthy();
    const webview = ui.container.querySelector('webview');
    expect(webview).not.toBeNull();
    fireEvent.click(retry);
    await screen.findByRole('switch', { name: 'settings.ghosts.detail.showInSidebar' });
    expect(invoke.mock.calls.map((call) => call[1])).toEqual(['preferences', 'preferences']);
    expect(ui.container.querySelector('webview')).toBe(webview);
    expect(openPage).toHaveBeenCalledTimes(1);
    expect(closePage).not.toHaveBeenCalled();
  });
  it('does not offer an empty Configure flow for plugins without configuration', async () => {
    render(<RemotePluginConfiguration {...props} ghost={ghost()} />);
    await waitFor(() =>
      expect(screen.queryByText('settings.ghosts.remote.configurationLoading')).toBeNull(),
    );
    expect(screen.queryByText('settings.ghosts.detail.configurationTitle')).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });
  it('uses target task preferences and patches them without a controller working directory', async () => {
    const installed = ghost();
    installed.manifest.agent = { tasks: true };
    const value = {
      revision: 'a'.repeat(64),
      tasks: {
        revision: 'tasks',
        config: {},
        permissionModes: ['ask'],
        defaultPermissionMode: 'ask',
      },
    };
    invoke.mockResolvedValue(value);
    render(<RemotePluginConfiguration {...props} ghost={installed} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Task preferences target-b' }));
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith(
        'target-b',
        'preferences-set',
        expect.objectContaining({ kind: 'tasks', patch: { model: null, permissionMode: 'ask' } }),
        'physical-plugin',
      ),
    );
    expect(JSON.stringify(invoke.mock.calls)).not.toContain('workingDir');
    expect(local).not.toHaveBeenCalled();
  });
  it('discards old instance reads and disables writes offline', async () => {
    let resolve!: (value: RemotePluginPreferenceSnapshot) => void;
    invoke.mockReturnValueOnce(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const old = ghost({ text: ['oneshot'] });
    const ui = render(<RemotePluginConfiguration {...props} ghost={old} />);
    const next = ghost();
    next.instanceKey = 'new-instance';
    ui.rerender(<RemotePluginConfiguration {...props} ghost={next} />);
    await act(async () => resolve(preferences()));
    expect(screen.queryByRole('button', { name: 'Target model' })).toBeNull();
    invoke.mockResolvedValue(preferences());
    ui.rerender(<RemotePluginConfiguration {...props} ghost={old} />);
    const change = await screen.findByRole('button', { name: 'Target model' });
    ui.rerender(<RemotePluginConfiguration {...props} ghost={old} online={false} />);
    fireEvent.click(change);
    expect(invoke.mock.calls.some((call) => call[1] === 'preferences-set')).toBe(false);
  });
  it('shows the real old-Host capability limit instead of substituting a generic form', async () => {
    const installed = ghost({ text: ['oneshot'] });
    installed.manifest.settingsHtml = 'settings.html';
    render(
      <RemotePluginConfiguration
        {...props}
        hostPreferences={false}
        settingsPage={false}
        ghost={installed}
      />,
    );
    expect(await screen.findByText('settings.ghosts.remote.settingsPageUnavailable')).toBeTruthy();
    expect(openPage).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'settings.ghosts.remote.configure' })).toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });
});
