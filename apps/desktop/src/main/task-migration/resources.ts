import fs from 'node:fs/promises';
import os from 'node:os';
import v8 from 'node:v8';
import { constants } from 'node:buffer';

export function memoryInputs(platform: NodeJS.Platform = process.platform) {
  const heap = v8.getHeapStatistics();
  const bounds = {
    heapRemaining: heap.heap_size_limit - heap.used_heap_size,
    maxBufferLength: constants.MAX_LENGTH,
  };
  if (platform === 'darwin' && !process.constrainedMemory())
    return { ...bounds, physicalShare: Math.floor(os.totalmem() / 4) };
  return { freeMemory: os.freemem(), availableMemory: process.availableMemory(), ...bounds };
}

export const memorySource = { read: (): Record<string, number> => memoryInputs() };

export function memoryBudgetDetail() {
  const inputs = memorySource.read();
  return { ...inputs, budget: Math.max(0, Math.floor(Math.min(...Object.values(inputs)) / 4)) };
}

export function memoryBudget(): number {
  return memoryBudgetDetail().budget;
}

export class MigrationSizeError extends Error {
  constructor(
    readonly code: string,
    readonly neededBytes: number,
    readonly limitBytes: number,
  ) {
    super(`${code}: needs ${neededBytes} bytes, limit ${limitBytes} bytes`);
  }
}

export function assertMemoryCapacity(bytes: number): void {
  const budget = memoryBudget();
  if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > budget)
    throw new MigrationSizeError('MIGRATION_NO_MEMORY', bytes, budget);
}

export async function assertDiskCapacity(
  allocations: Array<{ path: string; bytes: number }>,
): Promise<void> {
  const volumes = new Map<string, { free: bigint; required: bigint }>();
  for (const allocation of allocations) {
    if (!Number.isSafeInteger(allocation.bytes) || allocation.bytes < 0)
      throw new Error('MIGRATION_INVALID_MANIFEST');
    const [stat, space] = await Promise.all([
      fs.stat(allocation.path, { bigint: true }),
      fs.statfs(allocation.path, { bigint: true }),
    ]);
    const free = space.bavail * space.bsize;
    const previous = volumes.get(String(stat.dev));
    volumes.set(String(stat.dev), {
      free: previous && previous.free < free ? previous.free : free,
      required: (previous?.required ?? 0n) + BigInt(allocation.bytes),
    });
  }
  for (const { free, required } of volumes.values()) {
    if (required + required / 10n > free) throw new Error('MIGRATION_NO_SPACE');
  }
}
