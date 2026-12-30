import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { defaultPtySpawn } from '../../ptyFactory.js';
import { PtyManager } from '../../ptyManager.js';
import { trackImmediateStop, type ImmediateStopOutcome, type ImmediateStopTracker } from './trackImmediateStop.js';

const owner = { isDestroyed: () => false, once: () => {} };

if (process.argv.includes('--early-dispose')) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-pty-early-dispose-'));
  let ptyExited = false;
  let sinkExited = false;
  const manager = new PtyManager<typeof owner>({
    spawn: (...args) => {
      const pty = defaultPtySpawn(...args);
      pty.onExit(() => {
        ptyExited = true;
      });
      return pty;
    },
    sink: {
      emitData: () => {},
      emitExit: () => { sinkExited = true; },
    },
  });
  manager.create({
    id: 'early',
    cwd: workDir,
    owner,
    program: {
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 60000)'],
    },
  });
  const startedAt = performance.now();
  manager.dispose('early');
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 1000, `early dispose took too long: ${elapsedMs.toFixed(1)}ms`);
  assert.equal(manager.has('early'), false);
  process.once('beforeExit', () => {
    assert.equal(ptyExited, true, 'early dispose pty.onExit missing');
    assert.equal(sinkExited, false, 'disposed session must not emit sink exit');
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    assert.equal(fs.existsSync(workDir), false, 'early dispose workDir was not removed');
  });
} else if (process.argv.includes('--early-stop')) {
  let exited = false;
  const manager = new PtyManager<typeof owner>({
    sink: {
      emitData: () => {},
      emitExit: () => {
        exited = true;
      },
    },
  });
  manager.create({
    id: 'early-stop',
    cwd: process.cwd(),
    owner,
    program: {
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 60000)'],
    },
  });
  const startedAt = performance.now();
  manager.stop('early-stop');
  const elapsedMs = performance.now() - startedAt;
  assert.ok(elapsedMs < 1000, `early stop took too long: ${elapsedMs.toFixed(1)}ms`);
  process.once('beforeExit', () => {
    assert.equal(exited, true, 'early stop exit notification missing');
  });
} else if (process.argv.includes('--ready-dispose')) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-pty-ready-dispose-'));
  let output = '';
  let disposed = false;
  let ptyExited = false;
  let sinkExited = false;
  const manager = new PtyManager<typeof owner>({
    spawn: (...args) => {
      const pty = defaultPtySpawn(...args);
      pty.onExit(() => {
        ptyExited = true;
      });
      return pty;
    },
    sink: {
      emitData: (_owner, { chunk }) => {
        output += chunk;
        if (!disposed && output.includes('CINDY_PTY_READY')) {
          disposed = true;
          manager.dispose('ready');
        }
      },
      emitExit: () => { sinkExited = true; },
    },
  });
  manager.create({
    id: 'ready',
    cwd: workDir,
    owner,
    program: {
      command: process.execPath,
      args: ['-e', "process.stdout.write('CINDY_PTY_READY\\n');process.stdin.resume()"],
    },
  });
  process.once('beforeExit', () => {
    assert.equal(disposed, true, 'ready dispose did not trigger');
    assert.equal(ptyExited, true, 'ready dispose pty.onExit missing');
    assert.equal(sinkExited, false, 'disposed session must not emit sink exit');
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    assert.equal(fs.existsSync(workDir), false, 'ready dispose workDir was not removed');
  });
} else if (process.argv.includes('--background-child')) {
  const id = 'background';
  const token = 'CINDY_PTY_BACKGROUND_READY';
  let output = '';
  let shellExits = 0;
  let exitDeadline: ReturnType<typeof setTimeout> | undefined;
  const manager = new PtyManager<typeof owner>({
    spawn: (command, args, options) => defaultPtySpawn(command, ['-NoProfile', ...args], {
      ...options,
      env: {
        ...Object.fromEntries(Object.entries(options.env ?? {}).filter(([key]) => key.toUpperCase() !== 'PSMODULEPATH')),
        PSModulePath: path.join(path.dirname(command), 'Modules'),
      },
    }),
    sink: {
      emitData: (_owner, { chunk }) => {
        output += chunk;
        if (shellExits === 0 && !exitDeadline && output.includes(token)) {
          exitDeadline = setTimeout(() => assert.fail('PowerShell exit notification missing with a background child'), 4000);
          manager.write(id, 'exit 0\r');
        }
      },
      emitExit: (_owner, { exit }) => {
        assert.equal(exit.code, 0);
        assert.equal(manager.list(owner)[0]?.status, 'exited');
        shellExits++;
        if (shellExits === 1) {
          assert.ok(output.includes(token), 'background command did not complete');
          clearTimeout(exitDeadline);
          queueMicrotask(() => {
            manager.restart(id, owner);
            manager.write(id, "Write-Output ('CINDY_PTY_' + 'RESTARTED'); exit 0\r");
          });
        } else {
          assert.ok(output.includes('CINDY_PTY_RESTARTED'), 'missing output from restarted PowerShell');
        }
      },
    },
  });
  const result = manager.create({ id, cwd: process.cwd(), owner, shellPref: 'powershell' });
  assert.equal(result.shellId, 'powershell');
  manager.write(id, 'cmd /c "start /b ping -n 10 127.0.0.1 >nul"; if ($LASTEXITCODE -eq 0) { Write-Output (\'CINDY_PTY_\' + \'BACKGROUND_READY\') }\r');
  process.once('beforeExit', () => assert.equal(shellExits, 2));
} else if (process.argv.includes('--concurrent-stress')) {
  const ROUNDS = 8;
  const QUICK_PER_ROUND = 8;
  const STARTED_STOPS_PER_ROUND = 3;
  const IMMEDIATE_STOPS_PER_ROUND = 2;
  const KEEP_ID = 'keep';
  const tokenPrefix = `CINDY_PTY_STRESS_${process.pid}`;
  const keepToken = `${tokenPrefix}_KEEP_READY`;
  const keepAliveToken = `${tokenPrefix}_KEEP_ALIVE`;
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-pty-stress-'));
  const exitCounts = new Map<string, number>();
  const expectedExitIds = new Set<string>([KEEP_ID]);
  const exitWaiters = new Set<() => void>();
  const outputs = new Map<string, string>();
  const outputWaiters = new Map<string, Set<() => void>>();
  const spawned = new Map<string, unknown>();
  const immediateStops = new Map<string, ImmediateStopTracker>();
  const immediateStopOutcomes = new Map<string, ImmediateStopOutcome>();
  const pendingDeadlines = new Set<ReturnType<typeof setTimeout>>();
  let lastSpawned: unknown;
  let lastStopTracker: ImmediateStopTracker | undefined;
  let keepReady = false;
  let keepAliveSeen = false;
  let stressCompleted = false;
  let resolveKeepReady!: () => void;
  let resolveKeepAlive!: () => void;
  const keepReadyPromise = new Promise<void>((resolve) => { resolveKeepReady = resolve; });
  const keepAlivePromise = new Promise<void>((resolve) => { resolveKeepAlive = resolve; });

  async function withDeadline<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`timed out waiting for ${label}`)), ms);
          pendingDeadlines.add(timer);
        }),
      ]);
    } finally {
      if (timer) {
        clearTimeout(timer);
        pendingDeadlines.delete(timer);
      }
    }
  }

  function waitForExit(ids: string[], label: string): Promise<void> {
    return withDeadline(new Promise<void>((resolve) => {
      const check = () => {
        if (!ids.every((id) => (exitCounts.get(id) ?? 0) === 1)) return;
        exitWaiters.delete(check);
        resolve();
      };
      exitWaiters.add(check);
      check();
    }), 20_000, label);
  }

  function waitForOutput(id: string, token: string, label: string): Promise<void> {
    return withDeadline(new Promise<void>((resolve) => {
      let waiters = outputWaiters.get(id);
      if (!waiters) {
        waiters = new Set();
        outputWaiters.set(id, waiters);
      }
      const check = () => {
        if (!(outputs.get(id) ?? '').includes(token)) return;
        waiters!.delete(check);
        resolve();
      };
      waiters.add(check);
      check();
    }), 15_000, label);
  }

  const manager = new PtyManager<typeof owner>({
    spawn: (...args) => {
      const pty = defaultPtySpawn(...args);
      lastSpawned = pty;
      lastStopTracker = trackImmediateStop(pty);
      return pty;
    },
    sink: {
      emitData: (_owner, { id, chunk }) => {
        const output = (outputs.get(id) ?? '') + chunk;
        outputs.set(id, output);
        for (const waiter of [...(outputWaiters.get(id) ?? [])]) waiter();
        if (id !== KEEP_ID) return;
        if (!keepReady && output.includes(keepToken)) {
          keepReady = true;
          resolveKeepReady();
        }
        if (!keepAliveSeen && output.includes(keepAliveToken)) {
          keepAliveSeen = true;
          resolveKeepAlive();
        }
      },
      emitExit: (_owner, { id }) => {
        const count = (exitCounts.get(id) ?? 0) + 1;
        exitCounts.set(id, count);
        if (count > 1) assert.fail(`duplicate exit notification for ${id}`);
        assert.ok(expectedExitIds.has(id), `unexpected exit notification for ${id}`);
        for (const waiter of [...exitWaiters]) waiter();
      },
    },
  });

  function spawn(id: string, options: { program: { command: string; args: string[] } }): void {
    lastSpawned = undefined;
    manager.create({ id, cwd: workDir, owner, ...options });
    assert.ok(lastSpawned, `no pty spawned for ${id}`);
    spawned.set(id, lastSpawned);
  }

  function innerPid(id: string): number {
    const pty = spawned.get(id) as { _agent?: { _innerPid?: number } } | undefined;
    return pty?._agent?._innerPid ?? -1;
  }

  async function waitForImmediateStop(id: string, stop: ImmediateStopTracker): Promise<ImmediateStopOutcome> {
    const deadline = performance.now() + 10_000;
    let outcome = stop.outcome();
    while (outcome === 'running' && performance.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
      outcome = stop.outcome();
    }
    assert.ok(
      outcome === 'exited' || outcome === 'cancelled',
      `immediate stop terminal ${id} neither exited nor was cancelled before starting: ${outcome}`,
    );
    return outcome;
  }

  process.once('beforeExit', () => {
    if (process.exitCode) return;
    assert.equal(stressCompleted, true, 'concurrent stress did not complete');
    for (const [id, stop] of immediateStops) {
      assert.equal(stop.outcome(), immediateStopOutcomes.get(id), `immediate stop terminal ${id} changed after settling`);
      assert.equal(stop.exitCount(), 1, `final exit notification count for ${id}`);
    }
  });

  void (async () => {
    const cmd = process.env.ComSpec ?? 'cmd.exe';
    spawn(KEEP_ID, { program: { command: cmd, args: ['/d', '/q', '/k'] } });
    manager.write(KEEP_ID, `echo ${keepToken}\r`);
    await withDeadline(keepReadyPromise, 15_000, 'retained terminal readiness');

    const quickIds: string[] = [];
    const startedStopIds: string[] = [];
    const immediateStopIds: string[] = [];

    for (let round = 0; round < ROUNDS; round++) {
      for (let index = 0; index < QUICK_PER_ROUND; index++) {
        const quickId = `quick-${round}-${index}`;
        expectedExitIds.add(quickId);
        quickIds.push(quickId);
        spawn(quickId, {
          program: {
            command: cmd,
            args: ['/d', '/q', '/c', `echo ${tokenPrefix}_${round}_${index}`],
          },
        });
        manager.resize(quickId, 90 + ((round + index) % 20), 30);
      }

      const startedWaiters: Array<{ id: string; ready: Promise<void> }> = [];
      for (let index = 0; index < STARTED_STOPS_PER_ROUND; index++) {
        const stopId = `started-${round}-${index}`;
        const token = `${tokenPrefix}_STARTED_${round}_${index}`;
        expectedExitIds.add(stopId);
        startedStopIds.push(stopId);
        const ready = waitForOutput(stopId, token, `started terminal ${stopId} readiness`);
        spawn(stopId, {
          program: {
            command: process.execPath,
            args: ['-e', `process.stdout.write('${token}\\n');setInterval(() => {}, 60000)`],
          },
        });
        startedWaiters.push({ id: stopId, ready });
      }

      for (let index = 0; index < IMMEDIATE_STOPS_PER_ROUND; index++) {
        const stopId = `immediate-${round}-${index}`;
        expectedExitIds.add(stopId);
        immediateStopIds.push(stopId);
        spawn(stopId, {
          program: { command: process.execPath, args: ['-e', 'setInterval(() => {}, 60000)'] },
        });
        assert.ok(lastStopTracker, `no stop tracker for ${stopId}`);
        immediateStops.set(stopId, lastStopTracker);
        manager.stop(stopId);
      }

      for (const started of startedWaiters) {
        await started.ready;
        assert.ok(innerPid(started.id) > 0, `started terminal ${started.id} did not have an inner pid before stop`);
        manager.stop(started.id);
      }
    }

    const stressIds = [...quickIds, ...startedStopIds, ...immediateStopIds];
    await waitForExit(stressIds, 'concurrent stress exits');
    for (const [id, stop] of immediateStops) {
      immediateStopOutcomes.set(id, await waitForImmediateStop(id, stop));
    }

    manager.write(KEEP_ID, `echo ${keepAliveToken}\r`);
    await withDeadline(keepAlivePromise, 15_000, 'retained terminal after stress');
    manager.write(KEEP_ID, 'exit\r');
    await waitForExit([KEEP_ID], 'retained terminal exit');

    for (const id of expectedExitIds) {
      assert.equal(exitCounts.get(id), 1, `exit notification count for ${id}`);
      manager.dispose(id);
    }
    assert.equal(manager.unexitedCount(), 0);
    fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    assert.equal(fs.existsSync(workDir), false, 'stress workDir was not removed');
    stressCompleted = true;
  })().catch((error) => {
    console.error(error);
    process.exitCode = 1;
    for (const timer of pendingDeadlines) clearTimeout(timer);
    for (const id of expectedExitIds) manager.dispose(id);
  });
} else {
  const token = 'CINDY_PTY_OUTPUT_0123456789';
  let output = '';
  let exited = false;
  const manager = new PtyManager<typeof owner>({ sink: {
    emitData: (_owner, { chunk }) => { output += chunk; },
    emitExit: (_owner, { exit }) => {
      assert.equal(exit.code, 0);
      assert.ok(output.includes(token), 'missing final shell output');
      exited = true;
      if (process.argv.includes('--dispose')) manager.dispose('cmd');
    },
  } });
  manager.create({ id: 'cmd', cwd: process.cwd(), owner, program: {
    command: process.env.ComSpec ?? 'cmd.exe', args: ['/d', '/q', '/c', 'echo ' + token],
  } });
  process.once('beforeExit', () => assert.ok(exited, 'shell exit notification missing'));
}
