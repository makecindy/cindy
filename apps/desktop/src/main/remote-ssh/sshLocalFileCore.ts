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

function captureRegularFile(file: string, allowHardLinks: boolean, checkAlias?: () => void, normalizeChangedPath = false) {
  const directory = captureKeyDirectory(path.dirname(file));
  const physicalFile = path.join(directory.physical, path.basename(file));
  const selected = entry(physicalFile);
  const matches = (stat: fs.BigIntStats) => stat.isFile() && stat.ino !== 0n &&
    (allowHardLinks ? stat.nlink >= 1n : stat.nlink === 1n) && version(stat) === version(selected);
  const check = () => {
    try {
      checkAlias?.();
      directory();
      if (!matches(entry(physicalFile))) changedSshSelection();
    } catch (error) {
      if (normalizeChangedPath && isChangedPathError(error)) changedSshSelection();
      throw error;
    }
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

const MAX_CODEX_AUTH_SYMLINK_HOPS = 40;

interface PinnedSymlinkHop {
  parent: ReturnType<typeof captureKeyDirectory>;
  physical: string;
  stat: fs.BigIntStats;
  linkTarget: string;
}

interface PinnedCodexAuthChain {
  physicalFile: string;
  targetStat: fs.BigIntStats;
  verify: () => void;
}

function isMissingPathError(error: unknown) {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function isChangedPathError(error: unknown) {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' || code === 'EINVAL';
}

function lstatOptional(p: string) {
  try {
    return entry(p);
  } catch (error) {
    if (isMissingPathError(error)) return null;
    if ((error as NodeJS.ErrnoException | null)?.code === 'ELOOP') changedSshSelection();
    throw error;
  }
}

function resolveSymlinkStep(physicalDir: string, linkTarget: string) {
  if (process.platform === 'win32' && /^[\\/][^\\/]/.test(linkTarget)) {
    const drive = path.parse(physicalDir).root.replace(/[\\/]+$/, '');
    if (drive) return `${drive}${linkTarget}`;
  }
  if (path.isAbsolute(linkTarget)) return linkTarget;
  return physicalDir.endsWith(path.sep) ? `${physicalDir}${linkTarget}` : `${physicalDir}${path.sep}${linkTarget}`;
}

function captureCodexAuthChain(startPath: string): PinnedCodexAuthChain | null {
  const hops: PinnedSymlinkHop[] = [];
  const visited = new Set<string>();
  let current = startPath;

  while (true) {
    const rawStat = lstatOptional(current);
    if (!rawStat) return null;
    if (!rawStat.isSymbolicLink() && !rawStat.isFile()) changedSshSelection();

    let parent: ReturnType<typeof captureKeyDirectory>;
    let physical: string;
    let stat: fs.BigIntStats;
    try {
      parent = captureKeyDirectory(path.dirname(current));
      physical = path.join(parent.physical, path.basename(current));
      stat = entry(physical);
    } catch (error) {
      if (isChangedPathError(error)) changedSshSelection();
      throw error;
    }

    if (!sameObject(stat, rawStat) || version(stat) !== version(rawStat)) changedSshSelection();

    if (stat.isFile()) {
      if (stat.ino === 0n) changedSshSelection();
      let physicalFile: string;
      let targetStat: fs.BigIntStats;
      try {
        physicalFile = fs.realpathSync.native(physical);
        targetStat = entry(physicalFile);
      } catch (error) {
        if (isChangedPathError(error)) changedSshSelection();
        throw error;
      }
      if (!targetStat.isFile() || !sameObject(targetStat, stat) || version(targetStat) !== version(stat)) {
        changedSshSelection();
      }
      const targetParent = parent;
      const verify = () => {
        try {
          for (const hop of hops) {
            hop.parent();
            const now = entry(hop.physical);
            if (!now.isSymbolicLink() || !sameObject(now, hop.stat) || version(now) !== version(hop.stat) ||
                fs.readlinkSync(hop.physical) !== hop.linkTarget) {
              changedSshSelection();
            }
          }
          targetParent();
          const nowTarget = entry(physicalFile);
          if (!nowTarget.isFile() || !sameObject(nowTarget, targetStat) || version(nowTarget) !== version(targetStat) ||
              comparableSshPath(fs.realpathSync.native(startPath)) !== comparableSshPath(physicalFile)) {
            changedSshSelection();
          }
        } catch (error) {
          if (isChangedPathError(error)) changedSshSelection();
          throw error;
        }
      };
      verify();
      return { physicalFile, targetStat, verify };
    }

    if (!stat.isSymbolicLink() || stat.ino === 0n) changedSshSelection();
    const visitKey = `${stat.dev}:${stat.ino}:${comparableSshPath(parent.physical)}`;
    if (hops.length >= MAX_CODEX_AUTH_SYMLINK_HOPS || visited.has(visitKey)) changedSshSelection();
    visited.add(visitKey);

    let linkTarget: string;
    let afterRead: fs.BigIntStats;
    try {
      linkTarget = fs.readlinkSync(physical);
      afterRead = entry(physical);
    } catch (error) {
      if (isChangedPathError(error)) changedSshSelection();
      throw error;
    }
    if (!afterRead.isSymbolicLink() || !sameObject(afterRead, stat) || version(afterRead) !== version(stat)) {
      changedSshSelection();
    }

    hops.push({ parent, physical, stat, linkTarget });
    current = resolveSymlinkStep(parent.physical, linkTarget);
  }
}

function captureCodexRegularFile(file: string, allowHardLinks: boolean, checkAlias?: () => void) {
  try {
    return captureRegularFile(file, allowHardLinks, checkAlias, true);
  } catch (error) {
    if (isChangedPathError(error)) changedSshSelection();
    throw error;
  }
}

export function captureCodexAuthFile(file: string, systemFile: string) {
  const alias = lstatOptional(file);
  if (!alias) return null;
  if (!alias.isSymbolicLink() && !alias.isFile()) changedSshSelection();
  if (!alias.isSymbolicLink() && alias.nlink === 1n) return captureCodexRegularFile(file, false);

  const systemChain = captureCodexAuthChain(systemFile);
  if (!systemChain) {
    if (alias.isSymbolicLink()) return null;
    changedSshSelection();
  }

  if (alias.isSymbolicLink()) {
    const sameLogicalPath = comparableSshPath(file) === comparableSshPath(systemFile);
    const fileChain = sameLogicalPath ? systemChain : captureCodexAuthChain(file);
    if (!fileChain ||
        comparableSshPath(fileChain.physicalFile) !== comparableSshPath(systemChain.physicalFile) ||
        !sameObject(fileChain.targetStat, systemChain.targetStat)) {
      changedSshSelection();
    }
    const verifyAlias = () => {
      fileChain.verify();
      if (fileChain !== systemChain) systemChain.verify();
    };
    return captureCodexRegularFile(systemChain.physicalFile, true, verifyAlias);
  }

  if (!sameObject(alias, systemChain.targetStat)) changedSshSelection();
  let directory: ReturnType<typeof captureKeyDirectory>;
  let physicalAlias: string;
  let checkedAlias: fs.BigIntStats;
  try {
    directory = captureKeyDirectory(path.dirname(file));
    physicalAlias = path.join(directory.physical, path.basename(file));
    checkedAlias = entry(physicalAlias);
  } catch (error) {
    if (isChangedPathError(error)) changedSshSelection();
    throw error;
  }
  if (!checkedAlias.isFile() || !sameObject(checkedAlias, alias) || version(checkedAlias) !== version(alias)) {
    changedSshSelection();
  }
  const verifyAlias = () => {
    try {
      directory();
      const now = entry(physicalAlias);
      if (!now.isFile() || !sameObject(now, alias) || version(now) !== version(alias)) {
        changedSshSelection();
      }
    } catch (error) {
      if (isChangedPathError(error)) changedSshSelection();
      throw error;
    }
    systemChain.verify();
    if (!sameObject(alias, systemChain.targetStat)) changedSshSelection();
  };
  return captureCodexRegularFile(systemChain.physicalFile, true, verifyAlias);
}
