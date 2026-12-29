// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OrcaPeerCollabSettingsView } from '@cindy/maker-shared/orca-peer-board-sync';
import { __testing as dataOwnerTesting, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { CollaborationSection } from '../CollaborationSection';
import { collaborationSettings } from '../CollaborationSection.settings-search';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock('@/hooks/useAvailableAgents', () => ({ useModelPickerAgents: () => ['codex'] }));
vi.mock('@/hooks/useModelRouteDevices', () => ({ useModelRouteDevices: () => ({ devices: [] }) }));
vi.mock('../useSettingsPluginEngines', () => ({ useSettingsPluginEngines: () => ({ hasSources: false }) }));
vi.mock('@/components/new-chat/ModelSelector', () => ({
  ModelSelector: () => <button type="button">model-selector</button>,
}));

function installMockApi(options: {
  initialPeerSettings: OrcaPeerCollabSettingsView;
  failPeerSet?: boolean;
}) {
  let peerSettings = { ...options.initialPeerSettings };
  let collabSettings = {
    workerSoftLimit: 6,
    workerHardLimit: 10,
    workerIdleReleaseMinutes: 45,
    isCustomized: true,
  };

  const getSettings = vi.fn(async () => peerSettings);
  const setSettings = vi.fn(async (req: { enabled: boolean }) => {
    if (options.failPeerSet) {
      throw new Error('disk write failed');
    }
    peerSettings = {
      ...peerSettings,
      enabled: req.enabled,
      effectiveEnabled: peerSettings.envMode === 'on' && req.enabled,
      isCustomized: req.enabled,
    };
    return peerSettings;
  });
  const resetCollaborationSettings = vi.fn(async () => {
    collabSettings = {
      workerSoftLimit: 5,
      workerHardLimit: 8,
      workerIdleReleaseMinutes: 30,
      isCustomized: false,
    };
    return collabSettings;
  });

  (window as unknown as { electronAPI: unknown }).electronAPI = {
    orcaPeerCollab: {
      getSettings,
      setSettings,
    },
    localDb: {
      orcaWorkflows: {
        getCollaborationSettings: vi.fn(async () => collabSettings),
        setCollaborationSetting: vi.fn(async () => collabSettings),
        resetCollaborationSettings,
      },
    },
  };

  return { getSettings, setSettings, resetCollaborationSettings };
}

describe('CollaborationSection peer collab setting (5.03 / 5.04)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    cleanup();
  });

  it('hides toggle and settings-search entry when env flag is unset or forced off', async () => {
    const baseSearchCtx = {
      region: 'cn' as const,
      mode: 'local' as const,
      membershipKind: null,
      platform: 'darwin',
    };
    expect(
      collaborationSettings.peerCollab.isVisible?.({
        ...baseSearchCtx,
        orcaPeerCollabAvailable: false,
        managedCloudInstance: false,
      }),
    ).toBe(false);
    expect(
      collaborationSettings.peerCollab.isVisible?.({
        ...baseSearchCtx,
        orcaPeerCollabAvailable: true,
        managedCloudInstance: true,
      }),
    ).toBe(false);
    expect(
      collaborationSettings.peerCollab.isVisible?.({
        ...baseSearchCtx,
        orcaPeerCollabAvailable: true,
        managedCloudInstance: false,
      }),
    ).toBe(true);

    const api = installMockApi({
      initialPeerSettings: {
        envMode: 'unset',
        enabled: false,
        effectiveEnabled: false,
        isCustomized: false,
        defaults: { enabled: false },
      },
    });
    render(<CollaborationSection />);

    await waitFor(() => {
      expect(api.getSettings).toHaveBeenCalledTimes(1);
    });
    expect(screen.queryByRole('switch', { name: 'settings.collaboration.peerCollab' })).toBeNull();
  });

  it('reflects effectiveEnabled when envMode is on on a fresh uncustomized profile', async () => {
    installMockApi({
      initialPeerSettings: {
        envMode: 'on',
        enabled: false,
        effectiveEnabled: true,
        isCustomized: false,
        defaults: { enabled: false },
      },
    });
    render(<CollaborationSection />);

    const toggle = await screen.findByRole('switch', { name: 'settings.collaboration.peerCollab' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
  });

  it('shows toggle default-OFF when env flag is on, persists toggle changes, and resets on restore defaults', async () => {
    const api = installMockApi({
      initialPeerSettings: {
        envMode: 'on',
        enabled: false,
        effectiveEnabled: false,
        isCustomized: false,
        defaults: { enabled: false },
      },
    });
    render(<CollaborationSection />);

    const toggle = await screen.findByRole('switch', { name: 'settings.collaboration.peerCollab' });
    expect(toggle.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(api.setSettings).toHaveBeenCalledWith({ enabled: true });
      expect(toggle.getAttribute('aria-checked')).toBe('true');
    });

    fireEvent.click(screen.getByRole('button', { name: 'settings.defaults.restore' }));
    await waitFor(() => {
      expect(api.resetCollaborationSettings).toHaveBeenCalledTimes(1);
      expect(api.setSettings).toHaveBeenCalledWith({ enabled: false });
      expect(toggle.getAttribute('aria-checked')).toBe('false');
    });
  });

  it('reverts and toasts error on failed setSettings, and keeps numeric reset intact if peer reset fails', async () => {
    const api = installMockApi({
      initialPeerSettings: {
        envMode: 'on',
        enabled: true,
        effectiveEnabled: true,
        isCustomized: true,
        defaults: { enabled: false },
      },
      failPeerSet: true,
    });
    render(<CollaborationSection />);

    const toggle = await screen.findByRole('switch', { name: 'settings.collaboration.peerCollab' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(toggle);
    await waitFor(() => {
      expect(toast.error).toHaveBeenCalledWith('localAgent.saveFailed');
      expect(api.getSettings.mock.calls.length).toBeGreaterThanOrEqual(2);
    });

    fireEvent.click(screen.getByRole('button', { name: 'settings.defaults.restore' }));
    await waitFor(() => {
      expect(api.resetCollaborationSettings).toHaveBeenCalledTimes(1);
      expect(toast.error).toHaveBeenCalledWith('settings.defaults.restoreFailed');
    });
    expect(toast.success).not.toHaveBeenCalled();
    const spinbuttons = screen.getAllByRole('spinbutton') as HTMLInputElement[];
    expect(spinbuttons[0]!.value).toBe('5');
  });

  it('does not deadlock saving or toast saveFailed when window.focus refresh races with setEnabled(false) (B5)', async () => {
    dataOwnerTesting.reset();
    setDataOwnerGeneration('acct-a', 1);
    const onView: OrcaPeerCollabSettingsView = {
      envMode: 'on',
      enabled: true,
      effectiveEnabled: true,
      isCustomized: true,
      defaults: { enabled: false },
    };
    const offView: OrcaPeerCollabSettingsView = {
      envMode: 'on',
      enabled: false,
      effectiveEnabled: false,
      isCustomized: false,
      defaults: { enabled: false },
    };
    let resolveSet!: (v: OrcaPeerCollabSettingsView) => void;
    let resolveFocusRefresh!: (v: OrcaPeerCollabSettingsView) => void;
    const setPromise = new Promise<OrcaPeerCollabSettingsView>((r) => { resolveSet = r; });
    const focusPromise = new Promise<OrcaPeerCollabSettingsView>((r) => { resolveFocusRefresh = r; });

    const getSettings = vi.fn()
      .mockResolvedValueOnce(onView)
      .mockReturnValueOnce(focusPromise);
    const setSettings = vi.fn().mockReturnValueOnce(setPromise);
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      orcaPeerCollab: { getSettings, setSettings },
      localDb: {
        orcaWorkflows: {
          getCollaborationSettings: vi.fn(async () => ({
            workerSoftLimit: 5,
            workerHardLimit: 8,
            workerIdleReleaseMinutes: 30,
            isCustomized: false,
          })),
          setCollaborationSetting: vi.fn(),
          resetCollaborationSettings: vi.fn(),
        },
      },
    };

    render(<CollaborationSection />);
    const toggle = await screen.findByRole('switch', { name: 'settings.collaboration.peerCollab' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');

    fireEvent.click(toggle);
    expect((toggle as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      resolveSet(offView);
      resolveFocusRefresh(onView);
      await Promise.all([setPromise, focusPromise]);
    });

    await waitFor(() => {
      expect((toggle as HTMLButtonElement).disabled).toBe(false);
      expect(toggle.getAttribute('aria-checked')).toBe('false');
    });
    expect(toast.error).not.toHaveBeenCalled();
  });

  it('resets saving and reloads cleanly when switching data owner during in-flight setSettings (B5)', async () => {
    dataOwnerTesting.reset();
    setDataOwnerGeneration('acct-a', 1);
    const onView: OrcaPeerCollabSettingsView = {
      envMode: 'on',
      enabled: true,
      effectiveEnabled: true,
      isCustomized: true,
      defaults: { enabled: false },
    };
    const acctBView: OrcaPeerCollabSettingsView = {
      envMode: 'on',
      enabled: false,
      effectiveEnabled: false,
      isCustomized: false,
      defaults: { enabled: false },
    };
    let resolveStaleSet!: (v: OrcaPeerCollabSettingsView) => void;
    const staleSetPromise = new Promise<OrcaPeerCollabSettingsView>((r) => { resolveStaleSet = r; });
    const getSettings = vi.fn()
      .mockResolvedValueOnce(onView)
      .mockResolvedValueOnce(acctBView);
    const setSettings = vi.fn().mockReturnValueOnce(staleSetPromise);
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      orcaPeerCollab: { getSettings, setSettings },
      localDb: {
        orcaWorkflows: {
          getCollaborationSettings: vi.fn(async () => ({
            workerSoftLimit: 5,
            workerHardLimit: 8,
            workerIdleReleaseMinutes: 30,
            isCustomized: false,
          })),
          setCollaborationSetting: vi.fn(),
          resetCollaborationSettings: vi.fn(),
        },
      },
    };

    render(<CollaborationSection />);
    const toggle = await screen.findByRole('switch', { name: 'settings.collaboration.peerCollab' });
    fireEvent.click(toggle);
    expect((toggle as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      setDataOwnerGeneration('acct-b', 2);
      resolveStaleSet(onView);
      await staleSetPromise;
    });

    await waitFor(() => {
      const nextToggle = screen.getByRole('switch', { name: 'settings.collaboration.peerCollab' }) as HTMLButtonElement;
      expect(nextToggle.disabled).toBe(false);
      expect(nextToggle.getAttribute('aria-checked')).toBe('false');
    });
  });
});
