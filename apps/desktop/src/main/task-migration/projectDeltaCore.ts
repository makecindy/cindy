import { randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import {
  assertMigrationFile, TASK_MIGRATION_MAX_FILES, type MigrationFile, type ProjectDeltaArchive,
} from '@cindy/device-link';
import {
  createRecoveryArchive, sameWorktreeFiles, type FileEvidence,
} from '../worktree/recoveryArchiveIO.js';
import { assertDiskCapacity } from './resources.js';
import { assertWorkspaceManifest, extractWorkspaceArchive, type snapshotWorkspace } from './workspace.js';
import type { stageProject } from './projectTransferCore.js';

type Snapshot = Awaited<ReturnType<typeof snapshotWorkspace>>;
type FrozenTree = Awaited<ReturnType<typeof stageProject>>['trees'][number];

function invalid(): never {
  throw new Error('MIGRATION_INVALID_MANIFEST');
}

function names(snapshot: Snapshot) {
  const result = Object.keys(snapshot.archive.files).sort();
  if (!result.length || result.length > TASK_MIGRATION_MAX_FILES) invalid();
  return result;
}

export function projectDeltaMask(snapshot: Snapshot, missing: string[]) {
  const list = names(snapshot);
  const bits = Buffer.alloc(Math.ceil(list.length / 8));
  const selected = new Set(missing);
  list.forEach((name, i) => {
    if (selected.delete(name)) bits[i >> 3] |= 1 << (i % 8);
  });
  if (selected.size || !missing.length) invalid();
  return bits.toString('base64');
}

function subset(snapshot: Snapshot, mask: string) {
  const list = names(snapshot);
  const bits = Buffer.from(mask, 'base64');
  if (bits.toString('base64') !== mask || bits.length !== Math.ceil(list.length / 8) ||
      (list.length % 8 && (bits[bits.length - 1] >> (list.length % 8)))) invalid();
  const files: Record<string, FileEvidence> = Object.create(null);
  for (const [i, name] of list.entries()) {
    if (!(bits[i >> 3] & (1 << (i % 8)))) continue;
    for (let part = name; part !== '.' && !Object.hasOwn(files, part); part = path.posix.dirname(part)) {
      if (!Object.hasOwn(snapshot.archive.files, part)) invalid();
      files[part] = snapshot.archive.files[part];
    }
  }
  if (!Object.keys(files).length) invalid();
  return files;
}

export async function stageProjectDelta(
  tree: FrozenTree, mask: string, check: () => void,
  register: (source: string, check: () => void) => Promise<MigrationFile>,
): Promise<ProjectDeltaArchive> {
  check();
  const { snapshot } = tree;
  assertWorkspaceManifest(snapshot);
  const parts = subset(snapshot, mask);
  const directory = path.dirname(tree.archive);
  if (path.basename(tree.archive) !== snapshot.archive.file) invalid();
  await assertDiskCapacity([{ path: directory, bytes: snapshot.unpackedBytes * 2 }]);
  const stage = await fs.mkdtemp(path.join(directory, 'frozen-'));
  const key = Buffer.from(snapshot.key, 'base64');
  try {
    check();
    await extractWorkspaceArchive(snapshot, directory, stage, snapshot.unpackedBytes);
    check();
    const expected = Object.fromEntries(Object.entries(parts).map(([name, entry]) =>
      [name.split('/').join(path.sep), entry]));
    const iv = randomBytes(12);
    if (iv.toString('base64') === snapshot.archive.iv) invalid();
    const archive = await createRecoveryArchive(
      stage, randomUUID(), directory, key, '', iv, snapshot.unpackedBytes, [],
      files => {
        check();
        if (!sameWorktreeFiles(expected, files, true)) invalid();
        return { files: expected, skipped: [] };
      },
    );
    check();
    const file = await register(path.join(directory, archive.file), check);
    return { file, iv: archive.iv, tag: archive.tag };
  } finally {
    key.fill(0);
    await fs.rm(stage, { recursive: true, force: true });
  }
}

export function receiveProjectDelta(snapshot: Snapshot, mask: string, reply?: ProjectDeltaArchive) {
  if (!reply || typeof reply.iv !== 'string' || typeof reply.tag !== 'string' ||
      !/^[A-Za-z0-9+/]{16}$/.test(reply.iv) || !/^[A-Za-z0-9+/]{22}==$/.test(reply.tag) ||
      reply.iv === snapshot.archive.iv) invalid();
  assertMigrationFile(reply.file);
  const files = subset(snapshot, mask);
  const reduced: Snapshot = {
    version: 1, key: snapshot.key, skipped: [], unpackedBytes: snapshot.unpackedBytes,
    archive: { ...snapshot.archive, files, iv: reply.iv, tag: reply.tag },
  };
  assertWorkspaceManifest(reduced);
  return { snapshot: reduced, file: reply.file };
}
