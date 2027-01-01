import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { __resetHookRuntimeCacheForTest, hasSystemNode } from '../hook-runtimes.js';
import { configurePreRunPosixLauncher, executePreRunHook } from '../pre-run-hook.js';

configurePreRunPosixLauncher(path.resolve('native/posix-scope-launcher/dist', `${process.platform}-${process.arch}`, 'cindy-posix-scope-launcher'));

const hungStatTargets = new Set<string>();
const deferredStatTargets = new Set<string>();
const pendingHungResolvers: Array<() => void> = [];
const pendingDeferredResolvers: Array<() => void> = [];
let hungStatCallCount = 0;

vi.mock('../posix-scoped-process.js', async () => {
  const { spawn } = await import('node:child_process');
  return {
    spawnPosixScopedProcess: (options: { file: string; args: string[]; cwd?: string; env?: NodeJS.ProcessEnv }) => {
      const child = spawn(options.file, options.args, {
        cwd: options.cwd,
        env: options.env,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      let exited = false;
      child.once('exit', () => {
        exited = true;
      });
      return {
        child,
        scopeEmpty: () => exited,
        terminate: (settled: (confirmed: boolean) => void) => {
          if (exited) {
            settled(true);
            return;
          }
          child.once('exit', () => settled(true));
          child.kill('SIGKILL');
        },
      };
    },
  };
});

vi.mock('node:fs/promises', async (importOriginal) => {
  const fs = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...fs,
    stat: async (file: string) => {
      if (deferredStatTargets.has(file)) {
        await new Promise<void>((resolve) => {
          pendingDeferredResolvers.push(resolve);
        });
      }
      if (hungStatTargets.has(file)) {
        hungStatCallCount += 1;
        await new Promise<void>((resolve) => {
          pendingHungResolvers.push(resolve);
        });
        const err = new Error('not installed') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      if (file === '/opt/homebrew/bin/node' || file === '/usr/local/bin/node') {
        const err = new Error('not installed') as NodeJS.ErrnoException;
        err.code = 'ENOENT';
        throw err;
      }
      return fs.stat(file);
    },
  };
});

function installPosixNodeShim(dir: string, body = `#!/bin/sh\nexec "${process.execPath}" "$@"\n`): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, 'node'), body, { mode: 0o755 });
}

