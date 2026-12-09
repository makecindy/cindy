import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { it, vi } from 'vitest';
import { runEmbeddedMemberLoopback } from './embeddedMemberLoopback.js';

const profile = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({
  app: { getPath: () => profile.dir, getAppPath: () => profile.dir, getVersion: () => 'test' },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() }, nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  powerSaveBlocker: { start: () => 0, stop: () => {}, isStarted: () => false },
}));
vi.mock('../../local-network/index.js', () => ({
  noteLocalNetworkControlEnabled: vi.fn(), noteLocalNetworkRelayOnlyPeers: vi.fn(), onLocalNetworkGranted: () => () => {},
}));
vi.mock('../../logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn() }) }));

it.each(['commit', 'external', 'clicks'] as const)('orders embedded member authority %s', async scenario => {
  profile.dir = mkdtempSync(path.join(tmpdir(), 'member-settings-'));
  try {
    const settings = await import('../settings-store.desktop.js');
    const { revokeController, setRemoteControlEnabled } = await import('../index.js');
    await settings.writeDeviceLinkSetting('remoteControlEnabled', true);
    await runEmbeddedMemberLoopback(scenario, { settingsPath: profile.dir,
      toggle: setRemoteControlEnabled, revoke: () => revokeController('controller'),
      read: () => settings.readDeviceLinkSettings(true).remoteControlEnabled,
      observe: fn => settings.onDeviceLinkSettingChanged(key => { if (key === 'remoteControlEnabled') fn(); }),
    });
  } finally { rmSync(profile.dir, { recursive: true, force: true }); }
}, 30000);
