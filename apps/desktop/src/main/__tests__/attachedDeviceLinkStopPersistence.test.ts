import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { resetAttachedClientDataForTest } from '../attachedClientDataCore.js';
import { createDeviceLinkSettingsStore } from '../device-link/settings-store.js';
import { clearCurrentDbClient } from '../localDb/client/current.js';
import { peerPrefix } from '../localDb/orcaMemberFence.js';
import {
  grantPath,
  readGrantedSettings,
  stopRequestPath,
  type RecoveryGrant,
} from '../../../../remote-daemon/src/credentials/recovery.js';

const electronState = vi.hoisted(() => ({
  paths: {
    userData: '',
    sessionData: '',
    crashDumps: '',
  } as Record<string, string>,
}));

vi.mock('electron', () => ({
  app: {
    getPath: (name: string) => electronState.paths[name] ?? electronState.paths.userData,
    setPath: (name: string, value: string) => {
      electronState.paths[name] = value;
      if (name === 'userData') electronState.paths.sessionData = value;
    },
  },
}));

vi.mock('../logger', () => ({
  createLogger: () => ({ warn: vi.fn(), info: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

vi.mock('../device-link/providerShareAvailabilityPolicy.js', () => ({
  withAvailabilityPolicyMutation: async (_providerId: string | undefined, work: () => Promise<unknown>) => work(),
}));

vi.mock('../remote-daemon-bridge/index.desktop.js', () => ({
  getActiveRemoteDaemonBridge: () => null,
  syncSettingsToRemoteDaemon: vi.fn(),
  revokeRemoteDaemonEdge: vi.fn(),
  ensureAndAttachIndependentRemoteDaemon: vi.fn(),
}));

vi.mock('../../../../remote-daemon/src/service/serviceManager.js', () => ({
  uninstallPlatformService: vi.fn(),
}));

vi.mock('../../../../remote-daemon/src/service/windowsStandby.js', () => ({
  windowsStandbyRemoved: vi.fn(),
  rememberWindowsStandby: vi.fn(),
}));

async function loadDesktopModules() {
  // reset-modules: reload attached client layout and desktop settings store singleton across simulated restarts
  vi.resetModules();
  const [attachedCore, settingsDesktop, standby] = await Promise.all([
    import('../attachedClientDataCore.js'),
    import('../device-link/settings-store.desktop.js'),
    import('../remote-daemon-bridge/standby.js'),
  ]);
  return { attachedCore, settingsDesktop, standby };
}

function createTempProfile(prefix: string) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const appDataDir = path.join(root, 'appData');
  const profileDir = path.join(appDataDir, 'Cindy');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  return { root, appDataDir, profileDir };
}

function setSyntheticElectronUserData(dir: string) {
  electronState.paths.userData = dir;
  electronState.paths.sessionData = dir;
  electronState.paths.crashDumps = path.join(dir, 'Crashpad');
}

describe('attached client device-link stop request persistence', () => {
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    resetAttachedClientDataForTest();
    clearCurrentDbClient();
    setSyntheticElectronUserData('');
  });

  afterEach(() => {
    resetAttachedClientDataForTest();
    clearCurrentDbClient();
    while (cleanups.length > 0) {
      cleanups.pop()?.();
    }
  });

  it('persists consumeDesktopStop to the original service profile across opposing settings and keeps remote desktop disabled after restart', async () => {
    const { root, appDataDir, profileDir } = createTempProfile('attached-dl-stop-');
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

    const { attachedCore, settingsDesktop, standby } = await loadDesktopModules();
    setSyntheticElectronUserData(profileDir);

    const layout = attachedCore.prepareAttachedClientDataDir({
      appDataDir,
      profileDir,
      region: 'global',
      platform: 'darwin',
      sameDirectoryCutover: true,
    })!;
    expect(layout).not.toBeNull();
    attachedCore.applyAttachedClientElectronPaths(
      {
        setPath: (name: string, value: string) => {
          electronState.paths[name] = value;
          if (name === 'userData') electronState.paths.sessionData = value;
        },
      },
      layout,
    );
    expect(electronState.paths.userData).toBe(layout.root);

    const origSettingsFile = path.join(profileDir, 'device-link-settings.json');
    const isoSettingsFile = path.join(layout.root, 'device-link-settings.json');
    fs.writeFileSync(
      origSettingsFile,
      JSON.stringify({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: ['revoked-peer-1'],
      }, null, 2),
    );
    fs.writeFileSync(path.join(profileDir, 'app-session.json'), JSON.stringify({ activeMode: 'cloud' }));

    const isoInitial = JSON.stringify({
      remoteControlEnabled: false,
      remoteDesktopEnabled: true,
      revokedControllers: [],
    }, null, 2);
    fs.writeFileSync(isoSettingsFile, isoInitial);

    const daemonRoot = path.join(profileDir, 'remote-desktop-service');
    const grant: RecoveryGrant = {
      id: randomUUID(),
      scope: 'a'.repeat(64),
      installDir: '/Applications/Cindy.app',
      serviceName: 'cindy',
    };
    fs.mkdirSync(path.dirname(grantPath(daemonRoot)), { recursive: true, mode: 0o700 });
    fs.writeFileSync(grantPath(daemonRoot), JSON.stringify(grant));

    const origStop = stopRequestPath(daemonRoot);
    const isoStop = stopRequestPath(path.join(layout.root, 'remote-desktop-service'));
    fs.writeFileSync(origStop, grant.id);
    fs.mkdirSync(path.dirname(isoStop), { recursive: true, mode: 0o700 });
    fs.writeFileSync(isoStop, 'isolated-decoy');

    expect(readGrantedSettings(daemonRoot, grant)).toBeNull();

    const changedKeys: string[] = [];
    const off = settingsDesktop.onDeviceLinkSettingChanged((key) => changedKeys.push(key));
    const disableDesktop = () => settingsDesktop.writeDeviceLinkSetting('remoteDesktopEnabled', false);
    const serviceProfile = attachedCore.resolveAttachedServiceProfile(electronState.paths.userData);
    expect(serviceProfile).toBe(profileDir);

    await standby.consumeDesktopStop(serviceProfile, disableDesktop);
    off();

    expect(changedKeys).toEqual(['remoteDesktopEnabled']);
    expect(fs.existsSync(origStop)).toBe(false);
    expect(fs.existsSync(isoStop)).toBe(true);
    expect(fs.readFileSync(isoSettingsFile, 'utf8')).toBe(isoInitial);

    const origSaved = JSON.parse(fs.readFileSync(origSettingsFile, 'utf8')) as {
      remoteControlEnabled: boolean;
      remoteDesktopEnabled: boolean;
      revokedControllers: string[];
    };
    expect(origSaved.remoteControlEnabled).toBe(true);
    expect(origSaved.remoteDesktopEnabled).toBe(false);
    expect(origSaved.revokedControllers).toEqual(['revoked-peer-1']);

    const standbyRead = settingsDesktop.readDeviceLinkSettings();
    expect(standbyRead.remoteControlEnabled).toBe(true);
    expect(standbyRead.remoteDesktopEnabled).toBe(false);
    expect(standbyRead.revokedControllers).toEqual(['revoked-peer-1']);

    expect(readGrantedSettings(daemonRoot, grant)).toBeNull();

    attachedCore.resetAttachedClientDataForTest();
    setSyntheticElectronUserData(profileDir);
    const restarted = await loadDesktopModules();
    const restartedRead = restarted.settingsDesktop.readDeviceLinkSettings();
    expect(restartedRead.remoteControlEnabled).toBe(true);
    expect(restartedRead.remoteDesktopEnabled).toBe(false);
    expect(restartedRead.revokedControllers).toEqual(['revoked-peer-1']);
    expect(readGrantedSettings(daemonRoot, grant)).toBeNull();
  });

  it('reads opposing original disabled settings and revokedControllers instead of isolated client root', async () => {
    const { root, appDataDir, profileDir } = createTempProfile('attached-dl-opposing-');
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

    const { attachedCore, settingsDesktop } = await loadDesktopModules();
    setSyntheticElectronUserData(profileDir);
    const layout = attachedCore.prepareAttachedClientDataDir({
      appDataDir,
      profileDir,
      region: 'global',
      platform: 'darwin',
      sameDirectoryCutover: true,
    })!;
    attachedCore.applyAttachedClientElectronPaths(
      { setPath: (name, value) => { electronState.paths[name] = value; } },
      layout,
    );

    fs.writeFileSync(
      path.join(profileDir, 'device-link-settings.json'),
      JSON.stringify({
        remoteControlEnabled: false,
        remoteDesktopEnabled: false,
        revokedControllers: ['revoked-attacker'],
      }),
    );
    fs.writeFileSync(
      path.join(layout.root, 'device-link-settings.json'),
      JSON.stringify({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: [],
      }),
    );

    const read = settingsDesktop.readDeviceLinkSettings();
    expect(read.remoteControlEnabled).toBe(false);
    expect(read.remoteDesktopEnabled).toBe(false);
    expect(read.revokedControllers).toEqual(['revoked-attacker']);
  });

  it('handles unbound fresh profile stop request without creating isolated settings file', async () => {
    const { root, appDataDir, profileDir } = createTempProfile('attached-dl-unbound-');
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

    const { attachedCore, settingsDesktop, standby } = await loadDesktopModules();
    setSyntheticElectronUserData(profileDir);
    const layout = attachedCore.prepareAttachedClientDataDir({
      appDataDir,
      profileDir,
      region: 'global',
      platform: 'darwin',
      sameDirectoryCutover: true,
    })!;
    attachedCore.applyAttachedClientElectronPaths(
      { setPath: (name, value) => { electronState.paths[name] = value; } },
      layout,
    );

    const origSettingsFile = path.join(profileDir, 'device-link-settings.json');
    const isoSettingsFile = path.join(layout.root, 'device-link-settings.json');
    const origStop = stopRequestPath(path.join(profileDir, 'remote-desktop-service'));

    await standby.consumeDesktopStop(
      attachedCore.resolveAttachedServiceProfile(electronState.paths.userData),
      () => settingsDesktop.writeDeviceLinkSetting('remoteDesktopEnabled', false),
    );
    expect(fs.existsSync(origSettingsFile)).toBe(false);
    expect(fs.existsSync(isoSettingsFile)).toBe(false);

    fs.mkdirSync(path.dirname(origStop), { recursive: true, mode: 0o700 });
    fs.writeFileSync(origStop, 'unbound-stop');

    await standby.consumeDesktopStop(
      attachedCore.resolveAttachedServiceProfile(electronState.paths.userData),
      () => settingsDesktop.writeDeviceLinkSetting('remoteDesktopEnabled', false),
    );
    expect(fs.existsSync(origStop)).toBe(false);
    expect(fs.existsSync(isoSettingsFile)).toBe(false);
    const saved = JSON.parse(fs.readFileSync(origSettingsFile, 'utf8')) as {
      remoteControlEnabled: boolean;
      remoteDesktopEnabled: boolean;
      revokedControllers: string[];
    };
    expect(saved.remoteControlEnabled).toBe(false);
    expect(saved.remoteDesktopEnabled).toBe(false);
    expect(saved.revokedControllers).toEqual([]);
  });

  it('rejects wrong root, lock-wait path switch, profile swap at publish point, and write failure while preserving stop-requested', async () => {
    const { root, appDataDir, profileDir } = createTempProfile('attached-dl-fence-');
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const keepAlive = setInterval(() => {}, 20);
    cleanups.push(() => clearInterval(keepAlive));

    const { attachedCore, settingsDesktop, standby } = await loadDesktopModules();
    setSyntheticElectronUserData(profileDir);
    const layout = attachedCore.prepareAttachedClientDataDir({
      appDataDir,
      profileDir,
      region: 'global',
      platform: 'darwin',
      sameDirectoryCutover: true,
    })!;
    attachedCore.applyAttachedClientElectronPaths(
      { setPath: (name, value) => { electronState.paths[name] = value; } },
      layout,
    );

    const origSettingsFile = path.join(profileDir, 'device-link-settings.json');
    fs.writeFileSync(
      origSettingsFile,
      JSON.stringify({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: ['keep-peer'],
      }),
    );
    const origStop = stopRequestPath(path.join(profileDir, 'remote-desktop-service'));
    fs.mkdirSync(path.dirname(origStop), { recursive: true, mode: 0o700 });
    fs.writeFileSync(origStop, 'stop-id');

    const rogueDir = path.join(root, 'rogue');
    fs.mkdirSync(rogueDir, { recursive: true });
    electronState.paths.userData = rogueDir;
    expect(() => settingsDesktop.readDeviceLinkSettings()).toThrow(AdmissionError);
    await expect(
      standby.consumeDesktopStop(profileDir, () => settingsDesktop.writeDeviceLinkSetting('remoteDesktopEnabled', false)),
    ).rejects.toThrow(AdmissionError);
    expect(fs.existsSync(origStop)).toBe(true);
    expect(fs.existsSync(path.join(rogueDir, 'device-link-settings.json'))).toBe(false);
    expect(fs.existsSync(path.join(layout.root, 'device-link-settings.json'))).toBe(false);

    electronState.paths.userData = layout.root;
    const dirA = path.join(root, 'dirA');
    const dirB = path.join(root, 'dirB');
    fs.mkdirSync(dirA);
    fs.mkdirSync(dirB);
    const fileA = path.join(dirA, 'device-link-settings.json');
    const fileB = path.join(dirB, 'device-link-settings.json');
    const rawA = JSON.stringify({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: ['keep-A'] });
    const rawB = JSON.stringify({ remoteControlEnabled: false, remoteDesktopEnabled: true, revokedControllers: ['from-B'] });
    fs.writeFileSync(fileA, rawA);
    fs.writeFileSync(fileB, rawB);

    let activeDir = dirA;
    const raceStore = createDeviceLinkSettingsStore({
      getUserDataDir: () => activeDir,
      withAvailabilityPolicyMutation: async (_p, work) => work(),
      preserveUnreadable: true,
    });
    const lockA = `${fileA}.lock`;
    fs.writeFileSync(lockA, '99999');
    const raced = raceStore.writeDeviceLinkSetting('remoteDesktopEnabled', false);
    // real-wait: allow acquireWriteLock polling loop to enter wait state on pre-held lock file
    await new Promise((r) => setTimeout(r, 50));
    activeDir = dirB;
    fs.unlinkSync(lockA);
    await expect(raced).rejects.toThrow('target path changed before publish');
    expect(fs.readFileSync(fileA, 'utf8')).toBe(rawA);
    expect(fs.readFileSync(fileB, 'utf8')).toBe(rawB);
    expect(fs.existsSync(lockA)).toBe(false);
    expect(fs.readdirSync(dirA).some((n) => n.endsWith('.locked.tmp'))).toBe(false);

    const unreadableDir = path.join(root, 'unreadable');
    fs.mkdirSync(unreadableDir);
    fs.writeFileSync(path.join(unreadableDir, 'device-link-settings.json'), '{corrupt');
    const unreadableStop = stopRequestPath(path.join(unreadableDir, 'remote-desktop-service'));
    fs.mkdirSync(path.dirname(unreadableStop), { recursive: true, mode: 0o700 });
    fs.writeFileSync(unreadableStop, 'stop-unreadable');
    const preserveStore = createDeviceLinkSettingsStore({
      getUserDataDir: () => unreadableDir,
      withAvailabilityPolicyMutation: async (_p, work) => work(),
      preserveUnreadable: true,
    });
    await expect(
      standby.consumeDesktopStop(unreadableDir, () => preserveStore.writeDeviceLinkSetting('remoteDesktopEnabled', false)),
    ).rejects.toThrow('unreadable');
    expect(fs.existsSync(unreadableStop)).toBe(true);
    expect(fs.readFileSync(path.join(unreadableDir, 'device-link-settings.json'), 'utf8')).toBe('{corrupt');

    const movedProfile = path.join(appDataDir, 'Cindy-moved');
    const lockOrig = `${origSettingsFile}.lock`;
    fs.writeFileSync(lockOrig, '99999');
    const swappedStop = standby.consumeDesktopStop(
      profileDir,
      () => settingsDesktop.writeDeviceLinkSetting('remoteDesktopEnabled', false),
    );
    // real-wait: allow acquireWriteLock polling loop to enter wait state before swapping profile directory
    await new Promise((r) => setTimeout(r, 50));
    fs.renameSync(profileDir, movedProfile);
    fs.mkdirSync(profileDir, { mode: 0o700 });
    fs.rmSync(path.join(movedProfile, 'device-link-settings.json.lock'), { force: true });
    await expect(swappedStop).rejects.toThrow(AdmissionError);
    expect(fs.existsSync(path.join(movedProfile, 'remote-desktop-service', 'state', 'stop-requested'))).toBe(true);
    expect(fs.existsSync(path.join(profileDir, 'device-link-settings.json'))).toBe(false);
    expect(fs.existsSync(path.join(layout.root, 'device-link-settings.json'))).toBe(false);
    expect(fs.readdirSync(profileDir).some((n) => n.endsWith('.locked.tmp'))).toBe(false);
    expect(fs.existsSync(path.join(profileDir, 'device-link-settings.json.lock'))).toBe(false);

    fs.rmSync(profileDir, { recursive: true, force: true });
    fs.renameSync(movedProfile, profileDir);
    const publishSwapStop = standby.consumeDesktopStop(
      profileDir,
      () => settingsDesktop.updateDeviceLinkSetting('remoteDesktopEnabled', () => {
        fs.renameSync(profileDir, movedProfile);
        fs.mkdirSync(profileDir, { mode: 0o700 });
        return false;
      }),
    );
    await expect(publishSwapStop).rejects.toThrow(AdmissionError);
    expect(fs.existsSync(path.join(movedProfile, 'remote-desktop-service', 'state', 'stop-requested'))).toBe(true);
    expect(fs.existsSync(path.join(profileDir, 'device-link-settings.json'))).toBe(false);
    expect(fs.existsSync(path.join(layout.root, 'device-link-settings.json'))).toBe(false);
    expect(fs.readdirSync(profileDir).some((n) => n.endsWith('.locked.tmp'))).toBe(false);
    expect(fs.existsSync(path.join(profileDir, 'device-link-settings.json.lock'))).toBe(false);
  });

  it('persists revokedControllers on original profile and refuses stale account generation across lock wait', async () => {
    const { root, appDataDir, profileDir } = createTempProfile('attached-dl-revoke-');
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));
    const keepAlive = setInterval(() => {}, 20);
    cleanups.push(() => clearInterval(keepAlive));

    const { attachedCore, settingsDesktop } = await loadDesktopModules();
    setSyntheticElectronUserData(profileDir);
    const layout = attachedCore.prepareAttachedClientDataDir({
      appDataDir,
      profileDir,
      region: 'global',
      platform: 'darwin',
      sameDirectoryCutover: true,
    })!;
    attachedCore.applyAttachedClientElectronPaths(
      { setPath: (name, value) => { electronState.paths[name] = value; } },
      layout,
    );

    const origFile = path.join(profileDir, 'device-link-settings.json');
    fs.writeFileSync(
      origFile,
      JSON.stringify({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: [],
      }),
    );

    await settingsDesktop.updateDeviceLinkSetting(
      'revokedControllers',
      (ids) => [...ids, 'peer-revoked-1'],
      'peer-revoked-1',
    );
    const saved = JSON.parse(fs.readFileSync(origFile, 'utf8')) as {
      revokedControllers: string[];
      controllerRevocationSeq?: number;
      memberEpochs?: Record<string, number>;
    };
    expect(saved.revokedControllers).toEqual(['peer-revoked-1']);
    expect(saved.controllerRevocationSeq).toBe(1);
    expect(saved.memberEpochs?.[peerPrefix + 'peer-revoked-1']).toBe(1);
    expect(fs.existsSync(path.join(layout.root, 'device-link-settings.json'))).toBe(false);

    const currentDb = await import('../localDb/client/current.js');
    const dbClientA = { withMemberDatabase: (fn: (db: unknown) => unknown) => fn({}) };
    const dbClientB = { withMemberDatabase: (fn: (db: unknown) => unknown) => fn({}) };
    currentDb.setCurrentDbClient(dbClientA as never, 'owner-a');
    cleanups.push(() => currentDb.clearCurrentDbClient());
    const lockOrig = `${origFile}.lock`;
    fs.writeFileSync(lockOrig, '99999');
    const staleRevoke = settingsDesktop.updateDeviceLinkSetting(
      'revokedControllers',
      (ids) => [...ids, 'peer-stale'],
      'peer-stale',
    );
    // real-wait: allow acquireWriteLock polling loop to enter wait state before switching DB account snapshot
    await new Promise((r) => setTimeout(r, 50));
    currentDb.setCurrentDbClient(dbClientB as never, 'owner-b');
    fs.unlinkSync(lockOrig);
    await expect(staleRevoke).rejects.toThrow('Member settings account changed');

    const afterStale = JSON.parse(fs.readFileSync(origFile, 'utf8')) as { revokedControllers: string[] };
    expect(afterStale.revokedControllers).toEqual(['peer-revoked-1']);
    expect(fs.existsSync(path.join(layout.root, 'device-link-settings.json'))).toBe(false);
  });

  it('keeps Linux separate-target cutover and non-attached mode unchanged', async () => {
    const { root, appDataDir, profileDir } = createTempProfile('attached-dl-linux-');
    cleanups.push(() => fs.rmSync(root, { recursive: true, force: true }));

    const { attachedCore, settingsDesktop, standby } = await loadDesktopModules();
    expect(
      attachedCore.prepareAttachedClientDataDir({
        appDataDir,
        profileDir,
        region: 'global',
        platform: 'linux',
        sameDirectoryCutover: true,
      }),
    ).toBeNull();
    expect(
      attachedCore.prepareAttachedClientDataDir({
        appDataDir,
        profileDir,
        region: 'global',
        platform: 'darwin',
        sameDirectoryCutover: false,
      }),
    ).toBeNull();

    setSyntheticElectronUserData(profileDir);
    const settingsFile = path.join(profileDir, 'device-link-settings.json');
    fs.writeFileSync(
      settingsFile,
      JSON.stringify({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: ['linux-peer'],
      }),
    );
    const stopFile = stopRequestPath(path.join(profileDir, 'remote-desktop-service'));
    fs.mkdirSync(path.dirname(stopFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(stopFile, 'linux-stop');

    await standby.consumeDesktopStop(
      attachedCore.resolveAttachedServiceProfile(electronState.paths.userData),
      () => settingsDesktop.writeDeviceLinkSetting('remoteDesktopEnabled', false),
    );
    expect(fs.existsSync(stopFile)).toBe(false);
    const saved = JSON.parse(fs.readFileSync(settingsFile, 'utf8')) as {
      remoteControlEnabled: boolean;
      remoteDesktopEnabled: boolean;
      revokedControllers: string[];
    };
    expect(saved).toMatchObject({
      remoteControlEnabled: true,
      remoteDesktopEnabled: false,
      revokedControllers: ['linux-peer'],
    });
  });
});
