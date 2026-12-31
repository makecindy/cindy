import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';

import { createLogger } from '../logger.js';

export type RemoteSendHop = 'local-to-host' | 'local-to-executor' | 'host-to-executor';
export type SendInvokeTimeoutStage = 'open-invoke-timeout' | 'send-invoke-timeout' | 'steer-invoke-timeout' |
  'upload-invoke-timeout' | 'reply-invoke-timeout' | 'push-invoke-timeout';
export type RemoteSendFailure = {
  hop: RemoteSendHop;
  stage: SendInvokeTimeoutStage | 'share-directory' | 'link-ensure' | 'peer-result' | 'peer-rejected';
  causeStage?: RemoteSendFailure['stage'];
  firstWrite?: 'observed' | 'unknown';
  runRef?: string;
  callRef?: string;
};

export const remoteSendDiagnosticScope = new AsyncLocalStorage<{ rejection?: RemoteSendFailure }>();

export function observeSendDiagnostic(observe: () => void): void {
  try {
    observe();
  } catch {}
}

export function withRemoteSendDiagnosticScope<T>(
  scope: { rejection?: RemoteSendFailure }, send: () => T,
): T {
  let outcome: { value: T } | { error: unknown } | undefined;
  observeSendDiagnostic(() => {
    remoteSendDiagnosticScope.run(scope, () => {
      try {
        outcome = { value: send() };
      } catch (error) {
        outcome = { error };
      }
    });
  });
  if (!outcome) return send();
  if ('error' in outcome) throw outcome.error;
  return outcome.value;
}

export function clearRemoteSendRejection(): void {
  observeSendDiagnostic(() => {
    const scope = remoteSendDiagnosticScope.getStore();
    if (scope) scope.rejection = undefined;
  });
}

export function rememberRemoteSendRejection(
  hop: RemoteSendHop | undefined, stage: 'link-ensure' | 'peer-rejected', error: unknown,
): void {
  observeSendDiagnostic(() => {
    const scope = remoteSendDiagnosticScope.getStore();
    if (!scope) return;
    const cause = remoteSendFailureOf(error);
    const destination = cause?.hop ?? hop;
    if (!destination) return;
    scope.rejection = {
      ...cause, hop: destination,
      stage: cause?.stage === 'share-directory' ? cause.stage : stage,
      ...(cause && cause.stage !== 'share-directory' ? { causeStage: cause.stage } : {}),
    };
  });
}

export function createSendDiagnosticPowerContext() {
  let observing = false;
  let suspended = false;
  let lastSuspendAtMs: number | undefined;
  let lastResumeAtMs: number | undefined;
  let networkChangedSinceResume: boolean | undefined;
  let relayOnlineSinceResume: boolean | undefined;
  return {
    start() { observing = true; },
    notePower(event: 'suspend' | 'resume', atMs: number) {
      if (event === 'suspend') {
        suspended = true;
        lastSuspendAtMs = atMs;
      } else {
        suspended = false;
        lastResumeAtMs = atMs;
        networkChangedSinceResume = false;
        relayOnlineSinceResume = false;
      }
    },
    noteConnectivity(signal: 'network-changed' | 'relay-online') {
      if (lastResumeAtMs === undefined) return;
      if (signal === 'network-changed') networkChangedSinceResume = true;
      else relayOnlineSinceResume = true;
    },
    snapshot(now = Date.now()) {
      return {
        powerState: observing ? (suspended ? 'suspended' : 'awake') : 'unobserved',
        sinceSuspendMs: lastSuspendAtMs === undefined ? undefined : Math.max(0, now - lastSuspendAtMs),
        sinceResumeMs: lastResumeAtMs === undefined ? undefined : Math.max(0, now - lastResumeAtMs),
        networkChangedSinceResume,
        relayOnlineSinceResume,
      };
    },
  };
}

export const sendDiagnosticPowerContext = createSendDiagnosticPowerContext();

let log: ReturnType<typeof createLogger> | undefined;
const MAX_DIAGNOSTIC_RATE_KEYS = 1_024;
const lastLogAt = new Map<string, number>();
const failures = new WeakMap<Error, RemoteSendFailure>();

export function recordSendDiagnostic(
  event: 'invoke timeout' | 'result received without invoke receipt' | 'pre-accept send failed' |
    'send not dispatched after persistence' | 'failed queue head removed' | 'network recovery armed' | 'network recovery check',
  category: string,
  fields: () => Record<string, string | number | boolean | undefined>,
  waitRef?: string,
): void {
  observeSendDiagnostic(() => {
    const key = waitRef ? `${event}:${category}:${waitRef}` : `${event}:${category}`;
    const now = performance.now();
    if (now - (lastLogAt.get(key) ?? -Infinity) < 1_000) return;
    lastLogAt.delete(key);
    if (lastLogAt.size >= MAX_DIAGNOSTIC_RATE_KEYS) {
      const oldest = lastLogAt.keys().next().value;
      if (oldest !== undefined) lastLogAt.delete(oldest);
    }
    lastLogAt.set(key, now);
    log ??= createLogger('provider-share-send-diagnostics');
    log.info(event, { ...fields(), ...(waitRef ? { waitRef } : {}), ...sendDiagnosticPowerContext.snapshot() });
  });
}

export function noteRemoteSendFailure(error: Error, failure: RemoteSendFailure): void {
  observeSendDiagnostic(() => { failures.set(error, failure); });
}

export function remoteSendFailureOf(error: unknown): RemoteSendFailure | undefined {
  try {
    return error instanceof Error ? failures.get(error) : undefined;
  } catch {
    return undefined;
  }
}

export function sendDiagnosticRef(id: string): string | undefined {
  try {
    return createHash('sha256').update(id).digest('hex').slice(0, 8);
  } catch {
    return undefined;
  }
}

export function sendDiagnosticTime(): number | undefined {
  try {
    return performance.now();
  } catch {
    return undefined;
  }
}
