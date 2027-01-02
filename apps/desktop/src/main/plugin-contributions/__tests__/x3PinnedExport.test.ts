import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import JSZip from 'jszip';
import { expect, it, vi } from 'vitest';
import { snapshotInstalledGhostPackage } from '../../cindy-brain/exportGhostPackage.js';
import type { InstalledGhost } from '../../../shared/ghost.js';

function freezeDirTimestamps(dirPath: string): { restore(): void; syncDisk(): void } {
  const baseline = fs.lstatSync(dirPath, { bigint: true });
  const freeze = <T>(stat: T): T => {
    if (!stat || typeof stat !== 'object') return stat;
    const candidate = stat as Partial<fs.BigIntStats>;
    if (candidate.dev !== baseline.dev || candidate.ino !== baseline.ino) return stat;
    return new Proxy(stat as object, {
      get(target, prop, receiver) {
        if (prop === 'ctimeNs') return baseline.ctimeNs;
        if (prop === 'mtimeNs') return baseline.mtimeNs;
        if (prop === 'ctimeMs') return baseline.ctimeMs;
        if (prop === 'mtimeMs') return baseline.mtimeMs;
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as T;
  };
  const realLstatSync = fs.lstatSync;
  const realFstatSync = fs.fstatSync;
  const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((...args: Parameters<typeof fs.lstatSync>) =>
    freeze(realLstatSync(...args))) as typeof fs.lstatSync);
  const fstatSpy = vi.spyOn(fs, 'fstatSync').mockImplementation(((...args: Parameters<typeof fs.fstatSync>) =>
    freeze(realFstatSync(...args))) as typeof fs.fstatSync);
  return {
    syncDisk() {
      try {
        fs.utimesSync(dirPath, Number(baseline.atimeMs) / 1000, Number(baseline.mtimeMs) / 1000);
      } catch (error) {
        if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code!)) {
          throw error;
        }
      }
    },
    restore() {
      lstatSpy.mockRestore();
      fstatSpy.mockRestore();
    },
  };
}

it.each([true, false])('never opens a substituted installation or child (signed=%s)', async signed => {
  for (const when of ['root', 'child', 'beforeChildPin']) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x3-package-'));
    const root = path.join(dir, 'hello'), sub = path.join(root, 'sub');
    const target = when === 'root' ? root : sub;
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, 'main.js'), 'original');
    if (signed) fs.writeFileSync(path.join(root, 'cindy-signatures.json'), JSON.stringify({ statement: {
      files: [{ path: 'sub/main.js', bytes: 8, sha256: crypto.createHash('sha256').update('original').digest('hex') }],
    } }));
    const ghost: InstalledGhost = {
      dir: root, enabled: true, approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
      manifest: { id: 'hello', schemaVersion: 2, kind: 'chip', name: 'Hello', version: '1.0.0', entry: 'sub/main.js' },
    };
    const installedAt = new Date('2020-01-01T00:00:00Z');
    for (const installed of [sub, root]) fs.utimesSync(installed, installedAt, installedAt);
    let switched = false, blocked = false, foreignReads = 0;
    const identity = fs.statSync(when === 'beforeChildPin' ? root : target, { bigint: true });
    const openDir = fs.promises.opendir;
    const scan = vi.spyOn(fs.promises, 'opendir').mockImplementation(async name => {
      const stat = fs.statSync(name, { bigint: true });
      if (!switched && !blocked && stat.dev === identity.dev && stat.ino === identity.ino) {
        try { fs.renameSync(target, path.join(dir, 'old')); }
        catch (error) {
          if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes((error as NodeJS.ErrnoException).code!)) throw error;
          blocked = true;
        }
        if (!blocked) {
          switched = true;
          fs.mkdirSync(sub, { recursive: true });
          fs.writeFileSync(path.join(sub, 'main.js'), 'replaced');
        }
      }
      return openDir(name);
    });
    const open = fs.promises.open;
    const file = vi.spyOn(fs.promises, 'open').mockImplementation(async (name, flags, mode) => {
      if (switched && String(name).endsWith('main.js') && fs.statSync(name, { bigint: true }).ino ===
          fs.statSync(path.join(sub, 'main.js'), { bigint: true }).ino) foreignReads++;
      return open(name, flags, mode);
    });
    try {
      const result = await snapshotInstalledGhostPackage('hello', { listInstalled: () => [ghost] });
      expect(switched || blocked).toBe(true);
      expect(foreignReads).toBe(0);
      expect(result.status).toBe(blocked ? 'prepared' : 'error');
    } finally {
      scan.mockRestore();
      file.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
});

