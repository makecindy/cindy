import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { taskProjectRegistration } from '../localDb/taskProjectRegistrationCore.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { pinDirectory } from '../utils/pinnedDirectory.js';

type Scope = { db: Pick<DbClient, 'withMemberDatabase'>; assertCurrent(): void };
export type ProjectPlacement = { project: string; parent: string; children: Array<[string, string]> };

function changed(): never {
  throw new Error('MIGRATION_TARGET_UNKNOWN');
}

function identity(stat: fs.BigIntStats) {
  if (!stat.ino) changed();
  return [stat.dev, stat.ino, stat.birthtimeNs].join(':');
}

function directory(name: string) {
  const stat = fs.lstatSync(name, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isDirectory()) changed();
  return identity(stat);
}

function verifyProjectChildren(proof: ProjectPlacement) {
  for (const [name, expected] of proof.children) {
    if (path.dirname(name) !== path.resolve(proof.project) || directory(name) !== expected) changed();
  }
}

export function captureExistingProject(scope: Scope, project: string, previous?: ProjectPlacement) {
  function registered() {
    scope.assertCurrent();
    const row = taskProjectRegistration(scope.db, project);
    if (!row) changed();
    return row;
  }
  if (!path.isAbsolute(project) || (previous && previous.project !== project)) changed();
  const initial = registered();
  const root = fs.realpathSync.native(project);
  const original = directory(root);
  const link = identity(fs.lstatSync(project, { bigint: true }));
  const registration = (row = registered()) => {
    const digest = createHash('sha256').update(JSON.stringify([project, root, original, link, row])).digest('hex');
    if (fs.realpathSync.native(project) !== root || directory(root) !== original ||
        identity(fs.lstatSync(project, { bigint: true })) !== link) changed();
    return digest;
  };
  const proof: ProjectPlacement = { project, parent: registration(initial), children: [] };
  if (previous && previous.parent !== proof.parent) changed();
  const created = new Set<string>();
  function check() {
    if (registration() !== proof.parent) changed();
    verifyProjectChildren(proof);
  }
  function leaf(dir: string) {
    if (path.dirname(dir) !== path.resolve(project) || path.basename(dir) === '..' || path.basename(dir) === '.') changed();
    return path.basename(dir);
  }
  function create(dir: string) {
    const name = leaf(dir);
    check();
    const parent = pinDirectory(root, root, { allowChildChanges: true });
    try {
      if (identity(parent.stat) !== original) changed();
      const pinned = path.join(parent.path, name);
      fs.mkdirSync(pinned);
      proof.children.push([dir, directory(pinned)]);
      created.add(dir);
    } finally {
      parent.close();
    }
  }
  function reuse(dir: string) {
    const entry = previous?.children.find(([name]) => name === dir);
    if (!entry) return false;
    leaf(dir);
    check();
    if (directory(dir) !== entry[1]) changed();
    proof.children.push(entry);
    return true;
  }
  async function restore(dir: string, work: (target: string) => Promise<void>) {
    check();
    const expected = proof.children.find(([name]) => name === dir)?.[1] ?? changed();
    const pin = pinDirectory(root, path.join(root, leaf(dir)), { allowChildChanges: true });
    try {
      if (identity(pin.stat) !== expected || fs.readdirSync(pin.path).length) changed();
      const target = process.platform === 'linux' ? pin.path.replace('/proc/self/', `/proc/${process.pid}/`) : pin.path;
      if (identity(fs.statSync(target, { bigint: true })) !== expected) changed();
      await work(target);
    } finally {
      pin.close();
    }
    check();
  }
  function rollbackEmpty() {
    if (!created.size || registration() !== proof.parent) return;
    const parent = pinDirectory(root, root, { allowChildChanges: true });
    try {
      if (identity(parent.stat) !== original) changed();
      for (const [dir, expected] of proof.children) {
        if (!created.has(dir)) continue;
        const pinned = path.join(parent.path, leaf(dir));
        if (directory(pinned) !== expected) continue;
        try {
          fs.rmdirSync(pinned);
        } catch (error) {
          if (!['ENOTEMPTY', 'EEXIST'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
        }
      }
    } finally {
      parent.close();
    }
  }
  return { proof, check, create, reuse, restore, rollbackEmpty };
}

export function verifyProjectPlacement(scope: Scope, proof?: ProjectPlacement) {
  if (!proof) return;
  captureExistingProject(scope, proof.project, proof);
  verifyProjectChildren(proof);
}
