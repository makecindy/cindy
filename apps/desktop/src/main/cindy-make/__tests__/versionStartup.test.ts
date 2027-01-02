import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CINDY_VERSION_PROTOCOL } from '../../../shared/cindyVersions';
let ioTimeout: number;
function waitForIo(assertion: () => unknown) {
  return vi.waitFor(assertion, { timeout: ioTimeout });
}

const h = vi.hoisted(() => ({
  profile: '',
  appPath: '',
  name: 'Cindy',
  packaged: false,
  makeEnabled: true,
  spawn: vi.fn(),
  pty: vi.fn(),
  exit: vi.fn(),
  quit: vi.fn(),
  relaunch: vi.fn(),
  errorBox: vi.fn(),
  ready: false,
  live: new Set<number>(),
}));
vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return h.packaged;
    },
    getPath: () => h.profile,
    getAppPath: () => h.appPath,
    getName: () => h.name,
    getVersion: () => '0.1.99',
    setName: (name: string) => {
      h.name = name;
    },
    setPath: (_key: string, value: string) => {
      h.profile = value;
    },
    whenReady: async () => {},
    isReady: () => h.ready,
    dock: { hide: vi.fn() },
    once: vi.fn(),
    on: vi.fn(),
    removeListener: vi.fn(),
    emit: vi.fn(),
    exit: h.exit,
    quit: h.quit,
    relaunch: h.relaunch,
  },
  dialog: { showErrorBox: h.errorBox },
}));
vi.mock('node:child_process', async (load) => ({
  ...(await load<typeof import('node:child_process')>()),
  spawn: h.spawn,
}));
vi.mock('../../terminal/ptyFactory.js', () => ({ spawnCommandPty: h.pty }));
vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));
vi.mock('../../../shared/brandRegion.js', () => ({ CURRENT_CINDY_REGION: 'global' }));
vi.mock('@cindy/maker-shared/cindy-make-feature', () => ({
  get CINDY_MAKE_ENABLED() {
    return h.makeEnabled;
  },
}));

