import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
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
  nodeLauncher?: NodeLauncher;
  resolveManagedImage?: NodeFeishuLocalPortOptions['resolveManagedImage'];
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
        write: async (next: string) => { setOwnerValue(scope, next); },
        assertCurrent: () => { if (owner !== scope) throw new Error('OWNER_SCOPE_CHANGED'); },
      };
    },
  };
  const port = createNodeFeishuLocalPort({
    platform: options.platform ?? 'linux',
    homeDir,
    profileDir: root,
    deviceId: () => 'device-fixture',
    credentials,
    ...(options.managedBinaryPath === null ? {} : { managedBinaryPath: options.managedBinaryPath ?? binary }),
    ...(options.additionalBinaryPaths ? { additionalBinaryPaths: options.additionalBinaryPaths } : {}),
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
  it('marks outputs above the byte cap as truncated CLI failures', async () => {
    const spawnFn = fakeSpawn((_argv, _env, child) => {
      setImmediate(() => {
        child.stdout.emit('data', Buffer.alloc(MAX_OUTPUT_BYTES + 1, 0x61));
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

  // 测试价值
  // - 生产入口与可观察结果：probeBinary()/runCli() 解析 npm cmd-shim 实际生成的 %dp0% .cmd 后，通过注入的平台 Node launcher 启动 JS 入口；argv 保持数组，shell 始终为 false。无法解析 shim 或缺少 launcher 时不启动并返回 CLI_FAILED。
  // - Bug／规则依据：cmd-shim@7 使用 "%dp0%\...\cli.js"；Node DEP0190 警告 shell:true 参数未转义只拼接；engineering-conventions.md §4 要求区分 .cmd / .exe 与 shell 差异；Desktop 正式包 process.execPath 是 Electron，不能当 Node 启动器。
  // - 现有覆盖缺口：既有 .cmd 测试手写 %~dp0 且使用 process.execPath，未覆盖真实 npm 格式、平台 Node launcher 注入、缺少 launcher 时 fail-closed，以及 additionalBinaryPaths 的对称路径。
  // - 最小失败输入：platform=win32 的 npm 生成式 .cmd shim + `A&B & calc.exe` argv；或只有 `@echo off` 的 .cmd 文件；或不注入 nodeLauncher。
  // - tier：unit（进程内 fs fake、spawn fake 与 launcher fake，不依赖真实 Windows 或真实 CLI）。
  // - 实测耗时：pnpm --filter @cindy/mcps exec vitest run src/__tests__/feishuLocalNodePort.test.ts，365ms。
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

    // 测试价值
    // - 生产入口与可观察结果：在 Windows npm .cmd shim 的异步 fs.access 上切换 owner，验证解析完 shim 后、启动 Node launcher 之前会重新核对发起 owner，不会用 A 的凭证执行 B 账号下的写命令。
    // - Bug／规则依据：owner 绑定必须覆盖单次 CLI 调用内部的每个 await；spawnBoundCli 只在启动前后断言，漏掉 shim 文件 I/O 窗口。Codex P1（PR #11697 discussion_r4811860427）。
    // - 现有覆盖缺口：既有 Windows shim 测试只覆盖解析格式、argv 边界与缺少 launcher，没有覆盖 owner 在 shim 解析期间切换。
    // - 最小失败输入：platform=win32 + npm 生成式 .cmd + shim 目标 fs.access gate 上 A→B 切换；修复前 launcher 会启动并返回成功。
    // - tier：unit（fs.access、spawn 与 Node launcher 均为进程内桩，显式 Promise gate，不依赖真实 Windows 或 CLI）。
    // - 实测耗时：pnpm --filter @cindy/mcps exec vitest run src/__tests__/feishuLocalNodePort.test.ts，<1s。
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

  // 测试价值
  // - 生产入口与可观察结果：用共享 Node 端口的 probeBinary() 在 Linux/macOS 的固定 pnpm 10 全局 bin 目录放入可执行文件，验证无需 managedBinaryPath 或 additionalBinaryPaths 也能识别并启动。
  // - Bug／规则依据：pnpm 10 的全局可执行目录不含 `bin` 子层；固定候选漏掉这两个平台路径会让两端都报 LOCAL_CLI_NOT_INSTALLED。Codex P2（PR #11697 discussion_r4811310641）。
  // - 现有覆盖缺口：既有 Windows .cmd 测试覆盖 Windows 固定候选，没有覆盖 POSIX pnpm 全局目录的对称路径。
  // - 最小失败输入：platform=linux/darwin、managedBinaryPath=null、无任何 additionalBinaryPaths，仅在 pnpm bin 根目录放 lark-cli。
  // - tier：unit（真实临时文件 + 进程内 spawn 桩，不扫描 PATH、不启动真实 CLI）。
  // - 实测耗时：pnpm --filter @cindy/mcps exec vitest run src/__tests__/feishuLocalNodePort.test.ts，<1s。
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

  it('imports a terminal login without starting a new device flow', async () => {
    const spawnFn = fakeSpawn((argv, _env, child) => {
      setImmediate(() => {
        if (argv[0] === 'auth' && argv[1] === 'status') {
          child.stdout.emit('data', Buffer.from(JSON.stringify({ identities: { user: {
            available: true, tokenStatus: 'valid', scope: 'sheets:spreadsheet drive:drive', userName: 'Fixture User',
          } } })));
        }
        child.emit('close', 0);
      });
    });
    const { port, credentials } = await createPort({ spawnFn, initial: null });
    const result = await port.connect({ mode: 'import-terminal', beforeCommit: async () => {} });
    expect(result.ok).toBe(true);
    expect(credentials.value).not.toBeNull();
    expect(spawnFn.mock.calls.some(([, argv]) => argv.includes('auth') && argv.includes('status'))).toBe(true);
    expect(spawnFn.mock.calls.some(([, argv]) => argv.includes('login'))).toBe(false);
  });

  it('passes only a validated verification URL to the setup callback', async () => {
    const spawnFn = fakeSpawn((argv, env, child) => {
      void (async () => {
        if (argv.includes('--no-wait')) {
          const payload = JSON.stringify({
            verification_url: 'https://open.feishu.cn/verify?user_code=ABC',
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
    const spawnFn = fakeSpawn((_argv, env, child) => {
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

  function loginSpawn(url: string) {
    return fakeSpawn((argv, env, child) => {
      void (async () => {
        if (argv.includes('--no-wait')) {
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

  // 测试价值
  // - 生产入口与可观察结果：从 readAuth / runCli / connect 分别发起，在 resolveBinary 的固定 await 点切换数据 owner；再让 CLI 运行中切换 owner，验证旧任务既不会启动新命令，也不会返回或写回新 owner 的凭证。
  // - Bug／规则依据：凭证按账号隔离；owner 绑定必须在任何 await（尤其 fs.access 探测 CLI）之前捕获并贯穿执行，迟到的 A 结果不能绑定 B。Codex P1（PR #11697 discussion_r4810960741）。
  // - 现有覆盖缺口：既有测试只覆盖提交前 owner 变化，没有覆盖 resolveBinary / CLI 运行中间的账号切换，也没有覆盖 readAuth 与 connect 的对称路径。
  // - 最小失败输入：owner A 发起调用，在 fs.access 或 spawn 的显式 Promise gate 上切到 owner B；修复前会启动 CLI 或返回旧 owner 结果。
  // - tier：unit（fs.access / spawn 均为进程内桩，显式 Promise gate，不依赖真实 CLI 或等待）。
  // - 实测耗时：pnpm --filter @cindy/mcps exec vitest run src/__tests__/feishuLocalNodePort.test.ts，<1s。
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

  // 测试价值
  // - 生产入口与可观察结果：从真实共享 Node 端口发起 CLI 与 resolveImage，检查 Windows 大小写混写的 LARKSUITE_CLI_* 覆盖不会进入子进程；并让 owner 在 fs.copyFile 的显式 gate 上切换，验证临时过户目录在失败返回前被清理。
  // - Bug／规则依据：Windows env key 大小写不敏感；owner 绑定变化时迟到的私有图片不得留在 profileDir。Codex P1/P2（PR #11697 discussion_r4811701456 / r4811701462）。
  // - 现有覆盖缺口：既有 env 测试只覆盖精确大写前缀；既有 owner 测试只覆盖凭证/CLI，不覆盖临时图片文件的生命周期。
  // - 最小失败输入：win32 + `larksuite_cli_home` / `Larksuite_Cli_Profile`；或 owner 在 copyFile 期间切换。
  // - tier：unit（进程内 env、fs.copyFile 与 owner binding 桩，显式 Promise gate，不启动真实 CLI）。
  // - 实测耗时：pnpm --filter @cindy/mcps exec vitest run src/__tests__/feishuLocalNodePort.test.ts，<1s。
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

  // 测试价值
  // - 生产入口与可观察结果：runCli() 在超时后对直接 spawn 与 Windows shim 的 Node launcher 子进程都先发 SIGTERM，再在有限宽限期内 SIGKILL 并直接完成；忽略终止信号的 CLI 不会让 Promise 永久挂起，SIGTERM 后及时 close 的路径不会额外 SIGKILL。
  // - Bug／规则依据：凭证物化目录只在 spawnCli() 结算后清理；CLI 捕获/忽略 SIGTERM 且不发出 close/error 会拖住 readAuth 与写操作。Codex P2（PR #11697 discussion_r4812363780）；engineering-conventions.md 要求用假时钟覆盖竞态/生命周期。
  // - 现有覆盖缺口：既有测试只覆盖正常 close、输出截断与 shim 解析，没有覆盖「超时后无终端事件」及直接 spawn / 平台 launcher 两条对称路径。
  // - 最小失败输入：fake timers + 子进程吞掉 SIGTERM 且不发 close/error；修复前 runCli() 永不结算、kill 只有 SIGTERM。
  // - tier：unit（进程内 fake child、临时 shim 与假时钟，不启动真实 CLI、不等待真实时间）。
  // - 实测耗时：pnpm --filter @cindy/mcps exec vitest run src/__tests__/feishuLocalNodePort.test.ts，<1s。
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
