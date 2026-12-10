import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createNodeFeishuLocalPort, FEISHU_LOCAL_TERMINATION_GRACE_MS } from '../feishu-local/nodePort.js';
import type { FeishuLocalNodeLauncherChild, NodeFeishuLocalPortOptions } from '../feishu-local/nodePort.js';

const MAX_OUTPUT_BYTES = 1024 * 1024;
const roots: string[] = [];

type FakeChild = EventEmitter & { stdout: EventEmitter; stderr: EventEmitter; kill: ReturnType<typeof vi.fn> };

function archive(text: string): string {
  return JSON.stringify({ v: 1, files: [{ rel: 'auth.json', data: Buffer.from(text, 'utf8').toString('base64') }] });
}

type SpawnOptions = { env?: Record<string, string | undefined>; shell?: boolean; windowsHide?: boolean };

type NodeLauncher = (
  entrypoint: string,
  argv: string[],
  env: Record<string, string | undefined>,
  cwd: string,
) => FeishuLocalNodeLauncherChild;

function fakeSpawn(
  handler: (argv: string[], env: Record<string, string | undefined>, child: FakeChild, options: SpawnOptions) => void,
) {
  return vi.fn((_binary: string, argv: string[], options: SpawnOptions) => {
    const child = new EventEmitter() as FakeChild;
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = vi.fn(() => true);
    handler(argv, options.env ?? {}, child, options);
    return child;
  });
}

async function createPort(options: {
  spawnFn: ReturnType<typeof fakeSpawn>;
  initial?: string | null;
  ownerValues?: Record<string, string | null>;
  platform?: string;
  managedBinaryPath?: string | null;
  additionalBinaryPaths?: string[];
  shellNvmBin?: (homeDir: string) => string;
  nodeLauncher?: NodeLauncher;
  resolveManagedImage?: NodeFeishuLocalPortOptions['resolveManagedImage'];
  configureHome?: (homeDir: string) => void;
  beforeCredentialCommit?: () => Promise<void>;
}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-feishu-local-node-port-'));
  roots.push(root);
  const binary = path.join(root, 'lark-cli');
  await fs.writeFile(binary, '', { mode: 0o755 });
  const homeDir = path.join(root, 'home');
  const configDir = path.join(homeDir, '.config', 'lark-cli');
  await fs.mkdir(configDir, { recursive: true });
  await fs.writeFile(path.join(configDir, 'auth.json'), 'fixture-terminal-profile');
  let value = options.initial ?? null;
  let owner = 'owner-a:1';
  const writes: string[] = [];
  const ownerValues = options.ownerValues;
  if (ownerValues && ownerValues[owner] === undefined) ownerValues[owner] = value;
  const activeValue = () => ownerValues ? ownerValues[owner] ?? null : value;
  const boundValue = (scope: string) => ownerValues ? ownerValues[scope] ?? null : value;
  const setOwnerValue = (scope: string, next: string) => {
    writes.push(next);
    if (ownerValues) ownerValues[scope] = next;
    else value = next;
  };
  const credentials = {
    read: async () => activeValue(),
    write: async (next: string) => { setOwnerValue(owner, next); },
    bind: () => {
      const scope = owner;
      return {
        read: async () => boundValue(scope),
        write: async (next: string, assertCanCommit?: () => void) => {
          if (options.beforeCredentialCommit) await options.beforeCredentialCommit();
          assertCanCommit?.();
          setOwnerValue(scope, next);
        },
        assertCurrent: () => { if (owner !== scope) throw new Error('OWNER_SCOPE_CHANGED'); },
      };
    },
  };
  options.configureHome?.(homeDir);
  const port = createNodeFeishuLocalPort({
    platform: options.platform ?? 'linux',
    homeDir,
    profileDir: root,
    deviceId: () => 'device-fixture',
    credentials,
    ...(options.managedBinaryPath === null ? {} : { managedBinaryPath: options.managedBinaryPath ?? binary }),
    ...(options.additionalBinaryPaths ? { additionalBinaryPaths: options.additionalBinaryPaths } : {}),
    ...(options.shellNvmBin ? { shellNvmBin: options.shellNvmBin(homeDir) } : {}),
    ...(options.nodeLauncher ? { nodeLauncher: options.nodeLauncher } : {}),
    resolveManagedImage: options.resolveManagedImage ?? (async () => null),
    spawnFn: options.spawnFn as never,
  });
  return {
    port,
    root,
    homeDir,
    configDir,
    credentials: {
      get value() { return activeValue(); },
      writes,
      write: credentials.write,
      setOwner(next: string) { owner = next; },
    },
  };
}

