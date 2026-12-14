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

export function rememberRemoteSendRejection(
  hop: RemoteSendHop | undefined, stage: 'link-ensure' | 'peer-rejected', error: unknown,
): void {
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

const log = createLogger('provider-share-send-diagnostics');
const lastLogAt = new Map<string, number>();
const failures = new WeakMap<Error, RemoteSendFailure>();

export function recordSendDiagnostic(
  event: 'invoke timeout' | 'result received without invoke receipt' | 'pre-accept send failed' |
    'send not dispatched after persistence' | 'failed queue head removed' | 'network recovery armed' | 'network recovery check',
  category: string,
  fields: Record<string, string | number | boolean | undefined>,
): void {
  const key = `${event}:${category}`;
  const now = performance.now();
  if (now - (lastLogAt.get(key) ?? -Infinity) < 1_000) return;
  lastLogAt.set(key, now);
  log.info(event, { ...fields, ...sendDiagnosticPowerContext.snapshot() });
}

export function noteRemoteSendFailure(error: Error, failure: RemoteSendFailure): void {
  failures.set(error, failure);
}

export function remoteSendFailureOf(error: unknown): RemoteSendFailure | undefined {
  return error instanceof Error ? failures.get(error) : undefined;
}

export function sendDiagnosticRef(id: string): string {
  return createHash('sha256').update(id).digest('hex').slice(0, 8);
}
