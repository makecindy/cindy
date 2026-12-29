import { describe, expect, it } from 'vitest';

import { GitExecError, type gitExec } from '../gitExec';
import {
  CONSECUTIVE_STATUS_TIMEOUT_LIMIT,
  createConsecutiveTimeoutBreaker,
  createGitProbeCircuit,
  GitProbeSkippedError,
  isGitTimeoutError,
} from '../gitProbeBreaker';

function timeoutError(): GitExecError {
  return new GitExecError({
    args: ['status'],
    exitCode: null,
    stdout: '',
    stderr: 'timed out after 5000ms',
    timedOut: true,
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('createConsecutiveTimeoutBreaker', () => {
  it('detects GitExecError and structural timedOut errors accurately', () => {
    expect(isGitTimeoutError(timeoutError())).toBe(true);
    expect(isGitTimeoutError({ timedOut: true })).toBe(true);
    expect(
      isGitTimeoutError(
        new GitExecError({ args: ['status'], exitCode: 128, stdout: '', stderr: 'bad index' }),
      ),
    ).toBe(false);
    expect(isGitTimeoutError(new Error('non-timeout'))).toBe(false);
    expect(isGitTimeoutError(null)).toBe(false);
  });

  it('runs probes concurrently before any timeout, holds new probes after first timeout, trips at threshold, and ignores late successes', async () => {
    const breaker = createConsecutiveTimeoutBreaker(CONSECUTIVE_STATUS_TIMEOUT_LIMIT);
    const wave = Array.from({ length: 4 }, () => deferred<string>());
    let started = 0;

    const firstWave = wave.map((gate) =>
      breaker.run(() => {
        started += 1;
        return gate.promise;
      }),
    );
    await Promise.resolve();
    expect(started).toBe(4);

    wave[0].reject(timeoutError());
    await expect(firstWave[0]).rejects.toMatchObject({ timedOut: true });

    const queued1 = breaker.run(async () => {
      started += 1;
      return 'should-skip-1';
    });
    const queued2 = breaker.run(async () => {
      started += 1;
      return 'should-skip-2';
    });
    await Promise.resolve();
    expect(started).toBe(4);
    expect(breaker.tripped).toBe(false);

    wave[1].reject(timeoutError());
    await expect(firstWave[1]).rejects.toMatchObject({ timedOut: true });
    expect(started).toBe(4);
    expect(breaker.tripped).toBe(false);

    wave[2].reject(timeoutError());
    await expect(firstWave[2]).rejects.toMatchObject({ timedOut: true });
    expect(breaker.tripped).toBe(true);

    await expect(queued1).resolves.toEqual({ skipped: true });
    await expect(queued2).resolves.toEqual({ skipped: true });
    expect(started).toBe(4);
    expect(breaker.skippedCount).toBe(2);

    wave[3].resolve('late-ok');
    await expect(firstWave[3]).resolves.toEqual({ skipped: false, value: 'late-ok' });
    expect(breaker.tripped).toBe(true);
    expect(breaker.trySkip()).toBe(true);
    expect(breaker.skippedCount).toBe(3);
    expect(breaker.timeoutCount).toBe(3);
  });

  it.each(['success', 'non-timeout-error'] as const)(
    'serializes confirmation probes one at a time after timeouts and resets consecutive count on %s',
    async (outcome) => {
      const breaker = createConsecutiveTimeoutBreaker(3);
      const t1 = deferred<string>();
      const t2 = deferred<string>();
      const confirm = deferred<string>();
      const resumedA = deferred<string>();
      const resumedB = deferred<string>();
      const startedLabels: string[] = [];

      const p1 = breaker.run(() => {
        startedLabels.push('t1');
        return t1.promise;
      });
      const p2 = breaker.run(() => {
        startedLabels.push('t2');
        return t2.promise;
      });
      await Promise.resolve();
      expect(startedLabels).toEqual(['t1', 't2']);

      t1.reject(timeoutError());
      await expect(p1).rejects.toMatchObject({ timedOut: true });

      const pConfirm = breaker.run(() => {
        startedLabels.push('confirm');
        return confirm.promise;
      });
      const pResumedA = breaker.run(() => {
        startedLabels.push('resumedA');
        return resumedA.promise;
      });
      const pResumedB = breaker.run(() => {
        startedLabels.push('resumedB');
        return resumedB.promise;
      });
      await Promise.resolve();
      expect(startedLabels).toEqual(['t1', 't2']);

      t2.reject(timeoutError());
      await expect(p2).rejects.toMatchObject({ timedOut: true });
      await Promise.resolve();
      await Promise.resolve();
      expect(startedLabels).toEqual(['t1', 't2', 'confirm']);

      if (outcome === 'success') {
        confirm.resolve('healthy');
        await expect(pConfirm).resolves.toEqual({ skipped: false, value: 'healthy' });
      } else {
        confirm.reject(new GitExecError({ args: ['status'], exitCode: 128, stdout: '', stderr: 'corrupt' }));
        await expect(pConfirm).rejects.toMatchObject({ exitCode: 128 });
      }
      await Promise.resolve();
      await Promise.resolve();
      expect(startedLabels).toEqual(['t1', 't2', 'confirm', 'resumedA', 'resumedB']);
      expect(breaker.tripped).toBe(false);

      resumedA.reject(timeoutError());
      await expect(pResumedA).rejects.toMatchObject({ timedOut: true });
      expect(breaker.tripped).toBe(false);

      resumedB.resolve('b');
      await expect(pResumedB).resolves.toEqual({ skipped: false, value: 'b' });
      expect(breaker.tripped).toBe(false);
      expect(breaker.trySkip()).toBe(false);
      expect(breaker.timeoutCount).toBe(3);
    },
  );
});

describe('createGitProbeCircuit', () => {
  const ok = { stdout: '', stderr: '' };

  it('keeps an independent consecutive streak per probe kind and fails every kind closed once any kind trips', async () => {
    const circuit = createGitProbeCircuit(3);
    const statusTimeout = () => Promise.reject(timeoutError());

    await expect(circuit.run('status', statusTimeout)).rejects.toMatchObject({ timedOut: true });
    await expect(circuit.run('status', statusTimeout)).rejects.toMatchObject({ timedOut: true });
    for (let round = 0; round < 2; round += 1) {
      await expect(circuit.run('log', () => Promise.reject(timeoutError()))).rejects.toMatchObject({ timedOut: true });
      await expect(circuit.run('reflog', async () => 'answered')).resolves.toEqual({ skipped: false, value: 'answered' });
    }
    expect(circuit.tripped).toBe(false);
    expect(circuit.trippedProbes).toEqual([]);

    await expect(circuit.run('log', () => Promise.reject(timeoutError()))).rejects.toMatchObject({ timedOut: true });
    expect(circuit.tripped).toBe(true);
    expect(circuit.trippedProbes).toEqual(['log']);

    let ranAfterTrip = 0;
    const counted = async () => {
      ranAfterTrip += 1;
      return 'late';
    };
    await expect(circuit.run('status', counted)).resolves.toEqual({ skipped: true });
    await expect(circuit.run('reflog', counted)).resolves.toEqual({ skipped: true });
    expect(ranAfterTrip).toBe(0);
    expect(circuit.trySkip()).toBe(true);
    expect(circuit.timeoutCount).toBe(5);
    expect(circuit.skippedCount).toBe(3);
  });

  it('guards git calls before queueing and again right before spawn without counting their outcomes', async () => {
    const circuit = createGitProbeCircuit(1);
    const admitted = deferred<void>();
    const order: string[] = [];
    const spawned: string[] = [];
    const queuedExec: typeof gitExec = async (args, _cwd, opts) => {
      await admitted.promise;
      opts?.assertBeforeSpawn?.();
      spawned.push(args[0]);
      return ok;
    };
    const guarded = circuit.guard(queuedExec);

    const healthy = circuit.guard(async (args, _cwd, opts) => {
      opts?.assertBeforeSpawn?.();
      spawned.push(args[0]);
      return ok;
    });
    await expect(
      healthy(['status'], '/wt', { timeoutMs: 5_000, assertBeforeSpawn: () => order.push('caller') }),
    ).resolves.toEqual(ok);
    expect(order).toEqual(['caller']);
    expect(spawned).toEqual(['status']);

    const queued = guarded(['ls-files'], '/wt', { assertBeforeSpawn: () => order.push('caller-queued') });
    await expect(circuit.run('merge-base', () => Promise.reject(timeoutError()))).rejects.toMatchObject({ timedOut: true });
    expect(circuit.tripped).toBe(true);
    admitted.resolve();
    await expect(queued).rejects.toBeInstanceOf(GitProbeSkippedError);
    expect(order).toEqual(['caller', 'caller-queued']);

    let reachedExec = false;
    const afterTrip = circuit.guard(async () => {
      reachedExec = true;
      return ok;
    });
    await expect(afterTrip(['status'], '/wt')).rejects.toBeInstanceOf(GitProbeSkippedError);
    expect(reachedExec).toBe(false);
    expect(spawned).toEqual(['status']);
    expect(circuit.timeoutCount).toBe(1);
  });

  it('tracks each git call by subcommand, propagates timeouts, and turns tripped calls into skipped-probe errors', async () => {
    const circuit = createGitProbeCircuit(2);
    const calls: string[] = [];
    const tracked = circuit.track(async (args) => {
      calls.push(args[0]);
      if (args[0] === 'merge-base') throw timeoutError();
      if (args[0] === 'rev-parse') {
        throw new GitExecError({ args, exitCode: 128, stdout: '', stderr: 'no upstream' });
      }
      return ok;
    });

    await expect(tracked(['merge-base', '--is-ancestor', 'HEAD', 'main'], '/a')).rejects.toMatchObject({ timedOut: true });
    await expect(tracked(['rev-parse', '@{u}'], '/a')).rejects.toMatchObject({ exitCode: 128 });
    await expect(tracked(['rev-list', '--count', 'main..HEAD'], '/a')).resolves.toEqual(ok);
    expect(circuit.tripped).toBe(false);

    await expect(tracked(['merge-base', '--is-ancestor', 'HEAD', 'main'], '/b')).rejects.toMatchObject({ timedOut: true });
    expect(circuit.trippedProbes).toEqual(['merge-base']);

    await expect(tracked(['rev-list', '--count', 'main..HEAD'], '/c')).rejects.toBeInstanceOf(GitProbeSkippedError);
    expect(isGitTimeoutError(new GitProbeSkippedError())).toBe(false);
    expect(calls).toEqual(['merge-base', 'rev-parse', 'rev-list', 'merge-base']);
    expect(circuit.timeoutCount).toBe(2);
    expect(circuit.skippedCount).toBe(1);
  });
});
