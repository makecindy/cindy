import { describe, expect, it, vi } from 'vitest';

import {
  createLinuxQuotaPanelLifecycle,
  createLinuxTrayController,
  createLinuxTrayHostRecovery,
} from '../linuxTrayLifecycle';

function harness() {
  let destroyed = false;
  const tray = {
    isDestroyed: () => destroyed,
    destroy: vi.fn(() => {
      destroyed = true;
    }),
    setContextMenu: vi.fn(),
    setToolTip: vi.fn(),
    on: vi.fn<(event: 'click', listener: () => void) => void>(),
  };
  const deps = {
    createTray: vi.fn(() => tray),
    buildMenu: vi.fn(() => ({ label: 'Show Cindy' })),
    tooltip: 'Cindy',
    showWindow: vi.fn(),
    onError: vi.fn(),
  };
  return { tray, deps, controller: createLinuxTrayController(deps) };
}

describe('Linux tray lifetime', () => {
  it('publishes a native menu and restores the window on activation', () => {
    const { tray, deps, controller } = harness();
    expect(controller.ensure()).toBe(true);
    expect(controller.ensure()).toBe(true);
    expect(deps.createTray).toHaveBeenCalledOnce();
    expect(tray.setContextMenu).toHaveBeenCalledWith({ label: 'Show Cindy' });
    const [event, activate] = tray.on.mock.calls[0];
    expect(event).toBe('click');
    activate();
    expect(deps.showWindow).toHaveBeenCalledOnce();
  });

  it('republishes localized menus without recreating the icon', () => {
    const { tray, deps, controller } = harness();
    controller.ensure();
    deps.buildMenu.mockReturnValue({ label: '显示 Cindy' });
    controller.refreshMenu();
    expect(tray.setContextMenu).toHaveBeenLastCalledWith({ label: '显示 Cindy' });
    expect(deps.createTray).toHaveBeenCalledOnce();
  });

  it('labels the icon so panel hover text is not the internal tray id', () => {
    const { tray, controller } = harness();
    controller.ensure();
    expect(tray.setToolTip).toHaveBeenCalledWith('Cindy');
  });

  it('does not create a tray on language changes before startup or after disposal', () => {
    const { tray, deps, controller } = harness();
    controller.refreshMenu();
    expect(deps.createTray).not.toHaveBeenCalled();
    controller.ensure();
    controller.dispose();
    controller.dispose();
    controller.refreshMenu();
    expect(tray.destroy).toHaveBeenCalledOnce();
    expect(tray.setContextMenu).toHaveBeenCalledOnce();
  });

  it('cleans up a partially initialized icon and reports setup failure', () => {
    const { tray, deps, controller } = harness();
    const error = new Error('menu unavailable');
    tray.setContextMenu.mockImplementation(() => {
      throw error;
    });
    expect(controller.ensure()).toBe(false);
    expect(tray.destroy).toHaveBeenCalledOnce();
    expect(deps.onError).toHaveBeenCalledWith(error);
  });

  it('does not throw if the desktop cannot create a tray', () => {
    const { deps, controller } = harness();
    deps.createTray.mockImplementation(() => {
      throw new Error('no tray');
    });
    expect(controller.ensure()).toBe(false);
    expect(deps.onError).toHaveBeenCalledOnce();
  });

  it('reports refresh failure while preserving the existing icon', () => {
    const { tray, deps, controller } = harness();
    controller.ensure();
    deps.buildMenu.mockImplementation(() => {
      throw new Error('menu failure');
    });
    controller.refreshMenu();
    expect(deps.onError).toHaveBeenCalledOnce();
    expect(tray.destroy).not.toHaveBeenCalled();
  });

  it('refuses to create a ghost tray without StatusNotifierWatcher and routes click to custom handler when provided', () => {
    let hostPresent = false;
    const onClick = vi.fn();
    const { tray, deps } = harness();
    const controller = createLinuxTrayController({
      ...deps,
      hasTrayHost: () => hostPresent,
      onClick,
    });

    expect(controller.ensure()).toBe(false);
    expect(controller.isActive()).toBe(false);
    expect(deps.createTray).not.toHaveBeenCalled();
    expect(deps.onError).not.toHaveBeenCalled();

    hostPresent = true;
    expect(controller.ensure()).toBe(true);
    expect(controller.isActive()).toBe(true);
    const [, activate] = tray.on.mock.calls[0];
    activate();
    expect(onClick).toHaveBeenCalledOnce();
    expect(deps.showWindow).not.toHaveBeenCalled();

    hostPresent = false;
    expect(controller.ensure()).toBe(false);
    expect(controller.isActive()).toBe(false);
    expect(tray.destroy).toHaveBeenCalledOnce();
  });
});

