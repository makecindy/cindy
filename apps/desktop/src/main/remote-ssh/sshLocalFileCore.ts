import { attestOpenFileWithinDirectory } from '../../../../../packages/lizi-im/src/feishu/outbound.js';
import fs from 'node:fs';
import path from 'node:path';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export function comparableSshPath(value: string) {
  const normalized = path.normalize(value);
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function changedSshSelection(): never {
  throwIpcError('PRECONDITION_FAILED', 'The selected SSH resource changed');
}

function version(stat: fs.BigIntStats) {
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':');
}

function sameObject(a: fs.BigIntStats, b: fs.BigIntStats) {
  return a.ino !== 0n && a.ino === b.ino && a.dev === b.dev;
}

const entry = (p: string) => fs.lstatSync(p, { bigint: true });

export function captureKeyDirectory(directory: string) {
  const alias = entry(directory);
  const physical = fs.realpathSync.native(directory);
  const target = entry(physical);
  if (!target.isDirectory() || target.ino === 0n || alias.ino === 0n) changedSshSelection();
  const check = (opened?: fs.BigIntStats, watchEntries = false) => {
    const now = entry(directory);
    if (!sameObject(now, alias) || (alias.isSymbolicLink() && version(now) !== version(alias)) ||
        comparableSshPath(fs.realpathSync.native(directory)) !== comparableSshPath(physical)) changedSshSelection();
    const current = entry(physical);
    if (!sameObject(current, target) || (watchEntries && version(current) !== version(target)) ||
        (opened && !sameObject(opened, target))) changedSshSelection();
  };
  check();
  return Object.assign(check, { physical, checkEntries: () => check(undefined, true) });
}

function captureRegularFile(file: string, allowHardLinks: boolean, checkAlias?: () => void) {
  const directory = captureKeyDirectory(path.dirname(file));
  const physicalFile = path.join(directory.physical, path.basename(file));
  const selected = entry(physicalFile);
  const matches = (stat: fs.BigIntStats) => stat.isFile() && stat.ino !== 0n &&
    (allowHardLinks ? stat.nlink >= 1n : stat.nlink === 1n) && version(stat) === version(selected);
  const check = () => {
    checkAlias?.();
    directory();
    if (!matches(entry(physicalFile))) changedSshSelection();
  };
  check();
  async function withAttestation<T>(admit: () => void, use: (attest: (fd: number) => Promise<boolean>) => Promise<T>) {
    const current = () => { admit(); check(); };
    current();
    const flags = fs.constants.O_RDONLY | (fs.constants.O_DIRECTORY ?? 0) | (fs.constants.O_NOFOLLOW ?? 0);
    const root = await fs.promises.open(directory.physical, flags);
    try {
      directory(await root.stat({ bigint: true }));
      current();
      const result = await use(async fd => {
        current();
        return matches(fs.fstatSync(fd, { bigint: true })) &&
          await attestOpenFileWithinDirectory(fd, root.fd, [path.basename(physicalFile)]);
      });
      current();
      return result;
    } finally { await root.close(); }
  }

  return {
    size: selected.size, check,
    async read(maxBytes: number, admit: () => void) {
      const bytes = await withAttestation(admit, attestOpenFile =>
        readBoundedFileNoFollow(physicalFile, maxBytes, {
          rejectHardLinks: !allowHardLinks, nonBlocking: true, verifyContentStability: true, attestOpenFile,
        }));
      if (!bytes) changedSshSelection();
      return bytes;
    },
    async verifyReadable(admit: () => void) {
      await withAttestation(admit, async attest => {
        const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0);
        const file = await fs.promises.open(physicalFile, flags);
        try {
          if (!await attest(file.fd) || !matches(await file.stat({ bigint: true }))) changedSshSelection();
        } finally { await file.close(); }
      });
    },
  };
}

export function captureSshLocalFile(file: string) {
  return captureRegularFile(file, false);
}

export function captureCodexAuthFile(file: string, systemFile: string) {
  const alias = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!alias) return null;
  if (!alias.isSymbolicLink() && alias.nlink === 1n) return captureSshLocalFile(file);
  if (alias.isSymbolicLink() && !fs.lstatSync(systemFile, { bigint: true, throwIfNoEntry: false })) return null;
  const directory = captureKeyDirectory(path.dirname(file));
  const verifyAlias = () => {
    directory();
    const now = entry(file);
    const system = entry(systemFile);
    if (!system.isFile() || !sameObject(alias, now) || version(now) !== version(alias)) changedSshSelection();
    if (alias.isSymbolicLink()) {
      if (comparableSshPath(fs.realpathSync.native(file)) !== comparableSshPath(fs.realpathSync.native(systemFile))) changedSshSelection();
    } else if (!sameObject(alias, system)) changedSshSelection();
  };
  return captureRegularFile(systemFile, true, verifyAlias);
}
