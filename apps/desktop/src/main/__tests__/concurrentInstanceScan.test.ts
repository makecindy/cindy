import { afterEach, describe, expect, it, vi } from 'vitest';
import path from 'node:path';

const logged = vi.hoisted(() => [] as Array<{ message: string; meta?: unknown }>);

vi.mock('../logger.js', () => ({
  createLogger: () => ({
    trace: () => {},
    debug: () => {},
    info: (message: string, meta?: unknown) => { logged.push({ message, meta }); },
    warn: () => {},
    error: () => {},
    fatal: () => {},
  }),
}));

import {
  findConcurrentLiveInstancePids,
  hasFreshStaleProcessProof,
  processProofKey,
  type ConcurrentInstanceScanDeps,
} from '../concurrentInstanceScan.js';

function makeDeps(opts: {
  raw?: string;
  readFileByCall?: string[];
  lockTarget?: string;
  lockMtimeMs?: number;
  readProcessIdentity: ConcurrentInstanceScanDeps['readProcessIdentity'];
  unlink?: ConcurrentInstanceScanDeps['unlink'];
}): ConcurrentInstanceScanDeps {
  const enoent = () => Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
  const readCalls = [...(opts.readFileByCall ?? [])];
  return {
    readdir: async () => (opts.raw !== undefined ? ['4242.json'] : []),
    readFile: async () => {
      if (opts.readFileByCall !== undefined) {
        const next = readCalls.shift();
        if (next === undefined) throw enoent();
        return next;
      }
      if (opts.raw === undefined) throw enoent();
      return opts.raw;
    },
    readlink: async () => {
      if (opts.lockTarget === undefined) throw enoent();
      return opts.lockTarget;
    },
    lstat: async () => ({
      isDirectory: () => false,
      isFile: () => false,
      isSymbolicLink: () => true,
      mtimeMs: opts.lockMtimeMs,
    }),
    selfPid: () => 99999,
    isPidAlive: (pid) => pid === 4242,
    readProcessIdentity: opts.readProcessIdentity,
    ...(opts.unlink ? { unlink: opts.unlink } : {}),
  };
}

afterEach(() => {
  logged.length = 0;
  vi.useRealTimers();
});

describe('concurrentInstanceScan stale PID proof & log deduplication', () => {
  it('logs stale registry PID reuse once per fingerprint, holds proof for 60s, and ignores null discovery probes', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000_000);
    const userDataDir = '/tmp/cindy-stale-proof-registry';
    const raw = JSON.stringify({ pid: 4242, userDataDir, startedAtMs: 1_000_000, rootDir: '/Applications/Cindy.app' });
    const proofKey = processProofKey(userDataDir, 'registry', `4242.json\u0000${raw}`);
    const nonCindy = () => ({ startedAtMs: 5_000_000, command: '/usr/libexec/microstackshot' });

    expect(await findConcurrentLiveInstancePids(makeDeps({ raw, readProcessIdentity: nonCindy }), userDataDir)).toEqual([]);
    expect(hasFreshStaleProcessProof(proofKey)).toBe(true);
    expect(logged).toHaveLength(1);

    vi.advanceTimersByTime(59_000);
    expect(hasFreshStaleProcessProof(proofKey)).toBe(true);

    expect(await findConcurrentLiveInstancePids(makeDeps({ raw, readProcessIdentity: () => null }), userDataDir)).toEqual([4242]);
    expect(await findConcurrentLiveInstancePids(makeDeps({ raw, readProcessIdentity: nonCindy }), userDataDir)).toEqual([]);
    expect(logged).toHaveLength(1);

    vi.advanceTimersByTime(60_000);
    expect(hasFreshStaleProcessProof(proofKey)).toBe(false);
    expect(await findConcurrentLiveInstancePids(makeDeps({ raw, readProcessIdentity: nonCindy }), userDataDir)).toEqual([]);
    expect(hasFreshStaleProcessProof(proofKey)).toBe(true);
    expect(logged).toHaveLength(1);

    const liveCindy = () => ({ startedAtMs: 5_000_000, command: '/Applications/Cindy.app/Contents/MacOS/Cindy' });
    expect(await findConcurrentLiveInstancePids(makeDeps({ raw, readProcessIdentity: liveCindy }), userDataDir)).toEqual([4242]);
    expect(hasFreshStaleProcessProof(proofKey)).toBe(false);
    expect(await findConcurrentLiveInstancePids(makeDeps({ raw, readProcessIdentity: nonCindy }), userDataDir)).toEqual([]);
    expect(logged).toHaveLength(2);
  });

  it('deduplicates stale SingletonLock PID reuse logs and revokes proof if Cindy re-appears', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(20_000_000);
    const userDataDir = '/tmp/cindy-stale-proof-lock';
    const lockTarget = 'host-4242';
    const lockMtimeMs = 1_000_000;
    const proofKey = processProofKey(userDataDir, 'singleton-lock', `${lockTarget}\u0000${lockMtimeMs}`);
    const nonCindy = () => ({ startedAtMs: 5_000_000, command: '/usr/libexec/microstackshot' });

    expect(await findConcurrentLiveInstancePids(
      makeDeps({ lockTarget, lockMtimeMs, readProcessIdentity: nonCindy }),
      userDataDir,
    )).toEqual([]);
    expect(await findConcurrentLiveInstancePids(
      makeDeps({ lockTarget, lockMtimeMs, readProcessIdentity: nonCindy }),
      userDataDir,
    )).toEqual([]);
    expect(hasFreshStaleProcessProof(proofKey)).toBe(true);
    expect(logged).toHaveLength(1);

    const liveCindy = () => ({ startedAtMs: 5_000_000, command: '/Applications/Cindy.app/Contents/MacOS/Cindy' });
    expect(await findConcurrentLiveInstancePids(
      makeDeps({ lockTarget, lockMtimeMs, readProcessIdentity: liveCindy }),
      userDataDir,
    )).toEqual([4242]);
    expect(hasFreshStaleProcessProof(proofKey)).toBe(false);
  });
});