const originalExec = process.execPath;
const originalResourcesPath = Object.getOwnPropertyDescriptor(process, 'resourcesPath');
const originalArgv = [...process.argv];
let root = '';
let startup: typeof import('../versionStartup');
let store: typeof import('../versionStore');
let original: import('../versionStore').OriginalVersion;
beforeEach(async ({ task }) => {
  ioTimeout = task.timeout;
  vi.resetModules();
  vi.clearAllMocks();
  root = await mkdtemp(path.join(os.tmpdir(), 'cindy-version-startup-'));
  h.profile = path.join(root, 'profile');
  h.appPath = path.join(root, 'checkout', 'apps', 'desktop');
  Object.defineProperty(process, 'resourcesPath', { value: h.appPath, configurable: true });
  h.name = 'Cindy';
  h.packaged = false;
  h.makeEnabled = true;
  h.ready = false;
  await mkdir(h.profile);
  await mkdir(path.join(h.appPath, 'drizzle'), { recursive: true });
  await mkdir(path.join(root, 'checkout/config'), { recursive: true });
  await writeFile(
    path.join(root, 'checkout/config/endpoint.json'),
    JSON.stringify({
      schemaVersion: 1,
      region: 'global',
      authApiBaseUrl: 'https://auth.example.invalid',
    }),
  );
  await writeFile(
    path.join(h.appPath, 'drizzle', '0000_base.sql'),
    'CREATE TABLE sample(id TEXT);',
  );
  const executable = path.join(root, 'electron.exe');
  await writeFile(executable, 'fixture');
  Object.defineProperty(process, 'execPath', {
    value: executable,
    configurable: true,
    writable: true,
  });
  process.argv = [executable, h.appPath];
  h.live = new Set([process.pid]);
  vi.spyOn(process, 'kill').mockImplementation((pid) => {
    if (!h.live.has(Number(pid))) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
    return true;
  });
  for (const key of [
    'CINDY_VERSION_PROFILE',
    'CINDY_VERSION_LAUNCH',
    'CINDY_VERSION_FORWARD_ARGUMENTS',
    'XDT_USER_DATA_DIR',
    'XDT_DEVICE_ID_OVERRIDE',
    'XDT_SCHEDULER_PASSIVE',
    'XDT_ENDPOINT_MANIFEST_FILE',
    'XDT_ENDPOINTS_CDN',
    'XDT_DESKTOP_DEV_MODE',
    'XDT_DISABLE_GLOBAL_SHORTCUTS',
  ])
    vi.stubEnv(key, undefined);
  vi.stubEnv('PATH', path.dirname(originalExec));
  store = await import('../versionStore');
  startup = await import('../versionStartup');
  original = {
    protocol: 1,
    profile: { userData: h.profile, appName: 'Cindy', region: 'global', passive: false },
    executable,
    appPath: h.appPath,
    resources: h.appPath,
    development: {
      root: path.join(root, 'checkout'),
      node: originalExec,
      mode: 'remote',
      environment: { PATH: path.dirname(originalExec), XDT_USER_DATA_DIR: h.profile },
    },
  };
});
afterEach(async () => {
  process.argv = originalArgv;
  Object.defineProperty(process, 'execPath', {
    value: originalExec,
    configurable: true,
    writable: true,
  });
  if (originalResourcesPath)
    Object.defineProperty(process, 'resourcesPath', originalResourcesPath);
  else Reflect.deleteProperty(process, 'resourcesPath');
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  if (root)
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 100,
    });
});
function saveOriginal() {
  store.writeVersionJson(path.join(store.versionsRoot(h.profile), 'original.json'), original);
}
async function savePersonalVersion(options: { corrupt?: boolean } = {}) {
  const id = randomUUID();
  const directory = store.versionDirectory(h.profile, id);
  const resources = path.join(directory, 'resources');
  await mkdir(path.join(resources, 'drizzle'), { recursive: true });
  await writeFile(path.join(directory, 'Cindy.exe'), 'personal executable');
  await writeFile(path.join(resources, 'app.asar'), 'personal application');
  await writeFile(
    path.join(resources, 'cindy-version-protocol.json'),
    JSON.stringify({ version: CINDY_VERSION_PROTOCOL }),
  );
  await writeFile(
    path.join(resources, 'drizzle', '0000_base.sql'),
    await readFile(path.join(h.appPath, 'drizzle', '0000_base.sql')),
  );
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  store.writeVersionJson(path.join(directory, 'version.json'), {
    protocol: 1,
    id,
    profile: original.profile,
    title: 'Blue background',
    commit: 'a'.repeat(40),
    builtAt: '2026-09-17T20:00:00.000+08:00',
    platform: process.platform,
    arch: process.arch,
    executable: 'Cindy.exe',
    resources: 'resources',
    executableHash: digest(options.corrupt ? 'something else' : 'personal executable'),
    applicationHash: digest('personal application'),
    migrationHash: store.migrationIdentity(path.join(h.appPath, 'drizzle')),
  });
  return { id, executable: path.join(directory, 'Cindy.exe') };
}
function armReadyOnNextTurn() {
  const fired = vi.fn(() => {
    h.ready = true;
  });
  setImmediate(fired);
  return fired;
}
function launchRequest(patch: Partial<import('../versionStartup').VersionLaunchRequest> = {}) {
  const value: import('../versionStartup').VersionLaunchRequest = {
    protocol: 1,
    id: randomUUID(),
    profile: original.profile,
    parentPid: 44001,
    helperExecutable: process.execPath,
    helperAppPath: h.appPath,
    targetId: 'original',
    fallbackId: 'original',
    createdAt: Date.now(),
    state: 'starting',
    ...patch,
  };
  store.writeVersionJson(startup.versionRequestPath(h.profile, value.id), value);
  return value;
}
describe('one original version type for Dev and installed Cindy', () => {
  it('keeps one launch-event buffer when early callers and startup both install it', async () => {
    const { app } = await import('electron');
    startup.bufferCindyVersionOpenEvents();
    startup.bufferCindyVersionOpenEvents();
    startup.prepareCindyVersionStartup();
    for (const event of ['open-url', 'open-file']) {
      const added = vi.mocked(app.on).mock.calls.filter(([name]) => name === event);
      const removed = vi.mocked(app.removeListener).mock.calls.filter(([name]) => name === event);
      expect(added).toHaveLength(3);
      expect(removed).toHaveLength(3);
      expect(new Set(added.map(([, listener]) => listener)).size).toBe(1);
    }
  });
  it('does nothing beyond normal startup when no personal version exists', async () => {
    startup.prepareCindyVersionStartup();
    expect(await startup.dispatchCindyVersionStartup()).toBe(false);
    expect(startup.getCurrentCindyVersionId()).toBe('original');
    expect(fs.existsSync(store.versionsRoot(h.profile))).toBe(false);
    expect(h.spawn).not.toHaveBeenCalled();
  });
  it('captures Dev as the original and keeps full Forge/Vite return information without credentials', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'fake-never-persist');
    vi.stubEnv('NODE_OPTIONS', '--require private-hook');
    vi.stubEnv('XDT_DISABLE_GLOBAL_SHORTCUTS', '1');
    const value = await startup.rememberOriginalVersion(originalExec);
    expect(value.version).toBe('0.1.99');
    expect(store.readOriginalVersion(h.profile)?.version).toBe('0.1.99');
    expect(value.development).toMatchObject({
      root: path.join(root, 'checkout'),
      node: originalExec,
      mode: 'remote',
      capabilities: { 'dev-environment-overrides': true },
    });
    expect(value.development?.environment).not.toHaveProperty('OPENAI_API_KEY');
    expect(value.development?.environment).not.toHaveProperty('NODE_OPTIONS');
    expect(value.development?.environmentOverrides).toMatchObject({ XDT_DISABLE_GLOBAL_SHORTCUTS: '1' });
    expect(store.readOriginalVersion(h.profile)?.development?.environmentOverrides).toMatchObject({
      XDT_DISABLE_GLOBAL_SHORTCUTS: '1',
    });
    expect(JSON.parse(value.profile.endpointSnapshot!.manifestText).authApiBaseUrl).toBe(
      'https://auth.example.invalid',
    );
    expect(store.selectedVersion(h.profile)).toBe('original');
    expect(await startup.dispatchCindyVersionStartup()).toBe(false);
    expect(h.spawn).not.toHaveBeenCalled();
  });
  it('does not persist an inactive shortcut override', async () => {
    vi.stubEnv('XDT_DISABLE_GLOBAL_SHORTCUTS', '0');
    const value = await startup.rememberOriginalVersion(originalExec);
    expect(value.development?.environmentOverrides).toBeUndefined();
    expect(
      store.readOriginalVersion(h.profile)?.development?.environmentOverrides,
    ).toBeUndefined();
  });
  it('rejects a declared endpoint realm that differs from the running original', async () => {
    await writeFile(
      path.join(root, 'checkout/config/endpoint.json'),
      JSON.stringify({
        schemaVersion: 1,
        region: 'cn',
        authApiBaseUrl: 'https://auth.example.invalid',
      }),
    );
    await expect(startup.rememberOriginalVersion(originalExec)).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(h.spawn).not.toHaveBeenCalled();
  });
  it('preserves the original launch request if write admission fails before claim', () => {
    saveOriginal();
    const request = launchRequest();
    const file = startup.versionRequestPath(h.profile, request.id);
    const before = fs.readFileSync(file);
    process.argv.push('--cindy-version-profile=' + h.profile, '--cindy-version-launch=' + request.id);
    const blocked = new Error('HOST_PROFILE_ADOPTED');
    const beforeClaim = vi.fn(() => { throw blocked; });
    expect(() => startup.prepareCindyVersionStartup(beforeClaim)).toThrow(blocked);
    expect(beforeClaim).toHaveBeenCalledWith(h.profile);
    expect(fs.readFileSync(file)).toEqual(before);
    expect(h.spawn).not.toHaveBeenCalled();
  });
  it('pins a validated launch to its original profile and consumes launch arguments before ordinary relaunch', async () => {
    saveOriginal();
    const request = launchRequest();
    process.argv.push(
      '--cindy-version-profile=' + h.profile,
      '--cindy-version-launch=' + request.id,
    );
    const beforeClaim = vi.fn(() => {
      expect(store.readVersionJson(startup.versionRequestPath(h.profile, request.id))).toEqual(request);
    });
    startup.prepareCindyVersionStartup(beforeClaim);
    expect(beforeClaim).toHaveBeenCalledExactlyOnceWith(original.profile.userData);
    expect(h.profile).toBe(original.profile.userData);
    expect(startup.getCurrentCindyVersionId()).toBe('original');
    expect(process.argv.some((arg) => arg.startsWith('--cindy-version-'))).toBe(false);
    expect(store.readVersionJson(startup.versionRequestPath(h.profile, request.id))).toMatchObject({
      claimedPid: process.pid,
    });
    await startup.markCindyVersionReady();
    expect(store.readVersionJson(startup.versionRequestPath(h.profile, request.id))).toMatchObject({
      state: 'ready',
    });
  });
  it.each(['helper', 'launch'])('does not record a version %s PID if profile admission fails', (flag) => {
    saveOriginal();
    const request = launchRequest();
    const requestPath = startup.versionRequestPath(h.profile, request.id);
    process.argv.push(`--cindy-version-profile=${h.profile}`, `--cindy-version-${flag}=${request.id}`);
    const denied = new Error('profile not writable');
    const beforeClaim = vi.fn(() => { throw denied; });
    expect(() => startup.prepareCindyVersionStartup(beforeClaim)).toThrow(denied);
    expect(beforeClaim).toHaveBeenCalledExactlyOnceWith(original.profile.userData);
    expect(store.readVersionJson(requestPath)).toEqual(request);
  });
  it('allows Forge hot reload to reuse its running Dev supervisor without replaying the switch', async () => {
    saveOriginal();
    h.live.add(45003);
    const value = launchRequest({
      state: 'ready',
      claimedPid: 45004,
      helperPid: 45003,
      createdAt: 1,
    });
    vi.stubEnv('CINDY_VERSION_PROFILE', h.profile);
    vi.stubEnv('CINDY_VERSION_LAUNCH', value.id);
    startup.prepareCindyVersionStartup();
    expect(process.env.CINDY_VERSION_LAUNCH).toBeUndefined();
    expect(await startup.dispatchCindyVersionStartup()).toBe(false);
    expect(h.spawn).not.toHaveBeenCalled();
  });
  it('preserves the profile keychain identity and rejects a conflicting launch identity', async () => {
    saveOriginal();
    await writeFile(path.join(h.profile, 'keychain-identity'), 'CindyDev\n');
    const first = launchRequest();
    process.argv.push('--cindy-version-profile=' + h.profile, '--cindy-version-launch=' + first.id);
    expect(() => startup.prepareCindyVersionStartup()).toThrow();
    const second = launchRequest({
      profile: { ...original.profile, appName: 'CindyDev', deviceId: 'dev-test' },
    });
    process.argv = [
      process.execPath,
      h.appPath,
      '--cindy-version-profile=' + h.profile,
      '--cindy-version-launch=' + second.id,
    ];
    startup.prepareCindyVersionStartup();
    expect(h.name).toBe('CindyDev');
    expect(process.env.XDT_DEVICE_ID_OVERRIDE).toBe('dev-test');
  });
  it('uses the existing instance activation path instead of repeatedly launching the selected personal version', async () => {
    saveOriginal();
    h.live.add(45003);
    store.writeVersionJson(path.join(store.versionsRoot(h.profile), 'active.json'), {
      pid: 45003,
      id: randomUUID(),
      scope: 'profile',
    });
    await store.selectVersion(h.profile, randomUUID());
    expect(await startup.dispatchCindyVersionStartup()).toBe(false);
    expect(h.spawn).not.toHaveBeenCalled();
    expect((await import('../versionRuntimeIdentity')).getCindyVersionLockScope()).toBe('profile');
  });
  it.each([false, true])(
    'exits after the active personal executable acknowledges an unadorned launch (Make enabled=%s)',
    async (makeEnabled) => {
      h.makeEnabled = makeEnabled;
      h.packaged = true;
      delete original.development;
      saveOriginal();
      const personal = await savePersonalVersion();
      const active = 45003;
      h.live.add(active);
      store.writeVersionJson(path.join(store.versionsRoot(h.profile), 'active.json'), {
        pid: active,
        id: personal.id,
        scope: 'profile',
        windowsTaskbarActivation: 1,
      });
      process.argv = [process.execPath];
      const launch = vi.fn((resolveExecutable: () => string, pid: number) => {
        expect(resolveExecutable()).toBe(fs.realpathSync(personal.executable));
        expect(pid).toBe(active);
        return true;
      });
      expect(await startup.dispatchCindyVersionStartup(launch)).toBe(true);
      expect(launch).toHaveBeenCalledOnce();
      expect(h.exit).toHaveBeenCalledExactlyOnceWith(0);
      expect(h.spawn).not.toHaveBeenCalled();
    },
  );
  it.each(['same directory', 'different directory', 'inherited launch request'])(
    'resolves a read-only taskbar relay profile for %s',
    async (target) => {
      const physicalProfile = h.profile;
      const profileAlias = path.join(root, 'profile-alias');
      await symlink(physicalProfile, profileAlias, process.platform === 'win32' ? 'junction' : 'dir');
      h.profile = profileAlias;
      original.profile.userData = profileAlias;
      h.packaged = true;
      delete original.development;
      saveOriginal();
      const personal = await savePersonalVersion();
      const executable = fs.realpathSync(personal.executable);
      const inherited = target === 'inherited launch request' ? launchRequest({ targetId: personal.id }) : null;
      if (inherited) {
        vi.stubEnv('CINDY_VERSION_PROFILE', profileAlias);
        vi.stubEnv('CINDY_VERSION_LAUNCH', inherited.id);
      }
      if (target === 'different directory') {
        const otherProfile = path.join(root, 'other-profile');
        await mkdir(otherProfile);
        const file = path.join(store.versionDirectory(profileAlias, personal.id), 'version.json');
        const record = store.readPersonalVersion(profileAlias, personal.id);
        store.writeVersionJson(file, { ...record, profile: { ...record.profile, userData: otherProfile } });
      }
      h.profile = path.join(root, 'default-profile');
      process.execPath = executable;
      process.argv = [executable, '--cindy-version-taskbar-activation'];
      if (target === 'different directory') {
        expect(() => startup.resolveWindowsPersonalActivationProfile()).toThrow('unavailable');
      } else {
        expect(startup.resolveWindowsPersonalActivationProfile()).toBe(profileAlias);
      }
      expect(startup.getCurrentCindyVersionId()).toBe('original');
      expect(h.profile).toBe(path.join(root, 'default-profile'));
      if (inherited) expect(store.readVersionJson(startup.versionRequestPath(profileAlias, inherited.id))).toEqual(inherited);
    },
  );
  it.each(['older version', 'argument', 'explicit restore', 'no acknowledgement', 'bad digest'])(
    'retains normal arbitration for %s without exiting early',
    async (reason) => {
      h.packaged = true;
      delete original.development;
      saveOriginal();
      const personal = await savePersonalVersion({ corrupt: reason === 'bad digest' });
      const active = 45003;
      h.live.add(active);
      store.writeVersionJson(path.join(store.versionsRoot(h.profile), 'active.json'), {
        pid: active,
        id: personal.id,
        scope: 'profile',
        ...(reason === 'older version' ? {} : { windowsTaskbarActivation: 1 }),
      });
      process.argv = [process.execPath];
      if (reason === 'argument') process.argv.push('cindy://focus/test');
      if (reason === 'explicit restore') process.argv.push('--cindy-version-original');
      const run = vi.fn((_exe: string) => false);
      const launch = (resolveExecutable: () => string) => run(resolveExecutable());
      expect(await startup.dispatchCindyVersionStartup(launch)).toBe(false);
      if (reason === 'no acknowledgement') {
        expect(run).toHaveBeenCalledExactlyOnceWith(fs.realpathSync(personal.executable));
      } else {
        expect(run).not.toHaveBeenCalled();
      }
      expect(h.exit).not.toHaveBeenCalled();
      expect((await import('../versionRuntimeIdentity')).getCindyVersionLockScope()).toBe('profile');
    },
  );
  it.each(['different-executable', 'different-app', 'expired', 'cancelled'])(
    'rejects %s handoffs before opening a profile',
    (failure) => {
      saveOriginal();
      const value = launchRequest(
        failure === 'expired'
          ? { createdAt: 1 }
          : failure === 'cancelled'
            ? { state: 'cancelled' }
            : {},
      );
      if (failure === 'different-executable') {
        original.executable = path.join(root, 'other.exe');
        saveOriginal();
      }
      if (failure === 'different-app') h.appPath = path.join(root, 'different-checkout');
      process.argv.push(
        '--cindy-version-profile=' + h.profile,
        '--cindy-version-launch=' + value.id,
      );
      expect(() => startup.prepareCindyVersionStartup()).toThrow();
      expect(h.spawn).not.toHaveBeenCalled();
    },
  );
  it('refuses a conflicting switch when activity appears while the helper starts', async () => {
    saveOriginal();
    h.spawn.mockImplementation((_command, args: string[]) => {
      const child = new EventEmitter() as EventEmitter & { pid: number; unref(): void };
      child.pid = 45001;
      child.unref = () => {};
      h.live.add(child.pid);
      queueMicrotask(() => {
        const id = args
          .find((arg) => arg.startsWith('--cindy-version-helper='))!
          .split('=')
          .at(-1)!;
        const file = startup.versionRequestPath(h.profile, id);
        store.writeVersionJson(file, {
          ...store.readVersionJson<object>(file),
          helperPid: child.pid,
        });
        child.emit('spawn');
      });
      return child;
    });
    const allowed = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    await expect(startup.startVersionHandoff('original', allowed)).rejects.toMatchObject({
      code: 'busy',
    });
    expect(h.quit).not.toHaveBeenCalled();
    expect(startup.isCindyVersionSwitching()).toBe(false);
    expect(store.selectedVersion(h.profile)).toBe('original');
  });
  it('starts the original Dev through the complete existing runner and retains its PTY until exit', async () => {
    vi.stubEnv('DISPLAY', ':8');
    vi.stubEnv('WAYLAND_DISPLAY', 'wayland-1');
    vi.stubEnv('XDG_RUNTIME_DIR', '/run/user/1000');
    vi.stubEnv('DBUS_SESSION_BUS_ADDRESS', 'unix:path=/run/user/1000/bus');
    original.development!.environmentOverrides = { XDT_DISABLE_GLOBAL_SHORTCUTS: '1' };
    saveOriginal();
    const value = launchRequest({ state: 'pending' });
    process.argv.push('--cindy-version-profile=' + h.profile, '--cindy-version-helper=' + value.id);
    let onExit!: () => void;
    const kill = vi.fn(() => onExit());
    h.pty.mockImplementation((_node, _args, options) => {
      expect(options.env.CINDY_VERSION_LAUNCH).toBe(value.id);
      expect(options.env).toMatchObject({
        DISPLAY: ':8',
        WAYLAND_DISPLAY: 'wayland-1',
        XDG_RUNTIME_DIR: '/run/user/1000',
        DBUS_SESSION_BUS_ADDRESS: 'unix:path=/run/user/1000/bus',
        XDT_DISABLE_GLOBAL_SHORTCUTS: '1',
      });
      queueMicrotask(() => {
        const file = startup.versionRequestPath(h.profile, value.id);
        store.writeVersionJson(file, {
          ...store.readVersionJson<object>(file),
          state: 'ready',
          claimedPid: 45002,
        });
      });
      return {
        onData: vi.fn(),
        onExit: (callback: () => void) => {
          onExit = callback;
        },
        kill,
      };
    });
    startup.prepareCindyVersionStartup();
    const result = startup.dispatchCindyVersionStartup();
    await waitForIo(() => expect(h.pty).toHaveBeenCalledOnce());
    expect(h.pty.mock.calls[0].slice(0, 2)).toEqual([
      originalExec,
      [path.join(root, 'checkout/scripts/desktop-dev-runner.mjs'), 'remote'],
    ]);
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(h.exit).not.toHaveBeenCalled();
    onExit();
    await expect(result).resolves.toBe(true);
    expect(h.exit).toHaveBeenCalledWith(0);
    expect(kill).not.toHaveBeenCalled();
  });
  it('rejects a packaged helper that cannot forward recorded Dev overrides', async () => {
    h.packaged = true;
    original.development = {
      root: path.join(root, 'checkout'),
      node: originalExec,
      mode: 'remote',
      environment: {},
      environmentOverrides: { XDT_DISABLE_GLOBAL_SHORTCUTS: '1' },
    };
    saveOriginal();
    const personal = await savePersonalVersion();
    const item = store.readPersonalVersion(h.profile, personal.id);
    Object.defineProperty(process, 'execPath', {
      value: personal.executable,
      configurable: true,
      writable: true,
    });
    Object.defineProperty(process, 'resourcesPath', {
      value: path.join(store.versionDirectory(h.profile, personal.id), item.resources),
      configurable: true,
    });
    const value = launchRequest({ targetId: personal.id });
    process.argv.push(
      '--cindy-version-profile=' + h.profile,
      '--cindy-version-launch=' + value.id,
    );
    startup.prepareCindyVersionStartup();
    await expect(startup.startVersionHandoff('original')).rejects.toMatchObject({
      code: 'incompatible',
    });
    expect(h.spawn).not.toHaveBeenCalled();
  });
});

