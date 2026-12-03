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

  // 依据：B6 要求无 StatusNotifierWatcher 宿主时不创建不可见托盘图标，有宿主时点击可路由到额度概览。
  // 覆盖缺口：已有测试未覆盖 hasTrayHost 门控与自定义点击回调。最小失败输入：hasTrayHost 返回 false 或提供 onClick。
  // tier: unit。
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

    // If the tray host disappears later, ensure() disposes the stale tray and fails closed.
    hostPresent = false;
    expect(controller.ensure()).toBe(false);
    expect(controller.isActive()).toBe(false);
    expect(tray.destroy).toHaveBeenCalledOnce();
  });
});

// 依据：评审 #14381 (PRRT_kwDOTgdRUs696cTF) 指出托盘宿主晚于 Cindy 启动、经设置 IPC 迟创建 Linux 额度面板时，
// 主窗口一次性 prewarm 定时器已触发，必须补调 prewarm() 以启动 QuotaPanelController 与隐藏预热窗口。
// 覆盖缺口：此前无 Linux 额度面板生命周期管理与迟创建预热测试。
// 最小失败输入：先 markMainWindowPrewarmReady() 再 ensure() 创建面板，验证 prewarm() 立刻被调用。
// tier: unit。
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

    // Late creation: tray host appears after main window prewarm already ran.
    const late = panelHarness();
    late.lifecycle.markMainWindowPrewarmReady();
    expect(late.lifecycle.get()).toBeNull();

    late.setTrayActive(true);
    late.setSnwAvailable(true);
    const latePanel = late.lifecycle.ensure();
    expect(latePanel).not.toBeNull();
    expect(late.onPanelCreated).toHaveBeenCalledOnce();
    expect(latePanel?.prewarm).toHaveBeenCalledOnce();

    // Repeated ensure() reuses the panel without calling prewarm again.
    expect(late.lifecycle.ensure()).toBe(latePanel);
    expect(latePanel?.prewarm).toHaveBeenCalledOnce();

    // Closing the main window clears prewarm readiness and destroys the hidden panel window.
    late.setMainWindowLive(false);
    late.lifecycle.onMainWindowClosed();
    expect(latePanel?.destroyWindow).toHaveBeenCalledOnce();

    // After main window recreates and marks prewarm ready again, the panel prewarms once more.
    late.setMainWindowLive(true);
    late.lifecycle.markMainWindowPrewarmReady();
    expect(latePanel?.prewarm).toHaveBeenCalledTimes(2);
  });
});

// Review (#14381): on Wayland, a StatusNotifierWatcher host (Waybar, AppIndicator extension)
// that starts after Cindy left the tray and quota card missing until a restart.
// Production entry: createLinuxTrayHostRecovery wired to the real Linux tray controller.
// Minimal failing input: startup probe "absent", later refresh (window focus) probe "available".
// Tier: unit.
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
