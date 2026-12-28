import * as os from 'node:os';
import path from 'node:path';
import { normalizeOrcaRemoteWorkerWorkingDir, ORCA_REMOTE_WORKER_OPEN_CHANNEL, ORCA_REMOTE_WORKER_WORKTREE_CHANNEL } from '@cindy/device-link';

import { isIpcError, type IpcErrorCode } from '../../shared/ipc-errors';

import { normalizeWorkingDirForStorage } from '../../shared/workingDir';
import { workdirProbeHostClient } from '../workdir-probe-host/index.js';

export const REMOTE_WORKDIR_PROBE_TIMEOUT_MS = 5_000;

interface DirectoryStatLike {
  isDirectory(): boolean;
}

export type RemoteDirectoryStat = (dir: string) => Promise<DirectoryStatLike>;

export type RemoteWorkingDirRejectionReason =
  'invalid' | 'not-found' | 'not-directory' | 'unavailable' | 'timeout' | 'ambiguous';

export type RemoteWorkingDirCheckResult =
  | { allowed: true; source: 'filesystem'; workingDir?: string }
  | { allowed: false; reason: RemoteWorkingDirRejectionReason };

export interface RemoteDirectoryProbeOptions {
  stat?: RemoteDirectoryStat;
  timeoutMs?: number;
  homeDir?: string;
  pathApi?: Pick<typeof path, 'resolve' | 'sep'>;
}

export function expandLocalHomeWorkingDir(
  raw: string,
  options?: {
    homeDir?: string;
    pathApi?: Pick<typeof path, 'resolve' | 'sep'>;
  },
): string {
  const pathApi = options?.pathApi ?? path;
  const input = pathApi.sep === '\\' ? raw.trim() : raw.trimStart();
  const isHome = input.trimEnd() === '~';
  if (
    /[\r\n\0]/.test(input) ||
    (!isHome && !input.startsWith('~/') && !input.startsWith('~\\'))
  ) {
    return raw;
  }
  const home = (options?.homeDir ?? os.homedir()).trim();
  if (!home) return raw;
  const separators = pathApi.sep === '\\' ? /^[/\\]+/ : /^\/+/;
  const rest = isHome ? '' : input.slice(2).replace(separators, '');
  return rest.trim() ? pathApi.resolve(home, rest) : pathApi.resolve(home);
}

export interface RemoteWorkingDirGuardContext {
  channel: string;
  remoteHostId?: unknown;
  agentDeviceId?: unknown;
}

export type RemoteWorkingDirGuardValue = boolean | RemoteWorkingDirCheckResult | {
  allowed: true;
  source: 'ssh';
  remoteHostId: string;
  workingDir: string;
};

export type RemoteWorkingDirGuard = (
  dir: string,
  context?: RemoteWorkingDirGuardContext,
) => RemoteWorkingDirGuardValue | Promise<RemoteWorkingDirGuardValue>;

export async function selectTrailingSpaceWorkingDir(
  rawDir: string, probe: (dir: string) => Promise<RemoteWorkingDirCheckResult>, resolveTarget: (dir: string) => string,
): Promise<RemoteWorkingDirCheckResult> {
  const first = await probe(rawDir);
  if (first.allowed || first.reason !== 'not-found') return first;
  let end = rawDir.length;
  while (end > 0 && rawDir.charCodeAt(end - 1) === 0x20) end--;
  const stripped = rawDir.slice(0, end);
  if (!stripped || stripped === rawDir) return first;
  const target = resolveTarget(stripped);
  if (normalizeOrcaRemoteWorkerWorkingDir(target) !== target) return first;
  const second = await probe(stripped);
  return second.allowed && !second.workingDir ? { ...second, workingDir: stripped } : second;
}

export function checkRemoteWorkingDirForChannel(
  dir: string, channel: string | undefined, probeOptions?: RemoteDirectoryProbeOptions,
): Promise<RemoteWorkingDirCheckResult> {
  return (channel === ORCA_REMOTE_WORKER_OPEN_CHANNEL || channel === ORCA_REMOTE_WORKER_WORKTREE_CHANNEL) && dir.endsWith(' ')
    ? selectTrailingSpaceWorkingDir(dir, candidate => checkRemoteWorkingDir(candidate, probeOptions), candidate => (probeOptions?.pathApi ?? path).resolve(expandLocalHomeWorkingDir(candidate, probeOptions)))
    : checkRemoteWorkingDir(dir, probeOptions);
}