describe('concurrentInstanceScan stale registry record cleanup', () => {
  const userDataDir = '/tmp/cindy-stale-cleanup';
  const raw = JSON.stringify({
    schemaVersion: 1,
    instanceId: 'stale-instance',
    pid: 4242,
    userDataDir,
    startedAtMs: 1_000_000,
    rootDir: '/Applications/Cindy.app',
  });
  const nonCindy = () => ({ startedAtMs: 5_000_000, command: '/usr/libexec/microstackshot' });

  it('deletes a proven-stale registry record and its backup, swallowing unlink failures', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000_000);
    const unlinked: string[] = [];
    const deps = makeDeps({
      raw,
      readProcessIdentity: nonCindy,
      unlink: async (file) => {
        unlinked.push(file);
        if (file.endsWith('.bak')) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
      },
    });

    expect(await findConcurrentLiveInstancePids(deps, userDataDir)).toEqual([]);
    expect(unlinked).toEqual([
      path.join(userDataDir, '.dev-instances', '4242.json'),
      path.join(userDataDir, '.dev-instances', '4242.json.bak'),
    ]);
    expect(logged).toHaveLength(1);
  });

  it('never deletes unless provenance definitively proves the record dead', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000_000);
    const unlinked: string[] = [];
    const unlink = async (file: string) => { unlinked.push(file); };

    expect(await findConcurrentLiveInstancePids(
      makeDeps({ raw, readProcessIdentity: () => null, unlink }),
      userDataDir,
    )).toEqual([4242]);
    expect(unlinked).toEqual([]);

    const liveCindy = () => ({ startedAtMs: 5_000_000, command: '/Applications/Cindy.app/Contents/MacOS/Cindy' });
    expect(await findConcurrentLiveInstancePids(
      makeDeps({ raw, readProcessIdentity: liveCindy, unlink }),
      userDataDir,
    )).toEqual([4242]);
    expect(unlinked).toEqual([]);
    expect(logged).toHaveLength(0);
  });

  it('gives up cleanup when the record was rewritten while identity was being queried', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000_000);
    const unlinked: string[] = [];
    const replacedRaw = JSON.stringify({
      schemaVersion: 1,
      instanceId: 'live-instance',
      pid: 4242,
      userDataDir,
      startedAtMs: 9_900_000,
      rootDir: '/Applications/Cindy.app',
    });
    const deps = makeDeps({
      raw,
      readFileByCall: [raw, replacedRaw],
      readProcessIdentity: nonCindy,
      unlink: async (file) => { unlinked.push(file); },
    });

    expect(await findConcurrentLiveInstancePids(deps, userDataDir)).toEqual([]);
    expect(unlinked).toEqual([]);
    expect(logged).toHaveLength(1);
  });

  it('deletes only the backup that still holds the stale text when canonical was rewritten', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000_000);
    const unlinked: string[] = [];
    const replacedRaw = JSON.stringify({
      schemaVersion: 1,
      instanceId: 'live-instance',
      pid: 4242,
      userDataDir,
      startedAtMs: 9_900_000,
      rootDir: '/Applications/Cindy.app',
    });
    const deps = makeDeps({
      raw,
      readFileByCall: [raw, replacedRaw, raw],
      readProcessIdentity: nonCindy,
      unlink: async (file) => { unlinked.push(file); },
    });

    expect(await findConcurrentLiveInstancePids(deps, userDataDir)).toEqual([]);
    expect(unlinked).toEqual([path.join(userDataDir, '.dev-instances', '4242.json.bak')]);
  });

  it('keeps a record whose shape it does not recognize', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000_000);
    const unlinked: string[] = [];
    const foreignRaw = JSON.stringify({
      pid: 4242,
      userDataDir,
      startedAtMs: 1_000_000,
      note: 'another tool',
    });
    const deps = makeDeps({
      raw: foreignRaw,
      readProcessIdentity: nonCindy,
      unlink: async (file) => { unlinked.push(file); },
    });

    expect(await findConcurrentLiveInstancePids(deps, userDataDir)).toEqual([]);
    expect(unlinked).toEqual([]);
  });
});
