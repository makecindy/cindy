import { randomUUID } from 'node:crypto';
import { lstatSync } from 'node:fs';
import path from 'node:path';
import type { GhostHandoffStore } from './handoffStore.js';

export function handoffDirectory(root: string, key: string) {
  if (!/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(key)) return null;
  const dir = path.join(root, key);
  const owner = path.dirname(root), owners = path.dirname(owner);
  try {
    const identity = [path.dirname(owners), owners, owner, root, dir].map(file => {
      const stat = lstatSync(file, { bigint: true });
      if (!stat.isDirectory() || !stat.ino) throw new Error('Unverified directory');
      return stat.dev + ':' + stat.ino;
    }).join('/');
    return { dir, identity };
  } catch { return null; }
}

export function verifiedHandoffDirectory(root: string, key: string, identity: string) {
  const folder = handoffDirectory(root, key);
  return folder?.identity === identity ? folder.dir : null;
}

export function createHandoffFolderReceipts(deps: {
  store(): GhostHandoffStore;
  localOwner(): string | null;
  owner(): string | null;
  key(id: string): string | null;
  open(dir: string): Promise<string>;
}) {
  type Batch = { id: string; key: string | null; owner: string | null; source: string; dir: string; identity: string };
  const batches = new WeakMap<object, Batch>();
  return {
    revoke(document: object, source?: string) {
      if (source === undefined || batches.get(document)?.source === source) batches.delete(document);
    },
    async list(document: object, id: string, fallback: () => string, access?: import('./ghostHandoffCommandsCore.js').HandoffAccess) {
      batches.delete(document);
      const localOwner = deps.localOwner();
      if (!localOwner) throw new Error('Handoff list owner unavailable');
      const store = deps.store(), root = store.currentRoot();
      const proven = deps.key(id);
      const listKey = proven ?? fallback();
      const key = proven ?? (deps.key(id) === listKey ? listKey : null);
      const original = key ? handoffDirectory(root, key) : null;
      const batch = {
        id, key, owner: deps.owner(), source: randomUUID() + '/' + (original?.identity ?? ''),
        dir: original?.dir ?? '', identity: original?.identity ?? '',
      };
      batches.set(document, batch);
      let files;
      try {
        access?.assertCurrent();
        files = await store.list(listKey, root, access);
        access?.assertCurrent();
      } catch (error) {
        if (batches.get(document) === batch) batches.delete(document);
        throw error;
      }
      if (deps.localOwner() !== localOwner || batches.get(document) !== batch) throw new Error('Handoff list context changed');
      const valid = batch.owner && deps.owner() === batch.owner && key && original &&
        key === deps.key(id) && original.identity === handoffDirectory(store.currentRoot(), key)?.identity;
      return { files, source: valid ? batch.source : null };
    },
    async folder(document: object, id: unknown, source: unknown, open: boolean,
      confirm?: (key: string, identity: string) => Promise<unknown>) {
      const batch = batches.get(document);
      if (!batch?.identity || !batch.key || !batch.owner || batch.id !== id || batch.source !== source) return null;
      const { key } = batch;
      const store = deps.store(), release = store.hold(key);
      if (!release) return null;
      try {
        const current = () => batches.get(document) === batch && deps.owner() === batch.owner && deps.key(batch.id) === key &&
          handoffDirectory(store.currentRoot(), key)?.identity === batch.identity &&
          handoffDirectory(path.dirname(batch.dir), key)?.identity === batch.identity;
        if (confirm && (!current() || !await confirm(key, batch.identity))) return null;
        if (!current()) return null;
        if (open) {
          if (await deps.open(batch.dir)) throw new Error('Unable to open handoff directory');
          if (!current()) return null;
        }
        return batch.dir;
      } finally { release(); }
    },
  };
}
