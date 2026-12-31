import { setTimeout as delay } from 'node:timers/promises';
import { AdmissionError } from '@cindy/maker-core/handover-gate';
import { authenticateCutoverClient, type CutoverEndpoint } from './host-cutover-launch.js';
import {
  isProfileLockFreeSync,
  physicalDirectoryScope,
  readEndpointFileSafe,
  requestControlledHostStop,
  type ControlledHostStopOptions,
  type ControlledHostStopResult,
  type CutoverReleaseIdentity,
  type EndpointIdentity,
} from './hostAttachConsistencyCore.js';
import { recoveryStage } from './handoverFailureCore.js';
import { isMacLoginSessionStale, readMacLoginSessionId } from './macLoginSessionCore.js';

export type ManagedHostRestartMode = 'if-idle' | 'drain';
export type ManagedHostRestartReason = 'login-session-changed' | 'user-action';

export interface ManagedHostRestartOptions {
  readonly profile: string;
  readonly reason: ManagedHostRestartReason;
  readonly mode: ManagedHostRestartMode;
  readonly expectedRelease?: CutoverReleaseIdentity;
  readonly stopTimeoutMs?: number;
  readonly startRetryDelayMs?: number;
  readonly signal?: AbortSignal;
  readonly startFreshHost: (signal: AbortSignal) => Promise<CutoverEndpoint>;
  readonly verifyCleanExit?: () => boolean;
  readonly authenticate?: (profile: string, endpoint: CutoverEndpoint, expectedRelease?: CutoverReleaseIdentity) => Promise<unknown>;
  readonly stopHost?: (profile: string, endpoint: Pick<EndpointIdentity, 'instanceId' | 'baseUrl' | 'pid'>, options: ControlledHostStopOptions) => Promise<ControlledHostStopResult>;
  readonly readEndpoint?: typeof readEndpointFileSafe;
  readonly isLockFree?: (profile: string) => boolean;
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

export type ManagedHostRestartResult =
  | { readonly status: 'restarted'; readonly endpoint: CutoverEndpoint; readonly previousInstanceId: string | null; readonly startAttempts: 1 | 2 }
  | { readonly status: 'busy'; readonly reason: 'tasks_running' | 'requests_active'; readonly endpoint: CutoverEndpoint }
  | { readonly status: 'reboot-required'; readonly reason: 'clean_exit_missing' | 'stop_timeout' | 'start_reboot_required' }
  | { readonly status: 'start-failed'; readonly reason: string; readonly attempts: 1 | 2; readonly previousInstanceId: string | null }
  | { readonly status: 'failed'; readonly reason: string };

export type MacLoginSessionReconcileResult =
  | { readonly status: 'keep'; readonly endpoint: CutoverEndpoint }
  | { readonly status: 'attach-stale-busy'; readonly endpoint: CutoverEndpoint; readonly reason: 'tasks_running' | 'requests_active' }
  | Exclude<ManagedHostRestartResult, { readonly status: 'busy' }>;

export interface MacLoginSessionReconcileOptions extends Omit<ManagedHostRestartOptions, 'reason' | 'mode'> {
  readonly endpoint: CutoverEndpoint;
  readonly readCurrentLoginSession?: () => Promise<string | null>;
}

const DEFAULT_START_RETRY_DELAY_MS = 300;

function sameEndpointIdentity(a: CutoverEndpoint, b: CutoverEndpoint): boolean {
  return a.instanceId === b.instanceId && a.baseUrl === b.baseUrl && a.pid === b.pid
    && a.version === b.version && a.commit === b.commit && a.region === b.region
    && a.loginSession === b.loginSession;
}

function isRebootRequiredError(error: unknown): boolean {
  return error instanceof AdmissionError
    && (error.code === 'WRITER_RESTART_REQUIRED' || recoveryStage(error) === 'REBOOT');
}

function classifyStartFailure(error: unknown): string {
  const stage = recoveryStage(error);
  if (stage) return 'handover_' + stage.toLowerCase();
  if (error instanceof AdmissionError) return error.code;
  if (error instanceof Error && error.name === 'AbortError') return 'aborted';
  return 'start_failed';
}

function samePhysicalDirectory(profile: string, expectedScope: string): boolean {
  try { return physicalDirectoryScope(profile) === expectedScope; }
  catch { return false; }
}

export async function restartManagedHost(options: ManagedHostRestartOptions): Promise<ManagedHostRestartResult> {
  const {
    profile, mode, expectedRelease, stopTimeoutMs, startRetryDelayMs = DEFAULT_START_RETRY_DELAY_MS,
    signal, startFreshHost, verifyCleanExit,
    authenticate = authenticateCutoverClient,
    stopHost = requestControlledHostStop,
    readEndpoint = readEndpointFileSafe,
    isLockFree = isProfileLockFreeSync,
    sleep = async (ms: number, abort?: AbortSignal) => { await delay(ms, undefined, { signal: abort }); },
  } = options;

  if (signal?.aborted) return { status: 'failed', reason: 'aborted' };
  let scope: string;
  try { scope = physicalDirectoryScope(profile); }
  catch { return { status: 'failed', reason: 'directory_unverified' }; }

  let previousInstanceId: string | null = null;
  const initial = readEndpoint(profile);
  if (initial.state === 'invalid') return { status: 'failed', reason: 'endpoint_invalid' };
  if (initial.state === 'absent') {
    if (!isLockFree(profile)) return { status: 'failed', reason: 'lock_busy_without_endpoint' };
  } else {
    previousInstanceId = initial.endpoint.instanceId;
    const stopOnlyWhenIdle = mode === 'if-idle';
    const stopped = await stopHost(profile, initial.endpoint, {
      upgrade: false, whenIdle: stopOnlyWhenIdle, unlessBusy: stopOnlyWhenIdle, timeoutMs: stopTimeoutMs, signal,
    });
    if (stopped.status === 'timeout') return { status: 'reboot-required', reason: 'stop_timeout' };
    if (stopped.status !== 'stopped') {
      if (stopped.reason === 'tasks_running' || stopped.reason === 'requests_active') {
        return { status: 'busy', reason: stopped.reason, endpoint: initial.endpoint };
      }
      return { status: 'failed', reason: stopped.reason };
    }
    if (!samePhysicalDirectory(profile, scope)) return { status: 'failed', reason: 'directory_changed' };
    const afterStop = readEndpoint(profile);
    if (afterStop.state !== 'absent' || !isLockFree(profile)) return { status: 'failed', reason: 'endpoint_not_cleared' };
    if (verifyCleanExit && !verifyCleanExit()) return { status: 'reboot-required', reason: 'clean_exit_missing' };
  }

  const startSignal = signal ?? new AbortController().signal;
  for (const attempt of [1, 2] as const) {
    if (signal?.aborted) return { status: 'start-failed', reason: 'aborted', attempts: attempt, previousInstanceId };
    if (!samePhysicalDirectory(profile, scope)) return { status: 'start-failed', reason: 'directory_changed', attempts: attempt, previousInstanceId };
    try {
      const endpoint = await startFreshHost(startSignal);
      if (previousInstanceId !== null && endpoint.instanceId === previousInstanceId) throw new Error('previous_instance_reused');
      await authenticate(profile, endpoint, expectedRelease);
      const published = readEndpoint(profile);
      if (published.state !== 'present' || !sameEndpointIdentity(published.endpoint, endpoint)) throw new Error('endpoint_mismatch_after_start');
      if (!samePhysicalDirectory(profile, scope)) throw new Error('directory_changed');
      return { status: 'restarted', endpoint, previousInstanceId, startAttempts: attempt };
    } catch (error) {
      if (isRebootRequiredError(error)) return { status: 'reboot-required', reason: 'start_reboot_required' };
      if (signal?.aborted) return { status: 'start-failed', reason: 'aborted', attempts: attempt, previousInstanceId };
      if (attempt === 1) {
        try { if (startRetryDelayMs > 0) await sleep(startRetryDelayMs, signal); }
        catch { return { status: 'start-failed', reason: 'aborted', attempts: 1, previousInstanceId }; }
        continue;
      }
      return { status: 'start-failed', reason: classifyStartFailure(error), attempts: 2, previousInstanceId };
    }
  }
  return { status: 'start-failed', reason: 'start_failed', attempts: 2, previousInstanceId };
}

export async function reconcileStaleMacLoginSession(
  options: MacLoginSessionReconcileOptions,
): Promise<MacLoginSessionReconcileResult> {
  const { endpoint, readCurrentLoginSession = readMacLoginSessionId, ...restartOptions } = options;
  const currentSession = await readCurrentLoginSession().catch(() => null);
  if (!isMacLoginSessionStale(endpoint.loginSession, currentSession)) {
    return { status: 'keep', endpoint };
  }
  const result = await restartManagedHost({
    ...restartOptions,
    reason: 'login-session-changed',
    mode: 'if-idle',
  });
  if (result.status === 'busy') {
    return { status: 'attach-stale-busy', endpoint: result.endpoint, reason: result.reason };
  }
  return result;
}
