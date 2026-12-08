import fs, { type BigIntStats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

type LockScope = { kind: 'owner'; stateRoot: string } | { kind: 'os-user' };
type AccountInfoProvider = () => { homedir: string };
type LockDomain = { kind: 'key'; key: string; lockPath: string } | { kind: 'unavailable' };

const systemAccount: AccountInfoProvider = () => os.userInfo();

export function lockDomainKey(
  scope: LockScope,
  resource: string,
  accountInfo = systemAccount,
): LockDomain {
  if (!/^[a-z][a-z0-9-]*$/.test(resource)) throw new TypeError('Invalid lock resource');
  try {
    const root = scope.kind === 'owner' ? scope.stateRoot : accountInfo().homedir;
    if (!path.isAbsolute(root) || (process.platform === 'win32' && path.parse(root).root.length === 1)) {
      return { kind: 'unavailable' };
    }
    const state = scope.kind === 'owner' ? root : path.join(root, '.cindy-host');
    return { kind: 'key', key: resource, lockPath: path.join(state, '.locks', resource + '.lock') };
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

const localFilesystems: Partial<Record<NodeJS.Platform, ReadonlySet<bigint>>> = {
  darwin: new Set([25n, 26n]),
  linux: new Set([0xef53n, 0x58465342n, 0x9123683en, 0x01021994n]),
};

function sameIdentity(a: Identity, b: Identity): boolean {
  return !!(a.dev && a.ino) && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs;
}

export function captureDirIdentity(
  input: string,
  { followSymlink = false } = {},
): DirectorySnapshot | typeof uncertain {
  const filesystems = localFilesystems[process.platform];
  if (!input || !filesystems) return uncertain;
  const name = path.isAbsolute(input) ? input : process.cwd() + path.sep + input;
  const read = followSymlink ? fs.statSync : fs.lstatSync;
  const terminal = followSymlink ? name : name.replace(/(?:\/\.?)+$/, '') || '/';
  try {
    const before = read(terminal, { bigint: true });
    if (!before.isDirectory()) return uncertain;
    const physicalPath = fs.realpathSync.native(name);
    const actual = fs.lstatSync(physicalPath, { bigint: true });
    if (!actual.isDirectory() || !sameIdentity(before, actual) ||
        !filesystems.has(fs.statfsSync(physicalPath, { bigint: true }).type)) return uncertain;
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
