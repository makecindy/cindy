import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs, { promises as fsp } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { moveCodexAuthFile } from './codex-auth-file-move';

const execFileP = promisify(execFile);

export function codexAuthPathsShareEntry(left: string, right: string): boolean {
  const a = path.resolve(left);
  const b = path.resolve(right);
  if (a === b) return true;
  if (path.basename(a) !== path.basename(b)) return false;
  try {
    const parentA = fs.statSync(path.dirname(a), { bigint: true });
    const parentB = fs.statSync(path.dirname(b), { bigint: true });
    if (parentA.ino === 0n || parentB.ino === 0n) {
      throw new Error('Cannot establish Codex auth parent directory identity');
    }
    return parentA.dev === parentB.dev && parentA.ino === parentB.ino;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

export function resolveWindowsAclPrincipal(
  env: Partial<Pick<NodeJS.ProcessEnv, 'USERDOMAIN' | 'USERNAME'>> = process.env,
  fallbackUsername = os.userInfo().username,
): string {
  const username = env.USERNAME?.trim() || fallbackUsername.trim();
  const domain = env.USERDOMAIN?.trim();
  if (!domain || username.includes('\\') || username.includes('@')) return username;
  return `${domain}\\${username}`;
}

function isWindowsAclDenied(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === 'EPERM' || code === 'EACCES';
}

async function healWindowsAuthAcl(
  file: string,
  execFileImpl: typeof execFileP = execFileP,
): Promise<boolean> {
  try {
    await execFileImpl('icacls', [file, '/reset']);
    return true;
  } catch {
  }
  try {
    await execFileImpl('icacls', [file, '/grant:r', `${resolveWindowsAclPrincipal()}:F`]);
    return true;
  } catch {
    return false;
  }
}

export type RelinkResultKind =
  'linked' | 'same-entry' | 'link-unsupported' | 'swap-failed-intact' | 'recovered' | 'lost';

export interface RelinkOutcome {
  kind: RelinkResultKind;
  linkType?: 'symlink' | 'hardlink';
  error?: Error;
}

export type CodexAuthSnapshotKind =
  'copied' | 'copy-unsupported' | 'swap-failed-intact' | 'source-changed' | 'lost';

export interface CodexAuthSnapshotOutcome {
  kind: CodexAuthSnapshotKind;
  unchanged?: true;
  error?: Error;
}

export interface CodexAuthLinkDiagnostics {
  linkType: 'symlink' | 'hardlink' | 'file' | 'missing' | 'dangling-symlink' | 'unknown';
  healthy: boolean;
  systemAuthMtimeMs?: number;
  systemAuthLinkCount?: number;
}

let sidecarCounter = 0;

const windowsRelinks = new Map<string, Promise<void>>();

const WINDOWS_SYMLINK_RETRY_MS = 10 * 60_000;

export interface CodexAuthLinkBackoff {
  key: string;
  deniedAt: number;
}

export async function reconcileSharedCodexAuth(
  systemAuth: string,
  myAuth: string,
  topology: CodexAuthLinkDiagnostics,
  generation: number,
  previous: CodexAuthLinkBackoff | undefined,
  options?: { ignoreBackoff?: boolean },
): Promise<RelinkOutcome & { backoff?: CodexAuthLinkBackoff; deferred?: true }> {
  if (process.platform !== 'win32' || topology.linkType !== 'missing' || topology.systemAuthMtimeMs === undefined) {
    return relinkSharedCodexAuth(systemAuth, myAuth);
  }
  const key = JSON.stringify([generation, systemAuth, myAuth, topology.systemAuthMtimeMs]);
  if (!options?.ignoreBackoff && previous?.key === key) {
    const elapsed = Date.now() - previous.deniedAt;
    if (elapsed >= 0 && elapsed < WINDOWS_SYMLINK_RETRY_MS) {
      return { kind: 'link-unsupported', backoff: previous, deferred: true };
    }
  }
  const result = await relinkSharedCodexAuth(systemAuth, myAuth);
  const error = result.error as NodeJS.ErrnoException | undefined;
  if (result.kind === 'link-unsupported' && error?.syscall === 'symlink' && error.code === 'EPERM') {
    return { ...result, backoff: { key, deniedAt: Date.now() } };
  }
  return result;
}

export async function relinkSharedCodexAuth(
  systemAuth: string,
  myAuth: string,
  platform: NodeJS.Platform = process.platform,
  execFileImpl: typeof execFileP = execFileP,
): Promise<RelinkOutcome> {
  if (platform !== 'win32') {
    return relinkSharedCodexAuthUnlocked(systemAuth, myAuth, platform, execFileImpl);
  }

  const parent = path.dirname(path.resolve(myAuth));
  const realParent = await fsp.realpath(parent).catch(() => parent);
  const key = path.join(realParent, path.basename(myAuth)).toLowerCase();
  const previous = windowsRelinks.get(key) ?? Promise.resolve();
  const result = previous.then(() =>
    relinkSharedCodexAuthUnlocked(systemAuth, myAuth, platform, execFileImpl),
  );
  const settled = result.then(() => undefined, () => undefined);
  windowsRelinks.set(key, settled);
  try {
    return await result;
  } finally {
    if (windowsRelinks.get(key) === settled) windowsRelinks.delete(key);
  }
}

async function relinkSharedCodexAuthUnlocked(
  systemAuth: string,
  myAuth: string,
  platform: NodeJS.Platform,
  execFileImpl: typeof execFileP,
): Promise<RelinkOutcome> {
  const sidecar = `${myAuth}.${process.pid}.${sidecarCounter++}.linktmp`;

  try {
    await fsp.stat(systemAuth);
    if (codexAuthPathsShareEntry(systemAuth, myAuth)) return { kind: 'same-entry' };
    await fsp.symlink(systemAuth, sidecar, 'file');
  } catch (error) {
    if (platform === 'win32') removeLegacyCodexAuthAlias(systemAuth, myAuth);
    return { kind: 'link-unsupported', error: error as Error };
  }

  try {
    if (platform === 'win32') {
      try {
        await fsp.rm(myAuth, { force: true });
      } catch (rmError) {
        if (!isWindowsAclDenied(rmError) || !(await healWindowsAuthAcl(myAuth, execFileImpl))) {
          throw rmError;
        }
        await fsp.rm(myAuth, { force: true });
      }
    }
    if (platform === 'win32') await moveCodexAuthFile(sidecar, myAuth);
    else await fsp.rename(sidecar, myAuth);
    await fsp.rm(sidecar, { force: true }).catch(() => undefined);
    return { kind: 'linked', linkType: 'symlink' };
  } catch (error) {
    await fsp.rm(sidecar, { force: true }).catch(() => undefined);
    if (await pathEntryExists(myAuth)) {
      return { kind: 'swap-failed-intact', error: error as Error };
    }
    const recovered = await recoverCodexAuth(systemAuth, myAuth, platform);
    if (recovered) return { kind: 'recovered', error: error as Error };
    if (await pathEntryExists(myAuth)) {
      return { kind: 'swap-failed-intact', error: error as Error };
    }
    return { kind: 'lost', error: error as Error };
  }
}

export async function recoverCodexAuth(
  systemAuth: string,
  myAuth: string,
  platform: NodeJS.Platform = process.platform,
  execFileImpl: typeof execFileP = execFileP,
): Promise<boolean> {
  try {
    await fsp.stat(systemAuth);
    if (codexAuthPathsShareEntry(systemAuth, myAuth)) return true;
  } catch {
    return false;
  }
  try {
    await fsp.symlink(systemAuth, myAuth, 'file');
    return true;
  } catch {
    return false;
  }
}

export function removeLegacyCodexAuthAlias(systemAuth: string, myAuth: string): boolean {
  try {
    if (codexAuthPathsShareEntry(systemAuth, myAuth)) return false;
    const local = fs.lstatSync(myAuth, { bigint: true });
    const system = fs.statSync(systemAuth, { bigint: true });
    if (
      !local.isFile() ||
      local.nlink <= 1n ||
      local.ino === 0n ||
      local.ino !== system.ino ||
      local.dev !== system.dev
    )
      return false;
    fs.unlinkSync(myAuth);
    return true;
  } catch {
    return false;
  }
}

function sameSnapshotFile(a: BigIntStats, b: BigIntStats): boolean {
  return a.isFile() && b.isFile() && a.ino !== 0n && a.dev === b.dev && a.ino === b.ino
    && a.mode === b.mode && a.nlink === b.nlink && a.size === b.size
    && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

async function readMatchingSnapshot(systemAuth: string, myAuth: string): Promise<{
  source: BigIntStats; target: BigIntStats;
} | null> {
  let sourceHandle: Awaited<ReturnType<typeof fsp.open>> | undefined;
  let targetHandle: Awaited<ReturnType<typeof fsp.open>> | undefined;
  let sourceBytes: Buffer | undefined;
  let targetBytes: Buffer | undefined;
  try {
    const source = await fsp.stat(systemAuth, { bigint: true });
    const target = await fsp.lstat(myAuth, { bigint: true });
    if (!source.isFile() || !target.isFile() || target.nlink !== 1n
      || source.ino === 0n || target.ino === 0n
      || (source.dev === target.dev && source.ino === target.ino)
      || source.size !== target.size || source.size > 1_048_576n
      || (source.mode & 0o777n) !== (target.mode & 0o777n)) return null;
    sourceHandle = await fsp.open(systemAuth, 'r');
    targetHandle = await fsp.open(myAuth, 'r');
    if (!sameSnapshotFile(source, await sourceHandle.stat({ bigint: true }))
      || !sameSnapshotFile(target, await targetHandle.stat({ bigint: true }))) return null;
    const size = Number(source.size);
    sourceBytes = Buffer.alloc(size + 1);
    targetBytes = Buffer.alloc(size + 1);
    const [sourceRead, targetRead] = await Promise.allSettled([
      sourceHandle.read(sourceBytes, 0, size + 1, 0),
      targetHandle.read(targetBytes, 0, size + 1, 0),
    ]);
    if (sourceRead.status !== 'fulfilled' || targetRead.status !== 'fulfilled'
      || sourceRead.value.bytesRead !== size || targetRead.value.bytesRead !== size
      || !sourceBytes.equals(targetBytes)) return null;
    return { source, target };
  } catch {
    return null;
  } finally {
    sourceBytes?.fill(0);
    targetBytes?.fill(0);
    await Promise.all([sourceHandle?.close(), targetHandle?.close()]);
  }
}

export async function copyCodexAuthSnapshot(
  systemAuth: string,
  myAuth: string,
  platform: NodeJS.Platform = process.platform,
  execFileImpl: typeof execFileP = execFileP,
  assertCurrent?: () => void,
): Promise<CodexAuthSnapshotOutcome> {
  const token = `${process.pid}.${randomUUID()}`;
  const sidecar = `${myAuth}.${token}.copytmp`;
  let sourceStat: BigIntStats;
  try {
    if (codexAuthPathsShareEntry(systemAuth, myAuth)) {
      throw new Error('Cannot snapshot a Codex credential onto its own directory entry');
    }
    if (assertCurrent) {
      assertCurrent();
      const matching = await readMatchingSnapshot(systemAuth, myAuth);
      assertCurrent();
      if (matching && sameSnapshotFile(matching.source, fs.statSync(systemAuth, { bigint: true }))
        && sameSnapshotFile(matching.target, fs.lstatSync(myAuth, { bigint: true }))) {
        return { kind: 'copied', unchanged: true };
      }
    }
    sourceStat = await fsp.stat(systemAuth, { bigint: true });
    await fsp.copyFile(systemAuth, sidecar);
    await fsp.chmod(sidecar, Number(sourceStat.mode & 0o777n)).catch(() => undefined);
    const sourceStatAfter = await fsp.stat(systemAuth, { bigint: true });
    if (
      sourceStatAfter.dev !== sourceStat.dev ||
      sourceStatAfter.ino !== sourceStat.ino ||
      sourceStatAfter.mtimeNs !== sourceStat.mtimeNs ||
      sourceStatAfter.size !== sourceStat.size
    ) {
      await fsp.rm(sidecar, { force: true }).catch(() => undefined);
      return { kind: 'source-changed' };
    }
  } catch (error) {
    await fsp.rm(sidecar, { force: true }).catch(() => undefined);
    return { kind: 'copy-unsupported', error: error as Error };
  }

  try {
    await fsp
      .utimes(
        sidecar,
        codexAuthTimestampSeconds(sourceStat.atimeNs),
        codexAuthTimestampSeconds(sourceStat.mtimeNs),
      )
      .catch(() => undefined);
    assertCurrent?.();
    if (platform === 'win32') {
      try {
        await fsp.rm(myAuth, { force: true });
      } catch (error) {
        if (!isWindowsAclDenied(error) || !(await healWindowsAuthAcl(myAuth, execFileImpl)))
          throw error;
        await fsp.rm(myAuth, { force: true });
      }
      await moveCodexAuthFile(sidecar, myAuth);
    } else {
      await fsp.rename(sidecar, myAuth);
    }
    return { kind: 'copied' };
  } catch (error) {
    return {
      kind: (await pathEntryExists(myAuth)) ? 'swap-failed-intact' : 'lost',
      error: error as Error,
    };
  } finally {
    await fsp.rm(sidecar, { force: true }).catch(() => undefined);
  }
}

export async function copyCodexAuthSnapshotWithRetry(
  systemAuth: string,
  myAuth: string,
  platform: NodeJS.Platform = process.platform,
  execFileImpl: typeof execFileP = execFileP,
  assertCurrent?: () => void,
): Promise<CodexAuthSnapshotOutcome> {
  let last: CodexAuthSnapshotOutcome = { kind: 'source-changed' };
  for (let attempt = 0; attempt < 3; attempt += 1) {
    last = await copyCodexAuthSnapshot(systemAuth, myAuth, platform, execFileImpl, assertCurrent);
    if (last.kind !== 'source-changed') return last;
  }
  return last;
}

export type CodexAuthLinkAcceptance = 'accept-shared' | 'independent-login' | 'reject';

export function codexAuthLinkAcceptanceFor(
  relinkKind: RelinkResultKind,
  sharesIdentity: boolean,
  platform: NodeJS.Platform,
): CodexAuthLinkAcceptance {
  if (sharesIdentity) return 'accept-shared';
  if (relinkKind !== 'linked') return platform === 'win32' ? 'independent-login' : 'reject';
  return 'reject';
}

export async function codexAuthPathsShareIdentity(left: string, right: string): Promise<boolean> {
  let linkedToRight = false;
  try {
    const link = await fsp.readlink(left);
    linkedToRight = path.resolve(path.dirname(left), link) === path.resolve(right);
  } catch {
  }
  if (linkedToRight) {
    try {
      await fsp.stat(right);
      return true;
    } catch {
      return false;
    }
  }
  try {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const before = await fsp.stat(right, { bigint: true });
      const leftStat = await fsp.stat(left, { bigint: true });
      const after = await fsp.stat(right, { bigint: true });
      if (before.dev !== after.dev || before.ino !== after.ino) continue;
      return (
        leftStat.ino !== 0n &&
        before.ino !== 0n &&
        leftStat.dev === before.dev &&
        leftStat.ino === before.ino
      );
    }
    return false;
  } catch {
    return false;
  }
}

function codexAuthTimestampSeconds(ns: bigint): number {
  return Number(ns / 1000n) / 1e6;
}

async function pathEntryExists(file: string): Promise<boolean> {
  try {
    await fsp.lstat(file);
    return true;
  } catch {
    return false;
  }
}

export async function inspectCodexAuthLink(
  systemAuth: string,
  myAuth: string,
): Promise<CodexAuthLinkDiagnostics> {
  let system;
  try {
    system = await fsp.stat(systemAuth, { bigint: true });
  } catch {
    system = null;
  }
  const base = system
    ? {
        systemAuthMtimeMs: Number(system.mtimeMs),
        systemAuthLinkCount: Number(system.nlink),
      }
    : {};
  let local;
  try {
    local = await fsp.lstat(myAuth, { bigint: true });
  } catch {
    return { ...base, linkType: 'missing', healthy: false };
  }
  if (!system) {
    return {
      linkType: local.isSymbolicLink() ? 'dangling-symlink' : local.isFile() ? 'file' : 'unknown',
      healthy: false,
    };
  }
  let resolved;
  try {
    resolved = await fsp.stat(myAuth, { bigint: true });
  } catch {
    return { ...base, linkType: 'dangling-symlink', healthy: false };
  }
  const same =
    resolved.ino !== 0n &&
    system.ino !== 0n &&
    resolved.dev === system.dev &&
    resolved.ino === system.ino;
  const linkType = local.isSymbolicLink()
    ? 'symlink'
    : same && local.nlink > 1n
      ? 'hardlink'
      : 'file';
  return { ...base, linkType, healthy: same };
}
