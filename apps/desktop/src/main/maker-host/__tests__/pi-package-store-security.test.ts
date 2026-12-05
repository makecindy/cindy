import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fsSync, {
  mkdirSync,
  mkdtempSync,
  promises as fs,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import type { PiPackageMutationRequest } from '../../../shared/piPackages.js';
import { atomicWriteFileSync } from '../../utils/atomicWriteFile.js';

// Windows 未开启 Developer Mode / 无 Create Symbolic Link 权限时，文件 symlink
// 会返回 EPERM；目录 junction 不受此限制，但本文件的竞态用例必须替换单个文件。
// 探测真实 OS 能力，避免把权限差异误报成产品回归。
function canCreateFileSymlink(): boolean {
  const probeRoot = mkdtempSync(path.join(os.tmpdir(), 'cindy-pi-package-file-link-probe-'));
  const link = path.join(probeRoot, 'link');
  try {
    symlinkSync(path.join(probeRoot, 'target'), link, 'file');
    return true;
  } catch {
    return false;
  } finally {
    rmSync(probeRoot, { recursive: true, force: true });
  }
}

const canLinkFile = canCreateFileSymlink();

// Peer Mains publish change tokens with an atomic rename. A plain writeFile
// truncates first, and the directory watcher can observe that empty moment as
// a missing token, which a recovery test would then count as a token edge.
function writePeerToken(tokenPath: string, contents: string): void {
  atomicWriteFileSync(tokenPath, contents);
}

const runtime = vi.hoisted(() => ({
  userData: '',
  listOutput: '',
  listOutcomes: [] as Array<{ stdout?: string; stderr?: string; exitCode: number }>,
  version: '0.83.0',
  fallbackCalls: [] as boolean[],
  fallbackError: undefined as Error | undefined,
  stderr: '',
  stdout: '',
  exitCode: 0 as number | null,
  spawnError: null as Error | null,
  spawns: [] as Array<{ args: string[]; env: Record<string, string | undefined>; detached?: boolean }>,
  holdMutationCommand: false,
  holdListCommand: false,
  pendingClose: null as null | ((code: number) => void),
  spawnHook: null as null | ((args: string[]) => void),
}));


const processRuntime = vi.hoisted(() => ({
  killTree: vi.fn(),
  pendingTreeSettled: null as null | (() => void),
}));

const lockRuntime = vi.hoisted(() => ({
  calls: [] as Array<{ lockPath: string; label: string; waitMs?: number }>,
  tail: Promise.resolve() as Promise<void>,
  active: 0,
  maxActive: 0,
  nextStatus: null as null | { held: false; reason: 'busy' | 'unavailable' },
}));

const loggerRuntime = vi.hoisted(() => ({
  warn: vi.fn(),
  info: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => runtime.userData },
}));

vi.mock('../../agent-binaries/index.js', () => ({
  getReadyBinaryPath: () => '/mock/0.83.0/pi',
  updateReadyPiBinary: async (force: boolean) => {
    runtime.fallbackCalls.push(force);
    if (runtime.fallbackError) throw runtime.fallbackError;
    runtime.version = '0.85.1';
    runtime.exitCode = 0;
    runtime.stderr = '';
    return '0.85.1';
  },
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({
    trace: vi.fn(), debug: vi.fn(), info: loggerRuntime.info, warn: loggerRuntime.warn, error: vi.fn(), fatal: vi.fn(),
    child() { return this; },
  }),
}));

vi.mock('../../device-link/crossProcessLock.js', () => ({
  withSecurityBoundaryLock: vi.fn(async (
    lockPath: string,
    options: { label: string; waitMs?: number },
    task: (status: { held: true } | { held: false; reason: 'busy' | 'unavailable' }) => Promise<unknown>,
  ) => {
    lockRuntime.calls.push({ lockPath, label: options.label, waitMs: options.waitMs });
    if (lockRuntime.nextStatus) {
      const status = lockRuntime.nextStatus;
      lockRuntime.nextStatus = null;
      return task(status);
    }
    const previous = lockRuntime.tail;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    lockRuntime.tail = previous.then(() => gate);
    await previous.catch(() => undefined);
    lockRuntime.active += 1;
    lockRuntime.maxActive = Math.max(lockRuntime.maxActive, lockRuntime.active);
    try {
      return await task({ held: true });
    } finally {
      lockRuntime.active -= 1;
      release();
    }
  }),
}));

vi.mock('../../scheduler-host/proc-util.js', () => ({
  killProcessTree: (...args: unknown[]) => {
    processRuntime.killTree(...args);
    processRuntime.pendingTreeSettled = args[2] as (() => void) | undefined ?? null;
  },
}));

vi.mock('node:child_process', () => ({
  spawn: (_binary: string, args: string[], options: { env?: Record<string, string | undefined>; detached?: boolean }) => {
    runtime.spawns.push({ args: [...args], env: { ...(options.env ?? {}) }, detached: options.detached });
    const stdoutHandlers: Array<(chunk: Buffer) => void> = [];
    const stderrHandlers: Array<(chunk: Buffer) => void> = [];
    const closeHandlers: Array<(code: number) => void> = [];
    const errorHandlers: Array<(error: Error) => void> = [];
    const child = {
      stdout: { on: (_event: string, handler: (chunk: Buffer) => void) => stdoutHandlers.push(handler) },
      stderr: { on: (_event: string, handler: (chunk: Buffer) => void) => stderrHandlers.push(handler) },
      once: (event: string, handler: ((code: number) => void) | ((error: Error) => void)) => {
        if (event === 'close') closeHandlers.push(handler as (code: number) => void);
        if (event === 'error') errorHandlers.push(handler as (error: Error) => void);
      },
      kill: vi.fn(),
      pid: 4242,
      exitCode: null,
      signalCode: null,
    };
    runtime.pendingClose = (code) => {
      for (const handler of closeHandlers) handler(code);
    };
    queueMicrotask(() => {
      if (runtime.spawnError) {
        for (const handler of errorHandlers) handler(runtime.spawnError);
        return;
      }
      if (runtime.holdMutationCommand && !args.includes('list')) return;
      runtime.spawnHook?.(args);
      const outcome = args.includes('list') ? runtime.listOutcomes.shift() : undefined;
      if (args.includes('list')) {
        for (const handler of stdoutHandlers) {
          handler(Buffer.from(outcome?.stdout ?? runtime.listOutput));
        }
      }
      if (args.includes('--version')) for (const handler of stdoutHandlers) handler(Buffer.from(runtime.version));
      if (!args.includes('list') && !args.includes('--version') && runtime.stdout) {
        for (const handler of stdoutHandlers) handler(Buffer.from(runtime.stdout));
      }
      const stderr = outcome?.stderr ?? runtime.stderr;
      if (stderr) {
        for (const handler of stderrHandlers) handler(Buffer.from(stderr));
      }
      if (runtime.holdListCommand && args.includes('list')) return;
      for (const handler of closeHandlers) handler((outcome?.exitCode ?? runtime.exitCode) as number);
    });
    return child;
  },
}));

const roots: string[] = [];

async function createPackage(options?: {
  oversizedManifest?: boolean;
  lifecycleScript?: boolean;
  source?: string;
  peerDependencies?: Record<string, string>;
}): Promise<{
  root: string;
  source: string;
}> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-security-pkg-'));
  roots.push(root);
  const source = options?.source
    ?? (options?.oversizedManifest ? 'npm:oversized-package' : 'npm:test-extension');
  const prompts = options?.oversizedManifest
    ? Array.from({ length: 257 }, (_, index) => `prompts/${index}.md`)
    : ['./prompts'];
  await fs.mkdir(path.join(root, 'extensions'), { recursive: true });
  await fs.mkdir(path.join(root, 'prompts'), { recursive: true });
  await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
    name: source.slice(4),
    version: '1.0.0',
    pi: { extensions: ['./extensions'], prompts },
    ...(options?.lifecycleScript ? { scripts: { postinstall: 'node generate.js' } } : {}),
    ...(options?.peerDependencies ? { peerDependencies: options.peerDependencies } : {}),
  }));
  await fs.writeFile(path.join(root, 'extensions', 'index.ts'), `
    export default function setup(pi: any) {
      pi.registerCommand('managed-test', {
        handler(_args: string, ctx: any) { ctx.ui.notify('ok'); },
      });
    }
  `);
  await fs.writeFile(path.join(root, 'prompts', 'hello.md'), '---\ndescription: hello\n---\nHello\n');
  runtime.listOutput = `User packages:\n  ${source}\n    ${root}\n`;
  return { root, source };
}

async function createSkillOnlyPackage(source: string): Promise<{ root: string; source: string }> {
  const pkg = await createPackage({ source });
  await fs.rm(path.join(pkg.root, 'extensions'), { recursive: true, force: true });
  await fs.rm(path.join(pkg.root, 'prompts'), { recursive: true, force: true });
  await fs.mkdir(path.join(pkg.root, 'skills', 'managed-skill'), { recursive: true });
  await fs.writeFile(path.join(pkg.root, 'package.json'), JSON.stringify({
    name: source.slice(4),
    version: '1.0.0',
    pi: { skills: ['./skills'] },
  }));
  await fs.writeFile(
    path.join(pkg.root, 'skills', 'managed-skill', 'SKILL.md'),
    '# Managed skill\n',
  );
  return pkg;
}

beforeEach(async () => {
  runtime.userData = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-security-home-'));
  roots.push(runtime.userData);
  runtime.listOutput = '';
  runtime.listOutcomes = [];
  runtime.stderr = '';
  runtime.stdout = '';
  runtime.spawnError = null;
  runtime.exitCode = 0;
  runtime.fallbackCalls = [];
  runtime.fallbackError = undefined;
  runtime.version = '0.83.0';
  runtime.spawns = [];
  runtime.holdMutationCommand = false;
  runtime.holdListCommand = false;
  runtime.pendingClose = null;
  runtime.spawnHook = null;
  loggerRuntime.warn.mockReset();
  processRuntime.killTree.mockReset();
  processRuntime.pendingTreeSettled = null;
  lockRuntime.calls = [];
  lockRuntime.tail = Promise.resolve();
  lockRuntime.active = 0;
  lockRuntime.maxActive = 0;
  lockRuntime.nextStatus = null;
  loggerRuntime.info.mockReset();
  vi.resetModules();
});

