import type { BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

type Identity = Pick<BigIntStats, 'dev' | 'ino'>;
type Uncertain = { kind: 'uncertain'; reason: string };
type DomainKey = { kind: 'key'; key: string; ancestor: Identity; caseSensitive: boolean };
type TargetComparison = { kind: 'same' | 'different' } | Uncertain;
type Snapshot = { name: string; physical: string; entry: BigIntStats; stat: BigIntStats };

class UncertainPath extends Error {}

const DARWIN_APFS_TYPE = 26n;
type CaseMode = { witness: Snapshot; directory: string | null; caseSensitive: boolean };
const caseModes = new Map<bigint, CaseMode>();

function absolute(input: string): string {
  if (typeof input !== 'string' || !input || input.includes('\0') || /[\uD800-\uDFFF]/u.test(input)) {
    throw new TypeError('Invalid filesystem path');
  }
  if (path.isAbsolute(input)) return input;
  if (path.parse(input).root) throw new TypeError('Drive-relative paths are ambiguous');
  return `${process.cwd()}${path.sep}${input}`;
}

function sameIdentity(left: Identity, right: Identity): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

async function readEntry(name: string): Promise<BigIntStats | null> {
  try {
    return await fs.lstat(name, { bigint: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

async function snapshot(name: string): Promise<Snapshot | null> {
  const entry = await readEntry(name);
  if (!entry) return null;
  const physical = await fs.realpath(name);
  const stat = await readEntry(physical);
  if (!stat?.dev || !stat.ino || stat.isSymbolicLink() || !entry.dev || !entry.ino) {
    throw new UncertainPath('identity_unavailable');
  }
  if (entry.dev !== stat.dev) throw new UncertainPath('mount_boundary');
  if (!entry.isSymbolicLink() && !sameIdentity(entry, stat)) throw new UncertainPath('path_changed');
  return { name, physical, entry, stat };
}

async function unchanged(name: string, expected: Snapshot | null): Promise<boolean> {
  const actual = await snapshot(name);
  if (!actual || !expected) return actual === expected;
  return actual.physical === expected.physical
    && sameIdentity(actual.entry, expected.entry) && actual.entry.birthtimeNs === expected.entry.birthtimeNs
    && sameIdentity(actual.stat, expected.stat) && actual.stat.birthtimeNs === expected.stat.birthtimeNs;
}

async function checkParents(name: string): Promise<void> {
  const parts = name.split(process.platform === 'win32' ? /[\\/]/ : '/');
  for (const [index, part] of parts.entries()) {
    if (part !== '..') continue;
    const prefix = parts.slice(0, index).join(path.sep);
    const previous = path.isAbsolute(prefix) ? prefix : path.parse(name).root;
    const before = await snapshot(previous);
    const after = await snapshot(`${previous}${path.sep}..`);
    if (!before || !after || before.stat.dev !== after.stat.dev) throw new UncertainPath('ambiguous_parent');
  }
}

function alternateCase(name: string): string {
  return name.replace(/[A-Za-z]/, ch => ch === ch.toLowerCase() ? ch.toUpperCase() : ch.toLowerCase());
}

async function caseWitness(ancestor: Snapshot, uniform: boolean): Promise<Snapshot> {
  const leaf = path.basename(ancestor.physical);
  if (uniform && alternateCase(leaf) !== leaf) {
    const parent = await snapshot(path.dirname(ancestor.physical));
    if (parent?.stat.dev === ancestor.stat.dev) {
      return { ...ancestor, name: ancestor.physical, entry: ancestor.stat };
    }
  }
  const directory = await fs.opendir(ancestor.physical);
  try {
    for (let index = 0; index < 32; index += 1) {
      const entry = await directory.read();
      if (!entry) break;
      if (entry.isSymbolicLink() || alternateCase(entry.name) === entry.name) continue;
      const witness = await snapshot(path.join(ancestor.physical, entry.name));
      if (witness?.stat.dev === ancestor.stat.dev) return witness;
    }
  } finally {
    await directory.close();
  }
  throw new UncertainPath('case_probe_unavailable');
}

async function probeCase(ancestor: Snapshot, apfs: boolean): Promise<boolean> {
  const directory = apfs ? null : ancestor.physical;
  const device = ancestor.stat.dev;
  const cached = caseModes.get(device);
  if (cached?.directory === directory && await unchanged(cached.witness.name, cached.witness)) {
    return cached.caseSensitive;
  }
  const witness = await caseWitness(ancestor, apfs);
  const alternate = path.join(path.dirname(witness.physical), alternateCase(path.basename(witness.physical)));
  const other = await snapshot(alternate);
  if (other && other.stat.dev !== device) throw new UncertainPath('mount_boundary');
  const aliases = other !== null && sameIdentity(witness.entry, other.entry);
  if (aliases && witness.physical !== other.physical) throw new UncertainPath('case_probe_ambiguous');
  if (!await unchanged(witness.name, witness) || !await unchanged(alternate, other)) {
    throw new UncertainPath('case_probe_changed');
  }
  if (caseModes.size >= 32) caseModes.clear();
  caseModes.set(device, { witness, directory, caseSensitive: !aliases });
  return !aliases;
}

function normalizeComponent(component: string, caseSensitive: boolean, apfs: boolean): string {
  const nfc = component.normalize('NFC');
  if (caseSensitive) return nfc;
  if (!apfs && /[^\u0000-\u007f]/.test(nfc)) throw new UncertainPath('case_fold_unavailable');
  return Array.from(nfc, ch => ch === 'ı' ? ch : ch.toLowerCase().toUpperCase().toLowerCase())
    .join('').normalize('NFC');
}

function uncertain(error: unknown): Uncertain {
  const reason = error instanceof UncertainPath ? error.message : (error as NodeJS.ErrnoException)?.code;
  return { kind: 'uncertain', reason: reason ?? 'filesystem_probe_failed' };
}

async function prepareKey(name: string, target: Snapshot | null) {
  const tail: string[] = [];
  let missing: string | null = null;
  let cursor = target ? path.dirname(target.physical) : name;
  if (target && cursor !== target.physical) tail.push(path.basename(target.physical));
  let ancestor = await snapshot(cursor);
  while (!ancestor) {
    missing = cursor;
    const leaf = path.basename(cursor);
    if (leaf !== '.') tail.unshift(leaf);
    const parent = path.dirname(cursor);
    if (parent === cursor) throw new UncertainPath('ancestor_unavailable');
    cursor = parent;
    ancestor = await snapshot(cursor);
  }
  if (!ancestor.stat.isDirectory()) throw new UncertainPath('ancestor_not_directory');
  const { dev, ino } = ancestor.stat;
  if (target && target.stat.dev !== dev) throw new UncertainPath('mount_boundary');
  const apfs = process.platform === 'darwin'
    && (await fs.statfs(ancestor.physical, { bigint: true })).type === DARWIN_APFS_TYPE;
  const caseSensitive = await probeCase(ancestor, apfs);
  const normalized = tail.map(component => normalizeComponent(component, caseSensitive, apfs));
  const result: DomainKey = { kind: 'key', key: JSON.stringify([String(dev), String(ino), normalized]),
    ancestor: { dev, ino }, caseSensitive };
  const captured = ancestor;
  async function check(): Promise<void> {
    if (!await unchanged(name, target) || !await unchanged(captured.name, captured) || (missing && await readEntry(missing))) {
      throw new UncertainPath('path_changed');
    }
  }
  return { result, check };
}

export async function fsDomainKey(input: string): Promise<DomainKey | Uncertain> {
  const name = absolute(input);
  try {
    await checkParents(name);
    const prepared = await prepareKey(name, await snapshot(name));
    await prepared.check();
    return prepared.result;
  } catch (error) {
    return uncertain(error);
  }
}

export async function sameFsTarget(left: string, right: string): Promise<TargetComparison> {
  const a = absolute(left);
  const b = absolute(right);
  try {
    await checkParents(a);
    await checkParents(b);
    const first = await snapshot(a);
    const second = await snapshot(b);
    if (first || second) {
      if (!await unchanged(a, first) || !await unchanged(b, second)) throw new UncertainPath('path_changed');
      return { kind: first && second && sameIdentity(first.stat, second.stat) ? 'same' : 'different' };
    }
    const ak = await prepareKey(a, null);
    const bk = await prepareKey(b, null);
    await Promise.all([ak.check(), bk.check()]);
    return { kind: ak.result.key === bk.result.key ? 'same' : 'different' };
  } catch (error) {
    return uncertain(error);
  }
}