describe('startup dispatch stays ahead of Electron ready', () => {
  it.each([false, true])('ignores a compatible retained personal selection while Make is disabled (packaged=%s)', async packaged => {
    h.packaged = packaged;
    h.makeEnabled = false;
    original.migrationHash = store.migrationIdentity(path.join(h.appPath, 'drizzle'));
    saveOriginal();
    const personal = await savePersonalVersion();
    await store.selectVersion(h.profile, personal.id);
    const ready = armReadyOnNextTurn();
    expect(await startup.dispatchCindyVersionStartup()).toBe(false);
    expect(ready).not.toHaveBeenCalled();
    expect(startup.getCurrentCindyVersionId()).toBe('original');
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.exit).not.toHaveBeenCalled();
    expect(store.selectedVersion(h.profile)).toBe(personal.id);
    startup.finishCindyVersionStartup();
    await waitForIo(() => expect(store.selectedVersion(h.profile)).toBe('original'));
    expect(fs.existsSync(personal.executable)).toBe(true);
    expect(fs.existsSync(path.join(store.versionDirectory(h.profile, personal.id), 'resources', 'app.asar'))).toBe(true);
  });
  it('resets a retained selection even when its original record is missing', async () => {
    h.makeEnabled = false;
    const personal = await savePersonalVersion();
    await store.selectVersion(h.profile, personal.id);
    const ready = armReadyOnNextTurn();
    expect(await startup.dispatchCindyVersionStartup()).toBe(false);
    expect(ready).not.toHaveBeenCalled();
    expect(h.spawn).not.toHaveBeenCalled();
    startup.finishCindyVersionStartup();
    await waitForIo(() => expect(store.selectedVersion(h.profile)).toBe('original'));
    expect(fs.existsSync(personal.executable)).toBe(true);
  });
  it.each([false, true])(
    'rejects an outdated selection using the running original before its registry refresh (packaged=%s)',
    async (packaged) => {
      h.packaged = packaged;
      original.migrationHash = store.migrationIdentity(path.join(h.appPath, 'drizzle'));
      saveOriginal();
      const personal = await savePersonalVersion();
      await store.selectVersion(h.profile, personal.id);
      await writeFile(
        path.join(h.appPath, 'drizzle', '0001_upgrade.sql'),
        'ALTER TABLE sample ADD COLUMN name TEXT;',
      );
      const ready = armReadyOnNextTurn();
      expect(await startup.dispatchCindyVersionStartup()).toBe(false);
      expect(ready).not.toHaveBeenCalled();
      expect(h.spawn).not.toHaveBeenCalled();
      expect(h.exit).not.toHaveBeenCalled();
      expect(store.readOriginalVersion(h.profile)?.migrationHash).toBe(original.migrationHash);
      startup.finishCindyVersionStartup();
      await waitForIo(() => {
        expect(store.selectedVersion(h.profile)).toBe('original');
        expect(store.readOriginalVersion(h.profile)?.migrationHash).toBe(
          store.migrationIdentity(path.join(h.appPath, 'drizzle')),
        );
      });
    },
  );
  it('opens the recorded original without yielding, then refreshes the record after the lock', async () => {
    saveOriginal();
    const ready = armReadyOnNextTurn();
    expect(await startup.dispatchCindyVersionStartup()).toBe(false);
    expect(ready).not.toHaveBeenCalled();
    expect(store.readOriginalVersion(h.profile)?.version).toBeUndefined();
    startup.finishCindyVersionStartup();
    await waitForIo(() => expect(store.readOriginalVersion(h.profile)?.version).toBe('0.1.99'));
    expect(
      store.readVersionJson(path.join(store.versionsRoot(h.profile), 'active.json')),
    ).toMatchObject({ pid: process.pid, id: 'original' });
    expect(h.spawn).not.toHaveBeenCalled();
  });
  it('restores the original with --cindy-version-original and persists the choice after the lock', async () => {
    saveOriginal();
    const personal = await savePersonalVersion();
    await store.selectVersion(h.profile, personal.id);
    process.argv.push('--cindy-version-original');
    const ready = armReadyOnNextTurn();
    expect(await startup.dispatchCindyVersionStartup()).toBe(false);
    expect(ready).not.toHaveBeenCalled();
    expect(h.spawn).not.toHaveBeenCalled();
    expect(store.selectedVersion(h.profile)).toBe(personal.id);
    startup.finishCindyVersionStartup();
    await waitForIo(() => expect(store.selectedVersion(h.profile)).toBe('original'));
  });
  it('opens the original in-process when the selected version fails before any real I/O', async () => {
    saveOriginal();
    await store.selectVersion(h.profile, randomUUID());
    const ready = armReadyOnNextTurn();
    expect(await startup.dispatchCindyVersionStartup()).toBe(false);
    expect(ready).not.toHaveBeenCalled();
    expect(h.exit).not.toHaveBeenCalled();
    expect(h.relaunch).not.toHaveBeenCalled();
    startup.finishCindyVersionStartup();
    await waitForIo(() => expect(store.selectedVersion(h.profile)).toBe('original'));
  });
  it.each([
    ['packaged', true],
    ['Dev', false],
  ])(
    'resets the selection and leaves when a %s handoff fails after Electron became ready',
    async (_label, packaged) => {
      saveOriginal();
      const personal = await savePersonalVersion({ corrupt: true });
      await store.selectVersion(h.profile, personal.id);
      h.packaged = packaged;
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      const ready = armReadyOnNextTurn();
      expect(await startup.dispatchCindyVersionStartup()).toBe(true);
      expect(ready).toHaveBeenCalled();
      expect(store.selectedVersion(h.profile)).toBe('original');
      expect(h.spawn).not.toHaveBeenCalled();
      if (packaged) {
        expect(h.relaunch).toHaveBeenCalledWith({
          args: expect.arrayContaining(['--cindy-version-original']),
        });
        expect(h.exit).toHaveBeenCalledWith(0);
      } else {
        expect(h.relaunch).not.toHaveBeenCalled();
        expect(h.exit).toHaveBeenCalledWith(1);
        expect(stderr).toHaveBeenCalledWith(expect.stringContaining('Start Dev again'));
      }
    },
  );
  it('self-verifies a launched personal version synchronously', async () => {
    saveOriginal();
    const personal = await savePersonalVersion();
    Object.defineProperty(process, 'execPath', {
      value: personal.executable,
      configurable: true,
      writable: true,
    });
    const request = launchRequest({ targetId: personal.id });
    process.argv.push(
      '--cindy-version-profile=' + h.profile,
      '--cindy-version-launch=' + request.id,
    );
    startup.prepareCindyVersionStartup();
    expect(startup.getCurrentCindyVersionId()).toBe(personal.id);
    const ready = armReadyOnNextTurn();
    expect(await startup.dispatchCindyVersionStartup()).toBe(false);
    expect(ready).not.toHaveBeenCalled();
    expect(h.spawn).not.toHaveBeenCalled();
  });
  it('blocks custom version launch and profile mutations in Host client mode', async () => {
    saveOriginal();
    const personal = await savePersonalVersion();
    await store.selectVersion(h.profile, personal.id);
    vi.stubEnv('CINDY_HOST_API', 'http://127.0.0.1:43210');

    expect(await startup.dispatchCindyVersionStartup()).toBe(false);
    expect(h.spawn).not.toHaveBeenCalled();
    expect(h.exit).not.toHaveBeenCalled();

    const activePath = path.join(store.versionsRoot(h.profile), 'active.json');
    startup.recordCindyVersionActive();
    startup.finishCindyVersionStartup();
    expect(fs.existsSync(activePath)).toBe(false);
    await expect(startup.startVersionHandoff(personal.id)).rejects.toMatchObject({
      code: 'incompatible',
    });
  });
});