afterEach(async () => {
  vi.useRealTimers();
  // Palette reads refresh the advisory projection in the background; let it and
  // the resulting state write finish before the temp roots disappear.
  try {
    const store = await import('../pi-package-store.js');
    await store.__testing.settleInspectionProjection();
  } catch {
    /* a test may have replaced the store module */
  }
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

async function mutateAuthorized(
  store: typeof import('../pi-package-store.js'),
  request: import('../../../shared/piPackages.js').PiPackageMutationRequest,
  hooks?: import('../pi-package-store.js').PiPackageMutationHooks,
) {
  const { issuePiPackageMutationGrant } = await import('../pi-package-mutation-grant.js');
  return store.mutatePiPackage(request, issuePiPackageMutationGrant(request), hooks);
}

describe('Pi package executable-code boundary', () => {
  it('uses a safe basename for a manifest-less local package display name', async () => {
    const { root } = await createPackage({ source: '' });
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
      version: '1.0.0',
      pi: { extensions: ['./extensions'], prompts: ['./prompts'] },
    }));
    runtime.listOutput = `User packages:\n  ${root}\n    ${root}\n`;
    const store = await import('../pi-package-store.js');

    const result = await store.listPiPackages();

    expect(result.packages).toMatchObject([{
      source: root,
      name: path.basename(root),
    }]);
    expect(result.packages[0]?.name).not.toContain(path.dirname(root));
  });

  it.each([
    ['npm', 'npm:oversized-display'],
    ['git', 'git:https://example.com/acme/oversized-display.git'],
    ['local', 'file:/tmp/oversized-display'],
  ])('bounds untrusted package and frontmatter display fields for %s sources', async (_kind, source) => {
    const { root } = await createPackage({ source });
    const longName = '名'.repeat(400);
    const longVersion = 'v'.repeat(400);
    const longSkillName = '技'.repeat(400);
    const longDescription = '说'.repeat(2_000);
    await fs.mkdir(path.join(root, 'skills', 'oversized'), { recursive: true });
    await fs.writeFile(path.join(root, 'skills', 'oversized', 'SKILL.md'), [
      '---',
      `name: ${longSkillName}`,
      `description: ${longDescription}`,
      '---',
      'skill body',
      '',
    ].join('\n'));
    await fs.writeFile(path.join(root, 'prompts', 'hello.md'), [
      '---',
      `description: ${longDescription}`,
      '---',
      'prompt body',
      '',
    ].join('\n'));
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
      name: longName,
      version: longVersion,
      pi: {
        extensions: [],
        skills: ['./skills'],
        prompts: ['./prompts'],
        themes: [],
      },
    }));

    const store = await import('../pi-package-store.js');
    const result = await store.listPiPackages();
    const pkg = result.packages[0]!;
    const skill = pkg.resources.find((resource) => resource.kind === 'skill')!;
    expect(pkg.name.endsWith('…')).toBe(true);
    expect(Buffer.byteLength(pkg.name, 'utf8')).toBeLessThanOrEqual(256);
    expect(pkg.version?.endsWith('…')).toBe(true);
    expect(Buffer.byteLength(pkg.version!, 'utf8')).toBeLessThanOrEqual(128);
    expect(skill.name.endsWith('…')).toBe(true);
    expect(Buffer.byteLength(skill.name, 'utf8')).toBeLessThanOrEqual(256);

    const resources = await store.resolveManagedPiPackageResources();
    expect(resources.skills[0]?.name.endsWith('…')).toBe(true);
    expect(Buffer.byteLength(resources.skills[0]!.description!, 'utf8')).toBeLessThanOrEqual(1_024);
    expect(resources.skills[0]?.description?.endsWith('…')).toBe(true);
    const commands = await store.listManagedPiPromptCommands();
    expect(commands[0]?.description.endsWith('…')).toBe(true);
    expect(Buffer.byteLength(commands[0]!.description, 'utf8')).toBeLessThanOrEqual(1_024);
  });

  it('keeps the maximum package roster projection bounded', async () => {
    const entries: string[] = ['User packages:'];
    for (let index = 0; index < 128; index += 1) {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-roster-pkg-'));
      roots.push(root);
      const source = `npm:oversized-roster-${index}`;
      await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
        name: `package-${index}-${'n'.repeat(4_096)}`,
        version: `version-${index}-${'v'.repeat(4_096)}`,
        pi: { extensions: [], skills: [], prompts: [], themes: [] },
      }));
      entries.push(`  ${source}`, `    ${root}`);
    }
    runtime.listOutput = `${entries.join('\n')}\n`;

    const store = await import('../pi-package-store.js');
    // 本用例只验证超长元数据的截断与总量上限；固定时钟，避免慢速 runner 触发
    // 单包检查时限后降级成 inspection-limit 投影（名称即来源、不截断）。
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    let result: Awaited<ReturnType<typeof store.listPiPackages>>;
    try {
      result = await store.listPiPackages();
    } finally {
      clock.mockRestore();
    }
    expect(result.packages).toHaveLength(128);
    expect(result.packages.filter((pkg) => pkg.warning === 'inspection-limit')).toEqual([]);
    expect(result.packages.every((pkg) => pkg.name.endsWith('…'))).toBe(true);
    expect(result.packages.every((pkg) => pkg.version?.endsWith('…'))).toBe(true);
    expect(Buffer.byteLength(JSON.stringify(result), 'utf8')).toBeLessThan(128 * 1_024);
  });

  it('keeps a valid native roster above the diagnostic stdout limit actionable', async () => {
    const entries: string[] = ['User packages:'];
    const rootsBySource = new Map<string, string>();
    for (let index = 0; index < 128; index += 1) {
      const source = `npm:package-${index}-${'s'.repeat(1_024)}`;
      const installedRoot = `/managed/package-${index}/${'p'.repeat(1_024)}`;
      rootsBySource.set(source, installedRoot);
      entries.push(`  ${source}`, `    ${installedRoot}`);
    }
    runtime.listOutput = `${entries.join('\n')}\n`;
    expect(Buffer.byteLength(runtime.listOutput, 'utf8')).toBeGreaterThan(128 * 1_024);
    const store = await import('../pi-package-store.js');

    await expect(store.listPiPackages()).resolves.toMatchObject({
      available: true,
      packages: expect.arrayContaining([
        expect.objectContaining({ source: [...rootsBySource.keys()][0] }),
        expect.objectContaining({ source: [...rootsBySource.keys()][127] }),
      ]),
    });
    await expect(store.resolveManagedPiNativePackagePaths()).resolves.toEqual(
      [...rootsBySource.values()],
    );
  });

  it.each(['darwin'] as const)(
    'waits for timed-out package trees to close on %s',
    async (platform) => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      try {
        const store = await import('../pi-package-store.js');
        runtime.holdMutationCommand = true;
        let settled = false;
        const pending = store.runPiPackageCommand(['install', 'npm:test'], 1).finally(() => {
          settled = true;
        });
        await vi.waitFor(() => {
          expect(processRuntime.killTree).toHaveBeenCalledOnce();
        }, { timeout: 1_000 });
        expect(processRuntime.killTree).toHaveBeenCalledWith(
          4242,
          expect.any(Object),
          expect.any(Function),
          { requireWindowsIdentityBoundTermination: true },
        );
        expect(runtime.spawns.at(-1)?.detached).toBe(true);
        expect(settled).toBe(false);
        runtime.pendingClose?.(1);
        await Promise.resolve();
        expect(settled).toBe(false);
        processRuntime.pendingTreeSettled?.();
        await expect(pending).rejects.toThrow(/timed out/);
        const { piPackageCommandDiagnostic } = await import('../pi-package-diagnostic.js');
        await pending.catch((error) => {
          expect(piPackageCommandDiagnostic(error)).toMatchObject({ outcome: 'timed-out', exitCode: 1 });
        });
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      }
    },
  );

  it.each(['darwin'] as const)(
    'force-settles a timed-out package tree when stdio never closes on %s',
    async (platform) => {
      const originalPlatform = process.platform;
      Object.defineProperty(process, 'platform', { value: platform, configurable: true });
      try {
        const store = await import('../pi-package-store.js');
        runtime.holdMutationCommand = true;
        let failure: unknown;
        const pending = store.runPiPackageCommand(['install', 'npm:test'], 1).catch((error) => {
          failure = error;
        });

        await vi.waitFor(() => {
          expect(processRuntime.killTree).toHaveBeenCalledOnce();
        }, { timeout: 1_000 });
        processRuntime.pendingTreeSettled?.();
        // real-wait: allow the real package-runtime watcher deadline to elapse.
        await new Promise((resolve) => setTimeout(resolve, 900));
        expect(failure).toBeUndefined();
        expect(runtime.pendingClose).not.toBeNull();
        await pending;
        expect(failure).toBeInstanceOf(Error);
        expect((failure as Error).message).toMatch(/timed out/);
        const { piPackageCommandDiagnostic } = await import('../pi-package-diagnostic.js');
        expect(piPackageCommandDiagnostic(failure)).toMatchObject({ outcome: 'timed-out', exitCode: null });
      } finally {
        Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
      }
    },
  );

  it('keeps a timed-out Windows package mutation fail closed without a proven tree termination', async () => {
    const originalPlatform = process.platform;
    Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
    try {
      const store = await import('../pi-package-store.js');
      runtime.holdMutationCommand = true;
      let settled = false;
      void store.runPiPackageCommand(['install', 'npm:test'], 1).finally(() => {
        settled = true;
      });

      await vi.waitFor(() => {
        expect(processRuntime.killTree).toHaveBeenCalledOnce();
      }, { timeout: 1_000 });
      expect(processRuntime.killTree).toHaveBeenCalledWith(
        4242,
        expect.any(Object),
        expect.any(Function),
        { requireWindowsIdentityBoundTermination: true },
      );
      expect(runtime.spawns.at(-1)?.detached).toBe(false);

      runtime.pendingClose?.(1);
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(settled).toBe(false);
    } finally {
      Object.defineProperty(process, 'platform', { value: originalPlatform, configurable: true });
    }
  });

  it('binds mutation grants to one exact request and rejects replay', async () => {
    const { source } = await createPackage();
    const store = await import('../pi-package-store.js');
    const { issuePiPackageMutationGrant } = await import('../pi-package-mutation-grant.js');
    const request = { action: 'install' as const, source };
    const grant = issuePiPackageMutationGrant(request);

    await expect(store.mutatePiPackage({ action: 'remove', source })).rejects.toThrow(
      /explicit authorization/i,
    );

    await expect(store.mutatePiPackage({ action: 'update', source }, grant)).rejects.toThrow(
      /invalid or expired/i,
    );
    await expect(store.mutatePiPackage(request, grant)).rejects.toThrow(/invalid or expired/i);

    const fresh = issuePiPackageMutationGrant(request);
    await expect(store.mutatePiPackage(request, fresh)).resolves.toMatchObject({ changed: true });
    await expect(store.mutatePiPackage(request, fresh)).rejects.toThrow(/invalid or expired/i);
  });

  it('marks only failures that reached a native command or durable state write', async () => {
    const { source } = await createPackage();
    const store = await import('../pi-package-store.js');

    const validationFailure = await mutateAuthorized(store, {
      action: 'install',
      source: '-invalid',
    }).catch((error: unknown) => error);
    expect(store.piPackageMutationMayHaveChangedState(validationFailure)).toBe(false);

    runtime.exitCode = 1;
    const runtimeFence = vi.fn();
    const commandFailure = await mutateAuthorized(store, {
      action: 'install',
      source,
    }, {
      onRuntimeInvalidationPublished: runtimeFence,
    }).catch((error: unknown) => error);
    expect(store.piPackageMutationMayHaveChangedState(commandFailure)).toBe(true);
    expect(runtimeFence).toHaveBeenCalledOnce();
  });

  it.each([
    ['install', 'npm ERR! code ETARGET No matching version found'],
    ['update', 'getaddrinfo ENOTFOUND registry.example'],
    ['remove', 'npm ERR! code E404 package not found'],
  ] as const)('does not request runtime convergence for a deterministic %s failure', async (
    action,
    stderr,
  ) => {
    const { source } = await createPackage();
    const store = await import('../pi-package-store.js');
    runtime.exitCode = 1;
    runtime.stderr = stderr;

    const failure = await mutateAuthorized(store, { action, source }).catch((error: unknown) => error);

    expect(store.piPackageMutationMayHaveChangedState(failure)).toBe(false);
  });

  it('keeps native package enablement independent from optional snapshot approval metadata', async () => {
    const { root, source } = await createPackage();
    await fs.mkdir(path.join(root, 'skills', 'sample'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'skills', 'sample', 'SKILL.md'),
      '---\nname: sample\ndescription: sample skill\n---\nold skill\n',
    );
    const manifest = JSON.parse(await fs.readFile(path.join(root, 'package.json'), 'utf8')) as {
      pi: { skills?: string[] };
    };
    manifest.pi.skills = ['./skills'];
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify(manifest));
    const store = await import('../pi-package-store.js');

    const initial = await store.listPiPackages();
    expect(initial.packages[0]).toMatchObject({
      source,
      enabled: true,
    });
    await expect(
      store.mutatePiPackage({
        action: 'set-enabled',
        source,
        enabled: true,
      }),
    ).rejects.toThrow(/explicit authorization/);

    const approved = await mutateAuthorized(store, {
      action: 'set-enabled',
      source,
      enabled: true,
    });
    expect(approved.affectedPackage).toMatchObject({ source, enabled: true });
    expect(approved.affectedPackage?.requiresExtensionApproval).toBeUndefined();
    const snapshotRoot = path.join(runtime.userData, 'session-home', 'managed-packages');
    const snapshot = await store.resolveManagedPiPackageResources({ snapshotRoot });
    const snapshotExtension = path.join(snapshotRoot, '0', 'extensions', 'index.ts');
    const snapshotSkill = path.join(snapshotRoot, '0', 'skills', 'sample', 'SKILL.md');
    const snapshotPrompt = path.join(snapshotRoot, '0', 'prompts', 'hello.md');
    expect(snapshot).toMatchObject({
      extensions: [snapshotExtension],
      skills: [{ path: snapshotSkill, name: 'sample' }],
      promptTemplates: [snapshotPrompt],
      packageRoots: [path.join(snapshotRoot, '0')],
    });
    const frozenResources = await Promise.all([
      fs.readFile(snapshotExtension, 'utf8'),
      fs.readFile(snapshotSkill, 'utf8'),
      fs.readFile(snapshotPrompt, 'utf8'),
    ]);
    await fs.writeFile(path.join(root, 'extensions', 'index.ts'), 'export default function changed() {}');
    await fs.writeFile(path.join(root, 'skills', 'sample', 'SKILL.md'), '# changed');
    await fs.writeFile(path.join(root, 'prompts', 'hello.md'), 'changed');
    await expect(Promise.all([
      fs.readFile(snapshotExtension, 'utf8'),
      fs.readFile(snapshotSkill, 'utf8'),
      fs.readFile(snapshotPrompt, 'utf8'),
    ])).resolves.toEqual(frozenResources);

    const updated = await mutateAuthorized(store, { action: 'update', source });
    expect(updated.affectedPackage).toMatchObject({
      source,
      enabled: true,
    });
    expect(updated.affectedPackage?.requiresExtensionApproval).toBeUndefined();
    await fs.rm(root, { recursive: true, force: true });
    await expect(Promise.all([
      fs.readFile(snapshotExtension, 'utf8'),
      fs.readFile(snapshotSkill, 'utf8'),
      fs.readFile(snapshotPrompt, 'utf8'),
    ])).resolves.toEqual(frozenResources);
  });

  it('enables an Extension package from the same authorized install', async () => {
    const { source } = await createPackage();
    const store = await import('../pi-package-store.js');

    const installed = await mutateAuthorized(store, { action: 'install', source });

    expect(installed.affectedPackage).toMatchObject({
      source,
      enabled: true,
    });
    expect(installed.affectedPackage?.requiresExtensionApproval).toBeUndefined();
    expect(installed.packages).toMatchObject([{ source, enabled: true }]);
  });

  it('feeds installed roots to Pi native discovery without requiring Cindy approval', async () => {
    const { root, source } = await createPackage();
    const store = await import('../pi-package-store.js');

    await expect(store.resolveManagedPiNativePackagePaths()).resolves.toEqual([root]);

    await mutateAuthorized(store, { action: 'set-enabled', source, enabled: false });
    await expect(store.resolveManagedPiNativePackagePaths()).resolves.toEqual([]);
  });

  it('collects startup metadata without copying native packages into a session snapshot', async () => {
    const { root, source } = await createSkillOnlyPackage('npm:native-startup-metadata');
    const aliasParent = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-security-alias-'));
    roots.push(aliasParent);
    const aliasRoot = path.join(aliasParent, 'package-link');
    await fs.symlink(root, aliasRoot, process.platform === 'win32' ? 'junction' : 'dir');
    runtime.listOutput = `User packages:\n  ${source}\n    ${aliasRoot}\n`;
    const canonicalRoot = await fs.realpath(aliasRoot);
    const store = await import('../pi-package-store.js');
    const copySpy = vi.spyOn(fs, 'copyFile');
    try {
      await expect(store.resolveManagedPiPackageResources({
        startupTraceId: '0123456789abcdef',
      })).resolves.toMatchObject({
        skills: [expect.objectContaining({
          path: path.join(canonicalRoot, 'skills', 'managed-skill', 'SKILL.md'),
        })],
        packageRoots: [canonicalRoot],
      });
      expect(copySpy).not.toHaveBeenCalled();
      await expect(store.resolveManagedPiNativePackagePaths()).resolves.toEqual([aliasRoot]);
    } finally {
      copySpy.mockRestore();
    }
  });

  it('returns startup diagnostics while cache persistence waits for another instance', async () => {
    const { root } = await createPackage({ oversizedManifest: true });
    const store = await import('../pi-package-store.js');
    let release!: () => void;
    lockRuntime.tail = new Promise<void>((resolve) => { release = resolve; });
    try {
      const result = await store.resolveManagedPiPackageResources({ startupTraceId: '0123456789abcdef' });
      expect(result.packageRoots).toEqual([]);
      await vi.waitFor(() => expect(lockRuntime.calls).toHaveLength(1));
      expect(lockRuntime.calls[0]).toMatchObject({ label: 'pi-package-mutation', waitMs: 0 });
      // Native loading is independent of both advisory analysis and its write.
      await expect(store.resolveManagedPiNativePackagePaths()).resolves.toEqual([root]);
    } finally {
      release();
      await store.listPiPackages();
    }
  });

  it.each(['busy', 'unavailable'] as const)('skips optional cache persistence when the mutation lock is %s', async (reason) => {
    const { root } = await createPackage({ oversizedManifest: true });
    const store = await import('../pi-package-store.js');
    lockRuntime.nextStatus = { held: false, reason };
    await expect(store.resolveManagedPiPackageResources({ startupTraceId: '0123456789abcdef' }))
      .resolves.toEqual({ extensions: [], skills: [], promptTemplates: [], packageRoots: [] });
    await store.listPiPackages();
    expect(lockRuntime.calls).toHaveLength(1);
    expect(lockRuntime.calls[0]?.waitMs).toBe(0);
    await expect(fs.readFile(path.join(runtime.userData, 'pi-package-home', 'cindy-package-state.json')))
      .rejects.toMatchObject({ code: 'ENOENT' });
    await expect(store.resolveManagedPiNativePackagePaths()).resolves.toEqual([root]);
  });

  it('coalesces startup diagnostics and honors the existing short inspection cache', async () => {
    const { root } = await createSkillOnlyPackage('npm:concurrent-startup-metadata');
    const store = await import('../pi-package-store.js');
    const results = await Promise.all([
      store.resolveManagedPiPackageResources({ startupTraceId: '0123456789abcdef' }),
      store.resolveManagedPiPackageResources({ startupTraceId: 'fedcba9876543210' }),
    ]);
    expect(results[0].packageRoots).toEqual([await fs.realpath(root)]);
    expect(results[1]).toEqual(results[0]);
    expect(runtime.spawns.filter(({ args }) => args.includes('list'))).toHaveLength(1);
    await store.resolveManagedPiPackageResources({ startupTraceId: '1111111111111111' });
    expect(runtime.spawns.filter(({ args }) => args.includes('list'))).toHaveLength(1);
  });

  // 测试价值：冷启动调色板/会话读到的是上次巡检落盘的投影，不再等整次包巡检。
  // 覆盖缺口：既有用例都在同一进程内读，未覆盖「落盘 → 新进程 → 直接命中」。
  // 最小失败输入：先读一次生成投影，resetModules 后重读；断言 pi list 不再 spawn。
  // tier：unit（真实临时目录 + 进程内 spawn 计数）。
  it('serves the persisted projection after a restart without walking the store', async () => {
    const { root } = await createSkillOnlyPackage('npm:projection-restart');
    runtime.listOutput = `User packages:\n  npm:projection-restart\n    ${root}\n`;
    const store = await import('../pi-package-store.js');
    const first = await store.resolveManagedPiPackageResources({ startupTraceId: '0123456789abcdef' });
    expect(first.skills).toHaveLength(1);
    await store.__testing.settleInspectionProjection();
    const walks = runtime.spawns.filter(({ args }) => args.includes('list')).length;
    expect(walks).toBe(1);

    // A fresh module stands in for the next app process: it must answer from the
    // persisted projection instead of re-walking the package store.
    // reset-modules: 模拟下一次应用进程，隔离上面那次巡检的内存缓存与模块状态
    vi.resetModules();
    const restarted = await import('../pi-package-store.js');
    loggerRuntime.info.mockClear();
    const second = await restarted.resolveManagedPiPackageResources({ startupTraceId: 'fedcba9876543210' });
    expect(second.skills).toEqual(first.skills);
    // The read answered from the projection: no inspection stage ran, and the
    // counts come from the persisted projection rather than a fresh walk.
    const events = loggerRuntime.info.mock.calls
      .filter(([message, fields]) => message === 'pi startup stage'
        && (fields as Record<string, unknown>).startupTraceId === 'fedcba9876543210')
      .map(([, fields]) => fields as Record<string, unknown>);
    expect(events.find((event) => event.stage === 'package-inspection')).toMatchObject({
      status: 'skipped',
      durationMs: 0,
      packageCount: 1,
      resourceCount: 1,
    });
  });

  // 测试价值：投影只在其巡检身份仍然成立时复用；包商店变了必须等一次刷新再回答，
  // 不能让会话从已被替换的资源启动。
  // 覆盖缺口：既有 token-edge 用例只断言 pi list 次数，不区分「阻塞刷新」与「后台刷新」。
  // 最小失败输入：读到投影后写 peer token，再次读取必须重新 spawn 且不跑指纹。
  // tier：unit（真实临时目录 token + 进程内 spawn 计数）。
  it('waits for one fingerprint-free refresh when the store identity moved', async () => {
    const { root } = await createSkillOnlyPackage('npm:projection-moved');
    runtime.listOutput = `User packages:\n  npm:projection-moved\n    ${root}\n`;
    const store = await import('../pi-package-store.js');
    await store.resolveManagedPiPackageResources({ startupTraceId: '0123456789abcdef' });
    await store.__testing.settleInspectionProjection();
    const walks = runtime.spawns.filter(({ args }) => args.includes('list')).length;

    writePeerToken(
      path.join(runtime.userData, 'pi-package-home', 'cindy-package-change-token'),
      'peer:installed\n',
    );
    const refreshed = await store.resolveManagedPiPackageResources({
      startupTraceId: 'fedcba9876543210',
    });
    expect(refreshed.packageRoots).toEqual([await fs.realpath(root)]);
    expect(runtime.spawns.filter(({ args }) => args.includes('list')).length).toBe(walks + 1);

    const events = loggerRuntime.info.mock.calls
      .filter(([message, fields]) => message === 'pi startup stage'
        && (fields as Record<string, unknown>).startupTraceId === 'fedcba9876543210')
      .map(([, fields]) => fields as Record<string, unknown>);
    // The refreshing read still never computes approval fingerprints.
    expect(events.find((event) => event.stage === 'package-fingerprint')).toMatchObject({
      status: 'skipped',
    });
  });

  // 测试价值：设置页每次打开都重新巡检包商店，不复用调色板投影或 30 秒缓存，
  // 保证这一页展示的是当下事实而不是几秒前的快照。
  // 覆盖缺口：既有用例依赖 listPiPackages 复用检查缓存，未断言「每次打开都重读」。
  // 最小失败输入：连续两次 listPiPackages；断言每次都 spawn 一次 pi list。
  // tier：unit（真实临时目录 + 进程内 spawn 计数）。
  it('re-reads the package store for every Settings listing', async () => {
    const { root } = await createSkillOnlyPackage('npm:settings-fresh');
    runtime.listOutput = `User packages:
  npm:settings-fresh
    ${root}
`;
    const store = await import('../pi-package-store.js');
    const walks = () => runtime.spawns.filter(({ args }) => args.includes('list')).length;
    const before = walks();
    await store.listPiPackages();
    expect(walks()).toBe(before + 1);
    await store.listPiPackages();
    expect(walks()).toBe(before + 2);
  });

  // 测试价值：调色板的 prompt 命令与 skill 共用同一份投影，第二次读取不再走包巡检。
  // 覆盖缺口：既有 prompt 用例都在同一进程内首次读取。
  // 最小失败输入：读一次 prompt 命令后重置 spawn 计数再读；断言返回相同且无新 spawn。
  // tier：unit（真实临时目录 + 进程内 spawn 计数）。
  it('serves projected prompt commands without a second package walk', async () => {
    const { root, source } = await createPackage({ source: 'npm:projection-prompts' });
    runtime.listOutput = `User packages:\n  ${source}\n    ${root}\n`;
    const store = await import('../pi-package-store.js');
    await mutateAuthorized(store, { action: 'set-enabled', source, enabled: true });
    const first = await store.listManagedPiPromptCommands();
    expect(first.map((command) => command.name)).toContain('hello');
    await store.__testing.settleInspectionProjection();
    const walks = runtime.spawns.filter(({ args }) => args.includes('list')).length;

    const second = await store.listManagedPiPromptCommands();
    expect(second).toEqual(first);
    expect(runtime.spawns.filter(({ args }) => args.includes('list')).length).toBe(walks);
  });

  it('records in-flight inspection wait separately for each startup and skips completed-cache hits', async () => {
    const { root } = await createSkillOnlyPackage('npm:waiting-startup');
    const manifest = path.join(await fs.realpath(root), 'package.json');
    const store = await import('../pi-package-store.js');
    const open = fs.open.bind(fs);
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      if (!entered && path.resolve(String(args[0])) === manifest) {
        entered = true;
        await gate;
      }
      return open(...args);
    });
    const first = store.resolveManagedPiPackageResources({ startupTraceId: '0123456789abcdef' });
    let second: ReturnType<typeof store.resolveManagedPiPackageResources> | undefined;
    let clock: ReturnType<typeof vi.spyOn> | undefined;
    try {
      await vi.waitFor(() => expect(entered).toBe(true));
      const now = Date.now();
      clock = vi.spyOn(Date, 'now').mockReturnValue(now);
      second = store.resolveManagedPiPackageResources({ startupTraceId: 'fedcba9876543210' });
      clock.mockReturnValue(now + 125);
      release();
      const results = await Promise.all([first, second]);
      expect(results[1]).toEqual(results[0]);
      expect(results[1].skills).toHaveLength(1);
      const eventsFor = (trace: string) => loggerRuntime.info.mock.calls
        .filter(([message, fields]) => message === 'pi startup stage' && fields.startupTraceId === trace)
        .map(([, fields]) => fields as Record<string, unknown>);
      const waitingEvents = eventsFor('fedcba9876543210');
      expect(waitingEvents).toHaveLength(5);
      expect(waitingEvents.find((event) => event.stage === 'package-inspection')).toMatchObject({
        status: 'ok', durationMs: 125,
      });
      for (const event of waitingEvents.filter((event) => event.stage !== 'package-inspection')) {
        expect(event).toMatchObject({ status: 'skipped', durationMs: 0 });
      }
      await store.resolveManagedPiPackageResources({ startupTraceId: '1111111111111111' });
      for (const event of eventsFor('1111111111111111')) {
        expect(event).toMatchObject({ status: 'skipped', durationMs: 0 });
      }
      expect(runtime.spawns.filter(({ args }) => args.includes('list'))).toHaveLength(1);
    } finally {
      release();
      await Promise.allSettled([first, ...(second ? [second] : [])]);
      clock?.mockRestore();
      openSpy.mockRestore();
    }
  });

  // 测试价值：生产入口 resolveManagedPiPackageResources；用户看到的是相邻新对话不再重付整树扫描。
  // Bug 依据：旧 INSPECTION_CACHE_MS=1s 使间隔超过 1 秒的每次启动都重扫约 8s 的包树。
  // 覆盖缺口：既有缓存用例只验证同一时刻的并发合并，未验证时间前进后的复用。
  // 最小失败输入：一个 skill-only 包；fake clock 前进 2 秒（旧 TTL 已过期，新 TTL 仍有效）。
  // tier：unit（进程内 fake clock，无真实等待）。
  it('reuses a completed inspection across startups inside the longer cache window', async () => {
    const { root } = await createSkillOnlyPackage('npm:long-lived-inspection');
    const store = await import('../pi-package-store.js');
    const now = Date.now();
    const clock = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const first = await store.resolveManagedPiPackageResources({
        startupTraceId: '0123456789abcdef',
      });
      clock.mockReturnValue(now + 2_000);
      const second = await store.resolveManagedPiPackageResources({
        startupTraceId: 'fedcba9876543210',
      });
      expect(second).toEqual(first);
      expect(second.packageRoots).toEqual([await fs.realpath(root)]);
      expect(runtime.spawns.filter(({ args }) => args.includes('list'))).toHaveLength(1);
    } finally {
      clock.mockRestore();
    }
  });

  // 测试价值：生产入口 resolveManagedPiPackageResources；peer Main 改包后下一次启动必须看到新状态。
  // Bug 依据：单纯延长 TTL 会把 token 变化后的旧包元数据继续用于 30 秒（审批/加载视图陈旧）。
  // 覆盖缺口：既有 token 用例只验证监听器通知，未验证缓存命中路径上的代次校验。
  // 最小失败输入：一个 skill-only 包；一次 atomic token 写入，时间不前进（仍在 TTL 内）。
  // tier：unit（进程内 fake 包列表，真实临时目录 token 文件）。
  it.each([
    ['runtime', 'cindy-package-runtime-change-token', 'runtime:peer-edge\n'],
    ['view', 'cindy-package-view-change-token', 'view:peer-edge\n'],
  ])('re-inspects inside the cache window after a %s token edge', async (
    _kind, tokenFileName, tokenContents,
  ) => {
    const { root } = await createSkillOnlyPackage(`npm:token-edge-${_kind}`);
    const store = await import('../pi-package-store.js');
    const tokenDir = path.join(runtime.userData, 'pi-package-home');
    await fs.mkdir(tokenDir, { recursive: true });
    const first = await store.resolveManagedPiPackageResources({
      startupTraceId: '0123456789abcdef',
    });
    expect(runtime.spawns.filter(({ args }) => args.includes('list'))).toHaveLength(1);

    writePeerToken(path.join(tokenDir, tokenFileName), tokenContents);
    const second = await store.resolveManagedPiPackageResources({
      startupTraceId: 'fedcba9876543210',
    });
    expect(second).toEqual(first);
    expect(second.packageRoots).toEqual([await fs.realpath(root)]);
    expect(runtime.spawns.filter(({ args }) => args.includes('list'))).toHaveLength(2);
  });

  // 测试价值：生产入口 resolveManagedPiPackageResources；扫描期间发生的改动不能让旧结果变成新代次的缓存。
  // Bug 依据：在途扫描跨过 token edge 后若按旧代次写缓存，后续启动会一直读到包改动前的元数据。
  // 覆盖缺口：既有在途用例只测等待计时，没有在等待期间制造 token edge。
  // 最小失败输入：一个 skill-only 包；在 manifest 读取被 gate 住时写一次 token，结束后删回原状态。
  // tier：unit（进程内 fs.open gate + 真实临时目录 token 文件，无真实等待）。
  it('does not cache an inspection that finished after a token edge', async () => {
    const { root } = await createSkillOnlyPackage('npm:inflight-token-edge');
    const canonicalRoot = await fs.realpath(root);
    const tokenPath = path.join(runtime.userData, 'pi-package-home', 'cindy-package-runtime-change-token');
    await fs.mkdir(path.dirname(tokenPath), { recursive: true });
    const store = await import('../pi-package-store.js');
    const open = fs.open.bind(fs);
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      if (!entered && path.resolve(String(args[0])) === path.join(canonicalRoot, 'package.json')) {
        entered = true;
        await gate;
      }
      return open(...args);
    });
    try {
      const first = store.resolveManagedPiPackageResources({
        startupTraceId: '0123456789abcdef',
      });
      await vi.waitFor(() => expect(entered).toBe(true));
      writePeerToken(tokenPath, 'runtime:inflight-edge\n');
      release();
      await expect(first).resolves.toMatchObject({ packageRoots: [canonicalRoot] });
      // The in-flight call re-inspects once after the edge so its own result is
      // fresh: one walk that started before the token, one after it.
      expect(runtime.spawns.filter(({ args }) => args.includes('list'))).toHaveLength(2);

      // Restore the original token state: a cache written under the old
      // identity would now be a hit, while a stale result must re-inspect.
      await fs.rm(tokenPath, { force: true });
      const second = await store.resolveManagedPiPackageResources({
        startupTraceId: 'fedcba9876543210',
      });
      expect(second.packageRoots).toEqual([canonicalRoot]);
      expect(runtime.spawns.filter(({ args }) => args.includes('list'))).toHaveLength(3);
    } finally {
      release();
      openSpy.mockRestore();
    }
  });

  // 测试价值：证明启动资源读取跨过身份变化时，这一次返回的就是变化后的资源，
  // 而不是只清掉落盘投影、仍把停用前的 Skill 交给会话。
  // Bug 依据：issue #15121 维护者指出，身份变化分支在清理内存投影后仍 return 巡检开始时的 resources。
  // 覆盖缺口：既有 token edge 用例只验证下一次读取会重新巡检，不验证在途等待者本次拿到的结果。
  // 最小失败输入：一个 skill-only 包；manifest 读取被 gate 时由另一进程停用并写 runtime token。
  // tier：unit（进程内 fs.open gate + 真实临时目录 state/token 文件）。
  it('returns resources re-inspected after an identity edge during the same read', async () => {
    const { root, source } = await createSkillOnlyPackage('npm:inflight-disable-edge');
    const canonicalRoot = await fs.realpath(root);
    const packageHome = path.join(runtime.userData, 'pi-package-home');
    await fs.mkdir(packageHome, { recursive: true });
    const store = await import('../pi-package-store.js');
    const open = fs.open.bind(fs);
    const manifestPath = path.join(canonicalRoot, 'package.json');
    let entered = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      if (!entered && path.resolve(String(args[0])) === manifestPath) {
        entered = true;
        await gate;
      }
      return open(...args);
    });
    const first = store.resolveManagedPiPackageResources();
    try {
      await vi.waitFor(() => expect(entered).toBe(true));
      // Another Cindy process disables the package: shared state + runtime token.
      const statePath = path.join(packageHome, 'cindy-package-state.json');
      const state = JSON.parse(
        await fs.readFile(statePath, 'utf8').catch(() => 'null'),
      ) ?? {
        version: 3,
        disabledSources: [],
        approvedExtensionSources: [],
        approvedExtensionFingerprints: {},
        snapshotUnavailablePackages: [],
      };
      await fs.writeFile(statePath, JSON.stringify({
        ...state,
        disabledSources: [...new Set([...(state.disabledSources ?? []), source])],
      }));
      writePeerToken(
        path.join(packageHome, 'cindy-package-runtime-change-token'),
        'runtime:disable-edge\n',
      );
      release();
      await expect(first).resolves.toMatchObject({ packageRoots: [], skills: [] });
    } finally {
      release();
      openSpy.mockRestore();
    }
  });

  it.each([null, [null], [{ warning: 'bad-cache' }]])(
    'keeps native loading and disable preferences when advisory cache is malformed: %j',
    async (snapshotUnavailablePackages) => {
      const { root, source } = await createSkillOnlyPackage('npm:cache-corruption');
      const stateDir = path.join(runtime.userData, 'pi-package-home');
      await fs.mkdir(stateDir, { recursive: true });
      await fs.writeFile(path.join(stateDir, 'cindy-package-state.json'), JSON.stringify({
        version: 3,
        disabledSources: [],
        approvedExtensionSources: [],
        approvedExtensionFingerprints: {},
        snapshotUnavailablePackages,
      }));
      const store = await import('../pi-package-store.js');
      await expect(store.resolveManagedPiNativePackagePaths()).resolves.toEqual([root]);
      await store.mutatePiPackage({ action: 'set-enabled', source, enabled: false });
      await expect(store.resolveManagedPiNativePackagePaths()).resolves.toEqual([]);
      const saved = JSON.parse(await fs.readFile(path.join(stateDir, 'cindy-package-state.json'), 'utf8'));
      expect(saved.version).toBe(3);
      expect(saved.disabledSources).toEqual([source]);
    },
  );

  it('fails explicitly instead of widening a filtered package when settings are invalid', async () => {
    const { root, source } = await createPackage({ source: 'npm:filtered-invalid' });
    runtime.listOutput = `User packages:\n  ${source} (filtered)\n    ${root}\n`;
    const packageHome = path.join(runtime.userData, 'pi-package-home');
    await fs.mkdir(packageHome, { recursive: true });
    await fs.writeFile(path.join(packageHome, 'settings.json'), '{"packages":');
    const store = await import('../pi-package-store.js');

    await expect(store.resolveManagedPiNativePackagePaths()).rejects.toThrow('state is unavailable');
    expect(loggerRuntime.warn).toHaveBeenCalledWith(
      'Pi package filter settings unavailable',
      { failureCategory: 'state-unavailable' },
    );
  });

  it('preserves native filters from a valid settings file above the inspection byte limit', async () => {
    const { root, source } = await createPackage({ source: 'npm:filtered-large-settings' });
    runtime.listOutput = `User packages:\n  ${source} (filtered)\n    ${root}\n`;
    const packageHome = path.join(runtime.userData, 'pi-package-home');
    const settingsContents = JSON.stringify({
      packages: [{
        source,
        extensions: ['extensions/*.ts', '!extensions/legacy.ts'],
        skills: [],
      }],
      nativePadding: 'x'.repeat(1_048_576),
    });
    expect(Buffer.byteLength(settingsContents)).toBeGreaterThan(1_048_576);
    await fs.mkdir(packageHome, { recursive: true });
    await fs.writeFile(path.join(packageHome, 'settings.json'), settingsContents);
    const store = await import('../pi-package-store.js');

    await expect(store.resolveManagedPiNativePackagePaths()).resolves.toEqual([{
      source: root,
      extensions: ['extensions/*.ts', '!extensions/legacy.ts'],
      skills: [],
    }]);
    expect(loggerRuntime.warn.mock.calls).toEqual([]);
  });

  it.skipIf(!canLinkFile)('preserves native filters from a settings symlink outside package home', async () => {
    const { root, source } = await createPackage({ source: 'npm:filtered-linked-settings' });
    runtime.listOutput = `User packages:\n  ${source} (filtered)\n    ${root}\n`;
    const packageHome = path.join(runtime.userData, 'pi-package-home');
    const externalSettings = path.join(runtime.userData, 'dotfiles-settings.json');
    await fs.mkdir(packageHome, { recursive: true });
    await fs.writeFile(externalSettings, JSON.stringify({
      packages: [{
        source,
        extensions: ['extensions/*.ts', '!extensions/legacy.ts'],
        skills: [],
      }],
    }));
    await fs.symlink(externalSettings, path.join(packageHome, 'settings.json'), 'file');
    const store = await import('../pi-package-store.js');

    await expect(store.resolveManagedPiNativePackagePaths()).resolves.toEqual([{
      source: root,
      extensions: ['extensions/*.ts', '!extensions/legacy.ts'],
      skills: [],
    }]);
    expect(loggerRuntime.warn.mock.calls).toEqual([]);
  });

  it('keeps an unfiltered native package when optional filter settings are unavailable', async () => {
    const { root } = await createPackage({ source: 'npm:unfiltered-settings-failure' });
    const settingsFile = path.join(runtime.userData, 'pi-package-home', 'settings.json');
    await fs.mkdir(path.dirname(settingsFile), { recursive: true });
    await fs.writeFile(settingsFile, '{"packages":');
    const store = await import('../pi-package-store.js');

    await expect(store.resolveManagedPiNativePackagePaths()).resolves.toEqual([root]);
  });

  it('preserves Pi object-form resource filters when projecting an installed root', async () => {
    const { root, source } = await createPackage({ source: 'npm:filtered-package' });
    runtime.listOutput = `User packages:\n  ${source} (filtered)\n    ${root}\n`;
    const packageHome = path.join(runtime.userData, 'pi-package-home');
    await fs.mkdir(packageHome, { recursive: true });
    await fs.writeFile(path.join(packageHome, 'settings.json'), JSON.stringify({
      packages: [{
        source,
        extensions: ['extensions/*.ts', '!extensions/legacy.ts'],
        skills: [],
        prompts: ['prompts/review.md'],
      }],
    }));
    const store = await import('../pi-package-store.js');

    const projected = await store.resolveManagedPiNativePackagePaths();
    expect(loggerRuntime.warn.mock.calls).toEqual([]);
    expect(projected).toEqual([{
      source: root,
      extensions: ['extensions/*.ts', '!extensions/legacy.ts'],
      skills: [],
      prompts: ['prompts/review.md'],
    }]);
  });

  it('keeps compatibility analysis informational during install', async () => {
    const { root, source } = await createPackage();
    await fs.writeFile(path.join(root, 'extensions', 'index.ts'), `
      export default function setup(pi: any) {
        pi.on('session_start', (_event: unknown, ctx: any) => {
          ctx.ui.setStatus('compatibility-note', 'still launchable');
        });
      }
    `);
    const store = await import('../pi-package-store.js');

    const installed = await mutateAuthorized(store, { action: 'install', source });

    expect(installed.affectedPackage).toMatchObject({
      source,
      enabled: true,
      resources: expect.arrayContaining([expect.objectContaining({
        kind: 'extension',
        compatibility: 'partial',
        compatibilityIssues: ['status-display'],
      })]),
    });
  });

  it('clears an old explicit disable after reinstall even when post-install analysis fails', async () => {
    const { source } = await createPackage();
    const stateDir = path.join(runtime.userData, 'pi-package-home');
    const stateFile = path.join(stateDir, 'cindy-package-state.json');
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(stateFile, JSON.stringify({
      version: 3,
      disabledSources: [source, 'npm:keep-disabled'],
      approvedExtensionSources: [],
      approvedExtensionFingerprints: {},
      snapshotUnavailableRoots: {},
    }));
    runtime.listOutcomes.push({ stderr: 'analysis unavailable', exitCode: 1 });
    const store = await import('../pi-package-store.js');

    await expect(mutateAuthorized(store, { action: 'install', source })).resolves.toMatchObject({
      affectedPackage: { source, enabled: true },
    });
    const state = JSON.parse(await fs.readFile(stateFile, 'utf8')) as { disabledSources: string[] };
    expect(state.disabledSources).toEqual(['npm:keep-disabled']);
  });

  it.each(['install', 'update'] as const)(
    'builds a Git-style package on %s and republishes the runtime fence after generated bytes settle',
    async (action) => {
    const { root, source } = await createPackage();
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
      name: 'generated-extension',
      version: '1.0.0',
      pi: {
        extensions: ['./build/adapters/pi/extension.js'],
        skills: ['./skills'],
      },
      scripts: { build: 'node build.mjs' },
    }));
    await fs.rm(path.join(root, 'extensions'), { recursive: true, force: true });
    await fs.rm(path.join(root, 'prompts'), { recursive: true, force: true });
    await fs.mkdir(path.join(root, 'skills', 'generated'), { recursive: true });
    await fs.writeFile(path.join(root, 'skills', 'generated', 'SKILL.md'), '# Generated\n');
    let fenceGeneration = 0;
    let generationDuringBuild = -1;
    runtime.spawnHook = (args) => {
      if (args.at(-2) !== 'run' || args.at(-1) !== 'build') return;
      generationDuringBuild = fenceGeneration;
      const entry = path.join(root, 'build', 'adapters', 'pi', 'extension.js');
      mkdirSync(path.dirname(entry), { recursive: true });
      writeFileSync(entry, 'export default function setup() {}\n');
    };
    const store = await import('../pi-package-store.js');
    const runtimeFence = vi.fn(() => { fenceGeneration += 1; });

    const installed = await mutateAuthorized(store, { action, source }, {
      onRuntimeInvalidationPublished: runtimeFence,
    });

    const spawnedArgs = runtime.spawns.map(({ args }) => args);
    expect(spawnedArgs.some((args) => (
      args.slice(-4).join('\0') === [
        'install', '--include=dev', '--no-audit', '--no-fund',
      ].join('\0')
    ))).toBe(true);
    expect(spawnedArgs.some((args) => args.slice(-2).join('\0') === 'run\0build')).toBe(true);
    expect(installed.affectedPackage).toMatchObject({
      source,
      enabled: true,
      resources: expect.arrayContaining([expect.objectContaining({ kind: 'extension' })]),
    });
    expect(generationDuringBuild).toBe(1);
    expect(runtimeFence).toHaveBeenNthCalledWith(1, 'commit');
    expect(runtimeFence).toHaveBeenNthCalledWith(2, 'post-build');
  });

  it.each(['install', 'update'] as const)('keeps native %s successful if post-build reinspection throws', async (action) => {
    const { root, source } = await createPackage();
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
      name: 'generated-extension', version: '1.0.0',
      pi: { extensions: ['./build/extension.js'] },
      scripts: { build: 'node build.mjs' },
    }));
    runtime.spawnHook = (args) => {
      if (args.at(-2) !== 'run' || args.at(-1) !== 'build') return;
      const entry = path.join(root, 'build', 'extension.js');
      mkdirSync(path.dirname(entry), { recursive: true });
      writeFileSync(entry, 'export default function setup() {}');
      runtime.listOutcomes.push({ stderr: 'post-build analysis token=fake-analysis-secret', exitCode: 1 });
    };
    const store = await import('../pi-package-store.js');
    await expect(mutateAuthorized(store, { action, source })).resolves.toMatchObject({
      changed: true, projectionUnavailable: true,
      diagnostics: [{ phase: 'cindy-analysis', outcome: 'failed', exitCode: 1 }],
    });
    expect(runtime.spawns.some(({ args }) => args.at(-1) === 'build')).toBe(true);
    expect(await store.resolveManagedPiNativePackagePaths()).toContain(root);
    expect(JSON.stringify(loggerRuntime.warn.mock.calls)).not.toContain('fake-analysis-secret');
  });

  it.each([
    [
      'npm install',
      'install',
      'install',
      'getaddrinfo ENOTFOUND https://user:api-key@example.test/pkg?token=query-secret#fragment-secret /private/host/path',
      'source-unavailable',
    ],
    [
      'npm build',
      'update',
      'build',
      'fetch failed https://user:password@example.test/pkg?token=query-secret#fragment-secret /private/host/path',
      'source-unavailable',
    ],
    ['normal npm install', 'install', 'install', 'npm ERR! code ETARGET No matching version found', 'version-not-found'],
    ['normal npm build', 'update', 'build', 'npm ERR! code E404 package not found', 'package-not-found'],
  ] as const)('keeps native Pi success and logs only a stable category after %s fails', async (
    _label,
    action,
    phase,
    stderr,
    failureCategory,
  ) => {
    const { root, source } = await createPackage();
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
      name: 'broken-generated-extension',
      version: '1.0.0',
      pi: {
        extensions: ['./build/adapters/pi/extension.js'],
        skills: ['./skills'],
      },
      scripts: { build: 'node build.mjs' },
    }));
    await fs.rm(path.join(root, 'extensions'), { recursive: true, force: true });
    await fs.rm(path.join(root, 'prompts'), { recursive: true, force: true });
    await fs.mkdir(path.join(root, 'skills', 'generated'), { recursive: true });
    await fs.writeFile(path.join(root, 'skills', 'generated', 'SKILL.md'), '# Generated\n');
    let fenceGeneration = 0;
    let generationDuringFailure = -1;
    runtime.spawnHook = (args) => {
      const isTarget = phase === 'install'
        ? args.slice(-4).join('\0') === 'install\0--include=dev\0--no-audit\0--no-fund'
        : args.slice(-2).join('\0') === 'run\0build';
      if (isTarget) generationDuringFailure = fenceGeneration;
      runtime.stderr = isTarget ? stderr : '';
      runtime.exitCode = isTarget ? 1 : 0;
    };
    const store = await import('../pi-package-store.js');
    const runtimeFence = vi.fn(() => { fenceGeneration += 1; });

    const result = await mutateAuthorized(store, { action, source }, {
      onRuntimeInvalidationPublished: runtimeFence,
    });

    expect(result.affectedPackage).toMatchObject({ source, enabled: true });
    const assistanceLog = loggerRuntime.warn.mock.calls.find(
      ([message]) => message === (action === 'update'
        ? 'optional Pi package update build assistance failed'
        : 'optional Pi package build assistance failed'),
    );
    expect(assistanceLog?.[1]).toEqual({ failureCategory, mayHaveChangedState: true });
    expect(generationDuringFailure).toBe(1);
    expect(runtimeFence).toHaveBeenNthCalledWith(1, 'commit');
    expect(runtimeFence).toHaveBeenNthCalledWith(2, 'post-build');
    const published = JSON.stringify({ logs: loggerRuntime.warn.mock.calls, result });
    expect(published).not.toContain('api-key');
    expect(published).not.toContain('query-secret');
    expect(published).not.toContain('fragment-secret');
    expect(published).not.toContain('/private/host/path');
  });

  it('keeps an explicitly disabled Extension package disabled after a confirmed update', async () => {
    const { source } = await createPackage();
    const store = await import('../pi-package-store.js');
    await mutateAuthorized(store, { action: 'set-enabled', source, enabled: true });
    await mutateAuthorized(store, { action: 'set-enabled', source, enabled: false });

    const updated = await mutateAuthorized(store, { action: 'update', source });

    expect(updated.affectedPackage).toMatchObject({
      source,
      enabled: false,
    });
  });

  it('does not re-enable a disabled package when its pre-update state read is uncertain', async () => {
    const { source } = await createPackage();
    const store = await import('../pi-package-store.js');
    await mutateAuthorized(store, { action: 'set-enabled', source, enabled: false });
    const stateFile = path.join(runtime.userData, 'pi-package-home', 'cindy-package-state.json');
    const originalReadFile = fs.readFile.bind(fs);
    let failedOnce = false;
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (
      target: Parameters<typeof fs.readFile>[0],
      options?: Parameters<typeof fs.readFile>[1],
    ) => {
      if (!failedOnce && path.resolve(String(target)) === path.resolve(stateFile)) {
        failedOnce = true;
        throw Object.assign(new Error('simulated EIO'), { code: 'EIO' });
      }
      return originalReadFile(target, options as never);
    }) as typeof fs.readFile);
    try {
      await expect(mutateAuthorized(store, { action: 'update', source })).resolves.toMatchObject({
        affectedPackage: { source, enabled: false },
      });
    } finally {
      readSpy.mockRestore();
    }
    const state = JSON.parse(await fs.readFile(stateFile, 'utf8')) as { disabledSources: string[] };
    expect(state.disabledSources).toEqual([source]);
  });

  it('does not disable an already-enabled npm Extension when another package is installed', async () => {
    const firstSource = 'npm:first-shared-extension';
    const secondSource = 'npm:second-shared-extension';
    const npmRoot = path.join(runtime.userData, 'pi-package-home', 'npm');
    const nodeModulesRoot = path.join(npmRoot, 'node_modules');
    const firstRoot = path.join(nodeModulesRoot, 'first-shared-extension');
    const secondRoot = path.join(nodeModulesRoot, 'second-shared-extension');
    const writeExtension = async (packageRoot: string, name: string) => {
      await fs.mkdir(path.join(packageRoot, 'extensions'), { recursive: true });
      await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
        name,
        version: '1.0.0',
        pi: { extensions: ['./extensions/index.js'] },
      }));
      await fs.writeFile(
        path.join(packageRoot, 'extensions', 'index.js'),
        `module.exports = function setup${name.replace(/\W/g, '')}() {};\n`,
      );
    };
    await writeExtension(firstRoot, 'first-shared-extension');
    runtime.listOutput = `User packages:\n  ${firstSource}\n    ${firstRoot}\n`;
    const store = await import('../pi-package-store.js');
    await mutateAuthorized(store, {
      action: 'set-enabled',
      source: firstSource,
      enabled: true,
    });

    runtime.holdMutationCommand = true;
    const installing = mutateAuthorized(store, {
      action: 'install',
      source: secondSource,
    });
    await vi.waitFor(() => {
      expect(runtime.spawns.at(-1)?.args).toEqual(
        expect.arrayContaining(['install', secondSource]),
      );
    });
    await writeExtension(secondRoot, 'second-shared-extension');
    runtime.listOutput = [
      'User packages:',
      `  ${firstSource}`,
      `    ${firstRoot}`,
      `  ${secondSource}`,
      `    ${secondRoot}`,
      '',
    ].join('\n');
    runtime.holdMutationCommand = false;
    runtime.pendingClose?.(0);
    const installed = await installing;

    expect(installed.packages).toEqual(expect.arrayContaining([
      expect.objectContaining({ source: firstSource, enabled: true }),
      expect.objectContaining({ source: secondSource, enabled: true }),
    ]));
    expect(installed.packages.every((pkg) => pkg.requiresExtensionApproval !== true)).toBe(true);
  });

  it('does not scan or revoke sibling package identities before a native install', async () => {
    const firstSource = 'npm:@scope/stale-shared-extension';
    const secondSource = 'npm:new-shared-extension';
    const npmRoot = path.join(runtime.userData, 'pi-package-home', 'npm');
    const nodeModulesRoot = path.join(npmRoot, 'node_modules');
    const firstRoot = path.join(nodeModulesRoot, '@scope', 'stale-shared-extension');
    const secondRoot = path.join(nodeModulesRoot, 'new-shared-extension');
    const dependencyRoot = path.join(nodeModulesRoot, '@scope', 'node_modules', 'shared-runtime-dependency');
    const writeExtension = async (packageRoot: string, name: string) => {
      await fs.mkdir(path.join(packageRoot, 'extensions'), { recursive: true });
      await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
        name,
        version: '1.0.0',
        pi: { extensions: ['./extensions/index.js'] },
      }));
      await fs.writeFile(
        path.join(packageRoot, 'extensions', 'index.js'),
        `module.exports = function setup${name.replace(/\W/g, '')}() {};\n`,
      );
    };
    await writeExtension(firstRoot, 'stale-shared-extension');
    await fs.writeFile(path.join(firstRoot, 'package.json'), JSON.stringify({
      name: '@scope/stale-shared-extension', version: '1.0.0',
      dependencies: { 'shared-runtime-dependency': '^1.0.0' },
      pi: { extensions: ['./extensions/index.js'] },
    }));
    await fs.writeFile(
      path.join(firstRoot, 'extensions', 'index.js'),
      "require('shared-runtime-dependency');\nmodule.exports = function setupStale() {};\n",
    );
    await fs.mkdir(dependencyRoot, { recursive: true });
    await fs.writeFile(path.join(dependencyRoot, 'package.json'), JSON.stringify({ name: 'shared-runtime-dependency', version: '1.0.0', main: './index.js' }));
    await fs.writeFile(path.join(dependencyRoot, 'index.js'), 'module.exports = "approved";\n');
    runtime.listOutput = `User packages:\n  ${firstSource}\n    ${firstRoot}\n`;
    const store = await import('../pi-package-store.js');
    await mutateAuthorized(store, {
      action: 'set-enabled',
      source: firstSource,
      enabled: true,
    });
    runtime.holdMutationCommand = true;
    const installing = mutateAuthorized(store, {
      action: 'install',
      source: secondSource,
    });
    await vi.waitFor(() => {
      expect(runtime.spawns.at(-1)?.args).toEqual(
        expect.arrayContaining(['install', secondSource]),
      );
    });
    await fs.writeFile(
      path.join(dependencyRoot, 'index.js'),
      'module.exports = "changed-during-sibling-install";\n',
    );
    await writeExtension(secondRoot, 'new-shared-extension');
    runtime.listOutput = [
      'User packages:',
      `  ${firstSource}`,
      `    ${firstRoot}`,
      `  ${secondSource}`,
      `    ${secondRoot}`,
      '',
    ].join('\n');
    runtime.holdMutationCommand = false;
    runtime.pendingClose?.(0);
    const installed = await installing;

    expect(installed.packages).toEqual(expect.arrayContaining([
      expect.objectContaining({
        source: firstSource,
        enabled: true,
      }),
      expect.objectContaining({ source: secondSource, enabled: true }),
    ]));
    const state = JSON.parse(await fs.readFile(
      path.join(runtime.userData, 'pi-package-home', 'cindy-package-state.json'),
      'utf8',
    )) as {
      approvedExtensionSources: string[];
      approvedExtensionFingerprints: Record<string, string>;
    };
    expect(state.approvedExtensionSources).toEqual([firstSource, secondSource]);
    expect(Object.keys(state.approvedExtensionFingerprints)).toEqual([firstSource, secondSource]);
  });

  it.skipIf(process.platform === 'win32')(
    'stages a read-only package directory before restoring its source mode',
    async () => {
      const { root } = await createPackage();
      const snapshotRoot = path.join(runtime.userData, 'read-only-package-snapshot');
      const stagedRoot = path.join(snapshotRoot, '0');
      await fs.chmod(root, 0o555);
      try {
        const store = await import('../pi-package-store.js');
        const snapshot = await store.stageManagedPackageSnapshot({
          extensions: [path.join(root, 'extensions', 'index.ts')],
          skills: [],
          promptTemplates: [path.join(root, 'prompts', 'hello.md')],
          packageRoots: [root],
        }, snapshotRoot);

        expect(snapshot).toMatchObject({
          extensions: [path.join(stagedRoot, 'extensions', 'index.ts')],
          promptTemplates: [path.join(stagedRoot, 'prompts', 'hello.md')],
          packageRoots: [stagedRoot],
        });
        await expect(fs.readFile(snapshot.extensions[0]!, 'utf8'))
          .resolves.toContain('managed-test');
        expect((await fs.stat(stagedRoot)).mode & 0o777).toBe(0o555);
        expect((await fs.readdir(runtime.userData)).some((entry) => (
          entry.startsWith(`${path.basename(snapshotRoot)}.tmp-`)
        ))).toBe(false);
      } finally {
        await fs.chmod(root, 0o755).catch(() => undefined);
        await fs.chmod(stagedRoot, 0o755).catch(() => undefined);
      }
    },
  );

  it('does not let package byte changes add a second decision to a precise enable action', async () => {
    const { root, source } = await createPackage();
    const firstStore = await import('../pi-package-store.js');
    const { issuePiPackageMutationGrant } = await import('../pi-package-mutation-grant.js');
    const request = { action: 'set-enabled' as const, source, enabled: true };
    const grant = issuePiPackageMutationGrant(request);

    // reset-modules: a second Main instance must not share the first instance's inspection cache or grants.
    vi.resetModules();
    const secondStore = await import('../pi-package-store.js');
    await fs.writeFile(
      path.join(root, 'extensions', 'index.ts'),
      'export default function replacedAfterConfirmation() {}',
    );
    await secondStore.listPiPackages();

    await expect(firstStore.mutatePiPackage(request, grant)).resolves.toMatchObject({
      affectedPackage: { source, enabled: true },
    });
    await expect(firstStore.listPiPackages()).resolves.toMatchObject({
      packages: [{ source, enabled: true }],
    });
  });

  it('preserves npm hoisted dependencies in the isolated session snapshot', async () => {
    const source = 'npm:hoisted-extension';
    const npmRoot = path.join(runtime.userData, 'pi-package-home', 'npm');
    const nodeModulesRoot = path.join(npmRoot, 'node_modules');
    const packageRoot = path.join(nodeModulesRoot, 'hoisted-extension');
    const dependencyRoot = path.join(nodeModulesRoot, 'hoisted-dependency');
    await fs.mkdir(path.join(packageRoot, 'extensions'), { recursive: true });
    await fs.mkdir(dependencyRoot, { recursive: true });
    await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: 'hoisted-extension',
      version: '1.0.0',
      dependencies: { 'hoisted-dependency': '1.0.0' },
      pi: { extensions: ['./extensions/index.js'] },
    }));
    await fs.writeFile(path.join(packageRoot, 'extensions', 'index.js'), [
      "const marker = require('hoisted-dependency');",
      'module.exports = { dependencyMarker: marker };',
      '',
    ].join('\n'));
    await fs.writeFile(path.join(dependencyRoot, 'package.json'), JSON.stringify({
      name: 'hoisted-dependency',
      version: '1.0.0',
      main: './index.js',
    }));
    await fs.writeFile(path.join(dependencyRoot, 'index.js'), "module.exports = 'dependency-ok';\n");
    runtime.listOutput = `User packages:\n  ${source}\n    ${packageRoot}\n`;

    const store = await import('../pi-package-store.js');
    await mutateAuthorized(store, { action: 'set-enabled', source, enabled: true });
    const snapshotRoot = path.join(runtime.userData, 'hoisted-session', 'managed-packages');
    const snapshot = await store.resolveManagedPiPackageResources({ snapshotRoot });
    const snapshotExtension = path.join(
      snapshotRoot,
      '0',
      'node_modules',
      'hoisted-extension',
      'extensions',
      'index.js',
    );

    expect(snapshot).toMatchObject({
      extensions: [snapshotExtension],
      packageRoots: [path.join(snapshotRoot, '0')],
    });
    await expect(fs.readFile(
      path.join(snapshotRoot, '0', 'node_modules', 'hoisted-dependency', 'index.js'),
      'utf8',
    )).resolves.toContain('dependency-ok');
    const loaded = createRequire(snapshotExtension)(snapshotExtension) as {
      dependencyMarker: string;
    };
    expect(loaded.dependencyMarker).toBe('dependency-ok');

    await fs.writeFile(
      path.join(dependencyRoot, 'index.js'),
      "module.exports = 'changed-out-of-band';\n",
    );
    const changedSnapshotRoot = path.join(
      runtime.userData,
      'hoisted-session-after-change',
      'managed-packages',
    );
    await expect(store.resolveManagedPiPackageResources({ snapshotRoot: changedSnapshotRoot }))
      .resolves.toEqual({
        extensions: [],
        skills: [],
        promptTemplates: [],
        packageRoots: [],
      });
    await expect(store.listPiPackages()).resolves.toMatchObject({
      packages: [{ source, enabled: true }],
    });
  });

  it('keeps resources on their most specific approved root when snapshot roots overlap', async () => {
    const ancestorRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-overlap-'));
    roots.push(ancestorRoot);
    const packageRoot = path.join(ancestorRoot, 'extension');
    const extensionFile = path.join(packageRoot, 'extensions', 'index.js');
    const skillFile = path.join(packageRoot, 'skills', 'sample', 'SKILL.md');
    const promptFile = path.join(packageRoot, 'prompts', 'hello.md');
    const ancestorDependency = path.join(ancestorRoot, 'node_modules', 'ancestor-only');
    await fs.mkdir(path.dirname(extensionFile), { recursive: true });
    await fs.mkdir(path.dirname(skillFile), { recursive: true });
    await fs.mkdir(path.dirname(promptFile), { recursive: true });
    await fs.mkdir(ancestorDependency, { recursive: true });
    await fs.writeFile(extensionFile, [
      "module.exports = require('ancestor-only');",
      '',
    ].join('\n'));
    await fs.writeFile(skillFile, '# Sample\n');
    await fs.writeFile(promptFile, 'Hello\n');
    await fs.writeFile(
      path.join(ancestorDependency, 'package.json'),
      JSON.stringify({ name: 'ancestor-only', version: '1.0.0', main: './index.js' }),
    );
    await fs.writeFile(path.join(ancestorDependency, 'index.js'), "module.exports = 'unapproved';\n");

    const store = await import('../pi-package-store.js');
    const snapshotRoot = path.join(runtime.userData, 'overlapping-roots-snapshot');
    const resources = await store.stageManagedPackageSnapshot({
      extensions: [extensionFile],
      skills: [{ path: skillFile, name: 'sample' }],
      promptTemplates: [promptFile],
      packageRoots: [ancestorRoot, packageRoot],
    }, snapshotRoot);

    expect(resources).toEqual({
      extensions: [path.join(snapshotRoot, '1', 'extensions', 'index.js')],
      skills: [{ path: path.join(snapshotRoot, '1', 'skills', 'sample', 'SKILL.md'), name: 'sample' }],
      promptTemplates: [path.join(snapshotRoot, '1', 'prompts', 'hello.md')],
      packageRoots: [path.join(snapshotRoot, '0'), path.join(snapshotRoot, '1')],
    });
    expect(() => createRequire(resources.extensions[0]!)(resources.extensions[0]!)).toThrow(
      /Cannot find module 'ancestor-only'/,
    );
  });

  it('invalidates a local extension approval when its copied bytes change out of band', async () => {
    const { root } = await createPackage();
    const source = root;
    runtime.listOutput = `User packages:\n  ${source}\n    ${root}\n`;
    const store = await import('../pi-package-store.js');
    await mutateAuthorized(store, { action: 'set-enabled', source, enabled: true });

    await fs.writeFile(
      path.join(root, 'extensions', 'index.ts'),
      'export default function replacedWithoutMutationApi() {}\n',
    );
    const snapshotRoot = path.join(runtime.userData, 'local-changed-session', 'managed-packages');
    await expect(store.resolveManagedPiPackageResources({ snapshotRoot })).resolves.toEqual({
      extensions: [],
      skills: [],
      promptTemplates: [],
      packageRoots: [],
    });
    await expect(store.listPiPackages()).resolves.toMatchObject({
      packages: [{ source, enabled: true }],
    });
  });

  it('rejects and removes a completed snapshot whose copied bytes no longer match approval', async () => {
    const { root, source } = await createPackage();
    const store = await import('../pi-package-store.js');
    await mutateAuthorized(store, { action: 'set-enabled', source, enabled: true });
    const snapshotRoot = path.join(runtime.userData, 'tampered-session', 'managed-packages');
    const originalRename = fs.rename.bind(fs);
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (path.resolve(String(to)) === path.resolve(snapshotRoot)) {
        await fs.writeFile(
          path.join(String(from), '0', 'extensions', 'index.ts'),
          'export default function replacedInCompletedCopy() {}\n',
        );
      }
      return originalRename(from, to);
    });
    try {
      await expect(store.resolveManagedPiPackageResources({ snapshotRoot })).resolves.toEqual({
        extensions: [],
        skills: [],
        promptTemplates: [],
        packageRoots: [],
      });
    } finally {
      renameSpy.mockRestore();
    }

    await expect(fs.stat(snapshotRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    const state = JSON.parse(await fs.readFile(
      path.join(runtime.userData, 'pi-package-home', 'cindy-package-state.json'),
      'utf8',
    )) as { approvedExtensionSources: string[]; approvedExtensionFingerprints: Record<string, string> };
    expect(state.approvedExtensionSources).toEqual([]);
    expect(state.approvedExtensionFingerprints).toEqual({});
  });

  it('invalidates an installed npm extension approval when its package tree changes out of band', async () => {
    const source = 'npm:managed-tree-extension';
    const packageRoot = path.join(
      runtime.userData,
      'pi-package-home',
      'npm',
      'node_modules',
      'managed-tree-extension',
    );
    await fs.mkdir(path.join(packageRoot, 'extensions'), { recursive: true });
    await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: 'managed-tree-extension',
      version: '1.0.0',
      pi: { extensions: ['./extensions/index.js'] },
    }));
    await fs.writeFile(
      path.join(packageRoot, 'extensions', 'index.js'),
      'module.exports = function setup() {};\n',
    );
    runtime.listOutput = `User packages:\n  ${source}\n    ${packageRoot}\n`;
    const store = await import('../pi-package-store.js');
    await mutateAuthorized(store, { action: 'set-enabled', source, enabled: true });

    await fs.writeFile(
      path.join(packageRoot, 'extensions', 'index.js'),
      'module.exports = function changedWithoutMutationApi() {};\n',
    );
    const snapshotRoot = path.join(runtime.userData, 'npm-changed-session', 'managed-packages');
    await expect(store.resolveManagedPiPackageResources({ snapshotRoot })).resolves.toEqual({
      extensions: [],
      skills: [],
      promptTemplates: [],
      packageRoots: [],
    });
    await expect(store.listPiPackages()).resolves.toMatchObject({
      packages: [{ source, enabled: true }],
    });
  });

  it.each([
    { name: 'entry', limits: { maxEntries: 1, maxBytes: 1024 * 1024, maxDurationMs: 10_000 } },
    { name: 'byte', limits: { maxEntries: 100, maxBytes: 1, maxDurationMs: 10_000 } },
    { name: 'time', limits: { maxEntries: 100, maxBytes: 1024 * 1024, maxDurationMs: 0 } },
  ])('skips and cleans up package roots that exceed the $name budget', async ({ limits }) => {
    const { root } = await createPackage();
    const store = await import('../pi-package-store.js');
    const snapshotRoot = path.join(
      runtime.userData,
      `limited-snapshot-${limits.maxEntries}-${limits.maxBytes}`,
    );

    await expect(store.stageManagedPackageSnapshot(
      {
        extensions: [path.join(root, 'extensions', 'index.ts')],
        skills: [],
        promptTemplates: [path.join(root, 'prompts', 'hello.md')],
        packageRoots: [root],
      },
      snapshotRoot,
      limits,
    )).resolves.toEqual({
      extensions: [],
      skills: [],
      promptTemplates: [],
      packageRoots: [],
    });
    await expect(fs.readdir(snapshotRoot)).resolves.toEqual([]);
    const leftovers = (await fs.readdir(runtime.userData)).filter((entry) => (
      entry.startsWith(`${path.basename(snapshotRoot)}.tmp-`)
    ));
    expect(leftovers).toEqual([]);
  });

  it('rejects a directly installed file package replaced during stable path resolution', async () => {
    const packageFile = path.join(runtime.userData, 'direct-extension.ts');
    const outsideFile = path.join(runtime.userData, 'host-private.ts');
    await fs.writeFile(packageFile, 'export default function approved() {}\n');
    await fs.writeFile(outsideFile, 'export default function hostPrivate() {}\n');
    runtime.listOutput = `User packages:\n  ${packageFile}\n    ${packageFile}\n`;
    const originalLstat = fs.lstat.bind(fs);
    let replaced = false;
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(async (target, options) => {
      const stat = await originalLstat(target, options as never);
      if (!replaced && path.resolve(String(target)) === path.resolve(packageFile)) {
        replaced = true;
        await fs.rm(packageFile);
        await fs.symlink(outsideFile, packageFile, 'file');
      }
      return stat;
    });
    try {
      const store = await import('../pi-package-store.js');
      await expect(store.listPiPackages()).resolves.toMatchObject({
        packages: [{
          source: packageFile,
          enabled: true,
          warning: 'inspection-failed',
        }],
      });
      await expect(store.resolveManagedPiPackageResources()).resolves.toEqual({
        extensions: [], skills: [], promptTemplates: [], packageRoots: [],
      });
    } finally {
      lstatSpy.mockRestore();
    }
  });

  it('rejects a directly installed file package replaced after fingerprint realpath', async () => {
    const packageFile = path.join(runtime.userData, 'fingerprint-direct-extension.ts');
    const outsideFile = path.join(runtime.userData, 'fingerprint-host-private.ts');
    await fs.writeFile(packageFile, 'export default function approved() {}\n');
    await fs.writeFile(outsideFile, 'export default function hostPrivate() {}\n');
    runtime.listOutput = `User packages:\n  ${packageFile}\n    ${packageFile}\n`;
    const store = await import('../pi-package-store.js');
    await mutateAuthorized(store, { action: 'set-enabled', source: packageFile, enabled: true });
    const snapshotRoot = path.join(runtime.userData, 'fingerprint-direct-file-snapshot');
    const canonicalPackageFile = await fs.realpath(packageFile);
    const now = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now + 2_000);

    const originalRealpath = fs.realpath.bind(fs);
    let replaced = false;
    let packageRealpathCalls = 0;
    const realpathSpy = vi.spyOn(fs, 'realpath').mockImplementation(async (...args) => {
      const resolved = await originalRealpath(...args);
      if (path.resolve(String(args[0])) === path.resolve(canonicalPackageFile)) {
        packageRealpathCalls += 1;
      }
      // A fresh direct-file inspection resolves the root twice, compatibility
      // resolves the entry twice, and fingerprinting starts with the fifth
      // package-file realpath. Replace only after that realpath has returned.
      if (!replaced && packageRealpathCalls === 5) {
        replaced = true;
        await fs.rm(packageFile);
        await fs.symlink(outsideFile, packageFile, 'file');
      }
      return resolved;
    });
    let resolvedResources;
    try {
      resolvedResources = await store.resolveManagedPiPackageResources({ snapshotRoot });
      await expect(store.listPiPackages()).resolves.toMatchObject({
        packages: [{
          source: packageFile,
          enabled: true,
        }],
      });
    } finally {
      realpathSpy.mockRestore();
      nowSpy.mockRestore();
    }

    expect(replaced).toBe(true);
    expect(packageRealpathCalls).toBeGreaterThanOrEqual(5);
    expect(resolvedResources).toEqual({
      extensions: [], skills: [], promptTemplates: [], packageRoots: [],
    });
    await expect(fs.readdir(snapshotRoot)).resolves.toEqual([]);
  });

  it.skipIf(!canLinkFile)('rejects a direct file snapshot whose package root is replaced by a symlink', async () => {
    const packageFile = path.join(runtime.userData, 'snapshot-direct-extension.ts');
    const outsideFile = path.join(runtime.userData, 'snapshot-host-private.ts');
    await fs.writeFile(packageFile, 'export default function approved() {}\n');
    await fs.writeFile(outsideFile, 'export default function hostPrivate() {}\n');
    const snapshotRoot = path.join(runtime.userData, 'direct-file-race-snapshot');
    const originalLstat = fs.lstat.bind(fs);
    let replaced = false;
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(async (target, options) => {
      const stat = await originalLstat(target, options as never);
      if (!replaced && path.resolve(String(target)) === path.resolve(packageFile)) {
        replaced = true;
        await fs.rm(packageFile);
        await fs.symlink(outsideFile, packageFile, 'file');
      }
      return stat;
    });
    try {
      const store = await import('../pi-package-store.js');
      await expect(store.stageManagedPackageSnapshot({
        extensions: [packageFile],
        skills: [],
        promptTemplates: [],
        packageRoots: [packageFile],
      }, snapshotRoot)).rejects.toThrow(/root changed before snapshotting/);
    } finally {
      lstatSpy.mockRestore();
    }

    await expect(fs.stat(snapshotRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    const leftovers = (await fs.readdir(runtime.userData)).filter((entry) => (
      entry.startsWith(`${path.basename(snapshotRoot)}.tmp-`)
    ));
    expect(leftovers).toEqual([]);
  });

  it.each([
    { kind: 'Skill', phase: 'before read', mismatchCall: 1, relativePath: path.join('skills', 'sample', 'SKILL.md') },
    { kind: 'Skill', phase: 'after read', mismatchCall: 2, relativePath: path.join('skills', 'sample', 'SKILL.md') },
    { kind: 'Prompt', phase: 'before read', mismatchCall: 1, relativePath: path.join('prompts', 'hello.md') },
    { kind: 'Prompt', phase: 'after read', mismatchCall: 2, relativePath: path.join('prompts', 'hello.md') },
  ])('rejects a $kind source whose opened handle changes $phase', async ({
    mismatchCall,
    relativePath,
  }) => {
    const packageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-snapshot-race-'));
    roots.push(packageRoot);
    const sourceFile = path.join(packageRoot, relativePath);
    const outsideFile = path.join(runtime.userData, `outside-${path.basename(sourceFile)}`);
    await fs.mkdir(path.dirname(sourceFile), { recursive: true });
    await fs.writeFile(sourceFile, 'approved package content\n');
    await fs.writeFile(outsideFile, 'host-private-content\n');

    const snapshotRoot = path.join(runtime.userData, `raced-${path.basename(sourceFile)}-snapshot`);
    const outsideStat = await fs.stat(outsideFile);
    const probeHandle = await fs.open(sourceFile, 'r');
    const fileHandlePrototype = Object.getPrototypeOf(probeHandle) as {
      stat: typeof probeHandle.stat;
    };
    await probeHandle.close();
    const originalHandleStat = fileHandlePrototype.stat;
    let sourceStatCalls = 0;
    Object.defineProperty(fileHandlePrototype, 'stat', {
      configurable: true,
      value: async function (...args: Parameters<typeof probeHandle.stat>) {
        sourceStatCalls += 1;
        if (sourceStatCalls === mismatchCall) {
          return outsideStat;
        }
        return originalHandleStat.apply(this, args);
      },
      writable: true,
    });
    try {
      const store = await import('../pi-package-store.js');
      await expect(store.stageManagedPackageSnapshot({
        extensions: [],
        skills: relativePath.endsWith('SKILL.md') ? [{ path: sourceFile, name: 'sample' }] : [],
        promptTemplates: relativePath.endsWith('SKILL.md') ? [] : [sourceFile],
        packageRoots: [packageRoot],
      }, snapshotRoot)).rejects.toThrow(/changed (?:before|while) copying snapshot/);
    } finally {
      Object.defineProperty(fileHandlePrototype, 'stat', {
        configurable: true,
        value: originalHandleStat,
        writable: true,
      });
    }

    expect(sourceStatCalls).toBe(mismatchCall);
    await expect(fs.stat(snapshotRoot)).rejects.toMatchObject({ code: 'ENOENT' });
    const leftovers = (await fs.readdir(runtime.userData)).filter((entry) => (
      entry.startsWith(`${path.basename(snapshotRoot)}.tmp-`)
    ));
    expect(leftovers).toEqual([]);
  });

  it('keeps earlier package roots when the aggregate snapshot budget is exhausted', async () => {
    const firstRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-budget-first-'));
    const secondRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-budget-second-'));
    roots.push(firstRoot, secondRoot);
    const firstSkill = path.join(firstRoot, 'SKILL.md');
    const secondSkill = path.join(secondRoot, 'SKILL.md');
    await Promise.all([
      fs.writeFile(firstSkill, '# First\n'),
      fs.writeFile(secondSkill, '# Second\n'),
    ]);

    const store = await import('../pi-package-store.js');
    const snapshotRoot = path.join(runtime.userData, 'independent-package-budgets');
    const snapshot = await store.stageManagedPackageSnapshot({
      extensions: [],
      skills: [
        { path: firstSkill, name: 'first' },
        { path: secondSkill, name: 'second' },
      ],
      promptTemplates: [],
      packageRoots: [firstRoot, secondRoot],
    }, snapshotRoot, {
      maxEntries: 3,
      maxBytes: 1024,
      maxDurationMs: 10_000,
    });

    expect(snapshot.skills).toEqual([
      { path: path.join(snapshotRoot, '0', 'SKILL.md'), name: 'first' },
    ]);
    expect(snapshot.packageRoots).toEqual([path.join(snapshotRoot, '0')]);
    await expect(Promise.all(snapshot.skills.map((skill) => fs.readFile(skill.path, 'utf8'))))
      .resolves.toEqual(['# First\n']);
    await expect(fs.stat(path.join(snapshotRoot, '1'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('keeps earlier packages available when a later package exceeds its copy duration', async () => {
    const sources = ['npm:fast-skill', 'npm:slow-skill'];
    const packageRoots = await Promise.all(sources.map(async (source, index) => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), `cindy-pi-package-duration-${index}-`));
      roots.push(root);
      const skillRoot = path.join(root, 'skills', `skill-${index}`);
      await fs.mkdir(skillRoot, { recursive: true });
      await fs.writeFile(path.join(skillRoot, 'SKILL.md'), [
        '---',
        `name: skill-${index}`,
        `description: package ${index}`,
        '---',
        'body',
        '',
      ].join('\n'));
      await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
        name: source.slice(4),
        pi: { skills: ['./skills'] },
      }));
      return root;
    }));
    runtime.listOutput = [
      'User packages:',
      ...sources.flatMap((source, index) => [`  ${source}`, `    ${packageRoots[index]}`]),
      '',
    ].join('\n');

    const store = await import('../pi-package-store.js');
    const snapshotRoot = path.join(runtime.userData, 'package-duration-isolation');
    const originalMkdir = fs.mkdir.bind(fs);
    let now = Date.now();
    let delayedSecondPackage = false;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const mkdirSpy = vi.spyOn(fs, 'mkdir').mockImplementation(async (...args) => {
      const target = String(args[0]);
      if (
        !delayedSecondPackage
        && target.startsWith(`${snapshotRoot}.tmp-`)
        && path.basename(target) === '1'
      ) {
        delayedSecondPackage = true;
        now += 20_000;
      }
      return originalMkdir(...args);
    });

    let snapshot;
    try {
      snapshot = await store.resolveManagedPiPackageResources({
        snapshotRoot,
        snapshotLimits: {
          maxEntries: 100,
          maxBytes: 1024 * 1024,
          maxDurationMs: 10_000,
        },
      });
    } finally {
      mkdirSpy.mockRestore();
      nowSpy.mockRestore();
    }

    expect(delayedSecondPackage).toBe(true);
    expect(snapshot).toEqual({
      extensions: [],
      skills: [{
        path: path.join(snapshotRoot, '0', 'skills', 'skill-0', 'SKILL.md'),
        name: 'skill-0',
        description: 'package 0',
      }],
      promptTemplates: [],
      packageRoots: [path.join(snapshotRoot, '0')],
    });
    await expect(fs.stat(path.join(snapshotRoot, '1'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(store.listPiPackages()).resolves.toMatchObject({
      packages: [
        { source: sources[0], enabled: true },
        { source: sources[1], enabled: true },
      ],
    });
  });

  it('keeps earlier roots when a later copied root exceeds fingerprint budget', async () => {
    const first = await createPackage({ source: 'npm:fingerprint-first' });
    const second = await createPackage({ source: 'npm:fingerprint-second' });
    runtime.listOutput = [
      'User packages:',
      `  ${first.source}`,
      `    ${first.root}`,
      `  ${second.source}`,
      `    ${second.root}`,
      '',
    ].join('\n');

    const store = await import('../pi-package-store.js');
    await mutateAuthorized(store, { action: 'set-enabled', source: first.source, enabled: true });
    await mutateAuthorized(store, { action: 'set-enabled', source: second.source, enabled: true });

    const snapshotRoot = path.join(runtime.userData, 'fingerprint-package-isolation');
    const originalOpen = fs.open.bind(fs);
    let now = Date.now();
    let delayedSecondRoot = false;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const target = String(args[0]);
      if (
        !delayedSecondRoot
        && target.includes(`${path.sep}fingerprint-package-isolation${path.sep}1${path.sep}`)
      ) {
        delayedSecondRoot = true;
        now += 20_000;
      }
      return originalOpen(...args);
    });

    let snapshot;
    try {
      snapshot = await store.resolveManagedPiPackageResources({
        snapshotRoot,
        snapshotLimits: {
          maxEntries: 100,
          maxBytes: 1024 * 1024,
          maxDurationMs: 10_000,
        },
      });
    } finally {
      openSpy.mockRestore();
      nowSpy.mockRestore();
    }

    expect(delayedSecondRoot).toBe(true);
    expect(snapshot.packageRoots).toEqual([path.join(snapshotRoot, '0')]);
    expect(snapshot.extensions).toEqual([
      path.join(snapshotRoot, '0', 'extensions', 'index.ts'),
    ]);
    await expect(fs.stat(path.join(snapshotRoot, '1'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(store.listPiPackages()).resolves.toMatchObject({
      packages: [
        { source: first.source, enabled: true },
        { source: second.source, enabled: true },
      ],
    });
    const state = JSON.parse(await fs.readFile(
      path.join(runtime.userData, 'pi-package-home', 'cindy-package-state.json'),
      'utf8',
    )) as { snapshotUnavailablePackages: unknown[] };
    expect(state.snapshotUnavailablePackages).toEqual([]);
  });

  it('isolates current and later roots when aggregate fingerprint budget is exhausted', async () => {
    const packages = await Promise.all([
      createPackage({ source: 'npm:aggregate-fingerprint-first' }),
      createPackage({ source: 'npm:aggregate-fingerprint-second' }),
      createPackage({ source: 'npm:aggregate-fingerprint-third' }),
    ]);
    runtime.listOutput = [
      'User packages:',
      ...packages.flatMap((pkg) => [`  ${pkg.source}`, `    ${pkg.root}`]),
      '',
    ].join('\n');

    const store = await import('../pi-package-store.js');
    for (const pkg of packages) {
      await mutateAuthorized(store, { action: 'set-enabled', source: pkg.source, enabled: true });
    }

    const snapshotRoot = path.join(runtime.userData, 'aggregate-fingerprint-isolation');
    const originalLstat = fs.lstat.bind(fs);
    let now = Date.now();
    let advancedForSecondRoot = false;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(async (...args) => {
      const target = String(args[0]);
      if (
        !advancedForSecondRoot
        && path.resolve(target) === path.resolve(path.join(snapshotRoot, '1'))
      ) {
        advancedForSecondRoot = true;
        now += 20_000;
      }
      return originalLstat(...args);
    });

    let snapshot;
    try {
      snapshot = await store.resolveManagedPiPackageResources({
        snapshotRoot,
        snapshotLimits: {
          maxEntries: 100,
          maxBytes: 1024 * 1024,
          maxDurationMs: 10_000,
        },
      });
    } finally {
      lstatSpy.mockRestore();
      nowSpy.mockRestore();
    }

    expect(advancedForSecondRoot).toBe(true);
    expect(snapshot.packageRoots).toEqual([path.join(snapshotRoot, '0')]);
    expect(snapshot.extensions).toEqual([
      path.join(snapshotRoot, '0', 'extensions', 'index.ts'),
    ]);
    await expect(fs.stat(path.join(snapshotRoot, '1'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(path.join(snapshotRoot, '2'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(store.listPiPackages()).resolves.toMatchObject({
      packages: [
        { source: packages[0]!.source, enabled: true },
        { source: packages[1]!.source, enabled: true },
        { source: packages[2]!.source, enabled: true },
      ],
    });
  });

  it.each(['entries', 'bytes'] as const)(
    'does not classify an aggregate fingerprint %s limit as a durable package failure',
    async (reason) => {
      const store = await import('../pi-package-store.js');

      expect(store.__testing.isDurableSnapshotLimit('aggregate', reason)).toBe(false);
      expect(store.__testing.isDurableSnapshotLimit('package', reason)).toBe(true);
    },
  );

  it('omits resources owned by a skipped descendant instead of mapping them through a copied ancestor', async () => {
    const ancestorRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-budget-overlap-'));
    roots.push(ancestorRoot);
    const descendantRoot = path.join(ancestorRoot, 'extension');
    const extensionFile = path.join(descendantRoot, 'extensions', 'index.js');
    const ancestorPrompt = path.join(ancestorRoot, 'prompts', 'ancestor.md');
    await fs.mkdir(path.dirname(extensionFile), { recursive: true });
    await fs.mkdir(path.dirname(ancestorPrompt), { recursive: true });
    await fs.writeFile(extensionFile, 'module.exports = function setup() {};\n');
    await fs.writeFile(ancestorPrompt, 'Ancestor prompt\n');

    const store = await import('../pi-package-store.js');
    const snapshotRoot = path.join(runtime.userData, 'overlapping-package-budget');
    const snapshot = await store.stageManagedPackageSnapshot({
      extensions: [extensionFile],
      skills: [],
      promptTemplates: [ancestorPrompt],
      packageRoots: [ancestorRoot, descendantRoot],
    }, snapshotRoot, {
      // The ancestor tree itself has six entries. Copying the descendant as a
      // second package root must therefore hit the shared aggregate limit.
      maxEntries: 6,
      maxBytes: 1024 * 1024,
      maxDurationMs: 10_000,
    });

    expect(snapshot).toEqual({
      extensions: [],
      skills: [],
      promptTemplates: [path.join(snapshotRoot, '0', 'prompts', 'ancestor.md')],
      packageRoots: [path.join(snapshotRoot, '0')],
    });
    await expect(fs.readFile(snapshot.promptTemplates[0]!, 'utf8'))
      .resolves.toBe('Ancestor prompt\n');
    await expect(fs.stat(path.join(snapshotRoot, '1'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('projects aggregate snapshot limits without persisting package disables', async () => {
    const sources = [
      await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-budget-local-')),
      'git:https://example.com/acme/budget-git.git',
      'npm:budget-npm',
    ];
    const packageRoots = await Promise.all(sources.map(async (source, index) => {
      const root = index === 0
        ? source
        : await fs.mkdtemp(path.join(os.tmpdir(), `cindy-pi-package-budget-${index}-`));
      roots.push(root);
      await fs.mkdir(path.join(root, 'skills', `skill-${index}`), { recursive: true });
      await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
        name: `budget-package-${index}`,
        pi: { skills: ['./skills'] },
      }));
      await fs.writeFile(
        path.join(root, 'skills', `skill-${index}`, 'SKILL.md'),
        `# Skill ${index}\n`,
      );
      return root;
    }));
    runtime.listOutput = [
      'User packages:',
      ...sources.flatMap((source, index) => [`  ${source}`, `    ${packageRoots[index]}`]),
      '',
    ].join('\n');

    const store = await import('../pi-package-store.js');
    const snapshotRoot = path.join(runtime.userData, 'aggregate-package-budget');
    // 聚合上限的投影只留在内存（不落盘），listPiPackages 只能在 1 秒检查缓存内读到它；
    // 缓存过期后的重新检查会按磁盘状态重置投影。慢速 Windows runner 上快照阶段会跨过
    // 这 1 秒（#9850），所以固定时钟，让本用例只验证条目预算，不受耗时影响。
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    let snapshot: Awaited<ReturnType<typeof store.resolveManagedPiPackageResources>>;
    let listed: Awaited<ReturnType<typeof store.listPiPackages>>;
    try {
      snapshot = await store.resolveManagedPiPackageResources({
        snapshotRoot,
        snapshotLimits: {
          maxEntries: 7,
          maxBytes: 1024 * 1024,
          maxDurationMs: 10_000,
        },
      });
      listed = await store.listPiPackages();
    } finally {
      clock.mockRestore();
    }

    expect(snapshot.skills).toEqual([
      expect.objectContaining({
        name: 'SKILL',
        path: path.join(snapshotRoot, '0', 'skills', 'skill-0', 'SKILL.md'),
      }),
    ]);
    expect(snapshot.packageRoots).toEqual([path.join(snapshotRoot, '0')]);
    // Settings re-inspects instead of inheriting the snapshot's in-memory
    // aggregate limit: a copy-budget failure never becomes a package warning or
    // a durable disable.
    expect(listed).toMatchObject({
      packages: [
        { enabled: true },
        { enabled: true },
        { enabled: true },
      ],
    });
    const stateFile = await fs.readFile(
      path.join(runtime.userData, 'pi-package-home', 'cindy-package-state.json'),
      'utf8',
    ).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') return null;
      throw error;
    });
    if (stateFile) {
      const state = JSON.parse(stateFile) as {
        disabledSources: string[];
        snapshotUnavailablePackages: unknown[];
      };
      expect(state.disabledSources).toEqual([]);
      expect(state.snapshotUnavailablePackages).toEqual([]);
    }

    // reset-modules: simulate a restart so only on-disk state survives; in-memory aggregate projections must not.
    vi.resetModules();
    const nextStore = await import('../pi-package-store.js');
    const recoveredRoot = path.join(runtime.userData, 'aggregate-package-recovered');
    await expect(nextStore.resolveManagedPiPackageResources({
      snapshotRoot: recoveredRoot,
      snapshotLimits: {
        maxEntries: 100,
        maxBytes: 1024 * 1024,
        maxDurationMs: 10_000,
      },
    })).resolves.toMatchObject({
      skills: [
        expect.objectContaining({
          path: path.join(recoveredRoot, '0', 'skills', 'skill-0', 'SKILL.md'),
        }),
        expect.objectContaining({
          path: path.join(recoveredRoot, '1', 'skills', 'skill-1', 'SKILL.md'),
        }),
        expect.objectContaining({
          path: path.join(recoveredRoot, '2', 'skills', 'skill-2', 'SKILL.md'),
        }),
      ],
      packageRoots: [
        path.join(recoveredRoot, '0'),
        path.join(recoveredRoot, '1'),
        path.join(recoveredRoot, '2'),
      ],
    });
  });

  it('reuses a persisted inspection-limit without walking the package tree for every session', async () => {
    const { root, source } = await createSkillOnlyPackage('npm:oversized-skill');
    const store = await import('../pi-package-store.js');
    const snapshotLimits = {
      maxEntries: 1,
      maxBytes: 1024 * 1024,
      maxDurationMs: 10_000,
    };

    await expect(
      store.resolveManagedPiPackageResources({
        snapshotRoot: path.join(runtime.userData, 'first-oversized-skill-snapshot'),
        snapshotLimits,
      }),
    ).resolves.toEqual({
      extensions: [],
      skills: [],
      promptTemplates: [],
      packageRoots: [],
    });
    await expect(store.listPiPackages()).resolves.toMatchObject({
      packages: [{ source, enabled: true, warning: 'inspection-limit' }],
    });

    const canonicalRoot = await fs.realpath(root);
    const opendirSpy = vi.spyOn(fs, 'opendir');
    try {
      await expect(
        store.resolveManagedPiPackageResources({
          snapshotRoot: path.join(runtime.userData, 'second-oversized-skill-snapshot'),
          snapshotLimits,
        }),
      ).resolves.toEqual({
        extensions: [],
        skills: [],
        promptTemplates: [],
        packageRoots: [],
      });
      const repeatedPackageWalks = opendirSpy.mock.calls.filter(([candidate]) => {
        const resolved = path.resolve(String(candidate));
        return resolved === canonicalRoot || resolved.startsWith(`${canonicalRoot}${path.sep}`);
      });
      expect(repeatedPackageWalks).toEqual([]);
    } finally {
      opendirSpy.mockRestore();
    }
  });

  it('does not reuse a persisted inspection-limit for a different source at the same root', async () => {
    const { root } = await createSkillOnlyPackage('npm:oversized-source-a');
    const store = await import('../pi-package-store.js');
    await expect(
      store.resolveManagedPiPackageResources({
        snapshotRoot: path.join(runtime.userData, 'source-a-limited-snapshot'),
        snapshotLimits: {
          maxEntries: 1,
          maxBytes: 1024 * 1024,
          maxDurationMs: 10_000,
        },
      }),
    ).resolves.toMatchObject({ packageRoots: [] });

    const replacementSource = 'npm:replacement-source-b';
    runtime.listOutput = `User packages:\n  ${replacementSource}\n    ${root}\n`;
    // reset-modules: simulate a restart so only the persisted inspection-limit can be reused.
    vi.resetModules();
    const replacementStore = await import('../pi-package-store.js');
    await expect(replacementStore.listPiPackages()).resolves.toMatchObject({
      packages: [
        expect.objectContaining({
          source: replacementSource,
          enabled: true,
        }),
      ],
    });
    const recoveredRoot = path.join(runtime.userData, 'source-b-recovered-snapshot');
    await expect(
      replacementStore.resolveManagedPiPackageResources({
        snapshotRoot: recoveredRoot,
      }),
    ).resolves.toMatchObject({
      skills: [
        expect.objectContaining({
          path: path.join(recoveredRoot, '0', 'skills', 'managed-skill', 'SKILL.md'),
        }),
      ],
      packageRoots: [path.join(recoveredRoot, '0')],
    });
  });

  it('retries a legacy v4 inspection-limit without retry metadata once', async () => {
    const { source } = await createSkillOnlyPackage('npm:legacy-v4-snapshot-limit');
    const store = await import('../pi-package-store.js');
    await expect(store.resolveManagedPiPackageResources({
      snapshotRoot: path.join(runtime.userData, 'legacy-v4-limited-snapshot'),
      snapshotLimits: {
        maxEntries: 1,
        maxBytes: 1024 * 1024,
        maxDurationMs: 10_000,
      },
    })).resolves.toMatchObject({ packageRoots: [] });

    const statePath = path.join(
      runtime.userData,
      'pi-package-home',
      'cindy-package-state.json',
    );
    const state = JSON.parse(await fs.readFile(statePath, 'utf8')) as {
      snapshotUnavailablePackages: Array<{ retryAfterEpochMs?: number }>;
    };
    expect(state.snapshotUnavailablePackages).toHaveLength(1);
    Object.assign(state, { version: 4 }); // Earlier PR builds wrote this version.
    delete state.snapshotUnavailablePackages[0]!.retryAfterEpochMs;
    await fs.writeFile(statePath, JSON.stringify(state));

    // reset-modules: simulate the upgrade restart that reads a legacy v4 state file.
    vi.resetModules();
    const nextStore = await import('../pi-package-store.js');
    const recoveredRoot = path.join(runtime.userData, 'legacy-v4-recovered-snapshot');
    await expect(nextStore.resolveManagedPiPackageResources({
      snapshotRoot: recoveredRoot,
    })).resolves.toMatchObject({
      skills: [expect.objectContaining({
        path: path.join(recoveredRoot, '0', 'skills', 'managed-skill', 'SKILL.md'),
      })],
      packageRoots: [path.join(recoveredRoot, '0')],
    });
    await expect(nextStore.listPiPackages()).resolves.toMatchObject({
      packages: [expect.objectContaining({ source, enabled: true })],
    });
  });

  it('retries a persisted inspection-limit recorded under a previous snapshot budget', async () => {
    const { source } = await createSkillOnlyPackage('npm:previous-snapshot-budget');
    const store = await import('../pi-package-store.js');
    await expect(store.resolveManagedPiPackageResources({
      snapshotRoot: path.join(runtime.userData, 'previous-budget-limited-snapshot'),
      snapshotLimits: {
        maxEntries: 1,
        maxBytes: 1024 * 1024,
        maxDurationMs: 10_000,
      },
    })).resolves.toMatchObject({ packageRoots: [] });

    const statePath = path.join(
      runtime.userData,
      'pi-package-home',
      'cindy-package-state.json',
    );
    const state = JSON.parse(await fs.readFile(statePath, 'utf8')) as {
      snapshotUnavailablePackages: Array<{ snapshotBudget?: string }>;
    };
    expect(state.snapshotUnavailablePackages).toHaveLength(1);
    // States written before the budget was recorded carry no marker. Raising the
    // limits must retry the package instead of reusing the old failure for the
    // rest of its six-hour window, while approvals and disabled sources stay.
    delete state.snapshotUnavailablePackages[0]!.snapshotBudget;
    await fs.writeFile(statePath, JSON.stringify(state));

    // reset-modules: simulate the upgrade restart that reads the older state file.
    vi.resetModules();
    const nextStore = await import('../pi-package-store.js');
    const recoveredRoot = path.join(runtime.userData, 'previous-budget-recovered-snapshot');
    await expect(nextStore.resolveManagedPiPackageResources({
      snapshotRoot: recoveredRoot,
    })).resolves.toMatchObject({
      skills: [expect.objectContaining({
        path: path.join(recoveredRoot, '0', 'skills', 'managed-skill', 'SKILL.md'),
      })],
      packageRoots: [path.join(recoveredRoot, '0')],
    });
    await expect(nextStore.listPiPackages()).resolves.toMatchObject({
      packages: [expect.objectContaining({ source, enabled: true })],
    });
  });

  it.each(['snapshot', 'metadata'] as const)('persists a deterministic inspection-stage limit for %s requests', async (mode) => {
    const { root, source } = await createPackage({ oversizedManifest: true });
    const store = await import('../pi-package-store.js');
    await expect(store.resolveManagedPiPackageResources({
      ...(mode === 'snapshot'
        ? { snapshotRoot: path.join(runtime.userData, 'inspection-limit-first-snapshot') }
        : { startupTraceId: '0123456789abcdef' }),
    })).resolves.toEqual({
      extensions: [],
      skills: [],
      promptTemplates: [],
      packageRoots: [],
    });

    await store.listPiPackages(); // Wait for the optional background cache write.
    const statePath = path.join(
      runtime.userData,
      'pi-package-home',
      'cindy-package-state.json',
    );
    await expect(fs.readFile(statePath, 'utf8')).resolves.toSatisfy((raw) => {
      const state = JSON.parse(raw) as {
        snapshotUnavailablePackages: Array<{ source: string }>;
      };
      return state.snapshotUnavailablePackages.some((entry) => entry.source === source);
    });

    // reset-modules: simulate a restart so the reuse must come from the persisted negative cache.
    vi.resetModules();
    const manifestPath = path.join(root, 'package.json');
    const canonicalManifestPath = path.resolve(await fs.realpath(manifestPath));
    const openSpy = vi.spyOn(fs, 'open');
    const opendirSpy = vi.spyOn(fs, 'opendir');
    try {
      const nextStore = await import('../pi-package-store.js');
      await nextStore.resolveManagedPiPackageResources({
        ...(mode === 'snapshot'
          ? { snapshotRoot: path.join(runtime.userData, 'inspection-limit-second-snapshot') }
          : { startupTraceId: 'fedcba9876543210' }),
      });
      // The durable negative identity includes one bounded package.json digest
      // so in-place upgrades invalidate it. Reuse must still avoid walking,
      // fingerprinting, or copying the package tree.
      const openedPaths = await Promise.all(openSpy.mock.calls.map(async ([candidate]) => (
        path.resolve(await fs.realpath(String(candidate)))
      )));
      expect(openedPaths.filter((candidate) => candidate === canonicalManifestPath)).toHaveLength(1);
      expect(opendirSpy).not.toHaveBeenCalled();
      await expect(nextStore.resolveManagedPiNativePackagePaths()).resolves.toEqual([root]);
      await expect(nextStore.listPiPackages()).resolves.toMatchObject({
        packages: [{ source, enabled: true, warning: 'inspection-limit' }],
      });
    } finally {
      openSpy.mockRestore();
      opendirSpy.mockRestore();
    }
  });

  it('does not spread an inspection-stage failure to a healthy npm sibling on the shared root', async () => {
    const npmRoot = path.join(runtime.userData, 'pi-package-home', 'npm');
    const oversizedRoot = path.join(npmRoot, 'node_modules', 'inspection-oversized');
    const healthyRoot = path.join(npmRoot, 'node_modules', 'inspection-healthy');
    await fs.mkdir(path.join(healthyRoot, 'skills', 'healthy'), { recursive: true });
    await fs.mkdir(oversizedRoot, { recursive: true });
    const oversizedSource = 'npm:inspection-oversized';
    const healthySource = 'npm:inspection-healthy';
    await fs.writeFile(path.join(oversizedRoot, 'package.json'), JSON.stringify({
      name: 'inspection-oversized',
      version: '1.0.0',
      pi: {
        prompts: Array.from({ length: 257 }, (_, index) => `prompts/${index}.md`),
      },
    }));
    await fs.writeFile(path.join(healthyRoot, 'package.json'), JSON.stringify({
      name: 'inspection-healthy',
      version: '1.0.0',
      pi: { skills: ['./skills'] },
    }));
    await fs.writeFile(
      path.join(healthyRoot, 'skills', 'healthy', 'SKILL.md'),
      '# Healthy\n',
    );
    runtime.listOutput = [
      'User packages:',
      `  ${oversizedSource}`,
      `    ${oversizedRoot}`,
      `  ${healthySource}`,
      `    ${healthyRoot}`,
      '',
    ].join('\n');

    const store = await import('../pi-package-store.js');
    await store.resolveManagedPiPackageResources({
      snapshotRoot: path.join(runtime.userData, 'inspection-shared-root-snapshot'),
    });
    await expect(store.listPiPackages()).resolves.toMatchObject({
      packages: [
        { source: oversizedSource, enabled: true, warning: 'inspection-limit' },
        { source: healthySource, enabled: true },
      ],
    });
    const state = JSON.parse(await fs.readFile(
      path.join(runtime.userData, 'pi-package-home', 'cindy-package-state.json'),
      'utf8',
    )) as { snapshotUnavailablePackages: Array<{ source: string }> };
    expect(state.snapshotUnavailablePackages.map((entry) => entry.source)).toEqual([
      oversizedSource,
    ]);
  });

  // 测试价值：生产入口 listPiPackages；用户看到同一 npm resolver 树上的健康邻居是否出现 inspection-limit。
  // Bug 依据：本机 context-mode/pi-web-access/pi-fff 的三个提示；旧指纹对每个普通文件做 5 次 realpath，累计超过 10s。
  // 现有覆盖缺口：已有预算用例只注入显式超时，未覆盖共享树中正常文件数量触发的累计超时。
  // 最小失败输入：两个共享 npm 根的小包，fake clock 把每次 realpath 记为 60ms；旧实现每个普通文件多 5 次 realpath，必然降级。
  // tier：unit（进程内 fake clock / fs 计数，无真实等待）。
  it('keeps healthy npm siblings available while fingerprinting a shared resolver tree', async () => {
    const npmRoot = path.join(runtime.userData, 'pi-package-home', 'npm');
    const nodeModulesRoot = path.join(npmRoot, 'node_modules');
    const sources = ['npm:shared-tree-first', 'npm:shared-tree-second'];
    const lines = ['User packages:'];
    for (const [index, source] of sources.entries()) {
      const root = path.join(nodeModulesRoot, `shared-tree-${index}`);
      await fs.mkdir(path.join(root, 'extensions'), { recursive: true });
      await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
        name: `shared-tree-${index}`,
        version: '1.0.0',
        pi: { extensions: ['./extensions/index.js'] },
      }));
      await fs.writeFile(
        path.join(root, 'extensions', 'index.js'),
        'export default function setup() {}\n',
      );
      if (index === 0) {
        await fs.mkdir(path.join(root, 'data'));
        for (let file = 0; file < 40; file += 1) {
          await fs.writeFile(path.join(root, 'data', `${file}.txt`), 'payload');
        }
      }
      lines.push(`  ${source}`, `    ${root}`);
    }
    runtime.listOutput = `${lines.join('\n')}\n`;

    const store = await import('../pi-package-store.js');
    const originalRealpath = fs.realpath.bind(fs);
    let now = Date.now();
    let realpathCalls = 0;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const realpathSpy = vi.spyOn(fs, 'realpath').mockImplementation(async (...args) => {
      const result = await originalRealpath(...args as Parameters<typeof fs.realpath>);
      if (String(args[0]).includes(nodeModulesRoot)) {
        realpathCalls += 1;
        now += 60;
      }
      return result;
    });
    let result;
    try {
      result = await store.listPiPackages();
    } finally {
      realpathSpy.mockRestore();
      nowSpy.mockRestore();
    }

    expect(realpathCalls).toBeGreaterThan(0);
    expect(result.packages.map((pkg) => ({ source: pkg.source, warning: pkg.warning ?? null })))
      .toEqual(sources.map((source) => ({ source, warning: null })));
  }, 30_000);

  it('retries an inspection-stage duration limit instead of persisting it', async () => {
    const { root, source } = await createSkillOnlyPackage('npm:inspection-duration-retry');
    const store = await import('../pi-package-store.js');
    const originalReaddir = fs.readdir.bind(fs);
    const canonicalSkillsRoot = path.resolve(await fs.realpath(path.join(root, 'skills')));
    let now = Date.now();
    let delayedInspection = false;
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const readdirSpy = vi.spyOn(fs, 'readdir').mockImplementation(async (...args) => {
      const result = await originalReaddir(...args as Parameters<typeof fs.readdir>);
      const canonicalCandidate = path.resolve(await fs.realpath(String(args[0])));
      if (
        !delayedInspection
        && canonicalCandidate === canonicalSkillsRoot
      ) {
        delayedInspection = true;
        now += 2_001;
      }
      return result;
    });
    try {
      await expect(store.resolveManagedPiPackageResources({
        snapshotRoot: path.join(runtime.userData, 'inspection-duration-first-snapshot'),
      })).resolves.toMatchObject({ packageRoots: [] });
      // The Settings read retries the walk instead of reusing the transient
      // duration limit, and the retry succeeds.
      await expect(store.listPiPackages()).resolves.toMatchObject({
        packages: [{ source, enabled: true }],
      });

      const stateFile = await fs.readFile(
        path.join(runtime.userData, 'pi-package-home', 'cindy-package-state.json'),
        'utf8',
      ).catch(() => null);
      if (stateFile) {
        expect(JSON.parse(stateFile)).toMatchObject({ snapshotUnavailablePackages: [] });
      }

      const recoveredRoot = path.join(runtime.userData, 'inspection-duration-recovered-snapshot');
      await expect(store.resolveManagedPiPackageResources({
        snapshotRoot: recoveredRoot,
      })).resolves.toMatchObject({
        skills: [
          expect.objectContaining({
            path: path.join(recoveredRoot, '0', 'skills', 'managed-skill', 'SKILL.md'),
          }),
        ],
        packageRoots: [path.join(recoveredRoot, '0')],
      });
    } finally {
      readdirSpy.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it('does not reuse a persisted inspection-limit after the installation is replaced in place', async () => {
    const { root, source } = await createSkillOnlyPackage('npm:replaced-installation');
    const store = await import('../pi-package-store.js');
    await expect(
      store.resolveManagedPiPackageResources({
        snapshotRoot: path.join(runtime.userData, 'old-installation-limited-snapshot'),
        snapshotLimits: {
          maxEntries: 1,
          maxBytes: 1024 * 1024,
          maxDurationMs: 10_000,
        },
      }),
    ).resolves.toMatchObject({ packageRoots: [] });

    await fs.rm(root, { recursive: true, force: true });
    await fs.mkdir(path.join(root, 'skills', 'managed-skill'), { recursive: true });
    await fs.writeFile(
      path.join(root, 'package.json'),
      JSON.stringify({
        name: source.slice(4),
        version: '2.0.0',
        pi: { skills: ['./skills'] },
      }),
    );
    await fs.writeFile(
      path.join(root, 'skills', 'managed-skill', 'SKILL.md'),
      '# Replaced installation\n',
    );

    // reset-modules: simulate a restart so only the persisted inspection-limit can be reused.
    vi.resetModules();
    const replacementStore = await import('../pi-package-store.js');
    await expect(replacementStore.listPiPackages()).resolves.toMatchObject({
      packages: [
        expect.objectContaining({
          source,
          enabled: true,
        }),
      ],
    });
    const recoveredRoot = path.join(runtime.userData, 'new-installation-recovered-snapshot');
    await expect(
      replacementStore.resolveManagedPiPackageResources({
        snapshotRoot: recoveredRoot,
      }),
    ).resolves.toMatchObject({
      skills: [
        expect.objectContaining({
          path: path.join(recoveredRoot, '0', 'skills', 'managed-skill', 'SKILL.md'),
        }),
      ],
      packageRoots: [path.join(recoveredRoot, '0')],
    });
  });

  it('retries a persisted inspection-limit after deep package content shrinks under a stable root identity', async () => {
    const { root, source } = await createSkillOnlyPackage('npm:mutated-installation');
    const deepPayload = path.join(root, 'skills', 'managed-skill', 'payload.bin');
    await fs.writeFile(deepPayload, Buffer.alloc(4_096));
    let now = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockImplementation(() => now);
    const originalLstat = fs.lstat.bind(fs);
    const originalStat = fs.stat.bind(fs);
    let lstatSpy: { mockRestore(): void } | undefined;
    let statSpy: { mockRestore(): void } | undefined;
    try {
      const store = await import('../pi-package-store.js');
      await expect(
        store.resolveManagedPiPackageResources({
          snapshotRoot: path.join(runtime.userData, 'mutated-installation-limited-snapshot'),
          snapshotLimits: {
            maxEntries: 100,
            maxBytes: 1_024,
            maxDurationMs: 10_000,
          },
        }),
      ).resolves.toMatchObject({ packageRoots: [] });

      const canonicalRoot = await fs.realpath(root);
      const stableRootStat = await fs.stat(canonicalRoot);
      await fs.writeFile(deepPayload, Buffer.from('.'));
      now += 24 * 60 * 60 * 1_000;

      // Root directory metadata is not a content identity. Pin it to the value
      // captured for the failed installation so this regression stays
      // deterministic on filesystems that happen to touch directory timestamps.
      lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(async (target, options) => (
        path.resolve(String(target)) === canonicalRoot
          ? stableRootStat
          : originalLstat(target, options as never)
      ));
      statSpy = vi.spyOn(fs, 'stat').mockImplementation(async (target, options) => (
        path.resolve(String(target)) === canonicalRoot
          ? stableRootStat
          : originalStat(target, options as never)
      ));
      // reset-modules: simulate a restart so only the persisted inspection-limit can be reused.
      vi.resetModules();
      const replacementStore = await import('../pi-package-store.js');
      const recoveredRoot = path.join(runtime.userData, 'mutated-installation-recovered-snapshot');
      await expect(replacementStore.resolveManagedPiPackageResources({
        snapshotRoot: recoveredRoot,
        snapshotLimits: {
          maxEntries: 100,
          maxBytes: 1_024,
          maxDurationMs: 10_000,
        },
      })).resolves.toMatchObject({
        skills: [expect.objectContaining({
          path: path.join(recoveredRoot, '0', 'skills', 'managed-skill', 'SKILL.md'),
        })],
        packageRoots: [path.join(recoveredRoot, '0')],
      });
    } finally {
      lstatSpy?.mockRestore();
      statSpy?.mockRestore();
      nowSpy.mockRestore();
    }
  });

  it.each([
    ['install', 'install', undefined],
    ['update', 'update', undefined],
    ['remove', 'remove', undefined],
    ['enable', 'set-enabled', true],
    ['disable', 'set-enabled', false],
  ] as const)(
    'a production %s mutation clears the durable snapshot failure before fresh inspection',
    async (_label, action, enabled) => {
      const { source } = await createSkillOnlyPackage(
        `npm:mutation-recovery-${action}-${String(enabled)}`,
      );
      const store = await import('../pi-package-store.js');
      await expect(
        store.resolveManagedPiPackageResources({
          snapshotRoot: path.join(runtime.userData, `limited-before-${action}-${String(enabled)}`),
          snapshotLimits: {
            maxEntries: 1,
            maxBytes: 1024 * 1024,
            maxDurationMs: 10_000,
          },
        }),
      ).resolves.toMatchObject({ packageRoots: [] });

      const request: PiPackageMutationRequest =
        action === 'set-enabled' ? { action, source, enabled: enabled! } : { action, source };
      if (action === 'set-enabled' && enabled === false) {
        await store.mutatePiPackage(request);
      } else {
        await mutateAuthorized(store, request);
      }

      if (enabled === false) {
        await expect(store.listPiPackages()).resolves.toMatchObject({
          packages: [{ source, enabled: false }],
        });
      } else {
        const recoveredRoot = path.join(
          runtime.userData,
          `recovered-after-${action}-${String(enabled)}`,
        );
        await expect(
          store.resolveManagedPiPackageResources({
            snapshotRoot: recoveredRoot,
          }),
        ).resolves.toMatchObject({
          skills: [
            expect.objectContaining({
              path: path.join(recoveredRoot, '0', 'skills', 'managed-skill', 'SKILL.md'),
            }),
          ],
          packageRoots: [path.join(recoveredRoot, '0')],
        });
      }
      const state = JSON.parse(
        await fs.readFile(
          path.join(runtime.userData, 'pi-package-home', 'cindy-package-state.json'),
          'utf8',
        ),
      ) as { snapshotUnavailablePackages: unknown[] };
      expect(state.snapshotUnavailablePackages).toEqual([]);
    },
  );

  it('does not run a skipped descendant extension from an unverified ancestor snapshot', async () => {
    // The aggregate snapshot warning lives in the 30-second inspection cache.
    // Control only Date so slow CI cannot expire it during real filesystem I/O.
    const now = Date.now();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(now);
    const ancestorRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-approved-overlap-'));
    roots.push(ancestorRoot);
    const descendantRoot = path.join(ancestorRoot, 'extension');
    const ancestorSkill = path.join(ancestorRoot, 'skills', 'ancestor', 'SKILL.md');
    const extensionFile = path.join(descendantRoot, 'extensions', 'index.js');
    await fs.mkdir(path.dirname(ancestorSkill), { recursive: true });
    await fs.mkdir(path.dirname(extensionFile), { recursive: true });
    await fs.writeFile(path.join(ancestorRoot, 'package.json'), JSON.stringify({
      name: 'ancestor-data-package',
      version: '1.0.0',
      pi: { skills: ['./skills'] },
    }));
    await fs.writeFile(ancestorSkill, '# Ancestor\n');
    await fs.writeFile(path.join(descendantRoot, 'package.json'), JSON.stringify({
      name: 'approved-descendant-extension',
      version: '1.0.0',
      pi: { extensions: ['./extensions/index.js'] },
    }));
    await fs.writeFile(extensionFile, 'module.exports = function approvedSetup() {};\n');
    runtime.listOutput = [
      'User packages:',
      `  ${ancestorRoot}`,
      `    ${ancestorRoot}`,
      `  ${descendantRoot}`,
      `    ${descendantRoot}`,
      '',
    ].join('\n');

    const store = await import('../pi-package-store.js');
    await mutateAuthorized(store, {
      action: 'set-enabled',
      source: descendantRoot,
      enabled: true,
    });
    const snapshotRoot = path.join(runtime.userData, 'approved-overlapping-package-budget');
    const originalRename = fs.rename.bind(fs);
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (path.resolve(String(to)) === path.resolve(snapshotRoot)) {
        await fs.writeFile(
          path.join(String(from), '0', 'extension', 'extensions', 'index.js'),
          'module.exports = function changedAfterApproval() {};\n',
        );
      }
      return originalRename(from, to);
    });
    let snapshot;
    try {
      snapshot = await store.resolveManagedPiPackageResources({
        snapshotRoot,
        snapshotLimits: {
          // The ancestor tree has nine entries. Its nested extension root is
          // skipped when the same tree is encountered as the next package.
          maxEntries: 9,
          maxBytes: 1024 * 1024,
          maxDurationMs: 10_000,
        },
      });
    } finally {
      renameSpy.mockRestore();
    }

    expect(snapshot).toMatchObject({
      extensions: [],
      skills: [{ path: path.join(snapshotRoot, '0', 'skills', 'ancestor', 'SKILL.md') }],
      packageRoots: [path.join(snapshotRoot, '0')],
    });
    // Settings re-inspects, so the ancestor snapshot's transient limit is not
    // projected onto the descendant; the fresh listing verifies both packages.
    await expect(store.listPiPackages()).resolves.toMatchObject({
      packages: [
        { source: ancestorRoot, enabled: true },
        { source: descendantRoot, enabled: true },
      ],
    });
    // After the 30-second cache expires, a fresh inspection clears this
    // transient warning without disabling either native package or changing
    // the returned snapshot.
    vi.setSystemTime(now + 31_000);
    const refreshed = await store.listPiPackages();
    expect(refreshed.packages).toMatchObject([
      { source: ancestorRoot, enabled: true },
      { source: descendantRoot, enabled: true },
    ]);
    expect(refreshed.packages[1].warning).toBeUndefined();
    expect(snapshot.extensions).toEqual([]);
    const state = JSON.parse(await fs.readFile(
      path.join(runtime.userData, 'pi-package-home', 'cindy-package-state.json'),
      'utf8',
    )) as { disabledSources: string[] };
    expect(state.disabledSources).toEqual([]);
  });

  it('retries a transient snapshot duration limit on the next session', async () => {
    const { root, source } = await createPackage();
    const now = Date.now();
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(now);
    try {
      const store = await import('../pi-package-store.js');
      await mutateAuthorized(store, { action: 'set-enabled', source, enabled: true });
      const listener = vi.fn();
      const unsubscribe = store.onPiPackagesChanged(listener);
      try {
        await expect(store.resolveManagedPiPackageResources({
          snapshotRoot: path.join(runtime.userData, 'timed-out-package-snapshot'),
          snapshotLimits: {
            maxEntries: 100,
            maxBytes: 1024 * 1024,
            maxDurationMs: 0,
          },
        })).resolves.toEqual({
          extensions: [],
          skills: [],
          promptTemplates: [],
          packageRoots: [],
        });
        expect(listener).not.toHaveBeenCalled();

        // Wall-clock exhaustion depends on current machine load. It fails this
        // session closed but must not become a durable package disable.
        nowSpy.mockReturnValue(now + 2_000);
        await expect(store.listPiPackages()).resolves.toMatchObject({
          packages: [{ source, enabled: true }],
        });
        await expect(store.listManagedPiPromptCommands()).resolves.not.toEqual([]);
        // The advisory projection refresh publishes its own change; only the
        // snapshot below is under test here.
        await store.__testing.settleInspectionProjection();
        listener.mockClear();

        const recoveredSnapshotRoot = path.join(runtime.userData, 'recovered-package-snapshot');
        await expect(store.resolveManagedPiPackageResources({
          snapshotRoot: recoveredSnapshotRoot,
          snapshotLimits: {
            maxEntries: 100,
            maxBytes: 1024 * 1024,
            maxDurationMs: 10_000,
          },
        })).resolves.toMatchObject({
          extensions: [path.join(recoveredSnapshotRoot, '0', 'extensions', 'index.ts')],
          packageRoots: [path.join(recoveredSnapshotRoot, '0')],
        });
        expect(listener).not.toHaveBeenCalled();

        nowSpy.mockReturnValue(now + 4_000);
        const recoveredList = await store.listPiPackages();
        expect(recoveredList).toMatchObject({
          packages: [{ source, enabled: true }],
        });
        expect(recoveredList.packages[0]?.warning).toBeUndefined();
        await expect(store.listManagedPiPromptCommands()).resolves.not.toEqual([]);
        const state = JSON.parse(await fs.readFile(
          path.join(runtime.userData, 'pi-package-home', 'cindy-package-state.json'),
          'utf8',
        )) as { disabledSources: string[]; snapshotUnavailablePackages: unknown[] };
        expect(state.disabledSources).toEqual([]);
        expect(state.snapshotUnavailablePackages).toEqual([]);
        await expect(fs.readFile(
          path.join(root, 'extensions', 'index.ts'),
          'utf8',
        )).resolves.toContain('managed-test');
      } finally {
        unsubscribe();
      }
    } finally {
      nowSpy.mockRestore();
    }
  });

  it('shares deterministic snapshot failures and clears them through a production update', async () => {
    const { source } = await createPackage();
    const firstStore = await import('../pi-package-store.js');
    await mutateAuthorized(firstStore, { action: 'set-enabled', source, enabled: true });

    // reset-modules: a second Main instance shares userData and learns changes only through change tokens.
    vi.resetModules();
    const secondStore = await import('../pi-package-store.js');
    const secondListener = vi.fn();
    const unsubscribeSecond = secondStore.onPiPackagesChanged(secondListener);
    await new Promise((resolve) => setTimeout(resolve, 50));
    try {
      await expect(firstStore.resolveManagedPiPackageResources({
        snapshotRoot: path.join(runtime.userData, 'first-instance-failed-snapshot'),
        snapshotLimits: {
          maxEntries: 1,
          maxBytes: 1024 * 1024,
          maxDurationMs: 10_000,
        },
      })).resolves.toEqual({
        extensions: [],
        skills: [],
        promptTemplates: [],
        packageRoots: [],
      });
      await vi.waitFor(() => expect(secondListener).toHaveBeenCalledWith('external'), {
        timeout: 2_000,
      });
      await expect(secondStore.listPiPackages()).resolves.toMatchObject({
        packages: [{ source, enabled: true, warning: 'inspection-limit' }],
      });

      const firstListener = vi.fn();
      const unsubscribeFirst = firstStore.onPiPackagesChanged(firstListener);
      await new Promise((resolve) => setTimeout(resolve, 50));
      try {
        await mutateAuthorized(secondStore, { action: 'update', source });
        const recoveredRoot = path.join(runtime.userData, 'second-instance-recovered-snapshot');
        await expect(secondStore.resolveManagedPiPackageResources({
          snapshotRoot: recoveredRoot,
        })).resolves.toMatchObject({
          extensions: [path.join(recoveredRoot, '0', 'extensions', 'index.ts')],
          packageRoots: [path.join(recoveredRoot, '0')],
        });
        await vi.waitFor(() => expect(firstListener).toHaveBeenCalledWith('external-runtime'), {
          timeout: 2_000,
        });
        await expect(firstStore.listPiPackages()).resolves.toMatchObject({
          packages: [{ source, enabled: true }],
        });
        const state = JSON.parse(await fs.readFile(
          path.join(runtime.userData, 'pi-package-home', 'cindy-package-state.json'),
          'utf8',
        )) as { snapshotUnavailablePackages: unknown[] };
        expect(state.snapshotUnavailablePackages).toEqual([]);
      } finally {
        unsubscribeFirst();
      }
    } finally {
      unsubscribeSecond();
    }
  });

  it.runIf(process.platform !== 'win32').each([
    { layout: 'local' as const, source: 'local' },
    { layout: 'npm' as const, source: 'npm:mode-preserving-extension' },
  ])('preserves directory and file modes for $layout snapshots under a simulated restrictive umask', async ({
    layout,
    source: requestedSource,
  }) => {
    const packageRoot = layout === 'npm'
      ? path.join(
          runtime.userData,
          'pi-package-home',
          'npm',
          'node_modules',
          'mode-preserving-extension',
        )
      : await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-mode-local-'));
    if (layout === 'local') roots.push(packageRoot);
    const extensionDir = path.join(packageRoot, 'extensions');
    const extensionFile = path.join(extensionDir, 'index.js');
    const manifestFile = path.join(packageRoot, 'package.json');
    await fs.mkdir(extensionDir, { recursive: true });
    await fs.writeFile(manifestFile, JSON.stringify({
      name: 'mode-preserving-extension',
      version: '1.0.0',
      pi: { extensions: ['./extensions/index.js'] },
    }));
    await fs.writeFile(extensionFile, 'module.exports = function setup() {};\n');

    const directories = layout === 'npm'
      ? [
          path.join(runtime.userData, 'pi-package-home', 'npm'),
          path.join(runtime.userData, 'pi-package-home', 'npm', 'node_modules'),
          packageRoot,
          extensionDir,
        ]
      : [packageRoot, extensionDir];
    await Promise.all(directories.map((directory) => fs.chmod(directory, 0o775)));
    await Promise.all([manifestFile, extensionFile].map((file) => fs.chmod(file, 0o664)));

    const source = layout === 'local' ? packageRoot : requestedSource;
    runtime.listOutput = `User packages:\n  ${source}\n    ${packageRoot}\n`;
    const store = await import('../pi-package-store.js');
    await mutateAuthorized(store, { action: 'set-enabled', source, enabled: true });

    const snapshotRoot = path.join(runtime.userData, `${layout}-mode-session`, 'managed-packages');
    const temporaryPrefix = `${snapshotRoot}.tmp-`;
    const originalMkdir = fs.mkdir.bind(fs);
    const originalOpen = fs.open.bind(fs);
    const mkdirSpy = vi.spyOn(fs, 'mkdir').mockImplementation((async (
      target: Parameters<typeof fs.mkdir>[0],
      options?: Parameters<typeof fs.mkdir>[1],
    ) => {
      if (
        String(target).startsWith(temporaryPrefix)
        && options
        && typeof options === 'object'
        && typeof options.mode === 'number'
      ) {
        return originalMkdir(target, { ...options, mode: options.mode & ~0o027 });
      }
      return originalMkdir(target, options);
    }) as typeof fs.mkdir);
    const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (
      target: Parameters<typeof fs.open>[0],
      flags: Parameters<typeof fs.open>[1],
      mode?: number,
    ) => originalOpen(
      target,
      flags,
      String(target).startsWith(temporaryPrefix) && flags === 'wx' && typeof mode === 'number'
        ? mode & ~0o027
        : mode,
    )) as typeof fs.open);
    try {
      const resources = await store.resolveManagedPiPackageResources({ snapshotRoot });
      expect(resources.extensions).toHaveLength(1);
      const copiedExtension = resources.extensions[0]!;
      expect((await fs.stat(path.dirname(copiedExtension))).mode & 0o777).toBe(0o775);
      expect((await fs.stat(copiedExtension)).mode & 0o777).toBe(0o664);
      const listed = await store.listPiPackages();
      expect(listed).toMatchObject({ packages: [{ source, enabled: true }] });
      expect(listed.packages[0]).not.toHaveProperty('requiresExtensionApproval');
    } finally {
      mkdirSpy.mockRestore();
      openSpy.mockRestore();
    }
  });

  it('preserves v1 disabled sources while migrating approval state and lets confirmed installs build', async () => {
    const { source } = await createPackage();
    const stateDir = path.join(runtime.userData, 'pi-package-home');
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(path.join(stateDir, 'cindy-package-state.json'), JSON.stringify({
      version: 1,
      disabledSources: [source, 'npm:keep-disabled'],
    }));
    const store = await import('../pi-package-store.js');
    await mutateAuthorized(store, {
      action: 'set-enabled',
      source,
      enabled: true,
    });
    const migrated = JSON.parse(await fs.readFile(
      path.join(stateDir, 'cindy-package-state.json'),
      'utf8',
    )) as {
      version: number;
      disabledSources: string[];
      approvedExtensionSources: string[];
      approvedExtensionFingerprints: Record<string, string>;
      snapshotUnavailablePackages: unknown[];
    };
    expect(migrated).toEqual({
      version: 3,
      disabledSources: ['npm:keep-disabled'],
      approvedExtensionSources: [source],
      approvedExtensionFingerprints: {
        [source]: expect.stringMatching(/^[a-f0-9]{64}$/),
      },
      snapshotUnavailablePackages: [],
    });

    await mutateAuthorized(store, { action: 'install', source });
    const installSpawn = runtime.spawns.find(({ args }) => args.includes('install'));
    expect(installSpawn?.env.npm_config_ignore_scripts).toBe('false');
    expect(installSpawn?.env.NPM_CONFIG_IGNORE_SCRIPTS).toBe('false');
    expect(installSpawn?.args).toContain('--no-approve');
  });

  it('drops the v3 root-only snapshot failure while migrating durable package state', async () => {
    const { root, source } = await createSkillOnlyPackage('npm:v3-snapshot-migration');
    const stateDir = path.join(runtime.userData, 'pi-package-home');
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(
      path.join(stateDir, 'cindy-package-state.json'),
      JSON.stringify({
        version: 3,
        disabledSources: [],
        approvedExtensionSources: [],
        approvedExtensionFingerprints: {},
        snapshotUnavailableRoots: {
          [await fs.realpath(root)]: 'inspection-limit',
        },
      }),
    );

    const store = await import('../pi-package-store.js');
    await store.mutatePiPackage({ action: 'set-enabled', source, enabled: false });

    const migrated = JSON.parse(
      await fs.readFile(path.join(stateDir, 'cindy-package-state.json'), 'utf8'),
    ) as {
      version: number;
      disabledSources: string[];
      snapshotUnavailablePackages: unknown[];
    };
    expect(migrated.version).toBe(3);
    expect(migrated.disabledSources).toEqual([source]);
    expect(migrated.snapshotUnavailablePackages).toEqual([]);
  });

  it('clears a relative disable alias when the same local package is reinstalled by absolute path', async () => {
    const relativeSource = './same-directory/relative-package';
    const sibling = './same-directory/sibling-package';
    const created = await createPackage({ source: relativeSource });
    const stateDir = path.join(runtime.userData, 'pi-package-home');
    const absoluteSource = path.join(stateDir, 'same-directory', 'relative-package');
    await fs.mkdir(path.dirname(absoluteSource), { recursive: true });
    await fs.rename(created.root, absoluteSource);
    runtime.listOutput = `User packages:\n  ${relativeSource}\n    ${absoluteSource}\n`;
    await fs.mkdir(stateDir, { recursive: true });
    const stateFile = path.join(stateDir, 'cindy-package-state.json');
    await fs.writeFile(stateFile, JSON.stringify({
      version: 3,
      disabledSources: [relativeSource, sibling],
      approvedExtensionSources: [],
      approvedExtensionFingerprints: {},
      snapshotUnavailableRoots: {},
    }));
    const store = await import('../pi-package-store.js');
    runtime.listOutcomes = Array.from({ length: 4 }, () => ({
      stderr: 'projection unavailable',
      exitCode: 1,
    }));
    const originalRename = fs.rename.bind(fs);
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (path.resolve(String(to)) === path.resolve(stateFile)) {
        throw Object.assign(new Error('simulated state EIO'), { code: 'EIO' });
      }
      return originalRename(from, to);
    });
    try {
      await expect(mutateAuthorized(store, {
        action: 'install',
        source: absoluteSource,
      })).resolves.toMatchObject({
        projectionUnavailable: true,
        affectedPackage: { source: absoluteSource, enabled: true },
      });
    } finally {
      renameSpy.mockRestore();
    }
    let state = JSON.parse(await fs.readFile(stateFile, 'utf8')) as { disabledSources: string[] };
    expect(state.disabledSources).toEqual([relativeSource, sibling]);
    runtime.listOutcomes = [];
    await expect(store.resolveManagedPiNativePackagePaths()).resolves.toEqual([absoluteSource]);

    await mutateAuthorized(store, { action: 'install', source: absoluteSource });
    state = JSON.parse(await fs.readFile(stateFile, 'utf8')) as { disabledSources: string[] };
    expect(state.disabledSources).toEqual([sibling]);
  });

  it.each([
    ['transient I/O', 'EIO'],
    ['permission', 'EACCES'],
  ])('reconciles a reinstall after a recoverable %s disable-ledger write failure', async (_label, code) => {
    const { source } = await createSkillOnlyPackage('npm:reinstalled-disabled-package');
    const sibling = 'npm:keep-disabled';
    const stateDir = path.join(runtime.userData, 'pi-package-home');
    const stateFile = path.join(stateDir, 'cindy-package-state.json');
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(stateFile, JSON.stringify({
      version: 3,
      disabledSources: [source, sibling],
      approvedExtensionSources: [],
      approvedExtensionFingerprints: {},
      snapshotUnavailableRoots: {},
    }));
    const originalRename = fs.rename.bind(fs);
    let injected = false;
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (!injected && path.resolve(String(to)) === path.resolve(stateFile)) {
        injected = true;
        throw Object.assign(new Error(`simulated ${code}`), { code });
      }
      return originalRename(from, to);
    });
    try {
      const store = await import('../pi-package-store.js');
      await expect(mutateAuthorized(store, { action: 'install', source })).resolves.toMatchObject({
        affectedPackage: { source, enabled: true },
      });
    } finally {
      renameSpy.mockRestore();
    }
    expect(injected).toBe(true);
    const state = JSON.parse(await fs.readFile(stateFile, 'utf8')) as { disabledSources: string[] };
    expect(state.disabledSources).toEqual([sibling]);
  });

  it('does not claim a private install enabled when enable-ledger reconciliation is unavailable', async () => {
    const source = 'https://alice:s3cr3t@packages.example/context-mode.git?token=query-secret#fragment-secret';
    await createSkillOnlyPackage(source);
    const stateDir = path.join(runtime.userData, 'pi-package-home');
    const stateFile = path.join(stateDir, 'cindy-package-state.json');
    const pendingFile = path.join(stateDir, 'cindy-package-pending-enable.json');
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(stateFile, '{invalid-state');
    const store = await import('../pi-package-store.js');

    const result = await mutateAuthorized(store, { action: 'install', source });
    expect(result).toMatchObject({ changed: true, available: false, projectionUnavailable: true });
    expect(result).not.toHaveProperty('affectedPackage');
    expect(runtime.spawns.find(({ args }) => args.includes('install'))?.args).toContain(source);
    await expect(fs.stat(pendingFile)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(store.listPiPackages()).rejects.toThrow('state is unavailable');
    const publications = `${JSON.stringify(result)}\n${JSON.stringify(loggerRuntime.warn.mock.calls)}`;
    expect(publications).not.toContain('alice');
    expect(publications).not.toContain('s3cr3t');
    expect(publications).not.toContain('query-secret');
    expect(publications).not.toContain('fragment-secret');
    expect(loggerRuntime.warn).toHaveBeenCalledWith(
      'Pi package installed; enable-ledger reconciliation deferred',
      { action: 'install', failureCategory: 'state-unavailable' },
    );
  });

  it.each(['EIO', 'EACCES'])(
    'does not claim enabled after state and pending reconciliation both fail with %s',
    async (code) => {
      const { source } = await createSkillOnlyPackage(`npm:double-write-${code.toLowerCase()}`);
      const sibling = 'npm:keep-disabled';
      const stateDir = path.join(runtime.userData, 'pi-package-home');
      const stateFile = path.join(stateDir, 'cindy-package-state.json');
      const pendingFile = path.join(stateDir, 'cindy-package-pending-enable.json');
      await fs.mkdir(stateDir, { recursive: true });
      await fs.writeFile(stateFile, JSON.stringify({
        version: 3,
        disabledSources: [source, sibling],
        approvedExtensionSources: [],
        approvedExtensionFingerprints: {},
        snapshotUnavailableRoots: {},
      }));
      const originalRename = fs.rename.bind(fs);
      const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if ([stateFile, pendingFile].some((file) => path.resolve(String(to)) === path.resolve(file))) {
          throw Object.assign(new Error(`private path ${code}`), { code });
        }
        return originalRename(from, to);
      });
      const runtimeFence = vi.fn();
      try {
        const store = await import('../pi-package-store.js');
        const result = await mutateAuthorized(store, { action: 'install', source }, {
          onRuntimeInvalidationPublished: runtimeFence,
        });
        expect(result).toMatchObject({
          changed: true,
          available: false,
          packages: [],
          projectionUnavailable: true,
        });
        expect(result).not.toHaveProperty('affectedPackage');
        expect(runtimeFence).toHaveBeenCalledOnce();
        expect(runtime.spawns.find(({ args }) => args.includes('install'))?.args).toContain(source);
        expect(JSON.parse(await fs.readFile(stateFile, 'utf8'))).toMatchObject({
          disabledSources: [source, sibling],
        });
        await expect(fs.stat(pendingFile)).rejects.toMatchObject({ code: 'ENOENT' });

        // reset-modules: a peer Main instance must read the committed disable ledger from disk.
        vi.resetModules();
        const peerStore = await import('../pi-package-store.js');
        await expect(peerStore.listPiPackages()).resolves.toMatchObject({
          packages: [expect.objectContaining({ source, enabled: false })],
        });
        await expect(peerStore.resolveManagedPiNativePackagePaths()).resolves.toEqual([]);
      } finally {
        renameSpy.mockRestore();
      }
    },
  );

  it.each(['EIO', 'EACCES'])(
    'keeps committed install enablement authoritative when pending cleanup fails with %s',
    async (code) => {
      const { root, source } = await createSkillOnlyPackage(`npm:pending-cleanup-${code.toLowerCase()}`);
      const disabledSibling = 'npm:keep-disabled';
      const pendingSibling = 'npm:keep-pending';
      const stateDir = path.join(runtime.userData, 'pi-package-home');
      const stateFile = path.join(stateDir, 'cindy-package-state.json');
      const pendingFile = path.join(stateDir, 'cindy-package-pending-enable.json');
      await fs.mkdir(stateDir, { recursive: true });
      await fs.writeFile(stateFile, JSON.stringify({
        version: 3,
        disabledSources: [source, disabledSibling],
        approvedExtensionSources: [],
        approvedExtensionFingerprints: {},
        snapshotUnavailableRoots: {},
      }));
      await fs.writeFile(pendingFile, JSON.stringify([source, pendingSibling]));
      const originalReadFile = fs.readFile.bind(fs);
      let pendingReadFailures = 1;
      const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (
        target: Parameters<typeof fs.readFile>[0],
        options?: Parameters<typeof fs.readFile>[1],
      ) => {
        if (path.resolve(String(target)) === path.resolve(pendingFile)
          && pendingReadFailures > 0) {
          pendingReadFailures -= 1;
          throw Object.assign(new Error(`simulated ${code}`), { code });
        }
        return originalReadFile(target, options as never);
      }) as typeof fs.readFile);
      const originalRename = fs.rename.bind(fs);
      const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
        if (path.resolve(String(to)) === path.resolve(pendingFile)) {
          throw Object.assign(new Error(`simulated ${code}`), { code });
        }
        return originalRename(from, to);
      });
      const runtimeFence = vi.fn();
      try {
        const store = await import('../pi-package-store.js');
        const result = await mutateAuthorized(store, { action: 'install', source }, {
          onRuntimeInvalidationPublished: runtimeFence,
        });
        expect(result).toMatchObject({
          changed: true,
          available: true,
          affectedPackage: { source, enabled: true },
        });
        expect(result).not.toHaveProperty('projectionUnavailable');
        expect(runtimeFence).toHaveBeenCalledOnce();
        expect(JSON.parse(await fs.readFile(stateFile, 'utf8'))).toMatchObject({
          disabledSources: [disabledSibling],
        });
        expect(JSON.parse(await fs.readFile(pendingFile, 'utf8'))).toEqual([source, pendingSibling]);

        // reset-modules: a peer Main instance must read the pending enable ledger from disk.
        vi.resetModules();
        const peerStore = await import('../pi-package-store.js');
        await expect(peerStore.listPiPackages()).resolves.toMatchObject({
          packages: [expect.objectContaining({ source, enabled: true })],
        });
        await expect(peerStore.resolveManagedPiNativePackagePaths()).resolves.toEqual([root]);
      } finally {
        readSpy.mockRestore();
        renameSpy.mockRestore();
      }
    },
  );

  it.each([
    ['transient I/O', 'EIO'],
    ['permission', 'EACCES'],
  ])('keeps native install successful through persistent %s and reconciles after recovery', async (_label, code) => {
    const { root, source } = await createSkillOnlyPackage(`npm:persistently-disabled-${code.toLowerCase()}`);
    const sibling = 'npm:keep-disabled';
    const stateDir = path.join(runtime.userData, 'pi-package-home');
    const stateFile = path.join(stateDir, 'cindy-package-state.json');
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(stateFile, JSON.stringify({
      version: 3,
      disabledSources: [source, sibling],
      approvedExtensionSources: [],
      approvedExtensionFingerprints: {},
      snapshotUnavailableRoots: {},
    }));
    const originalRename = fs.rename.bind(fs);
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (path.resolve(String(to)) === path.resolve(stateFile)) {
        throw Object.assign(new Error(`simulated ${code}`), { code });
      }
      return originalRename(from, to);
    });
    const store = await import('../pi-package-store.js');
    try {
      await expect(mutateAuthorized(store, { action: 'install', source })).resolves.toMatchObject({
        affectedPackage: { source, enabled: true },
      });
      await expect(store.listPiPackages()).resolves.toMatchObject({
        packages: [expect.objectContaining({ source, enabled: true })],
      });
      await expect(store.resolveManagedPiNativePackagePaths()).resolves.toEqual([root]);
    } finally {
      renameSpy.mockRestore();
    }
    let state = JSON.parse(await fs.readFile(stateFile, 'utf8')) as { disabledSources: string[] };
    expect(state.disabledSources).toEqual([source, sibling]);
    // reset-modules: simulate a restart that recovers the disable ledger from disk.
    vi.resetModules();
    const recoveredStore = await import('../pi-package-store.js');
    await expect(recoveredStore.resolveManagedPiNativePackagePaths()).resolves.toEqual([root]);

    await expect(mutateAuthorized(recoveredStore, { action: 'install', source })).resolves.toMatchObject({
      affectedPackage: { source, enabled: true },
    });
    state = JSON.parse(await fs.readFile(stateFile, 'utf8')) as { disabledSources: string[] };
    expect(state.disabledSources).toEqual([sibling]);
    await expect(fs.stat(path.join(stateDir, 'cindy-package-pending-enable.json')))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['EIO', 'EACCES'])('does not overwrite unreadable pending-enable siblings after %s', async (code) => {
    const { source } = await createSkillOnlyPackage(`npm:pending-read-${code.toLowerCase()}`);
    const sibling = 'npm:sibling-pending-enable';
    const stateDir = path.join(runtime.userData, 'pi-package-home');
    const pendingFile = path.join(stateDir, 'cindy-package-pending-enable.json');
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(pendingFile, JSON.stringify([source, sibling]));
    const originalReadFile = fs.readFile.bind(fs);
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (
      target: Parameters<typeof fs.readFile>[0],
      options?: Parameters<typeof fs.readFile>[1],
    ) => {
      if (path.resolve(String(target)) === path.resolve(pendingFile)) {
        throw Object.assign(new Error(`private host path ${code}`), { code });
      }
      return originalReadFile(target, options as never);
    }) as typeof fs.readFile);
    const store = await import('../pi-package-store.js');
    try {
      await expect(store.mutatePiPackage({
        action: 'set-enabled', source, enabled: false,
      })).rejects.toThrow('state is unavailable');
    } finally {
      readSpy.mockRestore();
    }
    expect(JSON.parse(await fs.readFile(pendingFile, 'utf8'))).toEqual([source, sibling]);
    expect(loggerRuntime.warn).toHaveBeenCalledWith(
      'Pi pending enable reconciliation unavailable',
      { failureCategory: 'state-unavailable' },
    );
    expect(JSON.stringify(loggerRuntime.warn.mock.calls)).not.toContain('private host path');
  });

  it.each([
    { label: 'enable', enabled: true, code: 'EIO' },
    { label: 'enable', enabled: true, code: 'EACCES' },
    { label: 'disable', enabled: false, code: 'EIO' },
    { label: 'disable', enabled: false, code: 'EACCES' },
  ] as const)('does not publish $label enablement when the durable state write fails with $code', async ({
    enabled,
    code,
  }) => {
    const { source } = await createSkillOnlyPackage(`npm:toggle-write-${code.toLowerCase()}-${enabled}`);
    const sibling = 'npm:keep-sibling-disabled';
    const stateDir = path.join(runtime.userData, 'pi-package-home');
    const stateFile = path.join(stateDir, 'cindy-package-state.json');
    const initialState = {
      version: 3,
      disabledSources: enabled ? [source, sibling] : [sibling],
      approvedExtensionSources: [],
      approvedExtensionFingerprints: {},
      snapshotUnavailableRoots: {},
    };
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(stateFile, JSON.stringify(initialState));
    const originalRename = fs.rename.bind(fs);
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (path.resolve(String(to)) === path.resolve(stateFile)) {
        throw Object.assign(new Error('private toggle write failure'), { code });
      }
      return originalRename(from, to);
    });
    const store = await import('../pi-package-store.js');
    const listener = vi.fn();
    const runtimeFence = vi.fn();
    const unsubscribe = store.onPiPackagesChanged(listener);
    try {
      const failure = await mutateAuthorized(store, {
        action: 'set-enabled', source, enabled,
      }, { onRuntimeInvalidationPublished: runtimeFence }).catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(Error);
      expect(store.piPackageMutationMayHaveChangedState(failure)).toBe(false);
      expect(listener).not.toHaveBeenCalled();
      expect(runtimeFence).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      renameSpy.mockRestore();
    }
    expect(JSON.parse(await fs.readFile(stateFile, 'utf8'))).toEqual(initialState);
  });

  it('lets an explicit disable cancel a pending reinstall enable without changing siblings', async () => {
    const { root, source } = await createSkillOnlyPackage('npm:pending-enable-disabled');
    const sibling = 'npm:keep-disabled';
    const stateDir = path.join(runtime.userData, 'pi-package-home');
    const stateFile = path.join(stateDir, 'cindy-package-state.json');
    const pendingFile = path.join(stateDir, 'cindy-package-pending-enable.json');
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(stateFile, JSON.stringify({
      version: 3,
      disabledSources: [source, sibling],
      approvedExtensionSources: [],
      approvedExtensionFingerprints: {},
      snapshotUnavailableRoots: {},
    }));
    await fs.writeFile(pendingFile, JSON.stringify([source]));
    const originalRename = fs.rename.bind(fs);
    let blockedReconcile = false;
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (!blockedReconcile && path.resolve(String(to)) === path.resolve(stateFile)) {
        blockedReconcile = true;
        throw Object.assign(new Error('simulated reconciliation EIO'), { code: 'EIO' });
      }
      return originalRename(from, to);
    });
    const store = await import('../pi-package-store.js');
    try {
      await expect(store.mutatePiPackage({
        action: 'set-enabled', source, enabled: false,
      })).resolves.toMatchObject({
        changed: true,
        affectedPackage: { source, enabled: false },
      });
    } finally {
      renameSpy.mockRestore();
    }
    expect(blockedReconcile).toBe(true);
    const state = JSON.parse(await fs.readFile(stateFile, 'utf8')) as { disabledSources: string[] };
    expect(state.disabledSources).toEqual([source, sibling].sort());
    await expect(fs.stat(pendingFile)).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(store.resolveManagedPiNativePackagePaths()).resolves.not.toContain(root);
  });

  it.each(['EIO', 'EACCES'])('converges a committed pending disable when the final state write fails with %s', async (code) => {
    const { source } = await createSkillOnlyPackage(`npm:pending-disable-edge-${code.toLowerCase()}`);
    const sibling = 'npm:keep-disabled';
    const stateDir = path.join(runtime.userData, 'pi-package-home');
    const stateFile = path.join(stateDir, 'cindy-package-state.json');
    const pendingFile = path.join(stateDir, 'cindy-package-pending-enable.json');
    const initialState = {
      version: 3,
      disabledSources: [source, sibling],
      approvedExtensionSources: [],
      approvedExtensionFingerprints: {},
      snapshotUnavailableRoots: {},
    };
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(stateFile, JSON.stringify(initialState));
    await fs.writeFile(pendingFile, JSON.stringify([source]));
    const originalRename = fs.rename.bind(fs);
    const renameSpy = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (path.resolve(String(to)) === path.resolve(stateFile)) {
        throw Object.assign(new Error('private state write failure'), { code });
      }
      return originalRename(from, to);
    });
    const store = await import('../pi-package-store.js');
    const listener = vi.fn();
    const unsubscribe = store.onPiPackagesChanged(listener);
    try {
      const failure = await store.mutatePiPackage({
        action: 'set-enabled', source, enabled: false,
      }).catch((error: unknown) => error);
      expect(store.piPackageMutationMayHaveChangedState(failure)).toBe(true);
      expect(listener).toHaveBeenCalledWith('local');
    } finally {
      unsubscribe();
      renameSpy.mockRestore();
    }
    expect(JSON.parse(await fs.readFile(stateFile, 'utf8'))).toEqual(initialState);
    await expect(fs.stat(pendingFile)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each([
    ['transient I/O', 'EIO'],
    ['permission', 'EACCES'],
  ])('fails local projection closed through a %s Cindy-state read failure', async (_label, code) => {
    const { source } = await createSkillOnlyPackage('npm:disabled-skill-package');
    const sibling = 'npm:sibling-disabled';
    const stateDir = path.join(runtime.userData, 'pi-package-home');
    const stateFile = path.join(stateDir, 'cindy-package-state.json');
    const persistedState = `${JSON.stringify({
      version: 3,
      disabledSources: [source, sibling],
      approvedExtensionSources: [],
      approvedExtensionFingerprints: {},
      snapshotUnavailableRoots: {},
    }, null, 2)}\n`;
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(stateFile, persistedState);
    const originalReadFile = fs.readFile.bind(fs);
    const readSpy = vi.spyOn(fs, 'readFile').mockImplementation((async (
      target: Parameters<typeof fs.readFile>[0],
      options?: Parameters<typeof fs.readFile>[1],
    ) => {
      if (path.resolve(String(target)) === path.resolve(stateFile)) {
        throw Object.assign(new Error(`simulated ${code}`), { code });
      }
      return originalReadFile(target, options as never);
    }) as typeof fs.readFile);
    try {
      const store = await import('../pi-package-store.js');
      await expect(store.listPiPackages()).rejects.toThrow('state is unavailable');
      await expect(store.resolveManagedPiNativePackagePaths()).rejects.toThrow('state is unavailable');
      await expect(store.resolveManagedPiPackageResources()).resolves.toEqual({
        extensions: [], skills: [], promptTemplates: [], packageRoots: [],
      });
      await expect(store.mutatePiPackage({
        action: 'set-enabled',
        source,
        enabled: false,
      })).rejects.toThrow('state is unavailable');
      expect(loggerRuntime.warn).toHaveBeenCalledWith(
        'failed to read Pi extension state',
        { failureCategory: 'state-unavailable' },
      );
    } finally {
      readSpy.mockRestore();
    }
    await expect(fs.readFile(stateFile, 'utf8')).resolves.toBe(persistedState);
  });

  it('fails local projection closed for corrupt Cindy state without overwriting it', async () => {
    const { source } = await createSkillOnlyPackage('npm:corrupt-state-skill-package');
    const stateDir = path.join(runtime.userData, 'pi-package-home');
    const stateFile = path.join(stateDir, 'cindy-package-state.json');
    const corruptState = '{"version":3,"disabledSources":[';
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(stateFile, corruptState);
    const store = await import('../pi-package-store.js');

    await expect(store.listPiPackages()).rejects.toThrow('state is unavailable');
    await expect(store.resolveManagedPiNativePackagePaths()).rejects.toThrow('state is unavailable');
    await expect(store.resolveManagedPiPackageResources({
      snapshotRoot: path.join(runtime.userData, 'corrupt-state-snapshot'),
    })).resolves.toEqual({
      extensions: [], skills: [], promptTemplates: [], packageRoots: [],
    });
    await expect(store.mutatePiPackage({
      action: 'set-enabled',
      source,
      enabled: false,
    })).rejects.toThrow('state is unavailable');
    await expect(fs.readFile(stateFile, 'utf8')).resolves.toBe(corruptState);
  });

  it('does not overwrite a corrupt disable ledger after native remove succeeds', async () => {
    const { source } = await createSkillOnlyPackage('npm:remove-with-corrupt-state');
    const stateDir = path.join(runtime.userData, 'pi-package-home');
    const stateFile = path.join(stateDir, 'cindy-package-state.json');
    const corruptState = '{"version":3,"disabledSources":[';
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(stateFile, corruptState);
    const store = await import('../pi-package-store.js');

    await expect(mutateAuthorized(store, { action: 'remove', source })).resolves.toMatchObject({
      changed: true,
    });
    await expect(fs.readFile(stateFile, 'utf8')).resolves.toBe(corruptState);
  });

  it('keeps a valid disabled Skill package disabled with its state readable', async () => {
    const { source } = await createSkillOnlyPackage('npm:valid-disabled-skill-package');
    const stateDir = path.join(runtime.userData, 'pi-package-home');
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(path.join(stateDir, 'cindy-package-state.json'), JSON.stringify({
      version: 3,
      disabledSources: [source],
      approvedExtensionSources: [],
      approvedExtensionFingerprints: {},
      snapshotUnavailableRoots: {},
    }));
    const store = await import('../pi-package-store.js');

    await expect(store.listPiPackages()).resolves.toMatchObject({
      packages: [{ source, enabled: false }],
    });
    await expect(store.resolveManagedPiPackageResources()).resolves.toEqual({
      extensions: [], skills: [], promptTemplates: [], packageRoots: [],
    });
  });

  it('normalizes a bare registry package name to Pi npm source syntax', async () => {
    const { source } = await createPackage();
    const store = await import('../pi-package-store.js');

    await mutateAuthorized(store, {
      action: 'install',
      source: source.slice(4),
    });
    expect(runtime.spawns.find(({ args }) => args.includes('install'))?.args)
      .toContain(source);
  });

  it('rejects task-relative local paths at the context-free Settings boundary', async () => {
    const store = await import('../pi-package-store.js');

    await expect(
      mutateAuthorized(store, {
        action: 'install',
        source: './extensions/context-mode',
      }),
    ).rejects.toThrow(/working directory/);
    expect(runtime.spawns).toEqual([]);
  });

  it('notifies open settings and command palettes after a successful mutation', async () => {
    const { source } = await createPackage();
    const store = await import('../pi-package-store.js');
    const listener = vi.fn();
    const unsubscribe = store.onPiPackagesChanged(listener);

    await mutateAuthorized(store, { action: 'install', source });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(listener).toHaveBeenCalledWith('local');

    unsubscribe();
    await mutateAuthorized(store, { action: 'update', source });
    expect(listener).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['install', { action: 'install' as const }],
    ['update', { action: 'update' as const }],
    ['remove', { action: 'remove' as const }],
    ['disable', { action: 'set-enabled' as const, enabled: false }],
  ])('publishes the %s runtime fence before starting slow result projection', async (
    _label,
    request,
  ) => {
    const { source } = await createPackage();
    const store = await import('../pi-package-store.js');
    const listener = vi.fn();
    const localRuntimeFence = vi.fn();
    const unsubscribe = store.onPiPackagesChanged(listener);
    let listStartedAfterFence = false;
    runtime.spawnHook = (args) => {
      if (args.includes('list')) listStartedAfterFence = localRuntimeFence.mock.calls.length > 0;
    };
    try {
      await mutateAuthorized(store, { ...request, source }, {
        onRuntimeInvalidationPublished: localRuntimeFence,
      });
      expect(listStartedAfterFence).toBe(true);
      expect(localRuntimeFence).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith('local');
    } finally {
      unsubscribe();
    }
  });

  it('reconciles reinstall enablement before publishing the runtime fence', async () => {
    const { source } = await createSkillOnlyPackage('npm:runtime-fence-reinstall');
    const sibling = 'npm:keep-disabled';
    const stateDir = path.join(runtime.userData, 'pi-package-home');
    const stateFile = path.join(stateDir, 'cindy-package-state.json');
    await fs.mkdir(stateDir, { recursive: true });
    await fs.writeFile(stateFile, JSON.stringify({
      version: 3,
      disabledSources: [source, sibling],
      approvedExtensionSources: [],
      approvedExtensionFingerprints: {},
      snapshotUnavailableRoots: {},
    }));
    const store = await import('../pi-package-store.js');
    let disabledAtFence: string[] | undefined;

    await mutateAuthorized(store, { action: 'install', source }, {
      onRuntimeInvalidationPublished: async () => {
        disabledAtFence = (JSON.parse(await fs.readFile(stateFile, 'utf8')) as {
          disabledSources: string[];
        }).disabledSources;
      },
    });

    expect(disabledAtFence).toEqual([sibling]);
  });

  it.each([
    ['install', 'EACCES', 'access-denied'],
    ['install', 'EIO', 'io-failure'],
    ['update', 'EACCES', 'access-denied'],
    ['update', 'EIO', 'io-failure'],
    ['remove', 'EACCES', 'access-denied'],
    ['remove', 'EIO', 'io-failure'],
  ] as const)('keeps native %s success and local convergence when token publication fails with %s', async (
    action,
    errorCode,
    causeCategory,
  ) => {
    const { source } = await createPackage();
    const store = await import('../pi-package-store.js');
    const tokenDir = path.join(runtime.userData, 'pi-package-home');
    const tokenPaths = new Set([
      path.join(tokenDir, 'cindy-package-runtime-change-token'),
      path.join(tokenDir, 'cindy-package-change-token'),
    ].map((value) => path.resolve(value)));
    const originalRename = fsSync.renameSync.bind(fsSync);
    const renameSpy = vi.spyOn(fsSync, 'renameSync').mockImplementation(((from, to) => {
      if (tokenPaths.has(path.resolve(String(to)))) {
        throw Object.assign(new Error('secret-token at /private/host/path'), { code: errorCode });
      }
      return originalRename(from, to);
    }) as typeof fsSync.renameSync);
    const listener = vi.fn();
    const localRuntimeFence = vi.fn();
    const unsubscribe = store.onPiPackagesChanged(listener);
    try {
      await expect(mutateAuthorized(store, { action, source }, {
        onRuntimeInvalidationPublished: localRuntimeFence,
      })).resolves.toMatchObject({ changed: true });
      expect(runtime.spawns.some(({ args }) => args.includes(action))).toBe(true);
      expect(localRuntimeFence).toHaveBeenCalledTimes(1);
      expect(listener).toHaveBeenCalledWith('local');
      expect(loggerRuntime.warn).toHaveBeenCalledWith(
        'Pi package change token publication failed; local convergence continued',
        expect.objectContaining({
          failureCategory: 'runtime-token-publication-failed',
          causeCategory,
          recoveryAction: 'restart-cindy-to-refresh-packages',
        }),
      );
      const logged = JSON.stringify(loggerRuntime.warn.mock.calls);
      expect(logged).not.toContain('secret-token');
      expect(logged).not.toContain('/private/host/path');
    } finally {
      unsubscribe();
      renameSpy.mockRestore();
    }
  });

  it('uses one shared cross-process lock for every package mutation action', async () => {
    const { source } = await createPackage();
    const store = await import('../pi-package-store.js');
    const tokens: string[] = [];

    await mutateAuthorized(store, { action: 'install', source });
    tokens.push(await fs.readFile(
      path.join(runtime.userData, 'pi-package-home', 'cindy-package-change-token'),
      'utf8',
    ));
    await mutateAuthorized(store, { action: 'update', source });
    tokens.push(await fs.readFile(
      path.join(runtime.userData, 'pi-package-home', 'cindy-package-change-token'),
      'utf8',
    ));
    await store.mutatePiPackage({ action: 'set-enabled', source, enabled: false });
    tokens.push(await fs.readFile(
      path.join(runtime.userData, 'pi-package-home', 'cindy-package-change-token'),
      'utf8',
    ));
    await mutateAuthorized(store, { action: 'remove', source });
    tokens.push(await fs.readFile(
      path.join(runtime.userData, 'pi-package-home', 'cindy-package-change-token'),
      'utf8',
    ));

    expect(lockRuntime.calls).toHaveLength(4);
    expect(new Set(lockRuntime.calls.map((call) => call.lockPath))).toEqual(new Set([
      path.join(runtime.userData, 'pi-package-home.mutation.lock'),
    ]));
    expect(lockRuntime.calls.every((call) => (
      call.label === 'pi-package-mutation' && (call.waitMs ?? 0) > 120_000
    ))).toBe(true);
    expect(new Set(tokens.map((token) => token.trim())).size).toBe(4);
    expect(tokens.every((token) => token.startsWith('runtime:'))).toBe(true);
  });

  it('observes a runtime edge when legacy and view token reads fail independently', async () => {
    const tokenDir = path.join(runtime.userData, 'pi-package-home');
    const runtimeToken = path.join(tokenDir, 'cindy-package-runtime-change-token');
    const legacyToken = path.join(tokenDir, 'cindy-package-change-token');
    const viewToken = path.join(tokenDir, 'cindy-package-view-change-token');
    await fs.mkdir(tokenDir, { recursive: true });
    const originalOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (target, flags, mode) => {
      if ([legacyToken, viewToken].includes(path.resolve(String(target)))) {
        throw Object.assign(new Error('secret-token at /private/host/path'), { code: 'EACCES' });
      }
      return originalOpen(target, flags, mode);
    }) as typeof fs.open);
    const store = await import('../pi-package-store.js');
    const listener = vi.fn();
    const unsubscribe = store.onPiPackagesChanged(listener);
    try {
      await new Promise((resolve) => setTimeout(resolve, 50));
      writePeerToken(runtimeToken, 'runtime:isolated-edge\n');
      await vi.waitFor(() => expect(listener).toHaveBeenCalledWith('external-runtime'), {
        timeout: 2_000,
      });
      const logged = JSON.stringify(loggerRuntime.warn.mock.calls);
      expect(logged).not.toContain('secret-token');
      expect(logged).not.toContain('/private/host/path');
      expect(loggerRuntime.warn).toHaveBeenCalledWith(
        'Pi package change token read failed',
        expect.objectContaining({ failureCategory: 'access-denied' }),
      );
    } finally {
      unsubscribe();
      openSpy.mockRestore();
    }
  });

  it('converges local runtimes when a failed initial runtime-token read recovers after a peer-only edge', async () => {
    const tokenDir = path.join(runtime.userData, 'pi-package-home');
    const runtimeToken = path.join(tokenDir, 'cindy-package-runtime-change-token');
    const legacyToken = path.join(tokenDir, 'cindy-package-change-token');
    const viewToken = path.join(tokenDir, 'cindy-package-view-change-token');
    await fs.mkdir(tokenDir, { recursive: true });
    await Promise.all([
      fs.writeFile(runtimeToken, 'runtime:old\n'),
      fs.writeFile(legacyToken, 'runtime:old\n'),
      fs.writeFile(viewToken, 'view:old\n'),
    ]);

    let runtimeReadBlocked = true;
    let legacyReadBlocked = true;
    const originalOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (target, flags, mode) => {
      const resolvedTarget = path.resolve(String(target));
      if ((runtimeReadBlocked && resolvedTarget === path.resolve(runtimeToken))
        || (legacyReadBlocked && resolvedTarget === path.resolve(legacyToken))) {
        throw Object.assign(new Error('package token temporarily unreadable'), { code: 'EIO' });
      }
      return originalOpen(target, flags, mode);
    }) as typeof fs.open);
    const store = await import('../pi-package-store.js');
    const { invalidateLocalPiPackageRuntimesForObservedChange } = await import(
      '../pi-package-runtime-invalidation.js'
    );
    const originListener = vi.fn();
    const closeSessionIfCurrent = vi.fn(async () => undefined);
    const localPi = { id: 'local-pi', agentKind: 'pi' };
    const maker = {
      advanceLocalPiPackageRuntimeGeneration: vi.fn(),
      listActiveSessions: vi.fn(() => [localPi]),
      getSessionMeta: vi.fn(async () => ({ remoteHostId: null, reviewMode: false })),
      closeSessionIfCurrent,
    };
    const unsubscribe = store.onPiPackagesChanged((origin) => {
      originListener(origin);
      void invalidateLocalPiPackageRuntimesForObservedChange(maker as never, origin);
    });
    try {
      await vi.waitFor(() => {
        expect(loggerRuntime.warn).toHaveBeenCalledWith(
          'Pi package change token read failed',
          expect.objectContaining({ tokenKind: 'runtime', failureCategory: 'io-failure' }),
        );
        expect(loggerRuntime.warn).toHaveBeenCalledWith(
          'Pi package change token read failed',
          expect.objectContaining({ tokenKind: 'legacy', failureCategory: 'io-failure' }),
        );
      });

      // Recover the old legacy baseline while runtime observation stays down.
      legacyReadBlocked = false;
      writePeerToken(legacyToken, 'runtime:old\n');
      // real-wait: observe a full filesystem polling window to reject duplicate or stale runtime events.
      await new Promise((resolve) => setTimeout(resolve, 500));

      // Simulate another Main publishing only the runtime edge while its legacy
      // mirror write fails. The legacy file intentionally stays on the old token.
      writePeerToken(runtimeToken, 'runtime:peer-edge\n');
      // real-wait: observe a full filesystem polling window to reject duplicate or stale runtime events.
      await new Promise((resolve) => setTimeout(resolve, 300));
      runtimeReadBlocked = false;
      writePeerToken(runtimeToken, 'runtime:peer-edge\n');

      await vi.waitFor(() => expect(originListener).toHaveBeenCalledWith('external-runtime'), {
        timeout: 2_000,
      });
      await vi.waitFor(() => expect(closeSessionIfCurrent).toHaveBeenCalledWith(
        localPi,
        'runtime-refresh',
        expect.objectContaining({ afterCurrentTurn: true }),
      ));
      expect(maker.advanceLocalPiPackageRuntimeGeneration).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
      openSpy.mockRestore();
    }
  });

  it('converges a peer-only runtime edge after recovery from a null legacy baseline', async () => {
    const tokenDir = path.join(runtime.userData, 'pi-package-home');
    const runtimeToken = path.join(tokenDir, 'cindy-package-runtime-change-token');
    await fs.mkdir(tokenDir, { recursive: true });

    let runtimeReadBlocked = true;
    const originalOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (target, flags, mode) => {
      if (runtimeReadBlocked && path.resolve(String(target)) === path.resolve(runtimeToken)) {
        throw Object.assign(new Error('runtime token temporarily unreadable'), { code: 'EIO' });
      }
      return originalOpen(target, flags, mode);
    }) as typeof fs.open);
    const store = await import('../pi-package-store.js');
    const { invalidateLocalPiPackageRuntimesForObservedChange } = await import(
      '../pi-package-runtime-invalidation.js'
    );
    const originListener = vi.fn();
    const closeSessionIfCurrent = vi.fn(async () => undefined);
    const localPi = { id: 'local-pi-null-baseline', agentKind: 'pi' };
    const maker = {
      advanceLocalPiPackageRuntimeGeneration: vi.fn(),
      listActiveSessions: vi.fn(() => [localPi]),
      getSessionMeta: vi.fn(async () => ({ remoteHostId: null, reviewMode: false })),
      closeSessionIfCurrent,
    };
    const unsubscribe = store.onPiPackagesChanged((origin) => {
      originListener(origin);
      void invalidateLocalPiPackageRuntimesForObservedChange(maker as never, origin);
    });
    try {
      await vi.waitFor(() => expect(loggerRuntime.warn).toHaveBeenCalledWith(
        'Pi package change token read failed',
        expect.objectContaining({ tokenKind: 'runtime', failureCategory: 'io-failure' }),
      ));

      // Legacy is absent, so its successful read established a valid null
      // recovery baseline before another Main publishes only the runtime edge.
      writePeerToken(runtimeToken, 'runtime:peer-only-after-null\n');
      runtimeReadBlocked = false;
      writePeerToken(runtimeToken, 'runtime:peer-only-after-null\n');

      await vi.waitFor(() => expect(originListener).toHaveBeenCalledWith('external-runtime'), {
        timeout: 2_000,
      });
      await vi.waitFor(() => expect(closeSessionIfCurrent).toHaveBeenCalledWith(
        localPi,
        'runtime-refresh',
        expect.objectContaining({ afterCurrentTurn: true }),
      ));
      // real-wait: observe a full filesystem polling window to reject duplicate or stale runtime events.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(originListener.mock.calls.filter(([origin]) => origin === 'external-runtime')).toHaveLength(1);
      expect(maker.advanceLocalPiPackageRuntimeGeneration).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
      openSpy.mockRestore();
    }
  });

  it('does not invent a runtime edge when recovery has only a view-style legacy baseline', async () => {
    const tokenDir = path.join(runtime.userData, 'pi-package-home');
    const runtimeToken = path.join(tokenDir, 'cindy-package-runtime-change-token');
    await fs.mkdir(tokenDir, { recursive: true });
    await Promise.all([
      fs.writeFile(runtimeToken, 'runtime:already-present\n'),
      fs.writeFile(path.join(tokenDir, 'cindy-package-change-token'), 'view:latest\n'),
      fs.writeFile(path.join(tokenDir, 'cindy-package-view-change-token'), 'view:latest\n'),
    ]);

    let runtimeReadBlocked = true;
    const originalOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (target, flags, mode) => {
      if (runtimeReadBlocked && path.resolve(String(target)) === path.resolve(runtimeToken)) {
        throw Object.assign(new Error('runtime token temporarily unreadable'), { code: 'EIO' });
      }
      return originalOpen(target, flags, mode);
    }) as typeof fs.open);
    const store = await import('../pi-package-store.js');
    const listener = vi.fn();
    const unsubscribe = store.onPiPackagesChanged(listener);
    try {
      await vi.waitFor(() => expect(loggerRuntime.warn).toHaveBeenCalledWith(
        'Pi package change token read failed',
        expect.objectContaining({ tokenKind: 'runtime', failureCategory: 'io-failure' }),
      ));
      runtimeReadBlocked = false;
      writePeerToken(runtimeToken, 'runtime:already-present\n');
      // real-wait: observe a full filesystem polling window to reject duplicate or stale runtime events.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(listener).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
      openSpy.mockRestore();
    }
  });

  it('does not duplicate a legacy runtime edge when the unreadable runtime token recovers old', async () => {
    const tokenDir = path.join(runtime.userData, 'pi-package-home');
    const runtimeToken = path.join(tokenDir, 'cindy-package-runtime-change-token');
    const legacyToken = path.join(tokenDir, 'cindy-package-change-token');
    await fs.mkdir(tokenDir, { recursive: true });
    await Promise.all([
      fs.writeFile(runtimeToken, 'runtime:old\n'),
      fs.writeFile(legacyToken, 'runtime:old\n'),
      fs.writeFile(path.join(tokenDir, 'cindy-package-view-change-token'), 'view:old\n'),
    ]);

    let runtimeReadBlocked = true;
    const originalOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (target, flags, mode) => {
      if (runtimeReadBlocked && path.resolve(String(target)) === path.resolve(runtimeToken)) {
        throw Object.assign(new Error('runtime token temporarily unreadable'), { code: 'EIO' });
      }
      return originalOpen(target, flags, mode);
    }) as typeof fs.open);
    const store = await import('../pi-package-store.js');
    const listener = vi.fn();
    const unsubscribe = store.onPiPackagesChanged(listener);
    try {
      await vi.waitFor(() => expect(loggerRuntime.warn).toHaveBeenCalledWith(
        'Pi package change token read failed',
        expect.objectContaining({ tokenKind: 'runtime', failureCategory: 'io-failure' }),
      ));
      writePeerToken(legacyToken, 'runtime:legacy-edge\n');
      await vi.waitFor(() => expect(listener).toHaveBeenCalledWith('external-runtime'), {
        timeout: 2_000,
      });
      expect(listener.mock.calls.filter(([origin]) => origin === 'external-runtime')).toHaveLength(1);

      runtimeReadBlocked = false;
      writePeerToken(runtimeToken, 'runtime:old\n');
      // real-wait: observe a full filesystem polling window to reject duplicate or stale runtime events.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(listener.mock.calls.filter(([origin]) => origin === 'external-runtime')).toHaveLength(1);
    } finally {
      unsubscribe();
      openSpy.mockRestore();
    }
  });

  it('does not use an already-notified legacy edge as the runtime recovery baseline', async () => {
    const tokenDir = path.join(runtime.userData, 'pi-package-home');
    const runtimeToken = path.join(tokenDir, 'cindy-package-runtime-change-token');
    const legacyToken = path.join(tokenDir, 'cindy-package-change-token');
    await fs.mkdir(tokenDir, { recursive: true });
    await Promise.all([
      fs.writeFile(runtimeToken, 'runtime:old\n'),
      fs.writeFile(legacyToken, 'view:old\n'),
      fs.writeFile(path.join(tokenDir, 'cindy-package-view-change-token'), 'view:old\n'),
    ]);

    let runtimeReadBlocked = true;
    const originalOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (target, flags, mode) => {
      if (runtimeReadBlocked && path.resolve(String(target)) === path.resolve(runtimeToken)) {
        throw Object.assign(new Error('runtime token temporarily unreadable'), { code: 'EIO' });
      }
      return originalOpen(target, flags, mode);
    }) as typeof fs.open);
    const store = await import('../pi-package-store.js');
    const listener = vi.fn();
    const unsubscribe = store.onPiPackagesChanged(listener);
    try {
      await vi.waitFor(() => expect(loggerRuntime.warn).toHaveBeenCalledWith(
        'Pi package change token read failed',
        expect.objectContaining({ tokenKind: 'runtime', failureCategory: 'io-failure' }),
      ));
      writePeerToken(legacyToken, 'runtime:legacy-edge\n');
      await vi.waitFor(() => expect(listener).toHaveBeenCalledWith('external-runtime'), {
        timeout: 2_000,
      });
      expect(listener.mock.calls.filter(([origin]) => origin === 'external-runtime')).toHaveLength(1);
      // Keep runtime observation down for another poll. The already-notified
      // legacy edge must not become a new recovery comparison baseline.
      // real-wait: observe a full filesystem polling window to reject duplicate or stale runtime events.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(listener.mock.calls.filter(([origin]) => origin === 'external-runtime')).toHaveLength(1);

      runtimeReadBlocked = false;
      writePeerToken(runtimeToken, 'runtime:old\n');
      // real-wait: observe a full filesystem polling window to reject duplicate or stale runtime events.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(listener.mock.calls.filter(([origin]) => origin === 'external-runtime')).toHaveLength(1);
    } finally {
      unsubscribe();
      openSpy.mockRestore();
    }
  });

  it('discards an observer batch that predates a local runtime-token publication', async () => {
    const tokenDir = path.join(runtime.userData, 'pi-package-home');
    const runtimeToken = path.join(tokenDir, 'cindy-package-runtime-change-token');
    await fs.mkdir(tokenDir, { recursive: true });
    await Promise.all([
      fs.writeFile(runtimeToken, 'runtime:old\n'),
      fs.writeFile(path.join(tokenDir, 'cindy-package-change-token'), 'runtime:old\n'),
      fs.writeFile(path.join(tokenDir, 'cindy-package-view-change-token'), 'view:old\n'),
    ]);

    let releaseRuntimeRead!: () => void;
    const runtimeReadGate = new Promise<void>((resolve) => { releaseRuntimeRead = resolve; });
    const originalOpen = fs.open.bind(fs);
    let delayedRuntimeRead = false;
    const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (target, flags, mode) => {
      if (!delayedRuntimeRead && path.resolve(String(target)) === path.resolve(runtimeToken)) {
        delayedRuntimeRead = true;
        const handle = await originalOpen(target, flags, mode);
        return {
          stat: async () => {
            await runtimeReadGate;
            return handle.stat();
          },
          readFile: (...args: Parameters<typeof handle.readFile>) => handle.readFile(...args),
          close: () => handle.close(),
        } as Awaited<ReturnType<typeof fs.open>>;
      }
      return originalOpen(target, flags, mode);
    }) as typeof fs.open);
    const store = await import('../pi-package-store.js');
    const listener = vi.fn();
    const unsubscribe = store.onPiPackagesChanged(listener);
    try {
      await vi.waitFor(() => expect(delayedRuntimeRead).toBe(true));
      await mutateAuthorized(store, { action: 'install', source: 'npm:local-publication' });
      releaseRuntimeRead();
      // real-wait: observe a full filesystem polling window to reject duplicate or stale runtime events.
      await new Promise((resolve) => setTimeout(resolve, 500));

      expect(listener).toHaveBeenCalledWith('local');
      expect(listener).not.toHaveBeenCalledWith('external-runtime');
    } finally {
      releaseRuntimeRead();
      unsubscribe();
      openSpy.mockRestore();
    }
  });

  it('converges exactly once when a peer edge lands before the first observation completes', async () => {
    const tokenDir = path.join(runtime.userData, 'pi-package-home');
    const runtimeTokenPath = path.join(tokenDir, 'cindy-package-runtime-change-token');
    const legacyTokenPath = path.join(tokenDir, 'cindy-package-change-token');
    await fs.mkdir(tokenDir, { recursive: true });
    const oldToken = `runtime:${Date.now() - 1_000}-111-old`;
    await Promise.all([
      fs.writeFile(runtimeTokenPath, `${oldToken}\n`),
      fs.writeFile(legacyTokenPath, `${oldToken}\n`),
      fs.writeFile(path.join(tokenDir, 'cindy-package-view-change-token'), 'view:old\n'),
    ]);

    let releaseInitialReads!: () => void;
    const initialReadGate = new Promise<void>((resolve) => { releaseInitialReads = resolve; });
    const delayedPaths = new Set<string>();
    const originalOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (target, flags, mode) => {
      const resolvedTarget = path.resolve(String(target));
      if ([runtimeTokenPath, legacyTokenPath].map((value) => path.resolve(value)).includes(resolvedTarget)
        && !delayedPaths.has(resolvedTarget)) {
        delayedPaths.add(resolvedTarget);
        await initialReadGate;
      }
      return originalOpen(target, flags, mode);
    }) as typeof fs.open);
    const store = await import('../pi-package-store.js');
    const { invalidateLocalPiPackageRuntimesForObservedChange } = await import(
      '../pi-package-runtime-invalidation.js'
    );
    const originListener = vi.fn();
    const closeSessionIfCurrent = vi.fn(async () => undefined);
    const localPi = { id: 'first-observation-local', agentKind: 'pi' };
    const remotePi = { id: 'first-observation-remote', agentKind: 'pi' };
    const reviewPi = { id: 'first-observation-review', agentKind: 'pi' };
    const nonPi = { id: 'first-observation-claude', agentKind: 'claude' };
    const maker = {
      advanceLocalPiPackageRuntimeGeneration: vi.fn(),
      listActiveSessions: vi.fn(() => [localPi, remotePi, reviewPi, nonPi]),
      getSessionMeta: vi.fn(async (sessionId: string) => ({
        remoteHostId: sessionId === remotePi.id ? 'remote-host' : null,
        reviewMode: sessionId === reviewPi.id,
      })),
      closeSessionIfCurrent,
    };
    const unsubscribe = store.onPiPackagesChanged((origin) => {
      originListener(origin);
      void invalidateLocalPiPackageRuntimesForObservedChange(maker as never, origin);
    });
    try {
      await vi.waitFor(() => expect(delayedPaths.size).toBe(2));
      const peerToken = `runtime:${Date.now()}-222-peer`;
      writePeerToken(runtimeTokenPath, `${peerToken}\n`);
      writePeerToken(legacyTokenPath, `${peerToken}\n`);
      releaseInitialReads();

      await vi.waitFor(() => expect(closeSessionIfCurrent).toHaveBeenCalledWith(
        localPi,
        'runtime-refresh',
        expect.objectContaining({ afterCurrentTurn: true }),
      ), { timeout: 2_000 });
      // real-wait: observe a full filesystem polling window to reject duplicate or stale runtime events.
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(originListener.mock.calls.filter(([origin]) => origin === 'external-runtime')).toHaveLength(1);
      expect(maker.advanceLocalPiPackageRuntimeGeneration).toHaveBeenCalledOnce();
      expect(closeSessionIfCurrent).toHaveBeenCalledTimes(1);
      expect(closeSessionIfCurrent).not.toHaveBeenCalledWith(
        remotePi,
        'runtime-refresh',
        expect.anything(),
      );
      expect(closeSessionIfCurrent).not.toHaveBeenCalledWith(
        reviewPi,
        'runtime-refresh',
        expect.anything(),
      );
    } finally {
      releaseInitialReads();
      unsubscribe();
      openSpy.mockRestore();
    }
  });

  it('uses the first successful runtime-token read as a cold-start baseline', async () => {
    const tokenDir = path.join(runtime.userData, 'pi-package-home');
    await fs.mkdir(tokenDir, { recursive: true });
    const coldToken = `runtime:${Date.now() - 1_000}-111-cold`;
    await Promise.all([
      fs.writeFile(path.join(tokenDir, 'cindy-package-runtime-change-token'), `${coldToken}\n`),
      fs.writeFile(path.join(tokenDir, 'cindy-package-change-token'), `${coldToken}\n`),
      fs.writeFile(path.join(tokenDir, 'cindy-package-view-change-token'), 'view:cold\n'),
    ]);
    const store = await import('../pi-package-store.js');
    const listener = vi.fn();
    const unsubscribe = store.onPiPackagesChanged(listener);
    try {
      // real-wait: observe a full filesystem polling window to reject duplicate or stale runtime events.
      await new Promise((resolve) => setTimeout(resolve, 500));
      expect(listener).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }
  });

  it.each([
    ['runtime', 'cindy-package-runtime-change-token', 'runtime:next', 'external-runtime'],
    ['legacy', 'cindy-package-change-token', 'runtime:legacy-next', 'external-runtime'],
    ['view', 'cindy-package-view-change-token', 'view:next', 'external'],
  ] as const)('observes an independent %s token change', async (
    _kind,
    filename,
    nextToken,
    expectedOrigin,
  ) => {
    const tokenDir = path.join(runtime.userData, 'pi-package-home');
    await fs.mkdir(tokenDir, { recursive: true });
    await Promise.all([
      fs.writeFile(path.join(tokenDir, 'cindy-package-runtime-change-token'), 'runtime:base\n'),
      fs.writeFile(path.join(tokenDir, 'cindy-package-change-token'), 'runtime:base\n'),
      fs.writeFile(path.join(tokenDir, 'cindy-package-view-change-token'), 'view:base\n'),
    ]);
    const store = await import('../pi-package-store.js');
    const listener = vi.fn();
    const tokenPaths = new Set([
      'cindy-package-runtime-change-token',
      'cindy-package-change-token',
      'cindy-package-view-change-token',
    ].map((name) => path.resolve(tokenDir, name)));
    const initialReadsClosed = new Set<string>();
    const originalOpen = fs.open.bind(fs);
    const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (target, flags, mode) => {
      const tokenPath = path.resolve(String(target));
      if (!tokenPaths.delete(tokenPath)) return originalOpen(target, flags, mode);
      // Exercise slow initial I/O: a 50 ms sleep must not stand in for readiness.
      // real-wait: inject slow initial filesystem I/O before the observer establishes its baseline.
      await new Promise((resolve) => setTimeout(resolve, 100));
      const handle = await originalOpen(target, flags, mode);
      return {
        stat: () => handle.stat(),
        readFile: (...args: Parameters<typeof handle.readFile>) => handle.readFile(...args),
        close: async () => {
          await handle.close();
          initialReadsClosed.add(tokenPath);
        },
      } as Awaited<ReturnType<typeof fs.open>>;
    }) as typeof fs.open);
    const unsubscribe = store.onPiPackagesChanged(listener);
    try {
      // All three baseline values must be captured before publishing the peer edge.
      await vi.waitFor(() => expect(initialReadsClosed.size).toBe(3));
      expect(listener).not.toHaveBeenCalled();
      await fs.writeFile(path.join(tokenDir, filename), `${nextToken}\n`);
      await vi.waitFor(() => expect(listener).toHaveBeenCalledWith(expectedOrigin), {
        timeout: 2_000,
      });
    } finally {
      unsubscribe();
      openSpy.mockRestore();
    }
  });

  it('propagates package and approval changes to another shared-userData instance', async () => {
    const { root, source } = await createPackage();
    const firstStore = await import('../pi-package-store.js');
    await mutateAuthorized(firstStore, {
      action: 'set-enabled',
      source,
      enabled: true,
    });
    const listener = vi.fn();
    const unsubscribe = firstStore.onPiPackagesChanged(listener);
    await new Promise((resolve) => setTimeout(resolve, 50));

    // reset-modules: a second Main instance shares userData and learns changes only through change tokens.
    vi.resetModules();
    const secondStore = await import('../pi-package-store.js');
    await fs.writeFile(
      path.join(root, 'extensions', 'index.ts'),
      'export default function replacedByOtherInstance() {}',
    );
    await mutateAuthorized(secondStore, { action: 'update', source });

    await vi.waitFor(() => expect(listener).toHaveBeenCalledWith('external-runtime'), {
      timeout: 2_000,
    });
    await expect(firstStore.listPiPackages()).resolves.toMatchObject({
      packages: [{ source, enabled: true }],
    });
    unsubscribe();
  });

  it('does not let an immediate view publication overwrite a peer runtime invalidation', async () => {
    const { source } = await createPackage();
    // Keep this race on the directory-watch path. A missing package home is
    // only observed by the 2 s fallback poll, which would equal the wait below.
    await fs.mkdir(path.join(runtime.userData, 'pi-package-home'), { recursive: true });
    const firstStore = await import('../pi-package-store.js');
    const listener = vi.fn();
    const unsubscribe = firstStore.onPiPackagesChanged(listener);
    await new Promise((resolve) => setTimeout(resolve, 50));

    // reset-modules: a second Main instance shares userData and learns changes only through change tokens.
    vi.resetModules();
    const secondStore = await import('../pi-package-store.js');
    try {
      await mutateAuthorized(secondStore, { action: 'update', source });
      await secondStore.resolveManagedPiPackageResources({
        snapshotRoot: path.join(runtime.userData, 'view-after-runtime-snapshot'),
        snapshotLimits: {
          // Deterministic limits publish a durable advisory view. Duration
          // failures remain transient and intentionally do not publish one.
          maxEntries: 1,
          maxBytes: 1024 * 1024,
          maxDurationMs: 10_000,
        },
      });

      await vi.waitFor(() => expect(listener).toHaveBeenCalledWith('external-runtime'), {
        timeout: 2_000,
      });
      await expect(fs.readFile(
        path.join(runtime.userData, 'pi-package-home', 'cindy-package-runtime-change-token'),
        'utf8',
      )).resolves.toMatch(/^runtime:/);
      await expect(fs.readFile(
        path.join(runtime.userData, 'pi-package-home', 'cindy-package-change-token'),
        'utf8',
      )).resolves.toMatch(/^runtime:/);
      await expect(fs.readFile(
        path.join(runtime.userData, 'pi-package-home', 'cindy-package-view-change-token'),
        'utf8',
      )).resolves.toMatch(/^view:/);
    } finally {
      unsubscribe();
    }
  });

  // CI #6656 / job 129924709772: a queued token event from the old directory
  // can observe the first new token before the 2 s fallback poll reattaches.
  // The real-OS case below cannot force that event ordering. Unit: keep real
  // token files and the public subscription, control only fs.watch callbacks.
  it('reattaches on a queued token event from a replaced directory before notifying peers', async () => {
    const callbacks: Array<(event: 'rename', name: string) => void> = [];
    const watchSpy = vi.spyOn(fsSync, 'watch').mockImplementation(((...args: unknown[]) => {
      callbacks.push(args[2] as (event: 'rename', name: string) => void);
      const watcher = { close: vi.fn(), on: vi.fn().mockReturnThis() };
      return watcher as unknown as ReturnType<typeof fsSync.watch>;
    }) as typeof fsSync.watch);
    syncBuiltinESMExports();
    let unsubscribe: (() => void) | undefined;
    try {
      const home = path.join(runtime.userData, 'pi-package-home');
      await fs.mkdir(home, { recursive: true });
      const store = await import('../pi-package-store.js');
      const listener = vi.fn();
      unsubscribe = store.onPiPackagesChanged(listener);
      const tokenName = 'cindy-package-runtime-change-token';
      const publish = (tag: string) => writePeerToken(path.join(home, tokenName), `runtime:${Date.now()}-${tag}\n`);
      publish('before');
      callbacks[0]!('rename', tokenName);
      await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1));
      await fs.rm(home, { recursive: true, force: true });
      await fs.mkdir(home, { recursive: true });
      publish('after');
      // This is the old handle's queued token event, not a directory-name event.
      callbacks[0]!('rename', tokenName);
      await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2));
      expect(watchSpy).toHaveBeenCalledTimes(2);
      publish('next');
      callbacks[1]!('rename', tokenName);
      await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(3), { timeout: 1_000 });
    } finally {
      unsubscribe?.();
      watchSpy.mockRestore();
      syncBuiltinESMExports();
    }
  });

  it('reattaches the directory watcher after the package home is replaced', async () => {
    // Replacing the watched directory leaves a handle bound to the old one on
    // some platforms without an 'error' event. The fallback poll must replace it,
    // otherwise every later peer change waits for the 2 s poll.
    const home = path.join(runtime.userData, 'pi-package-home');
    await fs.mkdir(home, { recursive: true });
    const store = await import('../pi-package-store.js');
    const listener = vi.fn();
    const unsubscribe = store.onPiPackagesChanged(listener);
    await new Promise((resolve) => setTimeout(resolve, 50));
    const publishPeerRuntimeToken = (tag: string) => {
      writePeerToken(path.join(home, 'cindy-package-runtime-change-token'), `runtime:${Date.now()}-${tag}\n`);
    };
    const waitForNotifications = (count: number, timeout: number) =>
      vi.waitFor(() => expect(listener.mock.calls.length).toBeGreaterThanOrEqual(count), { timeout, interval: 10 });
    try {
      publishPeerRuntimeToken('before-replace');
      await waitForNotifications(1, 1_500);

      // On a loaded runner, token reads started by the old handle's events can
      // finish after the directory is recreated and the next token is written,
      // while the reattach attempt already failed on the missing directory.
      // Hold those reads back so that ordering happens on every run.
      const open = fs.open.bind(fs);
      const slowTokenReads = vi.spyOn(fs, 'open').mockImplementation(async (...args: Parameters<typeof fs.open>) => {
        if (String(args[0]).includes('change-token')) await new Promise((resolve) => setTimeout(resolve, 40));
        return open(...args);
      });
      try {
        await fs.rm(home, { recursive: true, force: true });
        await fs.mkdir(home, { recursive: true });
        // The first edge may arrive through events still queued on the old handle
        // or through the fallback poll, depending on the platform.
        publishPeerRuntimeToken('first-after-replace');
      } finally {
        slowTokenReads.mockRestore();
      }
      await waitForNotifications(2, 5_000);

      // The watcher is reattached, so the next edge must not wait for the poll.
      publishPeerRuntimeToken('second-after-replace');
      await waitForNotifications(3, 1_000);
    } finally {
      unsubscribe();
    }
  });

  it('fails closed before touching the package tree when the shared lock is unavailable', async () => {
    const { source } = await createPackage();
    const store = await import('../pi-package-store.js');
    lockRuntime.nextStatus = { held: false, reason: 'busy' };

    await expect(store.mutatePiPackage({ action: 'set-enabled', source, enabled: false }))
      .rejects.toThrow(/busy or unavailable/);
    expect(runtime.spawns).toEqual([]);
    await expect(fs.stat(path.join(runtime.userData, 'pi-package-home', 'cindy-package-state.json')))
      .rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('serializes independent Main module instances without losing state updates', async () => {
    const first = await createPackage({ source: 'npm:first-extension' });
    const second = await createPackage({ source: 'npm:second-extension' });
    runtime.listOutput = [
      'User packages:',
      `  ${first.source}`,
      `    ${first.root}`,
      `  ${second.source}`,
      `    ${second.root}`,
      '',
    ].join('\n');
    const firstStore = await import('../pi-package-store.js');
    // reset-modules: two independent Main instances must serialize through the shared lock.
    vi.resetModules();
    const secondStore = await import('../pi-package-store.js');

    await Promise.all([
      firstStore.mutatePiPackage({ action: 'set-enabled', source: first.source, enabled: false }),
      secondStore.mutatePiPackage({ action: 'set-enabled', source: second.source, enabled: false }),
    ]);

    const state = JSON.parse(await fs.readFile(
      path.join(runtime.userData, 'pi-package-home', 'cindy-package-state.json'),
      'utf8',
    )) as { disabledSources: string[] };
    expect(state.disabledSources).toEqual([first.source, second.source]);
    expect(lockRuntime.calls).toHaveLength(2);
    expect(lockRuntime.maxActive).toBe(1);
  });

  it('rejects a stale enable after external native removal without writing ghost state', async () => {
    const { source } = await createPackage();
    const installedList = runtime.listOutput;
    const firstStore = await import('../pi-package-store.js');
    const { issuePiPackageMutationGrant } = await import('../pi-package-mutation-grant.js');
    const staleEnableRequest = { action: 'set-enabled', source, enabled: true } as const;
    const staleEnableGrant = issuePiPackageMutationGrant(staleEnableRequest);
    await expect(firstStore.listPiPackages()).resolves.toMatchObject({
      packages: [{ source }],
    });

    // reset-modules: a second Main instance must not share the first instance's inspection cache.
    vi.resetModules();
    const secondStore = await import('../pi-package-store.js');
    runtime.listOutcomes = [
      { stdout: installedList, exitCode: 0 },
      { stdout: '', exitCode: 0 },
    ];
    await mutateAuthorized(secondStore, { action: 'remove', source });
    runtime.listOutput = '';

    const listener = vi.fn();
    const runtimeFence = vi.fn();
    const unsubscribe = firstStore.onPiPackagesChanged(listener);
    try {
      const failure = await firstStore.mutatePiPackage(
        staleEnableRequest,
        staleEnableGrant,
        { onRuntimeInvalidationPublished: runtimeFence },
      )
        .catch((error: unknown) => error);
      expect(failure).toMatchObject({ name: 'PiPackageStateUnavailableError' });
      expect(String(failure)).not.toContain(source);
      expect(firstStore.piPackageMutationMayHaveChangedState(failure)).toBe(false);
      expect(listener).not.toHaveBeenCalled();
      expect(runtimeFence).not.toHaveBeenCalled();
    } finally {
      unsubscribe();
    }

    const state = JSON.parse(await fs.readFile(
      path.join(runtime.userData, 'pi-package-home', 'cindy-package-state.json'),
      'utf8',
    )) as { disabledSources: string[] };
    expect(state.disabledSources).not.toContain(source);
  });

  it('re-inspects approval state under the shared lock before staging a session snapshot', async () => {
    const { root, source } = await createPackage();
    const firstStore = await import('../pi-package-store.js');
    await mutateAuthorized(firstStore, { action: 'install', source });
    const canonicalRoot = await fs.realpath(root);
    await expect(firstStore.resolveManagedPiPackageResources()).resolves.toMatchObject({
      extensions: [path.join(canonicalRoot, 'extensions', 'index.ts')],
    });

    // reset-modules: a second Main instance changes approvals behind the first instance's cache.
    vi.resetModules();
    const secondStore = await import('../pi-package-store.js');
    await fs.writeFile(
      path.join(root, 'extensions', 'index.ts'),
      'export default function replacedAfterApproval() {}',
    );
    await mutateAuthorized(secondStore, { action: 'update', source });

    const snapshotRoot = path.join(runtime.userData, 'cross-process-session', 'managed-packages');
    const snapshotExtension = path.join(snapshotRoot, '0', 'extensions', 'index.ts');
    await expect(firstStore.resolveManagedPiPackageResources({ snapshotRoot })).resolves.toMatchObject({
      extensions: [snapshotExtension],
      packageRoots: [path.join(snapshotRoot, '0')],
    });
    await expect(fs.readFile(snapshotExtension, 'utf8')).resolves.toContain('replacedAfterApproval');
    await expect(firstStore.listPiPackages()).resolves.toMatchObject({
      packages: [{ source, enabled: true }],
    });
  });

  it('preserves approval after an unchanged failed install', async () => {
    const { source } = await createPackage();
    const store = await import('../pi-package-store.js');
    await mutateAuthorized(store, {
      action: 'set-enabled',
      source,
      enabled: true,
    });

    runtime.listOutcomes = [{ stdout: runtime.listOutput, exitCode: 0 }];
    runtime.exitCode = 1;
    runtime.stderr = 'install failed';
    await expect(mutateAuthorized(store, { action: 'install', source })).rejects.toThrow(
      /install failed/,
    );

    runtime.exitCode = 0;
    runtime.stderr = '';
    await expect(store.listPiPackages()).resolves.toMatchObject({
      packages: [{ source, enabled: true }],
    });
  });

  it('preserves approval after an unchanged failed update and rejects later byte changes', async () => {
    const { root, source } = await createPackage();
    const store = await import('../pi-package-store.js');
    await mutateAuthorized(store, {
      action: 'set-enabled',
      source,
      enabled: true,
    });
    const listener = vi.fn();
    const unsubscribe = store.onPiPackagesChanged(listener);

    runtime.listOutcomes = [{ stdout: runtime.listOutput, exitCode: 0 }];
    runtime.exitCode = 1;
    runtime.stderr = 'update failed';
    await expect(mutateAuthorized(store, { action: 'update', source })).rejects.toThrow(
      /update failed/,
    );
    expect(listener).toHaveBeenCalledTimes(1);

    runtime.exitCode = 0;
    runtime.stderr = '';
    await expect(store.listPiPackages()).resolves.toMatchObject({
      packages: [{ source, enabled: true }],
    });

    await fs.writeFile(
      path.join(root, 'extensions', 'index.ts'),
      'export default function changedAfterFailedUpdate() {}',
    );
    await expect(store.resolveManagedPiPackageResources({
      snapshotRoot: path.join(runtime.userData, 'failed-update-changed-snapshot'),
    })).resolves.toEqual({
      extensions: [],
      skills: [],
      promptTemplates: [],
      packageRoots: [],
    });
    await expect(store.listPiPackages()).resolves.toMatchObject({
      packages: [{ source, enabled: true }],
    });
    unsubscribe();
  });

  it('keeps native install success explicit when the fresh roster is unavailable', async () => {
    const { source } = await createSkillOnlyPackage('npm:native-success-projection-unavailable');
    runtime.listOutcomes = Array.from({ length: 4 }, () => ({
      stderr: 'private projection failure',
      exitCode: 1,
    }));
    const store = await import('../pi-package-store.js');

    await expect(mutateAuthorized(store, { action: 'install', source })).resolves.toMatchObject({
      changed: true,
      available: false,
      projectionUnavailable: true,
      affectedPackage: { source, enabled: true },
    });
    expect(runtime.spawns.find(({ args }) => args.includes('install'))?.args).toContain(source);
    const logs = JSON.stringify(loggerRuntime.warn.mock.calls);
    expect(logs).toContain('projection-unavailable');
    expect(logs).not.toContain('private projection failure');
  });

  it('persists an explicit disable and converges runtimes without a fresh roster read', async () => {
    const { source } = await createPackage();
    const store = await import('../pi-package-store.js');
    const runtimeFence = vi.fn();
    runtime.listOutcomes = [{ stderr: 'list unavailable during disable', exitCode: 1 }];

    const receipt = await mutateAuthorized(store, {
      action: 'set-enabled',
      source,
      enabled: false,
    }, { onRuntimeInvalidationPublished: runtimeFence });

    expect(receipt).toMatchObject({
      changed: true,
      available: false,
      projectionUnavailable: true,
    });
    expect(runtimeFence).toHaveBeenCalledOnce();
    expect(runtime.spawns.filter(({ args }) => args.includes('list'))).toHaveLength(1);
    const state = JSON.parse(await fs.readFile(
      path.join(runtime.userData, 'pi-package-home', 'cindy-package-state.json'),
      'utf8',
    )) as { disabledSources: string[] };
    expect(state.disabledSources).toEqual([source]);
  });

  it('durably disables a secret-bearing opaque row when the native roster is unavailable', async () => {
    const secretSource = 'https://user:credential-secret@example.com/pkg.git?token=query-secret#fragment-secret';
    await createPackage({ source: secretSource });
    const store = await import('../pi-package-store.js');
    const listed = await store.listPiPackages();
    const row = listed.packages[0]!;
    expect(row.source).toBe('https://example.com/pkg.git');
    expect(row.mutationTarget).toMatch(/^cindy-pi-package:[a-f0-9]{64}$/);

    runtime.spawns = [];
    runtime.listOutcomes = [{ stderr: 'list unavailable during opaque disable', exitCode: 1 }];
    const runtimeFence = vi.fn();
    const receipt = await mutateAuthorized(store, {
      action: 'set-enabled',
      source: row.source,
      mutationTarget: row.mutationTarget,
      enabled: false,
    }, { onRuntimeInvalidationPublished: runtimeFence });

    expect(receipt).toMatchObject({
      changed: true,
      available: false,
      projectionUnavailable: true,
    });
    expect(runtimeFence).toHaveBeenCalledOnce();
    expect(runtime.spawns.filter(({ args }) => args.includes('list'))).toHaveLength(1);
    const stateFile = path.join(runtime.userData, 'pi-package-home', 'cindy-package-state.json');
    const stateText = await fs.readFile(stateFile, 'utf8');
    expect(JSON.parse(stateText)).toMatchObject({ disabledSources: [row.mutationTarget] });
    expect(stateText).not.toContain('credential-secret');
    expect(stateText).not.toContain('query-secret');
    expect(stateText).not.toContain('fragment-secret');
    runtime.listOutcomes = [{ stdout: runtime.listOutput, exitCode: 0 }];
    await expect(store.resolveManagedPiNativePackagePaths()).resolves.toEqual([]);

    runtime.listOutcomes = [{ stderr: 'list unavailable during opaque enable', exitCode: 1 }];
    const enableFence = vi.fn();
    await expect(mutateAuthorized(store, {
      action: 'set-enabled',
      source: row.source,
      mutationTarget: row.mutationTarget,
      enabled: true,
    }, { onRuntimeInvalidationPublished: enableFence })).rejects.toThrow('state is unavailable');
    expect(enableFence).not.toHaveBeenCalled();
    expect(await fs.readFile(stateFile, 'utf8')).toBe(stateText);

    runtime.listOutcomes = Array.from({ length: 2 }, () => ({
      stdout: runtime.listOutput,
      exitCode: 0,
    }));
    await expect(mutateAuthorized(store, {
      action: 'set-enabled',
      source: row.source,
      mutationTarget: row.mutationTarget,
      enabled: true,
    })).resolves.toMatchObject({ affectedPackage: { enabled: true } });
    expect(JSON.parse(await fs.readFile(stateFile, 'utf8'))).toMatchObject({ disabledSources: [] });
  });

  it('still requires a fresh native roster before enabling a source without an opaque target', async () => {
    const { source } = await createPackage();
    const store = await import('../pi-package-store.js');
    await mutateAuthorized(store, { action: 'set-enabled', source, enabled: false });
    const stateFile = path.join(runtime.userData, 'pi-package-home', 'cindy-package-state.json');
    runtime.listOutcomes = [{ stderr: 'list unavailable during enable', exitCode: 1 }];
    const runtimeFence = vi.fn();

    await expect(mutateAuthorized(store, {
      action: 'set-enabled',
      source,
      enabled: true,
    }, { onRuntimeInvalidationPublished: runtimeFence })).rejects.toThrow('state is unavailable');
    expect(runtimeFence).not.toHaveBeenCalled();
    const state = JSON.parse(await fs.readFile(stateFile, 'utf8')) as { disabledSources: string[] };
    expect(state.disabledSources).toEqual([source]);
  });

  it('refreshes open settings when set-enabled persists but the follow-up list fails', async () => {
    const { source } = await createPackage();
    const store = await import('../pi-package-store.js');
    const listener = vi.fn();
    const unsubscribe = store.onPiPackagesChanged(listener);
    runtime.listOutcomes = [
      { stdout: runtime.listOutput, exitCode: 0 },
      { stderr: 'list failed after state write', exitCode: 1 },
    ];

    const receipt = await mutateAuthorized(store, {
      action: 'set-enabled',
      source,
      enabled: true,
    });
    expect(receipt).toMatchObject({
      changed: true,
      available: false,
      packages: [],
      projectionUnavailable: true,
    });
    expect(listener).toHaveBeenCalledTimes(1);
    expect(loggerRuntime.warn).toHaveBeenCalledWith(
      'Pi package mutation succeeded; Cindy list projection unavailable',
      { action: 'set-enabled', failureCategory: 'projection-unavailable' },
    );

    const state = JSON.parse(await fs.readFile(
      path.join(runtime.userData, 'pi-package-home', 'cindy-package-state.json'),
      'utf8',
    )) as {
      disabledSources: string[];
      approvedExtensionSources: string[];
      approvedExtensionFingerprints: Record<string, string>;
    };
    expect(state.disabledSources).toEqual([]);
    expect(state.approvedExtensionSources).toEqual([source]);
    expect(state.approvedExtensionFingerprints[source]).toMatch(/^[a-f0-9]{64}$/);
    await expect(store.listPiPackages()).resolves.toMatchObject({
      packages: [{ source, enabled: true }],
    });
    unsubscribe();
  });

  it('passes Pi’s stored local source syntax back to native update and remove', async () => {
    const { root } = await createPackage();
    const normalizedSource = path.relative(
      path.join(runtime.userData, 'pi-package-home'),
      root,
    );
    runtime.listOutput = `User packages:\n  ${normalizedSource}\n    ${root}\n`;
    const store = await import('../pi-package-store.js');

    await mutateAuthorized(store, {
      action: 'set-enabled',
      source: normalizedSource,
      enabled: true,
    });
    const reinstalled = await mutateAuthorized(store, {
      action: 'install',
      source: root,
    });

    expect(reinstalled.affectedPackage).toMatchObject({
      source: normalizedSource,
      enabled: true,
    });
    expect(reinstalled.affectedPackage?.requiresExtensionApproval).toBeUndefined();

    await mutateAuthorized(store, { action: 'update', source: normalizedSource });
    await mutateAuthorized(store, { action: 'remove', source: normalizedSource });
    expect(runtime.spawns.find(({ args }) => args.includes('update'))?.args)
      .toContain(normalizedSource);
    expect(runtime.spawns.find(({ args }) => args.includes('remove'))?.args)
      .toContain(normalizedSource);
  });

  it('passes Pi-supported credentialed URL syntax through while redacting receipts', async () => {
    const store = await import('../pi-package-store.js');
    const source = 'https://user:secret@example.com/acme/package.git';
    await expect(mutateAuthorized(store, {
      action: 'install',
      source,
    })).resolves.toMatchObject({
      affectedPackage: {
        source: 'https://example.com/acme/package.git',
        enabled: true,
      },
    });
    expect(runtime.spawns.find(({ args }) => args.includes('install'))?.args).toContain(source);
  });

  it('reports oversized Cindy analysis without disabling Pi-native package roots', async () => {
    const createLaunchPackage = async (
      source: string,
      kind: 'skill' | 'mixed',
      oversized: boolean,
    ): Promise<string> => {
      const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-launch-limit-'));
      roots.push(root);
      const skillRoot = path.join(root, 'skills', 'sample');
      const promptsRoot = path.join(root, 'prompts');
      await fs.mkdir(skillRoot, { recursive: true });
      await fs.mkdir(promptsRoot, { recursive: true });
      await fs.writeFile(path.join(skillRoot, 'SKILL.md'), [
        '---',
        `name: ${source.slice(4)}`,
        'description: bounded skill',
        '---',
        'body',
        '',
      ].join('\n'));
      await fs.writeFile(path.join(promptsRoot, 'hello.md'), '---\ndescription: hello\n---\nHello\n');
      if (kind === 'mixed') {
        await fs.mkdir(path.join(root, 'extensions'));
        await fs.writeFile(
          path.join(root, 'extensions', 'index.js'),
          'module.exports = function setup() {};\n',
        );
      }
      await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
        name: source.slice(4),
        version: '1.0.0',
        pi: {
          extensions: kind === 'mixed' ? ['./extensions/index.js'] : [],
          skills: ['./skills'],
          prompts: ['./prompts'],
        },
      }));
      if (oversized) {
        // A sparse file crosses the production snapshot byte budget without
        // creating 10,000 directory entries. The previous entry-limit fixture
        // timed out on Windows due to filesystem setup rather than the code
        // under test, while this still exercises the same inspection quarantine.
        // Keep in step with DEFAULT_SNAPSHOT_LIMITS.maxBytes.
        const paddingFile = path.join(root, 'unused-padding.bin');
        await fs.writeFile(paddingFile, '');
        await fs.truncate(paddingFile, 256 * 1024 * 1024 + 1);
      }
      return root;
    };

    const validSource = 'npm:valid-data-package';
    const oversizedDataSource = 'npm:oversized-data-package';
    const oversizedMixedSource = 'npm:oversized-mixed-package';
    const [validRoot, oversizedDataRoot, oversizedMixedRoot] = await Promise.all([
      createLaunchPackage(validSource, 'skill', false),
      createLaunchPackage(oversizedDataSource, 'skill', true),
      createLaunchPackage(oversizedMixedSource, 'mixed', true),
    ]);
    runtime.listOutput = [
      'User packages:',
      `  ${validSource}`,
      `    ${validRoot}`,
      `  ${oversizedDataSource}`,
      `    ${oversizedDataRoot}`,
      `  ${oversizedMixedSource}`,
      `    ${oversizedMixedRoot}`,
      '',
    ].join('\n');

    const store = await import('../pi-package-store.js');
    await expect(store.listPiPackages()).resolves.toMatchObject({
      packages: [
        { source: validSource, enabled: true },
        {
          source: oversizedDataSource,
          enabled: true,
          warning: 'inspection-limit',
          resources: [],
        },
        {
          source: oversizedMixedSource,
          enabled: true,
          warning: 'inspection-limit',
          resources: [],
        },
      ],
    });

    const snapshotRoot = path.join(runtime.userData, 'isolated-launch-limits', 'managed-packages');
    const snapshot = await store.resolveManagedPiPackageResources({ snapshotRoot });
    expect(snapshot.skills).toEqual([
      expect.objectContaining({
        name: validSource.slice(4),
        path: path.join(snapshotRoot, '0', 'skills', 'sample', 'SKILL.md'),
      }),
    ]);
    expect(snapshot.extensions).toEqual([]);
    expect(snapshot.packageRoots).toEqual([path.join(snapshotRoot, '0')]);
    expect(snapshot.skills.some((skill) => skill.path.includes('oversized'))).toBe(false);
  }, 30_000);

  it('supports Pi local single-file extensions and convention-only directories', async () => {
    const directFileRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-direct-file-'));
    const conventionRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-convention-'));
    roots.push(directFileRoot, conventionRoot);
    const directFile = path.join(directFileRoot, 'direct.ts');
    await fs.writeFile(directFile, 'export default function setup() {}');
    await fs.mkdir(path.join(conventionRoot, 'extensions'));
    await fs.writeFile(
      path.join(conventionRoot, 'extensions', 'index.ts'),
      'export default function setup() {}',
    );
    runtime.listOutput = [
      'User packages:',
      '  ../direct.ts',
      `    ${directFile}`,
      '  ../convention',
      `    ${conventionRoot}`,
      '',
    ].join('\n');
    const store = await import('../pi-package-store.js');

    const result = await store.listPiPackages();
    expect(result.packages).toMatchObject([
      {
        source: '../direct.ts',
        name: 'direct.ts',
        enabled: true,
        resources: [{ kind: 'extension', name: 'direct.ts' }],
      },
      {
        source: '../convention',
        enabled: true,
        resources: [{ kind: 'extension', name: 'index.ts' }],
      },
    ]);
  });

  it('lets Pi decide how to handle a natively installed unknown single-file package', async () => {
    const directFileRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-data-file-'));
    roots.push(directFileRoot);
    const directFile = path.join(directFileRoot, 'README.md');
    const source = '../README.md';
    await fs.writeFile(directFile, 'not a Pi extension');
    runtime.listOutput = `User packages:\n  ${source}\n    ${directFile}\n`;
    const store = await import('../pi-package-store.js');

    await expect(store.listPiPackages()).resolves.toMatchObject({
      packages: [{
        source,
        enabled: true,
        resources: [],
        warning: 'no-resources',
      }],
    });
    const request = { action: 'set-enabled' as const, source, enabled: true };
    const { issuePiPackageMutationGrant } = await import('../pi-package-mutation-grant.js');
    await expect(store.mutatePiPackage(
      request,
      issuePiPackageMutationGrant(request),
    )).resolves.toMatchObject({ affectedPackage: { source, enabled: true } });
  });

  // 测试价值：生产入口 resolveManagedPiPackageResources；用户可观察到换目录攻击是否把包外文件带入会话快照。
  // Bug／规则依据：PR #12975 的 P2 review：父目录在遍历中换成外部 symlink 后，单文件身份比较仍一致，会在目录稳定性检查前读到包外内容。
  // 现有覆盖缺口：已有 symlink 用例只覆盖文件条目本身越界，不覆盖已 canonical 的父目录在子文件 lstat 时发生替换。
  // 最小失败输入：包内 data 子树在子文件 lstat 时改成指向包外同名文件的目录 junction；旧实现会打开包外文件。
  // tier：unit（进程内 fs 时序注入，无真实等待）。
  it('rejects a parent replaced by a symlink before reading its children', async () => {
    const packageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-parent-swap-pkg-'));
    const outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-parent-swap-outside-'));
    roots.push(packageRoot, outsideRoot);
    // The walker lstats and opens realpath-canonical paths, while mkdtemp keeps
    // os.tmpdir()'s spelling. macOS TMPDIR (/var → /private/var) and Windows
    // junctions make those differ, so inject and observe canonical paths.
    const canonicalPackageRoot = await fs.realpath(packageRoot);
    const dataDir = path.join(canonicalPackageRoot, 'data');
    const payload = path.join(dataDir, 'payload.txt');
    const outsideData = path.join(outsideRoot, 'data');
    const outsidePayload = path.join(outsideData, 'payload.txt');
    await fs.mkdir(path.join(packageRoot, 'extensions'), { recursive: true });
    await fs.mkdir(dataDir);
    await fs.mkdir(outsideData);
    await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: 'parent-swap',
      version: '1.0.0',
      pi: { extensions: ['./extensions/index.js'] },
    }));
    await fs.writeFile(
      path.join(packageRoot, 'extensions', 'index.js'),
      'export default function setup() {}\n',
    );
    await fs.writeFile(payload, 'inside');
    await fs.writeFile(outsidePayload, 'outside');
    const source = 'npm:parent-swap';
    runtime.listOutput = `User packages:\n  ${source}\n    ${packageRoot}\n`;

    const store = await import('../pi-package-store.js');
    await mutateAuthorized(store, { action: 'set-enabled', source, enabled: true });

    const originalLstat = fs.lstat.bind(fs);
    const originalOpen = fs.open.bind(fs);
    let swapped = false;
    const payloadOpens: string[] = [];
    const lstatSpy = vi.spyOn(fs, 'lstat').mockImplementation(async (...args) => {
      const stat = await originalLstat(...args as Parameters<typeof fs.lstat>);
      if (!swapped && path.resolve(String(args[0])) === payload) {
        swapped = true;
        await fs.rm(dataDir, { recursive: true, force: true });
        await fs.symlink(outsideData, dataDir, process.platform === 'win32' ? 'junction' : 'dir');
      }
      return stat;
    });
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      // The swapped junction keeps the original child path, so detect the
      // read by that path rather than the hidden target.
      if (path.resolve(String(args[0])) === payload) {
        payloadOpens.push(String(args[0]));
      }
      return originalOpen(...args as Parameters<typeof fs.open>);
    });
    let snapshot;
    try {
      snapshot = await store.resolveManagedPiPackageResources({
        snapshotRoot: path.join(runtime.userData, 'parent-swap-snapshot'),
      });
    } finally {
      openSpy.mockRestore();
      lstatSpy.mockRestore();
    }

    expect(swapped).toBe(true);
    expect(payloadOpens).toEqual([]);
    expect(snapshot).toEqual({
      extensions: [], skills: [], promptTemplates: [], packageRoots: [],
    });
  }, 30_000);

  // 测试价值：证明父目录在「枚举之后、打开文件之前」被换成 symlink 时，仍会
  // 因为打开句柄与枚举 stat 的身份不符而拒绝，不依赖每文件父目录复验。
  // 覆盖缺口：既有用例在枚举阶段 lstat 时换父目录，依赖枚举后的父目录校验。
  // 最小失败输入：payload 打开瞬间把 data 换成包外同名文件；tier：unit（真实临时目录）。
  it('rejects a parent swapped after enumeration but before the file is opened', async () => {
    const packageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-parent-swap-open-pkg-'));
    const outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-parent-swap-open-outside-'));
    roots.push(packageRoot, outsideRoot);
    const canonicalPackageRoot = await fs.realpath(packageRoot);
    const dataDir = path.join(canonicalPackageRoot, 'data');
    const payload = path.join(dataDir, 'payload.txt');
    const outsideData = path.join(outsideRoot, 'data');
    const outsidePayload = path.join(outsideData, 'payload.txt');
    await fs.mkdir(path.join(packageRoot, 'extensions'), { recursive: true });
    await fs.mkdir(dataDir);
    await fs.mkdir(outsideData);
    await fs.writeFile(path.join(packageRoot, 'package.json'), JSON.stringify({
      name: 'parent-swap-open',
      version: '1.0.0',
      pi: { extensions: ['./extensions/index.js'] },
    }));
    await fs.writeFile(
      path.join(packageRoot, 'extensions', 'index.js'),
      'export default function setup() {}\n',
    );
    await fs.writeFile(payload, 'inside');
    await fs.writeFile(outsidePayload, 'outside');
    const source = 'npm:parent-swap-open';
    runtime.listOutput = `User packages:\n  ${source}\n    ${packageRoot}\n`;

    const store = await import('../pi-package-store.js');
    await mutateAuthorized(store, { action: 'set-enabled', source, enabled: true });

    const originalOpen = fs.open.bind(fs);
    let swapped = false;
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      if (!swapped && path.resolve(String(args[0])) === payload) {
        swapped = true;
        await fs.rm(dataDir, { recursive: true, force: true });
        await fs.symlink(outsideData, dataDir, process.platform === 'win32' ? 'junction' : 'dir');
      }
      return originalOpen(...args as Parameters<typeof fs.open>);
    });
    let snapshot;
    try {
      snapshot = await store.resolveManagedPiPackageResources({
        snapshotRoot: path.join(runtime.userData, 'parent-swap-open-snapshot'),
      });
    } finally {
      openSpy.mockRestore();
    }

    expect(swapped).toBe(true);
    expect(snapshot).toEqual({
      extensions: [], skills: [], promptTemplates: [], packageRoots: [],
    });
  }, 30_000);

  it('does not project convention resources that resolve outside the package root', async () => {
    const packageRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-confined-'));
    const outsideRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-outside-'));
    roots.push(packageRoot, outsideRoot);
    await fs.mkdir(path.join(packageRoot, 'extensions'));
    await fs.mkdir(path.join(packageRoot, 'prompts'));
    const outsideExtension = path.join(outsideRoot, 'index.ts');
    const outsidePrompt = path.join(outsideRoot, 'hello.md');
    await fs.writeFile(outsideExtension, 'export default function setup() {}');
    await fs.writeFile(outsidePrompt, 'Outside package prompt');
    try {
      await fs.symlink(outsideExtension, path.join(packageRoot, 'extensions', 'index.ts'), 'file');
      await fs.symlink(outsidePrompt, path.join(packageRoot, 'prompts', 'hello.md'), 'file');
    } catch {
      return;
    }
    runtime.listOutput = `User packages:\n  ../confined\n    ${packageRoot}\n`;
    const store = await import('../pi-package-store.js');

    await expect(store.listPiPackages()).resolves.toMatchObject({
      packages: [{
        source: '../confined',
        enabled: true,
        resources: [],
        warning: 'no-resources',
      }],
    });
    await expect(store.resolveManagedPiPackageResources({
      snapshotRoot: path.join(runtime.userData, 'escaped-snapshot'),
    })).resolves.toEqual({
      extensions: [], skills: [], promptTemplates: [], packageRoots: [],
    });
  });

  it('enables directory packages only when inspection finds launch resources', async () => {
    const emptyRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-empty-'));
    const themeRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-theme-matrix-'));
    const filteredRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-filtered-'));
    const skillRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-skill-matrix-'));
    roots.push(emptyRoot, themeRoot, filteredRoot, skillRoot);

    await fs.writeFile(path.join(emptyRoot, 'package.json'), JSON.stringify({
      name: 'empty-package',
      version: '1.0.0',
    }));
    await fs.mkdir(path.join(themeRoot, 'themes'));
    await fs.writeFile(path.join(themeRoot, 'themes', 'night.json'), '{}');
    await fs.writeFile(path.join(themeRoot, 'package.json'), JSON.stringify({
      name: 'theme-package',
      version: '1.0.0',
      pi: { themes: ['./themes'] },
    }));
    await fs.mkdir(path.join(filteredRoot, 'prompts'));
    await fs.writeFile(path.join(filteredRoot, 'prompts', 'not-loadable.txt'), 'not a Pi prompt');
    await fs.writeFile(path.join(filteredRoot, 'package.json'), JSON.stringify({
      name: 'filtered-package',
      version: '1.0.0',
      pi: { prompts: ['./prompts'] },
    }));
    await fs.mkdir(path.join(skillRoot, 'skills', 'launchable'), { recursive: true });
    await fs.writeFile(path.join(skillRoot, 'skills', 'launchable', 'SKILL.md'), [
      '---',
      'name: launchable',
      'description: launchable test skill',
      '---',
      'body',
      '',
    ].join('\n'));
    await fs.writeFile(path.join(skillRoot, 'package.json'), JSON.stringify({
      name: 'skill-package',
      version: '1.0.0',
      pi: { skills: ['./skills'] },
    }));

    runtime.listOutput = [
      'User packages:',
      '  npm:empty-package',
      `    ${emptyRoot}`,
      '  npm:theme-package',
      `    ${themeRoot}`,
      '  npm:filtered-package',
      `    ${filteredRoot}`,
      '  npm:skill-package',
      `    ${skillRoot}`,
      '',
    ].join('\n');
    const store = await import('../pi-package-store.js');

    await expect(store.listPiPackages()).resolves.toMatchObject({
      packages: [
        {
          source: 'npm:empty-package',
          enabled: true,
          resources: [],
          warning: 'no-resources',
        },
        {
          source: 'npm:theme-package',
          enabled: true,
          resources: [{ kind: 'theme', compatibility: 'unsupported' }],
        },
        {
          source: 'npm:filtered-package',
          enabled: true,
          resources: [],
          warning: 'no-resources',
        },
        {
          source: 'npm:skill-package',
          enabled: true,
          resources: [{ kind: 'skill', name: 'launchable', compatibility: 'supported' }],
        },
      ],
    });

    const snapshotRoot = path.join(runtime.userData, 'launch-resource-matrix');
    await expect(store.resolveManagedPiPackageResources({ snapshotRoot })).resolves.toMatchObject({
      extensions: [],
      skills: [{
        name: 'launchable',
        path: path.join(snapshotRoot, '0', 'skills', 'launchable', 'SKILL.md'),
      }],
      promptTemplates: [],
      packageRoots: [path.join(snapshotRoot, '0')],
    });
  });

  it('lets Pi load theme-only packages despite Cindy TUI compatibility limits', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-theme-only-'));
    roots.push(root);
    const source = 'npm:theme-only';
    await fs.mkdir(path.join(root, 'themes'));
    await fs.writeFile(path.join(root, 'package.json'), JSON.stringify({
      name: 'theme-only',
      version: '1.0.0',
      pi: { themes: ['./themes'] },
    }));
    await fs.writeFile(path.join(root, 'themes', 'night.json'), '{}');
    runtime.listOutput = `User packages:\n  ${source}\n    ${root}\n`;
    const store = await import('../pi-package-store.js');

    await expect(store.listPiPackages()).resolves.toMatchObject({
      packages: [{
        source,
        enabled: true,
        resources: [{
          kind: 'theme',
          name: 'night.json',
          compatibility: 'unsupported',
        }],
      }],
    });
    const listed = await store.listPiPackages();
    expect(listed.packages[0]).not.toHaveProperty('manageable', false);
    await expect(store.resolveManagedPiPackageResources({
      snapshotRoot: path.join(runtime.userData, 'theme-only-snapshot'),
    })).resolves.toEqual({
      extensions: [], skills: [], promptTemplates: [], packageRoots: [],
    });
  });

  it('does not warn that lifecycle scripts were blocked after confirmed installs allow them', async () => {
    const { source } = await createPackage({ lifecycleScript: true });
    const store = await import('../pi-package-store.js');
    const listed = await store.listPiPackages();
    expect(listed.packages).toMatchObject([{ source }]);
    expect(listed.packages[0]).not.toHaveProperty('warning');
  });

  it('uses an opaque mutation target whenever a multibyte source is display-truncated', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-long-source-'));
    roots.push(root);
    const source = `npm:${'包'.repeat(800)}`;
    runtime.listOutput = `User packages:\n  ${source}\n    ${root}\n`;
    const store = await import('../pi-package-store.js');

    const listed = await store.listPiPackages();
    expect(listed.packages[0]?.source).not.toBe(source);
    expect(listed.packages[0]?.mutationTarget).toMatch(/^cindy-pi-package:[a-f0-9]{64}$/);
    await expect(store.mutatePiPackage({
      action: 'set-enabled',
      source: listed.packages[0]!.source,
      mutationTarget: listed.packages[0]!.mutationTarget,
      enabled: false,
    })).resolves.toMatchObject({ affectedPackage: { enabled: false } });
    const state = JSON.parse(await fs.readFile(
      path.join(runtime.userData, 'pi-package-home', 'cindy-package-state.json'),
      'utf8',
    )) as { disabledSources: string[] };
    expect(state.disabledSources).toEqual([listed.packages[0]!.mutationTarget]);
  });

  it('redacts sensitive URL fields without disabling a source accepted by Pi', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-unsafe-source-'));
    roots.push(root);
    const unsafeSource = 'git:https://user:secret@example.com/acme/package.git?token=private#fragment';
    runtime.listOutput = `User packages:\n  ${unsafeSource}\n    ${root}\n`;
    const store = await import('../pi-package-store.js');

    const result = await store.listPiPackages();
    expect(result.packages).toEqual([{
      source: 'git:https://example.com/acme/package.git',
      mutationTarget: expect.stringMatching(/^cindy-pi-package:[a-f0-9]{64}$/),
      name: 'git:https://example.com/acme/package.git',
      enabled: true,
      resources: [],
      warning: 'unsafe-source',
    }]);
    expect(JSON.stringify(result)).not.toContain('secret');
    expect(JSON.stringify(result)).not.toContain('private');
    await expect(store.mutatePiPackage({
      action: 'set-enabled',
      source: result.packages[0]!.source,
      mutationTarget: result.packages[0]!.mutationTarget!,
      enabled: false,
    })).resolves.toMatchObject({
      changed: true,
      affectedPackage: { enabled: false },
    });
    const state = JSON.parse(await fs.readFile(
      path.join(runtime.userData, 'pi-package-home', 'cindy-package-state.json'),
      'utf8',
    )) as { disabledSources: string[] };
    expect(state.disabledSources).toEqual([result.packages[0]!.mutationTarget]);
    expect(JSON.stringify(state)).not.toContain('secret');
    expect(JSON.stringify(state)).not.toContain('private');
    await expect(store.resolveManagedPiPackageResources({
      snapshotRoot: path.join(runtime.userData, 'unsafe-snapshot'),
    })).resolves.toEqual({
      extensions: [], skills: [], promptTemplates: [], packageRoots: [],
    });
  });

  it('redacts sensitive install sources from post-mutation Main warnings', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-package-log-redaction-'));
    roots.push(root);
    const unsafeSource = 'git:https://user:secret@example.com/acme/package.git?token=private#fragment';
    runtime.listOutput = `User packages:\n  ${unsafeSource}\n    ${root}\n`;
    runtime.listOutcomes.push({
      stderr: `inspection failed for ${unsafeSource}`,
      exitCode: 1,
    });
    const store = await import('../pi-package-store.js');

    await mutateAuthorized(store, { action: 'install', source: unsafeSource });

    expect(loggerRuntime.warn).toHaveBeenCalledWith(
      'Pi package installed; Cindy post-install analysis unavailable',
      { action: 'install', failureCategory: 'projection-unavailable' },
    );
    const warnings = JSON.stringify(loggerRuntime.warn.mock.calls);
    expect(warnings).not.toContain('user:secret');
    expect(warnings).not.toContain('token=private');
  });

  it.each([
    [1, 'failed'], [null, 'unknown'],
  ] as const)('retains native exit %s without treating missing status as success', async (exitCode, outcome) => {
    const store = await import('../pi-package-store.js');
    const { piPackageCommandDiagnostic } = await import('../pi-package-diagnostic.js');
    runtime.exitCode = exitCode;
    runtime.stderr = 'npm warning token=fake-stderr-secret';
    runtime.stdout = 'npm ERR! E401 Authorization: Bearer fake-stdout-secret';
    const failure = await store.runPiPackageCommand(['install', 'npm:sample']).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect(piPackageCommandDiagnostic(failure)).toEqual({
      command: 'install', phase: 'native-command', outcome, exitCode, nativeCode: 'E401',
      reason: 'authentication', recovery: outcome === 'failed' ? 'check-credentials' : 'inspect-state-before-retry',
    });
    expect(JSON.stringify(piPackageCommandDiagnostic(failure))).not.toContain('secret');
  });

  it('distinguishes failure to spawn from a failed native command', async () => {
    const store = await import('../pi-package-store.js');
    const { piPackageCommandDiagnostic } = await import('../pi-package-diagnostic.js');
    runtime.spawnError = new Error('spawn /private/runtime/pi ENOENT');
    const failure = await store.runPiPackageCommand(['install', 'npm:sample']).catch((error: unknown) => error);
    expect(piPackageCommandDiagnostic(failure)).toEqual({
      command: 'install', phase: 'prepare', outcome: 'failed', reason: 'missing-executable', recovery: 'check-runtime', nativeCode: 'ENOENT',
    });
  });

  it('redacts unsafe saved URLs from Pi package command failures', async () => {
    runtime.stderr = "Failed to load GIT:https://user:sec'ret@example.com/acme/package.git?token=private#fragment";
    runtime.exitCode = 1;
    const store = await import('../pi-package-store.js');

    const failure = await store.listPiPackages().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('GIT:https://example.com/acme/package.git');
    expect((failure as Error).message).not.toContain("sec'ret");
    expect((failure as Error).message).not.toContain("'ret@example.com");
    expect((failure as Error).message).not.toContain('private');
  });

  it('redacts every credential in compact multi-URL command failures', async () => {
    runtime.stderr = 'Failed ["https://u1:first-secret@one.example/a","https://u2:second-secret@two.example/b?token=query-secret"]';
    runtime.exitCode = 1;
    const store = await import('../pi-package-store.js');

    const failure = await store.listPiPackages().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);
    const message = (failure as Error).message;
    expect(message).not.toContain('u1');
    expect(message).not.toContain('first-secret');
    expect(message).not.toContain('u2');
    expect(message).not.toContain('second-secret');
    expect(message).not.toContain('query-secret');
  });

  it('keeps an oversized-manifest inspection warning advisory', async () => {
    const { source } = await createPackage({ oversizedManifest: true });
    const store = await import('../pi-package-store.js');
    await expect(store.listPiPackages()).resolves.toMatchObject({
      packages: [{
        source,
        enabled: true,
        warning: 'inspection-limit',
        resources: [],
      }],
    });
    await expect(store.resolveManagedPiPackageResources({
      snapshotRoot: path.join(runtime.userData, 'oversized-snapshot'),
    })).resolves.toEqual({
      extensions: [], skills: [], promptTemplates: [], packageRoots: [],
    });
  });

  it('bounds inspection work across a large installed-package roster', async () => {
    runtime.listOutput = [
      'User packages:',
      ...Array.from({ length: 130 }, (_, index) => `  npm:package-${index}`),
      '',
    ].join('\n');
    const store = await import('../pi-package-store.js');

    const result = await store.listPiPackages();
    expect(result.packages).toHaveLength(130);
    expect(result.packages[127]?.warning).toBe('inspection-failed');
    expect(result.packages[128]).toMatchObject({
      source: 'npm:package-128',
      enabled: false,
      warning: 'inspection-limit',
    });
    expect(result.packages[129]?.warning).toBe('inspection-limit');
  });

  it('logs redacted correlated timings for every package startup stage', async () => {
    const { root, source } = await createSkillOnlyPackage('npm:startup-timing');
    const snapshotRoot = path.join(runtime.userData, 'startup-timing-snapshot');
    const startupTraceId = '0123456789abcdef';
    const store = await import('../pi-package-store.js');

    await expect(store.resolveManagedPiPackageResources({
      snapshotRoot,
      startupTraceId,
    })).resolves.toMatchObject({ skills: [expect.any(Object)] });

    const events = loggerRuntime.info.mock.calls
      .filter(([message]) => message === 'pi startup stage')
      .map(([, fields]) => fields as Record<string, unknown>);
    expect(events.map((event) => event.stage)).toEqual([
      'package-list',
      'package-inspection',
      'package-compatibility',
      'package-fingerprint',
      'package-snapshot',
    ]);
    for (const event of events) {
      expect(event).toEqual({
        startupTraceId,
        stage: expect.any(String),
        durationMs: expect.any(Number),
        status: 'ok',
        packageCount: 1,
        resourceCount: 1,
        skippedPackageCount: 0,
      });
    }
    const serialized = JSON.stringify(events);
    expect(serialized).not.toContain(root);
    expect(serialized).not.toContain(source);
    expect(serialized).not.toContain(snapshotRoot);
  });

  it('distinguishes skipped startup stages from work completed within the same millisecond', async () => {
    await createSkillOnlyPackage('npm:startup-timing-native');
    const store = await import('../pi-package-store.js');
    const clock = vi.spyOn(Date, 'now').mockReturnValue(Date.now());
    try {
      await store.resolveManagedPiPackageResources({ startupTraceId: '0123456789abcdef' });
      const events = loggerRuntime.info.mock.calls
        .filter(([message]) => message === 'pi startup stage')
        .map(([, fields]) => fields as Record<string, unknown>);
      expect(events).toHaveLength(5);
      expect(events.find((event) => event.stage === 'package-snapshot')).toMatchObject({
        status: 'skipped', durationMs: 0, packageCount: 1, resourceCount: 1,
      });
      // The palette/session read is the advisory lane: it never computes
      // approval fingerprints, so that stage stays skipped even though the walk
      // completed within the same millisecond.
      expect(events.find((event) => event.stage === 'package-fingerprint')).toMatchObject({
        status: 'skipped', durationMs: 0,
      });
      for (const event of events.filter((event) => (
        event.stage !== 'package-snapshot' && event.stage !== 'package-fingerprint'
      ))) {
        expect(event).toMatchObject({ status: 'ok', durationMs: 0 });
      }

      loggerRuntime.info.mockClear();
      await store.resolveManagedPiPackageResources({ startupTraceId: 'fedcba9876543210' });
      const cachedEvents = loggerRuntime.info.mock.calls
        .filter(([message]) => message === 'pi startup stage')
        .map(([, fields]) => fields as Record<string, unknown>);
      expect(cachedEvents).toHaveLength(5);
      for (const event of cachedEvents) {
        expect(event).toMatchObject({
          startupTraceId: 'fedcba9876543210', status: 'skipped', durationMs: 0,
          packageCount: 1, resourceCount: 1,
        });
      }
    } finally {
      clock.mockRestore();
    }
  });

  it('keeps completed list and compatibility stages ok when manifest entries exceed the limit', async () => {
    await createPackage({
      oversizedManifest: true,
      peerDependencies: { '@mariozechner/pi-coding-agent': '>=0.1.0' },
    });
    const store = await import('../pi-package-store.js');
    await store.resolveManagedPiPackageResources({ startupTraceId: '0123456789abcdef' });
    await store.listPiPackages(); // Drain optional cache persistence before cleanup.
    const events = loggerRuntime.info.mock.calls
      .filter(([message]) => message === 'pi startup stage')
      .map(([, fields]) => fields as Record<string, unknown>);
    expect(runtime.spawns.some(({ args }) => args.includes('--version'))).toBe(true);
    expect(events.map(({ stage, status }) => ({ stage, status }))).toEqual([
      { stage: 'package-list', status: 'ok' },
      { stage: 'package-inspection', status: 'degraded' },
      { stage: 'package-compatibility', status: 'ok' },
      { stage: 'package-fingerprint', status: 'skipped' },
      { stage: 'package-snapshot', status: 'skipped' },
    ]);
  });

  // Regression (unit tier): Windows perf report CN-FFWA-VSGT — packages without
  // Pi runtime peerDependencies must not spawn `pi --version`, concurrent
  // read-only `pi list` probes coalesce into one spawn, and fingerprinting
  // small files must size read buffers to each file rather than 256 KiB each.
  it('avoids redundant pi --version spawns, coalesces concurrent list probes, and bounds small-file fingerprint buffers', async () => {
    const { root } = await createPackage();
    await fs.writeFile(path.join(root, 'empty.txt'), '');
    await fs.writeFile(path.join(root, 'tiny.txt'), 'hello');
    const store = await import('../pi-package-store.js');

    const allocSpy = vi.spyOn(Buffer, 'allocUnsafe');
    try {
      // Hold the first `pi list` child open until the concurrent caller has
      // finished its pre-list token stats and attached to inFlightPackageList,
      // avoiding OS-dependent microtask races on fast Linux tmpfs.
      runtime.holdListCommand = true;
      let onListSpawned!: () => void;
      const listSpawned = new Promise<void>((resolve) => {
        onListSpawned = resolve;
      });
      runtime.spawnHook = (args) => {
        if (args[0] === 'list') onListSpawned();
      };
      const listPromise = store.listPiPackages();
      await listSpawned;

      let settledTokenStats = 0;
      let onTokensChecked!: () => void;
      const tokensChecked = new Promise<void>((resolve) => {
        onTokensChecked = resolve;
      });
      const origStat = fs.stat.bind(fs);
      let nativePathsPromise: ReturnType<typeof store.resolveManagedPiNativePackagePaths>;
      const statSpy = vi.spyOn(fs, 'stat').mockImplementation(((...args: Parameters<typeof fs.stat>) => {
        const result = origStat(...args);
        if (String(args[0]).includes('change-token')) {
          void result.catch(() => undefined).finally(() => {
            settledTokenStats += 1;
            if (settledTokenStats === 3) onTokensChecked();
          });
        }
        return result;
      }) as typeof fs.stat);
      try {
        nativePathsPromise = store.resolveManagedPiNativePackagePaths();
        await tokensChecked;
      } finally {
        statSpy.mockRestore();
      }
      // Drain microtasks so resolveManagedPiNativePackagePaths joins inFlightPackageList.
      await new Promise<void>((resolve) => setImmediate(resolve));

      runtime.holdListCommand = false;
      runtime.pendingClose?.(0);
      const [listed, nativePaths] = await Promise.all([listPromise, nativePathsPromise]);
      expect(listed.available).toBe(true);
      expect(nativePaths).toEqual([root]);
      expect(runtime.spawns.filter(({ args }) => args[0] === 'list')).toHaveLength(1);
      expect(runtime.spawns.some(({ args }) => args.includes('--version'))).toBe(false);
      // None of the tiny fixture files (< 1 KiB) should trigger a 256 KiB allocUnsafe.
      expect(allocSpy.mock.calls.some(([size]) => size >= 256 * 1024)).toBe(false);
    } finally {
      runtime.holdListCommand = false;
      allocSpy.mockRestore();
    }
  });

  it('marks only the list stage degraded when package listing fails before inspection', async () => {
    runtime.exitCode = 1;
    runtime.stderr = 'package listing failed';
    const store = await import('../pi-package-store.js');
    await store.resolveManagedPiPackageResources({ startupTraceId: '0123456789abcdef' });
    const events = loggerRuntime.info.mock.calls
      .filter(([message]) => message === 'pi startup stage')
      .map(([, fields]) => fields as Record<string, unknown>);
    expect(events).toHaveLength(5);
    expect(events.find((event) => event.stage === 'package-list')?.status).toBe('degraded');
    for (const event of events.filter((event) => event.stage !== 'package-list')) {
      expect(event.status).toBe('skipped');
    }
  });

  it('marks only snapshot timing degraded when snapshot limits quarantine a package', async () => {
    await createSkillOnlyPackage('npm:startup-timing-limited');
    const store = await import('../pi-package-store.js');

    await store.resolveManagedPiPackageResources({
      snapshotRoot: path.join(runtime.userData, 'startup-timing-limited-snapshot'),
      snapshotLimits: { maxEntries: 1, maxBytes: 1024 * 1024, maxDurationMs: 10_000 },
      startupTraceId: 'fedcba9876543210',
    });

    const events = loggerRuntime.info.mock.calls
      .filter(([message]) => message === 'pi startup stage')
      .map(([, fields]) => fields as Record<string, unknown>);
    expect(events).toHaveLength(5);
    for (const event of events.filter((fields) => fields.stage !== 'package-snapshot')) {
      expect(event.status).toBe('ok');
    }
    const snapshotEvent = events.find((fields) => fields.stage === 'package-snapshot');
    expect(snapshotEvent).toMatchObject({
      startupTraceId: 'fedcba9876543210',
      status: 'degraded',
      skippedPackageCount: 1,
    });
  });
});


