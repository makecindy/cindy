/** Bounded asynchronous directory probes shared by both process launchers. */

import path from 'node:path';

import { createLogger } from '../logger.js';
import { MainProcessWorkdirProbeClient } from './MainProcessWorkdirProbeClient.js';
import type { WorkdirProbeRequest } from './protocol.js';

const log = createLogger('workdir-diagnostics');

export const workdirProbeHostClient = new MainProcessWorkdirProbeClient({ log });

/** Bounded filesystem identity probe for local cwd recovery; never expose paths to a controller. */
async function directoryOperation(dir: string, kind: WorkdirProbeRequest['kind'], isCurrent?: () => boolean) {
  const result = await workdirProbeHostClient.probe(dir, path.resolve(dir), 5_000, kind, isCurrent);
  if (!result.ok)
    throw Object.assign(new Error('Working directory probe failed'), { code: result.code });
  return result;
}

export async function statWorkingDirectory(
  dir: string,
): Promise<{ isDirectory(): boolean; dev?: number }> {
  const result = await directoryOperation(dir, 'probe');
  return { isDirectory: () => result.isDirectory, dev: result.device };
}

export async function mkdirWorkingDirectory(
  dir: string,
  _options: { recursive: true },
  isCurrent: () => boolean,
): Promise<void> {
  await directoryOperation(dir, 'mkdir', isCurrent);
}

export async function realpathWorkingDirectory(dir: string): Promise<string> {
  const result = await directoryOperation(dir, 'realpath');
  if (typeof result.path !== 'string') throw new Error('Invalid resolved directory');
  return result.path;
}

export async function findSimilarWorkingDirectory(dir: string): Promise<string | null> {
  return (await directoryOperation(dir, 'similar')).path ?? null;
}

/**
 * Run a bounded async filesystem check on the shared workdir probe pool so
 * stalled mounts cannot pile up unbounded libuv tasks across concurrent probes.
 */
export function runBoundedWorkdirOperation<T>(
  dir: string,
  key: string | symbol,
  timeoutMs: number,
  work: () => Promise<T>,
): Promise<T> {
  return workdirProbeHostClient.runBounded(dir, key, timeoutMs, work);
}
