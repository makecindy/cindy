/**
 * native-binding.test — Native Messaging 注册(从插件时期迁入宿主)的文件系统契约。
 *
 * 测试价值
 * - 生产入口与可观察结果:createNativeBinding().install/close;浏览器 profile 里的 host
 *   manifest 内容、私有连接文件的权限、关闭时只删自己的令牌。
 * - 规则依据:docs/dev-rules/credentials-and-local-storage.md(私有授权不进扩展、不进清单、
 *   0600);协议兼容规则「注册文件布局与插件时期相同」。
 * - 现有覆盖缺口:新模块。
 * - 最小失败输入:注册目录是符号链接;二进制缺失;同端口被另一实例接管后关闭;
 *   撤权发生在同 binding 重试或异 key 接管的中途;注册表默认值被后继写者改写;
 *   回滚前一个键期间下一个键被改写。
 * - tier:unit(临时目录);实测耗时 < 1 秒。
 */

import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import net from 'node:net';

import { createNativeBinding } from '../native-binding';
import * as registrationLocks from '../../device-link/crossProcessLock';

const EXT = 'a'.repeat(32);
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
  // Unit regression: an occupied registration lock must not leave the binding "preparing"
  // forever, otherwise the slot's transient-failure recovery skips it.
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

  // Contract: distinct installed instances cannot overwrite the same system host
  // registration until the owner confirms. Existing cases covered only one shared instance.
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

  // Regression: install() must check every registration it will overwrite (plugin security §1.2).
  // Existing tests covered only a single browser and Cindy's own cached manifest.
  // Minimal inputs: a matching cache/first browser plus a conflicting later browser or HKCU entry.
  // Unit tier: temporary files and an injected registry runner; no real browser or registry changes.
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
    // 安装前的默认值读取(P1-B)要求与三个键对齐的值;冲突查询仍返回旧的字符串数组。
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
    // 同绑定重试时注册表已经指向本文件:不再重复 ADD。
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

  // Unit regression for #11579: native-reader failures must stop installation before publication.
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
    // Windows reports its own permission bits (0o666); owner-only modes are a POSIX property.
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
    // The instance that kept the port is running, so something listens on it.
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

  // Review 2026-10-30 (Codex P2): the shared manifest keeps the sources of every running Cindy.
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

  // Review 2026-10-29: registrations were never withdrawn. Every Cindy on the account shares one,
  // so it may only go once no running Cindy still serves a connection.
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
    // A running Cindy listens on the port its connection file names.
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

  // Review 2026-10-29 (Greptile P2): a crashed Cindy leaves its connection file, which then kept the
  // registration alive for good once another port was in use.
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
    // A port that was just listened on and released: nothing listens on it any more.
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
    // #11579: the native reader must let an install finish even on a machine
    // where the portable PowerShell reader times out on every invocation.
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
        // Another installer can acquire the real registration lock during a cold addon load.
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
    // A missing package cannot heal by rewriting registration files every few seconds.
    expect(await missing.install(18819, [EXT])).toMatchObject({ ok: false, reason: 'NATIVE_BINARY_MISSING' });
    expect(missing.status()).toBe('unavailable');
    await expect(fs.access(path.join(dir, 'native2', 'connections', '18819.json'))).rejects.toThrow();
  });
});

