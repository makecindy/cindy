import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { withCrossProcessLock } from '../device-link/crossProcessLock';

const heldResources = new AsyncLocalStorage<ReadonlyMap<string, { active: boolean }>>();

export async function physicalWorktreeKey(value: string): Promise<string> {
  let cursor = path.resolve(value);
  const suffix: string[] = [];
  for (;;) {
    try {
      const real = path.join(await fs.realpath(cursor), ...suffix);
      return process.platform === 'win32' ? real.toLowerCase() : real;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) throw error;
      suffix.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}

export function worktreeResourceId(key: string): string {
  return createHash('sha256').update(key).digest('hex');
}

export async function withWorktreeResourceLock<T>(
  value: string,
  task: () => Promise<T>,
  signal?: AbortSignal,
  assertWriteAllowed?: () => void,
): Promise<T> {
  return withResourceKeyLock(await physicalWorktreeKey(value), task, signal, assertWriteAllowed);
}

export async function resolveRetainedWorktreeKey(value: string): Promise<string> {
  return physicalWorktreeKey(value).catch((error: NodeJS.ErrnoException) => {
    if (error.syscall !== 'realpath' || !['ENOENT', 'EACCES', 'EPERM'].includes(error.code ?? '')) throw error;
    const absolute = path.resolve(value);
    return process.platform === 'win32' ? absolute.toLowerCase() : absolute;
  });
}

export async function withRetainedWorktreeLocks<T>(
  retainedValues: readonly string[],
  task: () => Promise<T>,
  normalValues: readonly string[] = [],
): Promise<T> {
  const retainedEntries = await Promise.all(retainedValues.map(async (value) => ({
    value,
    key: await resolveRetainedWorktreeKey(value),
  })));
  const normalKeys = await Promise.all(normalValues.map(physicalWorktreeKey));
  const keys = [...new Set([...retainedEntries.map((entry) => entry.key), ...normalKeys])].sort();
  const acquire = (index: number): Promise<T> => keys[index]
    ? withResourceKeyLock(keys[index], () => acquire(index + 1))
    : (async () => {
      for (const { value, key } of retainedEntries) {
        if (await resolveRetainedWorktreeKey(value) !== key) throw new Error('Worktree resource changed');
      }
      return task();
    })();
  return acquire(0);
}

export async function withRetainedWorktreeLock<T>(value: string, task: () => Promise<T>): Promise<T> {
  return withRetainedWorktreeLocks([value], task);
}

async function withResourceKeyLock<T>(key: string, task: () => Promise<T>, signal?: AbortSignal, assertWriteAllowed?: () => void): Promise<T> {
  signal?.throwIfAborted();
  assertWriteAllowed?.();
  const inherited = heldResources.getStore();
  if (inherited?.get(key)?.active) return task();
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const lockPath = path.join(os.tmpdir(), `cindy-worktree-${uid}-${worktreeResourceId(key)}.lock`);
  return withCrossProcessLock(lockPath, {
    label: 'worktree-resource', waitMs: 10_000, beforeAttempt: assertWriteAllowed,
  }, async (lock) => {
    if (!lock.held) throw new Error('worktree resource is busy');
    const token = { active: true };
    try {
      return await heldResources.run(new Map([...(inherited ?? []), [key, token]]), task);
    } finally {
      token.active = false;
    }
  }, signal);
}

export async function withWorktreeResourceLocks<T>(
  values: readonly string[],
  task: (isHeld: (physicalKey: string) => boolean) => Promise<T>,
): Promise<T> {
  const keys = [...new Set(await Promise.all(values.map(physicalWorktreeKey)))].sort();
  const acquire = (index: number): Promise<T> => keys[index]
    ? withWorktreeResourceLock(keys[index], () => acquire(index + 1))
    : task((key) => heldResources.getStore()?.get(key)?.active === true);
  return acquire(0);
}
