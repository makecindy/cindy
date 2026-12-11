import { lstatSync, mkdirSync } from 'node:fs';
import path from 'node:path';

import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

const FILE = 'pending-build.json';
const HASH = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;
const MAX_FILE_BYTES = 256 * 1024;
const MAX_SNAPSHOTS = 64;

export interface PendingBuildSnapshot {
  commit: string;
  tree: string;
}

interface PendingBuildLedger {
  snapshots: PendingBuildSnapshot[];
  readable: boolean;
  trusted: boolean;
}

const file = (root: string) => path.join(root, FILE);

function readLedger(root: string): PendingBuildLedger {
  let info;
  try {
    info = lstatSync(file(root));
    if (!info.isFile() || info.isSymbolicLink())
      return { snapshots: [], readable: false, trusted: false };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      return { snapshots: [], readable: false, trusted: false };
    return { snapshots: [], readable: false, trusted: false };
  }
  const raw = readAtomicFileSync(file(root));
  if (raw === null || raw.length > MAX_FILE_BYTES)
    return { snapshots: [], readable: false, trusted: false };
  let value: unknown;
  try {
    value = JSON.parse(raw);
  } catch {
    return { snapshots: [], readable: false, trusted: false };
  }
  if (!value || typeof value !== 'object' || Array.isArray(value))
    return { snapshots: [], readable: false, trusted: false };
  const input = value as Record<string, unknown>;
  if (
    input.schema !== 1 ||
    !Array.isArray(input.snapshots) ||
    (input.trusted !== undefined && typeof input.trusted !== 'boolean')
  )
    return { snapshots: [], readable: false, trusted: false };
  const snapshots: PendingBuildSnapshot[] = [];
  for (const entry of input.snapshots) {
    const snapshot = entry as { commit?: unknown; tree?: unknown } | null;
    if (
      !snapshot ||
      typeof snapshot !== 'object' ||
      typeof snapshot.commit !== 'string' ||
      !HASH.test(snapshot.commit) ||
      typeof snapshot.tree !== 'string' ||
      !HASH.test(snapshot.tree)
    )
      return { snapshots: [], readable: false, trusted: false };
    snapshots.push({ commit: snapshot.commit, tree: snapshot.tree });
  }
  return { snapshots, readable: true, trusted: input.trusted !== false };
}

export function readPendingBuilds(root: string): PendingBuildSnapshot[] | undefined {
  const ledger = readLedger(root);
  return ledger.readable ? ledger.snapshots : undefined;
}

function writePendingBuilds(root: string, snapshots: PendingBuildSnapshot[], trusted = true): void {
  mkdirSync(root, { recursive: true });
  atomicWriteFileSync(file(root), JSON.stringify({ schema: 1, snapshots, trusted }));
}

export function initializePendingBuilds(root: string): void {
  try {
    lstatSync(file(root));
    return;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return;
  }
  writePendingBuilds(root, []);
}

export function dropPendingBuild(root: string, snapshot: { commit: string; tree?: string }): void {
  const ledger = readLedger(root);
  const kept = ledger.snapshots.filter((entry) => entry.commit !== snapshot.commit);
  if (kept.length !== ledger.snapshots.length) writePendingBuilds(root, kept, ledger.trusted);
}

export function recordPendingBuild(root: string, snapshot: PendingBuildSnapshot): void {
  if (!HASH.test(snapshot.commit) || !HASH.test(snapshot.tree))
    throw new Error('Invalid pending build snapshot');
  const ledger = readLedger(root);
  const entries = ledger.snapshots.filter(
    (entry) => entry.commit !== snapshot.commit || entry.tree !== snapshot.tree,
  );
  entries.push(snapshot);
  const bounded = entries.slice(-MAX_SNAPSHOTS);
  writePendingBuilds(root, bounded, ledger.trusted && bounded.length === entries.length);
}

export function settlePendingBuilds(root: string): void {
  const ledger = readLedger(root);
  if (!ledger.trusted || ledger.snapshots.length) writePendingBuilds(root, []);
}

export function rewritePendingBuilds(
  root: string,
  from: readonly string[],
  to: PendingBuildSnapshot,
): void {
  if (!HASH.test(to.commit) || !HASH.test(to.tree)) return;
  const ledger = readLedger(root);
  const known = ledger.snapshots;
  const carried = new Set(from);
  const entries = known.map((entry) => (carried.has(entry.commit) ? to : entry));
  if (entries.some((entry) => entry === to)) {
    const unique = entries.filter(
      (entry, at) => entries.findIndex((other) => other === entry) === at,
    );
    const bounded = unique.slice(-MAX_SNAPSHOTS);
    writePendingBuilds(root, bounded, ledger.trusted && bounded.length === unique.length);
    return;
  }
  const bounded = entries.slice(-MAX_SNAPSHOTS);
  writePendingBuilds(root, bounded, ledger.trusted && bounded.length === entries.length);
}

export function hasPendingBuild(
  root: string,
  head: { commit: string; tree: string },
): boolean | undefined {
  const ledger = readLedger(root);
  if (ledger.snapshots.some((entry) => entry.commit === head.commit)) return true;
  return ledger.trusted ? false : undefined;
}