export function createRemoteWorkingDirGuard(
  deps: {
    findSshHosts(dir: string): Promise<readonly string[]>;
    probeSshWorkingDirectory(hostId: string, dir: string): Promise<string>;
  },
  probeOptions: RemoteDirectoryProbeOptions = {},
): RemoteWorkingDirGuard {
  return async (dir, context) => {
    if (context?.channel !== 'maker:create-session' && context?.channel !== 'maker:session:create-and-enqueue') return checkRemoteWorkingDirForChannel(dir, context?.channel, probeOptions);
    const normalized = normalizeWorkingDirForStorage(dir);
    if (!normalized) return { allowed: false, reason: 'invalid' };
    const explicitHost = context.remoteHostId;
    if (explicitHost != null && (typeof explicitHost !== 'string' || !explicitHost.trim())) {
      return { allowed: false, reason: 'invalid' };
    }
    const checkSsh = async (
      hostId: string,
      targetDir: string = dir,
    ): Promise<RemoteWorkingDirGuardValue> => {
      if (context.agentDeviceId != null || /[\r\n\0]/.test(targetDir)) {
        return { allowed: false, reason: 'invalid' };
      }
      try {
        const workingDir = await deps.probeSshWorkingDirectory(hostId, targetDir);
        return { allowed: true, source: 'ssh', remoteHostId: hostId, workingDir };
      } catch (error) {
        if (isIpcError(error) && error.code.startsWith('SSH_')) throw error;
        return { allowed: false, reason: 'unavailable' };
      }
    };
    if (typeof explicitHost === 'string') return checkSsh(explicitHost);
    const local = await checkRemoteWorkingDir(dir, probeOptions);
    if (explicitHost === null || context.agentDeviceId != null || (!local.allowed && local.reason === 'invalid')) {
      return local;
    }
    const expandedDir = expandLocalHomeWorkingDir(dir, probeOptions);
    const expandedNormalized = normalizeWorkingDirForStorage(expandedDir);
    let origHosts: string[];
    let expandedHosts: string[] = [];
    try {
      origHosts = [...new Set(await deps.findSshHosts(normalized))];
      if (expandedNormalized && expandedNormalized !== normalized) {
        expandedHosts = [...new Set(await deps.findSshHosts(expandedNormalized))];
      }
    } catch {
      return { allowed: false, reason: 'unavailable' };
    }
    const hosts = [...new Set([...origHosts, ...expandedHosts])];
    if (hosts.length > 1 || (hosts.length > 0 && local.allowed)) {
      return { allowed: false, reason: 'ambiguous' };
    }
    if (hosts.length === 1) {
      const targetDir = origHosts.includes(hosts[0]) ? dir : expandedDir;
      return checkSsh(hosts[0], targetDir);
    }
    return local;
  };
}

function classifyStatError(err: unknown): RemoteWorkingDirRejectionReason {
  const code =
    err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code
      : '';
  if (code === 'ENOENT') return 'not-found';
  if (code === 'ENOTDIR') return 'not-directory';
  if (code === 'EINVAL' || code === 'ENAMETOOLONG' || code.startsWith('ERR_INVALID_ARG_')) {
    return 'invalid';
  }
  return 'unavailable';
}

export async function probeRemoteDirectory(
  dir: string,
  options: RemoteDirectoryProbeOptions = {},
): Promise<RemoteWorkingDirCheckResult> {
  const timeoutMs = options.timeoutMs ?? REMOTE_WORKDIR_PROBE_TIMEOUT_MS;
  const resolvedDir = expandLocalHomeWorkingDir(dir, options);
  const normalized = normalizeWorkingDirForStorage(resolvedDir);
  if (!normalized) return { allowed: false, reason: 'invalid' };
  const allowedResult: RemoteWorkingDirCheckResult =
    resolvedDir !== dir
      ? { allowed: true, source: 'filesystem', workingDir: resolvedDir }
      : { allowed: true, source: 'filesystem' };
  if (!options.stat) {
    try {
      const result = await workdirProbeHostClient.probe(resolvedDir, normalized, timeoutMs);
      if (!result.ok) return { allowed: false, reason: classifyStatError({ code: result.code }) };
      return result.isDirectory
        ? allowedResult
        : { allowed: false, reason: 'not-directory' };
    } catch (err) {
      const code =
        err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string'
          ? (err as { code: string }).code
          : '';
      return {
        allowed: false,
        reason: code === 'WORKDIR_PROBE_TIMEOUT' ? 'timeout' : 'unavailable',
      };
    }
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const rawProbe = Promise.resolve().then(() => options.stat!(resolvedDir));
  const probe = rawProbe.then<RemoteWorkingDirCheckResult, RemoteWorkingDirCheckResult>(
    (entry) =>
      entry.isDirectory()
        ? allowedResult
        : { allowed: false, reason: 'not-directory' },
    (err) => ({ allowed: false, reason: classifyStatError(err) }),
  );
  const timeout = new Promise<RemoteWorkingDirCheckResult>((resolve) => {
    timer = setTimeout(() => resolve({ allowed: false, reason: 'timeout' }), timeoutMs);
    timer.unref?.();
  });
  return await Promise.race([probe, timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

export async function checkRemoteWorkingDir(
  dir: string,
  probeOptions: RemoteDirectoryProbeOptions = {},
): Promise<RemoteWorkingDirCheckResult> {
  const resolvedDir = expandLocalHomeWorkingDir(dir, probeOptions);
  if (!normalizeWorkingDirForStorage(resolvedDir)) return { allowed: false, reason: 'invalid' };
  return await probeRemoteDirectory(dir, probeOptions);
}

export async function isRemoteWorkingDirAllowed(
  dir: string,
  probeOptions: RemoteDirectoryProbeOptions = {},
): Promise<boolean> {
  return (await checkRemoteWorkingDir(dir, probeOptions)).allowed;
}

export function remoteWorkingDirRejectionToIpcError(reason: RemoteWorkingDirRejectionReason): {
  code: IpcErrorCode;
  message: string;
} {
  switch (reason) {
    case 'ambiguous':
      return {
        code: 'REMOTE_WORKDIR_INVALID',
        message: 'Working directory belongs to multiple execution environments. Select a host explicitly.',
      };
    case 'invalid':
      return { code: 'REMOTE_WORKDIR_INVALID', message: 'Remote working directory is invalid.' };
    case 'not-found':
      return {
        code: 'REMOTE_WORKDIR_NOT_FOUND',
        message: 'Remote working directory does not exist.',
      };
    case 'not-directory':
      return {
        code: 'REMOTE_WORKDIR_NOT_DIRECTORY',
        message: 'Remote working directory is not a directory.',
      };
    case 'timeout':
      return {
        code: 'REMOTE_WORKDIR_UNAVAILABLE',
        message:
          'Remote working directory check timed out. Reconnect the network drive and try again.',
      };
    case 'unavailable':
      return {
        code: 'REMOTE_WORKDIR_UNAVAILABLE',
        message:
          'Remote working directory is unavailable. Reconnect the network drive and try again.',
      };
  }
}
