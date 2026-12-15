import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import net from 'node:net';

import { createNativeBinding } from '../native-binding';
import * as registrationLocks from '../../device-link/crossProcessLock';

const EXT = 'a'.repeat(32);
const HOST = 'com.example.browser';
const dirs: string[] = [];
const servers: net.Server[] = [];
afterEach(async () => {
  await Promise.all(
    servers
      .splice(0)
      .map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  await Promise.all(dirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function fixture() {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-native-binding-'));
  dirs.push(dir);
  const binaryDir = path.join(dir, 'pkg', 'native-host', 'bin');
  await fs.mkdir(path.join(binaryDir, 'darwin-arm64'), { recursive: true });
  await fs.writeFile(
    path.join(binaryDir, 'darwin-arm64', 'cindy-browser-native'),
    'fixture executable',
  );
  const profile = path.join(dir, 'profile');
  await fs.mkdir(profile);
  return { dir, binaryDir, profile, root: path.join(dir, 'native') };
}

describe('native-binding', () => {
  it('skips a linked macOS browser profile during registration and cleanup', async () => {
    const { dir, binaryDir, profile, root } = await fixture();
    const linked = path.join(dir, 'linked');
    const target = path.join(dir, 'target');
    const host = 'com.example.browser';
    const hosts = path.join(target, 'NativeMessagingHosts');
    const file = path.join(hosts, host + '.json');
    await fs.mkdir(hosts, { recursive: true });
    await fs.symlink(target, linked, process.platform === 'win32' ? 'junction' : 'dir');
    const foreign = JSON.stringify({ path: path.join(dir, 'other-binary') });
    await fs.writeFile(file, foreign);
    const options = { hostName: host, binaryDir, root, platform: 'darwin' as const, arch: 'arm64' };
    const onlyLink = createNativeBinding({ ...options, profiles: [linked] });
    expect(await onlyLink.install(18819, [EXT])).toMatchObject({ ok: false, reason: 'NATIVE_PATH_UNSAFE' });
    expect(onlyLink.status()).toBe('unavailable');
    const binding = createNativeBinding({ ...options, profiles: [linked, profile] });
    try {
      expect(await binding.install(18819, [EXT])).toEqual({ ok: true });
      expect(await fs.readFile(file, 'utf8')).toBe(foreign);
      const ordinary = path.join(profile, 'NativeMessagingHosts', host + '.json');
      const manifest = await fs.readFile(ordinary, 'utf8');
      await fs.writeFile(file, manifest);
      await binding.close();
      expect(await fs.readFile(file, 'utf8')).toBe(manifest);
      await expect(fs.access(ordinary)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally { await binding.close(); await onlyLink.close(); }
  });

  it('registers Chrome without creating other macOS browser directories', async () => {
    const { dir: home, binaryDir, root } = await fixture();
    const support = path.join(home, 'Library', 'Application Support');
    const chrome = path.join(support, 'Google', 'Chrome');
    await fs.mkdir(chrome, { recursive: true });
    const binding = createNativeBinding({ hostName: 'com.example.browser', binaryDir, root,
      home, platform: 'darwin', arch: 'arm64' });
    try {
      expect(await binding.install(18819, [EXT])).toEqual({ ok: true });
      expect(binding.status()).toBe('ready');
      const file = path.join(chrome, 'NativeMessagingHosts', 'com.example.browser.json');
      expect(JSON.parse(await fs.readFile(file, 'utf8'))).toMatchObject({
        path: path.join(root, 'cindy-browser-native'), allowed_origins: [`chrome-extension://${EXT}/`],
      });
      expect(await fs.readdir(support)).toEqual(['Google']);
      expect(await fs.readdir(path.dirname(chrome))).toEqual(['Chrome']);
    } finally { await binding.close(); }
  });

  it.each(['discovery', 'registration'] as const)(
    'keeps the new token and registers later browsers when Edge returns EPERM during %s', async (phase) => {
      const { dir: home, binaryDir, root } = await fixture();
      const support = path.join(home, 'Library', 'Application Support');
      const chrome = path.join(support, 'Google', 'Chrome', 'NativeMessagingHosts');
      const edge = path.join(support, 'Microsoft Edge', 'NativeMessagingHosts');
      const brave = path.join(support, 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts');
      for (const dir of [chrome, edge, brave]) await fs.mkdir(path.dirname(dir), { recursive: true });
      const binding = createNativeBinding({ hostName: HOST, binaryDir, root, home,
        platform: 'darwin', arch: 'arm64' });
      const mkdir = fs.mkdir;
      const denied = vi.spyOn(fs, 'mkdir').mockImplementation((async (dir, options) => {
        if (phase === 'registration' && dir === edge) {
          throw Object.assign(new Error('access denied'), { code: 'EPERM' });
        }
        return mkdir(dir, options);
      }) as typeof fs.mkdir);
      const lstat = fs.lstat;
      const discovery = vi.spyOn(fs, 'lstat').mockImplementation((async (dir, options) => {
        if (phase === 'discovery' && dir === path.dirname(edge)) {
          throw Object.assign(new Error('access denied'), { code: 'EPERM' });
        }
        return lstat(dir, options);
      }) as typeof fs.lstat);
      const port = 18819;
      const connection = path.join(root, 'connections', port + '.json');
      try {
        await fs.mkdir(path.dirname(connection), { recursive: true });
        await fs.writeFile(connection, JSON.stringify({ token: 'previous-token', extensionIds: [EXT] }));
        expect(await binding.install(port, [EXT])).toEqual({ ok: true });
        expect(binding.status()).toBe('ready');
        if (phase === 'discovery') {
          expect(discovery).toHaveBeenCalledWith(path.dirname(edge), { bigint: true });
          expect(denied).not.toHaveBeenCalledWith(edge, expect.anything());
        } else {
          expect(denied).toHaveBeenCalledWith(edge, expect.anything());
        }
        await expect(fs.access(path.join(edge, HOST + '.json'))).rejects.toMatchObject({ code: 'ENOENT' });
        for (const dir of [chrome, brave]) {
          expect(JSON.parse(await fs.readFile(path.join(dir, HOST + '.json'), 'utf8')).path)
            .toBe(path.join(root, 'cindy-browser-native'));
        }
        expect(JSON.parse(await fs.readFile(connection, 'utf8'))).toEqual({ token: binding.token, extensionIds: [EXT] });
      } finally { discovery.mockRestore(); denied.mockRestore(); await binding.close(); }
    });

  it('leaves a profile that appears after ownership checks for the next install', async () => {
    const { dir, binaryDir, profile, root } = await fixture();
    const lateProfile = path.join(dir, 'late-profile');
    const foreignManifest = path.join(lateProfile, 'NativeMessagingHosts', HOST + '.json');
    const foreign = JSON.stringify({ path: path.join(dir, 'foreign-binary') });
    const port = 18819;
    const connection = path.join(root, 'connections', port + '.json');
    const binding = createNativeBinding({ hostName: HOST, binaryDir, root,
      profiles: [profile, lateProfile], platform: 'darwin', arch: 'arm64' });
    const rename = fs.rename;
    const publish = vi.spyOn(fs, 'rename').mockImplementation(async (source, target) => {
      await rename(source, target);
      if (target === connection) {
        await fs.mkdir(path.dirname(foreignManifest), { recursive: true });
        await fs.writeFile(foreignManifest, foreign);
      }
    });
    try {
      expect(await binding.install(port, [EXT])).toEqual({ ok: true });
      expect(await fs.readFile(foreignManifest, 'utf8')).toBe(foreign);
      expect(await binding.install(port, [EXT])).toMatchObject({ ok: false, reason: 'NATIVE_HOST_IN_USE' });
    } finally { publish.mockRestore(); await binding.close(); }
  });

  it('reports ENOENT and leaves no registration when all macOS browser profiles are absent', async () => {
    const { dir: home, binaryDir, root } = await fixture();
    const binding = createNativeBinding({ hostName: HOST, binaryDir, root, home,
      platform: 'darwin', arch: 'arm64' });
    const port = 18819;
    expect(await binding.install(port, [EXT])).toMatchObject({ ok: false, reason: 'ENOENT' });
    expect(binding.status()).toBe('unavailable');
    await expect(fs.access(path.join(home, 'Library', 'Application Support'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(path.join(root, 'connections', port + '.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.access(path.join(root, HOST + '.json'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('recovers when a macOS browser becomes writable and skips a denied target', async () => {
    const { dir, binaryDir, profile, root } = await fixture();
    const next = path.join(dir, 'next');
    const absent = path.join(dir, 'absent');
    const host = 'com.example.browser';
    const binding = createNativeBinding({ hostName: host, binaryDir, root,
      profiles: [absent, profile, next], platform: 'darwin', arch: 'arm64' });
    const chmod = fs.chmod;
    const denied = vi.spyOn(fs, 'chmod').mockImplementation(async (target, mode) => {
      if (target === path.join(profile, 'NativeMessagingHosts')) {
        throw Object.assign(new Error('access denied'), { code: 'EPERM' });
      }
      await chmod(target, mode);
    });
    try {
      expect(await binding.install(18819, [EXT])).toMatchObject({ ok: false, reason: 'EPERM' });
      expect(binding.status()).toBe('unavailable');
      await expect(fs.access(path.join(root, 'connections', '18819.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      await fs.mkdir(next);
      expect(await binding.install(18819, [EXT])).toEqual({ ok: true });
      expect(binding.status()).toBe('ready');
      await expect(fs.access(path.join(profile, 'NativeMessagingHosts', host + '.json'))).rejects.toMatchObject({ code: 'ENOENT' });
      expect(JSON.parse(await fs.readFile(path.join(next, 'NativeMessagingHosts', host + '.json'), 'utf8')).path)
        .toBe(path.join(root, 'cindy-browser-native'));
      await fs.rename(next, path.join(dir, 'removed'));
      expect(await binding.install(18819, [EXT])).toMatchObject({ ok: false, reason: 'EPERM' });
      expect(binding.status()).toBe('unavailable');
    } finally { denied.mockRestore(); await binding.close(); }
  });

  it('restores the previous token when every installed macOS browser denies registration', async () => {
    const { dir, binaryDir, profile, root } = await fixture();
    const second = path.join(dir, 'second');
    await fs.mkdir(second);
    const binding = createNativeBinding({ hostName: HOST, binaryDir, root,
      profiles: [profile, second], platform: 'darwin', arch: 'arm64' });
    const chmod = fs.chmod;
    const denied = vi.spyOn(fs, 'chmod').mockImplementation(async (target, mode) => {
      if (target === path.join(profile, 'NativeMessagingHosts') ||
          target === path.join(second, 'NativeMessagingHosts')) {
        throw Object.assign(new Error('access denied'), { code: 'EACCES' });
      }
      await chmod(target, mode);
    });
    const port = 18819;
    const connection = path.join(root, 'connections', port + '.json');
    const previous = JSON.stringify({ token: 'previous-token', extensionIds: [EXT] });
    try {
      await fs.mkdir(path.dirname(connection), { recursive: true });
      await fs.writeFile(connection, previous);
      expect(await binding.install(port, [EXT])).toMatchObject({ ok: false, reason: 'EACCES' });
      expect(binding.status()).toBe('unavailable');
      expect(await fs.readFile(connection, 'utf8')).toBe(previous);
    } finally { denied.mockRestore(); await binding.close(); }
  });

  it('leaves a macOS manifest alone if its ownership could not be read', async () => {
    const { dir, binaryDir, profile, root } = await fixture();
    const host = 'com.example.browser';
    const other = path.join(dir, 'other');
    const file = path.join(other, 'NativeMessagingHosts', host + '.json');
    const foreign = JSON.stringify({ path: path.join(dir, 'other-binary') });
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, foreign);
    const open = fs.open;
    const denied = vi.spyOn(fs, 'open').mockImplementation(async (target, flags, mode) => {
      if (target === file) throw Object.assign(new Error('denied'), { code: 'EACCES' });
      return open(target, flags, mode);
    });
    const binding = createNativeBinding({ hostName: host, binaryDir, root,
      profiles: [other, profile], platform: 'darwin', arch: 'arm64' });
    try {
      expect(await binding.install(18819, [EXT])).toEqual({ ok: true });
      expect(await fs.readFile(file, 'utf8')).toBe(foreign);
      expect(JSON.parse(await fs.readFile(path.join(profile, 'NativeMessagingHosts', host + '.json'), 'utf8')).path)
        .toBe(path.join(root, 'cindy-browser-native'));
    } finally { denied.mockRestore(); await binding.close(); }
  });

  it('cleans other writable macOS registrations when an owned manifest cannot be removed', async () => {
    const { dir, binaryDir, profile, root } = await fixture();
    const host = 'com.example.browser';
    const profiles = [profile, path.join(dir, 'second'), path.join(dir, 'third')];
    for (const p of profiles.slice(1)) await fs.mkdir(p);
    const [deniedFile, writableFile, foreignFile] = profiles.map(p => path.join(p, 'NativeMessagingHosts', host + '.json'));
    const binding = createNativeBinding({ hostName: host, binaryDir, root, profiles, platform: 'darwin', arch: 'arm64' });
    expect(await binding.install(18819, [EXT])).toEqual({ ok: true });
    const foreign = JSON.stringify({ path: path.join(dir, 'new-owner') });
    await fs.writeFile(foreignFile, foreign);
    const remove = fs.rm;
    const denied = vi.spyOn(fs, 'rm').mockImplementation(async (file, options) => {
      if (file === deniedFile) throw Object.assign(new Error('denied'), { code: 'EPERM' });
      await remove(file, options);
    });
    try {
      await binding.close();
      await expect(fs.access(writableFile)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(await fs.readFile(foreignFile, 'utf8')).toBe(foreign);
      expect(await fs.readFile(deniedFile, 'utf8')).toBe(await fs.readFile(path.join(root, host + '.json'), 'utf8'));
    } finally { denied.mockRestore(); }
  });

  it('reports a busy registration as unavailable and installs after the lock is released', async () => {
    const { binaryDir, profile, root } = await fixture();
    const binding = createNativeBinding({ hostName: 'com.example.browser', binaryDir, root,
      profiles: [profile], platform: 'darwin', arch: 'arm64' });
    const lock = vi.spyOn(registrationLocks, 'withSecurityBoundaryLock')
      .mockImplementationOnce(async (_path, _options, work) => work({ held: false, reason: 'busy' }));
    try {
      expect(await binding.install(18819, [EXT])).toMatchObject({ ok: false, reason: 'REGISTRATION_BUSY' });
      expect(binding.status()).toBe('unavailable');
      expect(await binding.install(18819, [EXT])).toEqual({ ok: true });
      expect(binding.status()).toBe('ready');
    } finally { lock.mockRestore(); await binding.close(); }
  });

  it('requires explicit takeover and leaves the new registration intact when the old binding closes', async () => {
    const { binaryDir, profile, root } = await fixture();
    const options = { hostName: 'com.example.browser', binaryDir, root, profiles: [profile],
      platform: 'darwin' as const, arch: 'arm64' };
    const first = createNativeBinding(options);
    expect(await first.install(18818, [EXT])).toEqual({ ok: true });
    const confirmTakeover = vi.fn(async () => true);
    const local = createNativeBinding({ ...options, registrationKey: 'a'.repeat(64), confirmTakeover });
    expect(await local.install(18819, [EXT])).toMatchObject({ ok: false, reason: 'NATIVE_HOST_IN_USE' });
    expect(confirmTakeover).not.toHaveBeenCalled();
    confirmTakeover.mockResolvedValueOnce(false);
    expect(await local.install(18819, [EXT], { takeover: true })).toMatchObject({ ok: false, reason: 'NATIVE_HOST_IN_USE' });
    expect(await local.install(18819, [EXT], { takeover: true })).toEqual({ ok: true });
    expect(confirmTakeover).toHaveBeenCalledTimes(2);
    await first.close();
    const file = path.join(profile, 'NativeMessagingHosts', 'com.example.browser.json');
    expect(JSON.parse(await fs.readFile(file, 'utf8')).path).toBe(path.join(root, 'a'.repeat(64), 'cindy-browser-native'));
    await local.close();
  });

  it.each(['darwin', 'linux'] as const)('checks all %s browser registrations before overwriting any', async (platform) => {
    const { dir, binaryDir, profile, root } = await fixture();
    if (platform === 'linux') {
      await fs.mkdir(path.join(binaryDir, 'linux-arm64'));
      await fs.copyFile(path.join(binaryDir, 'darwin-arm64', 'cindy-browser-native'),
        path.join(binaryDir, 'linux-arm64', 'cindy-browser-native'));
    }
    const otherProfile = path.join(dir, 'other-profile');
    const ours = path.join(root, 'cindy-browser-native');
    const foreign = path.join(dir, 'other-program');
    const cached = path.join(root, 'com.example.browser.json');
    const files = [profile, otherProfile].map(p => path.join(p, 'NativeMessagingHosts', 'com.example.browser.json'));
    await fs.mkdir(root);
    await fs.writeFile(cached, JSON.stringify({ path: ours }));
    for (const [i, file] of files.entries()) {
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, JSON.stringify({ path: i === 0 ? ours : foreign }));
    }
    const confirmTakeover = vi.fn(async () => false);
    const n = createNativeBinding({ hostName: 'com.example.browser', binaryDir, root,
      profiles: [profile, otherProfile], platform, arch: 'arm64', confirmTakeover });
    expect(await n.install(18819, [EXT])).toMatchObject({ ok: false, reason: 'NATIVE_HOST_IN_USE' });
    expect(confirmTakeover).not.toHaveBeenCalled();
    expect(await n.install(18819, [EXT], { takeover: true })).toMatchObject({ ok: false, reason: 'NATIVE_HOST_IN_USE' });
    expect(JSON.parse(await fs.readFile(files[1], 'utf8')).path).toBe(foreign);
    expect(await fs.readFile(cached, 'utf8')).toBe(JSON.stringify({ path: ours }));
    await expect(fs.access(path.join(root, 'connections', '18819.json'))).rejects.toThrow();
    confirmTakeover.mockResolvedValue(true);
    expect(await n.install(18819, [EXT], { takeover: true })).toEqual({ ok: true });
    for (const file of files) expect(JSON.parse(await fs.readFile(file, 'utf8')).path).toBe(ours);
    expect(await n.install(18819, [EXT])).toEqual({ ok: true });
    expect(confirmTakeover).toHaveBeenCalledTimes(2);
    await n.close();
  });

  it.each([false, true])('checks Windows HKCU registrations with an existing Cindy cache: %s', async (cached) => {
    const { dir, binaryDir, root } = await fixture();
    await fs.mkdir(path.join(binaryDir, 'win32-x64'));
    await fs.writeFile(path.join(binaryDir, 'win32-x64', 'cindy-browser-native.exe'), 'fixture');
    const registration = path.join(root, 'com.example.browser.json');
    const foreignManifest = path.join(dir, '其他程序 manifest.json');
    const foreignContent = JSON.stringify({ path: path.join(dir, 'other.exe') });
    await fs.writeFile(foreignManifest, foreignContent);
    if (cached) {
      await fs.mkdir(root);
      await fs.writeFile(registration, JSON.stringify({ path: path.join(root, 'cindy-browser-native.exe') }));
    }
    let registered = [foreignManifest];
    const keys = [
      'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\com.example.browser',
      'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\com.example.browser',
      'HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\com.example.browser',
    ];
    const values = new Map<string, string | null>();
    const run = vi.fn(async (_file: string, args: string[]) => {
      if (args[0] === 'ADD') {
        registered = [registration];
        values.set(args[1] ?? '', registration);
        return {};
      }
      const encoded = args[args.indexOf('-EncodedCommand') + 1];
      if (encoded && Buffer.from(encoded, 'base64').toString('utf16le').includes('pscustomobject'))
        return { stdout: JSON.stringify(keys.map(key => ({ value: values.get(key) ?? null }))) };
      return { stdout: JSON.stringify(registered) };
    });
    const confirmTakeover = vi.fn(async () => false);
    const n = createNativeBinding({ hostName: 'com.example.browser', binaryDir, root,
      platform: 'win32', arch: 'x64', run, confirmTakeover });
    expect(await n.install(18819, [EXT])).toMatchObject({ ok: false, reason: 'NATIVE_HOST_IN_USE' });
    expect(confirmTakeover).not.toHaveBeenCalled();
    expect(await n.install(18819, [EXT], { takeover: true })).toMatchObject({ ok: false, reason: 'NATIVE_HOST_IN_USE' });
    expect(run.mock.calls.filter(([, args]) => args[0] === 'ADD')).toHaveLength(0);
    await expect(fs.access(path.join(root, 'connections', '18819.json'))).rejects.toThrow();
    confirmTakeover.mockResolvedValue(true);
    expect(await n.install(18819, [EXT], { takeover: true })).toEqual({ ok: true });
    expect(run.mock.calls.filter(([, args]) => args[0] === 'ADD')).toHaveLength(3);
    expect(await fs.readFile(foreignManifest, 'utf8')).toBe(foreignContent);
    expect(await n.install(18819, [EXT])).toEqual({ ok: true });
    expect(run.mock.calls.filter(([, args]) => args[0] === 'ADD')).toHaveLength(3);
    expect(confirmTakeover).toHaveBeenCalledTimes(2);
    await n.close();
  });

  it.each([
    { input: 'access-denied', reason: 'EACCES' },
    { input: 'timeout', reason: 'REGISTRY_READ_TIMEOUT' },
    { input: 'malformed', reason: 'REGISTRY_READ_FAILED' },
    { input: 'missing-manifest', reason: 'ENOENT' },
  ])('does not overwrite Windows registrations when the query is $input', async ({ input, reason }) => {
    const { dir, binaryDir, root } = await fixture();
    await fs.mkdir(path.join(binaryDir, 'win32-x64'));
    await fs.writeFile(path.join(binaryDir, 'win32-x64', 'cindy-browser-native.exe'), 'fixture');
    const run = vi.fn(async () => {
      if (input === 'access-denied') throw Object.assign(new Error('denied'), { code: 'EACCES' });
      if (input === 'timeout') throw Object.assign(new Error('deadline'), { killed: true });
      return { stdout: input === 'malformed' ? 'invalid JSON' : JSON.stringify([path.join(dir, 'absent.json')]) };
    });
    const n = createNativeBinding({ hostName: 'com.example.browser', binaryDir, root,
      platform: 'win32', arch: 'x64', run });
    expect(await n.install(18819, [EXT])).toMatchObject({ ok: false, reason });
    await expect(fs.access(path.join(root, 'com.example.browser.json'))).rejects.toThrow();
    await expect(fs.access(path.join(root, 'cindy-browser-native.exe'))).rejects.toThrow();
  });

  it.each([
    ['conflict', 'NATIVE_HOST_IN_USE'],
    ['invalid', 'NATIVE_PATH_UNSAFE'],
    ['unreadable', 'REGISTRY_READ_FAILED'],
  ])('leaves Windows registrations untouched when the native reader reports %s', async (input, reason) => {
    const { dir, binaryDir, root } = await fixture();
    const foreign = path.join(dir, 'foreign.json');
    const content = JSON.stringify({ path: path.join(dir, 'foreign.exe') });
    await fs.writeFile(foreign, content);
    const run = vi.fn(async () => ({ stdout: '[]' }));
    const binding = createNativeBinding({
      hostName: 'com.example.browser', binaryDir, root, platform: 'win32', arch: 'x64', run,
      loadWindowsManifestReader: async () => key => {
        if (!key.includes('BraveSoftware')) return null;
        if (input === 'conflict') return foreign;
        throw new Error(input === 'invalid' ? 'NATIVE_PATH_UNSAFE' : 'read failed');
      },
    });
    expect(await binding.install(18819, [EXT])).toMatchObject({ ok: false, reason });
    expect(run).not.toHaveBeenCalled();
    for (const file of ['com.example.browser.json', path.join('connections', '18819.json')])
      await expect(fs.access(path.join(root, file))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(foreign, 'utf8')).toBe(content);
  });

  it('registers only allowed origins; the private authority never enters the browser manifest', async () => {
    const { binaryDir, profile, root } = await fixture();
    const n = createNativeBinding({
      hostName: 'com.example.browser',
      binaryDir,
      root,
      profiles: [profile],
      platform: 'darwin',
      arch: 'arm64',
    });
    expect(await n.install(18819, [EXT])).toEqual({ ok: true });
    const manifest = JSON.parse(
      await fs.readFile(
        path.join(profile, 'NativeMessagingHosts', 'com.example.browser.json'),
        'utf8',
      ),
    );
    expect(manifest).toMatchObject({
      name: 'com.example.browser',
      type: 'stdio',
      allowed_origins: ['chrome-extension://' + EXT + '/'],
      path: path.join(root, 'cindy-browser-native'),
    });
    expect(JSON.stringify(manifest)).not.toContain(n.token);
    if (process.platform !== 'win32') {
      expect((await fs.stat(path.join(root, 'connections', '18819.json'))).mode & 0o777).toBe(
        0o600,
      );
      expect((await fs.stat(root)).mode & 0o777).toBe(0o700);
    }
    expect(await fs.readFile(path.join(root, 'cindy-browser-native'), 'utf8')).toBe(
      'fixture executable',
    );
    expect(n.status()).toBe('ready');
    await n.close();
    await expect(fs.access(path.join(root, 'connections', '18819.json'))).rejects.toThrow();
  });

  it('closing one binding keeps another instance authority on the same reused port', async () => {
    const { binaryDir, profile, root } = await fixture();
    const opts = {
      hostName: 'com.example.browser',
      binaryDir,
      root,
      profiles: [profile],
      platform: 'darwin' as const,
      arch: 'arm64',
    };
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const port = (server.address() as net.AddressInfo).port;
    const a = createNativeBinding(opts);
    const b = createNativeBinding(opts);
    await a.install(port, [EXT]);
    await b.install(port, [EXT]);
    await a.close();
    expect(
      JSON.parse(await fs.readFile(path.join(root, 'connections', `${port}.json`), 'utf8')).token,
    ).toBe(b.token);
    await b.close();
  });

  it('keeps the extension ids of other running Cindys in the shared manifest', async () => {
    const { binaryDir, profile, root } = await fixture();
    const opts = {
      hostName: 'com.example.browser',
      binaryDir,
      root,
      profiles: [profile],
      platform: 'darwin' as const,
      arch: 'arm64',
    };
    const listen = async () => {
      const server = net.createServer();
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      servers.push(server);
      return (server.address() as net.AddressInfo).port;
    };
    const other = 'b'.repeat(32);
    const first = createNativeBinding(opts);
    const second = createNativeBinding(opts);
    await first.install(await listen(), [EXT]);
    await second.install(await listen(), [other]);
    const manifest = JSON.parse(
      await fs.readFile(
        path.join(profile, 'NativeMessagingHosts', 'com.example.browser.json'),
        'utf8',
      ),
    );
    expect([...manifest.allowed_origins].sort()).toEqual(
      ['chrome-extension://' + EXT + '/', 'chrome-extension://' + other + '/'].sort(),
    );
    await first.close();
    await second.close();
  });

  it('withdraws the browser registration only after the last running Cindy closes', async () => {
    const { binaryDir, profile, root } = await fixture();
    const opts = {
      hostName: 'com.example.browser',
      binaryDir,
      root,
      profiles: [profile],
      platform: 'darwin' as const,
      arch: 'arm64',
    };
    const registration = path.join(profile, 'NativeMessagingHosts', 'com.example.browser.json');
    const listen = async () => {
      const server = net.createServer();
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      servers.push(server);
      return (server.address() as net.AddressInfo).port;
    };
    const releasePort = await listen();
    const devPort = await listen();
    const release = createNativeBinding(opts);
    const dev = createNativeBinding(opts);
    await release.install(releasePort, [EXT]);
    await dev.install(devPort, [EXT]);
    await dev.close();
    await expect(fs.access(registration)).resolves.toBeUndefined();
    await release.close();
    await expect(fs.access(registration)).rejects.toThrow();
  });

  it('ignores and clears the connection file a crashed Cindy left behind', async () => {
    const { binaryDir, profile, root } = await fixture();
    const opts = {
      hostName: 'com.example.browser',
      binaryDir,
      root,
      profiles: [profile],
      platform: 'darwin' as const,
      arch: 'arm64',
    };
    const registration = path.join(profile, 'NativeMessagingHosts', 'com.example.browser.json');
    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const port = (server.address() as net.AddressInfo).port;
    const closed = net.createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const deadPort = (closed.address() as net.AddressInfo).port;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const live = createNativeBinding(opts);
    await live.install(port, [EXT]);
    await fs.writeFile(
      path.join(root, 'connections', `${deadPort}.json`),
      JSON.stringify({ token: 'x'.repeat(64) }),
    );
    await live.close();
    await expect(fs.access(registration)).rejects.toThrow();
    await expect(fs.access(path.join(root, 'connections', `${deadPort}.json`))).rejects.toThrow();
  });

  it('Windows registration uses only current-user fixed registry keys and argv', async () => {
    const { dir, binaryDir } = await fixture();
    await fs.mkdir(path.join(binaryDir, 'win32-x64'), { recursive: true });
    await fs.writeFile(path.join(binaryDir, 'win32-x64', 'cindy-browser-native.exe'), 'fixture');
    const run = vi.fn(async (file: string, _args: string[]) => {
      if (file.endsWith('powershell.exe')) throw Object.assign(new Error('deadline'), { killed: true });
    });
    const n = createNativeBinding({
      hostName: 'com.example.browser',
      binaryDir,
      root: path.join(dir, 'native'),
      platform: 'win32',
      arch: 'x64',
      env: { SystemRoot: 'C:\\Windows' },
      loadWindowsManifestReader: async () => {
        const lockPath = path.join(dir, 'native', 'com.example.browser.lock');
        await registrationLocks.withSecurityBoundaryLock(lockPath, { label: 'competing installer', waitMs: 0 }, async lock => {
          expect(lock.held).toBe(true);
        });
        return () => null;
      },
      run,
    });
    expect((await n.install(18819, [EXT])).ok).toBe(true);
    const writes = run.mock.calls.filter(([, args]) => args[0] === 'ADD');
    expect(writes).toHaveLength(3);
    for (const [, args, opts] of writes as unknown as Array<
      [string, string[], { windowsHide: boolean }]
    >) {
      expect(args[0]).toBe('ADD');
      expect(args[1]).toMatch(/^HKCU\\Software\\/);
      expect(args.at(-1)).toBe('/f');
      expect(opts.windowsHide).toBe(true);
    }
    await n.close();
  });

  it('fails closed when the executable is absent or the registration directory is a symlink', async () => {
    const { dir, binaryDir, profile } = await fixture();
    const link = path.join(dir, 'link');
    await fs.symlink(profile, link, process.platform === 'win32' ? 'junction' : 'dir');
    const linked = createNativeBinding({
      hostName: 'com.example.browser',
      binaryDir,
      root: link,
      profiles: [profile],
      platform: 'darwin',
      arch: 'arm64',
    });
    expect(await linked.install(18819, [EXT])).toMatchObject({
      ok: false,
      error: 'NATIVE_BINDING_UNAVAILABLE',
    });
    expect(linked.status()).toBe('unavailable');
    const missing = createNativeBinding({
      hostName: 'com.example.browser',
      binaryDir: path.join(dir, 'nowhere'),
      root: path.join(dir, 'native2'),
      profiles: [profile],
      platform: 'darwin',
      arch: 'arm64',
    });
    expect(await missing.install(18819, [EXT])).toMatchObject({ ok: false, reason: 'NATIVE_BINARY_MISSING' });
    expect(missing.status()).toBe('unavailable');
    await expect(fs.access(path.join(dir, 'native2', 'connections', '18819.json'))).rejects.toThrow();
  });
});

describe('native-binding · 准入复核', () => {
  it('stops before any write and removes its own temporary file when admission is withdrawn', async () => {
    const { binaryDir, profile, root } = await fixture();
    const options = { hostName: 'com.example.browser', binaryDir, root, profiles: [profile],
      platform: 'darwin' as const, arch: 'arm64' };
    let allow = false;
    const held = createNativeBinding({ ...options, admit: () => { if (!allow) throw new Error('profile held'); } });
    expect(await held.install(18830, [EXT])).toMatchObject({ ok: false, reason: 'ADMISSION_REFUSED' });
    expect(await fs.stat(root).catch(() => null)).toBeNull();
    expect(await fs.stat(path.join(profile, 'NativeMessagingHosts')).catch(() => null)).toBeNull();

    allow = true;
    const writeFile = fs.writeFile;
    const writeSpy = vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, options) => {
      await writeFile(file, data, options);
      if (String(file).includes('18831.json.') && String(file).endsWith('.tmp')) allow = false;
    });
    const partial = createNativeBinding(options);
    try {
      expect(await partial.install(18831, [EXT], { admit: () => {
        if (!allow) throw new Error('activation cancelled');
      } })).toMatchObject({ ok: false, reason: 'ADMISSION_REFUSED' });
    } finally {
      writeSpy.mockRestore();
    }
    expect(allow).toBe(false);
    expect(partial.status()).toBe('unavailable');
    const pending = await fs.readdir(path.join(root, 'connections')).catch(() => [] as string[]);
    expect(pending.filter((name) => name.includes('.tmp'))).toEqual([]);
    expect(await fs.stat(path.join(root, 'connections', '18831.json')).catch(() => null)).toBeNull();
    expect(await fs.stat(path.join(profile, 'NativeMessagingHosts', 'com.example.browser.json')).catch(() => null)).toBeNull();
    expect(await fs.stat(path.join(root, 'com.example.browser.json')).catch(() => null)).toBeNull();
  });

  it('stops before chmod on lstat revocation and before publishing the formal lock on candidate open revocation', async () => {
    const { binaryDir, profile, root } = await fixture();
    const options = { hostName: 'com.example.browser', binaryDir, root, profiles: [profile],
      platform: 'darwin' as const, arch: 'arm64' };

    let allow = true;
    let chmodAfterRevoke = 0;
    const realLstat = fs.lstat;
    const realChmod = fs.chmod;
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(async (target, opts) => {
      const result = await realLstat(target, opts as Parameters<typeof fs.lstat>[1]);
      if (allow && String(target) === root) allow = false;
      return result;
    });
    const chmodSpy = vi.spyOn(fs, 'chmod').mockImplementation(async (target, mode) => {
      if (!allow) chmodAfterRevoke += 1;
      return realChmod(target, mode);
    });
    const binding1 = createNativeBinding(options);
    try {
      expect(await binding1.install(18832, [EXT], {
        admit: () => { if (!allow) throw new Error('held during lstat'); },
      })).toMatchObject({ ok: false, reason: 'ADMISSION_REFUSED' });
    } finally {
      lstatSpy.mockRestore();
      chmodSpy.mockRestore();
    }
    expect(allow).toBe(false);
    expect(chmodAfterRevoke).toBe(0);

    allow = true;
    let linkAfterRevoke = 0;
    const realOpen = fs.open;
    const realLink = fs.link;
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (target, flags, mode) => {
      const fh = await realOpen(target, flags, mode);
      if (allow && String(target).includes('com.example.browser.lock.candidate-')) allow = false;
      return fh;
    });
    const linkSpy = vi.spyOn(fs, 'link').mockImplementation(async (existingPath, newPath) => {
      if (!allow) linkAfterRevoke += 1;
      return realLink(existingPath, newPath);
    });
    const binding2 = createNativeBinding(options);
    try {
      expect(await binding2.install(18833, [EXT], {
        admit: () => { if (!allow) throw new Error('held during lock candidate open'); },
      })).toMatchObject({ ok: false, reason: 'ADMISSION_REFUSED' });
    } finally {
      openSpy.mockRestore();
      linkSpy.mockRestore();
    }
    expect(allow).toBe(false);
    expect(linkAfterRevoke).toBe(0);
    expect(await fs.stat(path.join(root, 'com.example.browser.lock')).catch(() => null)).toBeNull();
    const leftovers = await fs.readdir(root).catch(() => [] as string[]);
    expect(leftovers.filter((name) => name.includes('.candidate-'))).toEqual([]);
  });

  it('keeps the external manifest and its backing registration when a first install is refused after the rename', async () => {
    const { dir, binaryDir, profile, root } = await fixture();
    const secondProfile = path.join(dir, 'profile-2');
    await fs.mkdir(secondProfile);
    const firstManifest = path.join(profile, 'NativeMessagingHosts', 'com.example.browser.json');
    const secondManifest = path.join(secondProfile, 'NativeMessagingHosts', 'com.example.browser.json');
    const binary = path.join(root, 'cindy-browser-native');

    let allow = true;
    const realRename = fs.rename;
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      await realRename(oldPath, newPath);
      if (allow && String(newPath) === firstManifest) allow = false;
    });
    const binding = createNativeBinding({
      hostName: 'com.example.browser', binaryDir, root,
      profiles: [profile, secondProfile], platform: 'darwin', arch: 'arm64',
    });
    try {
      expect(await binding.install(18834, [EXT], {
        admit: () => { if (!allow) throw new Error('revoked right after first manifest rename'); },
      })).toMatchObject({ ok: false, reason: 'ADMISSION_REFUSED' });
    } finally {
      renameSpy.mockRestore();
    }
    expect(allow).toBe(false);
    expect(binding.status()).toBe('unavailable');
    expect(await fs.stat(path.join(root, 'connections', '18834.json')).catch(() => null)).toBeNull();
    expect(JSON.parse(await fs.readFile(firstManifest, 'utf8')).path).toBe(binary);
    expect(await fs.stat(secondManifest).catch(() => null)).toBeNull();
    expect(JSON.parse(await fs.readFile(path.join(root, 'com.example.browser.json'), 'utf8')).path)
      .toBe(binary);
    expect((await fs.stat(binary)).isFile()).toBe(true);
  });

  it('preserves another live binding registration when a second install is revoked mid-way', async () => {
    const { dir, binaryDir, profile, root } = await fixture();
    const secondProfile = path.join(dir, 'profile-2');
    await fs.mkdir(secondProfile);
    const firstManifest = path.join(profile, 'NativeMessagingHosts', 'com.example.browser.json');

    const server = net.createServer();
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const livePort = (server.address() as net.AddressInfo).port;
    const live = createNativeBinding({
      hostName: 'com.example.browser', binaryDir, root,
      profiles: [profile], platform: 'darwin', arch: 'arm64',
    });
    expect(await live.install(livePort, [EXT])).toEqual({ ok: true });

    let allow = true;
    const realRename = fs.rename;
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      await realRename(oldPath, newPath);
      if (allow && String(newPath) === firstManifest) allow = false;
    });
    const contender = createNativeBinding({
      hostName: 'com.example.browser', binaryDir, root,
      profiles: [profile, secondProfile], platform: 'darwin', arch: 'arm64',
    });
    try {
      expect(await contender.install(18835, ['b'.repeat(32)], {
        admit: () => { if (!allow) throw new Error('revoked after updating shared manifest'); },
      })).toMatchObject({ ok: false, reason: 'ADMISSION_REFUSED' });
    } finally {
      renameSpy.mockRestore();
    }
    expect(await fs.stat(path.join(root, 'connections', '18835.json')).catch(() => null)).toBeNull();
    expect(JSON.parse(await fs.readFile(path.join(root, 'connections', `${livePort}.json`), 'utf8')).token).toBe(live.token);
    expect(JSON.parse(await fs.readFile(firstManifest, 'utf8')).path).toBe(path.join(root, 'cindy-browser-native'));
    expect(JSON.parse(await fs.readFile(path.join(root, 'com.example.browser.json'), 'utf8')).path).toBe(
      path.join(root, 'cindy-browser-native'),
    );
    await live.close();
  });
});

describe('native-binding · 回滚所有权', () => {
  const registryKeys = [
    'HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\' + HOST,
    'HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\' + HOST,
    'HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\' + HOST,
  ];

  function windowsRegistryFixture(initial: (string | null)[]) {
    const registry = new Map<string, string | null>(
      registryKeys.map((key, index) => [key, initial[index] ?? null]),
    );
    const calls: string[][] = [];
    const run = vi.fn(async (_file: string, args: string[]) => {
      calls.push(args);
      if (args[0] === 'ADD') {
        const valueIndex = args.indexOf('/d');
        registry.set(args[1] ?? '', valueIndex >= 0 ? args[valueIndex + 1] ?? null : null);
        return {};
      }
      if (args[0] === 'DELETE') {
        if (args[2] === '/ve') registry.set(args[1] ?? '', null);
        else registry.delete(args[1] ?? '');
        return {};
      }
      return { stdout: JSON.stringify(registryKeys.map(key => ({ value: registry.get(key) ?? null }))) };
    });
    return { registry, calls, run };
  }

  it('keeps a still-valid connection file and manifests when the same binding is refused mid-retry', async () => {
    const { dir, binaryDir, profile, root } = await fixture();
    const secondProfile = path.join(dir, 'profile-2');
    await fs.mkdir(secondProfile);
    const profiles = [profile, secondProfile];
    const manifests = profiles.map(p => path.join(p, 'NativeMessagingHosts', HOST + '.json'));
    const binding = createNativeBinding({ hostName: HOST, binaryDir, root,
      profiles, platform: 'darwin', arch: 'arm64' });
    expect(await binding.install(18840, [EXT])).toEqual({ ok: true });
    const connection = path.join(root, 'connections', '18840.json');
    const before = await fs.readFile(connection, 'utf8');
    const beforeIdentity = await fs.lstat(connection, { bigint: true });
    const binary = path.join(root, 'cindy-browser-native');

    let allow = true;
    const realReadFile = fs.readFile;
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (target: unknown, options?: unknown) => {
      const result = await (realReadFile as unknown as
        (file: string, opts?: unknown) => Promise<unknown>)(String(target), options);
      if (allow && String(target) === binary) allow = false;
      return result;
    }) as never);
    try {
      expect(await binding.install(18840, [EXT], {
        admit: () => { if (!allow) throw new Error('held after the connection step'); },
      })).toMatchObject({ ok: false, reason: 'ADMISSION_REFUSED' });
    } finally {
      readSpy.mockRestore();
    }
    expect(allow).toBe(false);
    const afterIdentity = await fs.lstat(connection, { bigint: true });
    expect({ dev: afterIdentity.dev, ino: afterIdentity.ino })
      .toEqual({ dev: beforeIdentity.dev, ino: beforeIdentity.ino });
    expect(await fs.readFile(connection, 'utf8')).toBe(before);
    for (const manifest of manifests)
      expect(JSON.parse(await fs.readFile(manifest, 'utf8')).path).toBe(binary);
    expect(JSON.parse(await fs.readFile(path.join(root, HOST + '.json'), 'utf8')).path).toBe(binary);
    expect(binding.status()).toBe('ready');
    await binding.close();
    await expect(fs.access(connection)).rejects.toThrow();
  });

  it('keeps an external successor manifest written during a refused takeover and never restores over it', async () => {
    const { dir, binaryDir, profile, root } = await fixture();
    const secondProfile = path.join(dir, 'profile-2');
    await fs.mkdir(secondProfile);
    const profiles = [profile, secondProfile];
    const manifests = profiles.map(p => path.join(p, 'NativeMessagingHosts', HOST + '.json'));
    const options = { hostName: HOST, binaryDir, root, profiles, platform: 'darwin' as const, arch: 'arm64' };
    const original = createNativeBinding(options);
    expect(await original.install(18841, [EXT])).toEqual({ ok: true });
    const originalBinary = path.join(root, 'cindy-browser-native');
    const originalConnection = path.join(root, 'connections', '18841.json');
    const originalToken = JSON.parse(await fs.readFile(originalConnection, 'utf8')).token;

    const takeoverKey = 'b'.repeat(64);
    const contender = createNativeBinding({ ...options, registrationKey: takeoverKey,
      confirmTakeover: async () => true });
    const contenderBinary = path.join(root, takeoverKey, 'cindy-browser-native');
    const contenderConnection = path.join(root, takeoverKey, 'connections', '18842.json');
    const successor = JSON.stringify({ path: path.join(dir, 'external-writer-binary') });

    let allow = true;
    const realRename = fs.rename;
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      await realRename(oldPath, newPath);
      if (allow && String(newPath) === manifests[0]) {
        allow = false;
        await fs.writeFile(manifests[0], successor);
      }
    });
    try {
      expect(await contender.install(18842, [EXT], {
        takeover: true,
        admit: () => { if (!allow) throw new Error('revoked after the first profile rename'); },
      })).toMatchObject({ ok: false, reason: 'ADMISSION_REFUSED' });
    } finally {
      renameSpy.mockRestore();
    }
    expect(allow).toBe(false);
    expect(await fs.readFile(manifests[0], 'utf8')).toBe(successor);
    expect(JSON.parse(await fs.readFile(manifests[1], 'utf8')).path).toBe(originalBinary);
    expect(JSON.parse(await fs.readFile(path.join(root, HOST + '.json'), 'utf8')).path)
      .toBe(originalBinary);
    expect(await fs.stat(contenderConnection).catch(() => null)).toBeNull();
    expect(await fs.stat(contenderBinary).catch(() => null)).toBeNull();
    expect(contender.status()).toBe('unavailable');
    expect(JSON.parse(await fs.readFile(originalConnection, 'utf8')).token).toBe(originalToken);
    await original.close();
  });

  it('keeps the shared registration and binary when an external manifest still names the refused takeover', async () => {
    const { dir, binaryDir, profile, root } = await fixture();
    const secondProfile = path.join(dir, 'profile-2');
    await fs.mkdir(secondProfile);
    const profiles = [profile, secondProfile];
    const manifests = profiles.map(p => path.join(p, 'NativeMessagingHosts', HOST + '.json'));
    const options = { hostName: HOST, binaryDir, root, profiles, platform: 'darwin' as const, arch: 'arm64' };
    const original = createNativeBinding(options);
    expect(await original.install(18842, [EXT])).toEqual({ ok: true });
    const originalBinary = path.join(root, 'cindy-browser-native');

    const takeoverKey = 'b'.repeat(64);
    const contender = createNativeBinding({ ...options, registrationKey: takeoverKey,
      confirmTakeover: async () => true });
    const contenderBinary = path.join(root, takeoverKey, 'cindy-browser-native');
    const contenderConnection = path.join(root, takeoverKey, 'connections', '18843.json');

    let allow = true;
    const realRename = fs.rename;
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      await realRename(oldPath, newPath);
      if (allow && String(newPath) === manifests[0]) allow = false;
    });
    try {
      expect(await contender.install(18843, [EXT], {
        takeover: true,
        admit: () => { if (!allow) throw new Error('revoked after the first profile rename'); },
      })).toMatchObject({ ok: false, reason: 'ADMISSION_REFUSED' });
    } finally {
      renameSpy.mockRestore();
    }
    expect(allow).toBe(false);
    expect(JSON.parse(await fs.readFile(manifests[0], 'utf8')).path).toBe(contenderBinary);
    expect(JSON.parse(await fs.readFile(manifests[1], 'utf8')).path).toBe(originalBinary);
    expect(JSON.parse(await fs.readFile(path.join(root, HOST + '.json'), 'utf8')).path)
      .toBe(contenderBinary);
    expect((await fs.stat(contenderBinary)).isFile()).toBe(true);
    expect(await fs.stat(contenderConnection).catch(() => null)).toBeNull();
    expect(contender.status()).toBe('unavailable');
    await original.close();
  });

  it('leaves a registry default value written by a later writer untouched during rollback', async () => {
    const { dir, binaryDir, root } = await fixture();
    await fs.mkdir(path.join(binaryDir, 'win32-x64'));
    await fs.writeFile(path.join(binaryDir, 'win32-x64', 'cindy-browser-native.exe'), 'fixture');
    const foreignManifest = path.join(dir, 'foreign.json');
    await fs.writeFile(foreignManifest, JSON.stringify({ path: path.join(dir, 'foreign.exe') }));
    const registration = path.join(root, HOST + '.json');
    const successor = path.join(dir, 'successor', 'manifest.json');
    const { registry, calls, run } = windowsRegistryFixture([foreignManifest, null, null]);
    const key0 = registryKeys[0];
    const binding = createNativeBinding({ hostName: HOST, binaryDir, root, platform: 'win32', arch: 'x64',
      run, confirmTakeover: async () => true,
      loadWindowsManifestReader: async () => key => registry.get(key) ?? null });

    let rewritten = false;
    const result = await binding.install(18843, [EXT], {
      takeover: true,
      admit: () => {
        if (rewritten || registry.get(key0) !== registration) return;
        rewritten = true;
        registry.set(key0, successor);
        throw new Error('successor wrote the key');
      },
    });
    expect(result).toMatchObject({ ok: false, reason: 'ADMISSION_REFUSED' });
    expect(rewritten).toBe(true);
    expect(registry.get(key0)).toBe(successor);
    expect(calls.some(args => args[0] === 'DELETE' && args[1] === key0)).toBe(false);
    expect(calls.some(args => args[0] === 'ADD' && args[1] === key0 &&
      args[args.indexOf('/d') + 1] === successor)).toBe(false);
  });

  it('restores the previous registry default value and only withdraws the default when there was none', async () => {
    const { dir, binaryDir, root } = await fixture();
    await fs.mkdir(path.join(binaryDir, 'win32-x64'));
    await fs.writeFile(path.join(binaryDir, 'win32-x64', 'cindy-browser-native.exe'), 'fixture');
    const foreignManifest = path.join(dir, 'foreign.json');
    await fs.writeFile(foreignManifest, JSON.stringify({ path: path.join(dir, 'foreign.exe') }));
    const registration = path.join(root, HOST + '.json');
    const { registry, calls, run } = windowsRegistryFixture([foreignManifest, null, null]);
    const key0 = registryKeys[0];
    const key1 = registryKeys[1];
    const binding = createNativeBinding({ hostName: HOST, binaryDir, root, platform: 'win32', arch: 'x64',
      run, confirmTakeover: async () => true,
      loadWindowsManifestReader: async () => key => registry.get(key) ?? null });

    const result = await binding.install(18844, [EXT], {
      takeover: true,
      admit: () => { if (registry.get(key1) === registration) throw new Error('held after two ADDs'); },
    });
    expect(result).toMatchObject({ ok: false, reason: 'ADMISSION_REFUSED' });
    expect(registry.get(key0)).toBe(foreignManifest);
    expect(registry.get(key1)).toBeNull();
    expect(calls.some(args => args[0] === 'ADD' && args[1] === key0 &&
      args[args.indexOf('/d') + 1] === foreignManifest)).toBe(true);
    expect(calls.some(args => args[0] === 'DELETE' && args[1] === key1 && args[2] === '/ve')).toBe(true);
    expect(calls.some(args => args[0] === 'DELETE' && args[1] === key0)).toBe(false);
  });

  it('re-reads each registry key so a successor that rewrites the next key mid-rollback survives', async () => {
    const { binaryDir, root } = await fixture();
    await fs.mkdir(path.join(binaryDir, 'win32-x64'));
    await fs.writeFile(path.join(binaryDir, 'win32-x64', 'cindy-browser-native.exe'), 'fixture');
    const registration = path.join(root, HOST + '.json');
    const successor = path.join(root, 'successor.json');
    const { registry, calls, run } = windowsRegistryFixture([null, null, null]);
    const key0 = registryKeys[0];
    const key1 = registryKeys[1];
    const key2 = registryKeys[2];
    let rewritten = false;
    const runWithSuccessor = vi.fn(async (file: string, args: string[]) => {
      if (!rewritten && args[0] === 'DELETE' && args[1] === key2) {
        rewritten = true;
        registry.set(key1, successor);
      }
      return run(file, args);
    });
    const binding = createNativeBinding({ hostName: HOST, binaryDir, root, platform: 'win32', arch: 'x64',
      run: runWithSuccessor, loadWindowsManifestReader: async () => key => registry.get(key) ?? null });

    const result = await binding.install(18845, [EXT], {
      admit: () => {
        if (registry.get(key0) === registration && registry.get(key1) === registration
            && registry.get(key2) === registration) throw new Error('held after all three ADDs');
      },
    });
    expect(result).toMatchObject({ ok: false, reason: 'ADMISSION_REFUSED' });
    expect(rewritten).toBe(true);
    expect(registry.get(key1)).toBe(successor);
    expect(calls.some(args => args[0] === 'DELETE' && args[1] === key1)).toBe(false);
    expect(registry.get(key2)).toBeNull();
    expect(registry.get(key0)).toBeNull();
    expect(calls.some(args => args[0] === 'DELETE' && args[1] === key0 && args[2] === '/ve')).toBe(true);
  });

  it('fails closed before the first ADD when the previous registry values cannot be read', async () => {
    const { binaryDir, root } = await fixture();
    await fs.mkdir(path.join(binaryDir, 'win32-x64'));
    await fs.writeFile(path.join(binaryDir, 'win32-x64', 'cindy-browser-native.exe'), 'fixture');
    const { registry, calls, run } = windowsRegistryFixture([null, null, null]);
    let reads = 0;
    const binding = createNativeBinding({ hostName: HOST, binaryDir, root, platform: 'win32', arch: 'x64',
      run, loadWindowsManifestReader: async () => key => {
        reads += 1;
        if (reads > registryKeys.length) throw new Error('read failed');
        return null;
      } });

    expect(await binding.install(18846, [EXT])).toMatchObject({ ok: false, reason: 'REGISTRY_READ_FAILED' });
    expect(calls.some(args => args[0] === 'ADD')).toBe(false);
    expect([...registry.values()].every(value => value === null)).toBe(true);
    await expect(fs.access(path.join(root, HOST + '.json'))).rejects.toThrow();
  });

  it('does not overwrite the shared registration if it changed between the rollback check and the rename', async () => {
    const { dir, binaryDir, profile, root } = await fixture();
    const secondProfile = path.join(dir, 'profile-2');
    await fs.mkdir(secondProfile);
    const profiles = [profile, secondProfile];
    const manifests = profiles.map(p => path.join(p, 'NativeMessagingHosts', HOST + '.json'));
    const options = { hostName: HOST, binaryDir, root, profiles, platform: 'darwin' as const, arch: 'arm64' };
    const original = createNativeBinding(options);
    expect(await original.install(18847, [EXT])).toEqual({ ok: true });
    const originalBinary = path.join(root, 'cindy-browser-native');
    const registration = path.join(root, HOST + '.json');
    const successor = JSON.stringify({ path: path.join(dir, 'successor-binary') });

    const contender = createNativeBinding({ ...options, registrationKey: 'c'.repeat(64),
      confirmTakeover: async () => true });
    let allow = true;
    const realRename = fs.rename;
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      await realRename(oldPath, newPath);
      if (allow && String(newPath) === registration) allow = false;
    });
    let interfered = false;
    const realWriteFile = fs.writeFile;
    const writeSpy = vi.spyOn(fs, 'writeFile').mockImplementation((async (
      file: unknown, data: unknown, opts?: unknown,
    ) => {
      await (realWriteFile as unknown as (f: string, d: unknown, o?: unknown) => Promise<void>)(
        String(file), data, opts);
      if (!allow && !interfered && String(file).startsWith(registration + '.')
          && String(file).endsWith('.tmp')) {
        interfered = true;
        await fs.writeFile(registration, successor);
      }
    }) as never);
    try {
      expect(await contender.install(18848, [EXT], {
        takeover: true,
        admit: () => { if (!allow) throw new Error('revoked after the shared write'); },
      })).toMatchObject({ ok: false, reason: 'ADMISSION_REFUSED' });
    } finally {
      renameSpy.mockRestore();
      writeSpy.mockRestore();
    }
    expect(allow).toBe(false);
    expect(interfered).toBe(true);
    expect(await fs.readFile(registration, 'utf8')).toBe(successor);
    expect(JSON.parse(await fs.readFile(manifests[0], 'utf8')).path).toBe(originalBinary);
    expect(JSON.parse(await fs.readFile(manifests[1], 'utf8')).path).toBe(originalBinary);
    await original.close();
  });

  it('never deletes an external manifest replaced concurrently after a refused first install', async () => {
    const { dir, binaryDir, profile, root } = await fixture();
    const secondProfile = path.join(dir, 'profile-2');
    await fs.mkdir(secondProfile);
    const profiles = [profile, secondProfile];
    const manifests = profiles.map(p => path.join(p, 'NativeMessagingHosts', HOST + '.json'));
    const binary = path.join(root, 'cindy-browser-native');
    const successor = JSON.stringify({ path: path.join(dir, 'external-writer-binary') });
    const server = net.createServer();
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    servers.push(server);
    const port = (server.address() as net.AddressInfo).port;

    let allow = true;
    const realRename = fs.rename;
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      await realRename(oldPath, newPath);
      if (allow && String(newPath) === manifests[0]) {
        allow = false;
        const replacement = manifests[0] + '.external.tmp';
        await fs.writeFile(replacement, successor);
        await realRename(replacement, manifests[0]);
      }
    });
    const binding = createNativeBinding({ hostName: HOST, binaryDir, root, profiles,
      platform: 'darwin', arch: 'arm64' });
    try {
      expect(await binding.install(port, [EXT], {
        admit: () => { if (!allow) throw new Error('revoked after the first manifest rename'); },
      })).toMatchObject({ ok: false, reason: 'ADMISSION_REFUSED' });
    } finally {
      renameSpy.mockRestore();
    }
    expect(allow).toBe(false);
    expect(await fs.readFile(manifests[0], 'utf8')).toBe(successor);
    await expect(fs.access(path.join(root, HOST + '.json'))).rejects.toThrow();
    await expect(fs.access(binary)).rejects.toThrow();
    await expect(fs.access(path.join(root, 'connections', port + '.json'))).rejects.toThrow();
    expect(binding.status()).toBe('unavailable');
  });

  it('keeps the shared registration and binary when an external manifest cannot be parsed', async () => {
    const { dir, binaryDir, profile, root } = await fixture();
    const secondProfile = path.join(dir, 'profile-2');
    await fs.mkdir(secondProfile);
    const profiles = [profile, secondProfile];
    const manifests = profiles.map(p => path.join(p, 'NativeMessagingHosts', HOST + '.json'));
    const binary = path.join(root, 'cindy-browser-native');

    let allow = true;
    const realRename = fs.rename;
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (oldPath, newPath) => {
      await realRename(oldPath, newPath);
      if (allow && String(newPath) === manifests[0]) {
        allow = false;
        await fs.writeFile(manifests[0], JSON.stringify({ path: path.join(dir, 'external-binary') }));
        await fs.mkdir(path.dirname(manifests[1]), { recursive: true });
        await fs.writeFile(manifests[1], '{not json');
      }
    });
    const binding = createNativeBinding({ hostName: HOST, binaryDir, root, profiles,
      platform: 'darwin', arch: 'arm64' });
    try {
      expect(await binding.install(18853, [EXT], {
        admit: () => { if (!allow) throw new Error('revoked after the first manifest rename'); },
      })).toMatchObject({ ok: false, reason: 'ADMISSION_REFUSED' });
    } finally {
      renameSpy.mockRestore();
    }
    expect(allow).toBe(false);
    expect(JSON.parse(await fs.readFile(path.join(root, HOST + '.json'), 'utf8')).path).toBe(binary);
    expect((await fs.stat(binary)).isFile()).toBe(true);
    expect(await fs.stat(path.join(root, 'connections', '18853.json')).catch(() => null)).toBeNull();
    expect(binding.status()).toBe('unavailable');
  });

  it('settles a registry key whose ADD landed but timed out because it is recorded first', async () => {
    const { binaryDir, root } = await fixture();
    await fs.mkdir(path.join(binaryDir, 'win32-x64'));
    await fs.writeFile(path.join(binaryDir, 'win32-x64', 'cindy-browser-native.exe'), 'fixture');
    const registration = path.join(root, HOST + '.json');
    const { registry, calls, run } = windowsRegistryFixture([null, null, null]);
    const key0 = registryKeys[0];
    const key1 = registryKeys[1];
    let timedOut = false;
    const runWithTimeout = vi.fn(async (file: string, args: string[]) => {
      if (!timedOut && args[0] === 'ADD' && args[1] === key1) {
        timedOut = true;
        registry.set(key1, registration);
        throw Object.assign(new Error('deadline'), { killed: true });
      }
      return run(file, args);
    });
    const binding = createNativeBinding({ hostName: HOST, binaryDir, root, platform: 'win32', arch: 'x64',
      run: runWithTimeout, loadWindowsManifestReader: async () => key => registry.get(key) ?? null });

    expect((await binding.install(18849, [EXT])).ok).toBe(false);
    expect(timedOut).toBe(true);
    expect(registry.get(key1)).toBeNull();
    expect(registry.get(key0)).toBeNull();
    expect(calls.some(args => args[0] === 'DELETE' && args[1] === key1 && args[2] === '/ve')).toBe(true);
  });

  it('keeps the shared registration and binary when the rollback cannot re-read the registry', async () => {
    const { binaryDir, root } = await fixture();
    await fs.mkdir(path.join(binaryDir, 'win32-x64'));
    await fs.writeFile(path.join(binaryDir, 'win32-x64', 'cindy-browser-native.exe'), 'fixture');
    const registration = path.join(root, HOST + '.json');
    const binary = path.join(root, 'cindy-browser-native.exe');
    const { registry, calls, run } = windowsRegistryFixture([null, null, null]);
    let reads = 0;
    const binding = createNativeBinding({ hostName: HOST, binaryDir, root, platform: 'win32', arch: 'x64',
      run, loadWindowsManifestReader: async () => key => {
        reads += 1;
        if (reads > registryKeys.length * 2) throw new Error('registry unavailable');
        return registry.get(key) ?? null;
      } });

    const result = await binding.install(18850, [EXT], {
      admit: () => {
        if (registryKeys.every(name => registry.get(name) === registration))
          throw new Error('held after all three ADDs');
      },
    });
    expect(result).toMatchObject({ ok: false, reason: 'ADMISSION_REFUSED' });
    expect(calls.some(args => args[0] === 'DELETE')).toBe(false);
    expect(JSON.parse(await fs.readFile(registration, 'utf8')).path).toBe(binary);
    expect((await fs.stat(binary)).isFile()).toBe(true);
  });

  it.each([
    ['an empty object', [{}, {}, {}]],
    ['a non-string value', [{ value: 123 }, { value: null }, { value: null }]],
  ])('fails closed when the registry reader answers %s', async (_label, payload) => {
    const { binaryDir, root } = await fixture();
    await fs.mkdir(path.join(binaryDir, 'win32-x64'));
    await fs.writeFile(path.join(binaryDir, 'win32-x64', 'cindy-browser-native.exe'), 'fixture');
    const calls: string[][] = [];
    const run = vi.fn(async (_file: string, args: string[]) => {
      calls.push(args);
      const encoded = args[args.indexOf('-EncodedCommand') + 1];
      const script = encoded ? Buffer.from(encoded, 'base64').toString('utf16le') : '';
      if (script.includes('pscustomobject')) return { stdout: JSON.stringify(payload) };
      return { stdout: JSON.stringify([]) };
    });
    const binding = createNativeBinding({ hostName: HOST, binaryDir, root, platform: 'win32', arch: 'x64', run });

    expect(await binding.install(18851, [EXT])).toMatchObject({ ok: false, reason: 'REGISTRY_READ_FAILED' });
    expect(calls.filter(args => args[0] === 'ADD')).toHaveLength(0);
    await expect(fs.access(path.join(root, HOST + '.json'))).rejects.toThrow();
  });

  it('falls back to win32-x64 on win32-arm64 when win32-arm64 binary is absent', async () => {
    const { binaryDir, root } = await fixture();
    await fs.mkdir(path.join(binaryDir, 'win32-x64'), { recursive: true });
    await fs.writeFile(path.join(binaryDir, 'win32-x64', 'cindy-browser-native.exe'), 'x64-legacy-binary');
    const { run } = windowsRegistryFixture([null, null, null]);
    const binding = createNativeBinding({
      hostName: HOST,
      binaryDir,
      root,
      platform: 'win32',
      arch: 'arm64',
      run,
      loadWindowsManifestReader: async () => () => null,
    });
    try {
      expect(await binding.install(18852, [EXT])).toEqual({ ok: true });
      expect(binding.status()).toBe('ready');
      expect(await fs.readFile(path.join(root, 'cindy-browser-native.exe'), 'utf8')).toBe('x64-legacy-binary');
    } finally {
      await binding.close();
    }
  });

  it('prefers native win32-arm64 over win32-x64 and upgrades existing fallback binary', async () => {
    const { binaryDir, root } = await fixture();
    await fs.mkdir(path.join(binaryDir, 'win32-x64'), { recursive: true });
    await fs.writeFile(path.join(binaryDir, 'win32-x64', 'cindy-browser-native.exe'), 'x64-legacy-binary');
    const { registry, run } = windowsRegistryFixture([null, null, null]);
    const binding = createNativeBinding({
      hostName: HOST,
      binaryDir,
      root,
      platform: 'win32',
      arch: 'arm64',
      run,
      loadWindowsManifestReader: async () => key => registry.get(key) ?? null,
    });
    try {
      expect(await binding.install(18853, [EXT])).toEqual({ ok: true });
      expect(await fs.readFile(path.join(root, 'cindy-browser-native.exe'), 'utf8')).toBe('x64-legacy-binary');

      await fs.mkdir(path.join(binaryDir, 'win32-arm64'), { recursive: true });
      await fs.writeFile(path.join(binaryDir, 'win32-arm64', 'cindy-browser-native.exe'), 'arm64-native-binary');
      expect(await binding.install(18853, [EXT])).toEqual({ ok: true });
      expect(await fs.readFile(path.join(root, 'cindy-browser-native.exe'), 'utf8')).toBe('arm64-native-binary');
    } finally {
      await binding.close();
    }
  });

  it('returns NATIVE_BINARY_MISSING on win32-arm64 when both arm64 and x64 binaries are absent', async () => {
    const { binaryDir, root } = await fixture();
    const { run } = windowsRegistryFixture([null, null, null]);
    const binding = createNativeBinding({
      hostName: HOST,
      binaryDir,
      root,
      platform: 'win32',
      arch: 'arm64',
      run,
      loadWindowsManifestReader: async () => () => null,
    });
    expect(await binding.install(18854, [EXT])).toMatchObject({ ok: false, reason: 'NATIVE_BINARY_MISSING' });
    expect(binding.status()).toBe('unavailable');
  });

  it('fails closed on win32-arm64 when reading native binary fails with EACCES', async () => {
    const { binaryDir, root } = await fixture();
    const arm64Binary = path.join(binaryDir, 'win32-arm64', 'cindy-browser-native.exe');
    await fs.mkdir(path.dirname(arm64Binary), { recursive: true });
    await fs.writeFile(arm64Binary, 'arm64-native-binary');
    await fs.mkdir(path.join(binaryDir, 'win32-x64'), { recursive: true });
    await fs.writeFile(path.join(binaryDir, 'win32-x64', 'cindy-browser-native.exe'), 'x64-legacy-binary');
    const { run } = windowsRegistryFixture([null, null, null]);
    const realReadFile = fs.readFile;
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (target: unknown, ...rest: unknown[]) => {
      if (target === arm64Binary) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return (realReadFile as (...args: unknown[]) => Promise<unknown>)(target, ...rest);
    }) as typeof fs.readFile);
    const binding = createNativeBinding({
      hostName: HOST,
      binaryDir,
      root,
      platform: 'win32',
      arch: 'arm64',
      run,
      loadWindowsManifestReader: async () => () => null,
    });
    try {
      expect(await binding.install(18855, [EXT])).toMatchObject({ ok: false, reason: 'EACCES' });
      await expect(fs.access(path.join(root, 'cindy-browser-native.exe'))).rejects.toThrow();
    } finally {
      readSpy.mockRestore();
      await binding.close();
    }
  });

  it('does not fall back from arm64 to x64 on non-Windows platforms', async () => {
    const { dir, profile, root } = await fixture();
    const binaryDir = path.join(dir, 'x64-only-bin');
    await fs.mkdir(path.join(binaryDir, 'darwin-x64'), { recursive: true });
    await fs.writeFile(path.join(binaryDir, 'darwin-x64', 'cindy-browser-native'), 'darwin-x64-binary');
    const binding = createNativeBinding({
      hostName: HOST,
      binaryDir,
      root,
      profiles: [profile],
      platform: 'darwin',
      arch: 'arm64',
    });
    expect(await binding.install(18856, [EXT])).toMatchObject({ ok: false, reason: 'NATIVE_BINARY_MISSING' });
  });
});
