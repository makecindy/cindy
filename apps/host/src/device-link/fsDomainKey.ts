import fs, { type BigIntStats, type Dir } from 'node:fs';
import path from 'node:path';

type Uncertain = { kind: 'uncertain'; reason: string };
type Identity = Readonly<Pick<BigIntStats, 'dev' | 'ino' | 'birthtimeNs'>>;
type DirectorySnapshot = Readonly<{
  kind: 'directory';
  path: string;
  physicalPath: string;
  entry: Identity;
  identity: Identity;
}>;
type Observations = {
  entries: Map<string, BigIntStats | null>;
  paths: Map<string, string>;
};
type Target = { physicalPath: string; entry: BigIntStats; identity: BigIntStats };
type CaseProof = { original: string; entry: BigIntStats; alternate: BigIntStats | null };
type FsSource = {
  entry(name: string): BigIntStats;
  realpath(name: string): string;
  volumeType(name: string): bigint;
  openDirectory(name: string): Pick<Dir, 'readSync' | 'closeSync'>;
};

class UncertainPath extends Error {}

const DARWIN_APFS_TYPE = 26n;
const DARWIN_HFS_TYPE = 25n;
const LINUX_EXT_TYPE = 0xef53n;
const LINUX_XFS_TYPE = 0x58465342n;
const LINUX_BTRFS_TYPE = 0x9123683en;
const LINUX_TMPFS_TYPE = 0x01021994n;
const trustedTypes: Partial<Record<NodeJS.Platform, ReadonlySet<bigint>>> = {
  darwin: new Set([DARWIN_APFS_TYPE, DARWIN_HFS_TYPE]),
  linux: new Set([LINUX_EXT_TYPE, LINUX_XFS_TYPE, LINUX_BTRFS_TYPE, LINUX_TMPFS_TYPE]),
};
const NON_ASCII = /[^\x00-\x7f]/;

const nodeFs: FsSource = {
  entry: name => fs.lstatSync(name, { bigint: true }),
  realpath: name => fs.realpathSync.native(name),
  volumeType: name => fs.statfsSync(name, { bigint: true }).type,
  openDirectory: name => fs.opendirSync(name),
};

function requireEvidence(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new UncertainPath(reason);
}

