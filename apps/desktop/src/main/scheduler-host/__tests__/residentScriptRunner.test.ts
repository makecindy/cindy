import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { ResidentScriptExecutor, type ResidentExecutorOptions } from '../resident-script-runner.js';
import { SchedulerScriptCapabilityBroker } from '../script-capability-broker.js';
import * as residentProcess from '../resident-process.js';

const fixture = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const emit = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
rl.on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'start') {
    emit({ protocol: 'cindy-script/1', type: 'ready', lifecycle: 'resident', heartbeatIntervalMs: frame.heartbeatIntervalMs });
  } else if (frame.type === 'event') {
    emit({ protocol: 'cindy-script/1', type: 'event_result', seq: frame.seq, ok: true, summary: '事件完成' });
  } else if (frame.type === 'stop') {
    emit({ protocol: 'cindy-script/1', type: 'complete', resultText: '已停止' });
  }
});
rl.on('close', () => process.exit(0));
`;

const noisyFixture = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
for (let i = 0; i < 250; i += 1) process.stderr.write('line-' + i + '\\n');
rl.on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'start') {
    process.stdout.write(JSON.stringify({ protocol: 'cindy-script/1', type: 'ready', lifecycle: 'resident', heartbeatIntervalMs: frame.heartbeatIntervalMs }) + '\\n');
  }
});
`;

const notifyFixture = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const emit = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
const pending = new Map();
rl.on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'start') {
    emit({ protocol: 'cindy-script/1', type: 'ready', lifecycle: 'resident', heartbeatIntervalMs: frame.heartbeatIntervalMs });
    return;
  }
  if (frame.type === 'call_result') {
    const settle = pending.get(frame.id);
    if (settle) {
      pending.delete(frame.id);
      settle(frame);
    }
    return;
  }
  if (frame.type === 'event') {
    (async () => {
      const outcomes = [];
      for (let i = 0; i < 11; i += 1) {
        const id = 'notify-' + i;
        const reply = new Promise(resolve => pending.set(id, resolve));
        emit({ protocol: 'cindy-script/1', type: 'call', id, method: 'notify', params: { title: '通知 ' + i, body: '正文' } });
        outcomes.push(await reply);
      }
      emit({ protocol: 'cindy-script/1', type: 'event_result', seq: frame.seq, ok: true, summary: JSON.stringify(outcomes) });
    })();
  }
});
rl.on('close', () => process.exit(0));
`;

const silentFixture = `
const readline = require('node:readline');
readline.createInterface({ input: process.stdin });
setInterval(() => {}, 60_000);
`;

const capabilityCapFixture = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const emit = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
const pending = new Map();
rl.on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'start') {
    emit({ protocol: 'cindy-script/1', type: 'ready', lifecycle: 'resident', heartbeatIntervalMs: frame.heartbeatIntervalMs });
  } else if (frame.type === 'call_result') {
    const settle = pending.get(frame.id);
    if (settle) { pending.delete(frame.id); settle(frame); }
  } else if (frame.type === 'event') {
    (async () => {
      const outcomes = [];
      for (const method of ['small', 'large']) {
        const id = 'cap-' + method;
        const reply = new Promise(resolve => pending.set(id, resolve));
        emit({ protocol: 'cindy-script/1', type: 'call', id, method, params: {} });
        const result = await reply;
        outcomes.push(result.ok ? result.result.value.length : result.error.code);
      }
      emit({ protocol: 'cindy-script/1', type: 'event_result', seq: frame.seq, ok: true, summary: JSON.stringify(outcomes) });
    })();
  }
});
rl.on('close', () => process.exit(0));
`;

const orphanFixture = (pidFile: string, inheritOutput = false) => `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 15000);'], { stdio: ${inheritOutput ? "['ignore', 'inherit', 'inherit']" : "'ignore'"}, detached: process.platform === 'win32' });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'start') {
    process.stdout.write(JSON.stringify({ protocol: 'cindy-script/1', type: 'ready', lifecycle: 'resident', heartbeatIntervalMs: frame.heartbeatIntervalMs }) + '\\n');
    setTimeout(() => process.exit(0), 1_500);
  }
});
`;

