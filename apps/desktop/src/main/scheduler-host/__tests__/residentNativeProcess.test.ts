import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { NativeResidentOwner, nativeResidentProcessFactory } from '../resident-native-process';
import { ResidentScriptExecutor } from '../resident-script-runner';

const fixture = `
const readline = require('node:readline');
const rl = readline.createInterface({ input: process.stdin });
const emit = frame => process.stdout.write(JSON.stringify(frame) + '\\n');
process.stderr.write('fixture stderr\\n');
rl.on('line', line => {
  const frame = JSON.parse(line);
  if (frame.type === 'start') emit({ protocol: 'cindy-script/1', type: 'ready', lifecycle: 'resident', heartbeatIntervalMs: frame.context ? 1000 : 1000 });
  if (frame.type === 'event') emit({ protocol: 'cindy-script/1', type: 'event_result', seq: frame.seq, ok: true, summary: 'native-event' });
});
rl.on('close', () => process.exit(0));
`;

describe.skipIf(process.platform !== 'win32')('native resident executor', () => {
  it('runs a real protocol exchange and confirms Job release', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cindy-native-executor-'));
    const script = join(directory, 'fixture.cjs');
    const receiptPath = join(directory, 'released.json');
    await writeFile(script, fixture);
    const identity = { scheduleId: 'schedule', generation: 1, bootIdentity: `${'a'.repeat(64)}:win32:22222222-2222-2222-2222-222222222222`, scopeNonce: randomUUID() };
    const owner = new NativeResidentOwner(resolve('native/windows-process-job/dist', process.arch, 'cindy-resident-owner.exe'), identity, receiptPath);
    let executor: ResidentScriptExecutor | undefined;
    try {
      await owner.prepare();
      await owner.commit();
      executor = new ResidentScriptExecutor({
        schedule: { id: 'schedule', name: 'fixture', scriptConfig: { command: `"${process.execPath}" "${script}"` } },
        processFactory: nativeResidentProcessFactory(owner, () => ({ allowed: true, deadline: null })),
        runId: 'run', firedAt: Date.now(), heartbeatIntervalMs: 1000,
        handleCall: async () => ({}), onReady: vi.fn(), onHeartbeat: vi.fn(), onComplete: vi.fn(),
        onViolation: vi.fn(), onExit: vi.fn(),
      });
      executor.start();
      await executor.waitForReady(10_000);
      expect((await executor.sendEvent(1, { trigger: 'manual' }, Date.now(), 'event')).summary).toBe('native-event');
      executor.finishLifecycle();
      expect(await executor.waitForExit(10_000)).not.toBeNull();
      expect(executor.stderrTail).toContain('fixture stderr');
      expect(JSON.parse(await readFile(receiptPath, 'utf8'))).toEqual({ version: 1, identity });
    } finally {
      if (executor && !executor.hasExited) executor.kill();
      if (owner.child.exitCode === null && owner.child.signalCode === null) owner.child.kill();
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30_000);

  it('rejects a denied start without side effects and confirms release', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cindy-native-denied-'));
    const receiptPath = join(directory, 'released.json');
    const marker = join(directory, 'effect');
    const identity = { scheduleId: 'schedule', generation: 1, bootIdentity: `${'a'.repeat(64)}:win32:22222222-2222-2222-2222-222222222222`, scopeNonce: randomUUID() };
    const owner = new NativeResidentOwner(resolve('native/windows-process-job/dist', process.arch, 'cindy-resident-owner.exe'), identity, receiptPath);
    try {
      await owner.prepare();
      await owner.commit();
      const owned = nativeResidentProcessFactory(owner, () => ({ allowed: false, deadline: null }))(`echo bad > "${marker}"`, directory, process.env);
      await new Promise<void>(resolveError => owned.child.on('error', () => resolveError()));
      expect(await new Promise<boolean>(resolveTermination => owned.terminate(resolveTermination))).toBe(true);
      await expect(access(marker)).rejects.toMatchObject({ code: 'ENOENT' });
      expect(JSON.parse(await readFile(receiptPath, 'utf8'))).toEqual({ version: 1, identity });
    } finally {
      if (owner.child.exitCode === null && owner.child.signalCode === null) owner.child.kill();
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30_000);

  it('does not confirm release when the real owner is killed after ready', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'cindy-native-executor-crash-'));
    const script = join(directory, 'fixture.cjs');
    const receiptPath = join(directory, 'released.json');
    await writeFile(script, fixture);
    const identity = { scheduleId: 'schedule', generation: 1, bootIdentity: `${'a'.repeat(64)}:win32:22222222-2222-2222-2222-222222222222`, scopeNonce: randomUUID() };
    const owner = new NativeResidentOwner(resolve('native/windows-process-job/dist', process.arch, 'cindy-resident-owner.exe'), identity, receiptPath);
    let notifyTerminated!: () => void;
    const observedTermination = new Promise<void>(resolveTermination => { notifyTerminated = resolveTermination; });
    const terminated = vi.fn(() => notifyTerminated());
    let executor: ResidentScriptExecutor | undefined;
    try {
      await owner.prepare();
      await owner.commit();
      executor = new ResidentScriptExecutor({
        schedule: { id: 'schedule', name: 'fixture', scriptConfig: { command: `"${process.execPath}" "${script}"` } },
        processFactory: nativeResidentProcessFactory(owner, () => ({ allowed: true, deadline: null })),
        runId: 'run', firedAt: Date.now(), heartbeatIntervalMs: 1000,
        handleCall: async () => ({}), onReady: vi.fn(), onHeartbeat: vi.fn(), onComplete: vi.fn(),
        onViolation: vi.fn(), onTerminated: terminated, onExit: vi.fn(),
      });
      executor.start();
      await executor.waitForReady(10_000);
      const exited = once(owner.child, 'exit');
      owner.child.kill('SIGKILL');
      await exited;
      await observedTermination;
      expect(terminated).toHaveBeenCalledOnce();
      expect(await executor.waitForExit(20)).toBeNull();
      await expect(access(receiptPath)).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      if (executor && !executor.hasExited) executor.kill();
      if (owner.child.exitCode === null && owner.child.signalCode === null) owner.child.kill();
      await rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    }
  }, 30_000);
});
