import childProcess, { execFileSync } from 'node:child_process';
import { existsSync, fchmodSync, fstatSync, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, it, vi } from 'vitest';

import { setFileBrowserCoreLoggerFactory } from '../logging';
import { writeFile } from '../scanner';

const named = process.getuid?.() === 7001 ? 7002 : 7001;
const acl = `user::rw-
user:${named}:rw-
group::---
mask::rw-
other::---`;
const get = '/usr/bin/getfacl';
const set = '/usr/bin/setfacl';
const native = process.platform === 'linux' && existsSync(get) && existsSync(set);

it.runIf(process.platform !== 'win32').each(['save', 'failed ownership restore', 'failed ACL verification'])(
  'Linux text save with a named user and a restricted owning group: %s', async (scenario) => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'acl-')));
    const file = path.join(root, 'shared.txt');
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    const warn = vi.fn();
    const noop = () => {};
    const logger = { debug: noop, info: noop, warn: noop, error: noop };
    const entries = new Map<bigint, string>();
    const readAcl = async () => native
      ? execFileSync(get, ['-cnE', file], { encoding: 'utf8' }).trim()
      : entries.get((await fs.stat(file, { bigint: true })).ino);
    try {
      await fs.writeFile(file, 'old');
      await fs.chmod(file, 0o660);
      const before = await fs.stat(file, { bigint: true });
      if (native) {
        execFileSync(set, ['-n', '--set=' + acl.replaceAll('\n', ','), file]);
      } else {
        Object.defineProperty(process, 'platform', { value: 'linux' });
        entries.set(before.ino, acl);
        vi.spyOn(childProcess, 'execFile').mockImplementation(((bin: string, args: string[], callback: (error: null, stdout: string) => void) => {
          const target = args.at(-1)!;
          const fd = Number(target.split('/').at(-1));
          const ino = target === file ? before.ino : fstatSync(fd, { bigint: true }).ino;
          if (bin === set && scenario !== 'failed ACL verification') {
            fchmodSync(fd, 0o660);
            entries.set(ino, args.at(-2)!.slice('--set='.length).replaceAll(',', '\n'));
          }
          callback(null, bin === get ? entries.get(ino) ?? 'user::rw-\ngroup::rw-\nother::---' : '');
        }) as never);
      }
      expect(await readAcl()).toBe(acl);
      if (scenario === 'failed ownership restore') {
        setFileBrowserCoreLoggerFactory(() => ({ ...logger, warn }));
        const open = fs.open.bind(fs);
        vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
          const handle = await open(...args);
          if (String(args[0]).endsWith('.xdt-tmp')) {
            const stat = handle.stat.bind(handle);
            handle.stat = (async (options: never) => Object.assign(await stat(options), { gid: Number(before.gid) + 1 })) as never;
            handle.chown = async () => { throw Object.assign(new Error(file), { code: 'EPERM' }); };
          }
          return handle;
        });
      }
      if (native && scenario === 'failed ACL verification') {
        const exec = childProcess.execFile.bind(childProcess);
        vi.spyOn(childProcess, 'execFile').mockImplementation(((bin: string, args: string[], callback: (error: null, stdout: string) => void) =>
          bin === set ? callback(null, '') : exec(bin, args, callback as never)) as never);
      }
      const save = writeFile(root, 'shared.txt', 'new', 'shared.txt', undefined, { preserveAccessAcl: true });
      const success = scenario === 'save';
      if (success) await save;
      else await expect(save).rejects.toThrow(/FILE_ACCESS_ACL/);
      if (scenario === 'failed ownership restore') {
        await expect(writeFile(root, 'shared.txt', 'retry', 'shared.txt', undefined, { preserveAccessAcl: true })).rejects.toThrow(/FILE_ACCESS_ACL/);
        expect(warn.mock.calls).toEqual([['ACL ownership restore failed', { code: 'EPERM' }]]);
      }
      const after = await fs.stat(file, { bigint: true });
      expect(after.ino === before.ino).toBe(!success);
      expect([after.uid, after.gid, Number(after.mode) & 0o777]).toEqual([before.uid, before.gid, 0o660]);
      expect(await fs.readFile(file, 'utf8')).toBe(success ? 'new' : 'old');
      expect(await readAcl()).toBe(acl);
      expect(await fs.readdir(root)).toEqual(['shared.txt']);
    } finally {
      if (scenario === 'failed ownership restore') setFileBrowserCoreLoggerFactory(() => logger);
      vi.restoreAllMocks();
      Object.defineProperty(process, 'platform', platform);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

it.runIf(process.platform !== 'win32').each([undefined, '/bin/ls', '/run/current-system/sw/bin/ls'])(
  'Linux text save without getfacl, ACL marker provider %s', async (ls) => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'acl-')));
    const file = path.join(root, 'plain.txt');
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      await fs.writeFile(file, 'old');
      await fs.chmod(file, 0o644);
      Object.defineProperty(process, 'platform', { value: 'linux' });
      let marker = ' ';
      vi.spyOn(childProcess, 'execFile').mockImplementation(((bin: string, _args: string[],
        callback: (error: Error | null, stdout: string) => void) => {
        if (bin === ls) callback(null, `-rw-r--r--${marker} 1 1000 1000 3 plain.txt`);
        else callback(Object.assign(new Error('missing'), { code: 'ENOENT' }), '');
      }) as never);
      const save = (text: string) => writeFile(root, 'plain.txt', text, 'plain.txt', undefined, { preserveAccessAcl: true });
      await save('new');
      if (ls) {
        marker = '+';
        await expect(save('blocked')).rejects.toThrow(/FILE_ACCESS_ACL/);
      }
      expect(await fs.readFile(file, 'utf8')).toBe('new');
      expect((await fs.stat(file)).mode & 0o777).toBe(0o644);
      expect(await fs.readdir(root)).toEqual(['plain.txt']);
    } finally {
      vi.restoreAllMocks();
      Object.defineProperty(process, 'platform', platform);
      await fs.rm(root, { recursive: true, force: true });
    }
  });