describe('hasSystemNode runtime parity', () => {
  let root: string;
  let emptyPathDir: string;
  let fakeHome: string;

  beforeEach(() => {
    root = mkdtempSync(path.join(os.tmpdir(), 'cindy-hook-runtime-'));
    emptyPathDir = path.join(root, 'empty-path');
    fakeHome = path.join(root, 'home');
    mkdirSync(emptyPathDir, { recursive: true });
    mkdirSync(fakeHome, { recursive: true });
    __resetHookRuntimeCacheForTest();
  });

  afterEach(() => {
    hungStatTargets.clear();
    deferredStatTargets.clear();
    hungStatCallCount = 0;
    while (pendingHungResolvers.length > 0) {
      pendingHungResolvers.pop()?.();
    }
    while (pendingDeferredResolvers.length > 0) {
      pendingDeferredResolvers.pop()?.();
    }
    Reflect.deleteProperty(process.versions, 'electron');
    __resetHookRuntimeCacheForTest();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  });

  describe.skipIf(process.platform === 'win32')('POSIX Electron Desktop fallback resolution', () => {
    beforeEach(() => {
      Object.defineProperty(process.versions, 'electron', { configurable: true, value: 'test' });
    });

    it.each([
      ['mise shims', ['.local', 'share', 'mise', 'shims']],
      ['mise legacy shims', ['.mise', 'shims']],
      ['mise installs', ['.local', 'share', 'mise', 'installs', 'node', '22.15.0', 'bin']],
      ['nvm versions', ['.nvm', 'versions', 'node', 'v22.14.0', 'bin']],
      ['nvm current', ['.nvm', 'current', 'bin']],
      ['volta', ['.volta', 'bin']],
      ['fnm current', ['.fnm', 'current', 'bin']],
      ['fnm xdg default alias', ['.local', 'share', 'fnm', 'aliases', 'default', 'bin']],
      ['asdf shims', ['.asdf', 'shims']],
    ])('detects Node installed only in %s and matches executePreRunHook', async (_label, segments) => {
      installPosixNodeShim(path.join(fakeHome, ...segments));
      const env: NodeJS.ProcessEnv = { PATH: emptyPathDir, HOME: fakeHome };

      await expect(hasSystemNode({ forceProbe: true, env })).resolves.toBe(true);

      const script = path.join(root, 'check.mjs');
      writeFileSync(script, 'process.exit(2);\n', 'utf8');
      const run = await executePreRunHook({
        command: `node '${script}'`,
        env,
        cwd: root,
        stdinPayload: {
          event: 'schedule-pre-run',
          scheduleId: 's1',
          scheduleName: 'parity',
          runId: 'r1',
          firedAt: Date.now(),
        },
      });
      expect(run).toMatchObject({ decision: 'skip', exitCode: 2 });
    });

    it('uses os.homedir fallback when env.HOME is unset', async () => {
      vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
      installPosixNodeShim(path.join(fakeHome, '.local', 'share', 'mise', 'shims'));
      const env: NodeJS.ProcessEnv = { PATH: emptyPathDir };

      await expect(hasSystemNode({ forceProbe: true, env })).resolves.toBe(true);
    });

    it('probes in workingDir so project-scoped shims succeed and rejects missing explicit cwd', async () => {
      const projectDir = path.join(root, 'project');
      mkdirSync(projectDir, { recursive: true });
      writeFileSync(path.join(projectDir, '.mise.toml'), '[tools]\nnode = "22"\n', 'utf8');
      installPosixNodeShim(
        path.join(fakeHome, '.local', 'share', 'mise', 'shims'),
        `#!/bin/sh\nif [ -f .mise.toml ]; then exec "${process.execPath}" "$@"; fi\nexit 1\n`,
      );
      vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
      const env: NodeJS.ProcessEnv = { PATH: emptyPathDir, HOME: fakeHome };

      await expect(hasSystemNode({ forceProbe: true, env, cwd: projectDir })).resolves.toBe(true);
      await expect(hasSystemNode({ forceProbe: true, env, cwd: fakeHome })).resolves.toBe(false);

      writeFileSync(path.join(fakeHome, '.mise.toml'), '[tools]\nnode = "22"\n', 'utf8');
      await expect(
        hasSystemNode({ forceProbe: true, env, cwd: path.join(root, 'missing-working-dir') }),
      ).rejects.toMatchObject({ code: 'HOOK_WORKDIR_UNAVAILABLE' });

      vi.spyOn(os, 'homedir').mockReturnValue(path.join(root, 'missing-home'));
      await expect(
        hasSystemNode({ forceProbe: true, env }),
      ).rejects.toMatchObject({ code: 'HOOK_WORKDIR_UNAVAILABLE' });
    });

    it('returns false when Node is missing everywhere or shim exits non-zero', async () => {
      const env: NodeJS.ProcessEnv = { PATH: emptyPathDir, HOME: fakeHome };
      await expect(hasSystemNode({ forceProbe: true, env })).resolves.toBe(false);

      installPosixNodeShim(path.join(fakeHome, '.local', 'share', 'mise', 'shims'), '#!/bin/sh\nexit 1\n');
      await expect(hasSystemNode({ forceProbe: true, env })).resolves.toBe(false);
    });

    it('preserves trailing whitespace in POSIX cwd for project-scoped shims', async () => {
      const spacedProjectDir = path.join(root, 'project-with-space ');
      mkdirSync(spacedProjectDir, { recursive: true });
      writeFileSync(path.join(spacedProjectDir, '.mise.toml'), '[tools]\nnode = "22"\n', 'utf8');
      installPosixNodeShim(
        path.join(fakeHome, '.local', 'share', 'mise', 'shims'),
        `#!/bin/sh\nif [ -f .mise.toml ]; then exec "${process.execPath}" "$@"; fi\nexit 1\n`,
      );
      vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
      const env: NodeJS.ProcessEnv = { PATH: emptyPathDir, HOME: fakeHome };

      await expect(hasSystemNode({ forceProbe: true, env, cwd: spacedProjectDir })).resolves.toBe(true);
    });

    it('throws HOOK_WORKDIR_UNAVAILABLE when cwd passes stat but lacks search permission', async () => {
      if (typeof process.getuid === 'function' && process.getuid() === 0) return;
      const lockedDir = path.join(root, 'locked-project');
      mkdirSync(lockedDir, { recursive: true });
      installPosixNodeShim(path.join(fakeHome, '.local', 'share', 'mise', 'shims'));
      chmodSync(lockedDir, 0o600);
      try {
        await expect(
          hasSystemNode({ forceProbe: true, env: { PATH: emptyPathDir, HOME: fakeHome }, cwd: lockedDir }),
        ).rejects.toMatchObject({ code: 'HOOK_WORKDIR_UNAVAILABLE' });
      } finally {
        chmodSync(lockedDir, 0o755);
      }
    });

    it('fails closed with HOOK_WORKDIR_UNAVAILABLE instead of false missing-Node when cwd stat times out', async () => {
      const stalledProjectDir = path.join(root, 'stalled-project');
      mkdirSync(stalledProjectDir, { recursive: true });
      writeFileSync(path.join(fakeHome, '.mise.toml'), '[tools]\nnode = "22"\n', 'utf8');
      installPosixNodeShim(
        path.join(fakeHome, '.local', 'share', 'mise', 'shims'),
        `#!/bin/sh\nif [ -f .mise.toml ]; then exec "${process.execPath}" "$@"; fi\nexit 1\n`,
      );
      vi.spyOn(os, 'homedir').mockReturnValue(fakeHome);
      hungStatTargets.add(stalledProjectDir);
      const env: NodeJS.ProcessEnv = { PATH: emptyPathDir, HOME: fakeHome };
      const startedAt = Date.now();

      await expect(
        hasSystemNode({ forceProbe: true, env, cwd: stalledProjectDir, timeoutMs: 250 }),
      ).rejects.toMatchObject({ code: 'HOOK_WORKDIR_UNAVAILABLE' });
      expect(Date.now() - startedAt).toBeLessThan(1_000);

      const healthyProjectDir = path.join(root, 'healthy-project');
      mkdirSync(healthyProjectDir, { recursive: true });
      writeFileSync(path.join(healthyProjectDir, '.mise.toml'), '[tools]\nnode = "22"\n', 'utf8');
      await expect(
        hasSystemNode({ forceProbe: true, env, cwd: healthyProjectDir, timeoutMs: 1_500 }),
      ).resolves.toBe(true);
    });

    it('invalidates stale cached PATH lookup on forced probe so executePreRunHook uses fallback immediately', async () => {
      const transientPathDir = path.join(root, 'transient-bin');
      const miseDir = path.join(fakeHome, '.local', 'share', 'mise', 'shims');
      installPosixNodeShim(transientPathDir);
      installPosixNodeShim(miseDir);
      const env: NodeJS.ProcessEnv = { PATH: transientPathDir, HOME: fakeHome };
      const script = path.join(root, 'check.mjs');
      writeFileSync(script, 'process.exit(2);\n', 'utf8');

      const firstRun = await executePreRunHook({
        command: `node '${script}'`,
        env,
        cwd: root,
        stdinPayload: {
          event: 'schedule-pre-run',
          scheduleId: 's-cache',
          scheduleName: 'cache-parity',
          runId: 'r1',
          firedAt: Date.now(),
        },
      });
      expect(firstRun).toMatchObject({ decision: 'skip', exitCode: 2 });

      rmSync(path.join(transientPathDir, 'node'));
      await expect(hasSystemNode({ forceProbe: true, env })).resolves.toBe(true);

      const secondRun = await executePreRunHook({
        command: `node '${script}'`,
        env,
        cwd: root,
        stdinPayload: {
          event: 'schedule-pre-run',
          scheduleId: 's-cache',
          scheduleName: 'cache-parity',
          runId: 'r2',
          firedAt: Date.now(),
        },
      });
      expect(secondRun).toMatchObject({ decision: 'skip', exitCode: 2 });
    });

    it('bounds and deduplicates repeated probes and preserves both short and long caller deadlines', async () => {
      const hungDir = path.join(root, 'hung-mount');
      hungStatTargets.add(path.join(hungDir, 'node'));
      const hungEnv: NodeJS.ProcessEnv = { PATH: hungDir, HOME: fakeHome };

      const slowCaller = hasSystemNode({ forceProbe: true, env: hungEnv, timeoutMs: 3_000 });
      const fastStart = Date.now();
      const fastResult = await hasSystemNode({ forceProbe: true, env: hungEnv, timeoutMs: 200 });
      const fastElapsed = Date.now() - fastStart;

      expect(fastResult).toBe(false);
      expect(fastElapsed).toBeLessThan(1_000);
      expect(hungStatCallCount).toBe(1);

      while (pendingHungResolvers.length > 0) {
        pendingHungResolvers.pop()?.();
      }
      await expect(slowCaller).resolves.toBe(false);

      const slowMiseDir = path.join(fakeHome, '.local', 'share', 'mise', 'shims');
      installPosixNodeShim(slowMiseDir);
      deferredStatTargets.add(path.join(slowMiseDir, 'node'));
      const slowEnv: NodeJS.ProcessEnv = { PATH: emptyPathDir, HOME: fakeHome };

      const shortFirst = hasSystemNode({ forceProbe: true, env: slowEnv, timeoutMs: 120 });
      await expect(shortFirst).resolves.toBe(false);
      const staggeredSecond = hasSystemNode({ forceProbe: true, env: slowEnv, timeoutMs: 1_500 });
      while (pendingDeferredResolvers.length > 0) {
        pendingDeferredResolvers.pop()?.();
      }
      await expect(staggeredSecond).resolves.toBe(true);
    });
  });

  describe.runIf(process.platform === 'win32')('Windows Electron Desktop probe', () => {
    beforeEach(() => {
      Object.defineProperty(process.versions, 'electron', { configurable: true, value: 'test' });
    });

    it('detects portable node.cmd in cwd without it being on PATH and returns false when absent', async () => {
      const workspaceDir = path.join(root, 'win-workspace');
      mkdirSync(workspaceDir, { recursive: true });
      const env: NodeJS.ProcessEnv = {
        PATH: emptyPathDir,
        PATHEXT: '.COM;.EXE;.BAT;.CMD',
        ComSpec: process.env.ComSpec,
        SystemRoot: process.env.SystemRoot,
      };
      await expect(hasSystemNode({ forceProbe: true, env, cwd: workspaceDir })).resolves.toBe(false);

      writeFileSync(path.join(workspaceDir, 'node.cmd'), `@echo off\r\n"${process.execPath}" %*\r\n`, 'utf8');
      await expect(hasSystemNode({ forceProbe: true, env, cwd: workspaceDir })).resolves.toBe(true);
    });
  });

  it('uses Node Host process.execPath fallback when running outside Electron with an empty PATH', async () => {
    const env: NodeJS.ProcessEnv = process.platform === 'win32'
      ? {
          PATH: emptyPathDir,
          PATHEXT: '.COM;.EXE;.BAT;.CMD',
          ComSpec: process.env.ComSpec,
          SystemRoot: process.env.SystemRoot,
        }
      : { PATH: emptyPathDir, HOME: fakeHome };

    await expect(hasSystemNode({ forceProbe: true, env })).resolves.toBe(true);
  });

  it('does not pollute the default probe cache with scoped probes', async () => {
    expect(await hasSystemNode({ forceProbe: true })).toBe(true);
    Object.defineProperty(process.versions, 'electron', { configurable: true, value: 'test' });
    const missingEnv: NodeJS.ProcessEnv = process.platform === 'win32'
      ? {
          PATH: emptyPathDir,
          PATHEXT: '.COM;.EXE;.BAT;.CMD',
          ComSpec: process.env.ComSpec,
          SystemRoot: process.env.SystemRoot,
        }
      : { PATH: emptyPathDir, HOME: fakeHome };
    expect(await hasSystemNode({ env: missingEnv, fallbackDirs: [] })).toBe(false);
    expect(await hasSystemNode()).toBe(true);
  });
});
