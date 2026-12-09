import Database from 'better-sqlite3';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import { setCurrentDbClient, clearCurrentDbClient } from '../../localDb/client/current.js';
import { captureMemberWrite, assertMemberFence } from '../memberWriteFence.js';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { runEmbeddedMemberLoopback } from './embeddedMemberLoopback.js';

const profile = vi.hoisted(() => ({ dir: '', prompt: vi.fn() }));
vi.mock('electron', () => ({
  app: { getPath: () => profile.dir, getAppPath: () => profile.dir, getVersion: () => 'test' },
  dialog: { showMessageBox: profile.prompt },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() }, nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  powerSaveBlocker: { start: () => 0, stop: () => {}, isStarted: () => false },
}));
vi.mock('../../local-network/index.js', () => ({
  noteLocalNetworkControlEnabled: vi.fn(), noteLocalNetworkRelayOnlyPeers: vi.fn(), onLocalNetworkGranted: () => () => {},
}));
vi.mock('../../logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn() }) }));

it.each(['commit', 'external', 'clicks', 'bridge-revoke'] as const)('orders embedded member authority %s', async scenario => {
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

it.each(['busy', 'reopen', 'publish', 'account-global', 'account-peer', 'budget', 'read-error', 'remote-desktop', 'remote-consent'])('projects member authority %s', async scenario => {
  profile.dir = mkdtempSync(path.join(tmpdir(), 'member-projection-'));
  const settings = await import('../settings-store.desktop.js');
  const { setRemoteControlEnabled, revokeController, restoreController } = await import('../index.js');
  const databases = ['a','b'].map(id => new Database(path.join(profile.dir, id), { timeout: 0 }));
  const clients = databases.map(db => {
    db.pragma('journal_mode=WAL');
    db.exec('CREATE TABLE migration_meta(key TEXT PRIMARY KEY, value TEXT); CREATE TABLE writes(id INTEGER)');
    return createDbClientForHandle({ db, drizzle: {} as never });
  });
  const [a] = databases, locker = new Database(a.name);
  const select = (n: number) => setCurrentDbClient(clients[n], String(n));
  const capture = () => captureMemberWrite('phone', () => {}, settings.readDeviceLinkSettings);
  const write = (access: ReturnType<typeof capture>) => a.transaction(() => {
    assertMemberFence(a, access.fence!);
    a.prepare('INSERT INTO writes VALUES (1)').run();
  }).immediate();
  let closing: Promise<void> | undefined, opening: Promise<void | 'pending'> | undefined;
  try {
    select(0);
    await setRemoteControlEnabled(true);
    const old = capture();
    old();
    const consent = scenario === 'remote-consent', native = consent || scenario === 'remote-desktop';
    if (native || scenario === 'budget' || scenario === 'read-error') {
      const device = await import('../index.js');
      if (consent) await setRemoteControlEnabled(false);
      let retry!: (choice: { response: number }) => void;
      profile.prompt.mockImplementation(() => new Promise(resolve => { retry = resolve; }));
      vi.useFakeTimers({ toFake: ['setTimeout', 'Date'] });
      locker.exec('BEGIN IMMEDIATE');
      let receipt: unknown = 'waiting';
      const attempts = vi.spyOn(clients[0] as Required<typeof clients[0]>, 'withMemberDatabase');
      const request = consent ? device.enableFromRemoteConsent(() => {}) : scenario === 'remote-desktop'
        ? device.revokeFromRemoteDesktop('phone') : revokeController('phone');
      closing = request.then(value => { receipt = value; });
      await vi.waitFor(() => expect(attempts).toHaveBeenCalled());
      const saved = settings.readDeviceLinkSettings(true);
      if (consent) expect(saved.remoteControlEnabled).toBe(true);
      else expect(saved.revokedControllers).toContain('phone');
      const stat = fs.statSync;
      if (scenario === 'read-error') {
        vi.spyOn(fs, 'statSync').mockImplementation((...args: Parameters<typeof stat>) => {
          if (String(args[0]).endsWith('device-link-settings.json')) throw Object.assign(new Error('I/O error'), { code: 'EIO' });
          return Reflect.apply(stat, fs, args);
        });
        locker.exec('COMMIT');
      }
      await vi.advanceTimersByTimeAsync(3200);
      expect(a.prepare("SELECT value FROM migration_meta WHERE key='orca-member:remote-control'").pluck().get()).toBe(consent ? 'deny:2' : 'allow:1');
      expect(a.prepare("SELECT value FROM migration_meta WHERE key='orca-member:controller:phone'").pluck().get()).toBeUndefined();
      expect(receipt).toBe(scenario === 'remote-desktop' ? undefined : 'pending');
      expect(attempts.mock.calls.length).toBeLessThanOrEqual(16);
      if (scenario === 'read-error') vi.restoreAllMocks();
      if (locker.inTransaction) locker.exec('COMMIT');
      const file = path.join(profile.dir, 'device-link-settings.json');
      const original = fs.readFileSync(file);
      if (native) {
        const { t } = await import('../../i18n.desktop.js');
        expect(profile.prompt).toHaveBeenCalledWith(expect.objectContaining({ message: t('settings.remoteControl.toast.databasePending') }));
        retry({ response: 0 });
        await vi.waitFor(() => expect(a.prepare("SELECT value FROM migration_meta WHERE key=?").pluck().get(
          consent ? 'orca-member:remote-control' : 'orca-member:controller:phone')).toBe(consent ? 'allow:3' : 'deny:1'));
      } else expect(await device.confirmMemberSettings()).toBeUndefined();
      expect(fs.readFileSync(file)).toEqual(original);
      if (!consent) expect(a.prepare("SELECT value FROM migration_meta WHERE key='orca-member:controller:phone'").pluck().get()).toBe('deny:1');
      return;
    }
    if (scenario === 'publish') {
      const original = fs.renameSync;
      vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
        if (String(to).endsWith('device-link-settings.json')) throw new Error('publish failed');
        original(from, to);
      });
      await expect(revokeController('phone')).rejects.toThrow('publish failed');
      expect(settings.readDeviceLinkSettings(true).revokedControllers).toEqual([]);
      old();
      write(old);
      return;
    }
    if (scenario.startsWith('account')) {
      const peer = scenario === 'account-peer';
      await (peer ? revokeController('phone') : setRemoteControlEnabled(false));
      select(1);
      await (peer ? restoreController('phone') : setRemoteControlEnabled(true));
      select(0);
    } else {
      locker.exec('BEGIN IMMEDIATE');
      let complete = false;
      closing = setRemoteControlEnabled(false).then(() => { complete = true; });
      void closing.catch(() => {});
      await vi.waitFor(() => expect(settings.readDeviceLinkSettings(true).remoteControlEnabled).toBe(false));
      expect(() => capture()()).toThrow();
      expect(complete).toBe(false);
      if (scenario === 'reopen') {
        opening = setRemoteControlEnabled(true);
        await vi.waitFor(() => expect(settings.readDeviceLinkSettings(true).remoteControlEnabled).toBe(true));
        expect(() => capture()()).toThrow();
      }
      locker.exec('COMMIT');
      await closing;
      if (opening) await opening;
      else await setRemoteControlEnabled(true);
    }
    const fresh = capture();
    fresh();
    expect(() => write(old)).toThrow();
    expect(a.prepare('SELECT count(*) FROM writes').pluck().get()).toBe(0);
    write(fresh);
  } finally {
    if (locker.inTransaction) locker.exec('ROLLBACK');
    vi.restoreAllMocks();
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(1000);
    vi.useRealTimers();
    await Promise.allSettled([closing, opening]);
    clearCurrentDbClient(); vi.restoreAllMocks(); locker.close();
    for (const db of databases) db.close();
    rmSync(profile.dir, { recursive: true, force: true });
  }
}, 20000);
