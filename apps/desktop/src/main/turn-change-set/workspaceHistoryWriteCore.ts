import fs from 'node:fs';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';

function identity(stat: fs.BigIntStats) {
  if (!stat.ino) throw new Error('History file identity unavailable');
  return [stat.dev, stat.ino].join('/');
}

export const digestHistoryBytes = (data: string | Buffer) => createHash('sha256').update(data).digest('hex');

export function bindHistoryRoot(trustedRoot: string) {
  const physical = fs.realpathSync.native(trustedRoot);
  const directories = new Map<string, string>();
  const prunable = new Set<string>();
  function bind(directory: string) {
    const stat = fs.lstatSync(directory, { bigint: true });
    if (!stat.isDirectory() || fs.realpathSync.native(directory) !== directory) throw new Error('Unsafe history directory');
    const id = identity(stat);
    const previous = directories.get(directory);
    if (previous && previous !== id) throw new Error('History directory changed');
    directories.set(directory, id);
  }
  bind(physical);
  const check = () => {
    if (fs.realpathSync.native(trustedRoot) !== physical) throw new Error('History root changed');
    for (const directory of directories.keys()) {
      if (prunable.has(directory) && !fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false })) continue;
      bind(directory);
    }
  };
  function leaf(relative: string) {
    if (path.isAbsolute(relative) || relative.split(/[\\/]/).some(x => !x || x === '.' || x === '..' || x.toLowerCase() === '.git' || x.includes(':')))
      throw new Error('Invalid history path');
    check();
    const filename = path.resolve(physical, relative);
    let directory = physical;
    for (const part of path.relative(physical, path.dirname(filename)).split(path.sep).filter(Boolean)) {
      directory = path.join(directory, part);
      if (!fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false })) break;
      bind(directory);
    }
    return filename;
  }
  function read(relative: string, limit = 32 * 1024 * 1024) {
    const filename = leaf(relative);
    const stat = fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false });
    if (!stat) return null;
    if (fs.realpathSync.native(filename) !== filename || !stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(limit)) throw new Error('Unsafe history file');
    const fd = fs.openSync(filename, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | fs.constants.O_NONBLOCK);
    try {
      const opened = fs.fstatSync(fd, { bigint: true });
      if (!opened.isFile() || identity(opened) !== identity(stat) || opened.nlink !== 1n || opened.size !== stat.size)
        throw new Error('History file changed');
      const bytes = Buffer.alloc(Number(opened.size));
      let offset = 0;
      while (offset < bytes.length) {
        const count = fs.readSync(fd, bytes, offset, bytes.length - offset, offset);
        if (!count) throw new Error('History file truncated');
        offset += count;
      }
      const after = fs.fstatSync(fd, { bigint: true });
      if (after.ctimeNs !== opened.ctimeNs || identity(fs.lstatSync(filename, { bigint: true })) !== identity(opened))
        throw new Error('History file changed');
      check();
      return bytes;
    } finally { fs.closeSync(fd); }
  }
  function publish(relative: string, data: unknown, beforeWrite: () => void) {
    publishText(relative, JSON.stringify(data), beforeWrite);
  }
  function publishText(relative: string, text: string, beforeWrite: () => void) {
    const filename = leaf(relative);
    const original = read(relative);
    bind(path.dirname(filename));
    const temporary = path.join(path.dirname(filename), '.history-' + randomUUID());
    beforeWrite();
    check();
    const fd = fs.openSync(temporary, fs.constants.O_EXCL | fs.constants.O_CREAT | fs.constants.O_WRONLY | (fs.constants.O_NOFOLLOW ?? 0), 0o600);
    const created = fs.fstatSync(fd, { bigint: true });
    try {
      try {
        fs.writeFileSync(fd, text);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
      const current = read(relative);
      if (original ? !current?.equals(original) : current !== null) throw new Error('History record changed');
      beforeWrite();
      check();
      const staged = fs.lstatSync(temporary, { bigint: true });
      if (identity(staged) !== identity(created) || staged.nlink !== 1n) throw new Error('Temporary history record changed');
      fs.renameSync(temporary, filename);
    } catch (error) {
      try {
        beforeWrite();
        check();
        const staged = fs.lstatSync(temporary, { bigint: true, throwIfNoEntry: false });
        if (staged?.isFile() && staged.nlink === 1n && identity(staged) === identity(created)) fs.unlinkSync(temporary);
      } catch {}
      throw error;
    }
    if (process.platform !== 'win32') {
      const parent = fs.openSync(path.dirname(filename), fs.constants.O_RDONLY | fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW);
      try { fs.fsyncSync(parent); } finally { fs.closeSync(parent); }
    }
  }
  function pin(relativeDirectory: string) {
    bind(leaf(relativeDirectory));
  }
  function remove(relative: string) {
    const filename = leaf(relative);
    const stat = fs.lstatSync(filename, { bigint: true, throwIfNoEntry: false });
    if (!stat) return;
    if (!stat.isFile() || stat.nlink !== 1n) throw new Error('Unsafe history file');
    bind(path.dirname(filename));
    check();
    const current = fs.lstatSync(filename, { bigint: true });
    if (identity(current) !== identity(stat) || !current.isFile()) throw new Error('History file changed');
    fs.unlinkSync(filename);
  }
  function verifyOperationParents(saved: string[][], paths: { path: string; after: string | null }[]) {
    const retained: string[] = [];
    for (const [relative, expected] of saved) {
      if (relative === undefined || !expected) throw new Error('Invalid history directory record');
      const directory = path.resolve(physical, relative);
      if (directory !== physical && !directory.startsWith(physical + path.sep)) throw new Error('Unsafe history directory record');
      const affected = paths.filter(entry => path.resolve(physical, entry.path).startsWith(directory + path.sep));
      if (relative && affected.length && affected.every(entry => entry.after === null)) prunable.add(directory);
      const stat = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
      if (!stat && prunable.has(directory)) continue;
      if (!stat?.isDirectory() || identity(stat) !== expected) throw new Error('Workspace identity changed');
      bind(directory);
      if (directory !== physical && affected.some(entry => entry.after === null) &&
          affected.some(entry => entry.after !== null)) retained.push(directory);
    }
    return retained;
  }
  async function withRetainedParents(parents: string[], apply: () => Promise<void>) {
    const markers = new Map<string, string>();
    try {
      for (const directory of parents) {
        if (parents.some(child => child.startsWith(directory + path.sep))) continue;
        check();
        const marker = path.join(directory, '.history-' + randomUUID());
        const fd = fs.openSync(marker, 'wx', 0o600);
        try { markers.set(marker, identity(fs.fstatSync(fd, { bigint: true }))); }
        finally { fs.closeSync(fd); }
      }
      await apply();
    } finally {
      await Promise.all([...markers].map(async ([marker, expected]) => {
        check();
        const stat = fs.lstatSync(marker, { bigint: true });
        if (!stat.isFile() || stat.nlink !== 1n || identity(stat) !== expected)
          throw new Error('Temporary history file changed');
        fs.unlinkSync(marker);
      }));
    }
  }
  return { key: directories.get(physical)!, check, read, publish, publishText, pin, remove, verifyOperationParents, withRetainedParents,
    identities: () => [...directories].map(([dir, id]) => [path.relative(physical, dir), id]) };
}

export type BoundHistoryRoot = ReturnType<typeof bindHistoryRoot>;
