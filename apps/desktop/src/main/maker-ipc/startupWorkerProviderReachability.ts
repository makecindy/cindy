export const STARTUP_WORKER_PROVIDER_PROBE_TIMEOUT_MS = 6_000;
export const STARTUP_WORKER_PROVIDER_PROBE_REUSE_MS = 30_000;

export interface StartupWorkerProviderReachabilityDeps {
  isPeerOnline(agentDeviceId: string): boolean;
  probe(agentDeviceId: string): Promise<boolean>;
  now(): number;
  setTimer(fn: () => void, delayMs: number): unknown;
  clearTimer(handle: unknown): void;
  timeoutMs?: number;
  reuseMs?: number;
}

export type StartupWorkerProviderReachability = (agentDeviceId: string) => Promise<boolean>;

export function createStartupWorkerProviderReachability(
  deps: StartupWorkerProviderReachabilityDeps,
): StartupWorkerProviderReachability {
  const timeoutMs = deps.timeoutMs ?? STARTUP_WORKER_PROVIDER_PROBE_TIMEOUT_MS;
  const reuseMs = deps.reuseMs ?? STARTUP_WORKER_PROVIDER_PROBE_REUSE_MS;
  const recent = new Map<string, { startedAt: number; reachable: Promise<boolean> }>();

  const probeWithin = (agentDeviceId: string): Promise<boolean> => new Promise<boolean>((resolve) => {
    let settled = false;
    const settle = (reachable: boolean) => {
      if (settled) return;
      settled = true;
      deps.clearTimer(timer);
      resolve(reachable);
    };
    const timer = deps.setTimer(() => settle(false), timeoutMs);
    deps.probe(agentDeviceId).then((reachable) => settle(reachable === true), () => settle(false));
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