it.runIf(process.platform !== 'win32')('logs only the ACL helper and controlled failure code before rejecting a save', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'acl-')));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const warn = vi.fn();
  const noop = () => {};
  const logger = { debug: noop, info: noop, warn: noop, error: noop };
  setFileBrowserCoreLoggerFactory(() => ({ ...logger, warn }));
  try {
    const file = path.join(root, 'shared.txt');
    await fs.writeFile(file, 'old');
    Object.defineProperty(process, 'platform', { value: 'linux' });
    for (const code of ['EACCES', 1, 'EACCES', file, 'EACCES']) {
      vi.spyOn(childProcess, 'execFile').mockImplementation(((_bin: string, _args: string[], callback: (error: Error) => void) =>
        callback(Object.assign(new Error(file), { code }))) as never);
      await expect(writeFile(root, 'shared.txt', 'new', 'shared.txt', undefined, { preserveAccessAcl: true }))
        .rejects.toThrow(/^FILE_ACCESS_ACL: cannot preserve file permissions$/);
    }
    expect(warn.mock.calls).toEqual(['EACCES', 1, 'UNKNOWN'].map(code =>
      ['ACL helper failed', { command: 'getfacl', code }]));
    expect(await fs.readFile(file, 'utf8')).toBe('old');
  } finally {
    setFileBrowserCoreLoggerFactory(() => logger);
    vi.restoreAllMocks();
    Object.defineProperty(process, 'platform', platform);
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.runIf(process.platform !== 'win32')('throttles ACL detection and verification warnings across repeated saves', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'acl-')));
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const warn = vi.fn();
  const noop = () => {};
  const logger = { debug: noop, info: noop, warn: noop, error: noop };
  setFileBrowserCoreLoggerFactory(() => ({ ...logger, warn }));
  try {
    const file = path.join(root, 'shared.txt');
    await fs.writeFile(file, 'old');
    Object.defineProperty(process, 'platform', { value: 'linux' });
    vi.spyOn(Date, 'now').mockReturnValue(0);
    for (const code of ['ACL_MARKER', 'INVALID_OUTPUT', 'ENOENT', 'ACL_MISMATCH']) {
      vi.spyOn(childProcess, 'execFile').mockImplementation(((bin: string, args: string[],
        callback: (error: Error | null, stdout: string) => void) => {
        if (bin.endsWith('/ls')) return callback(null, '-rw-rw----+');
        if (code === 'ACL_MARKER' || (bin.endsWith('/setfacl') && code === 'ENOENT')) {
          return callback(Object.assign(new Error(file), { code: 'ENOENT' }), '');
        }
        if (code === 'INVALID_OUTPUT') return callback(null, '');
        callback(null, args.at(-1) === file ? acl : 'user::rw-\ngroup::---\nother::---');
      }) as never);
      for (const content of ['first', 'retry']) {
        await expect(writeFile(root, 'shared.txt', content, 'shared.txt', undefined, { preserveAccessAcl: true }))
          .rejects.toMatchObject({ aclFailureLogged: true, message: 'FILE_ACCESS_ACL: cannot preserve file permissions' });
      }
      expect(warn.mock.calls).toEqual([['ACL helper failed', {
        command: code === 'ACL_MARKER' ? 'ls' : code === 'INVALID_OUTPUT' ? 'getfacl' : 'setfacl', code,
      }]]);
      warn.mockClear();
    }
    expect(await fs.readFile(file, 'utf8')).toBe('old');
    expect(await fs.readdir(root)).toEqual(['shared.txt']);
  } finally {
    setFileBrowserCoreLoggerFactory(() => logger);
    vi.restoreAllMocks();
    Object.defineProperty(process, 'platform', platform);
    await fs.rm(root, { recursive: true, force: true });
  }
});

