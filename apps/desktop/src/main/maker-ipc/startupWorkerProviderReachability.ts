import { isTransientRemoteError } from '@cindy/maker-shared/device-link-contract';
import { isRetryableLinkError } from '../remote-agent/controller/poller.js';

export const STARTUP_WORKER_PROVIDER_PROBE_TIMEOUT_MS = 6_000;
export const STARTUP_WORKER_PROVIDER_PROBE_REUSE_MS = 30_000;

type StartupWorkerProviderProbeResult = boolean | 'ineligible';

export function classifyStartupWorkerProviderProbeFailure(error: unknown): false | 'ineligible' {
  const { code, message } = (error as { code?: unknown; message?: unknown } | null) ?? {};
  const detail = typeof message === 'string' ? message : typeof error === 'string' ? error : '';
  return detail.startsWith('[DEVICE_LINK_STANDBY]')
    || isTransientRemoteError(Object.assign(new Error(detail), { code }))
    || isRetryableLinkError({ code })
    ? false : 'ineligible';
}

export interface StartupWorkerProviderReachabilityDeps {
  isPeerOnline(agentDeviceId: string): boolean;
  probe(agentDeviceId: string): Promise<StartupWorkerProviderProbeResult>;
  now(): number;
  setTimer(fn: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  timeoutMs?: number;
  reuseMs?: number;
}

export type StartupWorkerProviderReachability = (agentDeviceId: string) => Promise<StartupWorkerProviderProbeResult>;

export function createStartupWorkerProviderReachability(
  deps: StartupWorkerProviderReachabilityDeps,
): StartupWorkerProviderReachability {
  const timeoutMs = deps.timeoutMs ?? STARTUP_WORKER_PROVIDER_PROBE_TIMEOUT_MS;
  const reuseMs = deps.reuseMs ?? STARTUP_WORKER_PROVIDER_PROBE_REUSE_MS;
  const recent = new Map<string, { startedAt: number; reachable: Promise<StartupWorkerProviderProbeResult> }>();

  const probeWithin = (agentDeviceId: string) => new Promise<StartupWorkerProviderProbeResult>((resolve) => {
    let settled = false;
    const settle = (reachable: StartupWorkerProviderProbeResult) => {
      if (settled) return;
      settled = true;
      deps.clearTimer(timer);
      resolve(reachable);
    };
    const timer = deps.setTimer(() => settle(false), timeoutMs);
    deps.probe(agentDeviceId).then(settle, () => settle(false));
  });

  return async (agentDeviceId) => {
    if (deps.isPeerOnline(agentDeviceId)) return true;
    const now = deps.now();
    const reused = recent.get(agentDeviceId);
    if (reused && now - reused.startedAt < reuseMs) return reused.reachable;
    const reachable = probeWithin(agentDeviceId);
    recent.set(agentDeviceId, { startedAt: now, reachable });
    return reachable;
  };
}
