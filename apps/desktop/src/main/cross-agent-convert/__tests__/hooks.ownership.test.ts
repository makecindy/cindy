import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { convertHooks } from '../converters/hooks.js';
import type { MigrationItem } from '../types.js';

const posix = process.platform !== 'win32';

let wd: string;

beforeEach(async () => {
  wd = await fs.mkdtemp(path.join(os.tmpdir(), 'xagent-hooks-ownership-'));
});

afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(wd, { recursive: true, force: true });
});

function toClaudeItem(): MigrationItem {
  return {
    id: 'hooks:0',
    kind: 'hooks',
    direction: 'to-claude',
    label: 'hooks',
    source: path.join(wd, '.codex', 'hooks.json'),
    target: path.join(wd, '.claude', 'settings.json'),
  };
}

async function setupCodexHooks(): Promise<void> {
  const file = path.join(wd, '.codex', 'hooks.json');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, JSON.stringify({
    hooks: {
      Stop: [{ hooks: [{ type: 'command', command: 'echo done' }] }],
    },
  }));
}

async function findSupplementaryGid(): Promise<number | null> {
  if (!posix || !process.getegid || !process.getgroups) return null;
  const primary = process.getegid();
  const groups = process.getgroups();
  const probe = path.join(wd, '.gid-probe');
  await fs.writeFile(probe, 'x');
  try {
    for (const gid of groups) {
      if (gid === primary) continue;
      try {
        await fs.chown(probe, -1, gid);
        const stat = await fs.lstat(probe);
        if (stat.gid === gid) return gid;
      } catch {
        continue;
      }
    }
    return null;
  } finally {
    await fs.rm(probe, { force: true });
  }
}

async function listTempFiles(dir: string): Promise<string[]> {
  const entries = await fs.readdir(dir);
  return entries.filter((entry) => entry.endsWith('.tmp'));
}

