import { AsyncLocalStorage } from 'node:async_hooks';

import { createPluginLogicalIdentity, hasDeliveryNamespace } from '../../shared/pluginIdentity.js';

const heldIds = new AsyncLocalStorage<ReadonlySet<string>>();

const locks = new Map<string, Promise<void>>();

export function isGhostInstallLockHeld(ghostId: string): boolean {
  return heldIds.getStore()?.has(ghostId) ?? false;
}

export async function withGhostInstallLock<T>(
  ghostId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const current = heldIds.getStore();
  if (current?.has(ghostId)) return fn();

  const prev = locks.get(ghostId) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const mine = prev.then(() => gate);
  locks.set(ghostId, mine);
  await prev.catch(() => undefined);
  const nextHeld = new Set(current ?? []);
  nextHeld.add(ghostId);
  try {
    return await heldIds.run(nextHeld, fn);
  } finally {
    release();
    if (locks.get(ghostId) === mine) locks.delete(ghostId);
  }
}

export function resetGhostInstallLocksForTest(): void {
  locks.clear();
}

export function withPluginDeliveryInstallLock<T>(
  plugin: { ghostId: string; namespace?: string | null },
  fn: () => Promise<T>,
): Promise<T> {
  if (hasDeliveryNamespace(plugin)) {
    createPluginLogicalIdentity(plugin.namespace ?? null, plugin.ghostId);
  }
  return withGhostInstallLock(plugin.ghostId, fn);
}
