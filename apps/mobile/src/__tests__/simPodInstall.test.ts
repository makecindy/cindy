import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { Writable } from 'node:stream';
import { afterAll, describe, expect, it, vi } from 'vitest';
// eslint-disable-next-line import/no-relative-packages -- dev 脚本模块,不在 src 下
import {
  inspectIOSBuildTools,
  podInstallBounded,
  runPodInstallOnce,
  withPodInstallLock,
  withUserCargoOnPath,
  withUserGemPodOnPath,
} from '../../scripts/sim-pod-install.mjs';

const posixOnly = process.platform === 'win32' ? describe.skip : describe;

const tempDirs: string[] = [];

function fakePod(script: string): string {
  const dir = mkdtempSync(join(tmpdir(), 'sim-pod-test-'));
  tempDirs.push(dir);
  const bin = join(dir, 'pod');
  writeFileSync(bin, `#!/bin/sh\n${script}\n`);
  chmodSync(bin, 0o755);
  return bin;
}

function sink(): Writable {
  return new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

posixOnly('sim-pod-install bounded runner', () => {
  it('resolves when pod install succeeds', async () => {
    const podBin = fakePod('echo ok; exit 0');
    await expect(runPodInstallOnce({
      iosDir: tmpdir(), podBin, idleTimeoutMs: 15_000, stdout: sink(), stderr: sink(),
    })).resolves.toBeUndefined();
  });

  it('SIGKILLs the whole hung process group, including children holding the pipes', { timeout: 15_000 }, async () => {
    const podBin = fakePod('sleep 30 &\nsleep 31');
    const startedAt = Date.now();
    await expect(runPodInstallOnce({
      iosDir: tmpdir(), podBin, idleTimeoutMs: 500, stdout: sink(), stderr: sink(),
    })).rejects.toMatchObject({ idleKilled: true });
    expect(Date.now() - startedAt).toBeLessThan(10_000);
  });

  it('does NOT kill a slow-but-progressing download (output keeps resetting the watchdog)', { timeout: 20_000 }, async () => {
    const podBin = fakePod('i=0; while [ $i -lt 40 ]; do echo tick; sleep 0.1; i=$((i+1)); done; exit 0');
    await expect(runPodInstallOnce({
      iosDir: tmpdir(), podBin, idleTimeoutMs: 3_000, stdout: sink(), stderr: sink(),
    })).resolves.toBeUndefined();
  });

  it('falls back to --repo-update once when the local-specs attempt fails', async () => {
    const podBin = fakePod('case "$*" in *--repo-update*) exit 0;; *) echo miss >&2; exit 1;; esac');
    const lockRoot = mkdtempSync(join(tmpdir(), 'sim-pod-lock-'));
    tempDirs.push(lockRoot);
    const warnings: string[] = [];
    await expect(podInstallBounded({
      iosDir: tmpdir(), podBin, idleTimeoutMs: 15_000, lockDir: join(lockRoot, 'pod.lock'),
      log: { warn: (message: string) => warnings.push(message) },
    })).resolves.toBeUndefined();
    expect(warnings.join('\n')).toContain('--repo-update');
  });

  it('surfaces a missing CocoaPods binary as podMissing with install guidance', async () => {
    const lockRoot = mkdtempSync(join(tmpdir(), 'sim-pod-lock-'));
    tempDirs.push(lockRoot);
    await expect(podInstallBounded({
      iosDir: tmpdir(), podBin: '/nonexistent/pod-not-here', idleTimeoutMs: 2_000,
      lockDir: join(lockRoot, 'pod.lock'), log: { warn: () => {} },
    })).rejects.toMatchObject({ podMissing: true });
  });
});

describe('withUserGemPodOnPath', () => {
  const missing = () => { throw Object.assign(new Error('spawn pod ENOENT'), { code: 'ENOENT' }); };
  const env = { PATH: '/usr/bin' } as unknown as NodeJS.ProcessEnv;
  const gemDir = join('/home/test', '.gem', 'ruby', '2.6.0');
  const gemBin = join(gemDir, 'bin');

  it('appends the user gem bin when pod is only installed there, without shadowing PATH', () => {
    const run = vi.fn((command: string) => (command === 'ruby' ? `${gemDir}\n` : missing()));
    const result = withUserGemPodOnPath({ env, run: run as never, exists: (path) => path === join(gemBin, 'pod') });
    expect(result).toEqual({ PATH: `${env.PATH}${delimiter}${gemBin}` });
    expect(env.PATH).toBe('/usr/bin');
  });

  it('keeps the environment when pod is already on PATH, without asking Ruby', () => {
    const run = vi.fn(() => '1.17.0');
    expect(withUserGemPodOnPath({ env, run: run as never, exists: () => true })).toBe(env);
    expect(run).toHaveBeenCalledOnce();
  });

  it('keeps a broken PATH pod visible instead of masking it with the user gem copy', () => {
    const run = vi.fn(() => { throw Object.assign(new Error('boom'), { status: 1 }); });
    expect(withUserGemPodOnPath({ env, run: run as never, exists: () => true })).toBe(env);
    expect(run).toHaveBeenCalledOnce();
  });

  it.each([
    ['Ruby is unavailable', () => missing(), true],
    ['Ruby prints no directory', () => '', true],
    ['the user gem directory has no pod', () => gemDir, false],
  ])('keeps the environment when %s', (_case, ruby, podExists) => {
    const run = vi.fn((command: string) => (command === 'ruby' ? ruby() : missing()));
    expect(withUserGemPodOnPath({ env, run: run as never, exists: () => podExists })).toBe(env);
  });

  it('lets the preflight find pod through the resolved PATH', () => {
    const run = vi.fn((command: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
      if (command === 'ruby') return gemDir;
      if (command === 'pod' && !options.env.PATH?.includes(gemBin)) return missing();
      return '';
    });
    const resolved = withUserGemPodOnPath({ env, run: run as never, exists: () => true });
    expect(inspectIOSBuildTools({ env: resolved, run: run as never }).healthy).toBe(true);
    expect(inspectIOSBuildTools({ env, run: run as never }).checks.at(-1)).toEqual({ tool: 'pod', healthy: false, code: 'missing' });
  });
});

describe('withUserCargoOnPath', () => {
  const missing = () => { throw Object.assign(new Error('spawn cargo ENOENT'), { code: 'ENOENT' }); };
  const homeDir = join('/home', 'test');
  const defaultCargoBinDir = join(homeDir, '.cargo', 'bin');
  const env = { PATH: '/usr/bin' } as unknown as NodeJS.ProcessEnv;

  it.each([
    { label: 'default ~/.cargo/bin on POSIX', platform: 'darwin' as const, extraEnv: {}, expectedDir: defaultCargoBinDir, binName: 'cargo' },
    { label: 'explicit CARGO_HOME on POSIX', platform: 'darwin' as const, extraEnv: { CARGO_HOME: join('/opt', 'cargo') }, expectedDir: join('/opt', 'cargo', 'bin'), binName: 'cargo' },
    { label: 'default ~/.cargo/bin on Windows', platform: 'win32' as const, extraEnv: {}, expectedDir: defaultCargoBinDir, binName: 'cargo.exe' },
  ])('appends $label when cargo is missing from PATH', ({ platform, extraEnv, expectedDir, binName }) => {
    const input = { ...env, ...extraEnv } as NodeJS.ProcessEnv;
    const result = withUserCargoOnPath({
      env: input,
      run: missing as never,
      exists: (p) => p === join(expectedDir, binName),
      homeDir,
      platform,
    });
    expect(result).toEqual({ ...input, PATH: `${env.PATH}${delimiter}${expectedDir}` });
    expect(input.PATH).toBe('/usr/bin');
  });

  it.each([
    ['cargo is already on PATH', env, () => 'cargo 1.88.0', true, 1],
    ['CARGO env var is explicitly set', { ...env, CARGO: '/custom/cargo' }, missing, true, 0],
    ['PATH cargo fails with non-ENOENT', env, () => { throw Object.assign(new Error('broken'), { status: 1 }); }, true, 1],
    ['user cargo binary does not exist', env, missing, false, 1],
  ])('keeps env unchanged when %s', (_label, input, runImpl, binExists, expectedCalls) => {
    const run = vi.fn(runImpl);
    const result = withUserCargoOnPath({
      env: input as NodeJS.ProcessEnv,
      run: run as never,
      exists: () => binExists,
      homeDir,
      platform: 'darwin',
    });
    expect(result).toBe(input);
    expect(run).toHaveBeenCalledTimes(expectedCalls);
  });
});

describe('withPodInstallLock', () => {
  it('serializes concurrent callers on the same lockDir and cleans up afterward', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sim-pod-lock-serial-'));
    tempDirs.push(root);
    const lockDir = join(root, 'pod-install.lock');
    const order: string[] = [];
    const logs: string[] = [];
    let releaseFirst!: () => void;
    let firstEntered!: () => void;
    const firstReady = new Promise<void>((r) => { firstEntered = r; });
    const firstGate = new Promise<void>((r) => { releaseFirst = r; });

    const first = withPodInstallLock(async () => {
      order.push('first:start');
      firstEntered();
      await firstGate;
      order.push('first:end');
      return 'one';
    }, { lockDir, pollIntervalMs: 5, log: { log: (m) => logs.push(m), warn: (m) => logs.push(m) } });

    await firstReady;
    const second = withPodInstallLock(async () => {
      order.push('second:start');
      return 'two';
    }, { lockDir, pollIntervalMs: 5, log: { log: (m) => logs.push(m), warn: (m) => logs.push(m) } });

    await vi.waitFor(() => expect(logs.some((m) => m.includes('等待释放 CocoaPods 缓存锁'))).toBe(true));
    expect(order).toEqual(['first:start']);
    releaseFirst();

    await expect(Promise.all([first, second])).resolves.toEqual(['one', 'two']);
    expect(order).toEqual(['first:start', 'first:end', 'second:start']);
    expect(existsSync(lockDir)).toBe(false);
  });

  it('reclaims a stale lock left by a dead process and releases even when fn throws', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sim-pod-lock-stale-'));
    tempDirs.push(root);
    const lockDir = join(root, 'pod-install.lock');
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: 999_999, token: 'dead-token' }));

    await expect(withPodInstallLock(async () => {
      throw new Error('pod boom');
    }, {
      lockDir,
      pollIntervalMs: 5,
      isPidAlive: (pid) => pid !== 999_999,
      log: { log: () => {}, warn: () => {} },
    })).rejects.toThrow('pod boom');
    expect(existsSync(lockDir)).toBe(false);
  });

  it('fails with holder PID when a live process holds the lock past timeoutMs', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sim-pod-lock-timeout-'));
    tempDirs.push(root);
    const lockDir = join(root, 'pod-install.lock');
    mkdirSync(lockDir, { recursive: true });
    writeFileSync(join(lockDir, 'owner.json'), JSON.stringify({ pid: 4242, token: 'live-token' }));

    await expect(withPodInstallLock(async () => 'never', {
      lockDir,
      timeoutMs: 25,
      pollIntervalMs: 5,
      isPidAlive: () => true,
      log: { log: () => {}, warn: () => {} },
    })).rejects.toThrow(/等待 CocoaPods 缓存锁超时.*4242/);
    expect(existsSync(lockDir)).toBe(true);
  });

  it('records the detached pod PID while the install is running', async () => {
    const root = mkdtempSync(join(tmpdir(), 'sim-pod-lock-child-'));
    tempDirs.push(root);
    const lockDir = join(root, 'pod-install.lock');
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const entered = withPodInstallLock(async ({ setProcessPid }) => {
      setProcessPid(9876);
      expect(JSON.parse(readFileSync(join(lockDir, 'owner.json'), 'utf8')).pid).toBe(9876);
      await gate;
    }, { lockDir, pollIntervalMs: 5, log: { log: () => {}, warn: () => {} } });
    await vi.waitFor(() => expect(existsSync(join(lockDir, 'owner.json'))).toBe(true));
    release();
    await entered;
    expect(existsSync(lockDir)).toBe(false);
  });

  it('passes a no-op PID updater when locking is disabled', async () => {
    const updater = vi.fn();
    await expect(withPodInstallLock(async ({ setProcessPid }) => {
      setProcessPid(1234);
      updater();
      return 'unlocked';
    }, { lockDir: null })).resolves.toBe('unlocked');
    expect(updater).toHaveBeenCalledOnce();
  });

});