describe('Claude hooks ownership preservation', () => {
  it.runIf(posix)('preserves uid, supplementary gid, and 0660 mode with open(0600) -> chown -> writeFile -> chmod ordering', async () => {
    const altGid = await findSupplementaryGid();
    if (altGid === null) return;

    await setupCodexHooks();
    const target = path.join(wd, '.claude', 'settings.json');
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, JSON.stringify({ theme: 'dark' }), { mode: 0o660 });
    await fs.chown(target, -1, altGid);
    await fs.chmod(target, 0o660);
    const before = await fs.lstat(target);
    expect(before.gid).toBe(altGid);
    expect(before.mode & 0o777).toBe(0o660);

    const events: string[] = [];
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (p, flags, mode) => {
      const handle = await realOpen(p, flags, mode);
      if (String(p).endsWith('.tmp')) {
        events.push(`open:${Number(mode).toString(8)}`);
        const realChown = handle.chown.bind(handle);
        const realWriteFile = handle.writeFile.bind(handle);
        const realChmod = handle.chmod.bind(handle);
        vi.spyOn(handle, 'chown').mockImplementation(async (uid, gid) => {
          events.push(`chown:${uid}:${gid}`);
          return realChown(uid, gid);
        });
        vi.spyOn(handle, 'writeFile').mockImplementation(async (...args) => {
          events.push('writeFile');
          return realWriteFile(...args);
        });
        vi.spyOn(handle, 'chmod').mockImplementation(async (nextMode) => {
          events.push(`chmod:${Number(nextMode).toString(8)}`);
          return realChmod(nextMode);
        });
      }
      return handle;
    });

    const outcome = await convertHooks(toClaudeItem());
    expect(outcome.status).toBe('success');
    expect(events).toEqual([
      'open:600',
      `chown:${before.uid}:${altGid}`,
      'writeFile',
      'chmod:660',
    ]);

    const after = await fs.lstat(target);
    expect(after.uid).toBe(before.uid);
    expect(after.gid).toBe(altGid);
    expect(after.mode & 0o777).toBe(0o660);
    const parsed = JSON.parse(await fs.readFile(target, 'utf8')) as {
      theme: string;
      hooks: { Stop: unknown[] };
    };
    expect(parsed.theme).toBe('dark');
    expect(parsed.hooks.Stop).toHaveLength(1);
    expect(await listTempFiles(path.dirname(target))).toEqual([]);
  });

  it.runIf(posix)('fails without writing, chmodding, or publishing when chown rejects with EPERM', async () => {
    const altGid = await findSupplementaryGid();
    if (altGid === null) return;

    await setupCodexHooks();
    const target = path.join(wd, '.claude', 'settings.json');
    const originalContent = JSON.stringify({ theme: 'dark' });
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, originalContent, { mode: 0o660 });
    await fs.chown(target, -1, altGid);
    await fs.chmod(target, 0o660);
    const before = await fs.lstat(target);

    const writeFileSpy = vi.fn();
    const chmodSpy = vi.fn();
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (p, flags, mode) => {
      const handle = await realOpen(p, flags, mode);
      if (String(p).endsWith('.tmp')) {
        vi.spyOn(handle, 'chown').mockRejectedValue(
          Object.assign(new Error('operation not permitted'), { code: 'EPERM' }),
        );
        vi.spyOn(handle, 'writeFile').mockImplementation(async (...args) => {
          writeFileSpy(...args);
        });
        vi.spyOn(handle, 'chmod').mockImplementation(async (...args) => {
          chmodSpy(...args);
        });
      }
      return handle;
    });

    const outcome = await convertHooks(toClaudeItem());
    expect(outcome.status).toBe('failed');
    expect(writeFileSpy).not.toHaveBeenCalled();
    expect(chmodSpy).not.toHaveBeenCalled();
    expect(await fs.readFile(target, 'utf8')).toBe(originalContent);
    const after = await fs.lstat(target);
    expect(after.uid).toBe(before.uid);
    expect(after.gid).toBe(altGid);
    expect(after.mode & 0o777).toBe(0o660);
    expect(await listTempFiles(path.dirname(target))).toEqual([]);
  });

  it.runIf(posix)('aborts before writeFile and chmod when chown resolves without updating gid', async () => {
    const altGid = await findSupplementaryGid();
    if (altGid === null) return;

    await setupCodexHooks();
    const target = path.join(wd, '.claude', 'settings.json');
    const originalContent = JSON.stringify({ theme: 'dark' });
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, originalContent, { mode: 0o660 });
    await fs.chown(target, -1, altGid);
    await fs.chmod(target, 0o660);
    const before = await fs.lstat(target);

    const writeFileSpy = vi.fn();
    const chmodSpy = vi.fn();
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (p, flags, mode) => {
      const handle = await realOpen(p, flags, mode);
      if (String(p).endsWith('.tmp')) {
        vi.spyOn(handle, 'chown').mockResolvedValue(undefined);
        vi.spyOn(handle, 'writeFile').mockImplementation(async (...args) => {
          writeFileSpy(...args);
        });
        vi.spyOn(handle, 'chmod').mockImplementation(async (...args) => {
          chmodSpy(...args);
        });
      }
      return handle;
    });

    const outcome = await convertHooks(toClaudeItem());
    expect(outcome.status).toBe('failed');
    expect(writeFileSpy).not.toHaveBeenCalled();
    expect(chmodSpy).not.toHaveBeenCalled();
    expect(await fs.readFile(target, 'utf8')).toBe(originalContent);
    const after = await fs.lstat(target);
    expect(after.uid).toBe(before.uid);
    expect(after.gid).toBe(altGid);
    expect(after.mode & 0o777).toBe(0o660);
    expect(await listTempFiles(path.dirname(target))).toEqual([]);
  });

  it.runIf(posix)('fails closed if staged file metadata drifts before publish and checks before final assertBeforeWrite', async () => {
    const altGid = await findSupplementaryGid();
    if (altGid === null) return;

    await setupCodexHooks();
    const target = path.join(wd, '.claude', 'settings.json');
    const originalContent = JSON.stringify({ theme: 'dark' });
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, originalContent, { mode: 0o660 });
    await fs.chown(target, -1, altGid);
    await fs.chmod(target, 0o660);
    const before = await fs.lstat(target);

    let stagedPath = '';
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (p, flags, mode) => {
      const handle = await realOpen(p, flags, mode);
      if (String(p).endsWith('.tmp')) {
        stagedPath = String(p);
        const realClose = handle.close.bind(handle);
        vi.spyOn(handle, 'close').mockImplementation(async () => {
          await realClose();
          await fs.chmod(stagedPath, 0o600);
        });
      }
      return handle;
    });

    const assertBeforeWrite = vi.fn();
    const outcome = await convertHooks(toClaudeItem(), assertBeforeWrite);
    expect(outcome.status).toBe('failed');
    expect(assertBeforeWrite).toHaveBeenCalledTimes(2);
    expect(await fs.readFile(target, 'utf8')).toBe(originalContent);
    const after = await fs.lstat(target);
    expect(after.uid).toBe(before.uid);
    expect(after.gid).toBe(altGid);
    expect(after.mode & 0o777).toBe(0o660);
    expect(await listTempFiles(path.dirname(target))).toEqual([]);
  });

  it.runIf(posix)('detects concurrent gid change on target settings.json without relying on ctime drift', async () => {
    const altGid = await findSupplementaryGid();
    if (altGid === null) return;

    await setupCodexHooks();
    const target = path.join(wd, '.claude', 'settings.json');
    const originalContent = JSON.stringify({ theme: 'dark' });
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, originalContent, { mode: 0o660 });
    await fs.chmod(target, 0o660);
    const before = await fs.lstat(target, { bigint: true });

    let targetLstatCalls = 0;
    const realLstat = fs.lstat.bind(fs);
    vi.spyOn(fs, 'lstat').mockImplementation(async (p, opts) => {
      const stat = await realLstat(p, opts as never);
      if (String(p) === target) {
        targetLstatCalls += 1;
        if (targetLstatCalls >= 3) {
          return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
            gid: BigInt(altGid),
            ctimeNs: before.ctimeNs,
            mtimeNs: before.mtimeNs,
          });
        }
      }
      return stat;
    });

    const outcome = await convertHooks(toClaudeItem());
    expect(outcome.status).toBe('failed');
    expect(await fs.readFile(target, 'utf8')).toBe(originalContent);
    expect(await listTempFiles(path.dirname(target))).toEqual([]);
  });

  it.runIf(posix)('detects uid or gid drift in verifyWritableFile right before publish', async () => {
    const altGid = await findSupplementaryGid();
    if (altGid === null) return;

    await setupCodexHooks();
    const target = path.join(wd, '.claude', 'settings.json');
    const originalContent = JSON.stringify({ theme: 'dark' });
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, originalContent, { mode: 0o660 });
    await fs.chmod(target, 0o660);

    let targetOpenCalls = 0;
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (p, flags, mode) => {
      const handle = await realOpen(p, flags, mode);
      if (String(p) === target) {
        targetOpenCalls += 1;
        if (targetOpenCalls === 2) {
          const realStat = handle.stat.bind(handle);
          vi.spyOn(handle, 'stat').mockImplementation(async (opts?: unknown) => {
            const stat = await realStat(opts as never);
            return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
              uid: BigInt(Number(stat.uid) + 1),
              gid: BigInt(altGid),
            });
          });
        }
      }
      return handle;
    });

    const outcome = await convertHooks(toClaudeItem());
    expect(outcome.status).toBe('failed');
    expect(await fs.readFile(target, 'utf8')).toBe(originalContent);
    expect(await listTempFiles(path.dirname(target))).toEqual([]);
  });

  it('creates new settings.json with 0600 and default ownership when missing', async () => {
    await setupCodexHooks();
    const target = path.join(wd, '.claude', 'settings.json');

    const outcome = await convertHooks(toClaudeItem());
    expect(outcome.status).toBe('success');
    const stat = await fs.lstat(target);
    if (posix) {
      expect(stat.uid).toBe(process.geteuid!());
      expect(stat.gid).toBe(process.getegid!());
      expect(stat.mode & 0o777).toBe(0o600);
    }
    const parsed = JSON.parse(await fs.readFile(target, 'utf8')) as {
      hooks: { Stop: unknown[] };
    };
    expect(parsed.hooks.Stop).toHaveLength(1);
    expect(await listTempFiles(path.dirname(target))).toEqual([]);
  });

  it('imports existing same-group settings.json normally without calling chown', async () => {
    await setupCodexHooks();
    const target = path.join(wd, '.claude', 'settings.json');
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, JSON.stringify({ theme: 'dark' }), { mode: 0o640 });
    if (posix) await fs.chmod(target, 0o640);
    const before = await fs.lstat(target);

    const chownSpy = vi.fn();
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (p, flags, mode) => {
      const handle = await realOpen(p, flags, mode);
      if (String(p).endsWith('.tmp')) {
        vi.spyOn(handle, 'chown').mockImplementation(async (...args) => {
          chownSpy(...args);
        });
      }
      return handle;
    });

    const outcome = await convertHooks(toClaudeItem());
    expect(outcome.status).toBe('success');
    expect(chownSpy).not.toHaveBeenCalled();
    const after = await fs.lstat(target);
    expect(after.uid).toBe(before.uid);
    expect(after.gid).toBe(before.gid);
    if (posix) expect(after.mode & 0o777).toBe(0o640);
    expect(await listTempFiles(path.dirname(target))).toEqual([]);
  });
});
