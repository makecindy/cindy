import { afterEach, describe, expect, it, vi } from 'vitest';

describe('renderer app shortcut capability', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('uses the X11 capability returned by main', async () => {
    vi.stubGlobal('window', {
      electronAPI: {
        platform: 'linux',
        appShortcuts: {
          getState: () => ({ platform: 'linux', linuxX11: true, overrides: {} }),
          onChanged: vi.fn(),
        },
      },
    });
    // reset-modules: the store reads the main snapshot once on first use; each case needs that first use.
    vi.resetModules();
    const store = await import('./appShortcutStore');
    expect(store.getAppShortcutLinuxX11()).toBe(true);
    expect(store.getAppShortcutCombos('region-screenshot')).toHaveLength(1);
  });

  it('keeps the Linux shortcut unavailable if the IPC snapshot fails', async () => {
    vi.stubGlobal('window', {
      electronAPI: {
        platform: 'linux',
        appShortcuts: {
          getState: () => { throw new Error('IPC unavailable'); },
          onChanged: vi.fn(),
        },
      },
    });
    // reset-modules: the store reads the main snapshot once on first use; each case needs that first use.
    vi.resetModules();
    const store = await import('./appShortcutStore');
    expect(store.getAppShortcutPlatform()).toBe('linux');
    expect(store.getAppShortcutLinuxX11()).toBe(false);
    expect(store.getAppShortcutCombos('region-screenshot')).toEqual([]);
  });

  // 依据：大项 B v2 — appShortcutStore 需同步初始化并热更新 Wayland GlobalShortcuts portal 状态，
  // 供设置页与设置搜索在启动探测完成后实时切换。
  // 覆盖缺口：已有 appShortcutStore.test.ts 只覆盖 linuxX11 能力位。
  // 最小失败输入：getState 返回 waylandGlobalShortcuts，onChanged 推送 portalAvailable=true。
  // tier: unit。
  it('tracks and updates Wayland GlobalShortcuts portal status from main IPC', async () => {
    const holder: { onChanged?: (payload: Record<string, unknown>) => void } = {};
    vi.stubGlobal('window', {
      electronAPI: {
        platform: 'linux',
        appShortcuts: {
          getState: () => ({
            platform: 'linux',
            linuxX11: false,
            overrides: {},
            waylandGlobalShortcuts: { isWayland: true, portalAvailable: false, triggers: {} },
          }),
          onChanged: (cb: (payload: Record<string, unknown>) => void) => {
            holder.onChanged = cb;
            return () => {};
          },
        },
      },
    });
    // reset-modules: the store reads the main snapshot once on first use; each case needs that first use.
    vi.resetModules();
    const store = await import('./appShortcutStore');
    expect(store.getWaylandGlobalShortcutsStatus()).toEqual({
      isWayland: true,
      portalAvailable: false,
      triggers: {},
    });
    const listener = vi.fn();
    store.subscribeAppShortcuts(listener);
    holder.onChanged?.({
      overrides: {},
      globalFailures: [],
      waylandGlobalShortcuts: {
        isWayland: true,
        portalAvailable: true,
        triggers: { 'region-screenshot': 'Alt+Shift+A', 'voice-input': 'Alt+Space' },
      },
    });
    expect(listener).toHaveBeenCalledOnce();
    expect(store.getWaylandGlobalShortcutsStatus()).toEqual({
      isWayland: true,
      portalAvailable: true,
      triggers: { 'voice-input': 'Alt+Space' },
    });
  });
});
