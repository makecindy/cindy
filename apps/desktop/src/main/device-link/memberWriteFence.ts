import { AsyncLocalStorage } from 'node:async_hooks';

export const memberWriter = new AsyncLocalStorage<string>();
const pending = new Set<{ peer: string; done: Promise<void> }>();
const changes = new Set<{ peer: string | null }>();

export function reserveMemberCommit(peer: string): () => void {
  if ([...changes].some(change => change.peer === null || change.peer === peer))
    throw new Error('[PERMISSION_DENIED] Member access is changing');
  const { promise, resolve } = Promise.withResolvers<void>();
  const commit = { peer, done: promise };
  pending.add(commit);
  return () => { pending.delete(commit); resolve(); };
}

export async function changeMemberAuthority<T>(peer: string | null, change: () => T | Promise<T>): Promise<T> {
  const scope = { peer };
  changes.add(scope);
  try {
    const admitted = [...pending].filter(commit => peer === null || commit.peer === peer);
    if (admitted.length) await Promise.all(admitted.map(commit => commit.done));
    return await change();
  } finally {
    changes.delete(scope);
  }
}
