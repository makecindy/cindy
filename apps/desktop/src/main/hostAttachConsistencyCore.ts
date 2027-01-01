import { createHash } from 'node:crypto';
import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { AdmissionError, admissionDiagnosticCode, WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';
import { isSqliteLockContention } from '@cindy/maker-core/runtime-owner-lock';
import type { StartupDiagnostic } from './profileStartupDiagnostics.js';
import { readReleaseFile } from './releaseHandoverCore.js';
import { recoveryFailure } from './profileHandoverRecovery.js';
import {
  resolveVerifiedWindowsPhysicalPath,
  sameVerifiedWindowsPhysicalPath,
  type VerifiedPhysicalPath,
} from './windowsPhysicalPathCore.js';
import {
  parseCutoverReleaseIdentity,
  type CutoverReleaseIdentity,
  type EndpointIdentity,
} from './hostReleaseIdentityCore.js';

export {
  cutoverProofV2,
  cutoverReleaseMatches,
  parseCutoverReleaseIdentity,
  proofDigestMatches,
  verifyHostAttachmentRelease,
  type CutoverReleaseIdentity,
  type CutoverReleaseMatchFailure,
  type CutoverReleaseMatchResult,
  type EndpointIdentity,
} from './hostReleaseIdentityCore.js';

export type ControlledHostStopResult =
  | { readonly status: 'stopped'; readonly alreadyStopped: boolean; readonly statusCode?: number }
  | { readonly status: 'timeout'; readonly pidAlive: boolean; readonly endpointPresent: boolean; readonly lockBusy: boolean }
  | { readonly status: 'unconfirmed'; readonly reason: string; readonly statusCode?: number };

export interface ControlledHostStopOptions {
  readonly timeoutMs?: number;
  readonly pollMs?: number;
  readonly requestTimeoutMs?: number;
  readonly idleWaitMs?: number;
  readonly upgrade?: boolean;
  readonly uninstall?: boolean;
  readonly whenIdle?: boolean;
  readonly unlessBusy?: boolean;
  readonly signal?: AbortSignal;
  readonly fetchImpl?: typeof fetch;
  readonly pidAlive?: (pid: number) => boolean;
  readonly isLockFree?: (profile: string) => boolean;
}

const INSTANCE_PATTERN = /^[a-f0-9-]{36}$/;
const LOOPBACK_ORIGIN_PATTERN = /^http:\/\/127\.0\.0\.1:[0-9]{1,5}$/;

function pathModuleFor(platform: NodeJS.Platform, sample: string) {
  if (platform === 'win32' && /^[A-Za-z]:\\/.test(sample)) return path.win32;
  if (platform !== 'win32' && sample.startsWith('/')) return path.posix;
  return path;
}

function sameDirectoryIdentity(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return !a.isSymbolicLink() && !b.isSymbolicLink()
    && a.isDirectory() && b.isDirectory()
    && Boolean(a.ino) && Boolean(b.ino)
    && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs && a.mode === b.mode;
}

function sameFileIdentity(a: fs.BigIntStats, b: fs.BigIntStats): boolean {
  return !a.isSymbolicLink() && !b.isSymbolicLink()
    && a.isFile() && b.isFile()
    && Boolean(a.ino) && Boolean(b.ino)
    && a.nlink === 1n && b.nlink === 1n
    && a.dev === b.dev && a.ino === b.ino && a.birthtimeNs === b.birthtimeNs
    && a.size === b.size && a.ctimeNs === b.ctimeNs && a.mtimeNs === b.mtimeNs && a.mode === b.mode;
}

export function readPackagedDesktopExpectedRelease(
  io: typeof fs,
  resources: string,
  version: string,
  region: 'global' | 'cn',
  platform: NodeJS.Platform = process.platform,
  diagnostic?: StartupDiagnostic,
): CutoverReleaseIdentity | null {
  let verifiedResources: VerifiedPhysicalPath;
  try {
    verifiedResources = resolveVerifiedWindowsPhysicalPath(io, resources, {
      kind: 'directory',
      platform,
    });
  } catch (error) {
    diagnostic?.('packaged-release', admissionDiagnosticCode(error));
    throw recoveryFailure('VERIFY');
  }
  const canonicalResources = verifiedResources.canonical;
  const pathApi = pathModuleFor(platform, canonicalResources);
  const hostDirPath = pathApi.join(canonicalResources, 'cindy-host');
  const hostReleasePath = pathApi.join(hostDirPath, 'release.json');
  const sourcePath = pathApi.join(canonicalResources, 'cindy-source.json');

  const verifyDirectoryUnchanged = (rawDir: string, expected: VerifiedPhysicalPath): void => {
    const current = sameVerifiedWindowsPhysicalPath(io, rawDir, expected.canonical, {
      kind: 'directory',
      platform,
    });
    if (current.canonical !== expected.canonical || !sameDirectoryIdentity(expected.stat, current.stat)) {
      throw recoveryFailure('VERIFY');
    }
  };

  try {
    const hostDirProbe = io.lstatSync(hostDirPath, { bigint: true, throwIfNoEntry: false });
    if (hostDirProbe === undefined) {
      verifyDirectoryUnchanged(resources, verifiedResources);
      return null;
    }
    const verifiedHostDir = resolveVerifiedWindowsPhysicalPath(io, hostDirPath, {
      kind: 'directory',
      platform,
    });
    if (
      verifiedHostDir.canonical !== hostDirPath
      || verifiedHostDir.stat.dev !== verifiedResources.stat.dev
    ) {
      throw recoveryFailure('VERIFY');
    }
    const hostReleaseProbe = io.lstatSync(hostReleasePath, { bigint: true, throwIfNoEntry: false });
    if (hostReleaseProbe === undefined) {
      verifyDirectoryUnchanged(resources, verifiedResources);
      verifyDirectoryUnchanged(hostDirPath, verifiedHostDir);
      return null;
    }
    const verifiedSource = resolveVerifiedWindowsPhysicalPath(io, sourcePath, {
      kind: 'file',
      platform,
    });
    const verifiedRelease = resolveVerifiedWindowsPhysicalPath(io, hostReleasePath, {
      kind: 'file',
      platform,
    });
    if (
      verifiedSource.canonical !== sourcePath
      || verifiedRelease.canonical !== hostReleasePath
      || verifiedSource.stat.dev !== verifiedResources.stat.dev
      || verifiedRelease.stat.dev !== verifiedResources.stat.dev
    ) {
      throw recoveryFailure('VERIFY');
    }
    const sourceBytes = readReleaseFile(io, sourcePath);
    const sourceAfterRead = io.lstatSync(sourcePath, { bigint: true });
    if (!sameFileIdentity(verifiedSource.stat, sourceAfterRead)) {
      throw recoveryFailure('VERIFY');
    }
    const releaseBytes = readReleaseFile(io, hostReleasePath);
    const releaseAfterRead = io.lstatSync(hostReleasePath, { bigint: true });
    if (!sameFileIdentity(verifiedRelease.stat, releaseAfterRead)) {
      throw recoveryFailure('VERIFY');
    }

    verifyDirectoryUnchanged(resources, verifiedResources);
    verifyDirectoryUnchanged(hostDirPath, verifiedHostDir);
    const afterSource = resolveVerifiedWindowsPhysicalPath(io, sourcePath, {
      kind: 'file',
      platform,
    });
    const afterRelease = resolveVerifiedWindowsPhysicalPath(io, hostReleasePath, {
      kind: 'file',
      platform,
    });
    if (
      afterSource.canonical !== sourcePath
      || !sameFileIdentity(verifiedSource.stat, afterSource.stat)
      || afterRelease.canonical !== hostReleasePath
      || !sameFileIdentity(verifiedRelease.stat, afterRelease.stat)
    ) {
      throw recoveryFailure('VERIFY');
    }

    const sourceRaw = JSON.parse(sourceBytes.toString('utf8')) as { sourceCommit?: unknown };
    const releaseRaw = JSON.parse(releaseBytes.toString('utf8')) as Record<string, unknown>;
    const parsed = parseCutoverReleaseIdentity(releaseRaw);
    if (
      !parsed
      || typeof sourceRaw?.sourceCommit !== 'string'
      || sourceRaw.sourceCommit !== parsed.commit
      || parsed.version !== version
      || parsed.region !== region
      || 'environment' in releaseRaw
    ) {
      throw recoveryFailure('VERIFY');
    }
    return parsed;
  } catch (error) {
    diagnostic?.('packaged-release', admissionDiagnosticCode(error));
    if (error instanceof AdmissionError) throw error;
    throw recoveryFailure('VERIFY');
  }
}

export function physicalDirectoryScope(directory: string): string {
  const real = fs.realpathSync.native(directory);
  const stat = fs.lstatSync(real, { bigint: true });
  if (!stat.isDirectory() || !stat.ino) throw recoveryFailure('DIRECTORY');
  return createHash('sha256')
    .update(JSON.stringify([real, String(stat.dev), String(stat.ino), String(stat.birthtimeNs)]))
    .digest('hex');
}

export function isProcessAliveStrict(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid < 2) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException)?.code !== 'ESRCH';
  }
}

