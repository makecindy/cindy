import { createHash } from 'node:crypto';

import { createLogger } from '../logger.js';

export type RemoteSendHop = 'local-to-host' | 'local-to-executor' | 'host-to-executor';
export type RemoteSendFailure = {
  hop: RemoteSendHop;
  stage: 'share-directory' | 'open-invoke-timeout' | 'send-invoke-timeout' | 'peer-result';
  firstWrite?: 'observed' | 'unknown';
  runRef?: string;
  callRef?: string;
};

const log = createLogger('provider-share-send-diagnostics');
const lastLogAt = new Map<string, number>();
const failures = new WeakMap<Error, RemoteSendFailure>();

export function recordSendDiagnostic(
  event: 'invoke timeout' | 'result received without invoke receipt' | 'pre-accept send failed' |
    'failed queue head removed' | 'network recovery armed' | 'network recovery check' | 'history notice write failed',
  category: string,
  fields: Record<string, string | number | undefined>,
): void {
  const key = `${event}:${category}`;
  const now = performance.now();
  if (now - (lastLogAt.get(key) ?? -Infinity) < 1_000) return;
  lastLogAt.set(key, now);
  log.info(event, fields);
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