it.runIf(process.platform !== 'win32')('rejects truncated getfacl output instead of treating it as base permissions', async () => {
  const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'acl-')));
  const file = path.join(root, 'shared.txt');
  const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  const warn = vi.fn();
  const noop = () => {};
  const logger = { debug: noop, info: noop, warn: noop, error: noop };
  setFileBrowserCoreLoggerFactory(() => ({ ...logger, warn }));
  try {
    await fs.writeFile(file, 'old');
    await fs.chmod(file, 0o660);
    const before = await fs.stat(file, { bigint: true });
    Object.defineProperty(process, 'platform', { value: 'linux' });
    const exec = vi.spyOn(childProcess, 'execFile');
    for (const output of [`user::rw-\nuser:${named}:rw-\ngroup::---`, `user::rw-\nuser:${named}:rw-\ngroup::---\nmask::rw-`]) {
      exec.mockReset();
      exec.mockImplementation(((_bin: string, _args: string[], callback: (error: null, stdout: string) => void) => {
        callback(null, output);
      }) as never);
      await expect(writeFile(root, 'shared.txt', 'new', 'shared.txt', undefined, { preserveAccessAcl: true }))
        .rejects.toMatchObject({ aclFailureLogged: true, message: 'FILE_ACCESS_ACL: cannot preserve file permissions' });
      expect(exec.mock.calls.map(([bin]) => bin)).toEqual(['/usr/bin/getfacl']);
    }
    expect(warn.mock.calls).toEqual([['ACL helper failed', { command: 'getfacl', code: 'INVALID_OUTPUT' }]]);
    const after = await fs.stat(file, { bigint: true });
    expect(after.ino).toBe(before.ino);
    expect([after.uid, after.gid, Number(after.mode) & 0o777]).toEqual([before.uid, before.gid, 0o660]);
    expect(await fs.readFile(file, 'utf8')).toBe('old');
    expect(await fs.readdir(root)).toEqual(['shared.txt']);
  } finally {
    setFileBrowserCoreLoggerFactory(() => logger);
    vi.restoreAllMocks();
    Object.defineProperty(process, 'platform', platform);
    await fs.rm(root, { recursive: true, force: true });
  }
});
