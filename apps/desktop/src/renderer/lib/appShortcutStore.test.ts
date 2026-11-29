import { afterEach, describe, expect, it, vi } from 'vitest';

describe('renderer app shortcut capability', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.resetModules();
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
    const store = await import('./appShortcutStore');
    expect(store.getAppShortcutPlatform()).toBe('linux');
    expect(store.getAppShortcutLinuxX11()).toBe(false);
    expect(store.getAppShortcutCombos('region-screenshot')).toEqual([]);
  });
});