const stopOrphanFixture = (pidFile: string) => `
const fs = require('node:fs');
const { spawn } = require('node:child_process');
const readline = require('node:readline');
const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000); setTimeout(() => process.exit(0), 15000);'], { stdio: 'ignore', detached: process.platform === 'win32' });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(child.pid));
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'start') process.stdout.write(JSON.stringify({ protocol: 'cindy-script/1', type: 'ready', lifecycle: 'resident', heartbeatIntervalMs: frame.heartbeatIntervalMs }) + '\\n');
  if (frame.type === 'stop') process.exit(0);
});
`;

const lateCallFixture = (resultFile: string) => `
const fs = require('node:fs');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const emit = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
rl.on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'start') {
    emit({ protocol: 'cindy-script/1', type: 'ready', lifecycle: 'resident', heartbeatIntervalMs: frame.heartbeatIntervalMs });
  } else if (frame.type === 'cancel') {
    emit({ protocol: 'cindy-script/1', type: 'call', id: 'late', method: 'notify', params: { title: '迟到调用' } });
  } else if (frame.type === 'call_result' && frame.id === 'late') {
    fs.writeFileSync(${JSON.stringify(resultFile)}, JSON.stringify(frame));
  }
});
rl.on('close', () => process.exit(0));
`;

const children: ResidentScriptExecutor[] = [];
const dirs: string[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const child of children.splice(0)) {
    if (child.hasExited) continue;
    try {
      child.kill();
    } catch {
      continue;
    }
  }
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }).catch(() => {});
});

async function fixtureCommand(source: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'cindy-resident-'));
  dirs.push(dir);
  const file = join(dir, 'resident-fixture.cjs');
  await writeFile(file, source, 'utf8');
  return `"${process.execPath}" "${file}"`;
}

function executor(command: string, overrides: Partial<ResidentExecutorOptions> = {}) {
  const onComplete = vi.fn();
  const onReady = vi.fn();
  const onExit = vi.fn();
  const options: ResidentExecutorOptions = {
    schedule: { id: 's1', name: '常驻夹具', scriptConfig: { command }, workingDir: null },
    runId: 'run-1',
    firedAt: Date.now(),
    heartbeatIntervalMs: 1_000,
    posixResidentOwner: fileURLToPath(new URL(`../../../../native/posix-resident-owner/dist/${process.platform}-${process.arch}/cindy-resident-owner`, import.meta.url)),
    handleCall: async () => ({}),
    onReady,
    onHeartbeat: vi.fn(),
    onComplete,
    onViolation: vi.fn(),
    onExit,
    ...overrides,
  };
  const instance = new ResidentScriptExecutor(options);
  children.push(instance);
  return { instance, onReady, onComplete, onExit };
}