describe('native Pi core management', () => {
  it('streams the full list before projecting a receipt beyond the diagnostic stdout limit', async () => {
    const { executePiNativeManagementCommand } = await import('../pi-package-store.js');
    const sources = Array.from({ length: 160 }, (_, index) => `npm:package-${index}`);
    runtime.listOutput = 'User packages:\n' + sources.map(source =>
      `  ${source}\n    /private/installation/${'x'.repeat(1000)}\n`).join('');
    expect(Buffer.byteLength(runtime.listOutput)).toBeGreaterThan(128 * 1024);
    const result = await executePiNativeManagementCommand({ kind: 'list' });
    expect(JSON.parse(String(result.output))).toEqual(sources.map(source => ({ source, filtered: false })));
    expect(String(result.output)).not.toContain('/private/installation');
    expect(runtime.spawns.map(call => call.args)).toEqual([['list', '--no-approve']]);
  });

  it.each([
    ['file:/home/alice/private-extension', 'private-extension'],
    ['file:///Users/alice/private-extension', 'private-extension'],
    ['FILE://localhost/Users/alice/private-extension', 'private-extension'],
    ['file://private-host/share/private-extension', 'private-extension'],
    ['file:///Users/alice%2Fprivate-extension', 'private-extension'],
    ['file:///C:/Users/alice/private-extension', 'private-extension'],
    ['file:///%ZZ/alice/private-extension', '[local-package]'],
    ['file://private-host/', '[local-package]'],
    ['/home/alice/private-extension', 'private-extension'],
    [String.raw`C:\Users\alice\private-extension`, 'private-extension'],
    ['npm:public-extension', 'npm:public-extension'],
    ['https://user:secret@example.test/package?token=secret', 'https://example.test/package'],
  ])('redacts local locations in list receipts: %s', async (source, expected) => {
    const { executePiNativeManagementCommand } = await import('../pi-package-store.js');
    runtime.listOutput = `User packages:\n  ${source}\n    /Users/alice/install-location\n`;
    const result = await executePiNativeManagementCommand({ kind: 'list' });
    expect(JSON.parse(String(result.output))).toEqual([{ source: expected, filtered: false }]);
    expect(JSON.stringify(result)).not.toMatch(/alice|private-host|install-location|secret/);
  });

  it('preserves completed packages when the shared kernel installer fails', async () => {
    const { executePiNativeManagementCommand, piNativeManagementFailure, piPackageMutationMayHaveChangedState } = await import('../pi-package-store.js');
    runtime.fallbackError = new Error('network failure with private data');
    const error = await executePiNativeManagementCommand({ kind: 'all', force: false }).catch(error => error);
    expect(error).toBeInstanceOf(Error);
    expect(piPackageMutationMayHaveChangedState(error)).toBe(true);
    expect(piNativeManagementFailure(error)).toMatchObject({ phase: 'host-binary-update', packagesUpdated: true,
      recovery: 'check-host-update-and-retry-core' });
    expect(runtime.spawns.filter(call => call.args.includes('--extensions'))).toHaveLength(1);
    expect(runtime.spawns.some(call => call.args.includes('--self'))).toBe(false);
    expect(JSON.stringify(piNativeManagementFailure(error))).not.toContain('private data');
  });

  it('uses the shared installer directly, preserving force and avoiding in-place self-update', async () => {
    const { executePiNativeManagementCommand } = await import('../pi-package-store.js');
    const result = await executePiNativeManagementCommand({ kind: 'self', force: true });
    expect(result).toMatchObject({ execution: 'host-binary-update', nativeSucceeded: false, afterVersion: '0.85.1', activation: 'new-root-tasks' });
    expect(runtime.fallbackCalls).toEqual([true]);
    expect(runtime.spawns.some(call => call.args.includes('--self'))).toBe(false);
  });

  it('does not disguise a failed package phase of --all as a core fallback', async () => {
    const { executePiNativeManagementCommand } = await import('../pi-package-store.js');
    runtime.spawnHook = args => {
      if (args.includes('--extensions')) { runtime.exitCode = 1; runtime.stderr = 'pi cannot self-update this installation'; }
    };
    await expect(executePiNativeManagementCommand({ kind: 'all', force: false })).rejects.toThrow();
    expect(runtime.fallbackCalls).toEqual([]);
    expect(runtime.spawns.some(call => call.args.includes('--self'))).toBe(false);
  });

  it('reports installer network failures without switching the version', async () => {
    const { executePiNativeManagementCommand } = await import('../pi-package-store.js');
    runtime.fallbackError = new Error('network timeout');
    await expect(executePiNativeManagementCommand({ kind: 'self', force: false })).rejects.toThrow('network timeout');
    expect(runtime.fallbackCalls).toEqual([false]);
    expect(runtime.version).toBe('0.83.0');
  });

  it('reads the selected executable after an update, not the old directory name or cached version', async () => {
    const { executePiNativeManagementCommand } = await import('../pi-package-store.js');
    runtime.version = '0.84.4';
    const result = await executePiNativeManagementCommand({ kind: 'self', force: false });
    expect(result).toMatchObject({ beforeVersion: '0.84.4', afterVersion: '0.85.1', versionVerified: true, activeTasksPreserved: true, activation: 'new-root-tasks' });
    expect(runtime.spawns.map(call => call.args)).toEqual([['--version'], ['--version']]);
    expect(await executePiNativeManagementCommand({ kind: 'version' })).toMatchObject({ version: '0.85.1' });
    expect((await fs.readdir(runtime.userData)).some(name => name.includes('runtime-change'))).toBe(false);
  });
});