it.each([false, true])('keeps file reads bounded when a plugin file grows concurrently (extra=%s)', async withExtra => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x3-bounded-'));
  const root = path.join(dir, 'hello');
  fs.mkdirSync(root, { recursive: true });
  const target = path.join(root, 'main.js');
  fs.writeFileSync(target, 'original');
  fs.writeFileSync(path.join(root, 'cindy-signatures.json'), JSON.stringify({ statement: {
    files: [{ path: 'main.js', bytes: 8, sha256: crypto.createHash('sha256').update('original').digest('hex') }],
  } }));
  const ghost: InstalledGhost = {
    dir: root, enabled: true, approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    manifest: { id: 'hello', schemaVersion: 2, kind: 'chip', name: 'Hello', version: '1.0.0', entry: 'main.js' },
  };
  let grew = false, readFileCalls = 0, maxBufferLength = 0;
  const open = fs.promises.open;
  const spy = vi.spyOn(fs.promises, 'open').mockImplementation(async (name, flags, mode) => {
    const handle = await open(name, flags, mode);
    if (!String(name).endsWith('main.js')) return handle;
    const origStat = handle.stat.bind(handle);
    const origRead = handle.read.bind(handle);
    const origReadFile = handle.readFile.bind(handle);
    return new Proxy(handle, {
      get(obj, prop, receiver) {
        if (prop === 'stat') return async (opts?: Parameters<typeof handle.stat>[0]) => {
          const stat = await origStat(opts as never);
          if (!grew) {
            grew = true;
            fs.appendFileSync(target, 'x'.repeat(65_536));
          }
          return stat;
        };
        if (prop === 'read') return async (buffer: NodeJS.ArrayBufferView, ...rest: unknown[]) => {
          maxBufferLength = Math.max(maxBufferLength, buffer.byteLength);
          return (origRead as (...args: unknown[]) => unknown)(buffer, ...rest);
        };
        if (prop === 'readFile') return async (...args: unknown[]) => {
          readFileCalls++;
          return (origReadFile as (...a: unknown[]) => unknown)(...args);
        };
        const value = Reflect.get(obj, prop, receiver);
        return typeof value === 'function' ? value.bind(obj) : value;
      },
    });
  });
  try {
    const result = await snapshotInstalledGhostPackage('hello', {
      listInstalled: () => [ghost],
      ...(withExtra ? { reads: { directory() {}, read: vi.fn() } } : {}),
    });
    expect(grew).toBe(true);
    expect(readFileCalls).toBe(0);
    expect(maxBufferLength).toBeGreaterThan(0);
    expect(maxBufferLength).toBeLessThanOrEqual(8);
    expect(result).toEqual({ status: 'error', code: 'read_failed' });
  } finally {
    spy.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it('exports a Node plugin with many subdirectories without exhausting open directory descriptors', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x3-fd-budget-'));
  const root = path.join(dir, 'node-plugin');
  fs.mkdirSync(root, { recursive: true });
  const packageCount = 60;
  for (let i = 0; i < packageCount; i++) {
    const nested = path.join(root, 'node_modules', `pkg-${i}`, 'dist', 'esm');
    fs.mkdirSync(nested, { recursive: true });
    fs.writeFileSync(path.join(nested, 'index.js'), `export default ${i};`);
  }
  const ghost: InstalledGhost = {
    dir: root,
    enabled: true,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    manifest: {
      id: 'node-plugin', schemaVersion: 2, kind: 'chip', name: 'Node Plugin', version: '1.0.0',
      entry: 'node_modules/pkg-0/dist/esm/index.js',
      node: { entry: 'node_modules/pkg-0/dist/esm/index.js', protocol: 'json-rpc-stdio' },
    },
  };
  const openSync = fs.openSync;
  const closeSync = fs.closeSync;
  const tracked = new Set<number>();
  let maxOpenFds = 0;
  const maxAllowedFds = 128;
  const openSpy = vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
    if (tracked.size >= maxAllowedFds) {
      throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
    }
    const fd = openSync(...args);
    tracked.add(fd);
    maxOpenFds = Math.max(maxOpenFds, tracked.size);
    return fd;
  });
  const closeSpy = vi.spyOn(fs, 'closeSync').mockImplementation((fd) => {
    tracked.delete(fd);
    return closeSync(fd);
  });
  try {
    const result = await snapshotInstalledGhostPackage('node-plugin', { listInstalled: () => [ghost] });
    expect(result.status).toBe('prepared');
    expect(maxOpenFds).toBeLessThan(maxAllowedFds);
    expect(tracked.size).toBe(0);
  } finally {
    openSpy.mockRestore();
    closeSpy.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  { depth: 'direct' as const, trigger: 'root' as const, signed: false },
  { depth: 'direct' as const, trigger: 'root' as const, signed: true },
  { depth: 'nested' as const, trigger: 'root' as const, signed: false },
  { depth: 'nested' as const, trigger: 'root' as const, signed: true },
  { depth: 'nested' as const, trigger: 'parent' as const, signed: false },
  { depth: 'nested' as const, trigger: 'parent' as const, signed: true },
])('detects substituted $depth subdirectory when parent timestamps are unchanged (trigger=$trigger, signed=$signed)', async ({ depth, trigger, signed }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x3-same-tick-'));
  const root = path.join(dir, 'hello');
  const parentDir = depth === 'direct' ? root : path.join(root, 'a');
  const targetDir = path.join(parentDir, 'sub');
  const relFile = depth === 'direct' ? 'sub/main.js' : 'a/sub/main.js';
  const targetFile = path.join(targetDir, 'main.js');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(targetFile, 'original');
  if (signed) {
    fs.writeFileSync(path.join(root, 'cindy-signatures.json'), JSON.stringify({
      statement: {
        files: [{
          path: relFile,
          bytes: 8,
          sha256: crypto.createHash('sha256').update('original').digest('hex'),
        }],
      },
    }));
  }
  const ghost: InstalledGhost = {
    dir: root,
    enabled: true,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    manifest: { id: 'hello', schemaVersion: 2, kind: 'chip', name: 'Hello', version: '1.0.0', entry: relFile },
  };
  const triggerDir = trigger === 'root' ? root : parentDir;
  const triggerIdentity = fs.statSync(triggerDir, { bigint: true });
  const frozen = freezeDirTimestamps(parentDir);
  let switched = false;
  let foreignReads = 0;
  const openDir = fs.promises.opendir;
  const scan = vi.spyOn(fs.promises, 'opendir').mockImplementation(async (name) => {
    const stat = fs.statSync(name, { bigint: true });
    if (!switched && stat.dev === triggerIdentity.dev && stat.ino === triggerIdentity.ino) {
      switched = true;
      fs.renameSync(targetDir, path.join(dir, 'old'));
      fs.mkdirSync(targetDir, { recursive: true });
      fs.writeFileSync(targetFile, 'replaced');
      frozen.syncDisk();
    }
    return openDir(name);
  });
  const open = fs.promises.open;
  const fileSpy = vi.spyOn(fs.promises, 'open').mockImplementation(async (name, flags, mode) => {
    if (switched && String(name).endsWith('main.js') &&
        fs.statSync(name, { bigint: true }).ino === fs.statSync(targetFile, { bigint: true }).ino) {
      foreignReads += 1;
    }
    return open(name, flags, mode);
  });
  try {
    const result = await snapshotInstalledGhostPackage('hello', { listInstalled: () => [ghost] });
    expect(switched).toBe(true);
    expect(foreignReads).toBe(0);
    expect(result).toEqual({ status: 'error', code: 'read_failed' });
  } finally {
    scan.mockRestore();
    fileSpy.mockRestore();
    frozen.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each([
  { depth: 'direct' as const, signed: false },
  { depth: 'direct' as const, signed: true },
  { depth: 'nested' as const, signed: false },
  { depth: 'nested' as const, signed: true },
])('detects file replacement before final verify when parent timestamps are unchanged ($depth, signed=$signed)', async ({ depth, signed }) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x3-same-tick-verify-'));
  const root = path.join(dir, 'hello');
  const targetDir = depth === 'direct' ? path.join(root, 'sub') : path.join(root, 'a', 'sub');
  const relFile = depth === 'direct' ? 'sub/main.js' : 'a/sub/main.js';
  const targetFile = path.join(targetDir, 'main.js');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(targetFile, 'original');
  if (signed) {
    fs.writeFileSync(path.join(root, 'cindy-signatures.json'), JSON.stringify({
      statement: {
        files: [{
          path: relFile,
          bytes: 8,
          sha256: crypto.createHash('sha256').update('original').digest('hex'),
        }],
      },
    }));
  }
  const ghost: InstalledGhost = {
    dir: root,
    enabled: true,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    manifest: { id: 'hello', schemaVersion: 2, kind: 'chip', name: 'Hello', version: '1.0.0', entry: relFile },
  };
  const frozen = freezeDirTimestamps(targetDir);
  let replaced = false;
  const origGenerate = JSZip.prototype.generateAsync;
  const zipSpy = vi.spyOn(JSZip.prototype, 'generateAsync').mockImplementation(function (this: JSZip, ...args) {
    if (!replaced) {
      replaced = true;
      fs.renameSync(targetFile, path.join(dir, 'old-main.js'));
      fs.writeFileSync(targetFile, 'replaced');
      frozen.syncDisk();
    }
    return origGenerate.apply(this, args);
  });
  try {
    const result = await snapshotInstalledGhostPackage('hello', { listInstalled: () => [ghost] });
    expect(replaced).toBe(true);
    expect(result).toEqual({ status: 'error', code: 'read_failed' });
  } finally {
    zipSpy.mockRestore();
    frozen.restore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it.each([false, true])('falls back to timestamps instead of failing when a child entry reports zero inode (signed=%s)', async signed => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'x3-zero-ino-'));
  const root = path.join(dir, 'hello');
  const sub = path.join(root, 'sub');
  const zeroInoName = signed ? 'stray.txt' : '.DS_Store';
  const zeroInoPath = path.join(root, zeroInoName);
  fs.mkdirSync(sub, { recursive: true });
  fs.writeFileSync(path.join(sub, 'main.js'), 'original');
  fs.writeFileSync(zeroInoPath, 'zero-ino-v1');
  if (signed) {
    fs.writeFileSync(path.join(root, 'cindy-signatures.json'), JSON.stringify({
      statement: {
        files: [{
          path: 'sub/main.js',
          bytes: 8,
          sha256: crypto.createHash('sha256').update('original').digest('hex'),
        }],
      },
    }));
  }
  const ghost: InstalledGhost = {
    dir: root,
    enabled: true,
    approval: { state: 'approved', revision: '00000000-0000-4000-8000-000000000001' },
    manifest: { id: 'hello', schemaVersion: 2, kind: 'chip', name: 'Hello', version: '1.0.0', entry: 'sub/main.js' },
  };
  let bumpedTime = false;
  const realLstatSync = fs.lstatSync;
  const lstatSpy = vi.spyOn(fs, 'lstatSync').mockImplementation(((...args: Parameters<typeof fs.lstatSync>) => {
    const stat = realLstatSync(...args);
    if (!stat || typeof stat !== 'object' || path.basename(String(args[0])) !== zeroInoName) return stat;
    return new Proxy(stat as object, {
      get(target, prop, receiver) {
        if (prop === 'ino') return typeof (target as fs.BigIntStats).ino === 'bigint' ? 0n : 0;
        if (bumpedTime && (prop === 'mtimeNs' || prop === 'ctimeNs')) {
          return ((target as fs.BigIntStats)[prop] as bigint) + 1_000_000n;
        }
        const value = Reflect.get(target, prop, receiver);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  }) as typeof fs.lstatSync);
  try {
    const ok = await snapshotInstalledGhostPackage('hello', { listInstalled: () => [ghost] });
    expect(ok.status).toBe('prepared');

    const origGenerate = JSZip.prototype.generateAsync;
    const zipSpy = vi.spyOn(JSZip.prototype, 'generateAsync').mockImplementation(function (this: JSZip, ...args) {
      bumpedTime = true;
      return origGenerate.apply(this, args);
    });
    try {
      const failed = await snapshotInstalledGhostPackage('hello', { listInstalled: () => [ghost] });
      expect(failed).toEqual({ status: 'error', code: 'read_failed' });
    } finally {
      zipSpy.mockRestore();
    }
  } finally {
    lstatSpy.mockRestore();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
