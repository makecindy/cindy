import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { open, readFile, rename, unlink } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';
import { createProviderShareLegacyControl } from '../providerShareLegacyControlCore';

const execFileAsync = promisify(execFile);

async function atomicWriteWithGate(file: string, content: string, check: () => void): Promise<void> {
  check();
  const temp = `${file}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
  const handle = await open(temp, 'wx', 0o600);
  try {
    try {
      check();
      await handle.writeFile(content, 'utf8');
    } finally {
      await handle.close();
    }
    check();
    await rename(temp, file);
  } catch (error) {
    await unlink(temp).catch(() => {});
    throw error;
  }
}

describe('providerShareLegacyControlCore', () => {
  it('defaults to active so standalone desktop and transitional client behavior stays unchanged', async () => {
    const control = createProviderShareLegacyControl();
    expect(control.isActive()).toBe(true);
    expect(() => control.assertActive()).not.toThrow();

    const result = await control.guardCommand(async (assertCurrent) => {
      assertCurrent();
      return 'ok';
    });
    expect(result).toBe('ok');
  });

  it('retires synchronously, fences in-flight disk writes before rename, drains, flushes at most once, and keeps Host writes intact', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-share-legacy-handover-'));
    try {
      const target = path.join(dir, 'share-state.json');
      await atomicWriteWithGate(target, JSON.stringify({ writer: 'legacy', rev: 1 }), () => {});

      const control = createProviderShareLegacyControl();
      const events: string[] = [];

      const entered = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();

      const inFlightWrite = control.guardCommand(async (assertCurrent) => {
        entered.resolve();
        await release.promise;
        try {
          await atomicWriteWithGate(target, JSON.stringify({ writer: 'legacy-stale', rev: 2 }), assertCurrent);
        } finally {
          events.push('in-flight-settled');
        }
      });

      await entered.promise;

      let flushCalls = 0;
      let stopCalls = 0;
      const retirePromise = control.retire({
        stop: () => {
          stopCalls += 1;
          events.push('stop');
        },
        flush: async () => {
          flushCalls += 1;
          events.push('flush');
          await atomicWriteWithGate(target, JSON.stringify({ writer: 'legacy-final-flush', rev: 2 }), () => {});
        },
      });

      expect(control.isActive()).toBe(false);
      expect(stopCalls).toBe(1);
      expect(() => control.assertActive()).toThrow(/managed by Host/);

      const coalesced = control.retire({
        stop: () => { stopCalls += 1; },
        flush: async () => { flushCalls += 1; },
      });
      expect(coalesced).toBe(retirePromise);
      expect(stopCalls).toBe(1);

      await Promise.resolve();
      expect(flushCalls).toBe(0);

      release.resolve();
      await expect(inFlightWrite).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      await retirePromise;

      expect(flushCalls).toBe(1);
      expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({ writer: 'legacy-final-flush', rev: 2 });

      const afterSettled = control.retire({
        stop: () => { stopCalls += 1; },
        flush: async () => { flushCalls += 1; },
      });
      expect(afterSettled).toBe(retirePromise);
      await afterSettled;
      expect(stopCalls).toBe(1);
      expect(flushCalls).toBe(1);

      await atomicWriteWithGate(target, JSON.stringify({ writer: 'host', rev: 3 }), () => {});
      await expect(control.guardCommand(async () => 'should-fail')).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
      expect(JSON.parse(fs.readFileSync(target, 'utf8'))).toEqual({ writer: 'host', rev: 3 });

      expect(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
      expect(events).toEqual(['stop', 'in-flight-settled', 'flush']);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('supports starting in retired mode and permanently rejects commands and captures for the process lifetime', async () => {
    const control = createProviderShareLegacyControl({ initialActive: false });
    expect(control.isActive()).toBe(false);
    expect(() => control.assertActive()).toThrow(/managed by Host/);
    expect(() => control.capture()).toThrow(/managed by Host/);
    await expect(control.guardCommand(async () => 'never')).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  });

  it('fences previously captured guards immediately upon retire even when flush runs without prior in-flight work', async () => {
    const control = createProviderShareLegacyControl();
    const captured = control.capture();
    expect(() => captured()).not.toThrow();

    let flushed = 0;
    await control.retire({
      flush: () => { flushed += 1; },
    });
    expect(flushed).toBe(1);
    expect(() => captured()).toThrow(/managed by Host/);
    expect(control.isActive()).toBe(false);
  });

  it('seals retirement on the first call so no-flush retirement blocks later or concurrent flush writes', async () => {
    const settledControl = createProviderShareLegacyControl();
    let settledStopCalls = 0;
    let settledFlushCalls = 0;
    const firstSettled = settledControl.retire({
      stop: () => { settledStopCalls += 1; },
    });
    await firstSettled;
    const secondSettled = settledControl.retire({
      stop: () => { settledStopCalls += 1; },
      flush: async () => { settledFlushCalls += 1; },
    });
    expect(secondSettled).toBe(firstSettled);
    await secondSettled;
    expect(settledStopCalls).toBe(1);
    expect(settledFlushCalls).toBe(0);

    const drainingControl = createProviderShareLegacyControl();
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const inFlight = drainingControl.guardCommand(async (assertCurrent) => {
      entered.resolve();
      await release.promise;
      assertCurrent();
    });
    await entered.promise;

    let drainStopCalls = 0;
    let drainFlushCalls = 0;
    const firstDrain = drainingControl.retire({
      stop: () => { drainStopCalls += 1; },
    });
    const concurrentFlush = drainingControl.retire({
      stop: () => { drainStopCalls += 1; },
      flush: async () => { drainFlushCalls += 1; },
    });
    expect(concurrentFlush).toBe(firstDrain);

    release.resolve();
    await expect(inFlight).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
    await firstDrain;

    const afterDrainFlush = drainingControl.retire({
      stop: () => { drainStopCalls += 1; },
      flush: async () => { drainFlushCalls += 1; },
    });
    expect(afterDrainFlush).toBe(firstDrain);
    await afterDrainFlush;
    expect(drainStopCalls).toBe(1);
    expect(drainFlushCalls).toBe(0);

    const initialRetired = createProviderShareLegacyControl({ initialActive: false });
    let initialFlushCalls = 0;
    const initialFirst = initialRetired.retire({
      flush: async () => { initialFlushCalls += 1; },
    });
    const initialSecond = initialRetired.retire({
      flush: async () => { initialFlushCalls += 1; },
    });
    expect(initialSecond).toBe(initialFirst);
    await initialFirst;
    expect(initialFlushCalls).toBe(0);
  });

  it('hands off file ownership across separate legacy and host processes without stale overwrite or leftover temp files', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-share-handover-proc-'));
    const target = path.join(dir, 'share-state.json');
    const desktopRoot = path.resolve(import.meta.dirname, '../../../..');
    const slowArgs = process.env.CINDY_TEST_SLOW_FS === '1'
      ? ['--import', '../host/src/loaders/test-slow-fs.ts']
      : [];
    const legacyScript = `
      import { open, rename, unlink } from 'node:fs/promises';
      import { createProviderShareLegacyControl } from './src/main/device-link/providerShareLegacyControlCore.ts';
      const file = process.argv[1];
      async function writeAtomic(payload, check) {
        check();
        const tmp = file + '.' + process.pid + '.' + Math.random().toString(16).slice(2) + '.tmp';
        const handle = await open(tmp, 'wx', 0o600);
        try {
          try { check(); await handle.writeFile(JSON.stringify(payload), 'utf8'); } finally { await handle.close(); }
          check();
          await rename(tmp, file);
        } catch (err) {
          await unlink(tmp).catch(() => {});
          throw err;
        }
      }
      const control = createProviderShareLegacyControl();
      await control.guardCommand(check => writeAtomic({ writer: 'legacy-initial', rev: 1 }, check));
      const inFlight = Array.from({ length: 4 }, (_, idx) => control.guardCommand(async check => {
        await writeAtomic({ writer: 'legacy-stale-' + idx, rev: 10 + idx }, check);
      }).catch(err => err?.code ?? String(err)));
      const retired = control.retire({
        flush: () => writeAtomic({ writer: 'legacy-flushed', rev: 2 }, () => {}),
      });
      await Promise.all(inFlight);
      await retired;
      const trace = globalThis[Symbol.for('cindy.testSlowFs')];
      const first = trace?.first ?? [];
      const positive = first.filter(ms => ms > 0);
      if (process.env.CINDY_TEST_SLOW_FS === '1' && positive.length === 0) throw new Error('missing positive slowfs delay in legacy child');
      console.log('# slowfs-exit-trace role=legacy pid=' + process.pid + ' seed=' + (trace?.seed ?? 'none') + ' recorded=' + first.length + ' positive=' + positive.length + ' maxMs=' + (positive.length ? Math.max(...positive) : 0));
    `;
    const hostScript = `
      import { open, readFile, rename, unlink } from 'node:fs/promises';
      const file = process.argv[1];
      const before = JSON.parse(await readFile(file, 'utf8'));
      if (before.writer !== 'legacy-flushed' || before.rev !== 2) throw new Error('unexpected pre-handover state: ' + JSON.stringify(before));
      for (let step = 3; step <= 6; step += 1) {
        const tmp = file + '.' + process.pid + '.' + step + '.tmp';
        const handle = await open(tmp, 'wx', 0o600);
        try {
          try { await handle.writeFile(JSON.stringify({ writer: 'host', rev: step }), 'utf8'); } finally { await handle.close(); }
          await rename(tmp, file);
        } catch (err) {
          await unlink(tmp).catch(() => {});
          throw err;
        }
      }
      const trace = globalThis[Symbol.for('cindy.testSlowFs')];
      const first = trace?.first ?? [];
      const positive = first.filter(ms => ms > 0);
      if (process.env.CINDY_TEST_SLOW_FS === '1' && positive.length === 0) throw new Error('missing positive slowfs delay in host child');
      console.log('# slowfs-exit-trace role=host pid=' + process.pid + ' seed=' + (trace?.seed ?? 'none') + ' recorded=' + first.length + ' positive=' + positive.length + ' maxMs=' + (positive.length ? Math.max(...positive) : 0));
    `;
    try {
      const legacy = await execFileAsync(
        process.execPath,
        ['--import', 'tsx', ...slowArgs, '--input-type=module', '-e', legacyScript, target],
        { cwd: desktopRoot, env: { ...process.env, TSX_DISABLE_CACHE: '1' } },
      );
      process.stdout.write(legacy.stdout);
      const host = await execFileAsync(
        process.execPath,
        ['--import', 'tsx', ...slowArgs, '--input-type=module', '-e', hostScript, target],
        { cwd: desktopRoot, env: { ...process.env, TSX_DISABLE_CACHE: '1' } },
      );
      process.stdout.write(host.stdout);

      expect(JSON.parse(await readFile(target, 'utf8'))).toEqual({ writer: 'host', rev: 6 });
      expect(fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'))).toEqual([]);
      if (process.env.CINDY_TEST_SLOW_FS === '1') {
        expect(legacy.stdout).toMatch(/role=legacy pid=\d+ seed=\d+ recorded=[1-9]\d* positive=[1-9]\d* maxMs=[1-9]\d*/);
        expect(host.stdout).toMatch(/role=host pid=\d+ seed=\d+ recorded=[1-9]\d* positive=[1-9]\d* maxMs=[1-9]\d*/);
      } else {
        expect(legacy.stdout).toMatch(/role=legacy pid=\d+ seed=none recorded=0 positive=0 maxMs=0/);
        expect(host.stdout).toMatch(/role=host pid=\d+ seed=none recorded=0 positive=0 maxMs=0/);
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});
