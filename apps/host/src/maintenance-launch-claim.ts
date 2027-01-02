import type { ChildProcess } from 'node:child_process';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import {
  isDesktopProcessAbsent,
  isLaterProcessThan,
  readDesktopProcessIdentity,
  type DesktopProcessIdentity,
} from '../../desktop/src/main/desktopProcessIdentity.js';
import { withCrossProcessLock } from '../../desktop/src/main/device-link/crossProcessLock.js';
import { stageExclusiveFileSync } from '../../desktop/src/main/utils/atomicWriteFile.js';
import { readBoundedFileNoFollow } from '../../desktop/src/main/utils/readBoundedFile.js';

const WINDOWS_CLAIM_START_TOLERANCE_MS = 50;

const identity = z.object({ instanceId: z.string().min(1).max(256), pid: z.number().int().positive(), startedAtMs: z.number().positive() });
export type LaunchIdentity = z.infer<typeof identity>;
type Endpoint = Pick<LaunchIdentity, 'pid' | 'instanceId'>;
export interface LaunchContext {
  profile: string;
  inspect(): Promise<Endpoint | null>;
  timeoutMs: number;
}

export interface LaunchClaimExitDeps {
  readonly currentPid?: number;
  readonly platform?: NodeJS.Platform;
  readonly isAlive?: (pid: number) => boolean;
  readonly readIdentity?: (pid: number) => Promise<DesktopProcessIdentity | null>;
  readonly isAbsent?: (pid: number) => boolean;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export async function hasLaunchClaimExited(
  host: LaunchIdentity,
  deps: LaunchClaimExitDeps = {},
): Promise<boolean> {
  const currentPid = deps.currentPid ?? process.pid;
  if (host.pid === currentPid) return true;
  const isAlive = deps.isAlive ?? isProcessAlive;
  if (!isAlive(host.pid)) return true;
  const platform = deps.platform ?? process.platform;
  const readIdentity = deps.readIdentity ?? readDesktopProcessIdentity;
  const current = await readIdentity(host.pid);
  if (!current) {
    if (!isAlive(host.pid)) return true;
    const isAbsent = deps.isAbsent ?? ((pid: number) => isDesktopProcessAbsent(pid, platform));
    return isAbsent(host.pid);
  }
  if (platform === 'win32') {
    return Number.isFinite(current.startedAtMs)
      && current.startedAtMs > 0
      && current.startedAtMs > host.startedAtMs + WINDOWS_CLAIM_START_TOLERANCE_MS;
  }
  return isLaterProcessThan({ startedAtMs: host.startedAtMs }, current, platform);
}

async function readClaim(file: string) {
  try {
    const bytes = await readBoundedFileNoFollow(file, 2048, { nonBlocking: true, rejectHardLinks: true });
    if (!bytes) throw new Error('Unreadable managed Host launch claim');
    return identity.parse(JSON.parse(bytes.toString('utf8')));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export async function claimManagedLaunch(context: LaunchContext, hasExited: (host: LaunchIdentity) => Promise<boolean>,
  launch: (record: (host: LaunchIdentity) => Promise<void>) => Promise<ChildProcess>) {
  const profile = await fs.realpath(context.profile);
  const file = path.join(profile, 'host-maintenance-launch.json');
  return withCrossProcessLock(file + '.lock', { label: 'managed-host-launch', waitMs: context.timeoutMs }, async lock => {
    if (!lock.held) throw new Error('Managed Host startup reconciliation busy');
    const prior = await readClaim(file);
    const ready = await context.inspect();
    if (prior && !await hasExited(prior)) {
      if (ready && (ready.pid !== prior.pid || ready.instanceId !== prior.instanceId))
        throw new Error('Ready Host differs from claimed instance');
      return { ready, expected: prior };
    }
    if (ready) return { ready };
    let expected: LaunchIdentity | undefined;
    const child = await launch(async host => {
      expected = identity.parse(host);
      const staged = stageExclusiveFileSync(file, JSON.stringify(expected), 0o600);
      try { await fs.rename(staged, file); } finally { await fs.rm(staged, { force: true }); }
    });
    if (!expected) throw new Error('Managed Host was not claimed');
    return { child, expected };
  });
}
