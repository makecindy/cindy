import fs, { type BigIntStats } from 'node:fs';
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
type Observations = Map<string, BigIntStats | null>;
type Target = { physicalPath: string; entry: BigIntStats; identity: BigIntStats };

class UncertainPath extends Error {}

const DARWIN_APFS_TYPE = 26n;
const NON_ASCII = /[^\x00-\x7f]/;

function requireEvidence(condition: unknown, reason: string): asserts condition {
  if (!condition) throw new UncertainPath(reason);
}

function absolute(input: string): string {
  if (typeof input !== 'string' || !input || input.includes('\0') || /[\uD800-\uDFFF]/u.test(input)) {
    throw new TypeError('Invalid filesystem path');
  }
  if (path.isAbsolute(input)) return input;
  if (path.parse(input).root) throw new TypeError('Drive-relative paths are ambiguous');
  return `${process.cwd()}${path.sep}${input}`;
}

function sameInode(a: Identity, b: Identity): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

function sameIncarnation(a: Identity | null, b: Identity | null): boolean {
  return a === b || (a !== null && b !== null && sameInode(a, b) && a.birthtimeNs === b.birthtimeNs);
}

function readEntry(name: string, observed: Observations): BigIntStats | null {
  let entry = null;
  try {
    entry = fs.lstatSync(name, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const before = observed.get(name);
  requireEvidence(before === undefined || sameIncarnation(before, entry), 'path_changed');
  observed.set(name, entry);
  return entry;
}

function checked<R>(read: (observed: Observations) => R): R | Uncertain {
  try {
    const observed: Observations = new Map();
    const result = read(observed);
    for (const name of observed.keys()) readEntry(name, observed);
    return result;
  } catch (error) {
    const reason = error instanceof UncertainPath ? error.message : (error as NodeJS.ErrnoException)?.code;
    return { kind: 'uncertain', reason: reason ?? 'filesystem_probe_failed' };
  }
}

function readTarget(name: string, observed: Observations): Target | null {
  const entry = readEntry(name, observed);
  if (!entry) return null;
  const physicalPath = fs.realpathSync.native(name);
  const identity = readEntry(physicalPath, observed);
  requireEvidence(entry.dev && entry.ino && identity?.dev && identity.ino, 'identity_unavailable');
  requireEvidence(entry.dev === identity.dev, 'mount_boundary');
  requireEvidence(!identity.isSymbolicLink() && (entry.isSymbolicLink() || sameIncarnation(entry, identity)),
    'path_changed');
  requireEvidence(process.platform === 'darwin' &&
    fs.statfsSync(physicalPath, { bigint: true }).type === DARWIN_APFS_TYPE, 'unsupported_filesystem');
  return { physicalPath, entry, identity };
}

function checkTraversal(name: string, observed: Observations, rejectLinks = false): void {
  let prefix = path.parse(name).root;
  for (const component of name.slice(prefix.length).split('/').filter(Boolean)) {
    const raw = `${prefix}${prefix.endsWith('/') ? '' : '/'}${component}`;
    if (rejectLinks) {
      const entry = readEntry(raw, observed);
      requireEvidence(entry && !entry.isSymbolicLink(), 'symlink_or_missing_path');
    }
    if (component === '..') {
      const from = readTarget(prefix, observed);
      const to = readTarget(raw, observed);
      requireEvidence(from && to && from.identity.dev === to.identity.dev, 'ambiguous_parent');
    }
    prefix = raw;
  }
}

function takeIdentity({ dev, ino, birthtimeNs }: BigIntStats): Identity {
  return { dev, ino, birthtimeNs };
}

export function captureDirIdentity(input: string, { followSymlink = false } = {}): DirectorySnapshot | Uncertain {
  const name = absolute(input);
  return checked(observed => {
    checkTraversal(name, observed);
    const target = readTarget(name, observed);
    const terminal = name.replace(/(?:\/\.?)+$/, '') || '/';
    requireEvidence(target && target.identity.isDirectory() &&
      (followSymlink || sameIncarnation(readEntry(terminal, observed), target.identity)), 'directory_unavailable');
    return {
      kind: 'directory', path: name, physicalPath: target.physicalPath,
      entry: takeIdentity(target.entry), identity: takeIdentity(target.identity),
    };
  });
}

export function verifyDirIdentity(expected: DirectorySnapshot): { kind: 'current' | 'changed' } | Uncertain {
  return checked(observed => {
    checkTraversal(expected.path, observed);
    const actual = readTarget(expected.path, observed);
    return { kind: actual?.physicalPath === expected.physicalPath &&
      sameIncarnation(actual.entry, expected.entry) && sameIncarnation(actual.identity, expected.identity)
      ? 'current' : 'changed' };
  });
}

export function lockDomainKey(
  anchorDir: string,
  resourceName: string,
): { kind: 'key'; key: string; anchor: DirectorySnapshot } | Uncertain {
  if (typeof resourceName !== 'string' || !resourceName) throw new TypeError('Invalid lock resource name');
  const anchor = captureDirIdentity(anchorDir, { followSymlink: true });
  if (anchor.kind === 'uncertain') return anchor;
  const { dev, ino } = anchor.identity;
  return { kind: 'key', key: JSON.stringify([String(dev), String(ino), resourceName]), anchor };
}

type CaseProof = { original: string; entry: BigIntStats; alternate: BigIntStats | null };
const caseProofs = new Map<bigint, CaseProof>();

function hasAsciiCase(name: string): boolean {
  return !NON_ASCII.test(name) && /[a-z]/i.test(name);
}

function caseWitness(ancestor: Target, observed: Observations): string {
  let original = ancestor.physicalPath;
  for (;;) {
    const parent = path.dirname(original);
    if (parent === original || readEntry(parent, observed)?.dev !== ancestor.identity.dev) break;
    if (hasAsciiCase(path.basename(original))) return original;
    original = parent;
  }
  const listing = fs.opendirSync(ancestor.physicalPath);
  try {
    for (let count = 0; count < 32; count += 1) {
      const entry = listing.readSync();
      if (!entry) break;
      if (entry.isDirectory() && hasAsciiCase(entry.name)) return path.join(ancestor.physicalPath, entry.name);
    }
  } finally {
    listing.closeSync();
  }
  throw new UncertainPath('case_probe_unavailable');
}

function caseSensitiveAt(ancestor: Target, observed: Observations): boolean {
  const { dev } = ancestor.identity;
  const original = caseWitness(ancestor, observed);
  const alternateName = path.join(path.dirname(original), path.basename(original).replace(/[a-z]/i,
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
  for (let cursor = name; ; cursor = path.dirname(cursor)) {
    const leaf = path.basename(cursor);
    requireEvidence(leaf && leaf !== '..' && leaf !== '.' && !NON_ASCII.test(leaf), 'unproven_missing_name');
    tail.unshift(leaf);
    const parent = readTarget(path.dirname(cursor), observed);
    if (!parent) continue;
    requireEvidence(parent.identity.isDirectory(), 'ancestor_not_directory');
    const spelling = tail.join('/');
    return { identity: parent.identity, spelling: caseSensitiveAt(parent, observed) ? spelling : spelling.toLowerCase() };
  }
}

export function sameFsTarget(left: string, right: string): { kind: 'same' | 'different' } | Uncertain {
  const a = absolute(left);
  const b = absolute(right);
  return checked(observed => {
    checkTraversal(a, observed);
    checkTraversal(b, observed);
    const first = readTarget(a, observed);
    const second = readTarget(b, observed);
    if (first && second) return { kind: sameInode(first.identity, second.identity) ? 'same' : 'different' };
    const firstSlot = first ? null : missingSlot(a, observed);
    const secondSlot = second ? null : missingSlot(b, observed);
    return { kind: firstSlot && secondSlot && sameInode(firstSlot.identity, secondSlot.identity) &&
      firstSlot.spelling === secondSlot.spelling ? 'same' : 'different' };
  });
}

function physicalParents(target: Target, observed: Observations, stopAt?: bigint): Set<bigint> {
  const parents = new Set<bigint>();
  let cursor = target.identity.isDirectory() ? target.physicalPath : path.dirname(target.physicalPath);
  for (;;) {
    const parent = readEntry(cursor, observed);
    requireEvidence(parent && parent.isDirectory() && parent.ino && parent.dev, 'ancestor_unavailable');
    if (parent.dev !== target.identity.dev || parents.has(parent.ino)) return parents;
    parents.add(parent.ino);
    if (parent.ino === stopAt) return parents;
    cursor = `${cursor}/..`;
  }
}

export function isPhysicallyWithin(child: string, ancestor: string): { kind: 'within' | 'outside' } | Uncertain {
  const childPath = absolute(child);
  const ancestorPath = absolute(ancestor);
  return checked(observed => {
    checkTraversal(childPath, observed, true);
    checkTraversal(ancestorPath, observed, true);
    const target = readTarget(childPath, observed);
    const root = readTarget(ancestorPath, observed);
    requireEvidence(target && root && root.identity.isDirectory(), 'directory_unavailable');
    requireEvidence(target.identity.dev === root.identity.dev, 'mount_boundary');
    const parents = physicalParents(target, observed, root.identity.ino);
    if (parents.has(root.identity.ino)) return { kind: 'within' };
    requireEvidence([...physicalParents(root, observed)].some(ino => parents.has(ino)), 'unproven_parent_chain');
    return { kind: 'outside' };
  });
}