describe('ResidentScriptExecutor (real child process)', () => {
  beforeAll(() => { execFileSync(process.execPath, [fileURLToPath(new URL('../../../../native/posix-resident-owner/build.mjs', import.meta.url))]); });
  it('retains an injected asynchronously admitted scope after an error before pid', async () => {
    const child = Object.assign(new EventEmitter(), { pid: undefined, stdin: null, stdout: null, stderr: null });
    const terminate = vi.fn((settled: (confirmed: boolean) => void) => settled(true));
    const processFactory: residentProcess.ResidentProcessFactory = () => ({
      child,
      terminate,
      spawnFailureConfirmsRelease: false,
    });
    const { instance, onExit } = executor('unused', { processFactory });
    instance.start();
    child.emit('error', new Error('owner lost before pid'));
    await expect(instance.waitForReady(1_000)).rejects.toThrow('owner lost before pid');
    expect(await instance.waitForExit(0)).toBeNull();
    expect(onExit).not.toHaveBeenCalled();
    instance.kill();
    expect(await instance.waitForExit(1_000)).not.toBeNull();
    expect(terminate).toHaveBeenCalledOnce();
    expect(onExit).toHaveBeenCalledOnce();
  });

  it('retains ownership after root exit until actual resource confirmation', async () => {
    const original = residentProcess.spawnResidentProcess;
    let retry!: () => void;
    const spawn = vi.spyOn(residentProcess, 'spawnResidentProcess').mockImplementation((...args) => {
      const owned = original(...args);
      return { ...owned, terminate: settled => { retry = () => owned.terminate(settled); } };
    });
    const onTerminated = vi.fn();
    const { instance, onExit } = executor(await fixtureCommand(noisyFixture), { onTerminated });
    try {
      instance.start();
      await instance.waitForReady(5_000);
      const event = instance.sendEvent(1, { trigger: 'manual' }, Date.now(), 'event-1');
      const rejected = expect(event).rejects.toThrow('事件完成前退出');
      instance.finishLifecycle();
      await rejected;
      expect(instance.hasTerminated).toBe(true);
      expect(onTerminated).toHaveBeenCalledTimes(1);
      await expect(instance.sendEvent(2, { trigger: 'manual' }, Date.now(), 'event-2')).rejects.toThrow('已退出');
      expect(await instance.waitForExit(20)).toBeNull();
      expect(instance.hasExited).toBe(false);
      retry();
      expect(await instance.waitForExit(5_000)).not.toBeNull();
      expect(onExit).toHaveBeenCalledTimes(1);
    } finally {
      spawn.mockRestore();
      retry?.();
    }
  });

  it('does not report a root exit when the resource check failed', async () => {
    const original = residentProcess.spawnResidentProcess;
    let attempts = 0;
    const spawn = vi.spyOn(residentProcess, 'spawnResidentProcess').mockImplementation((...args) => {
      const owned = original(...args);
      return { ...owned, terminate: settled => {
        if (++attempts === 1) settled(false);
        else owned.terminate(settled);
      } };
    });
    const { instance, onExit } = executor(await fixtureCommand(fixture));
    try {
      instance.start();
      await instance.waitForReady(5_000);
      const pid = instance.pid;
      instance.finishLifecycle();
      await instance['owner']!.physicalCompletion;
      expect(await instance.waitForExit(20)).toBeNull();
      expect(instance.pid).toBe(pid);
      expect(instance.hasExited).toBe(false);
      expect(onExit).not.toHaveBeenCalled();
      instance.kill();
      expect(await instance.waitForExit(5_000)).not.toBeNull();
      expect(attempts).toBe(2);
    } finally {
      spawn.mockRestore();
      instance.kill();
    }
  });

  it('retries an unconfirmed termination without duplicating an outstanding attempt', async () => {
    const original = residentProcess.spawnResidentProcess;
    let fail!: () => void;
    let attempts = 0;
    const spawn = vi.spyOn(residentProcess, 'spawnResidentProcess').mockImplementation((...args) => {
      const owned = original(...args);
      return { ...owned, terminate: settled => {
        if (++attempts === 1) fail = () => settled(false);
        else owned.terminate(settled);
      } };
    });
    const { instance } = executor(await fixtureCommand(fixture));
    try {
      instance.start();
      await instance.waitForReady(5_000);
      instance.kill();
      instance.kill();
      expect(attempts).toBe(1);
      fail();
      instance.kill();
      expect(attempts).toBe(2);
      expect(await instance.waitForExit(5_000)).not.toBeNull();
    } finally {
      spawn.mockRestore();
      fail?.();
    }
  });
  it.runIf(process.platform === 'win32')('reports atomic Job creation failure and can start a fresh executor', async () => {
    const command = await fixtureCommand(fixture);
    const dir = await mkdtemp(join(tmpdir(), 'cindy-resident-invalid-cwd-'));
    dirs.push(dir);
    const failed = executor(command, { schedule: {
      id: 'invalid', name: 'invalid', scriptConfig: { command }, workingDir: join(dir, 'missing'),
    } });
    failed.instance.start();
    const exit = await failed.instance.waitForExit(5_000);
    expect(exit?.error).toBeInstanceOf(Error);
    expect(failed.instance.pid).toBeNull();
    expect(failed.onExit).toHaveBeenCalledTimes(1);
    const { instance } = executor(command);
    instance.start();
    await instance.waitForReady(5_000);
    instance.finishLifecycle();
    expect((await instance.waitForExit(5_000))?.code).toBe(0);
  });

  it('pushes a renamed schedule into the running script context', async () => {
    const out = join(tmpdir(), `cindy-resident-context-${Date.now()}-${Math.random()}.txt`);
    const source = `
const fs = require('node:fs');
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'start') {
    process.stdout.write(JSON.stringify({ protocol: 'cindy-script/1', type: 'ready', lifecycle: 'resident', heartbeatIntervalMs: frame.heartbeatIntervalMs }) + '\\n');
  } else if (frame.type === 'context') {
    fs.writeFileSync(${JSON.stringify(out.replace(/\\/g, '/'))}, String(frame.context && frame.context.scheduleName));
  }
});
`;
    const command = await fixtureCommand(source);
    const instance = new ResidentScriptExecutor({
      schedule: { id: 's1', name: '旧名字', scriptConfig: { command }, workingDir: null },
      posixResidentOwner: fileURLToPath(new URL(`../../../../native/posix-resident-owner/dist/${process.platform}-${process.arch}/cindy-resident-owner`, import.meta.url)),
      runId: 'run-1',
      firedAt: Date.now(),
      heartbeatIntervalMs: 1_000,
      handleCall: async () => ({}),
      onReady: vi.fn(),
      onHeartbeat: vi.fn(),
      onComplete: vi.fn(),
      onViolation: vi.fn(),
      onExit: vi.fn(),
    });
    children.push(instance);
    instance.start();
    await instance.waitForReady(5_000);
    instance.updateScheduleName('新名字');
    await vi.waitFor(
      async () => {
        expect(await readFile(out, 'utf8')).toBe('新名字');
      },
      { timeout: 10_000 },
    );
    await rm(out, { force: true });
    instance.sendStop('release');
    instance.finishLifecycle();
    await instance.waitForExit(5_000);
  });

  it('handshakes, answers an event and shuts down cleanly', async () => {
    const { instance, onReady, onComplete, onExit } = executor(await fixtureCommand(fixture));
    instance.start();
    await instance.waitForReady(5_000);
    expect(onReady).toHaveBeenCalledWith(expect.objectContaining({ lifecycle: 'resident', heartbeatIntervalMs: 1_000 }));

    const result = await instance.sendEvent(1, { trigger: 'manual' }, Date.now(), 'run-1');
    expect(result).toEqual(expect.objectContaining({ seq: 1, ok: true, summary: '事件完成' }));

    instance.sendStop('release');
    await vi.waitFor(() => expect(onComplete).toHaveBeenCalled());
    instance.finishLifecycle();
    const exit = await instance.waitForExit(5_000);
    expect(exit?.code).toBe(0);
    expect(onExit).toHaveBeenCalled();
  });

  it('retains a real child across an expired exit wait until exit is observed', async () => {
    const { instance, onExit } = executor(await fixtureCommand(fixture));
    instance.start();
    await instance.waitForReady(5_000);
    const pid = instance.pid;
    expect(pid).not.toBeNull();
    expect(await instance.waitForExit(10)).toBeNull();
    expect(instance['exit'].pendingWaiters).toBe(0);
    expect(instance.hasExited).toBe(false);
    expect(instance.pid).toBe(pid);
    expect(onExit).not.toHaveBeenCalled();

    const observed = instance.waitForExit(10_000);
    instance.sendStop('release');
    instance.finishLifecycle();
    const exit = await observed;
    expect(exit?.code).toBe(0);
    expect(instance.hasExited).toBe(true);
    expect(await instance.waitForExit(10)).toEqual(exit);
    expect(instance['exit'].pendingWaiters).toBe(0);
    expect(instance['child']?.stdin?.destroyed).toBe(true);
    expect(instance['child']?.stdout?.destroyed).toBe(true);
    expect(instance['child']?.stderr?.destroyed).toBe(true);
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  it('carries stderr lines across a restart and marks the boundary', () => {
    const instance = new ResidentScriptExecutor({
      schedule: { id: 's1', name: '常驻夹具', scriptConfig: { command: 'true' }, workingDir: null },
      runId: 'run-1',
      firedAt: Date.now(),
      heartbeatIntervalMs: 1_000,
      handleCall: async () => ({}),
      onReady: vi.fn(),
      onHeartbeat: vi.fn(),
      onComplete: vi.fn(),
      onViolation: vi.fn(),
      onExit: vi.fn(),
      initialStderrLines: ['old-1', 'old-2'],
    });
    instance.appendRestartMarker('重启 #2');
    expect(instance.stderrTail).toBe('old-1\nold-2\n--- 重启 #2 ---');
  });

  it('routes child notify calls through the capability broker and rejects over-limit calls', async () => {
    const notifyUser = vi.fn();
    const broker = new SchedulerScriptCapabilityBroker({} as never, { notifyUser } as never);
    const { instance } = executor(await fixtureCommand(notifyFixture), {
      handleCall: (method, params) =>
        broker.call({ method, params } as never, new Set(['notify']), {
          schedule: { id: 's1', name: '常驻夹具' },
        } as never),
    });
    instance.start();
    await instance.waitForReady(5_000);

    const result = await instance.sendEvent(1, { trigger: 'manual' }, Date.now(), 'run-1');
    const outcomes = JSON.parse(String(result.summary)) as Array<{ ok: boolean; error?: { code: string; message?: string } }>;
    expect(outcomes).toHaveLength(11);
    expect(outcomes.slice(0, 10).every((entry) => entry.ok)).toBe(true);
    expect(outcomes[10]).toMatchObject({ ok: false, error: { code: 'RATE_LIMITED' } });
    expect(notifyUser).toHaveBeenCalledTimes(10);
  });

  it('accepts capability results within the frame cap and rejects only frames above it', async () => {
    const { instance } = executor(await fixtureCommand(capabilityCapFixture), {
      handleCall: async method => ({ value: 'x'.repeat(method === 'small' ? 16 * 1024 : 300 * 1024) }),
    });
    instance.start();
    await instance.waitForReady(5_000);
    const result = await instance.sendEvent(1, { trigger: 'manual' }, Date.now(), 'run-1');
    expect(JSON.parse(String(result.summary))).toEqual([16 * 1024, 'RESULT_TOO_LARGE']);
  });

  it.skipIf(process.platform === 'win32')('confirms a real POSIX group disappears before releasing ownership', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cindy-resident-group-'));
    dirs.push(dir);
    const pidFile = join(dir, 'descendant.pid');
    const { instance } = executor(await fixtureCommand(orphanFixture(pidFile)));
    instance.start();
    await instance.waitForReady(5_000);
    const group = -instance.pid!;
    expect(() => process.kill(group, 0)).not.toThrow();
    const owner = instance['owner']!;
    const originalKill = process.kill.bind(process);
    let injectedPermissionError = false;
    const signal = vi.spyOn(process, 'kill').mockImplementation((pid, sig) => {
      if (pid === group && sig === 0 && !injectedPermissionError) {
        injectedPermissionError = true;
        expect(owner.treeConfirmed).toBe(false);
        throw Object.assign(new Error('group contains zombies'), { code: 'EPERM' });
      }
      return originalKill(pid, sig);
    });
    try {
      await owner.physicalCompletion;
      expect(await instance.waitForExit(10_000)).not.toBeNull();
      expect(injectedPermissionError).toBe(true);
      expect(owner.treeConfirmed).toBe(true);
      expect(() => process.kill(group, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }));
      signal.mockClear();
      instance.kill();
      expect(signal).not.toHaveBeenCalledWith(group, expect.anything());
    } finally {
      signal.mockRestore();
    }
  });

  it('kills descendants left behind when the root exits by itself', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cindy-resident-orphan-'));
    dirs.push(dir);
    const pidFile = join(dir, 'grandchild.pid');
    const command = await fixtureCommand(orphanFixture(pidFile, true));
    const { instance, onExit } = executor(process.platform === 'win32' ? command : `exec ${command}`);
    instance.start();
    await instance.waitForReady(5_000);
    const rootPid = instance.pid;
    await vi.waitFor(async () => {
      await expect(readFile(pidFile, 'utf8')).resolves.toMatch(/^\d+$/);
    }, { timeout: 5_000 });
    expect(await instance['owner']!.waitForPhysical(5_000)).toMatchObject({ kind: 'exit' });
    const pid = Number((await readFile(pidFile, 'utf8')).trim());
    try {
      await vi.waitFor(() => expect(onExit).toHaveBeenCalled(), { timeout: 10_000 });
    } catch (error) {
      if (process.platform !== 'win32') {
        try {
          const state = execFileSync('ps', ['-o', 'pid,ppid,pgid,stat', '-p', `${rootPid},${pid}`], { encoding: 'utf8' });
          throw new Error(`Resident process exit was not confirmed. Process state:\n${state}`, { cause: error });
        } catch (diagnostic) {
          if (diagnostic instanceof Error && diagnostic.cause === error) throw diagnostic;
        }
      }
      throw error;
    }
    await vi.waitFor(() => {
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    }, { timeout: 5_000 });
  }, 30_000);

  it('kills descendants left behind by a graceful stop as well', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cindy-resident-stop-orphan-'));
    dirs.push(dir);
    const pidFile = join(dir, 'grandchild.pid');
    const { instance, onExit } = executor(await fixtureCommand(stopOrphanFixture(pidFile)));
    instance.start();
    await instance.waitForReady(5_000);
    await vi.waitFor(async () => {
      await expect(readFile(pidFile, 'utf8')).resolves.toMatch(/^\d+$/);
    }, { timeout: 5_000 });
    const pid = Number((await readFile(pidFile, 'utf8')).trim());
    instance.sendStop('release');
    await vi.waitFor(() => expect(onExit).toHaveBeenCalled(), { timeout: 10_000 });
    await vi.waitFor(() => {
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch {
        alive = false;
      }
      expect(alive).toBe(false);
    }, { timeout: 5_000 });
  });

  it('rejects capability calls a cancelled handler emits after the event was abandoned', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'cindy-resident-late-call-'));
    dirs.push(dir);
    const resultFile = join(dir, 'late-call.json');
    const handleCall = vi.fn(async () => ({}));
    const { instance } = executor(await fixtureCommand(lateCallFixture(resultFile)), { handleCall });
    instance.start();
    await instance.waitForReady(5_000);
    const pending = instance.sendEvent(1, { trigger: 'manual' }, Date.now(), 'run-1');
    pending.catch(() => {});
    instance.abandonEvent(1);
    instance.sendCancel(1, 'paused');
    const reply = await vi.waitFor(async () => JSON.parse(await readFile(resultFile, 'utf8')) as { ok: boolean; error?: { code: string } }, { timeout: 10_000 });
    expect(reply).toMatchObject({ ok: false, error: { code: 'EVENT_FINISHED' } });
    expect(handleCall).not.toHaveBeenCalled();
  });

  it('keeps only the newest stderr lines and records restart markers', async () => {
    const { instance } = executor(await fixtureCommand(noisyFixture), { stderrLinesPerSecond: 1_000 });
    instance.start();
    await instance.waitForReady(5_000);
    instance.appendRestartMarker('重启 #1');
    const lines = instance.stderrTail.split('\n');
    expect(lines).toHaveLength(200);
    expect(lines.at(-1)).toBe('--- 重启 #1 ---');
    expect(instance.stderrDroppedCount).toBe(0);
  });

  it('drops stderr lines above the per-second budget and counts them', async () => {
    const { instance } = executor(await fixtureCommand(noisyFixture));
    instance.start();
    await instance.waitForReady(5_000);
    expect(instance.stderrDroppedCount).toBeGreaterThan(0);
    expect(instance.stderrTail.split('\n').length).toBeLessThanOrEqual(101);
  });

  it('rejects start when the script never sends ready', async () => {
    const { instance } = executor(await fixtureCommand(silentFixture));
    instance.start();
    await expect(instance.waitForReady(300)).rejects.toThrow('ready');
  });

  it('fails fast when the script exits without ready', async () => {
    const { instance, onExit } = executor(await fixtureCommand('process.exit(3);'));
    instance.start();
    await expect(instance.waitForReady(30_000)).rejects.toThrow('常驻执行体已退出');
    expect(await instance.waitForExit(5_000)).toMatchObject({ code: 3 });
    expect(onExit).toHaveBeenCalled();
    expect(instance.hasExited).toBe(true);
    expect(instance['ready'].pendingWaiters).toBe(0);
  });
});
