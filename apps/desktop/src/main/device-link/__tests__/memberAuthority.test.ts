import Database from 'better-sqlite3';
import { createDbClientForHandle } from '../../localDb/client/createDbClientForHandle.js';
import { setCurrentDbClient, clearCurrentDbClient } from '../../localDb/client/current.js';
import type { DeviceLinkSettings } from '../settings-store.js';
import {
  captureMemberPolicy,
  captureMemberWrite,
  assertMemberFence,
  MemberPolicyPending,
} from '../memberWriteFence.js';
import { globalKey, peerPrefix } from '../../localDb/orcaMemberFence.js';
import fs, { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import { runEmbeddedMemberLoopback } from './embeddedMemberLoopback.js';

const profile = vi.hoisted(() => ({ dir: '', prompt: vi.fn(), lanControlOn: vi.fn(), lanControlOff: vi.fn() }));
vi.mock('electron', () => ({
  app: { getPath: () => profile.dir, getAppPath: () => profile.dir, getVersion: () => 'test' },
  dialog: { showErrorBox: profile.prompt },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: vi.fn() }, nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
  powerSaveBlocker: { start: () => 0, stop: () => {}, isStarted: () => false },
}));
vi.mock('../../local-network/index.js', () => ({
  noteLocalNetworkControlEnabled: profile.lanControlOn, noteLocalNetworkControlDisabled: profile.lanControlOff,
  noteLocalNetworkRelayOnlyPeers: vi.fn(), onLocalNetworkGranted: () => () => {},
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

it.each(['busy', 'reopen', 'publish', 'account-global', 'account-peer', 'budget', 'read-error', 'clock-back', 'malformed', 'retire', 'retry-switch', 'retry-close', 'retry-newer', 'remote-desktop', 'remote-consent'])('projects member authority %s', async scenario => {
  profile.dir = mkdtempSync(path.join(tmpdir(), 'member-projection-'));
  const settings = await import('../settings-store.desktop.js');
  const device = await import('../index.js');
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
  let closing: Promise<void> | undefined, opening: Promise<void | string> | undefined;
  try {
    select(0);
    await device.setRemoteControlEnabled(true);
    const old = capture();
    old();
    const consent = scenario === 'remote-consent', native = consent || scenario === 'remote-desktop';
    if (native || !['busy', 'reopen', 'publish', 'account-global', 'account-peer'].includes(scenario)) {
      if (consent) await device.setRemoteControlEnabled(false);
      vi.useFakeTimers({ toFake: ['setTimeout', 'Date', 'performance'] });
      locker.exec('BEGIN IMMEDIATE');
      let receipt: unknown = 'waiting';
      const attempts = vi.spyOn(clients[0] as Required<typeof clients[0]>, 'withMemberDatabase');
      const request = consent ? device.enableFromRemoteConsent(() => {}) : scenario === 'remote-desktop'
        ? device.revokeFromRemoteDesktop('phone') : device.revokeController('phone');
      closing = request.then(value => { receipt = value; }, error => { receipt = error; });
      await vi.waitFor(() => expect(attempts).toHaveBeenCalled());
      const saved = settings.readDeviceLinkSettings(true);
      if (consent) expect(saved.remoteControlEnabled).toBe(true);
      else expect(saved.revokedControllers).toContain('phone');
      const file = path.join(profile.dir, 'device-link-settings.json');
      const original = fs.readFileSync(file);
      if (scenario === 'clock-back') vi.setSystemTime(Date.now() - 60_000);
      if (scenario === 'malformed')
        fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(original.toString()), remoteControlEnabled: 'true' }));
      if (scenario === 'retire') select(1);
      const stat = fs.statSync;
      if (scenario === 'read-error') {
        vi.spyOn(fs, 'statSync').mockImplementation((...args: Parameters<typeof stat>) => {
          if (String(args[0]).endsWith('device-link-settings.json')) throw Object.assign(new Error('I/O error'), { code: 'EIO' });
          return Reflect.apply(stat, fs, args);
        });
      }
      if (['malformed', 'retire', 'read-error'].includes(scenario)) locker.exec('COMMIT');
      await vi.advanceTimersByTimeAsync(3200);
      expect(a.prepare("SELECT value FROM migration_meta WHERE key='orca-member:remote-control'").pluck().get()).toBe(consent ? 'deny:2' : 'allow:1');
      expect(a.prepare("SELECT value FROM migration_meta WHERE key='orca-member:controller:phone'").pluck().get()).toBeUndefined();
      if (scenario === 'retire') {
        expect(receipt).toBeInstanceOf(Error);
        return;
      }
      if (native) {
        const { t } = await import('../../i18n.desktop.js');
        const message = t('settings.remoteControl.toast.databasePending');
        expect(profile.prompt).toHaveBeenCalledWith('Cindy', message);
        expect(receipt).toEqual(new Error(message));
        expect(settings.readDeviceLinkSettings(true)).toEqual(saved);
        return;
      }
      expect(receipt).toEqual(expect.any(String));
      expect(receipt).not.toBe('waiting');
      expect(attempts.mock.calls.length).toBeLessThanOrEqual(16);
      if (scenario === 'read-error') vi.restoreAllMocks();
      if (locker.inTransaction) locker.exec('COMMIT');
      if (scenario === 'malformed') fs.writeFileSync(file, original);
      if (scenario.startsWith('retry-')) {
        if (scenario === 'retry-switch') select(1);
        else if (scenario === 'retry-close') clearCurrentDbClient();
        else await device.restoreController('phone');
        await expect(async () => device.confirmMemberSettings(receipt as string)).rejects.toThrow();
        expect(databases[1].prepare('SELECT count(*) FROM migration_meta').pluck().get()).toBe(0);
        return;
      }
      expect(await device.confirmMemberSettings(receipt as string)).toBeUndefined();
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
      await expect(device.revokeController('phone')).rejects.toThrow('publish failed');
      expect(settings.readDeviceLinkSettings(true).revokedControllers).toEqual([]);
      old();
      write(old);
      return;
    }
    if (scenario.startsWith('account')) {
      const peer = scenario === 'account-peer';
      await (peer ? device.revokeController('phone') : device.setRemoteControlEnabled(false));
      select(1);
      await (peer ? device.restoreController('phone') : device.setRemoteControlEnabled(true));
      select(0);
    } else {
      locker.exec('BEGIN IMMEDIATE');
      let complete = false;
      closing = device.setRemoteControlEnabled(false).then(() => { complete = true; });
      void closing.catch(() => {});
      await vi.waitFor(() => expect(settings.readDeviceLinkSettings(true).remoteControlEnabled).toBe(false));
      expect(() => capture()()).toThrow();
      expect(complete).toBe(false);
      if (scenario === 'reopen') {
        opening = device.setRemoteControlEnabled(true);
        await vi.waitFor(() => expect(settings.readDeviceLinkSettings(true).remoteControlEnabled).toBe(true));
        expect(() => capture()()).toThrow();
      }
      locker.exec('COMMIT');
      await closing;
      if (opening) await opening;
      else await device.setRemoteControlEnabled(true);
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

it('bumps access generations and tears down controller state when published policy alignment fails', async () => {
  profile.dir = mkdtempSync(path.join(tmpdir(), 'member-align-error-'));
  const settings = await import('../settings-store.desktop.js');
  const device = await import('../index.js');
  const access = await import('../remoteControlAccess.js');
  const dispatch = await import('../dispatch.desktop.js');
  const db = new Database(path.join(profile.dir, 'broken.db'), { timeout: 0 });
  db.pragma('journal_mode=WAL');
  db.exec('CREATE TABLE migration_meta(key TEXT PRIMARY KEY, value TEXT)');
  const client = createDbClientForHandle({ db, drizzle: {} as never });
  const events: Array<unknown> = [];
  const off = access.onRemoteControlAccessChanged(scope => events.push(scope));
  try {
    setCurrentDbClient(client, 'align-error-user');
    await device.setRemoteControlEnabled(true);
    dispatch.attachDaemonInboundBridge({
      isOnline: () => true,
      getConnectionEpoch: () => 1,
      getPeerLinkGeneration: () => 1,
      sendPush: () => {},
    });
    dispatch.noteDaemonInboundLinkAccepted({
      srcDeviceId: 'phone',
      connectionEpoch: 1,
      linkGeneration: 1,
      controllerName: 'phone',
      capabilities: [],
    });
    expect(dispatch.getActiveControllers().map(item => item.deviceId)).toContain('phone');

    db.exec('DROP TABLE migration_meta');

    const deviceGenBeforeRevoke = access.deviceAccessGeneration('phone');
    await expect(device.revokeController('phone')).rejects.toThrow('[MEMBER_POLICY_PUBLISHED]');
    expect(settings.readDeviceLinkSettings(true).revokedControllers).toContain('phone');
    expect(access.deviceAccessGeneration('phone')).toBe(deviceGenBeforeRevoke + 1);
    expect(events).toContainEqual({ deviceId: 'phone' });
    expect(dispatch.getActiveControllers().map(item => item.deviceId)).not.toContain('phone');

    const deviceGenBeforeRestore = access.deviceAccessGeneration('phone');
    await expect(device.restoreController('phone')).rejects.toThrow('[MEMBER_POLICY_PUBLISHED]');
    expect(settings.readDeviceLinkSettings(true).revokedControllers).not.toContain('phone');
    expect(access.deviceAccessGeneration('phone')).toBe(deviceGenBeforeRestore + 1);
    expect(access.isControllerAccessAllowed('phone')).toBe(true);

    const globalGenBeforeToggleOff = access.remoteControlAccessGeneration();
    await expect(device.setRemoteControlEnabled(false)).rejects.toThrow('[MEMBER_POLICY_PUBLISHED]');
    expect(settings.readDeviceLinkSettings(true).remoteControlEnabled).toBe(false);
    expect(access.remoteControlAccessGeneration()).toBe(globalGenBeforeToggleOff + 1);
    expect(events).toContain('all');

    const globalGenBeforePublishError = access.remoteControlAccessGeneration();
    const originalRename = fs.renameSync;
    vi.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('device-link-settings.json')) throw new Error('disk publish failed');
      originalRename(from, to);
    });
    await expect(device.setRemoteControlEnabled(true)).rejects.toThrow('disk publish failed');
    expect(settings.readDeviceLinkSettings(true).remoteControlEnabled).toBe(false);
    expect(access.remoteControlAccessGeneration()).toBe(globalGenBeforePublishError);
  } finally {
    off();
    vi.restoreAllMocks();
    dispatch.attachDaemonInboundBridge(null);
    dispatch.__testing.reset();
    clearCurrentDbClient(client);
    db.close();
    rmSync(profile.dir, { recursive: true, force: true });
  }
}, 20000);

it('serializes overlapping policy saves so a newer revoke never reuses an older alignment', async () => {
  profile.dir = mkdtempSync(path.join(tmpdir(), 'member-overlap-'));
  const dbA = new Database(path.join(profile.dir, 'a.db'), { timeout: 0 });
  const dbB = new Database(path.join(profile.dir, 'b.db'), { timeout: 0 });
  for (const db of [dbA, dbB]) {
    db.pragma('journal_mode=WAL');
    db.exec('CREATE TABLE migration_meta(key TEXT PRIMARY KEY, value TEXT); CREATE TABLE writes(id INTEGER)');
  }
  const clientA = createDbClientForHandle({ db: dbA, drizzle: {} as never });
  const clientB = createDbClientForHandle({ db: dbB, drizzle: {} as never });
  const locker = new Database(dbA.name);
  const peerKey = peerPrefix + 'phone';
  const basePolicy: DeviceLinkSettings = {
    remoteControlEnabled: true,
    remoteDesktopEnabled: false,
    remoteTerminalEnabled: false,
    keepAwake: false,
    revokedControllers: [],
    disabledControlDeviceIds: [],
    wolTrustedProxyDeviceIdsByAccount: {},
    lastKnownDeviceNames: {},
    memberEpochs: { [globalKey]: 1, [peerKey]: 2 },
  };
  let published: DeviceLinkSettings = {
    ...basePolicy,
    revokedControllers: [...basePolicy.revokedControllers],
    memberEpochs: { ...basePolicy.memberEpochs },
  };
  const originalWithMemberDatabase = clientA.withMemberDatabase!.bind(clientA);
  let alignCalls = 0;
  let capturingFence = false;
  let fenceAtAllow2: ReturnType<typeof captureMemberWrite> | undefined;
  let overlappingRevoke: Promise<void> | undefined;
  let injectOverlapOnFirstAlign = true;
  clientA.withMemberDatabase = (<T,>(fn: (db: Database.Database) => T): T => {
    if (!capturingFence) alignCalls += 1;
    const result = originalWithMemberDatabase(fn);
    if (injectOverlapOnFirstAlign && alignCalls === 1) {
      injectOverlapOnFirstAlign = false;
      capturingFence = true;
      try {
        fenceAtAllow2 = captureMemberWrite('phone', () => {}, () => published);
      } finally {
        capturingFence = false;
      }
      published = {
        ...published,
        revokedControllers: ['phone'],
        memberEpochs: { [globalKey]: 1, [peerKey]: 3 },
      };
      const secondPolicy = captureMemberPolicy('revokedControllers', () => published)!;
      overlappingRevoke = secondPolicy({ [globalKey]: 1, [peerKey]: 3 });
    }
    return result;
  }) as typeof clientA.withMemberDatabase;
  try {
    setCurrentDbClient(clientA, 'overlap-a');
    const firstPolicy = captureMemberPolicy('revokedControllers', () => published)!;
    await firstPolicy({ [globalKey]: 1, [peerKey]: 2 });
    expect(overlappingRevoke).toBeDefined();
    await overlappingRevoke;
    expect(alignCalls).toBe(2);
    expect(dbA.prepare("SELECT value FROM migration_meta WHERE key=?").pluck().get(peerKey)).toBe('deny:3');
    expect(() => dbA.transaction(() => {
      assertMemberFence(dbA, fenceAtAllow2!.fence!);
      dbA.prepare('INSERT INTO writes VALUES (1)').run();
    }).immediate()).toThrow('PERMISSION_DENIED');
    expect(dbA.prepare('SELECT count(*) FROM writes').pluck().get()).toBe(0);

    vi.useFakeTimers({ toFake: ['setTimeout', 'Date', 'performance'] });
    locker.exec('BEGIN IMMEDIATE');
    published = {
      ...published,
      revokedControllers: [],
      memberEpochs: { [globalKey]: 1, [peerKey]: 4 },
    };
    const pendingPolicy = captureMemberPolicy('revokedControllers', () => published)!;
    const thirdAlign = pendingPolicy({ [globalKey]: 1, [peerKey]: 4 })!;
    let thirdError: unknown;
    const thirdSettled = thirdAlign.catch(error => { thirdError = error; });
    await vi.advanceTimersByTimeAsync(0);
    expect(alignCalls).toBeGreaterThanOrEqual(3);
    published = {
      ...published,
      revokedControllers: ['phone'],
      memberEpochs: { [globalKey]: 1, [peerKey]: 5 },
    };
    const queuedPolicy = captureMemberPolicy('revokedControllers', () => published)!;
    const fourthAlign = queuedPolicy({ [globalKey]: 1, [peerKey]: 5 });
    await vi.advanceTimersByTimeAsync(3100);
    await thirdSettled;
    expect(thirdError).toBeInstanceOf(MemberPolicyPending);
    locker.exec('COMMIT');
    await vi.advanceTimersByTimeAsync(500);
    await expect(fourthAlign).resolves.toBeUndefined();
    expect(dbA.prepare("SELECT value FROM migration_meta WHERE key=?").pluck().get(peerKey)).toBe('deny:5');

    locker.exec('BEGIN IMMEDIATE');
    published = {
      ...published,
      revokedControllers: [],
      memberEpochs: { [globalKey]: 1, [peerKey]: 6 },
    };
    const switchedFirst = captureMemberPolicy('revokedControllers', () => published)!({ [globalKey]: 1, [peerKey]: 6 });
    published = {
      ...published,
      revokedControllers: ['phone'],
      memberEpochs: { [globalKey]: 1, [peerKey]: 7 },
    };
    const switchedSecond = captureMemberPolicy('revokedControllers', () => published)!({ [globalKey]: 1, [peerKey]: 7 });
    const switchedResults = Promise.allSettled([switchedFirst, switchedSecond]);
    await vi.advanceTimersByTimeAsync(0);
    setCurrentDbClient(clientB, 'overlap-b');
    locker.exec('COMMIT');
    await vi.advanceTimersByTimeAsync(500);
    const settled = await switchedResults;
    expect(settled[0].status).toBe('rejected');
    expect(settled[1].status).toBe('rejected');
    expect(String((settled[0] as PromiseRejectedResult).reason)).toContain('MEMBER_CONFIRMATION_EXPIRED');
    expect(String((settled[1] as PromiseRejectedResult).reason)).toContain('MEMBER_CONFIRMATION_EXPIRED');
    expect(dbB.prepare('SELECT count(*) FROM migration_meta').pluck().get()).toBe(0);
  } finally {
    if (locker.inTransaction) locker.exec('ROLLBACK');
    if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(500);
    vi.useRealTimers();
    clearCurrentDbClient();
    locker.close();
    dbA.close();
    dbB.close();
    rmSync(profile.dir, { recursive: true, force: true });
  }
}, 20000);

it('tells the local network reminder when remote control is switched off', async () => {
  profile.dir = mkdtempSync(path.join(tmpdir(), 'member-lan-'));
  try {
    const { setRemoteControlEnabled } = await import('../index.js');
    profile.lanControlOn.mockClear();
    profile.lanControlOff.mockClear();
    await setRemoteControlEnabled(false);
    expect(profile.lanControlOff).toHaveBeenCalledTimes(1);
    expect(profile.lanControlOn).not.toHaveBeenCalled();
  } finally { rmSync(profile.dir, { recursive: true, force: true }); }
}, 30000);