// Regression (#2): installation writes cross awaits. An owner change or profile
// hold that lands mid-install must not leave a registration, a connection file
// or a temporary file behind. Production entry: createNativeBinding().install.
describe('native-binding · 准入复核', () => {
  it('stops before any write and removes its own temporary file when admission is withdrawn', async () => {
    const { binaryDir, profile, root } = await fixture();
    const options = { hostName: 'com.example.browser', binaryDir, root, profiles: [profile],
      platform: 'darwin' as const, arch: 'arm64' };
    let allow = false;
    const held = createNativeBinding({ ...options, admit: () => { if (!allow) throw new Error('profile held'); } });
    expect(await held.install(18830, [EXT])).toMatchObject({ ok: false, reason: 'ADMISSION_REFUSED' });
    // Nothing is even created: the private directory itself is a write.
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
    // The half-written connection file was this call's own temporary file and is gone;
    // the shared browser registration was never touched.
    const pending = await fs.readdir(path.join(root, 'connections')).catch(() => [] as string[]);
    expect(pending.filter((name) => name.includes('.tmp'))).toEqual([]);
    expect(await fs.stat(path.join(root, 'connections', '18831.json')).catch(() => null)).toBeNull();
    expect(await fs.stat(path.join(profile, 'NativeMessagingHosts', 'com.example.browser.json')).catch(() => null)).toBeNull();
    expect(await fs.stat(path.join(root, 'com.example.browser.json')).catch(() => null)).toBeNull();
  });

  // Regression (P1-1): privateDirectory must re-check admission after lstat before chmod,
  // and withSecurityBoundaryLock must propagate admission into candidate open/write/link.
  it('stops before chmod on lstat revocation and before publishing the formal lock on candidate open revocation', async () => {
    const { binaryDir, profile, root } = await fixture();
    const options = { hostName: 'com.example.browser', binaryDir, root, profiles: [profile],
      platform: 'darwin' as const, arch: 'arm64' };

    // 1. Revoke right when privateDirectory's lstat returns: chmod after revocation must be 0.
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

    // 2. Revoke at the lock candidate open boundary: formal lock must never be linked.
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

  // 第 4 轮收敛:外部浏览器目录不受 Cindy 锁保护,一旦写入就不再按路径动它。首次发布外部
  // 清单后被拒时,清单保留,共享注册与 binary 因外部仍指向我们而同步保留,只撤回本次连接。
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
    // 本次连接撤回,但外部清单保留,共享注册与 binary 不能在这时悬空。
    expect(await fs.stat(path.join(root, 'connections', '18834.json')).catch(() => null)).toBeNull();
    expect(JSON.parse(await fs.readFile(firstManifest, 'utf8')).path).toBe(binary);
    expect(await fs.stat(secondManifest).catch(() => null)).toBeNull();
    expect(JSON.parse(await fs.readFile(path.join(root, 'com.example.browser.json'), 'utf8')).path)
      .toBe(binary);
    expect((await fs.stat(binary)).isFile()).toBe(true);
  });

  // Regression (P1-2 ownership boundary): rollback removes only this attempt's own connection file
  // and never removes a shared registration that another live Cindy still owns.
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

// 复审 P1：回滚必须只撤回“本次提交、且当前仍属于本次”的产物。
describe('native-binding · 回滚所有权', () => {
  const HOST = 'com.example.browser';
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

  // P1-A 反例 1：同一 binding、同一端口已生效后再次激活。连接文件内容完全相同，
  // 因此本次没有“新建连接”；撤权时不得把它当成本次产物删除。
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

    // Withdraw admission right after the connection step: the installed binary is read next.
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
    // Identical content is skipped entirely: the file was never republished, so its inode
    // is unchanged and it never became this attempt's artifact.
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

  // P1-A 反例 2(收敛版):外部浏览器目录无法与外部写者串行,接管失败绝不 rename 覆盖
  // 已存在的清单。撤权窗口内外部写者写入的后继内容 100% 保留,只撤回本次新建的连接。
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
        // 外部独立写者在撤权窗口里接管了这份清单。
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
    // 已存在的清单保留现场:后继内容原样,另一个清单仍是原用户。
    expect(await fs.readFile(manifests[0], 'utf8')).toBe(successor);
    expect(JSON.parse(await fs.readFile(manifests[1], 'utf8')).path).toBe(originalBinary);
    // 外部已不再指向 B,共享注册恢复为原用户,不留悬空。
    expect(JSON.parse(await fs.readFile(path.join(root, HOST + '.json'), 'utf8')).path)
      .toBe(originalBinary);
    // 本次新建的连接与二进制随失败撤回。
    expect(await fs.stat(contenderConnection).catch(() => null)).toBeNull();
    expect(await fs.stat(contenderBinary).catch(() => null)).toBeNull();
    expect(contender.status()).toBe('unavailable');
    expect(JSON.parse(await fs.readFile(originalConnection, 'utf8')).token).toBe(originalToken);
    await original.close();
  });

  // 若外部清单仍指向 B,保留冲突现场:共享注册与 B 的二进制都不删,status 诚实为不可用。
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
    // 已存在的清单一律不覆盖:第一个仍指向 B,第二个仍是原用户。
    expect(JSON.parse(await fs.readFile(manifests[0], 'utf8')).path).toBe(contenderBinary);
    expect(JSON.parse(await fs.readFile(manifests[1], 'utf8')).path).toBe(originalBinary);
    // 外部仍指向 B:共享注册与 B 的二进制都保留,避免注册表/清单悬空。
    expect(JSON.parse(await fs.readFile(path.join(root, HOST + '.json'), 'utf8')).path)
      .toBe(contenderBinary);
    expect((await fs.stat(contenderBinary)).isFile()).toBe(true);
    // 但本次新建的连接仍撤回,状态如实为不可用。
    expect(await fs.stat(contenderConnection).catch(() => null)).toBeNull();
    expect(contender.status()).toBe('unavailable');
    await original.close();
  });

  // P1-B：注册表撤回只对“当前默认值仍是本次写入”的键生效。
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
        // A later installer takes the key over between our ADD and our rollback.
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
    // Only the default value is withdrawn; the key itself and its named values stay.
    expect(calls.some(args => args[0] === 'DELETE' && args[1] === key1 && args[2] === '/ve')).toBe(true);
    expect(calls.some(args => args[0] === 'DELETE' && args[1] === key0)).toBe(false);
  });

  // P1-B 交错：回滚逐键补偿。回滚第一个键的 await 内，后继写者改写下一个键；
  // 用循环前快照的旧实现会把后继值当成自己的注册删除。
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
      // 回滚从最后一个键开始;它的 DELETE 期间后继写者占用下一个键。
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
    // 未被改写的键照常撤回默认值。
    expect(registry.get(key2)).toBeNull();
    expect(registry.get(key0)).toBeNull();
    expect(calls.some(args => args[0] === 'DELETE' && args[1] === key0 && args[2] === '/ve')).toBe(true);
  });

  // P1-B：前值读取失败必须在第一个 ADD 之前截止,不能写出无法回滚的注册值。
  it('fails closed before the first ADD when the previous registry values cannot be read', async () => {
    const { binaryDir, root } = await fixture();
    await fs.mkdir(path.join(binaryDir, 'win32-x64'));
    await fs.writeFile(path.join(binaryDir, 'win32-x64', 'cindy-browser-native.exe'), 'fixture');
    const { registry, calls, run } = windowsRegistryFixture([null, null, null]);
    let reads = 0;
    const binding = createNativeBinding({ hostName: HOST, binaryDir, root, platform: 'win32', arch: 'x64',
      run, loadWindowsManifestReader: async () => key => {
        // 冲突查询先逐键读取一次;随后的前值读取失败。
        reads += 1;
        if (reads > registryKeys.length) throw new Error('read failed');
        return null;
      } });

    expect(await binding.install(18846, [EXT])).toMatchObject({ ok: false, reason: 'REGISTRY_READ_FAILED' });
    expect(calls.some(args => args[0] === 'ADD')).toBe(false);
    expect([...registry.values()].every(value => value === null)).toBe(true);
    await expect(fs.access(path.join(root, HOST + '.json'))).rejects.toThrow();
  });

  // 共享注册在锁内恢复时也要复核:临时文件写完、rename 前已被后继写者改掉就保留现场。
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
    // 撤权发生在共享注册提交之后、任何浏览器清单写入之前。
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
      // 只在回滚阶段抢写(撤权后):恢复用的临时文件已落盘,rename 尚未发生。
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
    // 目标已换人:保留后继内容,不用本次的前值覆盖。
    expect(await fs.readFile(registration, 'utf8')).toBe(successor);
    // 外部浏览器清单始终未被本次触碰。
    expect(JSON.parse(await fs.readFile(manifests[0], 'utf8')).path).toBe(originalBinary);
    expect(JSON.parse(await fs.readFile(manifests[1], 'utf8')).path).toBe(originalBinary);
    await original.close();
  });

  // 第 4 轮反例:首次发布外部清单后被拒,外部写者原子替换该清单。回滚不得按路径删除它。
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
        // 外部写者用原子 rename 接管这份清单,恰好落在撤权窗口。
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
    // 后继清单完好保留:既没有被覆盖,也没有被按路径删除(旧实现这里会 ENOENT)。
    expect(await fs.readFile(manifests[0], 'utf8')).toBe(successor);
    // 外部已不指向我们:共享注册与本次新建的 binary 一并撤回。
    await expect(fs.access(path.join(root, HOST + '.json'))).rejects.toThrow();
    await expect(fs.access(binary)).rejects.toThrow();
    await expect(fs.access(path.join(root, 'connections', port + '.json'))).rejects.toThrow();
    expect(binding.status()).toBe('unavailable');
  });

  // 外部清单不可解析(非 ENOENT)不能证明不指向我们:注册与 binary 都保留。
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
        // 第一份清单改指外部程序,第二份是损坏的 JSON:读不出内容不等于不指向我们。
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
    // 读不清就当仍可能是我们:共享注册与 binary 均保留,连接撤回。
    expect(JSON.parse(await fs.readFile(path.join(root, HOST + '.json'), 'utf8')).path).toBe(binary);
    expect((await fs.stat(binary)).isFile()).toBe(true);
    expect(await fs.stat(path.join(root, 'connections', '18853.json')).catch(() => null)).toBeNull();
    expect(binding.status()).toBe('unavailable');
  });

  // P1-B：ADD 已落盘但 reg.exe 超时/丢回执。写前记账让回滚仍能重读并结算该键。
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
        // 值已经写进注册表,回执却以超时丢失。
        registry.set(key1, registration);
        throw Object.assign(new Error('deadline'), { killed: true });
      }
      return run(file, args);
    });
    const binding = createNativeBinding({ hostName: HOST, binaryDir, root, platform: 'win32', arch: 'x64',
      run: runWithTimeout, loadWindowsManifestReader: async () => key => registry.get(key) ?? null });

    expect((await binding.install(18849, [EXT])).ok).toBe(false);
    expect(timedOut).toBe(true);
    // 两个被写过的键都在回滚里被重读并撤回,没有留下指向本文件的默认值。
    expect(registry.get(key1)).toBeNull();
    expect(registry.get(key0)).toBeNull();
    expect(calls.some(args => args[0] === 'DELETE' && args[1] === key1 && args[2] === '/ve')).toBe(true);
  });

  // P1-B：回滚重读失败时注册表归属不明,共享注册与二进制都必须保留。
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
        // 冲突查询与前值读取各三次;回滚重读开始失败。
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
    // 读不回来就当作仍可能是我们:注册与二进制都不删不覆盖。
    expect(JSON.parse(await fs.readFile(registration, 'utf8')).path).toBe(binary);
    expect((await fs.stat(binary)).isFile()).toBe(true);
  });

  // P1-B：非法结构不能被当成"没有前值"而放行 ADD。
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
});
