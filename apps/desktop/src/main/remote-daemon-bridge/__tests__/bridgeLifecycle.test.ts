import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_DESKTOP_CHANNEL } from '@cindy/device-link';
import { DaemonApiChannel } from '../../../../../remote-daemon/src/bridgeAuth.js';
import { RemoteDaemonBridgeClient } from '../../../../../remote-daemon/src/bridgeClient.js';
import { RemoteDaemonServer } from '../../../../../remote-daemon/src/edge/daemonServer.js';
import { MacStandbyRecovery } from '../../../../../remote-daemon/src/service/macStandby.js';
import { computeDirectorySha256, VersionedDaemonStore } from '../../../../../remote-daemon/src/upgrade/versionedStore.js';
import {
  installPlatformService, migrateWindowsDaemonTask, restartPlatformService, spawnDetachedCurrentDaemon, uninstallPlatformService, type ServiceCommandRunner,
} from '../../../../../remote-daemon/src/service/serviceManager.js';
import { WINDOWS_TASK_LAUNCHER, WINDOWS_TASK_RETRY_EXIT_CODE } from '../../../../../remote-daemon/src/service/platformService.js';
import { stageRemoteDaemonExtraResource } from '../../../../forge-remote-daemon.js';
import { createDeviceLinkSettingsStore, type DeviceLinkSettingsStorePorts } from '../../device-link/settings-store.js';

let mockedUserDataDir = '';
let mockedPackagedExecutable: string | null = null;
const target = { platform: process.platform, arch: process.arch };

async function writeBundleFixture(root: string, includeNative = true) {
  const version = '0.2.0';
  const sourceDir = path.join(root, version);
  const native = path.join(sourceDir, 'native');
  await fs.mkdir(native, { recursive: true });
  await fs.writeFile(path.join(sourceDir, 'daemon.mjs'), '// v0.2.0\n');
  await fs.writeFile(path.join(sourceDir, 'version.json'), JSON.stringify({ version, ...target }));
  await fs.writeFile(path.join(sourceDir, 'core.wasm'), 'wasm');
  if (includeNative) {
    const media = process.platform === 'win32' ? 'cindy-remote-media.exe' : 'cindy-remote-media';
    const capture = process.platform === 'win32' ? 'cindy-windows-desktop-input.exe'
      : process.platform === 'darwin' ? 'cindy-macos-h264-capture' : 'cindy-linux-desktop-capture';
    await fs.writeFile(path.join(native, process.platform === 'win32' ? 'node.exe' : 'node'), 'runtime');
    await fs.writeFile(path.join(native, media), 'media');
    if (process.platform === 'win32') await fs.writeFile(path.join(native, 'cindy-remote-launcher.exe'), 'launcher');
    await fs.writeFile(path.join(native, capture), 'capture');
    if (process.platform === 'darwin') {
      await fs.writeFile(path.join(native, 'cindy-macos-desktop-input'), 'input');
      await fs.writeFile(path.join(native, 'cindy-recovery-key'), 'key');
      await fs.writeFile(path.join(native, 'cindy-remote-desktop-menu'), 'menu');
      await fs.writeFile(path.join(native, 'cindy-viewer-display'), 'viewer-display');
      const contents = path.join(sourceDir, 'CindyRemoteDaemon.app/Contents');
      await fs.mkdir(path.join(contents, 'MacOS'), { recursive: true });
      await fs.writeFile(path.join(contents, 'MacOS/CindyRemoteDaemon'), 'launcher');
      await fs.cp(native, path.join(contents, 'Resources/tools/remote-desktop'), { recursive: true });
      await fs.writeFile(path.join(contents, 'Resources/core.wasm'), 'wasm');
    }
  }
  const sha256 = await computeDirectorySha256(sourceDir);
  await fs.writeFile(sourceDir + '.manifest.json', JSON.stringify({ version, ...target, sha256 }));
  return { sourceDir, version, sha256 };
}

vi.mock('electron', () => ({
  app: {
    get isPackaged() { return mockedPackagedExecutable !== null; },
    getVersion: () => '2.1.0',
    getPath: (name: string) => name === 'exe' ? mockedPackagedExecutable ?? process.execPath : mockedUserDataDir,
    getAppPath: () => mockedUserDataDir,
  },
}));

const desktopLog = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }));

vi.mock('../../logger.js', () => ({
  createLogger: () => desktopLog,
}));

vi.mock('../../../../../remote-daemon/src/service/serviceManager.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../../remote-daemon/src/service/serviceManager.js')>(),
  spawnDetachedCurrentDaemon: vi.fn(),
  installPlatformService: vi.fn(),
  uninstallPlatformService: vi.fn(),
  migrateWindowsDaemonTask: vi.fn(async () => {}),
  restartPlatformService: vi.fn(async () => false),
}));

