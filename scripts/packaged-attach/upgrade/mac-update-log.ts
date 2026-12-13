import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_MAC_UPDATE_SCRIPT_TIMINGS } from '../../../apps/desktop/src/main/updateScriptMacOS.ts';
import { readProcessIdentity } from '../../../apps/host/scripts/host-package-launch.ts';
import { until } from '../run-dir.mts';

type FilePosition = { dev: bigint; ino: bigint; size: bigint };

export async function openLog(file: string) {
  try { return await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

export async function readRange(file: FileHandle, start: number, length: number) {
  const bytes = Buffer.alloc(length);
  let read = 0;
  while (read < length) {
    const { bytesRead } = await file.read(bytes, read, length - read, start + read);
    assert.ok(bytesRead > 0, 'update log truncated during read');
    read += bytesRead;
  }
  return bytes;
}

export async function prefixDigest(file: FileHandle, size: number) {
  const digest = createHash('sha256');
  for (let at = 0; at < size; at += 262144) digest.update(await readRange(file, at, Math.min(262144, size - at)));
  return digest.digest('hex');
}

export async function position(file: string) {
  const log = await openLog(file);
  if (!log) return;
  try {
    const stat = await log.stat({ bigint: true });
    assert.ok(stat.isFile(), 'regular update log required');
    const size = Number(stat.size);
    assert.ok(Number.isSafeInteger(size));
    return { dev: stat.dev, ino: stat.ino, size: stat.size, boundary: await prefixDigest(log, size) };
  } finally { await log.close(); }
}

export async function observeMacUpdate(file: string, old: { pid: number; started: string; executable: string; bundle: string },
  deadline: number, processIdentity: typeof readProcessIdentity = readProcessIdentity) {
  const original = processIdentity(old.pid);
  assert.ok(original?.executable === old.executable && original.started === old.started, 'old process identity changed');
  const before = await position(file);
  let identity: FilePosition | undefined = before;
  const name = path.basename(old.bundle, '.app');
  const verified = 'PROCESS VERIFIED: ' + name + ' main process is running; window activation is a separate presentation state';
  const failure = 'PROCESS START FAILED: ' + name + ' NOT running ' + DEFAULT_MAC_UPDATE_SCRIPT_TIMINGS.verifyTimeoutSeconds +
    's after open — likely Gatekeeper-blocked or new bundle is corrupt';
  async function events() {
    const log = await openLog(file);
    if (!log) {
      assert.ok(!identity, 'update log disappeared');
      return [];
    }
    try {
      const stat = await log.stat({ bigint: true });
      identity ??= stat;
      const offset = before?.size ?? 0n;
      assert.ok(stat.isFile() && identity.dev === stat.dev && identity.ino === stat.ino && stat.size >= offset, 'update log replaced or truncated');
      assert.ok(stat.size <= BigInt(Number.MAX_SAFE_INTEGER));
      const length = Number(stat.size - offset);
      assert.ok(length <= 1024 * 1024, 'update log exceeded observation budget');
      if (!length) return [];
      const bytes = await readRange(log, Number(offset), length);
      if (before) assert.equal(await prefixDigest(log, Number(offset)), before.boundary, 'update log boundary changed');
      const lines = bytes.toString('utf8').split('\n').slice(0, -1).flatMap(line => {
        const match = /^\[[^\]\r\n]+\] (.+)$/.exec(line);
        return match ? [match[1]] : [];
      });
      const starts = lines.filter(line => line.startsWith('Update script started, waiting for PID '));
      if (!starts.length) return [];
      assert.deepEqual(starts, ['Update script started, waiting for PID ' + old.pid], 'multiple or unrelated updaters');
      const trace = lines.slice(lines.indexOf(starts[0]) + 1);
      if (trace.length) assert.equal(trace[0], 'target app="' + old.bundle + '" appName="' + name + '"', 'wrong update target');
      assert.ok(!trace.some(line => /sending SIGKILL|SIGKILL stragglers|terminating before swap|^FATAL:|^DITTO FAILED/.test(line)), 'updater forced exit or failed');
      return trace;
    } finally { await log.close(); }
  }
  return {
    waitForOldExit: () => until('old process exit', deadline, async () => {
      const trace = await events();
      if (!trace.includes('Process ' + old.pid + ' exited, waiting for filesystem to settle')) return;
      const now = processIdentity(old.pid);
      assert.ok(!now || now.started !== old.started, 'old process is still alive');
      return { pid: old.pid, started: old.started, cause: 'self' as const };
    }),
    finish: () => until('native update outcome', deadline, async () => {
      const trace = await events();
      if (!trace.includes('Cleanup done')) return;
      const markers = ['Process ' + old.pid + ' exited, waiting for filesystem to settle', 'ditto exit code: 0',
        'Removing old app: ' + old.bundle, 'Moving new app into place', 'mv exit code: 0',
        'Starting app: open "' + old.bundle + '" --args "--xdt-update-relaunch"'];
      let last = -1;
      for (const marker of markers) {
        const at = trace.indexOf(marker);
        assert.ok(at > last && at === trace.lastIndexOf(marker), 'incomplete or repeated replacement');
        last = at;
      }
      const launch = trace.slice(last + 1);
      const initial = /^open exit code: (\d+)$/.exec(launch[0]);
      assert.ok(initial, 'missing first LaunchServices result');
      const firstOpenExit = Number(initial[1]);
      const retry = launch.filter(line => /^initial open failed \(exit \d+\), still not up after \d+s — retrying open$/.test(line));
      assert.ok(retry.length <= 1 && (!retry.length || firstOpenExit > 0 && retry[0].startsWith('initial open failed (exit ' + firstOpenExit + '),')));
      const outcomes = trace.filter(line => line.startsWith('PROCESS VERIFIED:') || line.startsWith('PROCESS START FAILED:'));
      assert.equal(outcomes.length, 1, 'missing or conflicting process outcome');
      assert.ok(outcomes[0] === verified || outcomes[0] === failure, 'invalid process outcome');
      assert.ok(launch.indexOf(outcomes[0]) > 0 && launch.indexOf(outcomes[0]) < launch.indexOf('Cleanup done') && (!retry.length || launch.indexOf(retry[0]) < launch.indexOf(outcomes[0])));
      return { firstOpenExit, updaterRetried: retry.length === 1, processStartFailed: outcomes[0] === failure };
    }),
  };
}