function sameInode(a: Identity, b: Identity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameIncarnation(a: Identity | null, b: Identity | null): boolean {
  return a === b || (a !== null && b !== null && sameInode(a, b) && a.birthtimeNs === b.birthtimeNs);
}

function takeIdentity({ dev, ino, birthtimeNs }: BigIntStats): Identity {
  return { dev, ino, birthtimeNs };
}

function hasAsciiCase(name: string): boolean {
  return !NON_ASCII.test(name) && /[a-z]/i.test(name);
}

export function createFsDomainTools({
  platform = process.platform,
  cwd = process.cwd,
  source = nodeFs,
}: { platform?: NodeJS.Platform; cwd?: () => string; source?: FsSource } = {}) {
  const windows = platform === 'win32';
  const paths = windows ? path.win32 : path.posix;
  const { sep } = paths;
  const caseProofs = new Map<bigint, CaseProof>();

  function append(parent: string, component: string): string {
    return parent.endsWith(sep) ? parent + component : parent + sep + component;
  }

  function absolute(input: string): string {
    if (typeof input !== 'string' || !input || input.includes('\0') || /[\uD800-\uDFFF]/u.test(input)) {
      throw new TypeError('Invalid filesystem path');
    }
    const name = windows ? input.replaceAll('/', sep) : input;
    const { root } = paths.parse(name);
    if (windows && root === sep && !name.startsWith(sep + sep)) {
      return append(paths.parse(cwd()).root, name.slice(1));
    }
    if (paths.isAbsolute(name)) return name;
    if (root) throw new TypeError('Drive-relative paths are ambiguous');
    return append(cwd(), name);
  }

  function readEntry(name: string, observed: Observations): BigIntStats | null {
    let entry = null;
    try {
      entry = source.entry(name);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    }
    const before = observed.entries.get(name);
    requireEvidence(before === undefined || sameIncarnation(before, entry), 'path_changed');
    observed.entries.set(name, entry);
    return entry;
  }

  function resolveTargetPath(name: string, observed: Observations): string {
    const physicalPath = source.realpath(name);
    const before = observed.paths.get(name);
    requireEvidence(before === undefined || before === physicalPath, 'path_changed');
    observed.paths.set(name, physicalPath);
    return physicalPath;
  }

  function checked<R>(read: (observed: Observations) => R): R | Uncertain {
    try {
      const observed: Observations = { entries: new Map(), paths: new Map() };
      const result = read(observed);
      for (const name of observed.paths.keys()) resolveTargetPath(name, observed);
      for (const name of observed.entries.keys()) readEntry(name, observed);
      return result;
    } catch (error) {
      const reason = error instanceof UncertainPath ? error.message : (error as NodeJS.ErrnoException)?.code;
      return { kind: 'uncertain', reason: reason ?? 'filesystem_probe_failed' };
    }
  }

  function readTarget(name: string, observed: Observations): Target | null {
    const entry = readEntry(name, observed);
    if (!entry) return null;
    const physicalPath = resolveTargetPath(name, observed);
    const identity = readEntry(physicalPath, observed);
    requireEvidence(identity && !identity.isSymbolicLink() &&
      (entry.isSymbolicLink() || sameIncarnation(entry, identity)), 'path_changed');
    return { physicalPath, entry, identity };
  }

  function readTrustedTarget(name: string, observed: Observations) {
    const target = readTarget(name, observed);
    if (!target) return null;
    const { entry, identity, physicalPath } = target;
    requireEvidence(entry.dev && entry.ino && identity.dev && identity.ino, 'identity_unavailable');
    requireEvidence(entry.dev === identity.dev, 'mount_boundary');
    const types = trustedTypes[platform];
    requireEvidence(types, 'unsupported_filesystem');
    const volumeType = source.volumeType(physicalPath);
    requireEvidence(types.has(volumeType), 'unsupported_filesystem');
    return { ...target, volumeType };
  }

  function checkTraversal(name: string, observed: Observations, rejectLinks = false): void {
    let prefix = paths.parse(name).root;
    for (const component of name.slice(prefix.length).split(sep).filter(Boolean)) {
      const raw = append(prefix, component);
      if (rejectLinks) {
        const entry = readEntry(raw, observed);
        requireEvidence(entry && !entry.isSymbolicLink(), 'symlink_or_missing_path');
      }
      if (component === '..') {
        const from = readTrustedTarget(prefix, observed);
        const to = readTrustedTarget(raw, observed);
        requireEvidence(from && to && from.identity.dev === to.identity.dev, 'ambiguous_parent');
      }
      prefix = raw;
    }
  }

  function captureDirIdentity(input: string, { followSymlink = false } = {}): DirectorySnapshot | Uncertain {
    const name = absolute(input);
    return checked(observed => {
      const target = readTarget(name, observed);
      requireEvidence(target && target.identity.isDirectory(), 'directory_unavailable');
      if (!followSymlink) {
        const { root } = paths.parse(name);
        const leaf = name.slice(root.length).replace(windows ? /(?:\\\.?)+$/ : /(?:\/\.?)+$/, '');
        const terminal = readEntry(root + (leaf === '.' ? '' : leaf), observed);
        requireEvidence(terminal?.isDirectory() && sameIncarnation(terminal, target.identity), 'directory_unavailable');
      }
      return {
        kind: 'directory', path: name, physicalPath: target.physicalPath,
        entry: takeIdentity(target.entry), identity: takeIdentity(target.identity),
      };
    });
  }

  function verifyDirIdentity(expected: DirectorySnapshot): { kind: 'current' | 'changed' } | Uncertain {
    return checked(observed => {
      const actual = readTarget(expected.path, observed);
      if (!actual || !actual.identity.isDirectory() || actual.physicalPath !== expected.physicalPath ||
          !sameIncarnation(actual.entry, expected.entry) || !sameIncarnation(actual.identity, expected.identity)) {
        return { kind: 'changed' };
      }
      const { dev, ino, birthtimeNs } = actual.identity;
      requireEvidence((dev && ino) || birthtimeNs, 'identity_unavailable');
      return { kind: 'current' };
    });
  }

  function lockPath(physicalPath: string): string {
    let folded = physicalPath.normalize('NFC').toLowerCase();
    if (windows) {
      folded = folded.replaceAll('/', sep).replace(/^\\\\\?\\unc\\/, '\\\\').replace(/^\\\\\?\\(?=[a-z]:\\)/, '');
    }
    return paths.normalize(folded).replace(windows ? /\\+$/ : /\/+$/, '') || sep;
  }

  function lockDomainKey(
    anchorDir: string,
    resourceName: string,
  ): { kind: 'key'; key: string; anchor: DirectorySnapshot } | Uncertain {
    if (typeof resourceName !== 'string' || !resourceName) throw new TypeError('Invalid lock resource name');
    const anchor = captureDirIdentity(anchorDir, { followSymlink: true });
    if (anchor.kind === 'uncertain') return anchor;
    const { dev, ino } = anchor.identity;
    const key = dev && ino
      ? JSON.stringify([String(dev), String(ino), resourceName])
      : JSON.stringify([lockPath(anchor.physicalPath), resourceName]);
    return { kind: 'key', key, anchor };
  }

  function caseWitness(ancestor: Target, observed: Observations): string {
    let original = ancestor.physicalPath;
    for (;;) {
      const parent = paths.dirname(original);
      if (parent === original || readEntry(parent, observed)?.dev !== ancestor.identity.dev) break;
      if (hasAsciiCase(paths.basename(original))) return original;
      original = parent;
    }
    const listing = source.openDirectory(ancestor.physicalPath);
    try {
      for (let count = 0; count < 32; count += 1) {
        const entry = listing.readSync();
        if (!entry) break;
        if (entry.isDirectory() && hasAsciiCase(entry.name)) return paths.join(ancestor.physicalPath, entry.name);
      }
    } finally {
      listing.closeSync();
    }
    throw new UncertainPath('case_probe_unavailable');
  }

  function caseSensitiveAt(ancestor: Target, observed: Observations): boolean {
    const { dev } = ancestor.identity;
    const original = caseWitness(ancestor, observed);
    const alternateName = paths.join(paths.dirname(original), paths.basename(original).replace(/[a-z]/i,
      letter => letter === letter.toUpperCase() ? letter.toLowerCase() : letter.toUpperCase()));
    const cached = caseProofs.get(dev);
    if (cached?.original === original) caseProofs.delete(dev);
    const entry = readEntry(original, observed);
    const alternate = readEntry(alternateName, observed);
    if (cached?.original === original &&
        (!sameIncarnation(cached.entry, entry) || !sameIncarnation(cached.alternate, alternate))) {
      throw new UncertainPath('case_probe_changed');
    }
    requireEvidence(entry && entry.isDirectory() && entry.dev === dev && entry.ino &&
      (!alternate || (alternate.dev === dev && alternate.ino)), 'case_probe_unavailable');
    readEntry(original, observed);
    readEntry(alternateName, observed);
    if (caseProofs.size >= 32) caseProofs.clear();
    caseProofs.set(dev, { original, entry, alternate });
    return !alternate || !sameInode(entry, alternate);
  }

  function missingSlot(name: string, observed: Observations) {
    const tail: string[] = [];
    for (let cursor = name; ; cursor = paths.dirname(cursor)) {
      const leaf = paths.basename(cursor);
      requireEvidence(leaf && leaf !== '..' && leaf !== '.' && !NON_ASCII.test(leaf), 'unproven_missing_name');
      tail.unshift(leaf);
      const parent = readTrustedTarget(paths.dirname(cursor), observed);
      if (!parent) continue;
      requireEvidence(parent.identity.isDirectory(), 'ancestor_not_directory');
      requireEvidence(platform === 'darwin' && parent.volumeType === DARWIN_APFS_TYPE, 'case_probe_unavailable');
      const spelling = tail.join(sep);
      return { identity: parent.identity, spelling: caseSensitiveAt(parent, observed) ? spelling : spelling.toLowerCase() };
    }
  }

  function sameFsTarget(left: string, right: string): { kind: 'same' | 'different' } | Uncertain {
    const a = absolute(left);
    const b = absolute(right);
    return checked(observed => {
      requireEvidence(trustedTypes[platform], 'unsupported_filesystem');
      checkTraversal(a, observed);
      checkTraversal(b, observed);
      const first = readTrustedTarget(a, observed);
      const second = readTrustedTarget(b, observed);
      if (first && second) return { kind: sameInode(first.identity, second.identity) ? 'same' : 'different' };
      const firstSlot = first ? null : missingSlot(a, observed);
      const secondSlot = second ? null : missingSlot(b, observed);
      return { kind: firstSlot && secondSlot && sameInode(firstSlot.identity, secondSlot.identity) &&
        firstSlot.spelling === secondSlot.spelling ? 'same' : 'different' };
    });
  }

  function physicalParents(target: Target, observed: Observations, stopAt?: bigint): Set<bigint> {
    const parents = new Set<bigint>();
    let cursor = target.identity.isDirectory() ? target.physicalPath : paths.dirname(target.physicalPath);
    for (;;) {
      const parent = readEntry(cursor, observed);
      requireEvidence(parent && parent.isDirectory() && parent.ino && parent.dev, 'ancestor_unavailable');
      if (parent.dev !== target.identity.dev || parents.has(parent.ino)) return parents;
      parents.add(parent.ino);
      if (parent.ino === stopAt) return parents;
      cursor = append(cursor, '..');
    }
  }

  function isPhysicallyWithin(child: string, ancestor: string): { kind: 'within' | 'outside' } | Uncertain {
    const childPath = absolute(child);
    const ancestorPath = absolute(ancestor);
    return checked(observed => {
      requireEvidence(trustedTypes[platform], 'unsupported_filesystem');
      checkTraversal(childPath, observed, true);
      checkTraversal(ancestorPath, observed, true);
      const target = readTrustedTarget(childPath, observed);
      const root = readTrustedTarget(ancestorPath, observed);
      requireEvidence(target && root && root.identity.isDirectory(), 'directory_unavailable');
      requireEvidence(target.identity.dev === root.identity.dev, 'mount_boundary');
      const parents = physicalParents(target, observed, root.identity.ino);
      if (parents.has(root.identity.ino)) return { kind: 'within' };
      requireEvidence([...physicalParents(root, observed)].some(ino => parents.has(ino)), 'unproven_parent_chain');
      return { kind: 'outside' };
    });
  }

  return { captureDirIdentity, verifyDirIdentity, lockDomainKey, sameFsTarget, isPhysicallyWithin };
}

export const { captureDirIdentity, verifyDirIdentity, lockDomainKey, sameFsTarget, isPhysicallyWithin } =
  createFsDomainTools();
