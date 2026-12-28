import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush';
import { gitExec } from './gitExec';
import { GIT_LISTING_MAX_BUFFER } from './gitOutputLimits';
import { pathKey } from './liveSessionRefs';
import { type FileEvidence, inventoryWorktree, restorableMode } from './recoveryArchiveIO';
import { formatDirectoryIdentity } from './resourceSafety';

interface PendingRegistration {
  binding: string;
  content?: string;
  copies: Map<string, FileEvidence>;
}

const pendingRegistrations = new Map<string, PendingRegistration>();

export function hasAppliedTaskSnapshot(checkout: string): boolean {
  return pendingRegistrations.has(pathKey(checkout) ?? '');
}

async function checkoutIdentity(checkout: string): Promise<string> {
  const stat = await fs.lstat(checkout, { bigint: true });
  if (!stat.isDirectory() || !stat.ino || !stat.birthtimeNs) throw new Error('Unverifiable checkout identity');
  const head = await gitExec(['rev-parse', '--verify', 'HEAD'], checkout);
  const branch = await gitExec(['symbolic-ref', '--quiet', 'HEAD'], checkout);
  return JSON.stringify([formatDirectoryIdentity(stat), head.stdout.trim(), branch.stdout.trim()]);
}

export function taskSnapshotCopies(checkout: string, assertWritable: () => void) {
  const pending = pendingRegistrations.get(pathKey(checkout) ?? '');
  if (!pending?.content) return undefined;
  const relativePath = (base: string, target: string) => {
    const rel = path.relative(path.toNamespacedPath(base), path.toNamespacedPath(target));
    if (rel === '..' || rel.startsWith('..' + path.sep) || path.isAbsolute(rel)) throw new Error('Unexpected copy path');
    return rel;
  };
  const record = async (target: string, kind: 'directory' | 'file', hash: string) => {
    const parts = relativePath(checkout, target).split(path.sep);
    let parent = checkout;
    for (const segment of parts.slice(0, -1)) {
      parent = path.join(parent, segment);
      if (!(await fs.lstat(parent, { bigint: true })).isDirectory()) throw new Error('Redirected copy directory');
    }
    const stat = await fs.lstat(target, { bigint: true });
    if (kind === 'directory' ? !stat.isDirectory() : !stat.isFile()) throw new Error('Unexpected copy target');
    const root = path.toNamespacedPath(await fs.realpath(checkout));
    const actual = path.toNamespacedPath(await fs.realpath(target));
    if (!actual.startsWith(root + path.sep)) throw new Error('Unexpected copy path');
    assertWritable();
    pending.copies.set(relativePath(root, actual), { kind, hash, mode: restorableMode(Number(stat.mode)) });
  };
  return {
    async directory(target: string, first = target) {
      const relative = relativePath(first, target);
      let dir = first;
      await record(dir, 'directory', '');
      for (const part of relative.split(path.sep).filter(Boolean)) {
        dir = path.join(dir, part);
        await record(dir, 'directory', '');
      }
    },
    async copyFile(source: string, target: string) {
      const hash = createHash('sha256');
      for await (const chunk of createReadStream(source)) hash.update(chunk);
      assertWritable();
      await fs.copyFile(source, target, fs.constants.COPYFILE_EXCL);
      await record(target, 'file', hash.digest('hex'));
    },
  };
}

export type TaskSnapshotCopies = ReturnType<typeof taskSnapshotCopies>;

async function checkoutContent(checkout: string, copies?: Map<string, FileEvidence>): Promise<string | undefined> {
  const files = await inventoryWorktree(checkout);
  for (const [name, expected] of copies ?? []) {
    const file = files[name];
    if (file?.kind !== expected.kind || file.hash !== expected.hash || file.mode !== expected.mode) return undefined;
    delete files[name];
  }
  const index = await gitExec(['ls-files', '--stage', '-v'], checkout, { maxBuffer: GIT_LISTING_MAX_BUFFER });
  const hash = createHash('sha256').update(index.stdout).update('\0');
  for (const name of Object.keys(files).sort()) hash.update(JSON.stringify([name, files[name]]));
  return hash.digest('hex');
}

export async function applyTaskSnapshot(
  checkout: string,
  sessionId: string,
  owner: DataOwnerPushStamp,
  snapshot: { source: 'snapshot' | 'stash'; sha: string },
  assertWritable: () => void,
): Promise<{ complete: () => void } | null> {
  const key = pathKey(checkout);
  if (!key || !owner.dataOwnerId) return null;
  const identity = await checkoutIdentity(checkout);
  const binding = JSON.stringify([owner.dataOwnerId, sessionId, identity, snapshot.source, snapshot.sha]);
  const previous = pendingRegistrations.get(key);
  if (previous) {
    if (previous.binding !== binding || !previous.content) return null;
    if (previous.content !== await checkoutContent(checkout, previous.copies)) return null;
    if (identity !== await checkoutIdentity(checkout)) return null;
  } else {
    const status = await gitExec(['status', '--porcelain', '--untracked-files=all'], checkout);
    if (status.stdout) return null;
    assertWritable();
    await gitExec(['stash', 'apply', snapshot.sha], checkout);
    const pending: PendingRegistration = { binding, copies: new Map() };
    pendingRegistrations.set(key, pending);
    assertWritable();
    const content = await checkoutContent(checkout);
    if (identity !== await checkoutIdentity(checkout)) return null;
    assertWritable();
    pending.content = content;
  }
  assertWritable();
  return { complete: () => pendingRegistrations.delete(key) };
}