function gateBinaryAccess() {
  let markStarted!: () => void;
  let release!: () => void;
  const started = new Promise<void>(resolve => { markStarted = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const originalAccess = fs.access.bind(fs);
  const accessSpy = vi.spyOn(fs, 'access').mockImplementation(async (target, mode) => {
    markStarted();
    await gate;
    return originalAccess(target, mode);
  });
  return { started, release, restore: () => accessSpy.mockRestore() };
}

afterEach(async () => {
  vi.restoreAllMocks();
  vi.useRealTimers();
  for (const root of roots.splice(0)) await fs.rm(root, { recursive: true, force: true });
});

describe('Feishu local CLI Node port', () => {
  it('reaps only abandoned command and login homes before reading auth without saved credentials', async () => {
    const spawnFn = loginSpawn('https://open.feishu.cn/verify?user_code=ABC');
    const { port, root, configDir } = await createPort({ spawnFn });
    const exitedPid = 123_401;
    const livePid = 123_402;
    const unreadablePid = 123_403;
    const currentProbe = process.kill.bind(process);
    const probe = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (signal === 0 && pid === livePid) return true;
      if (signal === 0 && pid === exitedPid) throw Object.assign(new Error('process exited'), { code: 'ESRCH' });
      if (signal === 0 && pid === unreadablePid) throw Object.assign(new Error('process unavailable'), { code: 'EPERM' });
      return currentProbe(pid, signal);
    });
    const abandoned = await Promise.all([
      fs.mkdtemp(path.join(root, `feishu-local-home-${exitedPid}-`)),
      fs.mkdtemp(path.join(root, `feishu-local-login-${exitedPid}-`)),
    ]);
    const preserved = await Promise.all([
      fs.mkdtemp(path.join(root, `feishu-local-home-${livePid}-`)),
      fs.mkdtemp(path.join(root, `feishu-local-login-${unreadablePid}-`)),
      fs.mkdtemp(path.join(root, `feishu-local-home-${process.pid}-`)),
      fs.mkdtemp(path.join(root, 'feishu-local-login-')),
    ]);
    await Promise.all([...abandoned, ...preserved].map(home => fs.writeFile(path.join(home, 'auth.json'), 'fixture')));
    const linked = path.join(root, `feishu-local-login-${exitedPid}-Link12`);
    await fs.symlink(configDir, linked, process.platform === 'win32' ? 'junction' : 'dir');

    await expect(port.readAuth()).resolves.toMatchObject({ reason_code: 'SETUP_REQUIRED' });

    for (const home of abandoned) await expect(fs.lstat(home)).rejects.toMatchObject({ code: 'ENOENT' });
    for (const home of preserved) expect(await fs.readFile(path.join(home, 'auth.json'), 'utf8')).toBe('fixture');
    expect((await fs.lstat(linked)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(path.join(configDir, 'auth.json'), 'utf8')).toBe('fixture-terminal-profile');
    expect(probe).not.toHaveBeenCalledWith(process.pid, 0);

    await expect(port.connect({ mode: 'import-terminal' })).resolves.toMatchObject({ ok: true });
    const loginHome = spawnFn.mock.lastCall?.[2].env?.HOME ?? '';
    expect(path.basename(loginHome)).toMatch(new RegExp(`^feishu-local-login-${process.pid}-[A-Za-z0-9]{6}$`));
    await expect(fs.lstat(loginHome)).rejects.toMatchObject({ code: 'ENOENT' });

    await expect(port.readAuth()).resolves.toMatchObject({ state: 'ready' });
    const commandHome = spawnFn.mock.lastCall?.[2].env?.HOME ?? '';
    expect(path.basename(commandHome)).toMatch(new RegExp(`^feishu-local-home-${process.pid}-[A-Za-z0-9]{6}$`));
    await expect(fs.lstat(commandHome)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('withholds the saved profile from an unsupported binary', async () => {
    const spawnFn = fakeSpawn((argv, _env, child) => {
      expect(argv).toEqual(['--version']);
      setImmediate(() => {
        child.stdout.emit('data', '2.0.0\n');
        child.emit('close', 0);
      });
    });
    const initial = archive('fixture-managed-profile');
    const { port, homeDir, credentials } = await createPort({ spawnFn, initial });

    await expect(port.readAuth()).resolves.toMatchObject({ reason_code: 'LOCAL_CLI_VERSION_UNSUPPORTED' });
    await expect(port.runCli({ argv: ['auth', 'status', '--json'], withCredential: true }))
      .resolves.toMatchObject({ ok: false, reasonCode: 'LOCAL_CLI_VERSION_UNSUPPORTED' });
    expect(spawnFn).toHaveBeenCalledTimes(2);
    expect(spawnFn.mock.calls.every(([, , options]) => options.env?.HOME === homeDir)).toBe(true);
    expect(credentials.value).toBe(initial);
    expect(credentials.writes).toEqual([]);
  });

  it.each(['probe', 'auth version', 'auth status'] as const)('aborts a stalled %s and allows a fresh assessment', async phase => {
    const launched = Promise.withResolvers<FakeChild>();
    const blockedCommand = phase === 'auth status' ? 'auth' : '--version';
    let stall = true;
    const spawnFn = fakeSpawn((argv, _env, child) => {
      if (stall && argv[0] === blockedCommand) {
        stall = false;
        launched.resolve(child);
        return;
      }
      setImmediate(() => {
        child.stdout.emit('data', argv[0] === '--version' ? '1.0.57\n' : JSON.stringify({
          identities: { user: { available: true, tokenStatus: 'valid', scope: 'sheets:spreadsheet drive:drive' } },
        }));
        child.emit('close', 0);
      });
    });
    const initial = archive('fixture-managed-profile');
    const { port, root, credentials } = await createPort({ spawnFn, initial });
    const assess = (signal: AbortSignal) => phase === 'probe' ? port.probeBinary(undefined, signal) : port.readAuth(undefined, signal);
    const controller = new AbortController();
    const cancelled = expect(assess(controller.signal)).rejects.toMatchObject({ name: 'AbortError' });
    const child = await launched.promise;

    controller.abort();
    child.emit('close', 0);
    await cancelled;

    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    expect(spawnFn.mock.calls.map(([, argv]) => argv[0])).toEqual(phase === 'auth status' ? ['--version', 'auth'] : ['--version']);
    expect(credentials.writes).toEqual([]);
    expect((await fs.readdir(root)).some(name => name.startsWith('feishu-local-home-'))).toBe(false);
    await expect(assess(new AbortController().signal)).resolves.toMatchObject(
      phase === 'probe' ? { version_supported: true } : { state: 'ready' },
    );
  });

  it('marks outputs above the byte cap as truncated CLI failures', async () => {
    const spawnFn = fakeSpawn((argv, _env, child) => {
      setImmediate(() => {
        child.stdout.emit('data', argv[0] === '--version' ? '1.0.57\n' : Buffer.alloc(MAX_OUTPUT_BYTES + 1, 0x61));
        child.emit('close', 0);
      });
    });
    const { port } = await createPort({ spawnFn, initial: archive('fixture-managed-profile') });
    const result = await port.runCli({ argv: ['auth', 'status', '--json'], withCredential: true });
    expect(result.ok).toBe(false);
    expect(result.reasonCode).toBe('CLI_FAILED');
    expect(result.outputTruncated).toBe(true);
    expect(result.stdout.length).toBeLessThanOrEqual(MAX_OUTPUT_BYTES);
  });

  describe('Windows .cmd shim boundaries', () => {
    async function writeNpmShim(homeDir: string, shim: string) {
      const npmDir = path.join(homeDir, 'AppData', 'Roaming', 'npm');
      const jsEntry = path.join(npmDir, 'node_modules', 'lark-cli', 'bin', 'lark-cli.js');
      await fs.mkdir(path.dirname(jsEntry), { recursive: true });
      await fs.writeFile(jsEntry, 'fixture');
      const cmd = path.join(npmDir, 'lark-cli.cmd');
      await fs.writeFile(cmd, shim, { mode: 0o755 });
      return { cmd, jsEntry };
    }

    function fakeNodeLauncher(handler: (entrypoint: string, argv: string[], child: FakeChild) => void) {
      return vi.fn((entrypoint: string, argv: string[], _env: Record<string, string | undefined>, _cwd: string) => {
        const child = new EventEmitter() as FakeChild;
        child.stdout = new EventEmitter();
        child.stderr = new EventEmitter();
        child.kill = vi.fn(() => true);
        handler(entrypoint, argv, child);
        return child as unknown as FeishuLocalNodeLauncherChild;
      });
    }

    it('launches a real npm shim through the injected Node launcher and preserves argv boundaries', async () => {
      const nodeLauncher = fakeNodeLauncher((_entrypoint, _argv, child) => {
        setImmediate(() => {
          child.stdout.emit('data', Buffer.from('1.0.57\n'));
          child.emit('close', 0);
        });
      });
      const spawnFn = fakeSpawn(() => {});
      const { port, homeDir } = await createPort({
        spawnFn,
        initial: null,
        platform: 'win32',
        managedBinaryPath: null,
        nodeLauncher,
      });
      const { jsEntry } = await writeNpmShim(homeDir,
        '"%dp0%\\node_modules\\lark-cli\\bin\\lark-cli.js" %*\n');
      const probe = await port.probeBinary();
      expect(probe.installed).toBe(true);
      expect(probe.binary_source).toBe('fixed-path');
      expect(nodeLauncher).toHaveBeenCalledWith(jsEntry, ['--version'], expect.any(Object), expect.any(String));
      expect(spawnFn).not.toHaveBeenCalled();

      const argv = ['+cells-get', '--sheet', 'A&B & calc.exe'];
      const result = await port.runCli({ argv, withCredential: false });
      expect(result.ok).toBe(true);
      expect(nodeLauncher).toHaveBeenLastCalledWith(jsEntry, argv, expect.any(Object), expect.any(String));
      expect(spawnFn).not.toHaveBeenCalled();
    });

    it('rechecks the owner after resolving the Windows shim before launching', async () => {
      const nodeLauncher = fakeNodeLauncher((_entrypoint, _argv, child) => {
        setImmediate(() => child.emit('close', 0));
      });
      const spawnFn = fakeSpawn(() => {});
      const { port, homeDir, credentials } = await createPort({
        spawnFn,
        platform: 'win32',
        managedBinaryPath: null,
        nodeLauncher,
        ownerValues: {
          'owner-a:1': archive('fixture-owner-a'),
          'owner-b:2': archive('fixture-owner-b'),
        },
      });
      await writeNpmShim(homeDir,
        '"%dp0%\\node_modules\\lark-cli\\bin\\lark-cli.js" %*\n');
      let markShimAccessStarted!: () => void;
      let releaseShimAccess!: () => void;
      const shimAccessStarted = new Promise<void>(resolve => { markShimAccessStarted = resolve; });
      const shimAccessGate = new Promise<void>(resolve => { releaseShimAccess = resolve; });
      const originalAccess = fs.access.bind(fs);
      const accessSpy = vi.spyOn(fs, 'access').mockImplementation(async (target, mode) => {
        if (String(target).endsWith('lark-cli.js')) {
          markShimAccessStarted();
          await shimAccessGate;
        }
        return originalAccess(target, mode);
      });
      let owner = 'owner-a:1';
      const operation = {
        ownerKey: owner,
        assertCurrent: () => {
          if (owner !== 'owner-a:1') throw new Error('OWNER_SCOPE_CHANGED');
        },
      };
      try {
        const running = port.runCli({ argv: ['+cells-clear'], withCredential: true, operation });
        await shimAccessStarted;
        owner = 'owner-b:2';
        credentials.setOwner('owner-b:2');
        releaseShimAccess();
        const result = await running;
        expect(result.ok).toBe(false);
        expect(result.reasonCode).toBe('SETUP_REQUIRED');
        expect(nodeLauncher.mock.calls).toHaveLength(0);
        expect(spawnFn.mock.calls).toHaveLength(0);
        expect(credentials.writes).toEqual([]);
      } finally {
        accessSpy.mockRestore();
      }
    });

    it('fails closed when a .cmd shim has no resolvable Node entrypoint', async () => {
      const nodeLauncher = fakeNodeLauncher((_entrypoint, _argv, child) => {
        setImmediate(() => child.emit('close', 0));
      });
      const spawnFn = fakeSpawn(() => {});
      const { port, homeDir } = await createPort({
        spawnFn,
        initial: null,
        platform: 'win32',
        managedBinaryPath: null,
        nodeLauncher,
      });
      await writeNpmShim(homeDir, '@echo off\n');
      const result = await port.runCli({ argv: ['--version'], withCredential: false });
      expect(result.ok).toBe(false);
      expect(result.reasonCode).toBe('CLI_FAILED');
      expect(spawnFn).not.toHaveBeenCalled();
      expect(nodeLauncher).not.toHaveBeenCalled();
    });

    it('fails closed when the platform Node launcher is missing', async () => {
      const spawnFn = fakeSpawn(() => {});
      const { port, homeDir } = await createPort({
        spawnFn,
        initial: null,
        platform: 'win32',
        managedBinaryPath: null,
      });
      await writeNpmShim(homeDir,
        '"%dp0%\\node_modules\\lark-cli\\bin\\lark-cli.js" %*\n');
      const result = await port.runCli({ argv: ['--version'], withCredential: false });
      expect(result.ok).toBe(false);
      expect(result.reasonCode).toBe('CLI_FAILED');
      expect(spawnFn).not.toHaveBeenCalled();
    });
  });

  describe('POSIX pnpm global install candidates', () => {
    const cases = [
      { platform: 'linux', segments: ['.local', 'share', 'pnpm', 'lark-cli'] },
      { platform: 'darwin', segments: ['Library', 'pnpm', 'lark-cli'] },
    ];

    it.each(cases)('finds the pnpm global CLI on $platform without extra bin segments', async ({ platform, segments }) => {
      const spawnFn = fakeSpawn((_argv, _env, child) => {
        setImmediate(() => {
          child.stdout.emit('data', Buffer.from('1.0.57\n'));
          child.emit('close', 0);
        });
      });
      const { port, homeDir } = await createPort({
        spawnFn,
        initial: null,
        platform,
        managedBinaryPath: null,
      });
      const binary = path.join(homeDir, ...segments);
      await fs.mkdir(path.dirname(binary), { recursive: true });
      await fs.writeFile(binary, '', { mode: 0o755 });

      const probe = await port.probeBinary();
      expect(probe.installed).toBe(true);
      expect(probe.binary_source).toBe('fixed-path');
      expect(probe.version).toBe('1.0.57');
      expect(spawnFn).toHaveBeenCalledTimes(1);
      expect(spawnFn.mock.calls[0][0]).toBe(binary);
      expect(spawnFn.mock.calls[0][1]).toEqual(['--version']);
    });
  });

  describe('selected nvm npm-global CLI', () => {
    function versionSpawn() {
      return fakeSpawn((_argv, _env, child) => {
        setImmediate(() => {
          child.stdout.emit('data', '1.0.57\n');
          child.emit('close', 0);
        });
      });
    }

    async function writeInstall(binDir: string) {
      await fs.mkdir(binDir, { recursive: true });
      const files = ['node', 'lark-cli'].map(name => path.join(binDir, name));
      await Promise.all(files.map(file => fs.writeFile(file, '', { mode: 0o755 })));
    }

    const nvmBin = (home: string, version = 'v24.15.0') =>
      path.join(home, '.nvm', 'versions', 'node', version, 'bin');

    async function linkCliForFixture(binDir: string, entrypoint: string) {
      const cli = path.join(binDir, 'lark-cli');
      const resolved = await fs.realpath(entrypoint);
      const realpath = fs.realpath.bind(fs);
      vi.spyOn(fs, 'realpath').mockImplementation((file, options) =>
        file === cli ? Promise.resolve(resolved) : realpath(file, options));
    }

    beforeEach(() => {
      const access = fs.access.bind(fs);
      vi.spyOn(fs, 'access').mockImplementation((file, mode) =>
        file === '/opt/homebrew/bin/lark-cli' || file === '/usr/local/bin/lark-cli'
          ? Promise.reject(new Error('system CLI not in fixture'))
          : access(file, mode));
    });

    afterEach(() => vi.unstubAllEnvs());

    it.each([
      { source: 'inherited NVM_BIN', platform: 'darwin' },
      { source: 'Desktop shell PATH repair', platform: 'darwin' },
      { source: 'Desktop shell PATH repair', platform: 'linux' },
      { source: 'running Node', platform: 'linux' },
    ])('finds the selected CLI and uses its Node with $source on $platform', async ({ source, platform }) => {
      const spawnFn = versionSpawn();
      const originalExecPath = process.execPath;
      try {
        const { port, homeDir } = await createPort({
          platform,
          spawnFn,
          managedBinaryPath: null,
          shellNvmBin: home => nvmBin(home, source === 'Desktop shell PATH repair' ? undefined : 'v25.0.0'),
          initial: archive('fixture-managed-profile'),
          configureHome: (home) => {
            vi.stubEnv('PATH', path.join(home, 'unrelated-bin'));
            vi.stubEnv('NVM_BIN', source === 'inherited NVM_BIN' ? nvmBin(home) : undefined);
            process.execPath = source === 'running Node'
              ? path.join(nvmBin(home), 'node')
              : path.join(home, 'Cindy.app', 'Contents', 'MacOS', 'Cindy');
          },
        });
        const binDir = nvmBin(homeDir);
        await writeInstall(binDir);
        await writeInstall(nvmBin(homeDir, 'v25.0.0'));
        const entrypoint = path.join(path.dirname(binDir), 'lib', 'node_modules', '@larksuite', 'cli', 'scripts', 'run.js');
        await fs.mkdir(path.dirname(entrypoint), { recursive: true });
        await fs.writeFile(entrypoint, '', { mode: 0o755 });
        await linkCliForFixture(binDir, entrypoint);

        expect(await port.probeBinary()).toMatchObject({
          installed: true, binary_source: 'fixed-path', version: '1.0.57', version_supported: true,
        });
        expect((await port.runCli({ argv: ['auth', 'status'], withCredential: true })).ok).toBe(true);
        expect(spawnFn.mock.calls.map(([binary, argv, options]) => ({
          binary, argv, nodeBin: options.env?.PATH?.split(path.delimiter)[0], shell: options.shell,
        }))).toEqual([
          { binary: path.join(binDir, 'lark-cli'), argv: ['--version'], nodeBin: binDir, shell: false },
          { binary: path.join(binDir, 'lark-cli'), argv: ['--version'], nodeBin: binDir, shell: false },
          { binary: path.join(binDir, 'lark-cli'), argv: ['auth', 'status'], nodeBin: binDir, shell: false },
        ]);
        expect(spawnFn.mock.calls[0][2].env?.HOME).toBe(homeDir);
        expect(spawnFn.mock.calls[1][2].env?.HOME).toBe(homeDir);
        expect(spawnFn.mock.calls[2][2].env?.HOME).not.toBe(homeDir);
      } finally {
        process.execPath = originalExecPath;
      }
    });

    it.each(['another version', 'workspace prefix', 'untrusted shell prefix', 'PATH-only prefix', 'escaped executable', 'missing Node'])(
      'ignores %s and does not fall back to PATH',
      async (scenario) => {
        const spawnFn = versionSpawn();
        const { port, homeDir } = await createPort({
          platform: 'linux',
          spawnFn,
          managedBinaryPath: null,
          shellNvmBin: scenario === 'untrusted shell prefix' ? home => path.join(home, 'workspace', 'bin') : undefined,
          configureHome: (home) => {
            const workspaceBin = path.join(home, 'workspace', 'bin');
            vi.stubEnv('PATH', scenario === 'PATH-only prefix' ? nvmBin(home) : workspaceBin);
            const inheritedBin = scenario === 'workspace prefix' ? workspaceBin : nvmBin(home);
            vi.stubEnv('NVM_BIN', scenario === 'PATH-only prefix' || scenario === 'untrusted shell prefix' ? undefined : inheritedBin);
          },
        });
        const workspaceBin = path.join(homeDir, 'workspace', 'bin');
        await writeInstall(workspaceBin);
        if (scenario === 'PATH-only prefix') await writeInstall(nvmBin(homeDir));
        if (scenario === 'another version') await writeInstall(nvmBin(homeDir, 'v25.0.0'));
        if (scenario === 'missing Node') {
          await fs.mkdir(nvmBin(homeDir), { recursive: true });
          await fs.writeFile(path.join(nvmBin(homeDir), 'lark-cli'), '', { mode: 0o755 });
        }
        if (scenario === 'escaped executable') {
          const binDir = nvmBin(homeDir);
          await writeInstall(binDir);
          await linkCliForFixture(binDir, path.join(workspaceBin, 'lark-cli'));
        }

        expect(await port.probeBinary()).toMatchObject({ installed: false, binary_source: 'unavailable' });
        expect(spawnFn).not.toHaveBeenCalled();
      },
    );
  });

  it('does not probe or project a terminal identity before setup', async () => {
    const spawnFn = fakeSpawn((argv, _env, child) => {
      setImmediate(() => {
        if (argv[0] === 'auth') {
          child.stdout.emit('data', Buffer.from(JSON.stringify({ identities: { user: {
            available: true, tokenStatus: 'valid', scope: 'sheets:spreadsheet drive:drive', userName: 'Owner A',
          } } })));
        }
        child.emit('close', 0);
      });
    });
    const { port } = await createPort({ spawnFn, initial: null });
    const auth = await port.readAuth();
    expect(auth).toEqual({ state: 'missing', identity_alias: null, scopes: [], reason_code: 'SETUP_REQUIRED' });
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('imports the validated terminal snapshot without starting a new device flow', async () => {
    const spawnFn = loginSpawn('https://open.feishu.cn/verify?user_code=ABC');
    const { port, configDir, homeDir, credentials } = await createPort({ spawnFn, initial: null });
    const result = await port.connect({
      mode: 'import-terminal',
      beforeCommit: async () => fs.writeFile(path.join(configDir, 'auth.json'), 'fixture-later-terminal-profile'),
    });
    expect(result.ok).toBe(true);
    expect(credentials.value).toBe(archive('fixture-terminal-profile'));
    const statusCall = spawnFn.mock.calls.find(([, argv]) => argv[0] === 'auth' && argv[1] === 'status');
    expect(statusCall?.[2].env?.HOME).toEqual(expect.any(String));
    expect(statusCall?.[2].env?.HOME).not.toBe(homeDir);
    expect(spawnFn.mock.calls.some(([, argv]) => argv.includes('login'))).toBe(false);
  });

  it('does not replace saved credentials when the terminal snapshot cannot authorize', async () => {
    let terminalHome: string;
    const spawnFn = fakeSpawn((argv, env, child) => {
      const reply = argv[0] === '--version' ? '1.0.57' : JSON.stringify({ identities: { user: {
        available: env.HOME === terminalHome, tokenStatus: 'valid', scope: 'sheets:spreadsheet drive:drive',
      } } });
      setImmediate(() => {
        child.stdout.emit('data', reply);
        child.emit('close', 0);
      });
    });
    const initial = archive('fixture-managed-profile');
    const { port, root, homeDir, credentials } = await createPort({ spawnFn, initial });
    terminalHome = homeDir;
    const pendingWrite = port.bindOperation!('write')!;
    const beforeCommit = vi.fn();
    await expect(port.connect({ mode: 'import-terminal', beforeCommit })).resolves.toMatchObject({
      ok: false, reasonCode: 'NOT_AUTHORIZED',
    });
    expect(beforeCommit).not.toHaveBeenCalled();
    expect(credentials.value).toBe(initial);
    expect(credentials.writes).toEqual([]);
    expect(pendingWrite.assertCurrent).not.toThrow();
    expect((await fs.readdir(root)).filter(name => name.startsWith('feishu-local-login-'))).toHaveLength(0);
  });

  it('passes only a validated verification URL to the setup callback', async () => {
    const spawnFn = loginSpawn('https://open.feishu.cn/verify?user_code=ABC');
    const { port } = await createPort({ spawnFn, initial: null });
    let seen = '';
    const result = await port.connect({ mode: 'login', onAuthorizationUrl: url => { seen = url; } });
    expect(result.ok).toBe(true);
    expect(seen).toBe('https://open.feishu.cn/verify?user_code=ABC');
    expect(JSON.stringify(result)).not.toContain('fixture-device-code');
    expect(spawnFn.mock.calls.some(([, argv]) => argv.includes('--no-wait'))).toBe(true);
  });

  it('does not overwrite a newer reauthorization with a stale command profile', async () => {
    let release!: () => void;
    let markSpawned!: () => void;
    const delayed = new Promise<void>(resolve => { release = resolve; });
    const spawned = new Promise<void>(resolve => { markSpawned = resolve; });
    const spawnFn = fakeSpawn((argv, env, child) => {
      if (argv[0] === '--version') {
        setImmediate(() => {
          child.stdout.emit('data', '1.0.57\n');
          child.emit('close', 0);
        });
        return;
      }
      markSpawned();
      void (async () => {
        const dir = path.join(env.HOME ?? '', '.config', 'lark-cli');
        await fs.mkdir(dir, { recursive: true });
        await fs.writeFile(path.join(dir, 'auth.json'), 'fixture-stale-profile');
        child.stdout.emit('data', Buffer.from('{"ok":true}'));
        await delayed;
        child.emit('close', 0);
      })().catch(() => {});
    });
    const { port, credentials } = await createPort({ spawnFn, initial: archive('fixture-original-profile') });
    const running = port.runCli({ argv: ['auth', 'status', '--json'], withCredential: true });
    await spawned;
    await credentials.write(archive('fixture-new-login'));
    release();
    const result = await running;
    expect(result.ok).toBe(true);
    expect(credentials.value).toBe(archive('fixture-new-login'));
    expect(credentials.writes).toEqual([archive('fixture-new-login')]);
  });

  it.each([
    ['readAuth', 'success'],
    ['readAuth', 'failure'],
    ['readAuth', 'timeout'],
    ['runCli', 'success'],
    ['runCli', 'failure'],
    ['runCli', 'timeout'],
  ] as const)('only saves a complete credential refresh for %s after %s', async (entry, outcome) => {
    let markWritten!: (child: FakeChild) => void;
    let markWriteFailed!: (error: unknown) => void;
    const written = new Promise<FakeChild>((resolve, reject) => {
      markWritten = resolve;
      markWriteFailed = reject;
    });
    const contents = outcome === 'success' ? 'fixture-refreshed-profile' : 'fixture-partial-profile';
    const spawnFn = fakeSpawn((argv, env, child) => {
      if (argv[0] === '--version') {
        setImmediate(() => {
          child.stdout.emit('data', '1.0.57\n');
          child.emit('close', 0);
        });
        return;
      }
      const file = path.join(env.HOME ?? '', '.config', 'lark-cli', 'auth.json');
      void fs.writeFile(file, contents).then(() => markWritten(child), markWriteFailed);
    });
    const initial = archive('fixture-managed-profile');
    const { port, root, credentials } = await createPort({ spawnFn, initial });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pendingWrite = port.bindOperation!('write')!;
    const running = entry === 'readAuth' ? port.readAuth() : port.runCli({
      argv: ['sheets', 'get', '--json'], withCredential: true, timeoutMs: 50,
    });
    const child = await written;
    if (outcome === 'timeout') {
      const timeoutMs = entry === 'readAuth' ? 15_000 : 50;
      await vi.advanceTimersByTimeAsync(timeoutMs + FEISHU_LOCAL_TERMINATION_GRACE_MS);
    } else {
      if (outcome === 'success') {
        child.stdout.emit('data', JSON.stringify({ identities: { user: {
          available: true, tokenStatus: 'valid', scope: 'sheets:spreadsheet drive:drive',
        } } }));
      }
      child.emit('close', outcome === 'success' ? 0 : 1);
    }
    const succeeded = outcome === 'success';
    const result = await running;
    expect(pendingWrite.assertCurrent).not.toThrow();
    if (entry === 'readAuth') {
      expect(result).toMatchObject(succeeded ? { state: 'ready' } : { state: 'missing', reason_code: 'CLI_FAILED' });
    } else {
      expect(result).toMatchObject(succeeded ? { ok: true } : { ok: false, ...(outcome === 'timeout' && { timedOut: true }) });
    }
    expect(credentials.value).toBe(succeeded ? archive(contents) : initial);
    expect(credentials.writes).toEqual(succeeded ? [archive(contents)] : []);
    expect((await fs.readdir(root)).filter(name => name.startsWith('feishu-local-home-'))).toHaveLength(0);
  });

  function loginSpawn(url: string, {
    scope = 'sheets:spreadsheet drive:drive', version = '1.0.57', refreshProfile,
  }: { scope?: string; version?: string; refreshProfile?: (authFile: string) => Promise<void> } = {}) {
    return fakeSpawn((argv, env, child) => {
      void (async () => {
        if (argv[0] === '--version') {
          setImmediate(() => {
            child.stdout.emit('data', version);
            child.emit('close', 0);
          });
        } else if (argv[0] === 'auth' && argv[1] === 'status') {
          const home = env.HOME ?? '';
          if (refreshProfile && path.basename(home).startsWith('feishu-local-home-')) {
            await refreshProfile(path.join(home, '.config', 'lark-cli', 'auth.json'));
          }
          const payload = JSON.stringify({ identities: { user: { available: true, tokenStatus: 'valid', scope } } });
          setImmediate(() => {
            child.stdout.emit('data', Buffer.from(payload));
            child.emit('close', 0);
          });
        } else if (argv.includes('--no-wait')) {
          const payload = JSON.stringify({
            verification_url: url,
            device_code: 'fixture-device-code',
          });
          setImmediate(() => {
            child.stdout.emit('data', Buffer.from(payload));
            child.emit('close', 0);
          });
        } else {
          const dir = path.join(env.HOME ?? '', '.config', 'lark-cli');
          await fs.mkdir(dir, { recursive: true });
          await fs.writeFile(path.join(dir, 'auth.json'), 'fixture-new-login-profile');
          setImmediate(() => {
            child.stdout.emit('data', Buffer.from('{"ok":true}'));
            child.emit('close', 0);
          });
        }
      })().catch(() => setImmediate(() => child.emit('error', new Error('fake spawn failed'))));
    });
  }

  it('rejects an off-origin verification URL before the device-code login', async () => {
    const spawnFn = loginSpawn('https://attacker.example/verify?user_code=ABC');
    const { port } = await createPort({ spawnFn, initial: null });
    const result = await port.connect({ mode: 'login', onAuthorizationUrl: vi.fn() });
    expect(result.reasonCode).toBe('CLI_FAILED');
    expect(spawnFn.mock.calls.some(([, argv]) => argv.includes('--device-code'))).toBe(false);
  });

  it.each(['login', 'import-terminal'] as const)('does not replace a saved profile when %s lacks a required scope', async (mode) => {
    const spawnFn = loginSpawn('https://open.feishu.cn/verify?user_code=ABC', { scope: 'sheets:spreadsheet' });
    const initial = archive('fixture-managed-profile');
    const { port, root, homeDir, credentials } = await createPort({ spawnFn, initial });
    const beforeCommit = vi.fn();

    await expect(port.connect({ mode, beforeCommit })).resolves.toMatchObject({ ok: false, reasonCode: 'SCOPE_MISSING' });
    const completionCall = spawnFn.mock.calls.find(([, argv]) => argv.includes('--device-code'));
    const profileHome = spawnFn.mock.lastCall?.[2].env?.HOME;
    expect(profileHome).toEqual(expect.any(String));
    expect(profileHome).not.toBe(homeDir);
    if (mode === 'login') expect(profileHome).toBe(completionCall?.[2].env?.HOME);
    expect(spawnFn).toHaveBeenLastCalledWith(mode === 'login' ? completionCall?.[0] : expect.any(String), ['auth', 'status', '--json'],
      expect.objectContaining({ env: expect.objectContaining({ HOME: profileHome }) }));
    expect(beforeCommit).not.toHaveBeenCalled();
    expect(credentials.value).toBe(initial);
    expect(credentials.writes).toEqual([]);
    expect((await fs.readdir(root)).filter(name => name.startsWith('feishu-local-login-'))).toHaveLength(0);
  });

  it.each(['login', 'import-terminal'] as const)('rejects an unsupported CLI before first-time %s', async (mode) => {
    const spawnFn = loginSpawn('https://open.feishu.cn/verify?user_code=ABC', { version: '2.0.0' });
    const { port, root, homeDir, credentials } = await createPort({ spawnFn });
    const beforeCommit = vi.fn();
    const onAuthorizationUrl = vi.fn();

    await expect(port.connect({ mode, beforeCommit, onAuthorizationUrl })).resolves.toMatchObject({
      ok: false, reasonCode: 'LOCAL_CLI_VERSION_UNSUPPORTED',
    });
    expect(spawnFn).toHaveBeenCalledExactlyOnceWith(expect.any(String), ['--version'],
      expect.objectContaining({ env: expect.objectContaining({ HOME: homeDir }) }));
    expect(beforeCommit).not.toHaveBeenCalled();
    expect(onAuthorizationUrl).not.toHaveBeenCalled();
    expect(credentials.value).toBeNull();
    expect(credentials.writes).toEqual([]);
    expect((await fs.readdir(root)).filter(name => name.startsWith('feishu-local-login-'))).toHaveLength(0);
  });

  it('terminates an in-flight setup subprocess on cancellation', async () => {
    const launched = Promise.withResolvers<FakeChild>();
    const spawnFn = fakeSpawn((_argv, _env, child) => launched.resolve(child));
    const { port, root, credentials } = await createPort({ spawnFn });
    const controller = new AbortController();
    const running = port.connect({ signal: controller.signal });
    const child = await launched.promise;
    controller.abort();
    child.emit('close', 0);

    await expect(running).resolves.toMatchObject({ ok: false, reasonCode: 'SETUP_UNAVAILABLE' });
    expect(child.kill).toHaveBeenCalledExactlyOnceWith('SIGTERM');
    expect(spawnFn.mock.calls.map(([, argv]) => argv)).toEqual([['--version']]);
    expect(credentials.writes).toEqual([]);
    expect((await fs.readdir(root)).some(name => name.startsWith('feishu-local-login-'))).toBe(false);
  });

  it.each(['login', 'import-terminal'] as const)('invalidates write bindings after a successful %s', async mode => {
    const spawnFn = loginSpawn('https://open.feishu.cn/verify?user_code=ABC');
    const { port } = await createPort({ spawnFn, initial: archive('fixture-original-profile') });
    const pendingWrite = port.bindOperation!('write')!;
    const owner = port.bindOperation!()!;
    const beforeCommit = vi.fn(async () => pendingWrite.assertCurrent());

    await expect(port.connect({ mode, operation: owner, beforeCommit })).resolves.toMatchObject({ ok: true });
    expect(beforeCommit).toHaveBeenCalledOnce();
    expect(owner.assertCurrent).not.toThrow();
    expect(pendingWrite.assertCurrent).toThrow();

    const freshWrite = port.bindOperation!('write')!;
    expect(freshWrite.ownerKey).toBe(pendingWrite.ownerKey);
    expect(freshWrite.loginGeneration).not.toBe(pendingWrite.loginGeneration);
    expect(freshWrite.assertCurrent).not.toThrow();
    spawnFn.mockClear();
    await expect(port.runCli({
      argv: ['auth', 'status', '--json'], withCredential: true, operation: pendingWrite,
    })).resolves.toMatchObject({ ok: false, reasonCode: 'SETUP_REQUIRED' });
    expect(spawnFn).not.toHaveBeenCalled();
  });

  it('does not commit a login when a newer reauthorization wins', async () => {
    const spawnFn = loginSpawn('https://open.feishu.cn/verify?user_code=ABC');
    const { port, credentials } = await createPort({ spawnFn, initial: null });
    const result = await port.connect({
      mode: 'login',
      beforeCommit: async () => { await credentials.write(archive('fixture-new-login')); },
    });
    expect(result.reasonCode).toBe('SETUP_REQUIRED');
    expect(credentials.value).toBe(archive('fixture-new-login'));
    expect(credentials.writes).toEqual([archive('fixture-new-login')]);
  });

  it.each([
    ['login', 'fixture-new-login-profile'],
    ['import-terminal', 'fixture-terminal-profile'],
  ] as const)('keeps pending %s valid across assessment and command refreshes', async (mode, newProfile) => {
    let refreshCount = 0;
    const spawnFn = loginSpawn('https://open.feishu.cn/verify?user_code=ABC', {
      refreshProfile: file => fs.writeFile(file, `fixture-refresh-${++refreshCount}`),
    });
    const { port, credentials } = await createPort({ spawnFn, initial: archive('fixture-original-profile') });
    const pendingWrite = port.bindOperation!('write')!;
    const result = await port.connect({
      mode,
      beforeCommit: async () => {
        await expect(port.readAuth()).resolves.toMatchObject({ state: 'ready' });
        await expect(port.runCli({
          argv: ['auth', 'status', '--json'], withCredential: true, operation: pendingWrite,
        })).resolves.toMatchObject({ ok: true });
        expect(pendingWrite.assertCurrent).not.toThrow();
        expect(credentials.value).toBe(archive('fixture-refresh-2'));
      },
    });
    expect(result.ok).toBe(true);
    expect(credentials.value).toBe(archive(newProfile));
    expect(credentials.writes).toEqual([
      archive('fixture-refresh-1'), archive('fixture-refresh-2'), archive(newProfile),
    ]);
    expect(pendingWrite.assertCurrent).toThrow();
  });

  it.each([
    ['login', 'fixture-new-login-profile'],
    ['import-terminal', 'fixture-terminal-profile'],
  ] as const)('does not let pending %s supersede a setup with an unchanged archive', async (mode, profile) => {
    const initial = archive(profile);
    const { port, credentials } = await createPort({
      spawnFn: loginSpawn('https://open.feishu.cn/verify?user_code=ABC'), initial,
    });
    const result = await port.connect({
      mode,
      beforeCommit: async () => {
        await expect(port.connect({ mode })).resolves.toMatchObject({ ok: true });
      },
    });
    expect(result).toMatchObject({ ok: false, reasonCode: 'SETUP_REQUIRED' });
    expect(credentials.writes).toEqual([initial]);
  });

  it('does not let a refresh of replaced credentials revive a stale setup', async () => {
    const { port, credentials } = await createPort({
      spawnFn: loginSpawn('https://open.feishu.cn/verify?user_code=ABC', {
        refreshProfile: file => fs.writeFile(file, 'fixture-refreshed-replacement'),
      }),
      initial: archive('fixture-original-profile'),
    });
    const result = await port.connect({
      mode: 'login',
      beforeCommit: async () => {
        await credentials.write(archive('fixture-replacement'));
        await expect(port.readAuth()).resolves.toMatchObject({ state: 'ready' });
      },
    });
    expect(result).toMatchObject({ ok: false, reasonCode: 'SETUP_REQUIRED' });
    expect(credentials.writes).toEqual([archive('fixture-replacement'), archive('fixture-refreshed-replacement')]);
  });

  it('discards a stale refresh after a same-archive reauthorization', async () => {
    const refreshStarted = Promise.withResolvers<void>();
    const releaseRefresh = Promise.withResolvers<void>();
    const initial = archive('fixture-new-login-profile');
    const { port, credentials } = await createPort({
      spawnFn: loginSpawn('https://open.feishu.cn/verify?user_code=ABC', {
        refreshProfile: async file => {
          await fs.writeFile(file, 'fixture-stale-profile');
          refreshStarted.resolve();
          await releaseRefresh.promise;
        },
      }),
      initial,
    });
    const pending = port.readAuth();
    try {
      await refreshStarted.promise;
      await expect(port.connect({ mode: 'login' })).resolves.toMatchObject({ ok: true });
    } finally {
      releaseRefresh.resolve();
      await pending;
    }
    expect(credentials.value).toBe(initial);
    expect(credentials.writes).toEqual([initial]);
  });

  it('drops a login commit when the owner changes before credential write', async () => {
    const spawnFn = loginSpawn('https://open.feishu.cn/verify?user_code=ABC');
    const { port, credentials } = await createPort({ spawnFn, initial: null });
    const result = await port.connect({
      mode: 'login',
      beforeCommit: async () => { credentials.setOwner('owner-b:2'); },
    });
    expect(result.reasonCode).toBe('SETUP_UNAVAILABLE');
    expect(credentials.value).toBeNull();
    expect(credentials.writes).toEqual([]);
  });

  it.each(['login', 'import-terminal'] as const)('keeps the original credentials if %s loses setup permission during persistence', async mode => {
    const cancelled = new AbortController();
    const initial = archive('fixture-original-profile');
    const { port, root, credentials } = await createPort({
      spawnFn: loginSpawn('https://open.feishu.cn/verify?user_code=ABC'),
      initial,
      beforeCredentialCommit: async () => { cancelled.abort(); },
    });
    await expect(port.connect({ mode, assertCurrent: () => cancelled.signal.throwIfAborted() }))
      .resolves.toMatchObject({ ok: false, reasonCode: 'SETUP_UNAVAILABLE' });
    expect(cancelled.signal.aborted).toBe(true);
    expect(credentials.value).toBe(initial);
    expect(credentials.writes).toEqual([]);
    expect((await fs.readdir(root)).filter(name => name.startsWith('feishu-local-login-'))).toHaveLength(0);
  });

  it('keeps new login profiles out of the shared terminal config and cleans the temp home', async () => {
    const spawnFn = loginSpawn('https://open.feishu.cn/verify?user_code=ABC');
    const { port, root, configDir, credentials } = await createPort({ spawnFn, initial: null });
    const before = await fs.readFile(path.join(configDir, 'auth.json'), 'utf8');
    const result = await port.connect({ mode: 'login', onAuthorizationUrl: () => {} });
    expect(result.ok).toBe(true);
    expect(await fs.readFile(path.join(configDir, 'auth.json'), 'utf8')).toBe(before);
    expect(credentials.value).toBe(archive('fixture-new-login-profile'));
    const tempHomes = (await fs.readdir(root)).filter(name => name.startsWith('feishu-local-login-'));
    expect(tempHomes).toHaveLength(0);
  });

  describe('owner binding lifecycle', () => {
    type TestPort = Awaited<ReturnType<typeof createPort>>['port'];
    type OwnerSwitchCase = {
      name: string;
      invoke: (port: TestPort) => Promise<unknown>;
      reasonOf: (result: unknown) => unknown;
      expectedReason: string;
    };

    const scopedOwnerValues = () => ({
      'owner-a:1': archive('fixture-owner-a'),
      'owner-b:2': archive('fixture-owner-b'),
    });

    const ownerSwitchCases: OwnerSwitchCase[] = [
      {
        name: 'readAuth',
        invoke: port => port.readAuth(),
        reasonOf: result => (result as { reason_code?: unknown }).reason_code,
        expectedReason: 'SETUP_REQUIRED',
      },
      {
        name: 'runCli',
        invoke: port => port.runCli({ argv: ['auth', 'status', '--json'], withCredential: true }),
        reasonOf: result => (result as { reasonCode?: unknown }).reasonCode,
        expectedReason: 'SETUP_REQUIRED',
      },
      {
        name: 'connect',
        invoke: port => port.connect({ mode: 'login' }),
        reasonOf: result => (result as { reasonCode?: unknown }).reasonCode,
        expectedReason: 'SETUP_UNAVAILABLE',
      },
    ];

    it.each(ownerSwitchCases)('rejects $name before spawning when the owner changes during binary resolution', async ({ invoke, reasonOf, expectedReason }) => {
      const spawnFn = fakeSpawn((_argv, _env, child) => {
        setImmediate(() => child.emit('close', 0));
      });
      const gate = gateBinaryAccess();
      const { port, credentials } = await createPort({
        spawnFn,
        ownerValues: scopedOwnerValues(),
      });
      try {
        const running = invoke(port);
        await gate.started;
        credentials.setOwner('owner-b:2');
        gate.release();
        const result = await running;
        expect(reasonOf(result)).toBe(expectedReason);
        expect(spawnFn).not.toHaveBeenCalled();
        expect(credentials.writes).toEqual([]);
        expect(credentials.value).toBe(archive('fixture-owner-b'));
      } finally {
        gate.restore();
      }
    });

    it('rejects a stale CLI result after the owner changes while the command runs', async () => {
      let markSpawned!: () => void;
      let releaseSpawn!: () => void;
      const spawned = new Promise<void>(resolve => { markSpawned = resolve; });
      const spawnGate = new Promise<void>(resolve => { releaseSpawn = resolve; });
      const spawnFn = fakeSpawn((_argv, env, child) => {
        void (async () => {
          const dir = path.join(env.HOME ?? '', '.config', 'lark-cli');
          await fs.mkdir(dir, { recursive: true });
          await fs.writeFile(path.join(dir, 'auth.json'), 'fixture-refreshed-profile');
          markSpawned();
          await spawnGate;
          child.stdout.emit('data', Buffer.from('{"ok":true}'));
          child.emit('close', 0);
        })().catch(() => child.emit('error', new Error('fake spawn failed')));
      });
      const { port, credentials } = await createPort({
        spawnFn,
        ownerValues: scopedOwnerValues(),
      });
      const running = port.runCli({ argv: ['auth', 'status', '--json'], withCredential: true });
      await spawned;
      credentials.setOwner('owner-b:2');
      releaseSpawn();
      const result = await running;
      expect(result.ok).toBe(false);
      expect(result.reasonCode).toBe('SETUP_REQUIRED');
      expect(credentials.writes).toEqual([]);
      expect(credentials.value).toBe(archive('fixture-owner-b'));
    });
  });

  describe('owner-scoped environment and image lifecycle', () => {
    it('strips LARKSUITE_CLI overrides case-insensitively on Windows', async () => {
      vi.stubEnv('larksuite_cli_home', 'parent-lower');
      vi.stubEnv('Larksuite_Cli_Profile', 'parent-mixed');
      vi.stubEnv('LARKSUITE_CLI_HOME', 'parent-upper');
      const spawnFn = fakeSpawn((_argv, _env, child) => {
        setImmediate(() => child.emit('close', 0));
      });
      const { port } = await createPort({ spawnFn, initial: null, platform: 'win32' });
      await port.runCli({ argv: ['--version'], withCredential: false });
      expect(spawnFn).toHaveBeenCalledTimes(1);
      const env = spawnFn.mock.calls[0][2].env as Record<string, string | undefined>;
      expect(env).not.toHaveProperty('larksuite_cli_home');
      expect(env).not.toHaveProperty('Larksuite_Cli_Profile');
      expect(env).not.toHaveProperty('LARKSUITE_CLI_HOME');
    });

    it('preserves case-sensitive POSIX env keys outside the exact CLI prefix', async () => {
      vi.stubEnv('larksuite_cli_home', 'posix-fixture');
      const spawnFn = fakeSpawn((_argv, _env, child) => {
        setImmediate(() => child.emit('close', 0));
      });
      const { port } = await createPort({ spawnFn, initial: null, platform: 'linux' });
      await port.runCli({ argv: ['--version'], withCredential: false });
      const env = spawnFn.mock.calls[0][2].env as Record<string, string | undefined>;
      expect(env.larksuite_cli_home).toBe('posix-fixture');
    });

    it('removes temporary image bytes when owner validation fails after copy', async () => {
      let markCopyStarted!: () => void;
      let releaseCopy!: () => void;
      const copyStarted = new Promise<void>(resolve => { markCopyStarted = resolve; });
      const copyGate = new Promise<void>(resolve => { releaseCopy = resolve; });
      const originalCopyFile = fs.copyFile.bind(fs);
      const copySpy = vi.spyOn(fs, 'copyFile').mockImplementation(async (src, dest, mode) => {
        markCopyStarted();
        await copyGate;
        return originalCopyFile(src, dest, mode);
      });
      let fixtureImage = '';
      const { port, root } = await createPort({
        spawnFn: fakeSpawn(() => {}),
        initial: null,
        resolveManagedImage: async () => ({ absPath: fixtureImage, mimeType: 'image/png' }),
      });
      fixtureImage = path.join(root, 'fixture.png');
      await fs.writeFile(fixtureImage, 'fixture-image-bytes');
      let owner = 'owner-a';
      const operation = {
        ownerKey: owner,
        assertCurrent: () => {
          if (owner !== 'owner-a') throw new Error('OWNER_SCOPE_CHANGED');
        },
      };
      try {
        const running = port.resolveImage('cindy-media://blobs/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa.png', operation);
        await copyStarted;
        owner = 'owner-b';
        releaseCopy();
        await expect(running).rejects.toThrow();
        const tempDirs = (await fs.readdir(root)).filter(name => name.startsWith('feishu-local-image-'));
        expect(tempDirs).toHaveLength(0);
      } finally {
        copySpy.mockRestore();
      }
    });
  });

  describe('CLI termination boundaries', () => {
    it('force-kills and settles a direct CLI that ignores SIGTERM', async () => {
      let child!: FakeChild;
      let markSpawned!: () => void;
      const spawned = new Promise<void>(resolve => { markSpawned = resolve; });
      const spawnFn = fakeSpawn((_argv, _env, fake) => {
        child = fake;
        markSpawned();
      });
      const { port } = await createPort({ spawnFn, initial: null });
      vi.useFakeTimers();
      const running = port.runCli({ argv: ['--version'], withCredential: false, timeoutMs: 50 });
      await spawned;
      await vi.advanceTimersByTimeAsync(50);
      expect(child.kill).toHaveBeenCalledTimes(1);
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      await vi.advanceTimersByTimeAsync(FEISHU_LOCAL_TERMINATION_GRACE_MS);
      const result = await running;
      expect(result.ok).toBe(false);
      expect(result.timedOut).toBe(true);
      expect(result.exitCode).toBe(-1);
      expect(result.reasonCode).toBe('CLI_FAILED');
      expect(child.kill.mock.calls.map(call => call[0])).toEqual(['SIGTERM', 'SIGKILL']);
      child.emit('close', 0);
      await Promise.resolve();
      expect(child.kill).toHaveBeenCalledTimes(2);
    });

    it('uses the same bounded escalation for a resolved Windows shim launcher', async () => {
      let child!: FakeChild;
      let markLaunched!: () => void;
      const launched = new Promise<void>(resolve => { markLaunched = resolve; });
      const nodeLauncher = vi.fn((_entrypoint: string, _argv: string[], _env: Record<string, string | undefined>, _cwd: string) => {
        const fake = new EventEmitter() as FakeChild;
        fake.stdout = new EventEmitter();
        fake.stderr = new EventEmitter();
        fake.kill = vi.fn(() => true);
        child = fake;
        markLaunched();
        return fake as unknown as FeishuLocalNodeLauncherChild;
      });
      const { port, homeDir } = await createPort({
        spawnFn: fakeSpawn(() => {}),
        initial: null,
        platform: 'win32',
        managedBinaryPath: null,
        nodeLauncher,
      });
      const npmDir = path.join(homeDir, 'AppData', 'Roaming', 'npm');
      const jsEntry = path.join(npmDir, 'node_modules', 'lark-cli', 'bin', 'lark-cli.js');
      await fs.mkdir(path.dirname(jsEntry), { recursive: true });
      await fs.writeFile(jsEntry, 'fixture');
      await fs.writeFile(path.join(npmDir, 'lark-cli.cmd'),
        '"%dp0%\\node_modules\\lark-cli\\bin\\lark-cli.js" %*\n', { mode: 0o755 });
      vi.useFakeTimers();
      const running = port.runCli({ argv: ['--version'], withCredential: false, timeoutMs: 50 });
      await launched;
      await vi.advanceTimersByTimeAsync(50);
      expect(child.kill).toHaveBeenCalledWith('SIGTERM');
      await vi.advanceTimersByTimeAsync(FEISHU_LOCAL_TERMINATION_GRACE_MS);
      const result = await running;
      expect(result.timedOut).toBe(true);
      expect(result.reasonCode).toBe('CLI_FAILED');
      expect(child.kill.mock.calls.map(call => call[0])).toEqual(['SIGTERM', 'SIGKILL']);
    });

    it('cancels force-kill escalation when the CLI closes after SIGTERM', async () => {
      let child!: FakeChild;
      let markSpawned!: () => void;
      const spawned = new Promise<void>(resolve => { markSpawned = resolve; });
      const spawnFn = fakeSpawn((_argv, _env, fake) => {
        child = fake;
        fake.kill = vi.fn((signal?: string) => {
          if (signal === 'SIGTERM') fake.emit('close', 0);
          return true;
        });
        markSpawned();
      });
      const { port } = await createPort({ spawnFn, initial: null });
      vi.useFakeTimers();
      const running = port.runCli({ argv: ['--version'], withCredential: false, timeoutMs: 50 });
      await spawned;
      await vi.advanceTimersByTimeAsync(50);
      const result = await running;
      expect(result.ok).toBe(false);
      expect(result.timedOut).toBe(true);
      expect(result.reasonCode).toBe('CLI_FAILED');
      await vi.advanceTimersByTimeAsync(FEISHU_LOCAL_TERMINATION_GRACE_MS);
      expect(child.kill.mock.calls.map(call => call[0])).toEqual(['SIGTERM']);
    });
  });
});
