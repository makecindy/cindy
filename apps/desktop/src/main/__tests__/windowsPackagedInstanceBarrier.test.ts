import { execFileSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { EventEmitter } from 'node:events';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Writable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const helperFault = vi.hoisted(() => ({
  scriptPrefix: '',
  onSpawn: null as ((child: ChildProcess) => void) | null,
  spawnOverride: null as ((command: string, args: readonly string[], options: SpawnOptions) => ChildProcess) | null,
}));
vi.mock('node:child_process', async () => {
  const actual = await vi.importActual<typeof import('node:child_process')>('node:child_process');
  return {
    ...actual,
    spawn: (command: string, args: readonly string[], options: import('node:child_process').SpawnOptions) => {
      if (helperFault.spawnOverride) {
        return helperFault.spawnOverride(command, args, options);
      }
      const child = actual.spawn(
        command,
        helperFault.scriptPrefix
          ? [...args.slice(0, -1), `${helperFault.scriptPrefix}\n${args.at(-1)}`]
          : args,
        options,
      );
      helperFault.onSpawn?.(child);
      return child;
    },
  };
});

import {
  acquireWindowsPackagedInstanceBarrier,
  type WindowsPackagedInstanceBarrierLease,
  __testing,
} from '../windowsPackagedInstanceBarrier.js';
import { windowsProfileWindow } from '../utils/pinnedDirectory.js';
import { createSharedBarrierGuard } from '../worktree/legacyRuntimeGuard.js';

describe('windowsPackagedInstanceBarrier', () => {
  it('parses only complete helper statuses', () => {
    expect(__testing.parseBarrierStatus('{"status":"started"}')).toEqual({
      status: 'started',
    });
    expect(__testing.parseBarrierStatus('{"status":"locked"}')).toEqual({
      status: 'locked',
    });
    expect(__testing.parseBarrierStatus('{"status":"acquired"}')).toEqual({
      status: 'acquired',
    });
    expect(__testing.parseBarrierStatus('{"status":"busy"}')).toEqual({ status: 'busy' });
    expect(__testing.parseBarrierStatus('{"status":"occupied","pid":4242}')).toEqual({
      status: 'occupied',
      pid: 4242,
    });
    expect(() => __testing.parseBarrierStatus('{"status":"occupied","pid":0}')).toThrow(
      'invalid status',
    );
  });

  it('uses Electron ProcessSingleton names and a message-only-window probe', () => {
    expect(__testing.processSingletonNames('Cindy')).toEqual({
      mutexName: 'Local\\CindyProcessSingletonStartup',
      windowClass: 'Chrome_MessageWindow',
    });
    expect(__testing.WINDOWS_PACKAGED_INSTANCE_BARRIER_SCRIPT).toContain('FindWindowEx');
    expect(__testing.WINDOWS_PACKAGED_INSTANCE_BARRIER_SCRIPT).toContain(
      'CINDY_SINGLETON_WINDOW_CLASS',
    );
    expect(__testing.WINDOWS_PACKAGED_INSTANCE_BARRIER_SCRIPT).toContain(
      'CINDY_SINGLETON_WINDOW_TITLE',
    );
    expect(
      __testing.WINDOWS_PACKAGED_INSTANCE_BARRIER_SCRIPT.indexOf('{"status":"locked"}'),
    ).toBeLessThan(
      __testing.WINDOWS_PACKAGED_INSTANCE_BARRIER_SCRIPT.indexOf('$window = $nativeProbe::FindWindowEx('),
    );
  });

  it('waits for the helper exit after forced termination', async () => {
    const child = new EventEmitter() as EventEmitter & {
      exitCode: number | null;
      signalCode: NodeJS.Signals | null;
      kill: ReturnType<typeof vi.fn>;
    };
    child.exitCode = null;
    child.signalCode = null;
    child.kill = vi.fn(() => true);
    let finished = false;
    const waiting = __testing
      .waitForExit(child as never, 20)
      .then(() => {
        finished = true;
      });

    await vi.waitFor(() => expect(child.kill).toHaveBeenCalledOnce(), {
      timeout: 200,
      interval: 5,
    });
    expect(finished).toBe(false);
    child.exitCode = 1;
    child.emit('exit', 1, null);
    await waiting;
    expect(finished).toBe(true);
  });

  describe('when the helper is slow to start', () => {
    type Helper = EventEmitter & {
      stdin: PassThrough; stdout: PassThrough; stderr: PassThrough;
      exitCode: number | null; signalCode: NodeJS.Signals | null; kill: () => boolean;
    };
    const started = '{"status":"started"}\n{"status":"locked"}\n';
    const options = { userDataDir: 'C:\\Users\\Test\\CindySlow', programName: 'CindySlow' };
    let spawned: number[];
    let running: Helper[];
    let begun: number;

    function helpers(...answers: Array<string | null>) {
      helperFault.spawnOverride = () => {
        const answer = answers[spawned.length];
        spawned.push(performance.now() - begun);
        expect(running.filter(helper => helper.exitCode === null)).toEqual([]);
        const helper: Helper = Object.assign(new EventEmitter(), {
          stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(),
          exitCode: null, signalCode: null,
          kill() { stop(1); return true; },
        });
        const stop = (code: number) => {
          if (helper.exitCode !== null) return;
          helper.exitCode = code;
          queueMicrotask(() => helper.emit('exit', code, null));
        };
        running.push(helper);
        helper.stdin.resume().once('end', () => stop(0));
        if (answer === 'exit') queueMicrotask(() => stop(1));
        else if (answer) helper.stdout.write(answer);
        return helper as unknown as ChildProcess;
      };
    }

    async function outcome(extra: { startBy?: number } = {}) {
      const result = acquireWindowsPackagedInstanceBarrier({ ...options, ...extra })
        .then(lease => ({ lease, error: '' }), (error: Error) => ({ lease: null, error: error.message }));
      await vi.advanceTimersByTimeAsync(60_000);
      return result;
    }

    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance'] });
      spawned = [];
      running = [];
      begun = performance.now();
    });
    afterEach(() => {
      helperFault.spawnOverride = null;
      vi.useRealTimers();
    });

    it('starts it once more after stopping the first one', async () => {
      helpers(null, started + '{"status":"acquired"}\n');
      const { lease } = await outcome();
      expect(spawned).toEqual([0, 15_000]);
      expect(lease?.isHeld()).toBe(true);
      await lease?.release();
      expect(running.map(helper => helper.exitCode)).toEqual([1, 0]);
    });

    it('fails after the second one', async () => {
      helpers(null, null, started + '{"status":"acquired"}\n');
      expect(await outcome()).toEqual({ lease: null, error: 'timed out starting Windows packaged-instance barrier' });
      expect(spawned).toEqual([0, 15_000]);
    });

    it.each([
      [started + '{"status":"occupied","pid":4242}\n', 'legacy packaged instance 4242 is using shared userData'],
      ['{"status":"started"}\n{"status":"busy"}\n', 'startup barrier is busy'],
    ])('still refuses when the second one finds another Cindy (%s)', async (answer, error) => {
      helpers(null, answer);
      expect((await outcome()).error).toContain(error);
      expect(spawned).toEqual([0, 15_000]);
    });

    it('gives the second one only the time that is left', async () => {
      helpers(null, null);
      let ended = 0;
      const refused = acquireWindowsPackagedInstanceBarrier({ ...options, startBy: begun + 35_000 })
        .catch(() => { ended = performance.now() - begun; });
      await vi.advanceTimersByTimeAsync(60_000);
      await refused;
      expect(spawned).toEqual([0, 15_000]);
      expect(ended).toBe(35_000);
    });

    it('does not start it again without enough time', async () => {
      helpers(null, started + '{"status":"acquired"}\n');
      expect((await outcome({ startBy: begun + 30_000 })).error).toContain('timed out starting');
      expect(spawned).toEqual([0]);
    });

    it.each([['exit', 'exited before readiness'], ['{"status":"started"}\n', 'timed out waiting for'], [started, 'timed out probing']])(
      'does not start it again after another failure (%s)', async (answer, error) => {
        helpers(answer, started + '{"status":"acquired"}\n');
        expect((await outcome()).error).toContain(error);
        expect(spawned).toEqual([0]);
      });
  });

  it.runIf(process.platform === 'win32')(
    'holds the packaged startup mutex until release and allows a later retry',
    async () => {
      helperFault.scriptPrefix = 'function Add-Type { throw "compiler unavailable during native probe" }';
      try {
        const programName = `CindyBarrierTest${process.pid}`;
        const userDataDir = path.join(os.tmpdir(), programName);
        const first = await acquireWindowsPackagedInstanceBarrier({
          userDataDir,
          programName,
          timeoutMs: 1_000,
        });
        try {
          expect(first.isHeld()).toBe(true);
          await expect(
            acquireWindowsPackagedInstanceBarrier({
              userDataDir,
              programName,
              timeoutMs: 50,
            }),
          ).rejects.toThrow('startup barrier is busy');
        } finally {
          await first.release();
        }
        expect(first.isHeld()).toBe(false);

        const retry = await acquireWindowsPackagedInstanceBarrier({
          userDataDir,
          programName,
          timeoutMs: 1_000,
        });
        try {
          expect(retry.isHeld()).toBe(true);
        } finally {
          await retry.release();
        }
      } finally {
        helperFault.scriptPrefix = '';
      }
    },
  );

  it.runIf(process.platform === 'win32')(
    'rejects an occupied Unicode message-only window and only exempts its actual owner',
    async () => {
      const { spawn } = await vi.importActual<typeof import('node:child_process')>('node:child_process');
      const programName = `CindyBarrierWindow${process.pid}`;
      const userDataDir = path.join(os.tmpdir(), programName, '\u6d4b\u8bd5');
      const fixture = spawn(
        `${process.env.SystemRoot ?? 'C:\\Windows'}\\System32\\WindowsPowerShell\\v1.0\\powershell.exe`,
        ['-NoProfile', '-NonInteractive', '-Command', String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class CindyBarrierWindowFixture {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  private struct WndClass {
    public uint style;
    public IntPtr windowProc;
    public int classExtra;
    public int windowExtra;
    public IntPtr instance;
    public IntPtr icon;
    public IntPtr cursor;
    public IntPtr background;
    public string menuName;
    public string className;
  }
  private delegate IntPtr WindowProc(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
  private static readonly WindowProc Callback = DefWindowProc;
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern ushort RegisterClass(ref WndClass windowClass);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  private static extern IntPtr CreateWindowEx(uint exStyle, string className, string title, uint style,
    int x, int y, int width, int height, IntPtr parent, IntPtr menu, IntPtr instance, IntPtr parameter);
  [DllImport("user32.dll")]
  private static extern bool DestroyWindow(IntPtr window);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)]
  private static extern IntPtr DefWindowProc(IntPtr window, uint message, IntPtr wParam, IntPtr lParam);
  public static void Run(string title) {
    var windowClass = new WndClass {
      className = "Chrome_MessageWindow",
      windowProc = Marshal.GetFunctionPointerForDelegate(Callback)
    };
    if (RegisterClass(ref windowClass) == 0) throw new Win32Exception();
    var window = CreateWindowEx(0, windowClass.className, title, 0, 0, 0, 0, 0,
      new IntPtr(-3), IntPtr.Zero, IntPtr.Zero, IntPtr.Zero);
    if (window == IntPtr.Zero) throw new Win32Exception();
    try {
      Console.WriteLine(System.Diagnostics.Process.GetCurrentProcess().Id);
      Console.Out.Flush();
      Console.ReadLine();
    } finally { DestroyWindow(window); }
  }
}
'@
[CindyBarrierWindowFixture]::Run($env:CINDY_BARRIER_FIXTURE_TITLE)
`],
        {
          env: { ...process.env, CINDY_BARRIER_FIXTURE_TITLE: userDataDir },
          stdio: ['pipe', 'pipe', 'pipe'],
          windowsHide: true,
        },
      );
      let output = '';
      let errors = '';
      const setupSignal = AbortSignal.timeout(45_000);
      let stopWaitingForSetup = (): void => {};
      try {
        const ownerPid = await new Promise<number>((resolve, reject) => {
          const onAbort = (): void => reject(new Error('window fixture setup did not complete'));
          setupSignal.addEventListener('abort', onAbort, { once: true });
          stopWaitingForSetup = () => setupSignal.removeEventListener('abort', onAbort);
          fixture.stdout.on('data', (chunk: Buffer) => {
            output += chunk.toString();
            if (output.includes('\n')) {
              const pid = Number(output.trim());
              if (Number.isInteger(pid) && pid > 0) resolve(pid);
              else reject(new Error(`invalid fixture PID: ${output}`));
            }
          });
          fixture.stderr.on('data', (chunk: Buffer) => { errors += chunk.toString(); });
          fixture.once('error', reject);
          fixture.once('exit', (code) => reject(new Error(`window fixture exited (${code}): ${errors}`)));
        });
        stopWaitingForSetup();
        expect(ownerPid).toBe(fixture.pid);
        expect(windowsProfileWindow(userDataDir, ownerPid)).toBeGreaterThan(0n);
        expect(() => windowsProfileWindow(userDataDir, process.pid)).toThrow();
        expect(() => windowsProfileWindow(userDataDir + '-other', ownerPid)).toThrow();
        helperFault.scriptPrefix = 'function ConvertTo-Json { throw "serializer unavailable during native probe" }';
        const options = { userDataDir, programName, timeoutMs: 1_000 };
        await expect(acquireWindowsPackagedInstanceBarrier(options)).rejects.toThrow(
          `legacy packaged instance ${ownerPid} is using shared userData`,
        );
        const ownWindow = await acquireWindowsPackagedInstanceBarrier({ ...options, selfPid: ownerPid });
        try {
          expect(ownWindow.isHeld()).toBe(true);
        } finally {
          await ownWindow.release();
        }
        const verifiedClient = await acquireWindowsPackagedInstanceBarrier({
          ...options,
          verifyClientOwner: async pid => pid === ownerPid,
        });
        try {
          expect(verifiedClient.isHeld()).toBe(true);
          await expect(acquireWindowsPackagedInstanceBarrier({ ...options, timeoutMs: 100 }))
            .rejects.toThrow('startup barrier is busy');
        } finally {
          await verifiedClient.release();
        }
        await expect(acquireWindowsPackagedInstanceBarrier({ ...options, verifyClientOwner: async () => false }))
          .rejects.toThrow(`legacy packaged instance ${ownerPid} is using shared userData`);
        await expect(acquireWindowsPackagedInstanceBarrier(options)).rejects.toThrow(
          `legacy packaged instance ${ownerPid} is using shared userData`,
        );
      } finally {
        helperFault.scriptPrefix = '';
        stopWaitingForSetup();
        if (!fixture.stdin.destroyed) fixture.stdin.end('\n');
        await __testing.waitForExit(fixture);
      }
      expect(fixture.exitCode).toBe(0);
      expect(() => windowsProfileWindow(userDataDir, fixture.pid!)).toThrow();
      const afterExit = await acquireWindowsPackagedInstanceBarrier({ userDataDir, programName });
      try {
        expect(afterExit.isHeld()).toBe(true);
      } finally {
        await afterExit.release();
      }
    },
    120_000,
  );

  it('shares a single in-process barrier across concurrent, nested, releasing, and crashed leases without self-deadlock', async () => {
    const leases: Array<{ held: boolean; releaseCalls: number; finishRelease?: () => void }> = [];
    let acquireInFlightResolve: ((lease: WindowsPackagedInstanceBarrierLease) => void) | null = null;
    const acquireMock = vi.fn(async () => {
      const state: { held: boolean; releaseCalls: number; finishRelease?: () => void } = {
        held: true,
        releaseCalls: 0,
      };
      leases.push(state);
      const lease: WindowsPackagedInstanceBarrierLease = {
        isHeld: () => state.held,
        release: () => {
          state.releaseCalls += 1;
          state.held = false;
          if (state.finishRelease) {
            return new Promise<void>((resolve) => {
              const prev = state.finishRelease;
              state.finishRelease = () => {
                prev?.();
                resolve();
              };
            });
          }
          return Promise.resolve();
        },
      };
      if (leases.length === 1) {
        return new Promise<WindowsPackagedInstanceBarrierLease>((resolve) => {
          acquireInFlightResolve = resolve;
          queueMicrotask(() => {
            if (acquireInFlightResolve) {
              const r = acquireInFlightResolve;
              acquireInFlightResolve = null;
              r(lease);
            }
          });
        });
      }
      return lease;
    });

    const guard = createSharedBarrierGuard(acquireMock);
    const opts = { userDataDir: 'C:\\Users\\Test\\CindyDev', programName: 'Cindy' };

    let firstHeldBefore!: boolean;
    let firstHeldAfterSecond!: boolean;
    let secondHeld!: boolean;
    let nestedHeld!: boolean;
    let resumeFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => { resumeFirst = resolve; });
    let markFirstReady!: () => void;
    const firstReady = new Promise<void>((resolve) => { markFirstReady = resolve; });

    const firstTask = guard(opts, async (isHeld) => {
      firstHeldBefore = isHeld();
      markFirstReady();
      await firstGate;
      firstHeldAfterSecond = isHeld();
      return 'first';
    });

    const secondTask = guard(opts, async (isHeld) => {
      secondHeld = isHeld();
      await guard(opts, async (innerHeld) => {
        nestedHeld = innerHeld();
      });
      return 'second';
    });

    await expect(secondTask).resolves.toBe('second');
    await firstReady;
    expect(acquireMock).toHaveBeenCalledTimes(1);
    expect(leases[0].releaseCalls).toBe(0);
    expect(firstHeldBefore).toBe(true);
    expect(secondHeld).toBe(true);
    expect(nestedHeld).toBe(true);

    leases[0].finishRelease = () => {};

    resumeFirst();
    await vi.waitFor(() => expect(leases[0].releaseCalls).toBe(1));

    const thirdTask = guard(opts, async (isHeld) => isHeld());
    await Promise.resolve();
    expect(acquireMock).toHaveBeenCalledTimes(1);

    leases[0].finishRelease?.();
    await expect(firstTask).resolves.toBe('first');
    expect(firstHeldAfterSecond).toBe(true);
    await expect(thirdTask).resolves.toBe(true);
    expect(acquireMock).toHaveBeenCalledTimes(2);
    expect(leases[1].releaseCalls).toBe(1);

    let resumeDeadHolder!: () => void;
    const deadHolderGate = new Promise<void>((resolve) => { resumeDeadHolder = resolve; });
    let markDeadHolderReady!: () => void;
    const deadHolderReady = new Promise<void>((resolve) => { markDeadHolderReady = resolve; });
    let deadObserved!: boolean;

    const deadHolderTask = guard(opts, async (isHeld) => {
      markDeadHolderReady();
      await deadHolderGate;
      deadObserved = isHeld();
    });
    await deadHolderReady;
    expect(acquireMock).toHaveBeenCalledTimes(3);
    leases[2].held = false;

    await expect(guard(opts, async (isHeld) => isHeld())).resolves.toBe(true);
    expect(acquireMock).toHaveBeenCalledTimes(4);
    expect(leases[3].releaseCalls).toBe(1);

    resumeDeadHolder();
    await deadHolderTask;
    expect(deadObserved).toBe(false);
  });

  it('absorbs async stdin EPIPE errors during release and acquire teardown without crashing', async () => {
    const createSyntheticChild = (readyLine: string, failOn: 'write' | 'final') => {
      const child = new EventEmitter() as EventEmitter & {
        stdin: Writable;
        stdout: PassThrough;
        stderr: PassThrough;
        exitCode: number | null;
        signalCode: NodeJS.Signals | null;
        kill: ReturnType<typeof vi.fn>;
      };
      child.stdout = new PassThrough();
      child.stderr = new PassThrough();
      child.exitCode = null;
      child.signalCode = null;
      child.kill = vi.fn(() => {
        if (child.exitCode === null) {
          child.exitCode = 1;
          queueMicrotask(() => child.emit('exit', 1, null));
        }
        return true;
      });
      child.stdin = new Writable({
        write(_chunk, _encoding, callback) {
          if (failOn === 'write') {
            callback(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
            return;
          }
          callback();
        },
        final(callback) {
          if (failOn === 'final') {
            callback(Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
            return;
          }
          callback();
        },
      });
      queueMicrotask(() => {
        child.stdout.write(`${readyLine}\n`);
      });
      return child;
    };

    const releaseChild = createSyntheticChild('{"status":"acquired"}', 'write');
    helperFault.spawnOverride = () => releaseChild as unknown as ChildProcess;
    try {
      const lease = await acquireWindowsPackagedInstanceBarrier({
        userDataDir: 'C:\\Users\\Test\\CindyReleaseEpipe',
        programName: 'CindyReleaseEpipe',
      });
      expect(lease.isHeld()).toBe(true);
      await lease.release();
      expect(lease.isHeld()).toBe(false);
      expect(releaseChild.kill).toHaveBeenCalled();
    } finally {
      helperFault.spawnOverride = null;
    }

    const teardownChild = createSyntheticChild('{"status":"occupied","pid":4242}', 'final');
    helperFault.spawnOverride = () => teardownChild as unknown as ChildProcess;
    try {
      await expect(
        acquireWindowsPackagedInstanceBarrier({
          userDataDir: 'C:\\Users\\Test\\CindyTeardownEpipe',
          programName: 'CindyTeardownEpipe',
          verifyClientOwner: async () => false,
        }),
      ).rejects.toThrow('legacy packaged instance 4242 is using shared userData');
      expect(teardownChild.kill).toHaveBeenCalled();
    } finally {
      helperFault.spawnOverride = null;
    }
  });

  it.runIf(process.platform === 'win32')(
    'releases cleanly without unhandled EPIPE when the Windows barrier helper is terminated early',
    async () => {
      const programName = `CindyBarrierEarlyExit${process.pid}`;
      const userDataDir = path.join(os.tmpdir(), programName);
      let spawnedPid: number | undefined;
      helperFault.onSpawn = (child) => {
        if (spawnedPid === undefined) {
          spawnedPid = child.pid;
        }
      };
      try {
        const lease = await acquireWindowsPackagedInstanceBarrier({
          userDataDir,
          programName,
          timeoutMs: 2_000,
        });
        expect(spawnedPid).toBeTypeOf('number');
        execFileSync('taskkill', ['/PID', String(spawnedPid), '/F'], { stdio: 'ignore' });
        await lease.release();
        expect(lease.isHeld()).toBe(false);
      } finally {
        helperFault.onSpawn = null;
      }

      const retry = await acquireWindowsPackagedInstanceBarrier({
        userDataDir,
        programName,
        timeoutMs: 2_000,
      });
      try {
        expect(retry.isHeld()).toBe(true);
      } finally {
        await retry.release();
      }
    },
  );
});