describe('Linux quota panel lifecycle', () => {
  function panelHarness() {
    let trayActive = false;
    let snwAvailable = false;
    let mainWindowLive = true;
    let quitting = false;
    const panels: Array<{
      prewarm: ReturnType<typeof vi.fn>;
      destroyWindow: ReturnType<typeof vi.fn>;
      dispose: ReturnType<typeof vi.fn>;
    }> = [];
    const onPanelCreated = vi.fn();
    const lifecycle = createLinuxQuotaPanelLifecycle({
      isSupported: () => true,
      isQuitting: () => quitting,
      isTrayActive: () => trayActive,
      hasStatusNotifierHost: () => snwAvailable,
      hasLiveMainWindow: () => mainWindowLive,
      createPanel: () => {
        const panel = {
          prewarm: vi.fn(),
          destroyWindow: vi.fn(),
          dispose: vi.fn(),
        };
        panels.push(panel);
        return panel;
      },
      onPanelCreated,
    });
    return {
      lifecycle,
      panels,
      onPanelCreated,
      setTrayActive: (v: boolean) => {
        trayActive = v;
      },
      setSnwAvailable: (v: boolean) => {
        snwAvailable = v;
      },
      setMainWindowLive: (v: boolean) => {
        mainWindowLive = v;
      },
      setQuitting: (v: boolean) => {
        quitting = v;
      },
    };
  }

  it('defers prewarm during startup until main window prewarm fires, then prewarms immediately on late creation', () => {
    const early = panelHarness();
    early.setTrayActive(true);
    early.setSnwAvailable(true);

    const earlyPanel = early.lifecycle.ensure();
    expect(earlyPanel).not.toBeNull();
    expect(early.onPanelCreated).toHaveBeenCalledOnce();
    expect(earlyPanel?.prewarm).not.toHaveBeenCalled();

    early.lifecycle.markMainWindowPrewarmReady();
    expect(earlyPanel?.prewarm).toHaveBeenCalledOnce();

    const late = panelHarness();
    late.lifecycle.markMainWindowPrewarmReady();
    expect(late.lifecycle.get()).toBeNull();

    late.setTrayActive(true);
    late.setSnwAvailable(true);
    const latePanel = late.lifecycle.ensure();
    expect(latePanel).not.toBeNull();
    expect(late.onPanelCreated).toHaveBeenCalledOnce();
    expect(latePanel?.prewarm).toHaveBeenCalledOnce();

    expect(late.lifecycle.ensure()).toBe(latePanel);
    expect(latePanel?.prewarm).toHaveBeenCalledOnce();

    late.setMainWindowLive(false);
    late.lifecycle.onMainWindowClosed();
    expect(latePanel?.destroyWindow).toHaveBeenCalledOnce();

    late.setMainWindowLive(true);
    late.lifecycle.markMainWindowPrewarmReady();
    expect(latePanel?.prewarm).toHaveBeenCalledTimes(2);
  });
});

describe('Linux tray host recovery', () => {
  it('creates the tray and quota card once a late tray host appears, and stops probing after', async () => {
    let host: 'available' | 'absent' | 'unknown' = 'absent';
    const { deps } = harness();
    const tray = createLinuxTrayController({ ...deps, hasTrayHost: () => host !== 'absent' });
    let panel = false;
    const probe = vi.fn(async () => host);
    const recovery = createLinuxTrayHostRecovery({
      isSupported: () => true,
      isQuitting: () => false,
      isTrayActive: () => tray.isActive(),
      hasQuotaPanel: () => panel,
      probe,
      ensureTray: () => tray.ensure(),
      ensureQuotaPanel: () => {
        panel = host === 'available';
      },
    });

    await recovery.refresh();
    expect(tray.isActive()).toBe(false);
    expect(deps.createTray).not.toHaveBeenCalled();

    host = 'available';
    await recovery.refresh();
    expect(tray.isActive()).toBe(true);
    expect(panel).toBe(true);

    await recovery.refresh();
    expect(probe).toHaveBeenCalledTimes(2);
    expect(deps.createTray).toHaveBeenCalledOnce();
  });
});