describe('Desktop remote-daemon-bridge lifecycle', () => {
  let tmpRoot = '';
  let daemon: RemoteDaemonServer | null = null;

  beforeEach(async () => {
    desktopLog.info.mockClear();
    desktopLog.warn.mockClear();
    desktopLog.error.mockClear();
    desktopLog.debug.mockClear();
    vi.mocked(restartPlatformService).mockClear();
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-desktop-rd-bridge-'));
    mockedUserDataDir = path.join(tmpRoot, 'userData');
    await fs.mkdir(mockedUserDataDir, { recursive: true });
  });

  afterEach(async () => {
    const mod = await import('../index.desktop.js');
    mod.registerActiveViewerTargetProvider(null);
    mod.getActiveRemoteDaemonBridge()?.disconnect();
    mockedPackagedExecutable = null;
    if (daemon) await daemon.close();
    daemon = null;
    await fs.rm(tmpRoot, { recursive: true, force: true });
  });

  it('discovers the desktop build without an explicit path and falls back if the scoped build is incomplete', async () => {
    const { resolveBundledRemoteDaemonRelease } = await import('../index.desktop.js');
    const { CURRENT_CINDY_REGION } = await import('../../../shared/brandRegion.js');
    const base = path.join(tmpRoot, 'remote-daemon', 'dist', 'release');
    const legacy = await writeBundleFixture(base);
    if (process.platform === 'darwin') {
      const bundle = CURRENT_CINDY_REGION === 'cn' ? 'com.xd.cindycn.remote-daemon' : 'com.xd.cindy.remote-daemon';
      const scoped = await writeBundleFixture(path.join(base, `darwin-${process.arch}`, bundle));
      expect(await resolveBundledRemoteDaemonRelease()).toEqual(scoped);
      await fs.unlink(path.join(scoped.sourceDir, 'daemon.mjs'));
    }
    expect(await resolveBundledRemoteDaemonRelease()).toEqual(legacy);
  });

  it.runIf(process.platform === 'darwin')('keeps probing the standby bridge without reinstalling a throttled job and honors disable after recovery', async () => {
    const { startDesktopStandby } = await import('../standby.js');
    const mod = await import('../index.desktop.js');
    const manager = await vi.importActual<typeof import('../../../../../remote-daemon/src/service/serviceManager.js')>(
      '../../../../../remote-daemon/src/service/serviceManager.js',
    );
    const release = await writeBundleFixture(path.join(tmpRoot, 'remote-daemon', 'dist', 'release'));
    const rootDir = path.join(mockedUserDataDir, 'remote-desktop-service');
    const installed = await manager.installPlatformService({
      daemonRoot: rootDir, release, registerWithOs: false, homeDir: tmpRoot, nodeExecutable: process.execPath,
    });
    const commands: string[][] = [];
    const node = await fs.realpath(process.execPath);
    const runCommand: ServiceCommandRunner = async (file, args) => {
      commands.push([file, ...args]);
      const stdout = [
        '\tpath = ' + installed.spec.unitPath, '\tprogram = ' + node,
        '\tstate = spawn scheduled', '\tminimum runtime = 60', '\truns = ' + commands.length, '\tlast exit code = 23',
      ].join('\n');
      return { stdout, stderr: '' };
    };
    const isolated = { homeDir: tmpRoot, runCommand, getUid: () => 501 };
    vi.mocked(installPlatformService).mockImplementation(options => manager.installPlatformService({ ...options, ...isolated }));
    vi.mocked(uninstallPlatformService).mockImplementation(options => manager.uninstallPlatformService({ ...options, ...isolated }));
    const settings = { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] };
    let change = () => {};
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const stop = startDesktopStandby({
      profile: mockedUserDataDir, installDir: tmpRoot, serviceName: 'cindy', scope: () => 'owner',
      settings: () => settings, config: async () => null, loadIce: async () => ({ kind: 'stun' }),
      onActivity: vi.fn(), onChange: listener => { change = listener; return () => {}; },
    });
    try {
      vi.advanceTimersByTime(30_000);
      await vi.waitFor(() => expect(commands).toHaveLength(4));
      const target = 'gui/501/app.cindy.remote-daemon';
      expect(commands).toEqual(Array(4).fill(['launchctl', 'print', target]));
      expect(mod.getActiveRemoteDaemonBridge()?.isConnected ?? false).toBe(false);
      daemon = new RemoteDaemonServer({
        rootDir, version: release.version,
        adapter: { platform: process.platform, listDisplays: async () => [], canControl: async () => true },
      });
      await daemon.start();
      change();
      await vi.waitFor(() => expect(mod.getActiveRemoteDaemonBridge()?.isDesktopStandby).toBe(true));
      const attached = mod.getActiveRemoteDaemonBridge();
      vi.advanceTimersByTime(20_000);
      settings.remoteDesktopEnabled = false;
      change();
      await vi.waitFor(() => expect(commands.at(-1)).toEqual(['launchctl', 'bootout', target]));
      expect(commands).toHaveLength(5);
      expect(attached?.isConnected).toBe(false);
      expect(attached?.isDesktopStandby).toBe(false);
      await expect(fs.access(installed.spec.unitPath)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      stop();
      vi.useRealTimers();
      vi.mocked(installPlatformService).mockReset();
      vi.mocked(uninstallPlatformService).mockReset();
    }
  });

  it.runIf(process.platform === 'darwin')('reconnects when launchd is still unloading the crashing legacy Node job during migration', async () => {
    const mod = await import('../index.desktop.js');
    const manager = await vi.importActual<typeof import('../../../../../remote-daemon/src/service/serviceManager.js')>(
      '../../../../../remote-daemon/src/service/serviceManager.js',
    );
    mockedPackagedExecutable = path.join(tmpRoot, 'Cindy.app/Contents/MacOS/Cindy');
    await fs.mkdir(path.dirname(mockedPackagedExecutable), { recursive: true });
    const release = await writeBundleFixture(tmpRoot);
    const rootDir = path.join(mockedUserDataDir, 'remote-desktop-service');
    const appBundleExecutable = path.join(rootDir, 'current/CindyRemoteDaemon.app/Contents/MacOS/CindyRemoteDaemon');
    const { spec } = await manager.installPlatformService({
      daemonRoot: rootDir, release, registerWithOs: false, homeDir: tmpRoot, brandSlug: 'cindycn', appBundleExecutable,
    });
    await fs.chmod(appBundleExecutable, 0o755);
    await fs.writeFile(spec.unitPath, spec.content.replace('<integer>60</integer>', '<integer>2</integer>'));
    const commands: string[] = [];
    let unloading = true;
    let runs = 1;
    const runCommand: ServiceCommandRunner = async (file, args) => {
      if (file.endsWith('/codesign')) return { stdout: 'designated => identifier "test"', stderr: '' };
      commands.push(args[0]!);
      if (args[0] === 'print') return {
        stdout: [
          '\tpath = ' + spec.unitPath, '\tprogram = ' + path.join(rootDir, 'state/node'), '\tstate = spawn scheduled',
          '\tminimum runtime = 2', '\truns = ' + runs, '\tlast terminating signal = Trace/BPT trap: 5',
        ].join('\n'), stderr: '',
      };
      if (args[0] === 'bootstrap') {
        if (unloading) {
          unloading = false;
          throw Object.assign(new Error('busy'), { code: 5 });
        }
        daemon = new RemoteDaemonServer({
          rootDir, version: release.version,
          adapter: { platform: 'darwin', listDisplays: async () => [], canControl: async () => true },
        });
        await daemon.start();
      }
      return { stdout: '', stderr: '' };
    };
    vi.mocked(installPlatformService).mockImplementation(options => manager.installPlatformService({
      ...options, homeDir: tmpRoot, runCommand, getUid: () => 501,
    }));
    const authorized = () => true;
    const macStandby = { recovery: new MacStandbyRecovery(), authorized };
    const attach = () => mod.ensureAndAttachIndependentRemoteDaemon({
      rootDir, bundledRelease: release, desktopStandby: true, serviceName: 'cindycn',
      registerService: true, macStandby, authorized, onInvoke: async () => null,
    });
    try {
      expect(await attach()).toBe(false);
      expect(mod.isRemoteDesktopDelegatedToDaemon()).toBe(false);
      runs++;
      const attached = await attach();
      expect(commands).toEqual(['print', 'print', 'print', 'bootout', 'bootstrap', 'bootstrap']);
      expect(attached).toBe(true);
      expect(mod.getActiveRemoteDaemonBridge()?.isDesktopStandby).toBe(true);
      expect(await fs.readFile(spec.unitPath, 'utf8')).toContain('<integer>60</integer>');
    } finally {
      vi.mocked(installPlatformService).mockReset();
    }
  });

  it.runIf(process.platform === 'darwin')('logs the standby launchd state code without paths or launch details', async () => {
    const { startDesktopStandby } = await import('../standby.js');
    await import('../index.desktop.js');
    const bridge = await import('../bridgeCore.js');
    const manager = await vi.importActual<typeof import('../../../../../remote-daemon/src/service/serviceManager.js')>(
      '../../../../../remote-daemon/src/service/serviceManager.js',
    );
    const release = await writeBundleFixture(path.join(tmpRoot, 'remote-daemon', 'dist', 'release'));
    const rootDir = path.join(mockedUserDataDir, 'remote-desktop-service');
    const installed = await manager.installPlatformService({
      daemonRoot: rootDir, release, registerWithOs: false, homeDir: tmpRoot, nodeExecutable: process.execPath,
    });
    const node = await fs.realpath(process.execPath);
    let prints = 0;
    const runCommand: ServiceCommandRunner = async (file, args) => {
      if (file.endsWith('/codesign')) return { stdout: 'designated => identifier "test"', stderr: '' };
      if (args[0] !== 'print') return { stdout: '', stderr: '' };
      prints++;
      return {
        stdout: [
          '\tpath = ' + installed.spec.unitPath, '\tprogram = ' + node, '\tstate = spawn scheduled',
          '\tminimum runtime = 2', '\truns = 7', '\tlast terminating signal = Trace/BPT trap: 5',
        ].join('\n'),
        stderr: '',
      };
    };
    const isolated = { homeDir: tmpRoot, runCommand, getUid: () => 501 };
    vi.mocked(installPlatformService).mockImplementation(options => manager.installPlatformService({ ...options, ...isolated }));
    vi.mocked(uninstallPlatformService).mockImplementation(options => manager.uninstallPlatformService({ ...options, ...isolated }));
    const settings = { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] };
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const attach = vi.spyOn(bridge, 'ensureAndAttachIndependentRemoteDaemon');
    const stop = startDesktopStandby({
      profile: mockedUserDataDir, installDir: tmpRoot, serviceName: 'cindy', scope: () => 'owner',
      settings: () => settings, config: async () => null, loadIce: async () => ({ kind: 'stun' }),
      onActivity: vi.fn(), onChange: () => () => {},
    });
    try {
      vi.advanceTimersByTime(30_000);
      await vi.waitFor(() => expect(prints).toBe(4));
      expect(attach).toHaveBeenCalledTimes(4);
      await Promise.all(attach.mock.results.map(result => result.value));
      const stateLogs = desktopLog.warn.mock.calls.filter(([message]) => message === 'macOS remote desktop standby state');
      expect(stateLogs).toEqual([[
        'macOS remote desktop standby state',
        { stage: 'standby-state', code: 'failed-legacy-node' },
      ]]);
      const serialized = JSON.stringify(stateLogs);
      expect(serialized).not.toContain(tmpRoot);
      expect(serialized).not.toContain(node);
      expect(serialized).not.toContain('runs');
      expect(serialized).not.toContain('Trace/BPT');
    } finally {
      stop();
      attach.mockRestore();
      vi.useRealTimers();
      vi.mocked(installPlatformService).mockReset();
      vi.mocked(uninstallPlatformService).mockReset();
    }
  });

  it('starts one detached supervisor and attaches both callers when cold starts overlap', async () => {
    const mod = await import('../index.desktop.js');
    const rootDir = path.join(tmpRoot, 'cold-daemon');
    const bundle = await writeBundleFixture(path.join(tmpRoot, 'bundled'));
    const store = new VersionedDaemonStore(rootDir);
    await store.stageVersion({
      version: bundle.version, sourceDir: bundle.sourceDir, expectedSha256: bundle.sha256, runningVersion: '0.0.0',
    });
    await store.activateStagedVersion('0.0.0');

    const launched = Promise.withResolvers<void>();
    const waitingForEndpoint = Promise.withResolvers<void>();
    const connect = RemoteDaemonBridgeClient.prototype.connect;
    const observeConnect = vi.spyOn(RemoteDaemonBridgeClient.prototype, 'connect').mockImplementation(function (
      this: RemoteDaemonBridgeClient, previousInstanceId,
    ) {
      if (observeConnect.mock.calls.length === 4) waitingForEndpoint.resolve();
      return connect.call(this, previousInstanceId);
    });
    const spawn = vi.mocked(spawnDetachedCurrentDaemon).mockImplementation(() => {
      launched.resolve();
      return { pid: undefined, entryPath: store.paths.supervisorFile };
    });
    try {
      const options = {
        rootDir, bundledRelease: bundle, nodeExecutable: process.execPath, onInvoke: async () => null,
      };
      const attachments = Promise.all([
        mod.ensureAndAttachIndependentRemoteDaemon(options),
        mod.ensureAndAttachIndependentRemoteDaemon(options),
      ]);
      await launched.promise;
      await waitingForEndpoint.promise;
      daemon = new RemoteDaemonServer({
        rootDir, version: bundle.version,
        adapter: { platform: process.platform, listDisplays: async () => [], canControl: async () => true },
      });
      await daemon.start();
      expect(await attachments).toEqual([true, true]);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(mod.getActiveRemoteDaemonBridge()?.connectedDaemonVersion).toBe(bundle.version);
    } finally {
      observeConnect.mockRestore();
      spawn.mockReset();
    }
  });

  it.skipIf(process.platform === 'win32')('does not prepare or send standby configuration until the service confirms its identity', async () => {
    const { WebSocketServer } = await import('ws');
    const { startDesktopStandby } = await import('../standby.js');
    const mod = await import('../index.desktop.js');
    const token = 'fake-token-'.repeat(6);
    const received: string[] = [];
    const contacted = Promise.withResolvers<void>();
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    server.on('connection', (socket, request) => {
      received.push(JSON.stringify(request.rawHeaders));
      if (request.headers.authorization) contacted.resolve();
      socket.on('message', (raw) => received.push(String(raw)));
      socket.once('close', () => contacted.resolve());
      socket.send(JSON.stringify({
        type: 'welcome', desktopSession: 'session', revokeScope: 'scope', protocolVersion: 1, daemonVersion: '2.1.0',
        instanceId: 'recorded-instance', activeRemoteDesktop: null, upgrade: {},
      }));
    });
    const { port } = server.address() as { port: number };
    const { paths } = new VersionedDaemonStore(path.join(mockedUserDataDir, 'remote-desktop-service'));
    await fs.mkdir(paths.stateDir, { recursive: true });
    await fs.writeFile(paths.tokenFile, token);
    await fs.writeFile(paths.endpointFile, JSON.stringify({
      protocolVersion: 1, daemonVersion: '2.1.0', instanceId: 'recorded-instance', pid: process.pid, mutualAuth: true,
      url: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port}/ws/upstream`,
    }));
    const config = vi.fn(async () => {
      contacted.resolve();
      return { mode: 'delegated-relay' as const, deviceName: 'fake', wsUrl: 'ws://127.0.0.1:9', accessToken: 'FAKE-ACCESS-TOKEN' };
    });
    const stop = startDesktopStandby({
      profile: mockedUserDataDir, installDir: tmpRoot, serviceName: 'cindy', scope: () => 'owner', config,
      settings: () => ({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] }),
      loadIce: async () => ({ kind: 'stun' }), onActivity: vi.fn(), onChange: () => () => {},
    });
    try {
      await contacted.promise;
      expect(received.join()).not.toContain(token);
      expect(received.join()).not.toContain('FAKE-ACCESS-TOKEN');
      expect(config).not.toHaveBeenCalled();
      expect(mod.getActiveRemoteDaemonBridge()?.isConnected ?? false).toBe(false);
    } finally {
      stop();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  async function recordOlderDaemon(rootDir: string, version = '0.1.0') {
    const { WebSocketServer } = await import('ws');
    const server = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => server.once('listening', resolve));
    let connections = 0;
    server.on('connection', () => { connections++; });
    const { port } = server.address() as { port: number };
    const older = path.join(tmpRoot, 'older-release');
    await fs.mkdir(older, { recursive: true });
    await fs.writeFile(path.join(older, 'daemon.mjs'), '// older release\n');
    const store = new VersionedDaemonStore(rootDir);
    await store.stageVersion({
      version, sourceDir: older, expectedSha256: await computeDirectorySha256(older), runningVersion: '0.0.0',
    });
    await store.activateStagedVersion('0.0.0');
    await store.commitRunningVersion(version);
    await fs.writeFile(store.paths.tokenFile, 'fake-token-'.repeat(6));
    await fs.writeFile(store.paths.endpointFile, JSON.stringify({
      protocolVersion: 1, daemonVersion: version, instanceId: 'older-instance', pid: process.pid,
      url: `http://127.0.0.1:${port}`, wsUrl: `ws://127.0.0.1:${port}/ws/upstream`,
    }));
    return { store, connections: () => connections, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
  }

  it.each([
    ['0.1.0', '0.2.0'],
    ['0.2.0', expect.stringMatching(/^0\.2\.0\.r[0-9a-f]{12}$/)],
    ['0.3.0', '0.2.0'],
  ])('replaces an older background service recorded as %s without contacting it, then attaches to the new one', async (recorded, installed) => {
    const mod = await import('../index.desktop.js');
    const rootDir = path.join(tmpRoot, 'older-daemon');
    const bundle = await writeBundleFixture(path.join(tmpRoot, 'bundled'));
    const older = await recordOlderDaemon(rootDir, recorded);
    const restart = vi.mocked(restartPlatformService).mockImplementation(async () => {
      const version = await older.store.readActiveVersion();
      expect(version).toEqual(installed);
      expect(await computeDirectorySha256(path.join(older.store.paths.versionsDir, version!))).toBe(bundle.sha256);
      expect(await fs.readFile(path.join(older.store.paths.versionsDir, recorded, 'daemon.mjs'), 'utf8')).toBe('// older release\n');
      daemon = new RemoteDaemonServer({
        rootDir, version: version!,
        adapter: { platform: process.platform, listDisplays: async () => [], canControl: async () => true },
      });
      await daemon.start();
      return true;
    });
    try {
      expect(await mod.ensureAndAttachIndependentRemoteDaemon({
        rootDir, desktopStandby: true, registerService: true, serviceName: 'cindy', bundledRelease: bundle,
        authorized: () => true, onInvoke: async () => null,
      })).toBe(true);
      expect(restart).toHaveBeenCalledExactlyOnceWith({ daemonRoot: rootDir, brandSlug: 'cindy' });
      expect(older.connections()).toBe(0);
      expect(installPlatformService).not.toHaveBeenCalled();
      expect(mod.getActiveRemoteDaemonBridge()?.connectedDaemonVersion).toEqual(installed);
      expect(await older.store.readUpgradeRecord()).toMatchObject({ previousVersion: recorded, stagedVersion: null });
    } finally {
      restart.mockReset();
      restart.mockResolvedValue(false);
      await older.close();
    }
  });

  it('does not restart an older background service again while its replacement is still starting', async () => {
    const mod = await import('../index.desktop.js');
    const rootDir = path.join(tmpRoot, 'slow-daemon');
    const bundle = await writeBundleFixture(path.join(tmpRoot, 'bundled'));
    const older = await recordOlderDaemon(rootDir);
    const install = vi.mocked(installPlatformService).mockResolvedValue({ deferred: true } as never);
    try {
      const options = {
        rootDir, registerService: true, serviceName: 'cindy', bundledRelease: bundle, onInvoke: async () => null,
      };
      expect(await mod.ensureAndAttachIndependentRemoteDaemon(options)).toBe(false);
      expect(await mod.ensureAndAttachIndependentRemoteDaemon(options)).toBe(false);
      expect(restartPlatformService).toHaveBeenCalledTimes(1);
      expect(install).toHaveBeenCalledTimes(1);
      expect(older.connections()).toBe(0);
    } finally {
      install.mockReset();
      await older.close();
    }
  });

  it('prepares the new release but leaves a running unregistered service alone', async () => {
    const mod = await import('../index.desktop.js');
    const rootDir = path.join(tmpRoot, 'unregistered-daemon');
    const bundle = await writeBundleFixture(path.join(tmpRoot, 'bundled'));
    const older = await recordOlderDaemon(rootDir);
    try {
      expect(await mod.ensureAndAttachIndependentRemoteDaemon({
        rootDir, bundledRelease: bundle, onInvoke: async () => null,
      })).toBe(false);
      expect(await older.store.readActiveVersion()).toBe(bundle.version);
      expect(restartPlatformService).not.toHaveBeenCalled();
      expect(spawnDetachedCurrentDaemon).not.toHaveBeenCalled();
      expect(older.connections()).toBe(0);
    } finally {
      await older.close();
    }
  });

  it('attaches to running daemon, syncs initial settings, auto-stages newer daemon release while deferring active remote desktop, and persists viewer upgrade resume hint', async () => {
    const mod = await import('../index.desktop.js');

    const daemonRoot = path.join(tmpRoot, 'daemon');
    daemon = new RemoteDaemonServer({
      rootDir: daemonRoot,
      version: '0.1.0',
      initialSettings: { remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] },
      adapter: {
        platform: 'darwin',
        listDisplays: async () => [{ id: '1', name: 'Main', width: 1280, height: 720 }],
        canControl: async () => true,
      },
    });
    await daemon.start();

    const started = (await daemon.routeInboundInvoke('viewer-mac', REMOTE_DESKTOP_CHANNEL, [
      { op: 'start', displayId: '1', control: true },
    ])) as { lease: string };
    expect(started.lease).toBeTruthy();

    const fixture = await writeBundleFixture(tmpRoot);
    expect(await mod.resolveBundledRemoteDaemonRelease({ devDir: fixture.sourceDir })).toEqual(fixture);
    const packagedDir = path.join(tmpRoot, 'remote-daemon');
    await stageRemoteDaemonExtraResource(fixture.sourceDir, packagedDir, target);
    const bundled = await mod.resolveBundledRemoteDaemonRelease({ packagedDir });
    expect(bundled).toEqual({ ...fixture, sourceDir: path.join(packagedDir, 'release') });

    const onRemoteDesktopChanged = vi.fn();
    const attached = await mod.attachToIndependentRemoteDaemon({
      rootDir: daemonRoot,
      onInvoke: async (_src, channel) => ({ ok: true, channel }),
      onRemoteDesktopChanged,
      getSettings: () => ({
        remoteControlEnabled: true,
        remoteDesktopEnabled: true,
        revokedControllers: ['revoked-peer'],
      }),
      bundledRelease: bundled,
    });
    expect(attached).toBe(true);
    expect(mod.isRemoteDesktopDelegatedToDaemon()).toBe(true);
    expect(onRemoteDesktopChanged).toHaveBeenLastCalledWith(expect.objectContaining({ lease: started.lease }));

    await vi.waitFor(() => {
      expect(daemon!.getSettings().revokedControllers).toEqual(['revoked-peer']);
      expect(daemon!.upgradeController.getSnapshot().stagedVersion).toBe('0.2.0');
    });
    expect(daemon.upgradeController.getSnapshot().status).toBe('staged-waiting-idle');
    expect(daemon.upgradeController.getSnapshot().blockReasons).toEqual(['remote-desktop-active']);

    mod.registerActiveViewerTargetProvider(() => ({
      ownerKey: 'owner-dash',
      deviceId: 'mac-mini-office',
      deviceName: 'Mac mini',
    }));
    mod.prepareRemoteDaemonForDesktopUpgrade('2.2.0');

    await vi.waitFor(async () => {
      const exists = await fs
        .access(mod.viewerResumeHintPath())
        .then(() => true)
        .catch(() => false);
      expect(exists).toBe(true);
      expect(daemon!.getStatus().upstream.upgrading).toBe(true);
    });

    const restored = await mod.restoreViewerResumeAfterUpgrade('owner-dash');
    expect(restored?.deviceId).toBe('mac-mini-office');
    expect(restored?.deviceName).toBe('Mac mini');
    expect(await mod.restoreViewerResumeAfterUpgrade('owner-dash')).toBeNull();

    await mod.persistViewerResumeBeforeUpgrade({
      ownerKey: 'owner-dash',
      deviceId: 'mac-mini-office',
    });
    expect(await mod.restoreViewerResumeAfterUpgrade('other-owner')).toBeNull();
    expect(await mod.restoreViewerResumeAfterUpgrade('owner-dash')).toBeNull();
  });

  it('leaves the service its credentials when Cindy closes while attaching, and takes them when access was withdrawn', async () => {
    const mod = await import('../index.desktop.js');
    const rootDir = path.join(tmpRoot, 'closing-attach');
    daemon = new RemoteDaemonServer({
      rootDir, version: '0.2.0',
      adapter: { platform: 'darwin', listDisplays: async () => [], canControl: async () => true },
    });
    await daemon.start();
    const before = mod.getActiveRemoteDaemonBridge();
    let stopped = false;
    let authorized = true;
    const connected = vi.fn();
    const originalConnect = RemoteDaemonBridgeClient.prototype.connect;
    const connect = vi.spyOn(RemoteDaemonBridgeClient.prototype, 'connect').mockImplementation(async function (this: RemoteDaemonBridgeClient) {
      const info = await originalConnect.call(this);
      connected();
      return info;
    });
    const revoke = vi.spyOn(RemoteDaemonBridgeClient.prototype, 'revokeEdgeAndWait').mockResolvedValue(undefined as never);
    const attach = () => mod.attachToIndependentRemoteDaemon({
      rootDir, desktopStandby: true, authorized: () => authorized, stopped: () => stopped, onInvoke: async () => null,
    });
    try {
      connected.mockImplementationOnce(() => { stopped = true; authorized = false; });
      expect(await attach()).toBe(false);
      expect(revoke).not.toHaveBeenCalled();
      expect(mod.getActiveRemoteDaemonBridge()).toBe(before);
      expect(await attach()).toBe(false);
      expect(connect).toHaveBeenCalledOnce();

      stopped = false;
      expect(await attach()).toBe(false);
      expect(revoke).toHaveBeenCalledExactlyOnceWith('disabled');
    } finally {
      connect.mockRestore();
      revoke.mockRestore();
    }
  });

  it.runIf(process.platform === 'win32')('updates the task after attaching to an existing standby without launching a second supervisor', async () => {
    const mod = await import('../index.desktop.js');
    const rootDir = path.join(tmpRoot, 'running');
    const bundledRelease = await writeBundleFixture(tmpRoot);
    daemon = new RemoteDaemonServer({
      rootDir, version: bundledRelease.version,
      adapter: { platform: 'win32', listDisplays: async () => [], canControl: async () => false },
    });
    await daemon.start();
    const authorized = () => true;
    expect(await mod.ensureAndAttachIndependentRemoteDaemon({
      rootDir, bundledRelease, authorized, desktopStandby: true, registerService: true, serviceName: 'cindycn',
      onInvoke: async () => null,
    })).toBe(true);
    expect(migrateWindowsDaemonTask).toHaveBeenCalledWith({
      daemonRoot: rootDir, brandSlug: 'cindycn', release: bundledRelease, authorized,
    });
    expect(spawnDetachedCurrentDaemon).not.toHaveBeenCalled();
    expect(mod.getActiveRemoteDaemonBridge()?.isConnected).toBe(true);
  });

  it.each([true, false])('reports exhausted task retries once with writable migration log: %s', async (writable) => {
    const mod = await import('../index.desktop.js');
    const rootDir = path.join(tmpRoot, 'running-task-update');
    const bundledRelease = await writeBundleFixture(tmpRoot);
    const connect = vi.spyOn(RemoteDaemonBridgeClient.prototype, 'connect').mockResolvedValue({
      daemonVersion: bundledRelease.version,
      instanceId: 'existing-instance',
      activeRemoteDesktop: null,
      connectionEpoch: 1,
      inboundLinks: [],
      presenceSnapshots: [],
      upgrade: {
        runningVersion: bundledRelease.version, stagedVersion: null, previousVersion: null,
        status: 'idle', blockReasons: [], stagedAt: null, lastBusyAt: null, disconnectGraceMs: 0, applyAttempts: 0,
      },
    });
    const service = await vi.importActual<typeof import('../../../../../remote-daemon/src/service/serviceManager.js')>(
      '../../../../../remote-daemon/src/service/serviceManager.js',
    );
    await fs.mkdir(path.join(rootDir, 'state'), { recursive: true });
    await fs.writeFile(path.join(rootDir, 'state', WINDOWS_TASK_LAUNCHER), 'launcher');
    const logs = path.join(rootDir, 'logs');
    if (!writable) await fs.writeFile(logs, 'blocked');
    const runCommand = vi.fn(async () => {
      throw Object.assign(new Error('scheduler busy'), { code: WINDOWS_TASK_RETRY_EXIT_CODE });
    });
    vi.mocked(migrateWindowsDaemonTask).mockImplementationOnce(options => {
      platform.mockRestore();
      return service.migrateWindowsDaemonTask({ ...options, runCommand });
    });
    const platform = vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    try {
      expect(await mod.ensureAndAttachIndependentRemoteDaemon({
        rootDir, bundledRelease, authorized: () => true, desktopStandby: true, registerService: true, serviceName: 'cindycn',
        onInvoke: async () => null,
      })).toBe(true);
      expect(runCommand).toHaveBeenCalledTimes(2);
      const failure = { stage: 'command', code: 'RETRY_EXHAUSTED' };
      const warning = 'could not update the Windows remote desktop task action';
      if (writable) {
        const log = await fs.readFile(path.join(logs, 'task-migration.log'), 'utf8');
        const record = JSON.parse(log) as Record<string, unknown>;
        expect(Object.keys(record)).toEqual(['stage', 'code']);
        expect(record).toEqual(failure);
        expect(desktopLog.warn.mock.calls.filter(([message]) => message === warning)).toEqual([]);
      } else {
        expect(desktopLog.warn).toHaveBeenCalledWith(warning, failure);
        const warnings = desktopLog.warn.mock.calls.filter(([message]) => message === warning);
        expect(warnings).toHaveLength(1);
        expect(Object.keys(warnings[0]![1] as Record<string, unknown>)).toEqual(['stage', 'code']);
      }
    } finally {
      platform.mockRestore();
      connect.mockRestore();
    }
  });

  it('reattaches to a restarted daemon and sends current settings without restarting Desktop', async () => {
    const mod = await import('../index.desktop.js');
    const rootDir = path.join(tmpRoot, 'daemon');
    const adapter = {
      platform: process.platform,
      listDisplays: async () => [],
      canControl: async () => false,
    };
    const settings = {
      remoteControlEnabled: true,
      remoteDesktopEnabled: true,
      revokedControllers: ['old-peer'],
    };
    daemon = new RemoteDaemonServer({ rootDir, adapter, version: '0.1.0' });
    await daemon.start();
    expect(await mod.ensureAndAttachIndependentRemoteDaemon({
      rootDir,
      autoStart: false,
      bundledRelease: null,
      onInvoke: async () => null,
      getSettings: () => settings,
    })).toBe(true);
    await vi.waitFor(() => expect(daemon?.getSettings()).toEqual(settings));
    const oldBridge = mod.getActiveRemoteDaemonBridge();

    await daemon.close();
    expect(mod.isRemoteDesktopDelegatedToDaemon()).toBe(false);
    settings.remoteControlEnabled = false;
    settings.remoteDesktopEnabled = false;
    settings.revokedControllers = ['newly-revoked-peer'];
    mod.syncSettingsToRemoteDaemon();

    daemon = new RemoteDaemonServer({ rootDir, adapter, version: '0.2.0' });
    await daemon.start();
    await vi.waitFor(() => {
      expect(mod.getActiveRemoteDaemonBridge()).not.toBe(oldBridge);
      expect(mod.getActiveRemoteDaemonBridge()?.connectedDaemonVersion).toBe('0.2.0');
      expect(mod.isRemoteDesktopDelegatedToDaemon()).toBe(true);
      expect(daemon?.getSettings()).toEqual(settings);
    });
    settings.revokedControllers = ['changed-again'];
    mod.syncSettingsToRemoteDaemon();
    await vi.waitFor(() => expect(daemon?.getSettings().revokedControllers).toEqual(['changed-again']));
  });

  it('does not restore embedded Device Link when a Host replaces the Desktop bridge', async () => {
    const mod = await import('../index.desktop.js');
    const rootDir = path.join(tmpRoot, 'superseded-daemon');
    daemon = new RemoteDaemonServer({
      rootDir,
      adapter: { platform: process.platform, listDisplays: async () => [], canControl: async () => true },
    });
    await daemon.start();
    const delegations: boolean[] = [];
    expect(await mod.attachToIndependentRemoteDaemon({
      rootDir,
      onInvoke: async () => null,
      onDelegationChanged: (delegated) => delegations.push(delegated),
    })).toBe(true);

    const replacement = new RemoteDaemonBridgeClient({
      rootDir,
      kind: 'host',
      appVersion: '2.1.0',
      onInvoke: async () => null,
    });
    try {
      await replacement.connect();
      await vi.waitFor(() => expect(mod.getActiveRemoteDaemonBridge()).toBeNull());
      expect(replacement.isConnected).toBe(true);
      expect(delegations).toEqual([true]);
    } finally {
      replacement.disconnect();
    }
  });

  it('applies shared authorization changes through the current bridge without resending unchanged settings', async () => {
    const mod = await import('../index.desktop.js');
    const rootDir = path.join(tmpRoot, 'shared-settings-daemon');
    const ports: DeviceLinkSettingsStorePorts = {
      getUserDataDir: () => mockedUserDataDir,
      withAvailabilityPolicyMutation: (_providerId, work) => work(),
      preserveUnreadable: false,
    };
    const attachedSettings = createDeviceLinkSettingsStore(ports);
    const standbySettings = createDeviceLinkSettingsStore(ports);
    await standbySettings.writeDeviceLinkSetting('remoteControlEnabled', true);
    await standbySettings.writeDeviceLinkSetting('remoteDesktopEnabled', true);
    const onSettingsChanged = vi.fn();
    daemon = new RemoteDaemonServer({
      rootDir,
      adapter: { platform: process.platform, listDisplays: async () => [], canControl: async () => false },
      onSettingsChanged,
    });
    await daemon.start();
    expect(await mod.attachToIndependentRemoteDaemon({
      rootDir,
      onInvoke: async () => null,
      getSettings: () => {
        const { remoteControlEnabled, remoteDesktopEnabled, revokedControllers } = attachedSettings.readDeviceLinkSettings();
        return { remoteControlEnabled, remoteDesktopEnabled, revokedControllers };
      },
    })).toBe(true);
    await vi.waitFor(() => expect(onSettingsChanged).toHaveBeenCalledTimes(1));

    await standbySettings.writeDeviceLinkSetting('revokedControllers', ['revoked-by-standby']);
    mod.syncSettingsToRemoteDaemon();
    mod.syncSettingsToRemoteDaemon();
    await vi.waitFor(() => expect(daemon?.getSettings().revokedControllers).toEqual(['revoked-by-standby']));

    await standbySettings.writeDeviceLinkSetting('remoteDesktopEnabled', false);
    await standbySettings.writeDeviceLinkSetting('remoteControlEnabled', false);
    mod.syncSettingsToRemoteDaemon();
    await vi.waitFor(() => expect(daemon?.getSettings()).toEqual({
      remoteControlEnabled: false,
      remoteDesktopEnabled: false,
      revokedControllers: ['revoked-by-standby'],
    }));
    expect(onSettingsChanged).toHaveBeenCalledTimes(3);
  });

  it('does not use a runtime or attach to a daemon located in the packaged app install', async () => {
    const mod = await import('../index.desktop.js');
    const install = path.join(tmpRoot, process.platform === 'darwin' ? 'Cindy.app' : 'Cindy');
    const appExecutableDir = process.platform === 'darwin' ? path.join(install, 'Contents', 'MacOS') : install;
    const resources = process.platform === 'darwin' ? path.join(install, 'Contents', 'Resources') : path.join(install, 'resources');
    await fs.mkdir(appExecutableDir, { recursive: true });
    await fs.mkdir(resources, { recursive: true });
    mockedPackagedExecutable = path.join(appExecutableDir, 'cindy');
    await fs.writeFile(mockedPackagedExecutable, 'app');
    const bundledNode = path.join(resources, 'node');
    await fs.writeFile(bundledNode, 'bundled');
    const independentNode = path.join(tmpRoot, 'independent-node');
    await fs.writeFile(independentNode, 'independent');
    expect(mod.resolveIndependentNodeExecutable(bundledNode)).not.toBe(bundledNode);
    expect(mod.resolveIndependentNodeExecutable(independentNode)).toBe(await fs.realpath(independentNode));

    const resourcesAlias = path.join(tmpRoot, 'resources-alias');
    await fs.symlink(resources, resourcesAlias, process.platform === 'win32' ? 'junction' : 'dir');
    expect(mod.resolveIndependentNodeExecutable(path.join(resourcesAlias, 'node')))
      .not.toBe(await fs.realpath(bundledNode));
    await expect(mod.ensureAndAttachIndependentRemoteDaemon({
      rootDir: path.join(resourcesAlias, 'not-yet-created'),
      onInvoke: async () => null,
      bundledRelease: await writeBundleFixture(path.join(tmpRoot, 'release-for-root-check')),
      nodeExecutable: independentNode,
    })).resolves.toBe(false);
    await expect(fs.stat(path.join(resources, 'not-yet-created'))).rejects.toMatchObject({ code: 'ENOENT' });
    daemon = new RemoteDaemonServer({ rootDir: path.join(resources, 'daemon'), adapter: {
      platform: process.platform,
      listDisplays: async () => [],
      canControl: async () => false,
    } });
    await daemon.start();
    await expect(mod.attachToIndependentRemoteDaemon({
      rootDir: path.join(resourcesAlias, 'daemon'),
      onInvoke: async () => null,
    })).resolves.toBe(false);
  });

  it('rejects JS-only, wrong-target, and tampered daemon releases before staging', async () => {
    const mod = await import('../index.desktop.js');
    const incomplete = await writeBundleFixture(path.join(tmpRoot, 'incomplete'), false);
    expect(await mod.resolveBundledRemoteDaemonRelease({ devDir: incomplete.sourceDir })).toBeNull();
    await expect(stageRemoteDaemonExtraResource(incomplete.sourceDir, path.join(tmpRoot, 'rejected'), target))
      .rejects.toThrow();

    const complete = await writeBundleFixture(path.join(tmpRoot, 'complete'));
    await expect(stageRemoteDaemonExtraResource(complete.sourceDir, path.join(tmpRoot, 'wrong-target'), {
      ...target, arch: target.arch === 'arm64' ? 'x64' : 'arm64',
    })).rejects.toThrow('REMOTE_DAEMON_RELEASE_TARGET_MISMATCH');

    await fs.appendFile(path.join(complete.sourceDir, 'daemon.mjs'), '\n// changed after manifest\n');
    await expect(stageRemoteDaemonExtraResource(complete.sourceDir, path.join(tmpRoot, 'tampered'), target))
      .rejects.toThrow('REMOTE_DAEMON_RELEASE_DIGEST_MISMATCH');
  });

  it('pushes edge config on attach/reattach, notifies single-owner delegation transitions, and revokes on logout (#15119)', async () => {
    const mod = await import('../index.desktop.js');
    const { RemoteDaemonEdgeManager } = await import(
      '../../../../../remote-daemon/src/edge/edgeManager.js'
    );
    const { WebSocketServer } = await import('ws');
    const { PROTOCOL_VERSION } = await import('@cindy/device-link');

    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    const addr = wss.address();
    if (!addr || typeof addr === 'string') throw new Error('relay bind failed');
    wss.on('connection', (sock) => {
      sock.on('message', (raw) => {
        const env = JSON.parse(raw.toString('utf8')) as { kind?: string };
        if (env.kind === 'hello') {
          sock.send(
            JSON.stringify({
              v: PROTOCOL_VERSION,
              kind: 'hello-ack',
              payload: {
                serverProtocolVersion: PROTOCOL_VERSION,
                deviceId: 'desktop-delegated-1',
                userId: 'user-dash',
                serverTime: Date.now(),
              },
            }),
          );
        }
      });
    });

    const rootDir = path.join(tmpRoot, 'daemon-edge-handoff');
    const adapter = {
      platform: process.platform,
      listDisplays: async () => [],
      canControl: async () => true,
    };
    const delegations: boolean[] = [];
    const edgeStates: Array<{ mode: string | null; connected: boolean }> = [];
    let currentEdgeToken = 'short-jwt-initial';

    try {
      daemon = new RemoteDaemonServer({ rootDir, adapter, version: '0.1.0' });
      const edge1 = new RemoteDaemonEdgeManager({ daemon });
      daemon.attachEdgeManager(edge1);
      await daemon.start();

      const attached = await mod.ensureAndAttachIndependentRemoteDaemon({
        rootDir,
        autoStart: false,
        bundledRelease: null,
        onInvoke: async () => ({ ok: true }),
        getSettings: () => ({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] }),
        getEdgeConfig: async () => ({
          mode: 'delegated-relay',
          deviceName: 'Dash-Mac',
          wsUrl: `ws://127.0.0.1:${addr.port}`,
          accessToken: currentEdgeToken,
          expiresAt: Date.now() + 60_000,
        }),
        onDelegationChanged: (delegated) => delegations.push(delegated),
        onEdgeStateChanged: (state) => {
          if (state) edgeStates.push({ mode: state.mode, connected: state.connected });
        },
      });
      expect(attached).toBe(true);
      expect(delegations).toEqual([true]);

      await vi.waitFor(() => {
        expect(mod.getRemoteDaemonEdgeState()?.connected).toBe(true);
        expect(edgeStates.some((s) => s.mode === 'delegated-relay' && s.connected)).toBe(true);
      });

      const client = mod.getActiveRemoteDaemonBridge()!;
      const legacyRevoke = vi.spyOn(client, 'revokeEdge');
      const revoke = vi.spyOn(client, 'revokeEdgeAndWait');
      const conflict = vi.spyOn(DaemonApiChannel.prototype, 'request').mockResolvedValueOnce({ status: 409, body: null });
      try {
        await mod.revokeRemoteDaemonEdge('account-switch');
        expect(conflict).toHaveBeenCalledOnce();
        expect(mod.getRemoteDaemonEdgeState()?.connected).toBe(true);
        revoke.mockRejectedValueOnce(new Error('transport closed'));
        await mod.revokeRemoteDaemonEdge('logout');
        expect(legacyRevoke).not.toHaveBeenCalled();
        expect(mod.getRemoteDaemonEdgeState()?.connected).toBe(true);
      } finally {
        conflict.mockRestore();
        revoke.mockRestore();
        legacyRevoke.mockRestore();
      }
      await mod.revokeRemoteDaemonEdge('logout');
      await vi.waitFor(() => {
        expect(daemon?.getStatus().deviceLinkConnected).toBe(false);
        expect(daemon?.getStatus().edgeAuthMode).toBeNull();
        expect(mod.getRemoteDaemonEdgeState()).toBeNull();
      });

      currentEdgeToken = 'short-jwt-after-restart';
      await daemon.close();
      expect(mod.isRemoteDesktopDelegatedToDaemon()).toBe(false);

      daemon = new RemoteDaemonServer({ rootDir, adapter, version: '0.2.0' });
      const edge2 = new RemoteDaemonEdgeManager({ daemon });
      daemon.attachEdgeManager(edge2);
      await daemon.start();

      await vi.waitFor(() => {
        expect(mod.isRemoteDesktopDelegatedToDaemon()).toBe(true);
        expect(mod.getRemoteDaemonEdgeState()?.connected).toBe(true);
      });
      expect(delegations).toEqual([true, true]);
    } finally {
      for (const sock of wss.clients) sock.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });

  it('forwards outbound control, inbound link snapshots, and guarded pushes via the active Desktop bridge and fails closed when superseded (#15119)', async () => {
    const mod = await import('../index.desktop.js');
    const { RemoteDaemonEdgeManager } = await import(
      '../../../../../remote-daemon/src/edge/edgeManager.js'
    );
    const { WebSocketServer } = await import('ws');
    const {
      DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1,
      DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1,
      MACHINE_STATUS_CHANNEL,
      PROTOCOL_VERSION,
    } = await import('@cindy/device-link');

    const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
    await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
    const addr = wss.address();
    if (!addr || typeof addr === 'string') throw new Error('relay bind failed');

    let relaySock: import('ws').WebSocket | null = null;
    const relayedFrames: Array<Record<string, unknown>> = [];
    wss.on('connection', (sock) => {
      relaySock = sock;
      sock.on('message', (raw) => {
        const env = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
        relayedFrames.push(env);
        if (env.kind === 'hello') {
          sock.send(
            JSON.stringify({
              v: PROTOCOL_VERSION,
              kind: 'hello-ack',
              payload: {
                serverProtocolVersion: PROTOCOL_VERSION,
                deviceId: 'desktop-delegated-2',
                userId: 'user-dash',
                serverTime: Date.now(),
              },
            }),
          );
          return;
        }
        if (env.kind === 'link-open' && env.dst === 'remote-peer' && env.id) {
          sock.send(
            JSON.stringify({
              v: PROTOCOL_VERSION,
              kind: 'link-accept',
              id: env.id,
              src: 'remote-peer',
              dst: 'desktop-delegated-2',
              payload: {
                appVersion: '2.1.0',
                allowlistHash: 'hash-1',
                capabilities: [DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
              },
            }),
          );
          return;
        }
        if (env.kind === 'invoke' && env.dst === 'remote-peer' && env.id) {
          sock.send(
            JSON.stringify({
              v: PROTOCOL_VERSION,
              kind: 'invoke-result',
              id: env.id,
              src: 'remote-peer',
              dst: 'desktop-delegated-2',
              payload: { ok: true, result: { host: 'remote-peer' } },
            }),
          );
        }
      });
    });

    const rootDir = path.join(tmpRoot, 'daemon-bidirectional');
    daemon = new RemoteDaemonServer({
      rootDir,
      version: '0.1.0',
      adapter: { platform: process.platform, listDisplays: async () => [], canControl: async () => true },
    });
    const edgeManager = new RemoteDaemonEdgeManager({ daemon });
    daemon.attachEdgeManager(edgeManager);
    await daemon.start();

    const acceptedLinks: Array<{ srcDeviceId: string; connectionEpoch: number; linkGeneration: number }> = [];
    const closedLinks: Array<{ srcDeviceId: string; reason: string }> = [];
    const presences: Array<{ deviceId: string; online: boolean }> = [];
    const remotePushes: Array<{ srcDeviceId: string; channel: string; payload: unknown }> = [];
    const remoteCloses: Array<{ srcDeviceId: string; reason?: string }> = [];
    let replacement: RemoteDaemonBridgeClient | null = null;

    try {
      const attached = await mod.attachToIndependentRemoteDaemon({
        rootDir,
        capabilities: [DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
        onInvoke: async () => ({ ok: true }),
        getSettings: () => ({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] }),
        getEdgeConfig: async () => ({
          mode: 'delegated-relay',
          deviceName: 'Dash-Mac',
          wsUrl: `ws://127.0.0.1:${addr.port}`,
          accessToken: 'short-jwt-bidir',
          expiresAt: Date.now() + 60_000,
        }),
        onInboundLinkAccepted: (link) => acceptedLinks.push(link),
        onInboundLinkClosed: (ev) => closedLinks.push(ev),
        onPeerPresence: (snap) => presences.push({ deviceId: snap.deviceId, online: snap.online }),
        onRemotePush: (ev) => remotePushes.push(ev),
        onRemoteLinkClose: (ev) => remoteCloses.push(ev),
      });
      expect(attached).toBe(true);
      await vi.waitFor(() => expect(mod.getRemoteDaemonEdgeState()?.connected).toBe(true));

      const openRes = await mod.openOutboundLinkViaRemoteDaemon('remote-peer', {
        controllerName: 'Dash-Mac',
        protocolVersion: PROTOCOL_VERSION,
        appVersion: '2.1.0',
        capabilities: [],
      });
      expect(openRes.capabilities).toEqual([DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1]);

      const invRes = await mod.invokeOutboundViaRemoteDaemon('remote-peer', {
        channel: MACHINE_STATUS_CHANNEL,
        args: [],
      });
      expect(invRes).toEqual({ ok: true, result: { host: 'remote-peer' } });

      mod.closeOutboundLinkViaRemoteDaemon('remote-peer', 'user');
      await vi.waitFor(() => {
        expect(relayedFrames).toContainEqual(
          expect.objectContaining({ kind: 'link-close', dst: 'remote-peer', payload: { reason: 'user' } }),
        );
      });

      relaySock!.send(
        JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'link-open',
          id: 'open-in-1',
          src: 'mobile-viewer',
          dst: 'desktop-delegated-2',
          payload: { controllerName: 'iPhone', protocolVersion: PROTOCOL_VERSION, appVersion: '2.0.0', capabilities: [] },
        }),
      );
      await vi.waitFor(() => expect(acceptedLinks).toHaveLength(1));
      const link = acceptedLinks[0];
      expect(relayedFrames).toContainEqual(
        expect.objectContaining({
          kind: 'link-accept',
          dst: 'mobile-viewer',
          payload: expect.objectContaining({
            capabilities: [DEVICE_LINK_CAPABILITY_HISTORY_VIEW_V1, DEVICE_LINK_CAPABILITY_BACKGROUND_LINK_V1],
          }),
        }),
      );

      mod.sendPushViaRemoteDaemon('mobile-viewer', 'sessions:changed', { drop: true }, {
        connectionEpoch: link.connectionEpoch,
        linkGeneration: link.linkGeneration + 99,
      });
      mod.sendPushViaRemoteDaemon('mobile-viewer', 'sessions:changed', { keep: true }, {
        connectionEpoch: link.connectionEpoch,
        linkGeneration: link.linkGeneration,
      });
      await vi.waitFor(() => {
        expect(relayedFrames).toContainEqual(
          expect.objectContaining({
            kind: 'push',
            dst: 'mobile-viewer',
            payload: { channel: 'sessions:changed', payload: { keep: true } },
          }),
        );
      });
      expect(
        relayedFrames.some(
          (f) => f.kind === 'push' && (f.payload as { payload?: { drop?: boolean } })?.payload?.drop === true,
        ),
      ).toBe(false);

      const ownerStamp = { dataOwnerId: 'account-user', ownerGeneration: 7 };
      mod.sendPushViaRemoteDaemon('mobile-viewer', 'sessions:changed', { stamped: true }, {
        connectionEpoch: link.connectionEpoch,
        linkGeneration: link.linkGeneration,
      }, ownerStamp);
      await vi.waitFor(() => {
        expect(relayedFrames).toContainEqual(
          expect.objectContaining({
            kind: 'push',
            dst: 'mobile-viewer',
            payload: { channel: 'sessions:changed', payload: { stamped: true }, ownerStamp },
          }),
        );
      });

      relaySock!.send(
        JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'presence-changed',
          payload: { deviceId: 'remote-peer', online: true, remoteControlEnabled: true, busy: false },
        }),
      );
      relaySock!.send(
        JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'push',
          src: 'remote-peer',
          dst: 'desktop-delegated-2',
          payload: { channel: 'sessions:changed', payload: { ok: 1 }, ownerStamp: { dataOwnerId: 'account-user', ownerGeneration: 9 } },
        }),
      );
      relaySock!.send(
        JSON.stringify({
          v: PROTOCOL_VERSION,
          kind: 'link-close',
          src: 'mobile-viewer',
          dst: 'desktop-delegated-2',
          payload: { reason: 'user' },
        }),
      );
      await vi.waitFor(() => {
        expect(presences).toContainEqual({ deviceId: 'remote-peer', online: true });
        expect(remotePushes).toContainEqual({
          srcDeviceId: 'remote-peer',
          channel: 'sessions:changed',
          payload: { ok: 1 },
          ownerStamp: { dataOwnerId: 'account-user', ownerGeneration: 9 },
        });
        expect(remoteCloses).toContainEqual({ srcDeviceId: 'mobile-viewer', reason: 'user' });
        expect(closedLinks).toContainEqual(expect.objectContaining({ srcDeviceId: 'mobile-viewer', reason: 'user' }));
      });

      replacement = new RemoteDaemonBridgeClient({
        rootDir,
        kind: 'host',
        appVersion: '2.1.0',
        onInvoke: async () => null,
      });
      await replacement.connect();
      await vi.waitFor(() => expect(mod.getActiveRemoteDaemonBridge()).toBeNull());
      await expect(
        mod.invokeOutboundViaRemoteDaemon('remote-peer', { channel: MACHINE_STATUS_CHANNEL, args: [] }),
      ).rejects.toMatchObject({ code: 'NOT_CONNECTED' });
    } finally {
      replacement?.disconnect();
      edgeManager.dispose();
      for (const sock of wss.clients) sock.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
    }
  });
});