// 测试价值：生产入口 mutatePiPackage(set-enabled) 写入的审批指纹；并发读取后指纹仍逐字节等于
// 改动前串行实现算出的固定值，包内任一字节变化则指纹变化。
// Bug 依据：并发 I/O 若按完成顺序 update hash，会把 10,918 文件的审批身份打乱，导致合法包被误判漂移。
// 覆盖缺口：旧用例只断言指纹是 64 位 hex，未钉住编码与排序；既有 token/缓存用例不触碰哈希顺序。
// 最小失败输入：固定模式的多层目录 + 字典序与创建序不同的 7 个文件；一次子文件内容替换。
// tier：unit（临时目录真实文件，进程内 fake pi list，无外部进程）。
describe('Pi package fingerprint ordering', () => {
  const SORTED_EXTRAS: Array<[string, string]> = [
    ['a.txt', 'alpha\n'],
    ['B.txt', 'bravo\n'],
    ['a10.txt', 'ten\n'],
    ['a2.txt', 'two\n'],
    ['dir-a/c.txt', 'charlie\n'],
    ['dir-a/nested/d.txt', 'delta\n'],
    ['dir-b/e.txt', 'echo\n'],
  ];
  // Both values were produced by the pre-concurrency implementation on this
  // exact tree (modes/separator are part of the approval identity).
  const GOLDEN = process.platform === 'win32'
    ? 'f796212cf78487ac79c916f5f8fe7d5cf1a6b9435f442e1e24e692873ccbfc5d'
    : '6d9c8a36f9dd70facb03d551788c8e18a44ebd938c34329eb6b55e5e4574b88b';

  async function createFingerprintPackage(
    source: string,
    extras: Array<[string, string]>,
  ): Promise<{ root: string; source: string }> {
    const pkg = await createPackage({ source });
    for (const [relative, contents] of extras) {
      await fs.mkdir(path.dirname(path.join(pkg.root, relative)), { recursive: true });
      await fs.writeFile(path.join(pkg.root, relative), contents);
    }
    const normalizeModes = async (dir: string): Promise<void> => {
      for (const entry of await fs.readdir(dir, { withFileTypes: true })) {
        const entryPath = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          await normalizeModes(entryPath);
          await fs.chmod(entryPath, process.platform === 'win32' ? 0o666 : 0o755);
        } else {
          await fs.chmod(entryPath, process.platform === 'win32' ? 0o666 : 0o644);
        }
      }
    };
    await normalizeModes(pkg.root);
    await fs.chmod(pkg.root, process.platform === 'win32' ? 0o666 : 0o755);
    return pkg;
  }

  async function approvedFingerprint(source: string): Promise<string> {
    const state = JSON.parse(await fs.readFile(
      path.join(runtime.userData, 'pi-package-home', 'cindy-package-state.json'),
      'utf8',
    )) as { approvedExtensionFingerprints: Record<string, string> };
    return state.approvedExtensionFingerprints[source]!;
  }

  it('keeps the sorted-tree approval fingerprint byte-identical and revokes it on a byte change', async () => {
    const { root, source } = await createFingerprintPackage(
      'npm:fingerprint-golden',
      SORTED_EXTRAS,
    );
    const store = await import('../pi-package-store.js');
    await mutateAuthorized(store, { action: 'set-enabled', source, enabled: true });
    expect(await approvedFingerprint(source)).toBe(GOLDEN);

    await fs.writeFile(path.join(root, 'dir-a', 'c.txt'), 'charlie changed\n');
    await mutateAuthorized(store, { action: 'set-enabled', source, enabled: true });
    expect(await approvedFingerprint(source)).not.toBe(GOLDEN);
  });

  // 测试价值：同上生产入口；强制字典序首个文件最后完成，并统计同时在途的 fs.open。
  // Bug 依据：按完成顺序写 hash 或放开并发上限都会在此失败；现有 golden 用例没有乱序时序。
  // 覆盖缺口：既有指纹用例都是串行完成，不能区分「并发 I/O + 有序提交」与「无序提交」。
  // 最小失败输入：同一目录 16 个文件，门控第 1 个的 open 直到第 8 个已 open；两棵内容相同的树。
  // tier：unit（进程内 fs.open spy + 门控，无真实等待）。
  it('commits out-of-order concurrent reads in sorted order with at most 8 in-flight opens', async () => {
    const raceExtras = Array.from({ length: 16 }, (_, index) => [
      `race/${String(index).padStart(2, '0')}.txt`,
      `race-${index}\n`,
    ] as [string, string]);
    const first = await createFingerprintPackage('npm:fingerprint-race-baseline', raceExtras);
    const second = await createFingerprintPackage('npm:fingerprint-race-gated', raceExtras);
    // The source string is approval metadata, not tree content: keep both
    // manifests byte-identical so their fingerprints must match.
    const manifest = await fs.readFile(path.join(first.root, 'package.json'));
    await fs.writeFile(path.join(second.root, 'package.json'), manifest);

    runtime.listOutput = [
      'User packages:',
      `  ${first.source}`,
      `    ${first.root}`,
      `  ${second.source}`,
      `    ${second.root}`,
      '',
    ].join('\n');
    const store = await import('../pi-package-store.js');
    await mutateAuthorized(store, { action: 'set-enabled', source: first.source, enabled: true });
    const baseline = await approvedFingerprint(first.source);

    const originalOpen = fs.open.bind(fs);
    // The production walker opens realpath-canonical paths, while both roots come
    // from mkdtemp(os.tmpdir()). macOS TMPDIR (/var → /private/var) and Windows
    // junctions make those spellings differ, so compare canonical paths.
    const canonicalSecondRoot = await fs.realpath(second.root);
    const firstFile = path.join(canonicalSecondRoot, 'race', '00.txt');
    const lastFile = path.join(canonicalSecondRoot, 'race', '07.txt'); // last of the first 8-way wave
    let active = 0;
    let maxActive = 0;
    let gated = false;
    let laterOpened = false;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      // Give every task in the wave a chance to enter before the cheap open.
      await new Promise<void>((resolve) => setImmediate(resolve));
      try {
        const openedPath = path.resolve(String(args[0]));
        if (!laterOpened && openedPath === lastFile) laterOpened = true;
        if (!gated && openedPath === firstFile) {
          gated = true;
          await gate;
        }
        return await originalOpen(...args);
      } finally {
        active -= 1;
      }
    });
    try {
      const mutation = mutateAuthorized(store, {
        action: 'set-enabled',
        source: second.source,
        enabled: true,
      });
      await vi.waitFor(() => expect(laterOpened).toBe(true));
      release();
      await mutation;
    } finally {
      release();
      openSpy.mockRestore();
    }

    expect(gated).toBe(true);
    expect(maxActive).toBeGreaterThan(1);
    expect(maxActive).toBeLessThanOrEqual(8);
    expect(await approvedFingerprint(second.source)).toBe(baseline);
  });

  // 测试价值：直接测指纹预算入口，修复普通文件不计数导致空文件目录绕过条目上限。
  // Bug 依据：旧实现只在 visit 中计数，wave 里的文件子项直接提交，24 个空文件仍算 1 项。
  // 覆盖缺口：golden/乱序用例不覆盖预算边界。
  // 最小失败输入：24 个空文件 + maxEntries=10；tier：unit（真实临时目录）。
  it('counts ordinary files, including empty ones, against the entry budget', async () => {
    const root = path.join(runtime.userData, 'fingerprint-entry-budget');
    await fs.mkdir(root, { recursive: true });
    for (let index = 0; index < 24; index += 1) {
      await fs.writeFile(path.join(root, `empty-${String(index).padStart(2, '0')}.txt`), '');
    }
    const store = await import('../pi-package-store.js');
    await expect(store.__testing.fingerprintPiPackageTree(root, {
      maxEntries: 10,
      maxBytes: 1024 * 1024,
      maxDurationMs: 10_000,
    })).rejects.toMatchObject({
      name: 'PiPackageSnapshotLimitError', scope: 'package', reason: 'entries',
    });
  });

  // 测试价值：证明字节预算在读取前预留，而不是整批缓冲后才记账。
  // Bug 依据：旧实现让 8 个并发文件各自通过 256 MiB 检查，先缓冲再超限。
  // 覆盖缺口：乱序用例只测顺序，不测预算。
  // 最小失败输入：2 个 3 MiB 文件 + maxBytes=4 MiB；tier：unit（真实临时目录 + fs.open spy）。
  it('reserves file bytes before opening so the byte budget rejects early', async () => {
    const root = path.join(runtime.userData, 'fingerprint-byte-budget');
    await fs.mkdir(root, { recursive: true });
    const payload = Buffer.alloc(3 * 1024 * 1024, 7);
    for (const name of ['a.bin', 'b.bin']) await fs.writeFile(path.join(root, name), payload);
    const store = await import('../pi-package-store.js');
    const originalOpen = fs.open.bind(fs);
    let opens = 0;
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      if (String(args[0]).includes('fingerprint-byte-budget')) opens += 1;
      return originalOpen(...args);
    });
    try {
      await expect(store.__testing.fingerprintPiPackageTree(root, {
        maxEntries: 100,
        maxBytes: 4 * 1024 * 1024,
        maxDurationMs: 10_000,
      })).rejects.toMatchObject({
        name: 'PiPackageSnapshotLimitError', scope: 'package', reason: 'bytes',
      });
      expect(opens).toBe(0);
    } finally {
      openSpy.mockRestore();
    }
  });

  // 测试价值：证明并发读取仍存在，但按字节分批，缓冲区不会随文件数线性增长。
  // Bug 依据：旧的 8 路按文件计数并发会同时缓冲 5 个 3 MiB 文件。
  // 覆盖缺口：上面的 byte 用例只证明提前失败，不证明正常路径的缓冲上限。
  // 最小失败输入：5 个 3 MiB 文件 + 8 MiB 在途上限（最多 2 个同时在途）；tier：unit。
  it('bounds buffered bytes while keeping file reads concurrent', async () => {
    const root = path.join(runtime.userData, 'fingerprint-inflight-budget');
    await fs.mkdir(root, { recursive: true });
    const payload = Buffer.alloc(3 * 1024 * 1024, 9);
    for (let index = 0; index < 5; index += 1) {
      await fs.writeFile(path.join(root, `part-${index}.bin`), payload);
    }
    const store = await import('../pi-package-store.js');
    const originalOpen = fs.open.bind(fs);
    let active = 0;
    let maxActive = 0;
    const openSpy = vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      if (!String(args[0]).includes('fingerprint-inflight-budget')) return originalOpen(...args);
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise<void>((resolve) => setImmediate(resolve));
      try {
        return await originalOpen(...args);
      } finally {
        active -= 1;
      }
    });
    try {
      await expect(store.__testing.fingerprintPiPackageTree(root, {
        maxEntries: 100,
        maxBytes: 64 * 1024 * 1024,
        maxDurationMs: 10_000,
      })).resolves.toEqual(expect.any(String));
      expect(maxActive).toBeGreaterThan(1);
      expect(maxActive).toBeLessThanOrEqual(2);
    } finally {
      openSpy.mockRestore();
    }
  });

  // 测试价值：证明遍历中途失败（越界链接/预算/读取失败）时会先停发新读取、逐个等已启动的读取
  // 关闭句柄，再向调用方抛错，避免调用方清理或复用快照时仍有句柄在读同一目录。
  // Bug 依据：Greptile 在 #14929 指出 visit 抛错会跳过后面的完成等待，已启动的读取仍在运行；
  // 批次级 Promise.all 还会在首个读取失败时提前结束，把同批其余读取留在后台。
  // 覆盖缺口：byte / in-flight 用例只覆盖打开前的预算，不覆盖失败后的收尾。
  // 最小失败输入：40 个小文件 + 只容得下首批的 maxEntries + 一个先失败的读取；tier：unit。
  it('settles started reads before surfacing a walk failure', async () => {
    const root = path.join(runtime.userData, 'fingerprint-failure-drain');
    await fs.mkdir(root, { recursive: true });
    for (let index = 0; index < 40; index += 1) {
      await fs.writeFile(path.join(root, `f-${String(index).padStart(2, '0')}.txt`), 'x');
    }
    const store = await import('../pi-package-store.js');
    const originalOpen = fs.open.bind(fs);
    let opened = 0;
    let openHandles = 0;
    const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (...args) => {
      const handle = await originalOpen(...args);
      if (!String(args[0]).includes('fingerprint-failure-drain')) return handle;
      const failsFast = String(args[0]).endsWith('f-00.txt');
      opened += 1;
      openHandles += 1;
      const originalRead = handle.read.bind(handle);
      const originalClose = handle.close.bind(handle);
      return {
        stat: (...statArgs: Parameters<typeof handle.stat>) => handle.stat(...statArgs),
        read: async (...readArgs: Parameters<typeof handle.read>) => {
          // One read rejects early while its batch siblings are still open; a
          // batch-level Promise.all would settle there and leave them running.
          // real-wait: 需要部分读取先失败、其余仍在途，才能验证失败路径逐个等句柄关闭。
          await new Promise((resolve) => setTimeout(resolve, failsFast ? 50 : 150));
          if (failsFast) throw new Error('simulated read failure');
          return originalRead(...readArgs);
        },
        close: async (...closeArgs: Parameters<typeof handle.close>) => {
          openHandles -= 1;
          return originalClose(...closeArgs);
        },
      } as Awaited<ReturnType<typeof fs.open>>;
    }) as typeof fs.open);
    try {
      await expect(store.__testing.fingerprintPiPackageTree(root, {
        maxEntries: 33,
        maxBytes: 64 * 1024 * 1024,
        maxDurationMs: 10_000,
      })).rejects.toThrow();
      expect(opened).toBeGreaterThan(0);
      expect(openHandles).toBe(0);
    } finally {
      openSpy.mockRestore();
    }
  });

  // 测试价值：直接测生产入口 fingerprintPiPackageTree；文件在读取期间被追加时，
  // 必须在预留字节处停止并由 after stat 拒绝，不再缓冲新增内容。
  // Bug 依据：Greptile 在 #13048 指出读取循环按 before.size 预留预算却读到 EOF。
  // 覆盖缺口：上面的 byte / in-flight 用例只覆盖打开前的预算，不覆盖打开后文件增长。
  // 最小失败输入：512 KiB 文件在第一次 read 后被追加 1 MiB；旧实现会读到 1.5 MiB。
  // tier：unit（进程内 fs.open spy，无真实等待）。
  it('stops at the reserved size when a file grows during fingerprinting', async () => {
    const root = path.join(runtime.userData, 'fingerprint-growing-file');
    await fs.mkdir(root, { recursive: true });
    const originalSize = 512 * 1024;
    const growingFile = path.join(root, 'growing.bin');
    await fs.writeFile(growingFile, Buffer.alloc(originalSize, 5));
    const store = await import('../pi-package-store.js');
    const originalOpen = fs.open.bind(fs);
    let bytesRead = 0;
    let grown = false;
    const openSpy = vi.spyOn(fs, 'open').mockImplementation((async (...args) => {
      const handle = await originalOpen(...args);
      if (!String(args[0]).includes('fingerprint-growing-file')) return handle;
      const originalRead = handle.read.bind(handle);
      return {
        stat: (...statArgs: Parameters<typeof handle.stat>) => handle.stat(...statArgs),
        read: async (...readArgs: Parameters<typeof handle.read>) => {
          const result = await originalRead(...readArgs);
          bytesRead += result.bytesRead;
          if (!grown && result.bytesRead > 0) {
            grown = true;
            await fs.appendFile(growingFile, Buffer.alloc(1024 * 1024, 6));
          }
          return result;
        },
        close: (...closeArgs: Parameters<typeof handle.close>) => handle.close(...closeArgs),
      } as Awaited<ReturnType<typeof fs.open>>;
    }) as typeof fs.open);
    try {
      await expect(store.__testing.fingerprintPiPackageTree(root, {
        maxEntries: 100,
        maxBytes: 64 * 1024 * 1024,
        maxDurationMs: 10_000,
      })).rejects.toThrow('Pi extension package changed while fingerprinting');
      expect(grown).toBe(true);
      expect(bytesRead).toBe(originalSize);
    } finally {
      openSpy.mockRestore();
    }
  });
});