export function isProfileLockFreeSync(profile: string): boolean {
  const probes: ReadonlyArray<readonly [string, string]> = [
    ['cindy-host-service.lock.db', 'PRAGMA schema_version'],
    [WRITER_ADMISSION_LEDGER_FILE, 'SELECT minimum, state, profile FROM handover LIMIT 2'],
  ];
  try {
    const root = fs.realpathSync.native(profile);
    for (const [name, sql] of probes) {
      const file = path.join(root, name);
      const before = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!before) continue;
      if (!before.isFile() || before.nlink !== 1n || !before.ino) return false;
      if (name === WRITER_ADMISSION_LEDGER_FILE && before.size === 0n) continue;
      const db = new DatabaseSync(file, { readOnly: true });
      try {
        db.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON');
        db.prepare(sql).all();
      } finally {
        db.close();
      }
      const after = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!after || before.dev !== after.dev || before.ino !== after.ino || after.nlink !== 1n) return false;
    }
    return root === fs.realpathSync.native(profile);
  } catch (error) {
    if (isSqliteLockContention(error)) return false;
    return false;
  }
}

export function readEndpointFileSafe(profile: string):
  | { readonly state: 'absent' }
  | { readonly state: 'invalid' }
  | { readonly state: 'present'; readonly endpoint: EndpointIdentity } {
  const file = path.join(profile, 'host-endpoint.json');
  const stat = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return { state: 'absent' };
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > 16_384n) return { state: 'invalid' };
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Record<string, unknown>;
    if (
      !raw || typeof raw !== 'object'
      || typeof raw.instanceId !== 'string' || !INSTANCE_PATTERN.test(raw.instanceId)
      || typeof raw.baseUrl !== 'string' || !LOOPBACK_ORIGIN_PATTERN.test(raw.baseUrl)
      || typeof raw.pid !== 'number' || !Number.isSafeInteger(raw.pid) || raw.pid < 1
    ) {
      return { state: 'invalid' };
    }
    return {
      state: 'present',
      endpoint: {
        instanceId: raw.instanceId,
        baseUrl: raw.baseUrl,
        pid: raw.pid,
        ...(typeof raw.version === 'string' ? { version: raw.version } : {}),
        ...(typeof raw.commit === 'string' ? { commit: raw.commit } : {}),
        ...(typeof raw.region === 'string' ? { region: raw.region } : {}),
        ...(typeof raw.loginSession === 'string' && raw.loginSession.length <= 64 ? { loginSession: raw.loginSession } : {}),
      },
    };
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return { state: 'absent' };
    return { state: 'invalid' };
  }
}

