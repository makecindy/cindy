import fs, { type BigIntStats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createDarwinLocalFilesystemCheck } from '../darwin-local-filesystem.js';

type AccountInfoProvider = () => { homedir: string };
type LockDomain = { kind: 'key'; key: string; lockPath: string } | { kind: 'unavailable' };

const systemAccount: AccountInfoProvider = () => os.userInfo();

export function lockDomainKey(resource: string, accountInfo = systemAccount): LockDomain {
  if (!/^[a-z][a-z0-9-]*$/.test(resource)) throw new TypeError('Invalid lock resource');
  try {
    const { homedir } = accountInfo();
    if (!path.isAbsolute(homedir) || (process.platform === 'win32' && path.parse(homedir).root.length === 1)) {
      return { kind: 'unavailable' };
    }
    return { kind: 'key', key: resource, lockPath: path.join(homedir, '.cindy', '.locks', resource + '.lock') };
  } catch {
    return { kind: 'unavailable' };
  }
}

type Identity = Readonly<Pick<BigIntStats, 'dev' | 'ino' | 'birthtimeNs'>>;
type DirectorySnapshot = Readonly<{
  kind: 'directory';
  path: string;
  physicalPath: string;
  followSymlink: boolean;
  identity: Identity;
}>;
const uncertain = { kind: 'uncertain' } as const;

const linuxFilesystems = new Set([0xef53n, 0x58465342n, 0x9123683en, 0x01021994n]);

function isLocalFilesystem(directory: string): boolean {
  if (process.platform === 'darwin') return createDarwinLocalFilesystemCheck()(directory);
  return process.platform === 'linux' && linuxFilesystems.has(fs.statfsSync(directory, { bigint: true }).type);
}

function sameIdentity(a: Identity, b: Identity): boolean {
  return !!(a.dev && a.ino) && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

export function captureDirIdentity(
  input: string,
  { followSymlink = false } = {},
): DirectorySnapshot | typeof uncertain {
  if (!input || (process.platform !== 'darwin' && process.platform !== 'linux')) return uncertain;
  const name = path.isAbsolute(input) ? input : process.cwd() + path.sep + input;
  const read = followSymlink ? fs.statSync : fs.lstatSync;
  const terminal = followSymlink ? name : name.replace(/(?:\/\.?)+$/, '') || '/';
  try {
    const before = read(terminal, { bigint: true });
    if (!before.isDirectory()) return uncertain;
    const physicalPath = fs.realpathSync.native(name);
    const actual = fs.lstatSync(physicalPath, { bigint: true });
    if (!actual.isDirectory() || !sameIdentity(before, actual) ||
        !isLocalFilesystem(physicalPath)) return uncertain;
    const current = read(terminal, { bigint: true });
    if (!current.isDirectory() || !sameIdentity(actual, current) ||
        fs.realpathSync.native(name) !== physicalPath) return uncertain;
    const { dev, ino, birthtimeNs } = actual;
    return { kind: 'directory', path: name, physicalPath, followSymlink, identity: { dev, ino, birthtimeNs } };
  } catch {
    return uncertain;
  }
}

export function verifyDirIdentity(expected: DirectorySnapshot): { kind: 'current' | 'changed' | 'uncertain' } {
  if (!expected.identity.dev || !expected.identity.ino) return uncertain;
  const actual = captureDirIdentity(expected.path, { followSymlink: expected.followSymlink });
  if (actual.kind !== 'directory') return actual;
  return { kind: actual.physicalPath === expected.physicalPath && sameIdentity(actual.identity, expected.identity)
    ? 'current' : 'changed' };
}