export async function requestControlledHostStop(
  profile: string,
  endpoint: Pick<EndpointIdentity, 'instanceId' | 'baseUrl' | 'pid'>,
  options: ControlledHostStopOptions = {},
): Promise<ControlledHostStopResult> {
  if (
    !INSTANCE_PATTERN.test(endpoint.instanceId)
    || !LOOPBACK_ORIGIN_PATTERN.test(endpoint.baseUrl)
    || !Number.isSafeInteger(endpoint.pid)
    || endpoint.pid < 2
  ) {
    return { status: 'unconfirmed', reason: 'invalid_endpoint' };
  }
  const timeoutMs = Math.max(100, options.timeoutMs ?? 15_000);
  const pollMs = Math.max(10, Math.min(options.pollMs ?? 100, timeoutMs));
  const requestTimeoutMs = Math.max(100, Math.min(options.requestTimeoutMs ?? 5_000, timeoutMs));
  const fetchImpl = options.fetchImpl ?? fetch;
  const pidAlive = options.pidAlive ?? isProcessAliveStrict;
  const isLockFree = options.isLockFree ?? isProfileLockFreeSync;

  let scope: string;
  try {
    scope = physicalDirectoryScope(profile);
  } catch {
    return { status: 'unconfirmed', reason: 'directory_unverified' };
  }

  const initialEndpoint = readEndpointFileSafe(profile);
  if (initialEndpoint.state === 'absent') {
    if (!pidAlive(endpoint.pid) && isLockFree(profile)) {
      return { status: 'stopped', alreadyStopped: true };
    }
    return { status: 'unconfirmed', reason: 'endpoint_missing_while_writer_active' };
  }
  if (initialEndpoint.state === 'invalid') {
    return { status: 'unconfirmed', reason: 'endpoint_invalid' };
  }
  if (
    initialEndpoint.endpoint.instanceId !== endpoint.instanceId
    || initialEndpoint.endpoint.baseUrl !== endpoint.baseUrl
    || initialEndpoint.endpoint.pid !== endpoint.pid
  ) {
    return { status: 'unconfirmed', reason: 'instance_changed' };
  }

  let token: string;
  try {
    token = fs.readFileSync(path.join(profile, 'host-api-token'), 'utf8').trim();
  } catch {
    return { status: 'unconfirmed', reason: 'missing_token' };
  }
  if (!token) return { status: 'unconfirmed', reason: 'missing_token' };

  const deadline = performance.now() + timeoutMs;
  const requestSignals = [AbortSignal.timeout(requestTimeoutMs)];
  if (options.signal) requestSignals.push(options.signal);
  let statusCode: number | undefined;
  let transportDisconnected = false;
  try {
    const response = await fetchImpl(`${endpoint.baseUrl}/control/stop`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        'x-cindy-host-instance': endpoint.instanceId,
      },
      body: JSON.stringify({
        instanceId: endpoint.instanceId,
        ...(options.uninstall ? { upgrade: false, reason: 'uninstall' } : {
          upgrade: options.upgrade !== false,
          reason: options.upgrade === false ? 'user' : 'upgrade',
        }),
        ...(options.whenIdle ? {
          whenIdle: true,
          ...(typeof options.idleWaitMs === 'number' && Number.isFinite(options.idleWaitMs)
            ? { idleWaitMs: Math.max(0, Math.floor(options.idleWaitMs)) }
            : {}),
        } : {}),
        ...(options.unlessBusy ? { unlessBusy: true } : {}),
      }),
      redirect: 'error',
      signal: AbortSignal.any(requestSignals),
    });
    statusCode = response.status;
    if (response.status === 409) {
      const payload = await response.json().catch(() => null) as { error?: unknown } | null;
      const reason = payload?.error === 'host_requests_active' ? 'requests_active'
        : payload?.error === 'host_tasks_running' ? 'tasks_running' : 'instance_changed';
      return { status: 'unconfirmed', reason, statusCode };
    }
    if (response.status === 401 || response.status === 403) {
      return { status: 'unconfirmed', reason: 'stop_unauthorized', statusCode };
    }
    if (response.status === 202) {
      const payload = await response.json().catch(() => null) as { stopping?: unknown } | null;
      if (payload?.stopping !== true) {
        return { status: 'unconfirmed', reason: 'stop_unconfirmed_body', statusCode };
      }
    } else if (response.status === 503) {
      const payload = await response.json().catch(() => null) as { error?: unknown } | null;
      if (payload?.error !== 'host_stopping') {
        return { status: 'unconfirmed', reason: 'stop_rejected', statusCode };
      }
    } else {
      return { status: 'unconfirmed', reason: 'stop_rejected', statusCode };
    }
  } catch {
    if (options.signal?.aborted) {
      return { status: 'unconfirmed', reason: 'aborted' };
    }
    transportDisconnected = true;
  }

  for (;;) {
    try {
      if (physicalDirectoryScope(profile) !== scope) {
        return { status: 'unconfirmed', reason: 'directory_changed' };
      }
    } catch {
      return { status: 'unconfirmed', reason: 'directory_changed' };
    }
    const alive = pidAlive(endpoint.pid);
    const current = readEndpointFileSafe(profile);
    if (current.state === 'present' && current.endpoint.instanceId !== endpoint.instanceId) {
      return { status: 'unconfirmed', reason: 'unexpected_replacement' };
    }
    const endpointGone = current.state === 'absent';
    const lockFree = !alive && endpointGone ? isLockFree(profile) : false;
    if (!alive && endpointGone && lockFree) {
      return { status: 'stopped', alreadyStopped: transportDisconnected && statusCode === undefined, statusCode };
    }
    if (transportDisconnected && alive && performance.now() >= deadline) {
      return { status: 'unconfirmed', reason: 'stop_transport_failed' };
    }
    if (performance.now() >= deadline) {
      return { status: 'timeout', pidAlive: alive, endpointPresent: !endpointGone, lockBusy: !lockFree };
    }
    if (options.signal?.aborted) {
      return { status: 'unconfirmed', reason: 'aborted' };
    }
    const remaining = Math.max(1, Math.min(pollMs, Math.ceil(deadline - performance.now())));
    try {
      await delay(remaining, undefined, options.signal ? { signal: options.signal } : undefined);
    } catch {
      return { status: 'unconfirmed', reason: 'aborted' };
    }
  }
}
